// A day of made-up teriac activity, counted by the server's own metrics code, as a file
// `promtool tsdb create-blocks-from openmetrics` reads. For the dashboard check and its pictures.
// Usage: node sample.mjs <file>
import { createWriteStream } from 'node:fs';
import { Metrics, Gauges } from '../../src/metrics.ts';
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const ln = (med, sig) => med * Math.exp(sig * Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(6.2832 * rnd()));
const pick = (o) => { let r = rnd(); for (const [k, v] of Object.entries(o)) if ((r -= v) <= 0) return k; return Object.keys(o)[0]; };
const m = new Metrics(60_000); m.perProject = m.perUser = true;
const USERS = ['ada', 'bola', 'chen', 'dmitri', 'elena', 'femi', 'grace', 'hugo'];
const TYPES = { aws_iam_role_policy: .2, aws_security_group: .16, aws_s3_bucket: .13, aws_instance: .12, kubernetes_manifest: .11, aws_route53_record: .09, aws_db_instance: .07, helm_release: .06, aws_lambda_function: .06 };
const REPOS = { 'github.com/acme/infra': ['live/prod/vpc', 'live/prod/eks', 'live/prod/rds', 'live/staging/eks', 'live/staging/rds', 'live/dev/eks'], 'github.com/acme/data': ['prod/warehouse', 'prod/kafka', 'dev/warehouse'], 'github.com/acme/identity': ['okta', 'aws-sso'] };
const ALL = Object.entries(REPOS).flatMap(([repo, ps]) => ps.map(project => ({ repo, project, workspace: 'default' })));
const END = Math.floor(Date.now() / 60000) * 60, STEP = 60, N = 24 * 60 + 8 * 60, START = END - N * STEP;
const last = new Map(), locks = new Map(), unmerged = new Map(); let drift = new Map(ALL.map(p => [p.project, 'clean'])), lastDrift = START, remaining = 9800, cpu = 40, queue = [], busyUntil = [];
const series = new Map();
const poisson = l => { let k = 0, p = Math.exp(-l), s = p, u = rnd(); while (u > s && k < 50) { k++; p *= l / k; s += p; } return k; };
for (let i = 0; i <= N; i++) {
  const t = START + i * STEP, h = (t / 3600 + 1) % 24, load = 0.06 + Math.exp(-((h - 11) ** 2) / 8) + 0.9 * Math.exp(-((h - 15.5) ** 2) / 6);
  const run = (kind, p) => {
    const secs = Math.max(4, ln(kind === 'plan' ? (p.project.includes('eks') ? 95 : 42) : 160, 0.6));
    busyUntil = busyUntil.filter(x => x > t); const q = busyUntil.length >= 4 ? (busyUntil.sort((a, b) => a - b)[busyUntil.length - 4] - t) : ln(0.4, 0.8);
    busyUntil.push(t + q + secs);
    const fail = rnd() < (kind === 'plan' ? 0.07 : 0.08), res = pick({ changes: .55, no: .25, destroys: .2 }), n = () => Math.floor(ln(2, .8));
    const s = { add: res === 'no' ? 0 : n(), change: res === 'no' ? 0 : n(), destroy: res === 'destroys' ? 1 : 0, replace: res === 'destroys' && rnd() < .5 ? 1 : 0 };
    const changes = [['create', s.add], ['update', s.change], ['delete', s.destroy], ['replace', s.replace]].flatMap(([action, n]) => Array.from({ length: n }, () => ({ action, address: `module.x.${pick(TYPES)}.main` })));
    m.run({ ...p, user: USERS[Math.floor(rnd() ** 1.7 * 8)], engine: p.repo.endsWith('data') ? 'opentofu 1.10.6' : p.project.includes('prod') ? 'terragrunt 0.93.2 + terraform 1.13.4' : 'terraform 1.13.4', kind, status: fail ? 'failed' : 'success', usage: { cpuSeconds: secs * .45, peakMemory: ln(620, .45) * 1048576 }, secrets: rnd() < .006 ? ['jwt'] : [], destroys: s.destroy + s.replace, hasChanges: res !== 'no', summary: JSON.stringify({ ...s, changes }),
      risk: { level: pick({ low: .55, medium: .28, high: .14, critical: .03 }) }, policy: JSON.stringify({ mode: 'enforce', findings: rnd() < .12 ? [{ rule: pick({ 's3-public-access': .3, 'sg-open-world': .3, 'rds-unencrypted': .2, 'iam-wildcard': .2 }), severity: pick({ low: .2, medium: .4, high: .3, critical: .1 }) }] : [] }), applied: kind === 'apply' ? { added: s.add, changed: s.change, destroyed: s.destroy, imported: 0 } : null }, secs, q * 1000);
    last.set(`${p.project}|${kind}`, { ...p, kind, t, ok: fail ? 0 : 1 });
    for (let j = 0; j < 6; j++) gh();
    m.inc('teriac_audit_events_total', { action: kind, allowed: 'true' });
    if (rnd() < .45) ai(kind === 'plan' ? pick({ plan_review: .6, code_review: .3, failure_help: .1 }) : 'ask');
    if (kind === 'apply') { m.inc('teriac_notifications_total', { type: 'slack', result: rnd() < .02 ? 'failed' : 'sent' }); if (!fail) { m.observe('teriac_lead_time_seconds', {}, ln(9000, 1)); m.observe('teriac_plan_to_apply_seconds', {}, ln(3300, 1)); unmerged.set(p.project, { ...p, t }); if (rnd() < .12) m.observe('teriac_apply_recovery_seconds', {}, ln(1500, .7)); } }
    if (res === 'destroys' && rnd() < .15) m.inc('teriac_audit_events_total', { action: 'apply_destroy', allowed: 'false' });
    return !fail;
  };
  const gh = () => { const c = pick({ 200: .8, 201: .17, 404: .02, 422: .005, 403: .003, error: .002 }); m.inc('teriac_github_requests_total', { code: c }); m.observe('teriac_github_request_seconds', {}, ln(.18, .5)); remaining--; };
  const ai = f => { const model = 'claude-opus-5-5', r = pick({ ok: .95, error: .02, declined: .01, cut_off: .02 }); m.inc('teriac_ai_requests_total', { feature: f, model, result: r }); m.observe('teriac_ai_request_seconds', { feature: f }, ln(14, .5)); for (const [type, n] of [['input', 5200], ['output', 900], ['cache_read', 2100], ['cache_write', 260]]) m.inc('teriac_ai_tokens_total', { type, model }, Math.round(ln(n, .4))); };
  if (i % 60 === 0) remaining = 10000;
  for (let k = poisson(load * .5); k--;) {
    const p = ALL[Math.floor(rnd() ** 1.5 * ALL.length)], cmd = pick({ push: .55, plan: .2, apply: .25 });
    m.webhook('github', cmd === 'push' ? pick({ pr_opened: .4, pr_updated: .6 }) : 'comment'); if (rnd() < .5) m.webhook('github', 'ignored'); if (rnd() < .2) { m.webhook('github', 'pr_closed'); }
    if (cmd !== 'push') m.inc('teriac_commands_total', { command: cmd });
    if (rnd() < .06) m.inc('teriac_commands_total', { command: pick({ ask: .4, unlock: .3, 'state list': .2, cancel: .1 }) });
    m.observe('teriac_event_seconds', { kind: 'comment' }, ln(60, .6));
    locks.set(p.project, { ...p, t });
    if (cmd === 'apply') { if (rnd() < .18) m.inc('teriac_audit_events_total', { action: 'apply', allowed: 'false' }); else run('apply', p); if (rnd() < .03) m.inc('teriac_audit_events_total', { action: 'override', allowed: 'true' }); } else { run('plan', p); if (rnd() < .35) run('plan', ALL[Math.floor(rnd() * ALL.length)]); }
  }
  for (const map of [locks, unmerged]) for (const [k, v] of map) if (rnd() < (map === locks ? .012 : .02)) map.delete(k);
  if (rnd() < .0015) m.inc('teriac_event_failures_total', { kind: pick({ comment: .5, pr_updated: .5 }) });
  if (rnd() < .001) m.inc('teriac_webhooks_rejected_total', { platform: 'github' });
  if (t % 14400 === 0) { lastDrift = t; for (const p of ALL) { const r = pick({ clean: .84, drift: .13, error: .03 }); drift.set(p.project, r); m.inc('teriac_drift_checks_total', { result: r }); } m.observe('teriac_drift_run_seconds', {}, ln(300, .3)); m.inc('teriac_notifications_total', { type: 'teams', result: 'sent' }); }
  for (const [route, r] of [['/healthz', 3], ['/readyz', 6], ['/metrics', 2], ['/api/runs/search', load * 9], ['/api/stats', load * 4], ['/api/runs/:id', load * 6], ['dashboard', load * 5], ['/events/github', load * 4], ['/api/me', load * 3]]) for (let k = poisson(r); k--;) { m.inc('teriac_http_requests_total', { method: 'GET', route, code: route === '/api/me' && rnd() < .15 ? 401 : 200 }); m.observe('teriac_http_request_seconds', { route }, ln(route === '/api/stats' ? .06 : .004, .6)); }
  if (rnd() < load * .04) m.inc('teriac_logins_total', { via: 'github', result: 'ok' }); if (rnd() < load * .004) m.inc('teriac_logins_total', { via: 'password', result: 'failed' });
  const g = new Gauges(); busyUntil = busyUntil.filter(x => x > t); cpu += 1.2 + load * 4;
  const S = (n, v, l) => g.set(n, v, l), min = map => map.size ? Math.min(...[...map.values()].map(x => x.t)) : null;
  S('teriac_build_info', 1, { version: '0.4.2', node: 'v26.15.1' }); S('teriac_ready', 1); S('process_start_time_seconds', START - 86400 * 3); S('process_cpu_seconds_total', cpu); S('process_resident_memory_bytes', 172e6 + load * 45e6 + rnd() * 6e6); S('nodejs_heap_size_used_bytes', 48e6 + load * 26e6 + rnd() * 9e6); S('nodejs_eventloop_lag_p99_seconds', .0205 + load * .006 * rnd());
  S('teriac_run_slots', 4); S('teriac_run_slots_busy', Math.min(4, busyUntil.length)); S('teriac_run_queue_length', Math.max(0, busyUntil.length - 4)); S('teriac_applies_paused', 0);
  S('teriac_locks', locks.size); S('teriac_oldest_lock_timestamp_seconds', min(locks)); S('teriac_unmerged_applies', unmerged.size); S('teriac_oldest_unmerged_apply_timestamp_seconds', min(unmerged)); S('teriac_emergency_grants_active', h > 14 && h < 16 ? 1 : 0); S('teriac_pending_events', 0);
  for (const s of ['clean', 'drift', 'error']) S('teriac_drift_projects', [...drift.values()].filter(x => x === s).length, { status: s }); S('teriac_drift_schedules', 3); S('teriac_drift_last_check_timestamp_seconds', lastDrift);
  S('teriac_data_size_bytes', 21e9); S('teriac_data_free_bytes', 21e9 * (.58 - i / N * .05)); S('teriac_database_size_bytes', 84e6 + i * 5200);
  S('teriac_backup_last_ok', 1); S('teriac_backup_last_success_timestamp_seconds', Math.floor(t / 86400) * 86400 - 21 * 3600 + 86400 * (t % 86400 > 10800 ? 1 : 0)); S('teriac_backup_last_size_bytes', 21.4e6); S('teriac_backup_last_duration_seconds', 6.3);
  const gl = { installation: 51234567, resource: 'core' }; S('teriac_github_rate_limit', 10000, gl); S('teriac_github_rate_limit_remaining', remaining, gl); S('teriac_github_rate_limit_reset_timestamp_seconds', t + 3600 - (i % 60) * 60, gl);
  const L = p => ({ repo: p.repo, project: p.project, workspace: p.workspace });
  for (const p of locks.values()) S('teriac_project_locked', 1, L(p)); for (const p of unmerged.values()) S('teriac_project_unmerged_apply_timestamp_seconds', p.t, L(p));
  for (const r of last.values()) { S('teriac_project_last_run_ok', r.ok, { ...L(r), kind: r.kind }); S('teriac_project_last_run_timestamp_seconds', r.t, { ...L(r), kind: r.kind }); }
  for (const p of ALL) if (drift.get(p.project) !== 'error') S('teriac_project_drifted', drift.get(p.project) === 'drift' ? 1 : 0, { repo: p.repo, project: p.project, branch: 'main' });
  for (const line of m.render(g, t * 1000).split('\n')) { if (!line || line[0] === '#') continue; const j = line.lastIndexOf(' '), k = line.slice(0, j); let a = series.get(k); if (!a) series.set(k, a = []); a.push(`${line.slice(j + 1)} ${t}`); }
}
const X = 'job="teriac-server",namespace="teriac",instance="10.0.3.17:8080"', by = new Map();
for (const k of series.keys()) { const n = k.split('{')[0]; (by.get(n) ?? by.set(n, []).get(n)).push(k); }
const w = createWriteStream(process.argv[2]);
for (const [n, ks] of by) { w.write(`# TYPE ${n} unknown\n`); for (const k of ks) { const l = k.includes('{') ? `${k.slice(0, -1)},${X}}` : `${k}{${X}}`; w.write(series.get(k).map(v => `${l} ${v}`).join('\n') + '\n'); } }
w.end('# EOF\n'); console.log(series.size, 'series');
