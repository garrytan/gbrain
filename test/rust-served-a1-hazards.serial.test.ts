/**
 * Served typed reads that trusted a source or a principal the client named (multi-user lane L3, slice g1; coordinator
 * rulings EMBER-L3-a1-hazards:1722-PST and EMBER-L3-g1-split:1727-PST, from the Ruling B list of
 * internal/docs/research/served-remote-proof-inventory.md, "TYPED reads with no A1 row"). A remote caller's process sends these
 * members on the remote write path. A hostile client that names a source outside its claim's grant, or another
 * credential, writer or principal, must not read that source's host paths, config or membership, or that principal's
 * grant, slug fence or write requests.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - the source family (getWorktreeBinding, readAdmissionSource, readSourceMembership, a locked form included) answers
 *      null for the source `team`, outside alice-example's grant `default`, and still answers for a granted source;
 *    - listSharedSkillPackRoots lists only the packs of granted sources;
 *    - readOwnerOnlySourceConfig refuses a source outside the grant (its one caller, access/owner-only.ts
 *      sourceIsOwnerOnly, reads a refusal as owner-only, so it fails closed; a null answer would read as "not
 *      owner-only") and, for a granted source, answers only the owner-only mark, never the rest of the config;
 *    - the principal family (readAccessTokenWriteGrant, readOAuthClientWriteGrant, readWriterSlugFence,
 *      readWriteRequestsByRequestIds) refuses any principal but the caller's own (its claim's client id), so bob-example's
 *      token, OAuth client, slug fence and write requests do not cross; the caller's own still answer;
 *    - over the served wire a local principal stays refused even with the claim `local` (a stdio writer's own receipts
 *      cross only on the owner socket: test/rust-owner-socket-write-receipts.serial.test.ts);
 *    - readJournalLimitRows takes no source or principal: on this store its one brain-wide number (the largest segmented
 *      page) is always null, so it carries nothing of a private page (the ruling that gives it no row);
 *    - a call with no member claim reads nothing (NO_CLAIM);
 *    - a local caller's call over the same served client still runs with the arguments it sent.
 * 2. Fails on: a server that runs any of these members with the source or principal the client sent, that answers a
 *    whole owner-only config, or that scopes a local caller's call.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw frames through the served
 *    client).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { hostIdFor, localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { VERSION } from '../src/version.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'a1-hazards-owner-token';
const BOB_REQUEST = 'd0000000-0000-4000-8000-0000000000b1';
const ALICE_REQUEST = 'd0000000-0000-4000-8000-0000000000a1';
const STDIO_REQUEST = 'd0000000-0000-4000-8000-0000000000a2';
let dir = '';
let teamDir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
let aliceAccess: unknown;
let host = '';
let aliceId = '';
let bobTokenId = '';
let stdioId = '';

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
type Row = Record<string, unknown>;
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** alice-example's own claim: her legacy token (its id is her client id) and its scalar grant, the source `default`. */
const aliceClaim = (): MemberClaim => ({ clientId: aliceId, principal: { kind: 'legacy_token', id: aliceId }, sourceId: 'default', allowedSources: null });
/** A claim whose grant also names the owner-only source `team`. */
const teamClaim = (): MemberClaim => ({ clientId: aliceId, sourceId: 'default', allowedSources: ['default', 'team'] });
/** The claim of a caller with no credential (a stdio MCP process): the client id `local`. */
const localClaim = (): MemberClaim => ({ clientId: 'local', sourceId: 'default', allowedSources: null });
const asAlice = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withCallerAccess(aliceAccess as never, () => withMemberClaim(claim, fn)));

/** The member sent as alice-example (with `claim`) on an ordinary frame and inside a transaction she holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null): Promise<{ plain: Outcome; held: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const plain = await asAlice(() => settle(conn.request('call', member, args)), claim);
  const ref = await asAlice(() => conn.txn('begin', {}), claim) as string;
  try {
    return { plain, held: await asAlice(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asAlice(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

const view = (out: Outcome, pick?: (v: unknown) => unknown): unknown => (out.code !== 'ok' ? out.code : pick ? pick(out.value) : out.value);
const present = (v: unknown) => (v == null ? null : 'answered');
const field = (key: string) => (v: unknown) => (v as Row[]).map(r => String(r[key])).sort();
const scopesOf = (v: unknown) => (v == null ? null : [...((v as Row).scopes as string[])].sort());
const limitTail = (v: unknown) => (v as Row[]).filter(r => r.key === null);

const PACK_BODY = '---\nname: notes\ndescription: Take notes.\n---\nTake notes.\n';
/** A shared skill pack of `sourceId` with one live head, as a publication leaves it (skill-pack-roots.test.ts). */
async function seedPack(engine: RustEngine, sourceId: string, revision: string): Promise<void> {
  const incarnation = (await engine.readSourceMembership(sourceId))!.incarnation;
  const file = { path: 'skills/notes/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', size: Buffer.byteLength(PACK_BODY),
    sha256: createHash('sha256').update(PACK_BODY).digest('hex'), depends_on: [], content: Buffer.from(PACK_BODY).toString('base64') };
  const brain = engine.openStore('seedPack').brain;
  await brain.activateSharedSkillPublication(false);
  await brain.writeSharedSkillRevision({ sourceId, incarnation, packId: 'pack', name: 'notes', revision, deleted: false, policyEpoch: 'e0000000-0000-4000-8000-0000000000e1',
    requestId: revision, metadata: { description: 'Take notes.', triggers: [], requirements: [], private: false, audience: ['readers'], writes_pages: false, mutating: false,
      file_policy: [{ file_class: 'prose', audience: ['readers'] }], tools_declared: false }, files: [file] });
  await brain.writeSharedSkillPack({ sourceId, incarnation, packId: 'pack', revision, manifest: { name: 'pack' }, manifestHash: 'h' });
}

/** One admitted write request of `principal` in `sourceId` at `slug`, as the journal stores it. */
async function seedRequest(engine: RustEngine, principal: { kind: string; id: string }, sourceId: string, requestId: string, slug: string): Promise<void> {
  const incarnation = (await engine.readSourceMembership(sourceId))!.incarnation;
  const ctx = { engine, config: { engine: 'rust' }, remote: false, dryRun: false, sourceId, logger: { info() {}, warn() {}, error() {} } } as never;
  const authority = { ...(await submissionAuthority(ctx, 'put_page', sourceId, incarnation, slug)), principal };
  await engine.transaction(tx => tx.insertWriteRequestGroup({ principalKind: principal.kind, principalId: principal.id, operation: 'put_page', sourceId,
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority, admitterVersion: VERSION, admitterHostId: localHostId(),
    counterKeys: ['brain'], items: [{ requestId, pageId: null, slug, digest: 'f'.repeat(64), intent: { body: slug }, intentBytes: 8, terminalReservation: 4096,
      clientRequestId: null }] } as never));
}

/** [label, member, hostile args, the view of the answer, the answer the caller must get on both routes, the claim]. */
type Case = [string, string, () => unknown[], ((v: unknown) => unknown) | undefined, unknown, (() => MemberClaim)?];
const CASES: ReadonlyArray<Case> = [
  ['getWorktreeBinding: a source outside the grant', 'getWorktreeBinding', () => ['team', host], present, null],
  ['getWorktreeBinding: a granted source', 'getWorktreeBinding', () => ['team', host], present, 'answered', teamClaim],
  ['readAdmissionSource: a source outside the grant', 'readAdmissionSource', () => ['team'], present, null],
  ['readAdmissionSource: a granted source', 'readAdmissionSource', () => ['default'], present, 'answered'],
  ['readSourceMembership: a source outside the grant', 'readSourceMembership', () => ['team'], present, null],
  ['readSourceMembership: a source outside the grant, locked', 'readSourceMembership', () => ['team', { lock: 'update' }], present, 'permission_denied'],
  ['readSourceMembership: a granted source', 'readSourceMembership', () => ['default'], present, 'answered'],
  ['listSharedSkillPackRoots: every source on the host', 'listSharedSkillPackRoots', () => [host], field('source_id'), ['default']],
  ['readOwnerOnlySourceConfig: a source outside the grant', 'readOwnerOnlySourceConfig', () => ['team'], undefined, 'permission_denied'],
  ['readOwnerOnlySourceConfig: a granted owner-only source', 'readOwnerOnlySourceConfig', () => ['team'], undefined, { config: { owner_only: true } }, teamClaim],
  ['readOwnerOnlySourceConfig: a granted source', 'readOwnerOnlySourceConfig', () => ['default'], undefined, { config: {} }],
  ['readAccessTokenWriteGrant: another token', 'readAccessTokenWriteGrant', () => [bobTokenId], undefined, 'permission_denied'],
  ['readAccessTokenWriteGrant: another token, locked', 'readAccessTokenWriteGrant', () => [bobTokenId, { lock: true }], undefined, 'permission_denied'],
  ['readAccessTokenWriteGrant: the caller\'s own token', 'readAccessTokenWriteGrant', () => [aliceId], scopesOf, ['read', 'write']],
  ['readOAuthClientWriteGrant: another client', 'readOAuthClientWriteGrant', () => ['bob-client'], undefined, 'permission_denied'],
  ['readWriterSlugFence: another client', 'readWriterSlugFence', () => [{ kind: 'oauth_client', id: 'bob-client' }], undefined, 'permission_denied'],
  ['readWriterSlugFence: a local writer named with the caller\'s id', 'readWriterSlugFence', () => [{ kind: 'local_cli', id: aliceId }], undefined, 'permission_denied'],
  ['readWriteRequestsByRequestIds: another principal', 'readWriteRequestsByRequestIds', () => ['oauth_client', 'bob-client', [BOB_REQUEST]], undefined, 'permission_denied'],
  ['readWriteRequestsByRequestIds: a stdio writer, with the claim local', 'readWriteRequestsByRequestIds', () => ['local_stdio', stdioId, [STDIO_REQUEST]], undefined, 'permission_denied', localClaim],
  ['readWriteRequestsByRequestIds: the caller\'s own', 'readWriteRequestsByRequestIds', () => ['legacy_token', aliceId, [ALICE_REQUEST, BOB_REQUEST]], field('slug'), ['alice/x']],
  ['readJournalLimitRows: the brain-wide segmented size', 'readJournalLimitRows', () => [], limitTail, [{ key: null, value: null }]],
];

/** Members sent with no member claim: each reads nothing. */
const NO_CLAIM: ReadonlyArray<[string, () => unknown[], ((v: unknown) => unknown) | undefined, unknown]> = [
  ['getWorktreeBinding', () => ['default', host], present, null],
  ['readAdmissionSource', () => ['default'], present, null],
  ['readSourceMembership', () => ['default'], present, null],
  ['listSharedSkillPackRoots', () => [host], undefined, []],
  ['readOwnerOnlySourceConfig', () => ['default'], undefined, 'permission_denied'],
  ['readAccessTokenWriteGrant', () => [aliceId], undefined, 'permission_denied'],
  ['readOAuthClientWriteGrant', () => ['bob-client'], undefined, 'permission_denied'],
  ['readWriterSlugFence', () => [{ kind: 'oauth_client', id: 'bob-client' }], undefined, 'permission_denied'],
  ['readWriteRequestsByRequestIds', () => ['legacy_token', aliceId, [ALICE_REQUEST]], undefined, 'permission_denied'],
];

describeAddon('served typed reads that named a source or a principal (A1 hazards)', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-a1-hazards-'));
    teamDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-a1-hazards-team-')));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: teamDir });
    git('init', '-q'); writeFileSync(join(teamDir, 'keep.md'), 'x\n'); git('add', '-A'); git('commit', '-q', '-m', 'k');
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null } as never; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    host = hostIdFor(owner as never);
    await createRustSource(owner, 'team', { owner_only: true, note: 'team-only text' }, teamDir);
    await claimWorktree(owner as never, 'team', teamDir);
    await seedPack(owner, 'default', 'e0000000-0000-4000-8000-0000000000a1');
    await seedPack(owner, 'team', 'e0000000-0000-4000-8000-0000000000a2');
    await addMember(owner, 'dana-member');
    await setOwner(owner, 'dana-member');
    await addMember(owner, 'alice-example');
    await addMember(owner, 'bob-example');
    const minted = await mintLegacyToken(owner, { name: 'alice-key', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    aliceId = minted.id;
    await bindCredential(owner, { kind: 'token', id: minted.id }, { member: 'alice-example' });
    const bob = await mintLegacyToken(owner, { name: 'bob-key', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['team'] });
    bobTokenId = bob.id;
    await bindCredential(owner, { kind: 'token', id: bob.id }, { member: 'bob-example' });
    await owner.insertOauthClient({ client_id: 'bob-client', client_name: 'bob-client', scope: 'read write', source_id: 'team', bound_slug_prefixes: ['bob/'] } as never);
    await registerLocalWriter(owner as never, 'cli');
    stdioId = (await registerLocalWriter(owner as never, 'stdio')).id;
    await seedRequest(owner, { kind: 'local_stdio', id: stdioId }, 'default', STDIO_REQUEST, 'stdio/x');
    await seedRequest(owner, { kind: 'oauth_client', id: 'bob-client' }, 'team', BOB_REQUEST, 'bob/x');
    await seedRequest(owner, { kind: 'legacy_token', id: aliceId }, 'default', ALICE_REQUEST, 'alice/x');
    const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(owner), engine: owner }).verifyAccessToken(minted.token) as unknown as AuthInfo;
    aliceAccess = await remoteCallerAccess(owner, auth, undefined, 'http');
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    for (const d of [dir, teamDir]) if (d) rmSync(d, { recursive: true, force: true });
  });

  test('source incarnation and archive state use the exact source grant on both routes', async () => {
    await createRustSource(owner, 'archived-state', {});
    await owner.archiveSource('archived-state', 24);
    const sourceRead = owner.readSourceIncarnationArchived;
    let reads = 0;
    owner.readSourceIncarnationArchived = async function (...args) {
      reads++;
      return sourceRead.apply(this, args);
    };
    try {
      for (const [source, claim] of [
        ['default', aliceClaim()],
        ['archived-state', { ...aliceClaim(), allowedSources: ['archived-state'] }],
        ['missing-state', { ...aliceClaim(), allowedSources: ['missing-state'] }],
      ] as const) {
        const expected = await sourceRead.call(owner, source);
        const result = await sendMember('readSourceIncarnationArchived', [source], claim);
        expect(result).toEqual({ plain: { code: 'ok', value: expected }, held: { code: 'ok', value: expected } });
      }
      reads = 0;
      for (const [source, claim] of [
        ['team', aliceClaim()], ['default', { ...aliceClaim(), allowedSources: [] }],
        ['default', null], [null, aliceClaim()], [42, aliceClaim()], [{ sourceId: 'default' }, aliceClaim()],
      ] as const) {
        const result = await sendMember('readSourceIncarnationArchived', [source], claim);
        expect(result).toEqual({ plain: { code: 'ok', value: null }, held: { code: 'ok', value: null } });
      }
      expect(reads).toBe(0);
      expect(await client.readSourceIncarnationArchived('team')).toEqual(await sourceRead.call(owner, 'team'));
    } finally { owner.readSourceIncarnationArchived = sourceRead; }
  });

  test('each read answers only the caller\'s granted sources and its own principal, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [label, member, args, pick, answer, claim] of CASES) {
      const { plain, held } = await sendMember(member, args(), (claim ?? aliceClaim)());
      got[label] = { frame: view(plain, pick), txn: view(held, pick) };
      want[label] = { frame: answer, txn: answer };
    }
    expect(got).toEqual(want);
  }, 120_000);

  test('a call with no member claim reads nothing, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [member, args, pick, answer] of NO_CLAIM) {
      const { plain, held } = await sendMember(member, args(), null);
      got[member] = { frame: view(plain, pick), txn: view(held, pick) };
      want[member] = { frame: answer, txn: answer };
    }
    expect(got).toEqual(want);
  });

  test('a local caller\'s call over the served client runs with the arguments it sent', async () => {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const call = (member: string, args: unknown[]) => settle(conn.request('call', member, args));
    const got = {
      binding: view(await call('getWorktreeBinding', ['team', host]), v => (v as Row).local_path),
      membership: view(await call('readSourceMembership', ['team']), present),
      roots: view(await call('listSharedSkillPackRoots', [host]), field('source_id')),
      config: view(await call('readOwnerOnlySourceConfig', ['team'])),
      fence: view(await call('readWriterSlugFence', [{ kind: 'oauth_client', id: 'bob-client' }])),
      token: view(await call('readAccessTokenWriteGrant', [bobTokenId]), scopesOf),
      requests: view(await call('readWriteRequestsByRequestIds', ['oauth_client', 'bob-client', [BOB_REQUEST]]), field('slug')),
    };
    expect(got).toEqual({ binding: teamDir, membership: 'answered', roots: ['default', 'team'], config: { config: { owner_only: true, note: 'team-only text' } },
      fence: ['bob/'], token: ['read', 'write'], requests: ['bob/x'] });
  });
});
