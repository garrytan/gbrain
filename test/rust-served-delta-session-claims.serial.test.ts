/**
 * The delta session cursor a remote caller reads and writes over the served wire (multi-user lane L3, review round 23,
 * served/session-state-policy.ts): `readDeltaSessionRow`, `upsertSessionState` and the two session GC members cross for a remote
 * caller, and the brain server binds each to the caller's own source and session namespace, which it takes from the call's
 * member claim and never from the client's arguments.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the test asserts its store reports
 * `multiuser: true` and the client reports `served`.
 *
 * 1. Protects (hostile client, real engine calls through a served client, an owner-floor token):
 *    - a caller's own namespace reads and writes its own row, and a keyless caller's is the shared 'remote' one;
 *    - the namespace another member's claim names, the reserved 'local' one, a source outside the claim's, a call with no
 *      claim, a malformed call and a GC call with other arguments than delta's are all refused `permission_denied` and read or
 *      write nothing: another member's cursor is never read, advanced or created;
 *    - a local caller (no remote mark) is not narrowed.
 * 2. Fails on: a server that runs these members for a remote caller on the arguments the client chose.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, a real served client.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { memberClaimOf, withMemberClaim } from '../src/core/member-claim.ts';
import { MAX_ROWS_PER_CLIENT } from '../src/core/context/session-state.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'delta-session-claims-owner-token';
const SESSION = 'claims-session';
/** The age in days a first wake's GC passes (context/session-state.ts gcSessionContextState's default). */
const GC_AGE_DAYS = 7;
const WRITE = { standingEntities: [], surfacedSlugs: [], lastWakeAt: '2026-12-01T00:00:00.000000Z', replaceStanding: false, replaceCursorSlug: false,
  factsCursorAt: '2026-12-01T00:00:00.000000Z', factsCursorId: null, degradedWakes: 'reset' as const };
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;

/** The refusal's code and reason (`permission_denied:session_out_of_scope`), or `ok` when it answered. */
const outcomeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; reason?: string; message?: string }) => `${e.code ?? e.message}${e.reason ? `:${e.reason}` : ''}`);
/** `fn` as a remote caller whose operation context is `ctx` (a client id and a source), or with no claim when `ctx` is null. */
const remote = <T>(ctx: { clientId?: string; sourceId?: string; allowed?: string[] } | null, fn: () => Promise<T>): Promise<T> => withRemoteCaller(true, () =>
  ctx === null ? withMemberClaim(null, fn)
    : withMemberClaim(memberClaimOf({ auth: ctx.clientId === undefined ? undefined : { clientId: ctx.clientId, ...(ctx.allowed ? { allowedSources: ctx.allowed } : {}) } as never, sourceId: ctx.sourceId ?? 'default' }), fn));
const ownerRow = (source: string, client_id: string, session = SESSION) => owner.readDeltaSessionRow(source, client_id, session);

describeAddon('the delta session cursor a remote caller reaches over the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-delta-claims-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the owner runs multi-user and the client is a served client', () => {
    expect({ multiuser: owner.openStore('delta-session-claims').multiuser, served: client.capabilities.has('served') }).toEqual({ multiuser: true, served: true });
  });

  test('a caller reads and writes its own namespace; a keyless caller has the shared remote one', async () => {
    const a = { clientId: 'member-a-client' };
    expect(await outcomeOf(remote(a, () => client.upsertSessionState('default', 'member-a-client', SESSION, WRITE)))).toBe('ok');
    expect(await outcomeOf(remote({}, () => client.upsertSessionState('default', 'remote', SESSION, WRITE)))).toBe('ok');
    expect((await remote(a, () => client.readDeltaSessionRow('default', 'member-a-client', SESSION)))?.last_wake_at).toBe('2026-12-01T00:00:00.000000Z');
    expect((await remote({}, () => client.readDeltaSessionRow('default', 'remote', SESSION)))?.last_wake_at).toBe('2026-12-01T00:00:00.000000Z');
    expect(await remote(a, () => client.readDeltaSessionRow('default', 'member-a-client', 'never-started'))).toBe(null);
    // GC with delta's own arguments is the same maintenance a first wake runs.
    expect(await outcomeOf(remote(a, () => client.ageOutSessionState(GC_AGE_DAYS)))).toBe('ok');
    expect(await outcomeOf(remote(a, () => client.capSessionStatePerClient(MAX_ROWS_PER_CLIENT)))).toBe('ok');
    expect((await ownerRow('default', 'member-a-client'))?.last_wake_at).toBe('2026-12-01T00:00:00.000000Z');
  });

  test('another member\'s cursor is never read, advanced or created, and the reserved local one is not reachable', async () => {
    await owner.upsertSessionState('default', 'member-b-client', SESSION, { ...WRITE, lastWakeAt: '2026-12-02T00:00:00.000000Z', factsCursorAt: '2026-12-02T00:00:00.000000Z' });
    const a = { clientId: 'member-a-client' };
    const outcomes = {
      readOther: await outcomeOf(remote(a, () => client.readDeltaSessionRow('default', 'member-b-client', SESSION))),
      writeOther: await outcomeOf(remote(a, () => client.upsertSessionState('default', 'member-b-client', SESSION, { ...WRITE, lastWakeAt: '2030-01-01T00:00:00.000000Z', factsCursorAt: '2030-01-01T00:00:00.000000Z' }))),
      createOther: await outcomeOf(remote(a, () => client.upsertSessionState('default', 'member-b-client', 'planted-session', WRITE))),
      readLocal: await outcomeOf(remote(a, () => client.readDeltaSessionRow('default', 'local', SESSION))),
      writeLocal: await outcomeOf(remote(a, () => client.upsertSessionState('default', 'local', SESSION, WRITE))),
      readKeyless: await outcomeOf(remote(a, () => client.readDeltaSessionRow('default', 'remote', SESSION))),
      keylessReadsKeyed: await outcomeOf(remote({}, () => client.readDeltaSessionRow('default', 'member-a-client', SESSION))),
      readOtherSource: await outcomeOf(remote(a, () => client.readDeltaSessionRow('team', 'member-a-client', SESSION))),
      writeOtherSource: await outcomeOf(remote(a, () => client.upsertSessionState('team', 'member-a-client', SESSION, WRITE))),
      noClaim: await outcomeOf(remote(null, () => client.readDeltaSessionRow('default', 'member-a-client', SESSION))),
      noClaimWrite: await outcomeOf(remote(null, () => client.upsertSessionState('default', 'member-a-client', SESSION, WRITE))),
      emptySession: await outcomeOf(remote(a, () => client.readDeltaSessionRow('default', 'member-a-client', ''))),
      malformed: await outcomeOf(remote(a, () => (client.readDeltaSessionRow as (...args: unknown[]) => Promise<unknown>)('default', 'member-a-client', SESSION, 'extra'))),
      gcAge: await outcomeOf(remote(a, () => client.ageOutSessionState(1))),
      gcCap: await outcomeOf(remote(a, () => client.capSessionStatePerClient(1))),
    };
    const refused = 'permission_denied:session_out_of_scope';
    expect(outcomes).toEqual({
      readOther: refused, writeOther: refused, createOther: refused, readLocal: refused, writeLocal: refused, readKeyless: refused,
      keylessReadsKeyed: refused, readOtherSource: refused, writeOtherSource: refused,
      noClaim: 'permission_denied:claim_required', noClaimWrite: 'permission_denied:claim_required',
      emptySession: 'permission_denied:session_malformed', malformed: 'permission_denied:session_malformed',
      gcAge: 'permission_denied:gc_args', gcCap: 'permission_denied:gc_args',
    });
    // Nothing moved: b's cursor is where it was, nothing was created in b's, the local or another source's namespace.
    expect({
      b: (await ownerRow('default', 'member-b-client'))?.last_wake_at,
      planted: await ownerRow('default', 'member-b-client', 'planted-session'),
      local: await ownerRow('default', 'local'),
      team: await ownerRow('team', 'member-a-client'),
    }).toEqual({ b: '2026-12-02T00:00:00.000000Z', planted: null, local: null, team: null });
  });

  test('the person an access record serves is part of the namespace, and a local caller is not narrowed', async () => {
    const { withCallerAccess } = await import('../src/core/search/private-visibility.ts');
    const { callerSessionKey } = await import('../src/core/access/member-facts.ts');
    const audience = { audience: ['member:nova-example'], audienceIdentities: [['member:nova-example']] } as never;
    const keyed = await withCallerAccess(audience, async () => callerSessionKey('member-a-client'));
    expect(keyed).toMatch(/^member-a-client#id:[0-9a-f]{16}$/);
    // With that audience on the call, the bare client id is no longer the caller's namespace; its audience one is.
    const a = { clientId: 'member-a-client' };
    expect(await outcomeOf(withCallerAccess(audience, () => remote(a, () => client.readDeltaSessionRow('default', 'member-a-client', SESSION))))).toBe('permission_denied:session_out_of_scope');
    expect(await outcomeOf(withCallerAccess(audience, () => remote(a, () => client.readDeltaSessionRow('default', keyed!, SESSION))))).toBe('ok');
    // A local caller (the operator's CLI, a --as preview) runs the member unchanged.
    expect((await client.readDeltaSessionRow('default', 'member-b-client', SESSION))?.last_wake_at).toBe('2026-12-02T00:00:00.000000Z');
  });
});
