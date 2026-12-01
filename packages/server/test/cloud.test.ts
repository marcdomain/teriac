// Cloud roles: a short-lived OIDC token per run, the plan or apply role per project.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, chmodSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { validateCloud, identities, subjectFor, TokenIssuer, loadIssuer, startCloudSession, withSession, type CloudConfig } from '../src/cloud.ts';
import { parseServerPolicy, parseReposYaml } from '../src/config.ts';
import { loadRepoConfigFrom } from '../src/repoConfig.ts';
import { cloudFor, withCloud } from '../src/app.ts';
import { plan as runPlan, apply as runApply } from '../src/runner.ts';
import { createHttpServer } from '../src/http.ts';
import { Store } from '../src/store.ts';
import type { Project } from '../src/discovery.ts';

const ARN_PLAN = 'arn:aws:iam::111111111111:role/teriac-plan';
const ARN_APPLY = 'arn:aws:iam::111111111111:role/teriac-apply';
const ARN_BOTH = 'arn:aws:iam::111111111111:role/teriac';
const GCP_AUD = '//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/teriac/providers/teriac';
const TENANT = '11111111-2222-3333-4444-555555555555';
const SUB = '66666666-7777-8888-9999-000000000000';
const CLIENT_PLAN = 'aaaaaaaa-0000-0000-0000-000000000001';
const CLIENT_APPLY = 'aaaaaaaa-0000-0000-0000-000000000002';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'teriac-cloud-')); });
after(() => rmSync(tmp, { recursive: true, force: true }));

const project = (name = 'live/prod', workspace = 'default'): Project => ({ name, dir: name, workspace, engine: 'terraform', tool: 'terraform', autoplan: true, watch: [], deps: [] });
const decode = (jwt: string) => jwt.split('.').slice(0, 2).map(p => JSON.parse(Buffer.from(p, 'base64url').toString())) as [Record<string, any>, Record<string, any>];
const verify = (jwt: string, jwks: { keys: Record<string, any>[] }) => {
  const [head] = decode(jwt);
  const jwk = jwks.keys.find(k => k.kid === head.kid);
  if (!jwk) return false;
  const [h, b, s] = jwt.split('.');
  return createVerify('RSA-SHA256').update(`${h}.${b}`).verify(createPublicKey({ key: jwk as any, format: 'jwk' }), Buffer.from(s, 'base64url'));
};
const issuer = () => new TokenIssuer('https://teriac.acme.dev/', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);

test('settings: one role for both, or one for each; anything else is refused', () => {
  assert.deepEqual(validateCloud({ aws: { role: ARN_BOTH } }, 'cloud'), { aws: { role: ARN_BOTH } });
  assert.ok(validateCloud({ aws: { plan_role: ARN_PLAN, apply_role: ARN_APPLY } }, 'cloud'));
  assert.ok(validateCloud({ aws: { role: ARN_BOTH, apply_role: ARN_APPLY } }, 'cloud'), 'a shared role with an apply override');
  assert.ok(validateCloud({ gcp: { audience: GCP_AUD } }, 'cloud'), 'the pool identity for both');
  assert.ok(validateCloud({ gcp: { audience: GCP_AUD, plan_service_account: 'tf-plan@acme.iam.gserviceaccount.com', apply_service_account: 'tf-apply@acme.iam.gserviceaccount.com' } }, 'cloud'));
  assert.ok(validateCloud({ azure: { tenant_id: TENANT, subscription_id: SUB, plan_client_id: CLIENT_PLAN, apply_client_id: CLIENT_APPLY } }, 'cloud'));
  assert.equal(validateCloud(undefined, 'cloud'), undefined);
  for (const [v, why] of [
    [{ aws: { plan_role: ARN_PLAN } }, /set `role` .* or both `plan_role` and `apply_role`/],
    [{ aws: { role: 'teriac-role' } }, /must be an IAM role ARN/],
    [{ aws: { role: ARN_BOTH, profile: 'x' } }, /unknown setting "profile"/],
    [{ oracle: {} }, /unknown cloud "oracle"/],
    [{ gcp: { audience: 'teriac' } }, /workload identity provider/],
    [{ gcp: { audience: GCP_AUD, plan_service_account: 'tf-plan@acme.iam.gserviceaccount.com' } }, /both `plan_service_account` and `apply_service_account`/],
    [{ gcp: { audience: GCP_AUD, service_account: 'not-an-email' } }, /service account email/],
    [{ azure: { tenant_id: 'acme', subscription_id: SUB, client_id: CLIENT_PLAN } }, /tenant_id must be a GUID/],
    [{ azure: { tenant_id: TENANT, subscription_id: SUB, apply_client_id: CLIENT_APPLY } }, /set `client_id`/],
  ] as [unknown, RegExp][]) {
    assert.throws(() => validateCloud(v, 'cloud'), why, JSON.stringify(v));
  }
});

test('identities: kind-specific wins, then the shared one', () => {
  const c = validateCloud({ aws: { role: ARN_BOTH, apply_role: ARN_APPLY }, azure: { tenant_id: TENANT, subscription_id: SUB, plan_client_id: CLIENT_PLAN, apply_client_id: CLIENT_APPLY }, gcp: { audience: GCP_AUD } }, 'c')!;
  assert.deepEqual(identities(c, 'plan'), { aws: ARN_BOTH, gcp: null, azure: CLIENT_PLAN });
  assert.deepEqual(identities(c, 'apply'), { aws: ARN_APPLY, gcp: null, azure: CLIENT_APPLY });
  assert.equal(subjectFor('acme/infra', 'live/prod', 'default', 'plan'), 'repo:acme/infra:project:live/prod:plan');
  assert.equal(subjectFor('acme/infra', 'live/prod', 'eu', 'apply'), 'repo:acme/infra:project:live/prod@eu:apply');
});

test('tokens: signed with the key published in jwks.json, with the run in the claims', () => {
  const i = issuer();
  assert.equal(i.issuer, 'https://teriac.acme.dev');
  assert.deepEqual(i.discovery().jwks_uri, 'https://teriac.acme.dev/.well-known/jwks.json');
  const jwt = i.sign({ sub: 'repo:acme/infra:project:live/prod:plan', kind: 'plan', pr: 42 }, 'sts.amazonaws.com', 600);
  const [head, body] = decode(jwt);
  assert.equal(head.alg, 'RS256');
  assert.equal(head.kid, i.jwks().keys[0].kid);
  assert.equal(body.iss, 'https://teriac.acme.dev');
  assert.equal(body.aud, 'sts.amazonaws.com');
  assert.equal(body.sub, 'repo:acme/infra:project:live/prod:plan');
  assert.equal(body.exp - body.iat, 600);
  assert.ok(verify(jwt, i.jwks()));
  // A token from another key doesn't verify.
  assert.ok(!verify(issuer().sign({ sub: 'x' }, 'a'), i.jwks()));
  // Only public parts are published.
  assert.equal((i.jwks().keys[0] as Record<string, unknown>).d, undefined);
});

test('the signing key: made once and kept, your own, or none without https', () => {
  const data = join(tmp, 'data');
  const a = loadIssuer('https://teriac.acme.dev', data, {})!;
  const file = join(data, 'token-signing-key.pem');
  assert.ok(existsSync(file));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(loadIssuer('https://teriac.acme.dev', data, {})!.jwks().keys[0].kid, a.jwks().keys[0].kid, 'the same key after a restart');
  assert.equal(loadIssuer('http://localhost:8080', data, {}), null);
  const own = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = own.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const old = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const keyFile = join(tmp, 'own.pem');
  writeFileSync(keyFile, pem);
  const b = loadIssuer('https://teriac.acme.dev', join(tmp, 'other'), { TERIAC_TOKEN_SIGNING_KEY_FILE: keyFile, TERIAC_TOKEN_SIGNING_KEY_PREVIOUS: old })!;
  assert.equal(b.jwks().keys.length, 2, 'the old public key stays published while rotating');
  assert.equal(b.jwks().keys[0].kid, TokenIssuer.thumbprint(createPublicKey(pem)));
  assert.ok(!existsSync(join(tmp, 'other', 'token-signing-key.pem')));
});

test('a session: token files per cloud, static credentials dropped, refreshed, removed at the end', async () => {
  const i = issuer();
  const cloud = validateCloud({
    aws: { plan_role: ARN_PLAN, apply_role: ARN_APPLY },
    gcp: { audience: GCP_AUD, service_account: 'terraform@acme.iam.gserviceaccount.com' },
    azure: { tenant_id: TENANT, subscription_id: SUB, client_id: CLIENT_PLAN },
  }, 'c')!;
  const s = startCloudSession(i, cloud, { repo: 'acme/infra', project: 'live/prod', workspace: 'default', kind: 'apply', pr: 42, sha: 'abc', actor: 'ada', run: 7 }, join(tmp, 'tokens'), { refreshMs: 40 });
  assert.equal(s.env.AWS_ROLE_ARN, ARN_APPLY);
  assert.match(s.env.AWS_ROLE_SESSION_NAME, /^teriac-apply-42-[0-9a-f]{6}$/);
  const aws = readFileSync(s.env.AWS_WEB_IDENTITY_TOKEN_FILE, 'utf-8');
  const [, body] = decode(aws);
  assert.deepEqual([body.aud, body.sub, body.kind, body.pr, body.actor, body.run], ['sts.amazonaws.com', 'repo:acme/infra:project:live/prod:apply', 'apply', 42, 'ada', '7']);
  assert.ok(verify(aws, i.jwks()));
  assert.equal(statSync(s.env.AWS_WEB_IDENTITY_TOKEN_FILE).mode & 0o777, 0o600);
  // Google: an external-account credentials file reading the token, impersonating the service account.
  const gcp = JSON.parse(readFileSync(s.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf-8'));
  assert.equal(gcp.type, 'external_account');
  assert.equal(gcp.audience, GCP_AUD);
  assert.match(gcp.service_account_impersonation_url, /serviceAccounts\/terraform@acme\.iam\.gserviceaccount\.com:generateAccessToken$/);
  assert.equal(decode(readFileSync(gcp.credential_source.file, 'utf-8'))[1].aud, `https:${GCP_AUD}`);
  // Azure: OIDC with the token file.
  assert.deepEqual([s.env.ARM_USE_OIDC, s.env.ARM_CLIENT_ID, s.env.ARM_TENANT_ID, s.env.ARM_SUBSCRIPTION_ID], ['true', CLIENT_PLAN, TENANT, SUB]);
  assert.equal(decode(readFileSync(s.env.ARM_OIDC_TOKEN_FILE_PATH, 'utf-8'))[1].aud, 'api://AzureADTokenExchange');
  // The server's own keys can't win over the role.
  const env = withSession({ PATH: '/bin', AWS_ACCESS_KEY_ID: 'AKIA…', AWS_SECRET_ACCESS_KEY: 'x', AWS_PROFILE: 'admin', GOOGLE_CREDENTIALS: '{}', ARM_CLIENT_SECRET: 'x', AWS_REGION: 'eu-west-1' }, s);
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_PROFILE', 'GOOGLE_CREDENTIALS', 'ARM_CLIENT_SECRET']) assert.equal(env[k], undefined, k);
  assert.equal(env.AWS_REGION, 'eu-west-1');
  assert.deepEqual(s.notes, [
    `AWS: apply role ${ARN_APPLY}`, 'Google Cloud: apply service account terraform@acme.iam.gserviceaccount.com',
    `Azure: apply identity ${CLIENT_PLAN}`, 'token subject repo:acme/infra:project:live/prod:apply, from https://teriac.acme.dev',
  ]);
  // Refreshed while the run lasts.
  await new Promise(r => setTimeout(r, 120));
  assert.notEqual(readFileSync(s.env.AWS_WEB_IDENTITY_TOKEN_FILE, 'utf-8'), aws);
  s.stop();
  assert.ok(!existsSync(s.env.AWS_WEB_IDENTITY_TOKEN_FILE));
  assert.ok(!existsSync(s.env.GOOGLE_APPLICATION_CREDENTIALS));
});

test('repos.yaml sets roles at three levels; a repo\'s teriac.yaml can\'t set them', async () => {
  const policy = parseServerPolicy(`
cloud: { aws: { role: ${ARN_BOTH} } }
repos:
  - id: github.com/acme/infra
    cloud: { aws: { plan_role: ${ARN_PLAN}, apply_role: ${ARN_APPLY} } }
    projects:
      - match: live/dev/**
        cloud: { aws: { role: arn:aws:iam::222222222222:role/dev } }
  - id: github.com/acme/other
`);
  const config = { ...policy, dataDir: tmp } as any;
  const [infra, other] = policy.repos;
  assert.equal(cloudFor(config, infra, project('live/dev/app'))!.aws!.role, 'arn:aws:iam::222222222222:role/dev');
  assert.equal(cloudFor(config, infra, project('live/prod'))!.aws!.apply_role, ARN_APPLY);
  assert.equal(cloudFor(config, other, project('x'))!.aws!.role, ARN_BOTH);
  assert.throws(() => parseReposYaml('repos:\n  - id: github.com/a/b\n    cloud: { aws: { plan_role: x } }\n'), /repos\[0\]\.cloud\.aws\.plan_role must be an IAM role ARN/);

  const rc = await loadRepoConfigFrom(async f => (f === 'teriac.yaml' ? `cloud: { aws: { role: ${ARN_APPLY} } }\nrules:\n  - match: "**"\n    cloud: { aws: { role: ${ARN_APPLY} } }\n` : null));
  assert.ok(rc.rules.every(r => !('cloud' in r)));
  assert.equal(rc.warnings.filter(w => /`cloud` is ignored here/.test(w)).length, 2);
});

test('plans get the plan role and applies the apply role; without https nothing runs', async () => {
  const fake = join(tmp, 'terraform');
  writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs'); const [cmd, ...rest] = process.argv.slice(2);
const who = 'ROLE=' + process.env.AWS_ROLE_ARN + ' STATIC=' + (process.env.AWS_ACCESS_KEY_ID ? 'yes' : 'none') + ' TOKEN=' + (fs.existsSync(process.env.AWS_WEB_IDENTITY_TOKEN_FILE || '/nope') ? 'yes' : 'no');
if (cmd === 'init') process.exit(0);
if (cmd === 'show' && rest.length === 1) { console.log('{}'); process.exit(0); }
if (cmd === 'plan') { fs.writeFileSync(rest.find(a => a.startsWith('-out=')).slice(5), 'p'); console.log(who); process.exit(2); }
if (cmd === 'show') { console.log(JSON.stringify({ resource_changes: [] })); process.exit(0); }
if (cmd === 'apply') { console.log(who); process.exit(0); }
process.exit(1);
`);
  chmodSync(fake, 0o755);
  const policy = parseServerPolicy(`repos:\n  - id: github.com/acme/infra\n    cloud: { aws: { plan_role: ${ARN_PLAN}, apply_role: ${ARN_APPLY} } }\n`);
  const deps = { config: { ...policy, dataDir: join(tmp, 'd') } as any, issuer: issuer() };
  const repo = { platform: 'github' as const, host: 'github.com', owner: 'acme', name: 'infra', fullName: 'acme/infra', cloneUrl: '' };
  mkdirSync(join(tmp, 'repo/live/prod'), { recursive: true });
  const p = project();
  const ctx = (s: any) => ({ root: join(tmp, 'repo'), project: p, tools: { tool: { provider: 'terraform' as const, version: '1.9.8', binary: fake } }, planPath: join(tmp, 'plans/p.tfplan'), env: withSession({ PATH: process.env.PATH, AWS_ACCESS_KEY_ID: 'AKIASERVERKEY' }, s), timeoutMs: 30_000, notes: s?.notes });
  const planned = await withCloud(deps, policy.repos[0], repo, p, 'plan', { pr: 1, sha: 'a', actor: 'ada' }, s => runPlan(ctx(s)));
  assert.match(planned.output, /\[teriac\] AWS: plan role arn:aws:iam::111111111111:role\/teriac-plan/);
  assert.match(planned.output, new RegExp(`ROLE=${ARN_PLAN} STATIC=none TOKEN=yes`));
  const applied = await withCloud(deps, policy.repos[0], repo, p, 'apply', { pr: 1, sha: 'a', actor: 'ada' }, s => runApply(ctx(s)));
  assert.match(applied.output, new RegExp(`ROLE=${ARN_APPLY} STATIC=none TOKEN=yes`));
  // No cloud roles for the project: the server's env as it was.
  const plain = await withCloud({ ...deps, config: { repos: [], dataDir: tmp } as any }, { id: 'x' } as any, repo, p, 'plan', { pr: 1, sha: 'a', actor: 'ada' }, s => runPlan(ctx(s)));
  assert.match(plain.output, /ROLE=undefined STATIC=yes/);
  await assert.rejects(withCloud({ ...deps, issuer: null }, policy.repos[0], repo, p, 'plan', { pr: 1, sha: 'a', actor: 'ada' }, async () => 1), /need teriac on an https URL/);
  assert.ok(!existsSync(join(tmp, 'd/tokens')) || readdirSync(join(tmp, 'd/tokens')).length === 0, 'token files are gone after each run');
});

test('the public keys are served signed out; nothing when cloud roles are off', async () => {
  const i = issuer();
  const store = new Store(':memory:');
  const start = async (iss: TokenIssuer | null) => {
    const srv: Server = createHttpServer({ app: { runQueue: null } as any, store, adapters: {}, auth: { sessionSecret: 's'.repeat(32), sessionHours: 1, secureCookies: false, users: [] }, ready: () => true, issuer: iss });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    return { srv, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
  };
  const on = await start(i);
  try {
    const conf = await (await fetch(`${on.base}/.well-known/openid-configuration`)).json();
    assert.equal(conf.issuer, 'https://teriac.acme.dev');
    const res = await fetch(`${on.base}/.well-known/jwks.json`);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
    assert.deepEqual(await res.json(), i.jwks());
  } finally { on.srv.closeAllConnections(); on.srv.close(); }
  const off = await start(null);
  try {
    const res = await fetch(`${off.base}/.well-known/jwks.json`);
    assert.notEqual(res.status, 200);
    assert.ok(!('keys' in (await res.json().catch(() => ({})))));
  } finally { off.srv.closeAllConnections(); off.srv.close(); }
  store.close();
});

test('settings: lock, autoplan_ignore and autoplan on project rules', async () => {
  const p = parseServerPolicy('repos:\n  - id: github.com/a/b\n    lock: apply\n    autoplan_ignore: ["common/**", "*.md"]\n    projects:\n      - { match: "live/prod/**", autoplan: false }\n');
  assert.equal(p.repos[0].lock, 'apply');
  assert.deepEqual(p.repos[0].autoplan_ignore, ['common/**', '*.md']);
  assert.equal(p.repos[0].projects![0].autoplan, false);
  assert.throws(() => parseServerPolicy('repos:\n  - id: github.com/a/b\n    lock: plan\n'), /lock must be plan_and_apply .* or apply/);
  assert.throws(() => parseServerPolicy('repos:\n  - id: github.com/a/b\n    autoplan_ignore: common/**\n'), /autoplan_ignore must be a list of file globs/);
  // teriac.yaml: may ask for lock: plan_and_apply, never lock: apply; may add ignores.
  const rc = await loadRepoConfigFrom(async f => (f === 'teriac.yaml' ? 'lock: apply\nautoplan_ignore: ["docs/**"]\n' : null));
  assert.equal(rc.lock, undefined);
  assert.ok(rc.warnings.some(w => /lock: apply is ignored here/.test(w)));
  assert.deepEqual(rc.autoplan_ignore, ['docs/**']);
  assert.equal((await loadRepoConfigFrom(async f => (f === 'teriac.yaml' ? 'lock: plan_and_apply\n' : null))).lock, 'plan_and_apply');
});
