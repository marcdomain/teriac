// Short-lived cloud credentials per run. teriac signs an OpenID Connect token for each plan or
// apply (it publishes its public keys at /.well-known/jwks.json), and the cloud swaps it for
// the role you set for that project and that kind of run: plans can get a read-only role,
// applies a write role. Your cloud's trust policy decides; teriac only says what the run is.
//
//   cloud:                                   # repos.yaml only: top level, repo entry or project rule
//     aws:   { role: <arn> }                 # one role for both, or plan_role + apply_role
//     gcp:   { audience: //iam.googleapis.com/…/providers/…, service_account | plan_/apply_service_account }
//     azure: { tenant_id, subscription_id, client_id | plan_client_id + apply_client_id }
//
// The token's subject is repo:<owner>/<name>:project:<project>[@<workspace>]:<plan|apply>.
import { createHash, createPrivateKey, createPublicKey, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from './log.ts';

export type RunKind = 'plan' | 'apply';
export interface AwsCloud { role?: string; plan_role?: string; apply_role?: string }
export interface GcpCloud { audience: string; service_account?: string; plan_service_account?: string; apply_service_account?: string }
export interface AzureCloud { tenant_id: string; subscription_id: string; client_id?: string; plan_client_id?: string; apply_client_id?: string }
export interface CloudConfig { aws?: AwsCloud; gcp?: GcpCloud; azure?: AzureCloud }

// ---- settings ----

const ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
const GCP_AUDIENCE = /^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/;
const SERVICE_ACCOUNT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9.-]+\.iam\.gserviceaccount\.com$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One identity for both kinds of run (`role`), or one for each (`plan_role` + `apply_role`); a
// kind-specific one wins over the shared one, and every kind must end up with one.
const pair = (o: Record<string, unknown>, where: string, shared: string, check: (v: string) => boolean, what: string) => {
  for (const k of [shared, `plan_${shared}`, `apply_${shared}`]) {
    if (o[k] !== undefined && (typeof o[k] !== 'string' || !check(o[k] as string))) throw new Error(`${where}.${k} must be ${what}`);
  }
  if (!o[shared] && !(o[`plan_${shared}`] && o[`apply_${shared}`])) {
    throw new Error(`${where}: set \`${shared}\` (one for plans and applies) or both \`plan_${shared}\` and \`apply_${shared}\``);
  }
};

export const validateCloud = (v: unknown, where: string): CloudConfig | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`${where} must be { aws, gcp, azure }`);
  const c = v as Record<string, Record<string, unknown>>;
  for (const k of Object.keys(c)) if (!['aws', 'gcp', 'azure'].includes(k)) throw new Error(`${where}: unknown cloud "${k}" (aws, gcp, azure)`);
  const keys = (o: Record<string, unknown>, at: string, allowed: string[]) => {
    if (!o || typeof o !== 'object') throw new Error(`${at} must be a map`);
    for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`${at}: unknown setting "${k}" (${allowed.join(', ')})`);
  };
  if (c.aws !== undefined) {
    keys(c.aws, `${where}.aws`, ['role', 'plan_role', 'apply_role']);
    pair(c.aws, `${where}.aws`, 'role', s => ARN.test(s), 'an IAM role ARN (arn:aws:iam::123456789012:role/name)');
  }
  if (c.gcp !== undefined) {
    keys(c.gcp, `${where}.gcp`, ['audience', 'service_account', 'plan_service_account', 'apply_service_account']);
    if (typeof c.gcp.audience !== 'string' || !GCP_AUDIENCE.test(c.gcp.audience)) throw new Error(`${where}.gcp.audience must be the workload identity provider: //iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`);
    for (const k of ['service_account', 'plan_service_account', 'apply_service_account']) {
      if (c.gcp[k] !== undefined && (typeof c.gcp[k] !== 'string' || !SERVICE_ACCOUNT.test(c.gcp[k] as string))) throw new Error(`${where}.gcp.${k} must be a service account email`);
    }
    // Without a service account the pool's own identity is used, for both kinds: only allowed
    // when none is set, so a plan can't fall back to the apply one.
    if ((c.gcp.plan_service_account || c.gcp.apply_service_account) && !c.gcp.service_account && !(c.gcp.plan_service_account && c.gcp.apply_service_account)) {
      throw new Error(`${where}.gcp: set \`service_account\` or both \`plan_service_account\` and \`apply_service_account\``);
    }
  }
  if (c.azure !== undefined) {
    keys(c.azure, `${where}.azure`, ['tenant_id', 'subscription_id', 'client_id', 'plan_client_id', 'apply_client_id']);
    for (const k of ['tenant_id', 'subscription_id']) if (typeof c.azure[k] !== 'string' || !GUID.test(c.azure[k] as string)) throw new Error(`${where}.azure.${k} must be a GUID`);
    pair(c.azure, `${where}.azure`, 'client_id', s => GUID.test(s), 'an app registration or managed identity client ID (a GUID)');
  }
  return c as CloudConfig;
};

// The identity each cloud uses for one kind of run.
export const identities = (c: CloudConfig, kind: RunKind) => ({
  aws: c.aws ? (kind === 'plan' ? c.aws.plan_role : c.aws.apply_role) ?? c.aws.role! : undefined,
  gcp: c.gcp ? (kind === 'plan' ? c.gcp.plan_service_account : c.gcp.apply_service_account) ?? c.gcp.service_account ?? null : undefined,
  azure: c.azure ? (kind === 'plan' ? c.azure.plan_client_id : c.azure.apply_client_id) ?? c.azure.client_id! : undefined,
});

export const subjectFor = (repo: string, project: string, workspace: string, kind: RunKind) =>
  `repo:${repo}:project:${project}${workspace && workspace !== 'default' ? `@${workspace}` : ''}:${kind}`;

// ---- the signing key and public keys ----

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class TokenIssuer {
  readonly issuer: string;
  private key: KeyObject;
  private kid: string;
  private extra: KeyObject[];

  constructor(issuer: string, key: KeyObject, previous: KeyObject[] = []) {
    this.issuer = issuer.replace(/\/+$/, '');
    this.key = key;
    this.kid = TokenIssuer.thumbprint(createPublicKey(key));
    this.extra = previous.map(k => (k.type === 'public' ? k : createPublicKey(k)));
  }

  // RFC 7638 thumbprint, used as the key ID.
  static thumbprint(pub: KeyObject): string {
    const { e, kty, n } = pub.export({ format: 'jwk' }) as { e: string; kty: string; n: string };
    return b64url(createHash('sha256').update(JSON.stringify({ e, kty, n })).digest());
  }

  jwks() {
    const jwk = (pub: KeyObject) => ({ ...(pub.export({ format: 'jwk' }) as object), kid: TokenIssuer.thumbprint(pub), use: 'sig', alg: 'RS256' });
    return { keys: [jwk(createPublicKey(this.key)), ...this.extra.map(jwk)] };
  }

  discovery() {
    return {
      issuer: this.issuer,
      jwks_uri: `${this.issuer}/.well-known/jwks.json`,
      response_types_supported: ['id_token'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      claims_supported: ['sub', 'aud', 'exp', 'iat', 'iss', 'jti', 'nbf', 'repo', 'project', 'workspace', 'kind', 'pr', 'sha', 'actor', 'run'],
      scopes_supported: ['openid'],
    };
  }

  sign(claims: Record<string, unknown>, audience: string, ttlSeconds = 900): string {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: this.kid }));
    const body = b64url(JSON.stringify({ iss: this.issuer, aud: audience, iat: now, nbf: now - 30, exp: now + ttlSeconds, jti: randomBytes(12).toString('hex'), ...claims }));
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(this.key);
    return `${head}.${body}.${b64url(sig)}`;
  }
}

// TERIAC_TOKEN_SIGNING_KEY(_FILE): your own key (PEM, RSA). Otherwise one is made on first use and
// kept on the volume. TERIAC_TOKEN_SIGNING_KEY_PREVIOUS_FILE keeps the old public key published
// while you rotate. Null when the public URL isn't https: clouds only trust https issuers.
export const loadIssuer = (publicUrl: string, dataDir: string, env: NodeJS.ProcessEnv): TokenIssuer | null => {
  let url: URL;
  try { url = new URL(publicUrl); } catch { return null; }
  if (url.protocol !== 'https:' && !env.TERIAC_TOKEN_ALLOW_HTTP) return null;
  const read = (name: string) => env[name] ?? (env[`${name}_FILE`] ? readFileSync(env[`${name}_FILE`]!, 'utf-8') : undefined);
  let pem = read('TERIAC_TOKEN_SIGNING_KEY');
  if (!pem) {
    const file = join(dataDir, 'token-signing-key.pem');
    if (!existsSync(file)) {
      mkdirSync(dataDir, { recursive: true });
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      log.info('made a signing key for cloud credentials', { file });
    }
    pem = readFileSync(file, 'utf-8');
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa') throw new Error('TERIAC_TOKEN_SIGNING_KEY must be an RSA private key');
  const previous = read('TERIAC_TOKEN_SIGNING_KEY_PREVIOUS');
  return new TokenIssuer(publicUrl, key, previous ? [createPublicKey(previous)] : []);
};

// ---- credentials for one run ----

export interface RunIdentity { repo: string; project: string; workspace: string; kind: RunKind; pr: number; sha: string; actor: string; run?: number | string }

// Credentials already in the server's env that would win over the token: removed for the run.
const STATIC: Record<keyof CloudConfig, string[]> = {
  aws: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_AUTHORIZATION_TOKEN'],
  gcp: ['GOOGLE_CREDENTIALS', 'GOOGLE_CLOUD_KEYFILE_JSON', 'GCLOUD_KEYFILE_JSON', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_IMPERSONATE_SERVICE_ACCOUNT'],
  azure: ['ARM_CLIENT_SECRET', 'ARM_CLIENT_CERTIFICATE_PATH', 'ARM_CLIENT_CERTIFICATE_PASSWORD', 'ARM_USE_MSI', 'ARM_USE_CLI', 'ARM_OIDC_TOKEN', 'ARM_OIDC_REQUEST_TOKEN', 'ARM_OIDC_REQUEST_URL'],
};

export interface CloudSession { env: Record<string, string>; remove: string[]; notes: string[]; stop: () => void }

// Writes a token file per cloud (refreshed while the run lasts, so long applies keep working)
// and returns the env that points Terraform at them. Call stop() when the run ends.
export const startCloudSession = (issuer: TokenIssuer, cloud: CloudConfig, who: RunIdentity, dir: string, opts: { ttlSeconds?: number; refreshMs?: number } = {}): CloudSession => {
  const ids = identities(cloud, who.kind);
  const sub = subjectFor(who.repo, who.project, who.workspace, who.kind);
  const claims = { sub, repo: who.repo, project: who.project, workspace: who.workspace, kind: who.kind, pr: who.pr, sha: who.sha, actor: who.actor, ...(who.run !== undefined ? { run: String(who.run) } : {}) };
  const folder = join(dir, randomBytes(8).toString('hex'));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const files: { path: string; aud: string }[] = [];
  const env: Record<string, string> = {};
  const remove: string[] = [];
  const notes: string[] = [];
  const token = (name: string, aud: string) => { const path = join(folder, name); files.push({ path, aud }); return path; };
  const session = `teriac-${who.kind}-${String(who.pr || 'run')}-${randomBytes(3).toString('hex')}`.slice(0, 64);

  if (ids.aws) {
    Object.assign(env, { AWS_ROLE_ARN: ids.aws, AWS_WEB_IDENTITY_TOKEN_FILE: token('aws.jwt', 'sts.amazonaws.com'), AWS_ROLE_SESSION_NAME: session });
    remove.push(...STATIC.aws);
    notes.push(`AWS: ${who.kind} role ${ids.aws}`);
  }
  if (cloud.gcp) {
    const audience = cloud.gcp.audience;
    const file = token('gcp.jwt', `https:${audience}`);
    const config = {
      type: 'external_account', audience, subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'https://sts.googleapis.com/v1/token',
      credential_source: { file, format: { type: 'text' } },
      ...(ids.gcp ? { service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${ids.gcp}:generateAccessToken` } : {}),
    };
    const path = join(folder, 'gcp-credentials.json');
    writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
    Object.assign(env, { GOOGLE_APPLICATION_CREDENTIALS: path });
    remove.push(...STATIC.gcp);
    notes.push(`Google Cloud: ${ids.gcp ? `${who.kind} service account ${ids.gcp}` : 'the workload identity pool'}`);
  }
  if (cloud.azure && ids.azure) {
    Object.assign(env, {
      ARM_USE_OIDC: 'true', ARM_OIDC_TOKEN_FILE_PATH: token('azure.jwt', 'api://AzureADTokenExchange'),
      ARM_CLIENT_ID: ids.azure, ARM_TENANT_ID: cloud.azure.tenant_id, ARM_SUBSCRIPTION_ID: cloud.azure.subscription_id,
    });
    remove.push(...STATIC.azure);
    notes.push(`Azure: ${who.kind} identity ${ids.azure}`);
  }
  if (files.length || cloud.gcp) notes.push(`token subject ${sub}, from ${issuer.issuer}`);

  const ttl = opts.ttlSeconds ?? 900;
  const write = () => { for (const f of files) writeFileSync(f.path, issuer.sign(claims, f.aud, ttl), { mode: 0o600 }); };
  write();
  // Refreshed well before it expires: the SDKs read the file again when credentials run out.
  const timer = setInterval(() => { try { write(); } catch (err) { log.warn('could not refresh a cloud token', { err: (err as Error).message }); } }, opts.refreshMs ?? Math.max(30_000, (ttl * 1000) / 3));
  timer.unref();
  let stopped = false;
  return {
    env, remove, notes,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      rmSync(folder, { recursive: true, force: true });
    },
  };
};

// Applies a session to an env: drops the static credentials it replaces, adds its own.
export const withSession = (base: NodeJS.ProcessEnv, s: CloudSession | null): NodeJS.ProcessEnv => {
  if (!s) return base;
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of s.remove) delete env[k];
  return { ...env, ...s.env };
};

