import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { Metrics, METRICS, resourceType } from '../src/metrics.ts';
import { createHttpServer, routeOf } from '../src/http.ts';
import { RateLimiter, clientIp, hashPassword, parseCookies } from '../src/auth.ts';
import { exec } from '../src/runner.ts';
import { Store } from '../src/store.ts';

const REPO = 'github.com/acme/infra';
const auth = { apiToken: 'api-token-for-tests-1234567890', sessionSecret: 's'.repeat(32), sessionHours: 1, secureCookies: false, users: [] };
const serve = async (extra: object = {}, store = new Store(':memory:')) => {
  const srv = createHttpServer({ app: { runQueue: { active: 2, waiting: 3 } } as any, store, adapters: {}, auth, ready: () => true, ...extra } as any);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as AddressInfo).port;
  return { srv, store, port, url: `http://127.0.0.1:${port}` };
};
const finished = (store: Store, kind: 'plan' | 'apply', extra: object = {}, project = 'prod') => {
  const id = store.startRun({ repo: REPO, pr: 1, project, workspace: 'default', kind, headSha: 'abc', user: 'bob' });
  store.finishRun(id, { status: 'success', output: '', ...extra });
  return id;
};

test('histograms are cumulative, labels are escaped, and each metric is one block', () => {
  const m = new Metrics();
  m.observe('teriac_run_seconds', { kind: 'plan' }, 4);
  m.observe('teriac_run_seconds', { kind: 'plan' }, 20);
  m.observe('teriac_run_seconds', { kind: 'plan' }, 99_999);
  m.inc('teriac_commands_total', { command: 'a"b\\c\nd' });
  const text = m.render();
  assert.match(text, /teriac_run_seconds_bucket\{kind="plan",le="5"\} 1\n/);
  assert.match(text, /teriac_run_seconds_bucket\{kind="plan",le="30"\} 2\n/);
  assert.match(text, /teriac_run_seconds_bucket\{kind="plan",le="7200"\} 2\n/);
  assert.match(text, /teriac_run_seconds_bucket\{kind="plan",le="\+Inf"\} 3\n/);
  assert.match(text, /teriac_run_seconds_count\{kind="plan"\} 3\n/);
  assert.ok(text.includes('teriac_commands_total{command="a\\"b\\\\c\\nd"} 1'));
  assert.match(text, /teriac_runs_total\{kind="apply",status="failed"\} 0\n/, 'known series start at 0');
  assert.equal(text.match(/# TYPE teriac_run_seconds /g)!.length, 1);
});

test('a run is counted from its record; project names only when asked for', () => {
  const store = new Store(':memory:');
  const plan = store.getRun(finished(store, 'plan', {
    hasChanges: true, destroys: 1, summary: JSON.stringify({ add: 2, change: 0, destroy: 1, replace: 0 }), risk: { level: 'high', reasons: [] },
    policy: JSON.stringify({ mode: 'enforce', findings: [{ severity: 'critical' }] }), usage: { cpuSeconds: 3, peakMemory: 200 * 1024 * 1024, peakProcesses: 2 }, secrets: ['jwt'],
  }))!;
  const apply = store.getRun(finished(store, 'apply', { applied: { added: 2, changed: 0, destroyed: 1 } }))!;
  const m = new Metrics();
  m.run(plan, 12, 1500);
  m.run(apply, 30);
  const text = m.render();
  for (const line of [
    'teriac_plan_results_total{result="destroys"} 1', 'teriac_planned_resources_total{action="add"} 2', 'teriac_applied_resources_total{action="destroyed"} 1',
    'teriac_plan_risk_total{level="high"} 1', 'teriac_policy_findings_total{severity="critical",mode="enforce"} 1', 'teriac_secrets_found_total{kind="plan"} 1',
    'teriac_run_cpu_seconds_total{kind="plan"} 3', 'teriac_run_queue_seconds_sum{kind="plan"} 1.5',
  ]) assert.ok(text.includes(`${line}\n`), line);
  assert.doesNotMatch(text, /acme|"prod"/);
  m.perProject = true;
  m.run(apply, 30);
  assert.ok(m.render().includes(`teriac_project_runs_total{repo="${REPO}",project="prod",workspace="default",kind="apply",status="success",engine=""} 1\n`));
  assert.doesNotMatch(m.render(), /bob/, 'people only with perUser');
  m.perUser = true;
  m.run({ ...plan, engine: 'terraform 1.9.8', summary: JSON.stringify({ changes: [{ address: 'module.db["a.b"].aws_db_instance.main[0]', action: 'replace' }, { address: 'aws_s3_bucket.x', action: 'create' }] }), policy: JSON.stringify({ mode: 'audit', findings: [{ rule: 'no-public', severity: 'high' }] }) }, 5);
  const who = `repo="${REPO}",project="prod",workspace="default",user="bob"`;
  for (const line of [`teriac_project_runs_total{${who},kind="plan",status="success",engine="terraform 1.9.8"} 1`, `teriac_project_resources_total{${who},kind="plan",resource_type="aws_db_instance",action="replace"} 1`, `teriac_project_policy_findings_total{${who},rule="no-public",severity="high"} 1`, `teriac_project_plan_risk_total{${who},level="high"} 1`]) assert.ok(m.render().includes(`${line}\n`), line);
  assert.equal(resourceType('module.a.module.b[1].random_id.x["module.y"]'), 'random_id');
});

test('a new series shows 0 for its first minute, so increase() counts its first event', () => {
  const m = new Metrics(60_000);
  m.inc('teriac_commands_total', { command: 'plan' }, 2);
  m.observe('teriac_run_seconds', { kind: 'plan' }, 4);
  const at = (s: number) => { const t = m.render(undefined, s * 1000); return [/commands_total\S+ (\d+)/.exec(t)![1], /run_seconds_count\S+ (\d+)/.exec(t)![1], /run_seconds_bucket\S+le="5"\} (\d+)/.exec(t)![1]]; };
  assert.deepEqual([at(1000), at(1030), at(1060)], [['0', '0', '0'], ['0', '0', '0'], ['2', '1', '1']]);
  m.inc('teriac_commands_total', { command: 'plan' });
  assert.equal(at(1061)[0], '3', 'no delay once it is known');
});

test('delivery times: plan to apply, lead time once per PR, recovery from the first failure', () => {
  const store = new Store(':memory:');
  const at = (id: number, start: number, end: number) => {
    const t = (s: number) => new Date(Date.UTC(2026, 11, 1) + s * 1000).toISOString();
    (store as any).db.prepare('UPDATE runs SET started_at = ?, finished_at = ? WHERE id = ?').run(t(start), t(end), id);
    return id;
  };
  at(finished(store, 'plan', { hasChanges: true }), 0, 10);
  const bad = at(finished(store, 'apply', { status: 'failed' }), 100, 110);
  at(finished(store, 'apply', { status: 'failed' }), 150, 160);
  const good = at(finished(store, 'apply'), 200, 210);
  const later = at(finished(store, 'apply'), 300, 310);
  assert.equal(store.applyTimes(bad), null);
  assert.deepEqual(store.applyTimes(good), { planToApply: 190, lead: 210, recovery: 100 });
  assert.deepEqual(store.applyTimes(later), { planToApply: 290, lead: null, recovery: null });
});

test('/metrics: gauges, no names by default, per-project series on request, token when set', async () => {
  const store = new Store(':memory:');
  finished(store, 'apply');
  store.acquireLock(REPO, 'prod', 'default', 1, 'bob');
  store.markApplied(REPO, 'prod', 'default', 1, 'bob');
  store.saveDrift({ scheduleKey: 'k', repo: REPO, branch: 'main', sha: 'a', project: 'prod', status: 'drift', fingerprint: '', finding: '{}' });
  store.saveDrift({ scheduleKey: 'removed', repo: REPO, branch: 'main', sha: 'a', project: 'old', status: 'drift', fingerprint: '', finding: '{}' });
  const drift = { schedules: [{ key: 'k' }] };
  const open = await serve({ drift, config: { parallelism: 4, repos: [] } }, store);
  const closed = await serve({ drift, config: { parallelism: 4, repos: [], metricsProjects: true, metricsToken: 'scrape-me' } }, store);
  try {
    const text = await (await fetch(`${open.url}/metrics`)).text();
    for (const line of ['teriac_run_slots 4', 'teriac_run_slots_busy 2', 'teriac_run_queue_length 3', 'teriac_locks 1', 'teriac_unmerged_applies 1', 'teriac_drift_projects{status="drift"} 1', 'teriac_ready 1']) assert.ok(text.includes(`${line}\n`), line);
    assert.doesNotMatch(text, /acme|"prod"/);
    assert.equal((await fetch(`${closed.url}/metrics`)).status, 401);
    assert.equal((await fetch(`${closed.url}/metrics`, { headers: { Authorization: 'Bearer nope' } })).status, 401);
    const full = await (await fetch(`${closed.url}/metrics`, { headers: { Authorization: 'Bearer scrape-me' } })).text();
    const p = `repo="${REPO}",project="prod"`;
    for (const line of [`teriac_project_locked{${p},workspace="default"} 1`, `teriac_project_drifted{${p},branch="main"} 1`, `teriac_project_last_run_ok{${p},workspace="default",kind="apply"} 1`]) assert.ok(full.includes(`${line}\n`), line);
    // Every series belongs to a documented metric.
    for (const l of full.split('\n').filter(x => x && !x.startsWith('#'))) {
      const name = l.split(/[{ ]/)[0];
      assert.ok(METRICS[name] ?? METRICS[name.replace(/_(bucket|sum|count)$/, '')], name);
    }
  } finally { open.srv.close(); closed.srv.close(); store.close(); }
});

test('the Grafana dashboard and alert rules use only metrics teriac has', () => {
  const chart = join(import.meta.dirname, '../../../charts/teriac-server');
  const boards = ['teriac-server', 'teriac-projects'].map(f => readFileSync(join(chart, `monitoring/${f}.json`), 'utf-8'));
  const names = `${boards.join('\n')}\n${readFileSync(join(chart, 'monitoring/alerts.yaml'), 'utf-8')}`.match(/\b(?:teriac|process|nodejs)_[a-z0-9_]+/g)!;
  assert.ok(names.length > 100);
  for (const n of new Set(names)) assert.ok(METRICS[n] ?? METRICS[n.replace(/_(bucket|sum|count)$/, '')], n);
  for (const text of boards) {
    const board = JSON.parse(text) as { panels: { id: number; title: string; gridPos: { x: number; w: number }; targets?: { expr: string }[] }[]; templating: { list: { name: string }[] } };
    assert.equal(new Set(board.panels.map(p => p.id)).size, board.panels.length);
    const vars = new Set([...board.templating.list.map(v => v.name), '__interval', '__rate_interval', '__range']);
    for (const p of board.panels) {
      assert.ok(p.gridPos.x + p.gridPos.w <= 24, p.title);
      for (const t of p.targets ?? []) for (const [, v] of t.expr.matchAll(/\$(\w+)/g)) assert.ok(vars.has(v), `${p.title}: $${v}`);
    }
  }
});

test('sign-in limit: the address the proxies saw, not one the caller made up', () => {
  assert.equal(clientIp('6.6.6.6, 1.2.3.4', '10.0.0.1'), '1.2.3.4');
  assert.equal(clientIp('6.6.6.6, 1.2.3.4, 172.16.0.9', '10.0.0.1', 2), '1.2.3.4');
  assert.equal(clientIp('6.6.6.6', '1.2.3.4', 0), '1.2.3.4');
  assert.equal(clientIp(undefined, '1.2.3.4'), '1.2.3.4');
});

test('sign-in limit: people sharing an address are not blocked by signing in, only by failures', async () => {
  const users = [{ username: 'ada', password_hash: hashPassword('right-password') }];
  const { srv, store, url } = await serve({ auth: { ...auth, users }, loginLimiter: new RateLimiter(3, 60_000) });
  const login = async (username: string, password: string) => (await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'X-Requested-With': 'teriac' }, body: JSON.stringify({ username, password }) })).status;
  try {
    for (let i = 0; i < 6; i++) assert.equal(await login('ada', 'right-password'), 200);
    assert.deepEqual([await login('x1', 'no'), await login('x2', 'no'), await login('x3', 'no'), await login('x4', 'no')], [401, 401, 401, 429]);
    assert.equal(await login('ada', 'right-password'), 429, 'the address is blocked now');
  } finally { srv.close(); store.close(); }
});

test('made-up paths share one route', () => {
  assert.equal(routeOf('/api/runs/123/live'), '/api/runs/:id/live');
  assert.equal(routeOf('/avatars/github.com/bob'), '/avatars');
  assert.equal(routeOf('/api/anything/at/all'), 'other');
  assert.equal(routeOf('/events/made-up'), 'other');
});

test('a path the URL parser refuses gets a 400 and the server stays up', async () => {
  const { srv, store, port, url } = await serve();
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      const c = connect(port, '127.0.0.1', () => c.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let out = '';
      c.on('data', d => { out += d; }).on('end', () => resolve(out)).on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 400/);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
  } finally { srv.close(); store.close(); }
});

test('a cookie that is not URL-encoded does not break the others', () => {
  assert.deepEqual(parseCookies('other=100%; teriac_session=a%2Eb'), { other: '100%', teriac_session: 'a.b' });
});

test('the rate limiter still limits, and forgets made-up keys', () => {
  const r = new RateLimiter(2, 60_000);
  assert.deepEqual([r.allow('bob'), r.allow('bob'), r.allow('bob')], [true, true, false]);
  for (let i = 0; i < 25_000; i++) r.allow(`x${i}`);
  assert.ok((r as any).hits.size <= 10_001);
});

test('a character split across two chunks of output is kept', async () => {
  const js = 'const b = Buffer.from("né"); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 100)';
  for (const captureStdout of [true, false]) {
    const r = await exec(process.execPath, ['-e', js], process.cwd(), process.env, { timeoutMs: 10_000, captureStdout });
    assert.equal(captureStdout ? r.stdout : r.output, 'né');
  }
});
