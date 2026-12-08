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
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { rustServedRequested, servedOwnerOf } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { RUST_ENGINE_MEMBERS } from '../../src/core/rust-engine/members.ts';
import { rawServedPeer } from './served-raw-peer.ts';
import { recordServedCalls } from './rust-arm.ts';
import { servedConnectionOf } from '../../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { OWNER_RUN_OPERATION } from '../../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { addMember, bindCredential, getMember, disableMember, enableMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { STDIO, remoteCall } from './served-remote-read-fixtures.ts';
import { setSharedSkillPolicy } from '../../src/core/shared-skills/policy.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';
import { assertCurrentRemoteJobPrincipal, type RemoteJobAuthority } from '../../src/core/minions/submission-authority.ts';

const { parityTest, arms } = parityArms(testBackends());

type Conn = { request(kind: 'call' | 'fn', member: string, args: unknown[], opts?: { txn: string }): Promise<unknown>; txn(op: 'begin' | 'commit' | 'rollback', opts: { txn?: string }): Promise<unknown> };

/**
 * Served routes only: each of `frames` sent as a raw remote client call frame, outside a transaction and inside one the client
 * holds, ends in the same typed engine_capability_missing refusal, so the member lookups of a whole operation were not opened as
 * served reads. The control that the frame is well formed is the in-process answer on the other arms (the member runs there).
 */
async function rawFrameOutcomes(engine: BrainEngine, frames: Array<[string, unknown[]]>): Promise<Record<string, string>> {
  const conn = servedConnectionOf(engine) as unknown as Conn;
  const outcome = async (member: string, args: unknown[], txn?: string): Promise<string> => {
    try { await withRemoteCaller(true, () => conn.request('call', member, args, txn === undefined ? undefined : { txn })); return 'ok'; }
    catch (error) { return (error as { code?: string }).code ?? 'error'; }
  };
  const seen: Record<string, string> = {};
  for (const [member, args] of frames) seen[`${member} outside`] = await outcome(member, args);
  const ref = String(await conn.txn('begin', {}));
  try { for (const [member, args] of frames) seen[`${member} inside`] = await outcome(member, args, ref); }
  finally { await conn.txn('rollback', { txn: ref }).catch(() => undefined); }
  return seen;
}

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
  // Only the OAuth client grant read is reached on every route: on a served route a revoked token and a deleted client are refused by the
  // brain server's claim check before the handler reads their grants (the token and receipt grant reads are called by the cases above and below).
  methods: ['readOAuthClientMemberGrant'],
}, (engine, backend) => inFreshHome(async () => {
  await storePolicy(engine, backend);
  const served = backend === 'rust' && rustServedRequested();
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
  // Every refusal is pinned by code and message, so a shared regression that changes either fails on every arm. On a served route
  // get_skill_policy crosses whole and the brain server verifies the claimed credential against its stored grant first
  // (served/session.ts verifyRemoteClaim): a deleted or revoked credential, and a stored grant that dropped a claimed scope, are refused there
  // with the same permission_denied code and a narrower message (never an answer); a claim the grant still holds reaches the in-process check.
  const REVOKED = { ok: false, code: 'permission_denied', message: served ? 'The credential this call claims is revoked or unknown, so nothing ran.' : 'The shared skill reader grant was revoked or narrowed.' };
  expect(result).toMatchObject({
    readOnly: { ok: false, code: 'insufficient_scope', message: 'This operation requires an explicit shared-skills grant.' },
    deleted: REVOKED,
    narrowed: { ok: false, code: 'permission_denied', message: 'The shared skill reader grant was revoked or narrowed.' },
    dropped: { ok: false, code: 'permission_denied', message: served ? 'The call claimed a scope its credential\'s stored grant does not hold, so nothing ran.' : 'The current grant lacks skill_publisher or its base scope.' },
    revoked: { ok: false, code: 'permission_denied', message: served ? REVOKED.message : 'The shared skill reader token was revoked.' },
  });
  expect(seen.join('\n')).not.toContain(SECRET_MARKER);
  // The arms compare by code: the message differs by route, and is pinned above.
  return generic(Object.fromEntries(Object.entries(result).map(([who, r]) => [who, { ok: r.ok, code: r.code }])));
}));

/** alice-example owns the brain (a no-op once it does); dana-member is a member who does not. */
async function ensureMembers(engine: BrainEngine): Promise<void> {
  if ((await getMember(engine, 'alice-example')) === null) { await addMember(engine, 'alice-example'); await setOwner(engine, 'alice-example'); }
  if ((await getMember(engine, 'dana-member')) === null) await addMember(engine, 'dana-member');
}

/** A publisher token for `sources`, bound to `member` when given, as the server verifies it (the verified grant). */
async function tokenAs(engine: BrainEngine, name: string, member: string | null, sources: string[]): Promise<Record<string, unknown>> {
  const minted = await mintLegacyToken(engine, { name, scopes: PUBLISHER, sourceGrant: sources, takesHolders: ['world'], allowedOperations: OPS });
  if (member !== null) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as Record<string, unknown>;
}

const POLICY_ANSWER = { ok: true, body: { schema_version: 2, source_id: 'default', source_incarnation: '<uuid>', policy_epoch: '<uuid>', publication_enabled: false, policy: POLICY } };

/**
 * What the same callers get in process, pinned (a served route, where get_skill_policy crosses whole, must give exactly this, never more):
 * the no-claim caller (no grant at all) is refused, a token whose source grant does not hold the source is refused, and a publisher
 * token reads the stored policy whether its member is the owner or not (the policy is the publisher's, not a member's page).
 */
const POLICY_NO_MORE_THAN_IN_PROCESS = {
  'no claim': { ok: false, code: 'insufficient_scope' },
  'owner member': POLICY_ANSWER,
  'non-owner member': POLICY_ANSWER,
  'outside source grant': { ok: false, code: 'permission_denied' },
};

parityTest('a remote get_skill_policy gives a no-claim caller, a non-owner member and a token outside its source grant no more than the same caller gets in process', {
  methods: ['readAccessTokenMemberGrant', 'readSharedSkillPolicyRow'],
}, (engine, backend) => inFreshHome(async () => {
  await storePolicy(engine, backend);
  await ensureMembers(engine);
  const ctxOf = (auth: Record<string, unknown>) => ({ ...STDIO, transport: 'http', auth });
  const callers: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['no claim', STDIO, { source_id: 'default' }],
    ['owner member', ctxOf(await tokenAs(engine, 'token-owner-alice-example', 'alice-example', ['default'])), { source_id: 'default' }],
    ['non-owner member', ctxOf(await tokenAs(engine, 'token-member-dana-member', 'dana-member', ['default'])), { source_id: 'default' }],
    ['outside source grant', ctxOf(await tokenAs(engine, 'token-outside-bob-example', 'dana-member', ['widget-co'])), { source_id: 'default' }],
  ];
  const view: Record<string, unknown> = {};
  for (const [who, ctx, params] of callers) {
    const reply = await remoteCall(engine, 'get_skill_policy', params, ctx);
    view[who] = reply.error ? { ok: false, code: String(reply.body.code ?? reply.body.error) } : { ok: true, body: generic(reply.body) };
  }
  expect(view).toEqual(POLICY_NO_MORE_THAN_IN_PROCESS);
  return view;
}));

/** The owner-only source: both tokens' source grants cover it, so only the owner-only filter (shared-skills/policy.ts) keeps another member from it. */
const VAULT = 'acme-example';

parityTest('a remote get_skill_policy of an owner-only source answers the brain owner and not another member whose source grant covers it too', {
  methods: ['readAccessTokenMemberGrant', 'readSharedSkillPolicyRow'],
}, (engine, backend) => inFreshHome(async () => {
  await storePolicy(engine, backend);
  await createSource(engine, backend, VAULT, { owner_only: true });
  await setSharedSkillPolicy(local(engine), VAULT, POLICY, null);
  await ensureMembers(engine);
  const ctxOf = (auth: Record<string, unknown>) => ({ ...STDIO, transport: 'http', auth });
  // Each token's source grant is the vault itself (a policy read is for the caller's own source, persistence/authority.ts), so the grants cover it alike.
  const owner = ctxOf(await tokenAs(engine, 'token-owner-alice-example', 'alice-example', [VAULT]));
  const member = ctxOf(await tokenAs(engine, 'token-member-dana-member', 'dana-member', [VAULT]));
  const view: Record<string, unknown> = {};
  for (const [who, ctx] of [['owner', owner], ['non-owner', member]] as const) {
    const reply = await remoteCall(engine, 'get_skill_policy', { source_id: VAULT }, { ...ctx, sourceId: VAULT });
    view[who] = reply.error ? { ok: false, code: String(reply.body.code ?? reply.body.error) } : { ok: true, source: reply.body.source_id };
  }
  expect(view).toEqual({ owner: { ok: true, source: VAULT }, 'non-owner': { ok: false, code: 'permission_denied' } });
  return view;
}));

// Value: protects=a served no-claim caller is never answered as the brain's own stdio caller, whatever stdio registration or mcp.stdio_member the brain holds; fails_when=the server resolves a claim-less whole get_skill_policy under its own local writer or configured member and answers it; why_new=the harness client and owner share one home, so no case set a server-side registration and a configured stdio member the caller does not share
test('a no-claim get_skill_policy is refused, whole or as a raw frame, though the brain holds a stdio writer registration and a configured stdio member', async () => {
  for (const arm of arms()) await inFreshHome(async () => {
    const engine = arm.engine;
    // The plain cases here share their arms' state: a policy a case before this one stored is the policy to protect.
    await storePolicy(engine, arm.backend).catch((e: { code?: string }) => { if (e.code !== 'revision_conflict') throw e; });
    await ensureMembers(engine);
    await engine.setConfig('mcp.stdio_member', 'alice-example');
    const refusals: Record<string, unknown> = {};
    for (const [label, ctx] of [['bare', STDIO], ['named', { ...STDIO, stdioMember: 'alice-example' }]] as const) {
      const reply = await remoteCall(engine, 'get_skill_policy', { source_id: 'default' }, ctx);
      refusals[label] = { error: reply.error, answered: JSON.stringify(reply.body).includes('"policy"') };
    }
    expect(refusals).toEqual({ bare: { error: true, answered: false }, named: { error: true, answered: false } });
    if (arm.backend !== 'rust' || !rustServedRequested()) return;
    const conn = servedConnectionOf(engine) as unknown as Conn;
    for (const claim of [[{ auth: null }], []]) {
      const outcome = await withRemoteCaller(true, () => conn.request('fn', OWNER_RUN_OPERATION, ['get_skill_policy', { source_id: 'default' },
        { sourceId: 'default', transport: 'stdio', admissionOrigin: 'interactive' }, ...claim])).then(() => 'answered', (e: { code?: string }) => e.code ?? 'error');
      expect({ claim: claim.length, outcome: outcome === 'answered' ? outcome : 'refused' }).toEqual({ claim: claim.length, outcome: 'refused' });
    }
    // The same for a grant with the publisher's scopes and no credential principal (omitted or null): the skill reads need the grant's own principal,
    // so none of them falls back to the brain's stdio writer or configured member (shared-skills/policy.ts authorizeSkillRead).
    const publisher = { token: '', clientId: 'relay', scopes: ['read', 'write', 'admin', 'skill_publisher'] };
    for (const [label, name, params] of [['policy', 'get_skill_policy', { source_id: 'default' }], ['catalog', 'list_skills', { schema_version: 2 }]] as const) {
      for (const extra of [{}, { principal: null }]) {
        const outcome = await withRemoteCaller(true, () => conn.request('fn', OWNER_RUN_OPERATION, [name, params,
          { sourceId: 'default', transport: 'stdio', admissionOrigin: 'interactive' }, { auth: { ...publisher, ...extra } }])).then(() => 'answered', (e: { code?: string }) => e.code ?? 'error');
        expect({ label, principal: 'principal' in extra ? 'null' : 'omitted', outcome: outcome === 'answered' ? outcome : 'refused' }).toEqual({ label, principal: 'principal' in extra ? 'null' : 'omitted', outcome: 'refused' });
      }
    }
  });
}, 240_000);

test('the member lookups behind get_skill_policy are not served reads: raw remote readCredentialMemberId and listSourceRoutingRows frames still refuse, in and out of a held transaction', async () => {
  for (const arm of arms()) {
    if (arm.backend !== 'rust' || !rustServedRequested()) continue;
    const seen = await rawFrameOutcomes(arm.engine, [['readCredentialMemberId', [{ kind: 'token', id: 'token-dana-member' }]], ['listSourceRoutingRows', []]]);
    const refused = 'engine_capability_missing';
    expect(seen).toEqual({ 'readCredentialMemberId outside': refused, 'listSourceRoutingRows outside': refused,
      'readCredentialMemberId inside': refused, 'listSourceRoutingRows inside': refused });
  }
}, 240_000);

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

// Value: protects=queued work stops when its credential member stops; fails_when=accepted filesystem or agent work still authorizes after disable; why_new=existing principal tests only revoke credentials or narrow grants.
test('N2 disabled members cannot execute queued filesystem or agent jobs', async () => {
  const failures: unknown[] = [];
  for (const arm of arms()) try { await inFreshHome(async () => {
    const engine = arm.engine;
    const { prepareRemoteJob, prepareRemoteAgent, authorizeJobExecution } = await import('../../src/core/minions/submission-authority.ts');
    const { currentDelegationGrant } = await import('../../src/core/minions/delegated-policy.ts');
    const root = mkdtempSync(join(tmpdir(), 'gbrain-n2-root-'));
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init', '-q', root]);
      await createSource(engine, arm.backend, 'n2-source', {}, root);
      await addMember(engine, 'n2-member');
      const minted = await mintLegacyToken(engine, { name: 'n2-token', scopes: ['read', 'write', 'admin'], sourceGrant: ['n2-source'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'n2-member' });
      await engine.insertOauthClient({ client_id: 'n2-client', client_name: 'n2-client', scope: 'read write admin agent', source_id: 'n2-source',
        bound_tools: ['get_page'], bound_source_id: 'n2-source', federated_read: ['n2-source'], bound_max_concurrent: 1, delegated_namespace: 'job' } as never);
      await bindCredential(engine, { kind: 'client', id: 'n2-client' }, { member: 'n2-member' });
      const jobs: Array<{ name: string; data: Record<string, unknown>; submission_authority: unknown }> = [];
      for (const principal of [{ kind: 'legacy_token', id: minted.id }, { kind: 'oauth_client', id: 'n2-client' }]) {
        const ctx = { engine, remote: true, sourceId: 'n2-source', auth: { token: '', clientId: principal.id, principal, scopes: ['read', 'write', 'admin'], sourceId: 'n2-source' } } as OperationContext;
        for (const name of ['lint', 'sync', 'import', 'lint-fix']) {
          const prepared = await prepareRemoteJob(ctx, name, name === 'sync' ? { noPull: true } : {});
          jobs.push({ name, data: prepared.data, submission_authority: prepared.authority });
        }
      }
      const agentData = { source_id: 'n2-source', allowed_tools: ['get_page'], allowed_slug_prefixes: [] };
      const agentCtx = { engine, remote: true, sourceId: 'n2-source', auth: { token: '', clientId: 'n2-client', principal: { kind: 'oauth_client', id: 'n2-client' }, scopes: ['read', 'write', 'agent'], sourceId: 'n2-source' } } as OperationContext;
      jobs.push({ name: 'subagent', data: agentData, submission_authority: await prepareRemoteAgent(agentCtx, agentData) });
      const result = async () => {
        const seen: string[] = [];
        for (const job of jobs) seen.push(await authorizeJobExecution(engine, job as never).then(() => 'ok', e => e.code ?? e.name));
        seen.push(await currentDelegationGrant(engine, 'n2-client').then(() => 'ok', e => e.code ?? e.name));
        return seen;
      };
      expect(await result()).toEqual(Array(10).fill('ok'));
      await disableMember(engine, 'n2-member');
      const disabled = await result();
      console.log(`N2 outcomes ${arm.backend}: ${JSON.stringify(disabled)}`);
      expect(disabled).toEqual(Array(10).fill('permission_denied'));
      await enableMember(engine, 'n2-member');
      expect(await result()).toEqual(Array(10).fill('ok'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }); console.log(`N2 ${arm.backend}: PASS`); } catch (error) { console.error(`N2 ${arm.backend}: FAIL`, error); failures.push(error); }
  expect(failures).toEqual([]);
}, 240_000);

// T-C3: the raw member frame the served client refuses before sending (served/client.ts request) is refused by the
// server itself too, and the owner member never runs (recordServedCalls): a client that skipped its own check gains nothing.
test('T-C3 the server itself refuses the raw readCredentialMemberId and listSourceRoutingRows frame and the owner never runs it', async () => {
  for (const arm of arms()) {
    if (arm.backend !== 'rust' || !rustServedRequested()) continue;
    const engine = arm.engine;
    const peer = await rawServedPeer(engine);
    expect(peer).toBeDefined();
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    recordServedCalls(engine, calls, refusals);
    try {
      const answers: string[] = [];
      for (const [member, args] of [['readCredentialMemberId', [{ kind: 'token', id: 'token-dana-member' }]], ['listSourceRoutingRows', []]] as Array<[string, unknown[]]>) {
        const answer = await peer!.call(member, args);
        answers.push(answer.ok ? 'ok' : answer.code ?? 'error');
      }
      expect(answers.every(code => code === 'engine_capability_missing')).toBe(true);
      expect(calls.size).toBe(0);
    } finally {
      peer!.close();
      recordServedCalls(engine, new Set(), []);
    }
  }
}, 240_000);
