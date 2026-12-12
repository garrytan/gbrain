/**
 * BrainEngine parity: a remote schema 2 shared-skill catalog read (rust-engine/served/remote-whole-ops.ts
 * REMOTE_WHOLE_OPERATIONS: list_skills and get_skill with schema_version 2, and get_skill_asset), called over MCP http
 * (dispatchToolCall with remote: true and a legacy token grant) against a brain that publishes two skills.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) a remote caller whose
 *    token holds read scope lists the nonempty catalog (page one carries a next cursor, page two ends it), reads one
 *    skill by its qualified id, and reads one approved asset of the exact revision. A malformed cursor and an unknown
 *    skill refuse with the same typed codes. The catalog's cursor key (the brain's token secret) is in no answer,
 *    notice or log line; that key's read is not one a remote caller's raw member call may send (OWNER_IPC_REMOTE_READS).
 *  - Regression: on the served arm (GBRAIN_TEST_RUST_SERVED=1, multi-user) the served client ran the catalog read
 *    itself, and its first member read (readSharedSkillCatalogIdentity, which carries the cursor key, or
 *    listSharedSkillCatalogHeads) was refused before it was sent, so a remote client of a served brain could not
 *    list or read a published skill. The three operations now cross as whole operations the brain server runs on the
 *    owner's floor, so the cursor key is never sent to the client.
 *  - Why existing coverage misses it: test/shared-skills-catalog.test.ts runs on PGLite only, and
 *    shared-skill-members.test.ts reads the catalog as the local owner, never as a remote caller.
 *  - Seam: GBRAIN_HOME through withEnv (the local writer registration lives under it). The skills are stored with
 *    the same fixture as shared-skill-members.test.ts. Generated values (ids, tokens, cursors) are reduced to their shape.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms, resetArm, type ParityBackend } from './harness.ts';
import { rustServedRequested, servedOwnerOf } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { SharedSkillRevisionWrite } from '../../src/core/engine-sql/shared-skill-members.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { OWNER_IPC_REMOTE_READS } from '../../src/core/rust-engine/owner-ipc/routes.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../../src/core/token-mint.ts';
import { addMember, bindCredential, disableMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { setSharedSkillPolicy } from '../../src/core/shared-skills/policy.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';

const { parityTest, arms } = parityArms(testBackends());

const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const REVISIONS: Record<string, string> = { notes: 'e0000000-0000-4000-8000-0000000000c1', plans: 'e0000000-0000-4000-8000-0000000000c5' };
const GUIDE = 'Read the notes guide.\n';
const SECRET_MARKER = 'sha256-secret-marker-acme-example';

async function inFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-skills-catalog-'));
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

function file(path: string, fileClass: 'prose' | 'reference', body: string) {
  return { path, file_class: fileClass, audience: ['readers'], media_type: 'text/markdown', size: Buffer.byteLength(body),
    sha256: createHash('sha256').update(body).digest('hex'), depends_on: [], content: Buffer.from(body).toString('base64') };
}

/** One published revision of skill `name`: its SKILL.md (prose) and, for `notes`, a reference guide. */
function skillRevision(name: string, incarnation: string, policyEpoch: string): SharedSkillRevisionWrite {
  const body = `---\nname: ${name}\ndescription: Skill ${name}.\n---\nUse ${name}.\n`;
  const files = [file(`skills/${name}/SKILL.md`, 'prose', body), ...(name === 'notes' ? [file('skills/notes/references/guide.md', 'reference', GUIDE)] : [])];
  return { sourceId: 'default', incarnation, packId: 'pack', name, revision: REVISIONS[name]!, deleted: false, policyEpoch,
    requestId: name === 'notes' ? 'e0000000-0000-4000-8000-0000000000c2' : 'e0000000-0000-4000-8000-0000000000c6',
    metadata: { description: `Skill ${name}.`, triggers: [], requirements: [], private: false, audience: ['readers'], writes_pages: false, mutating: false,
      file_policy: [{ file_class: 'prose', audience: ['readers'] }, { file_class: 'reference', audience: ['readers'] }], tools_declared: false },
    files };
}

/** Fixture: store a revision and its head (the SQL arms under the publication guard; the Rust arm in its store). */
async function seedRevision(engine: BrainEngine, backend: ParityBackend, write: SharedSkillRevisionWrite): Promise<void> {
  if (backend === 'rust') { await (engine as unknown as RustEngine).openStore('seedRevision').brain.writeSharedSkillRevision(write); return; }
  await engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL session_replication_role = replica');
    await tx.writeSharedSkillRevision(write);
  });
}

type Auth = { token: string; clientId: string; principal: { kind: 'legacy_token'; id: string }; sourceId: string; allowedSources: string[]; scopes: string[];
  readsUnscoped: false; createdAt: null; member: null };

/** Everything written to the console while `run` runs, as one text. */
async function consoleOf(run: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const names = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const keep = Object.fromEntries(names.map(k => [k, console[k]]));
  for (const k of names) console[k] = (...args: unknown[]) => { lines.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); };
  try { await run(); } finally { Object.assign(console, keep); }
  return lines.join('\n');
}

/** One MCP call over http: the parsed answer (or the refusal code), and the whole encoded result and console text it came with. */
async function http(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth: Auth, seen: string[]): Promise<{ ok: boolean; body: any; code?: string }> {
  let result: Awaited<ReturnType<typeof dispatchToolCall>> | undefined;
  const logs = await consoleOf(async () => {
    result = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', sourceId: auth.sourceId, admissionOrigin: 'interactive',
      takesHoldersAllowList: ['world'], auth } as never);
  });
  seen.push(JSON.stringify(result), logs);
  const body = JSON.parse(result!.content[0]!.text);
  if (result!.isError === true) {
    const code = String(body.code ?? body.error);
    if (code === 'engine_capability_missing') throw body;
    return { ok: false, body, code };
  }
  return { ok: true, body };
}

/** `value` with every uuid replaced by its kind and every generated token reduced to a flag, so two arms compare equal. */
function generic(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UUID_G, '<uuid>');
  if (Array.isArray(value)) return value.map(generic);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'view_token' || k === 'next_cursor' ? typeof v === 'string' && v.length > 0 : generic(v)]));
  }
  return value;
}

/** Fixture: the brain publishes two skills (notes, with a reference guide, and plans) under one policy. */
async function publishTwoSkills(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await installSingletons(engine, backend);
  await registerServeLocalWriters(engine);
  const policy = { version: 1 as const, enabled: true, classes: ['prose' as const, 'reference' as const], audiences: ['readers'], requirements: [], allow_follow: true };
  const set = await setSharedSkillPolicy(local(engine), 'default', policy, null);
  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  for (const name of ['notes', 'plans']) await seedRevision(engine, backend, skillRevision(name, incarnation, set.policy_epoch));
  await engine.setConfig('mcp.publish_skills', 'true');
}

parityTest('a remote schema 2 catalog read lists, pages, reads a skill and one of its assets, and exposes no cursor key', {
  methods: ['readSharedSkillCatalogIdentity', 'listSharedSkillCatalogHeads', 'readSharedSkillRevision', 'readSharedSkillPolicyRow', 'readAccessTokenMemberGrant'],
}, (engine, backend) => inFreshHome(async () => {
  await publishTwoSkills(engine, backend);
  // The cursor key, read where the brain's store is (the owner on a served arm): no remote answer may carry it.
  const secret = (await ((servedOwnerOf(engine) ?? engine) as BrainEngine).readSharedSkillCatalogIdentity())!.token_secret;
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  const minted = await mintLegacyToken(engine, { name: 'skill-reader', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  const auth: Auth = { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId: 'default', allowedSources: ['default'],
    scopes: ['read'], readsUnscoped: false, createdAt: null, member: null };
  const seen: string[] = [];

  const first = await http(engine, 'list_skills', { schema_version: 2, limit: 1 }, auth, seen);
  const second = await http(engine, 'list_skills', { schema_version: 2, limit: 1, cursor: first.body.next_cursor }, auth, seen);
  const badCursor = await http(engine, 'list_skills', { schema_version: 2, limit: 1, cursor: 'not-a-cursor' }, auth, seen);
  const all = await http(engine, 'list_skills', { schema_version: 2 }, auth, seen);
  const notes = all.body.skills.find((s: { name: string }) => s.name === 'notes');
  const detail = await http(engine, 'get_skill', { schema_version: 2, qualified_id: notes.qualified_id }, auth, seen);
  const asset = await http(engine, 'get_skill_asset', { qualified_id: notes.qualified_id, revision: REVISIONS.notes, path: 'skills/notes/references/guide.md' }, auth, seen);
  const unknown = await http(engine, 'get_skill', { schema_version: 2, name: 'missing', pack_id: 'pack', source_id: 'default' }, auth, seen);
  const noAsset = await http(engine, 'get_skill_asset', { qualified_id: notes.qualified_id, revision: REVISIONS.notes, path: 'skills/notes/references/absent.md' }, auth, seen);

  // The cursor key's read stays off the remote wire: a remote caller's raw readSharedSkillCatalogIdentity is refused by the served client and the brain
  // server, both of which send only the members of OWNER_IPC_REMOTE_READS (owner-ipc/routes.ts) to a remote caller.
  expect(OWNER_IPC_REMOTE_READS.has('readSharedSkillCatalogIdentity')).toBe(false);
  const encoded = seen.join('\n');
  expect(encoded.includes(secret) || encoded.includes(Buffer.from(secret, 'hex').toString('base64url')) || encoded.includes(Buffer.from(secret, 'hex').toString('base64'))).toBe(false);
  expect(encoded).not.toContain('token_secret');
  expect(all.body.skills.map((s: { name: string; revision: string }) => [s.name, s.revision])).toEqual([['notes', REVISIONS.notes], ['plans', REVISIONS.plans]]);
  expect(Buffer.from(asset.body.content, 'base64').toString('utf8')).toBe(GUIDE);
  // The refusals by code, so a shared regression that changes a code fails on every arm.
  expect({ badCursor: badCursor.code, unknown: unknown.code, noAsset: noAsset.code })
    .toEqual({ badCursor: 'full_resync_required', unknown: 'skill_not_found', noAsset: 'skill_asset_not_found' });
  return generic({ first: first.body, second: second.body, badCursor: badCursor.code, all: all.body, detail: detail.body, asset: asset.body, unknown: unknown.code, noAsset: noAsset.code,
    leaked: false });
}));

// Value: protects=a remote reader that names a source learns that source's policy and incarnation; fails_when=the source status read runs raw SQL a Rust brain refuses, so the first page of a sourced list is refused; why_new=the cases above never pass source_id.
parityTest('a remote schema 2 list_skills that names its source answers the source status, and a source outside the grant answers none', {
  methods: ['readSharedSkillCatalogIdentity', 'listSharedSkillCatalogHeads', 'readSharedSkillPolicyRow', 'readAccessTokenMemberGrant'],
}, (engine, backend) => inFreshHome(async () => {
  await publishTwoSkills(engine, backend);
  const minted = await mintLegacyToken(engine, { name: 'skill-reader', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  const auth: Auth = { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId: 'default', allowedSources: ['default'],
    scopes: ['read'], readsUnscoped: false, createdAt: null, member: null };
  const seen: string[] = [];
  const named = await http(engine, 'list_skills', { schema_version: 2, source_id: 'default' }, auth, seen);
  const outside = await http(engine, 'list_skills', { schema_version: 2, source_id: 'absent-example' }, auth, seen);
  const paged = await http(engine, 'list_skills', { schema_version: 2, source_id: 'default', limit: 1 }, auth, seen);
  const next = await http(engine, 'list_skills', { schema_version: 2, source_id: 'default', limit: 1, cursor: paged.body.next_cursor }, auth, seen);
  expect(named.ok).toBe(true);
  expect(named.body.source_status).toMatchObject({ source_id: 'default', owner_only: false, policy_enabled: true, allow_follow: true });
  expect(outside.body.source_status).toBeNull();
  expect(next.body.source_status).toBeUndefined();
  return generic({ named: named.body, outside: outside.body, paged: paged.body, next: next.body });
}));

/** The skill names a remote list_skills answered, or the refusal code and its reason. */
function listed(c: { ok: boolean; body: any; code?: string }): unknown {
  return c.ok ? { answered: (c.body.skills as Array<{ name: string }>).map(x => x.name) } : { code: c.code, reason: c.body.reason ?? null };
}

describe("a member's claimed grant on a catalog read", () => {
  /**
   * A member's catalog read on a served route crosses with its claimed grant, and the brain server checks the claim against
   * the store before the op runs (served/remote-claim.ts verifyRemoteClaim, from owner-ipc/owner-ops.ts runOperation):
   * the honest claim of bob-example's read token lists the catalog; a claim that widens it to write is refused, reason
   * scope_widened. In process (PGLite, Postgres, a Rust arm that is not served) dispatch takes the scopes it is given, so
   * the widened grant lists the catalog. The revoked grant no longer matches its stored binding (access/caller.ts
   * memberIdentityFor), so on every arm it is nobody on a brain that serves several people and the requester-scope gate
   * refuses it before the catalog read runs or the claim is sent (requester_scope_required). The MCP HTTP layer verifies
   * the bearer before dispatch and refuses the revoked one on every arm.
   */
  test('a served route refuses a widened or revoked member claim before list_skills runs; in process the HTTP layer refuses the revoked bearer', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = arm.engine;
      await inFreshHome(async () => {
        await publishTwoSkills(engine, arm.backend);
        await addMember(engine, 'alice-example');
        await setOwner(engine, 'alice-example');
        await addMember(engine, 'bob-example');
        const minted = await mintLegacyToken(engine, { name: 'bob-skill-reader', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine });
        const honest = await provider.verifyAccessToken(minted.token) as unknown as Auth;
        const widened = { ...honest, scopes: ['read', 'write'] };
        const served = arm.backend === 'rust' && rustServedRequested();
        const seen: string[] = [];
        const answers: Record<string, unknown> = {
          honest: listed(await http(engine, 'list_skills', { schema_version: 2 }, honest, seen)),
          widened: listed(await http(engine, 'list_skills', { schema_version: 2 }, widened, seen)),
        };
        expect(await revokeLegacyTokenById(engine, minted.id)).toBe(true);
        const revoked = await http(engine, 'list_skills', { schema_version: 2 }, honest, seen);
        answers.revoked = listed(revoked);
        expect(String(revoked.body.message)).toContain('is bound to nobody, so list_skills was refused and nothing was read');
        answers.bearer = await provider.verifyAccessToken(minted.token).then(() => 'accepted', () => 'refused');
        expect(seen.join('\n')).not.toContain('token_secret');
        const both = { answered: ['notes', 'plans'] };
        // The dispatch gate refuses the revoked claim on every arm, before a served route sends it (the server's own
        // credential_revoked refusal is proved on the job reads, served-remote-jobs.test.ts).
        const gate = { code: 'requester_scope_required', reason: 'created_after' };
        expect(answers).toEqual(served
          ? { honest: both, widened: { code: 'permission_denied', reason: 'scope_widened' }, revoked: gate, bearer: 'refused' }
          : { honest: both, widened: both, revoked: gate, bearer: 'refused' });
      });
    }
  }, 240_000);
});

// Value: protects=skill discovery stops when the credential's member stops; fails_when=a disabled member still lists and reads published skills; why_new=existing cases revoke the credential or narrow its grant, never the member.
test('N3 a disabled member stops its bound token and client catalog reads', async () => {
  const failures: unknown[] = [];
  for (const arm of arms()) try {
    await resetArm(arm);
    const engine = arm.engine;
    await inFreshHome(async () => {
      await publishTwoSkills(engine, arm.backend);
      await addMember(engine, 'alice-example'); await setOwner(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      const minted = await mintLegacyToken(engine, { name: 'bob-skill-reader', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
      await engine.insertOauthClient({ client_id: 'bob-skill-client', client_name: 'bob-skill-client', client_secret_hash: SECRET_MARKER,
        scope: 'read', source_id: 'default', federated_read: ['default'], bound_max_concurrent: 1, delegated_namespace: 'none' } as never);
      await bindCredential(engine, { kind: 'client', id: 'bob-skill-client' }, { member: 'bob-example' });
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine });
      const token = await provider.verifyAccessToken(minted.token) as unknown as Auth;
      const clientAuth = { ...token, clientId: 'bob-skill-client', principal: { kind: 'oauth_client', id: 'bob-skill-client' } } as unknown as Auth;
      const seen: string[] = [];
      const read = async (auth: Auth): Promise<Record<string, unknown>> => listed(await http(engine, 'list_skills', { schema_version: 2 }, auth, seen)) as Record<string, unknown>;
      const before = { token: await read(token), client: await read(clientAuth) };
      await disableMember(engine, 'bob-example');
      const after: { token: { code?: string }; client: { code?: string } } = { token: await read(token), client: await read(clientAuth) };
      console.log(`N3 outcomes ${arm.backend}: ${JSON.stringify({ before, after })}`);
      expect(before).toEqual({ token: { answered: ['notes', 'plans'] }, client: { answered: ['notes', 'plans'] } });
      expect(after.token.code).toBe('permission_denied');
      expect(after.client.code).toBe('permission_denied');
    }); console.log(`N3 ${arm.backend}: PASS`);
  } catch (error) { console.error(`N3 ${arm.backend}: FAIL`, error); failures.push(error); }
  expect(failures).toEqual([]);
}, 240_000);
