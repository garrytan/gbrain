/**
 * BrainEngine parity: the credential reads a remote get_skill_policy and a queued remote job make for the principal that
 * asked: an OAuth client or a legacy token (readOAuthClientMemberGrant, readAccessTokenMemberGrant, the two receipt grant
 * reads, readSharedSkillPolicyRow, and the job principal read), called over MCP http with a publisher grant.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) a remote
 *    get_skill_policy answers the stored publication policy to a live OAuth publisher client and to a live legacy-token
 *    publisher, and refuses a client with read scope only, a deleted client, a client whose stored grant dropped the
 *    operation or the publisher scope, and a revoked token, each with its own message. The principal check of a queued
 *    remote job (assertCurrentRemoteJobPrincipal) reads an OAuth client through readJobPrincipal alone: it answers for a
 *    live admin client, denies a deleted one and a client that lost admin, and never reads the client row whole. The
 *    row readJobPrincipal returns for an OAuth client carries the tool and source binding an agent job checks.
 *    No remote path selects the OAuth client's secret hash: the client row's whole read (readOauthClient) is never
 *    called, and no answer, log line or member result holds the stored secret hash.
 *  - Regression: authorizeSkillRead read the client through readOauthClient, the whole row with its secret hash, which a
 *    served client never sends for a remote caller (owner-ipc/routes.ts OWNER_IPC_REMOTE_DENY), so a remote
 *    get_skill_policy by an OAuth client failed there; a queued job's principal check read the same row. The check now
 *    reads the five-column grant (readOAuthClientMemberGrant) and the job principal row (readJobPrincipal).
 *  - Why existing coverage misses it: shared-skills tests run on PGLite only, and the served parity files read with a
 *    legacy token, which never touched the client row.
 *  - Seam: GBRAIN_HOME through withEnv (the local writer registration lives under it). Generated values are reduced to their shape.
 *  - S5 makes no per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms, type ParityBackend } from './harness.ts';
import { servedOwnerOf } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { RUST_ENGINE_MEMBERS } from '../../src/core/rust-engine/members.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../../src/core/token-mint.ts';
import { setSharedSkillPolicy } from '../../src/core/shared-skills/policy.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';
import { assertCurrentRemoteJobPrincipal, type RemoteJobAuthority } from '../../src/core/minions/submission-authority.ts';

const { parityTest } = parityArms(testBackends());

const SECRET_MARKER = 'sha256-secret-marker-acme-example';
const OPS = ['get_skill_policy'];
const PUBLISHER = ['read', 'admin', 'skill_publisher'];
const POLICY = { version: 1 as const, enabled: true, classes: ['prose' as const], audiences: ['readers'], requirements: [], allow_follow: true };
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** The members that return the OAuth client row whole, secret hash included. */
const WHOLE_ROW_READS = ['readOauthClient', 'listOauthClients', 'readOauthClientForUpdate'];

async function inFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-oauth-principal-'));
  try { return await withEnv({ GBRAIN_HOME: home }, fn); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

function local(engine: BrainEngine): OperationContext {
  return { engine, config: { engine: engine.kind }, remote: false, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}

/** Fixture: the arm reset empties the singletons a brain gets at schema install; put them back (the Rust brain keeps its own). */
async function installSingletons(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  if (backend === 'rust') return;
  await engine.executeRaw('INSERT INTO trust_policy_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  await engine.executeRaw('INSERT INTO shared_skill_state(singleton) VALUES(1) ON CONFLICT DO NOTHING');
}

/** Fixture: a stored publication policy for the default source (the Rust arm's brain has one source already). */
async function storePolicy(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await installSingletons(engine, backend);
  await registerServeLocalWriters(engine);
  await setSharedSkillPolicy(local(engine), 'default', POLICY, null);
}

type Auth = { token: string; clientId: string; principal: { kind: 'oauth_client' | 'legacy_token'; id: string }; sourceId: string; allowedSources: string[];
  scopes: string[]; allowedOperations: string[]; readsUnscoped: false; createdAt: null };

function authOf(kind: Auth['principal']['kind'], id: string, scopes = PUBLISHER, allowedOperations = OPS): Auth {
  return { token: '', clientId: id, principal: { kind, id }, sourceId: 'default', allowedSources: ['default'], scopes, allowedOperations, readsUnscoped: false, createdAt: null };
}

/** An OAuth client with a stored secret hash, a stored scope and operation grant. */
async function oauthClient(engine: BrainEngine, id: string, over: Record<string, unknown> = {}): Promise<Auth> {
  await engine.insertOauthClient({ client_id: id, client_name: id, client_secret_hash: SECRET_MARKER, scope: PUBLISHER.join(' '), source_id: 'default',
    allowed_operations: OPS, ...over } as never);
  return authOf('oauth_client', id);
}

/** The text of a value, bigints included. */
function text(value: unknown): string {
  try { return JSON.stringify(value ?? null, (_k, v) => typeof v === 'bigint' ? v.toString() : v) ?? ''; } catch { return String(value); }
}

/** Every member `engine` runs, and the members whose result held the secret hash marker. */
interface Watch { engine: BrainEngine; seen: Set<string>; leaked: Set<string>; stop(): void }

/**
 * `engine` wrapped to record the members called on it (a transaction's too) and the members whose result carries the
 * secret hash; on a served arm the brain server's engine is watched the same way, so what the server reads for the
 * client counts. `stop` puts the server's members back.
 */
function watch(engine: BrainEngine): Watch {
  const seen = new Set<string>();
  const leaked = new Set<string>();
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      const own = Object.getOwnPropertyDescriptor(t, prop);
      if (own !== undefined && own.configurable === false && own.writable === false) return value;
      return (...args: unknown[]) => {
        seen.add(prop);
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(t, args);
        return result instanceof Promise ? result.then(v => { if (text(v).includes(SECRET_MARKER)) leaked.add(prop); return v; }) : result;
      };
    },
  });
  const owner = servedOwnerOf(engine) as Record<string, unknown> | undefined;
  const restore: Array<() => void> = [];
  for (const member of owner ? Object.keys(RUST_ENGINE_MEMBERS) : []) {
    const original = owner![member];
    if (typeof original !== 'function') continue;
    owner![member] = function (this: unknown, ...args: unknown[]) {
      seen.add(`owner:${member}`);
      const result = (original as (...a: unknown[]) => unknown).apply(this === undefined ? owner : this, args);
      return result instanceof Promise ? result.then(v => { if (text(v).includes(SECRET_MARKER)) leaked.add(`owner:${member}`); return v; }) : result;
    };
    restore.push(() => { owner![member] = original; });
  }
  return { engine: wrap(engine), seen, leaked, stop: () => { for (const undo of restore) undo(); } };
}

/** Everything written to the console while `run` runs. */
async function consoleOf(run: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const names = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const keep = Object.fromEntries(names.map(k => [k, console[k]]));
  for (const k of names) console[k] = (...args: unknown[]) => { lines.push(args.map(text).join(' ')); };
  try { await run(); } finally { Object.assign(console, keep); }
  return lines.join('\n');
}

/** One MCP call over http: the answer (or the refusal's code and message) and, in `seen`, the whole encoded result and the console text. */
async function http(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth: Auth, seen: string[]): Promise<Record<string, unknown>> {
  let result: Awaited<ReturnType<typeof dispatchToolCall>> | undefined;
  const logs = await consoleOf(async () => {
    result = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', sourceId: auth.sourceId, admissionOrigin: 'interactive',
      takesHoldersAllowList: ['world'], auth } as never);
  });
  seen.push(JSON.stringify(result), logs);
  const body = JSON.parse(result!.content[0]!.text) as Record<string, unknown>;
  if (result!.isError === true) {
    const code = String(body.code ?? body.error);
    if (code === 'engine_capability_missing') throw body;
    return { ok: false, code, message: body.message ?? null };
  }
  return { ok: true, body };
}

/** `value` with every uuid replaced by its kind, so two runs compare equal. */
function generic(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UUID_G, '<uuid>');
  if (Array.isArray(value)) return value.map(generic);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, generic(v)]));
  return value;
}

const POLICY_READ = { schema_version: 2, publication_enabled: false, policy: POLICY };

parityTest('a live OAuth publisher client and a live legacy-token publisher read the stored policy remotely, and no client secret is read', {
  methods: ['readOAuthClientMemberGrant', 'readAccessTokenMemberGrant', 'readOAuthClientReceiptGrant', 'readAccessTokenReceiptGrant', 'readSharedSkillPolicyRow'],
}, (engine, backend) => inFreshHome(async () => {
  await storePolicy(engine, backend);
  const client = await oauthClient(engine, 'client-publisher-alice-example');
  const minted = await mintLegacyToken(engine, { name: 'token-publisher-alice-example', scopes: PUBLISHER, sourceGrant: ['default'], takesHolders: ['world'], allowedOperations: OPS });
  const watched = watch(engine);
  const seen: string[] = [];
  try {
    const viaClient = await http(watched.engine, 'get_skill_policy', { source_id: 'default' }, client, seen);
    const viaToken = await http(watched.engine, 'get_skill_policy', { source_id: 'default' }, authOf('legacy_token', minted.id), seen);
    expect(viaClient).toMatchObject({ ok: true, body: POLICY_READ });
    expect(viaToken).toMatchObject({ ok: true, body: POLICY_READ });
    // Condition: no served path selects the client's secret hash: the whole row read is never called (here or on the brain server),
    // and neither an answer, a log line nor any member result carries the stored hash.
    expect([...watched.seen].filter(m => WHOLE_ROW_READS.includes(m.replace(/^owner:/, '')))).toEqual([]);
    expect([...watched.leaked]).toEqual([]);
    expect(seen.join('\n')).not.toContain(SECRET_MARKER);
    return generic({ viaClient, viaToken });
  } finally { watched.stop(); }
}));

parityTest('a remote get_skill_policy refuses a read-only client, a deleted client, a client whose stored grant dropped the operation or the publisher scope, and a revoked token', {
  methods: ['readOAuthClientMemberGrant', 'readAccessTokenMemberGrant', 'readOAuthClientReceiptGrant'],
}, (engine, backend) => inFreshHome(async () => {
  await storePolicy(engine, backend);
  const seen: string[] = [];
  const ask = (auth: Auth) => http(engine, 'get_skill_policy', { source_id: 'default' }, auth, seen);
  const readOnly = authOf('oauth_client', 'client-reader-alice-example', ['read'], ['get_skill_policy']);
  await oauthClient(engine, readOnly.clientId, { scope: 'read' });
  const deleted = await oauthClient(engine, 'client-deleted-alice-example', { deleted_at: new Date('2026-01-01T00:00:00Z') });
  const narrowed = await oauthClient(engine, 'client-narrowed-alice-example', { allowed_operations: ['get_skill'] });
  // Admitted with the publisher grant, stored without the scope: the stored grant, not the claim, decides.
  const dropped = await oauthClient(engine, 'client-dropped-alice-example', { scope: 'read admin' });
  const minted = await mintLegacyToken(engine, { name: 'token-revoked-alice-example', scopes: PUBLISHER, sourceGrant: ['default'], takesHolders: ['world'], allowedOperations: OPS });
  await revokeLegacyTokenById(engine, minted.id);
  const result = { readOnly: await ask(readOnly), deleted: await ask(deleted), narrowed: await ask(narrowed), dropped: await ask(dropped),
    revoked: await ask(authOf('legacy_token', minted.id)) };
  // Every refusal is pinned by code and message, so a shared regression that changes either fails on every arm.
  const REVOKED = { ok: false, code: 'permission_denied', message: 'The shared skill reader grant was revoked or narrowed.' };
  expect(result).toMatchObject({
    readOnly: { ok: false, code: 'insufficient_scope', message: 'This operation requires an explicit shared-skills grant.' },
    deleted: REVOKED,
    narrowed: REVOKED,
    dropped: { ok: false, code: 'permission_denied', message: 'The current grant lacks skill_publisher or its base scope.' },
    revoked: { ok: false, code: 'permission_denied', message: 'The shared skill reader token was revoked.' },
  });
  expect(seen.join('\n')).not.toContain(SECRET_MARKER);
  return generic(result);
}));

/** A remote job's authority, as prepareRemoteJob builds it: only the principal and the grant fields the principal check reads. */
function jobAuthority(kind: 'oauth_client' | 'legacy_token', id: string): RemoteJobAuthority {
  return { version: 1, kind: 'remote_generic', principal: { kind, id }, payloadHash: 'a'.repeat(64),
    grant: { scopes: ['admin'], sourceId: 'default', allowedOperations: null, jobName: 'sync', sourceCreatedAt: '2026-01-01T00:00:00.000Z', canonicalRoot: '/srv/acme-example', worktreeRoot: null } } as RemoteJobAuthority;
}

/** `engine` where the OAuth client's whole row read throws: a check that still makes it fails. */
function withoutWholeClientRead(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, { get(t, prop, receiver) {
    if (prop === 'readOauthClient') return () => { throw new Error('readOauthClient is the whole client row, secret hash included; a job principal check must not read it'); };
    const value = Reflect.get(t, prop, receiver);
    return typeof value === 'function' ? value.bind(t) : value;
  } });
}

parityTest('the principal check of a queued remote job reads an OAuth client through readJobPrincipal alone, and that row carries the tool and source binding', {
  methods: ['readJobPrincipal', 'insertOauthClient'],
}, async engine => {
  await engine.insertOauthClient({ client_id: 'client-job-alice-example', client_name: 'client-job-alice-example', client_secret_hash: SECRET_MARKER, scope: 'read write admin',
    source_id: 'default' } as never);
  await engine.insertOauthClient({ client_id: 'client-job-agent-alice-example', client_name: 'client-job-agent-alice-example', client_secret_hash: SECRET_MARKER, scope: 'read agent',
    source_id: 'default', bound_tools: ['get_page'], bound_source_id: 'default', federated_read: ['default'], bound_max_concurrent: 1, delegated_namespace: 'job' } as never);
  await engine.insertOauthClient({ client_id: 'client-job-gone-alice-example', client_name: 'client-job-gone-alice-example', scope: 'read admin', source_id: 'default',
    deleted_at: new Date('2026-01-01T00:00:00Z') } as never);
  await engine.insertOauthClient({ client_id: 'client-job-reader-alice-example', client_name: 'client-job-reader-alice-example', scope: 'read', source_id: 'default' } as never);
  const strict = withoutWholeClientRead(engine);
  const check = (id: string) => assertCurrentRemoteJobPrincipal(strict, jobAuthority('oauth_client', id)).then(() => 'allowed', (e: { message?: string }) => e.message ?? 'refused');
  const row = async (id: string) => {
    const found = await engine.readJobPrincipal({ kind: 'oauth_client', id });
    return found && { keys: Object.keys(found).sort(), deleted: found.deleted_at != null, scope: found.scope, bound_tools: found.bound_tools, bound_source_id: found.bound_source_id };
  };
  const result = { live: await check('client-job-alice-example'), gone: await check('client-job-gone-alice-example'), reader: await check('client-job-reader-alice-example'),
    missing: await check('client-job-missing-alice-example'),
    rows: { admin: await row('client-job-alice-example'), agent: await row('client-job-agent-alice-example'), missing: await row('client-job-missing-alice-example') } };
  expect(result.live).toBe('allowed');
  expect(result.gone).toContain('OAuth client is missing or revoked');
  expect(result.missing).toContain('OAuth client is missing or revoked');
  expect(result.reader).toContain('the original grant and current principal must both authorize this source and admin operation');
  expect(result.rows.agent).toMatchObject({ bound_tools: ['get_page'], bound_source_id: 'default' });
  expect(result.rows.agent!.keys).toEqual(['allowed_operations', 'bound_slug_prefixes', 'bound_source_id', 'bound_tools', 'client_id', 'deleted_at', 'scope', 'source_id', 'surface']);
  expect(JSON.stringify(result)).not.toContain(SECRET_MARKER);
  return result;
});
