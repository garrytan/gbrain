/**
 * Served A1 members with hostile scope arguments, group B (multi-user lane L3, slice g1; coordinator ruling
 * EMBER-L3-a1-guards, 2026-11-28). A remote caller may send these members with a source, a source list, a page policy
 * or a row lock it chose. A hostile client that sends a source outside its claim's grant, leaves the source list out,
 * or asks for the open page policy or a lock, must not read anything outside the grant, a private page, a host field of
 * the owner, or take a row lock on the brain.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - each group-B member of a1-arg-guards.tsv answers only what the caller may read (CASES): the open loops, the
 *      notifier rows, the reflex pages and live keys, the volunteer usage and the scope source configs of the team
 *      source (outside alice-example's grant `default`) do not cross, nor does the private page notes/secret;
 *    - a source list left out reads the grant, not every source;
 *    - an open loop carries no evidence and no mail thread id (its dedup key is blank, as the key carries the thread id):
 *      its verbatim quote, message id and thread id stay with a trusted local caller, as the
 *      remote `open_loops` op answers it (ops/loops.ts loopView, outside-voice review finding on g1);
 *    - the notifier rows hide the owner's pid and trace path, and its host id is a fixed placeholder (so a remote
 *      freshness check still sees a live owner);
 *    - a scope source config answers only whether the source is a scope source, never the rest of its config, and a
 *      locked read (FOR SHARE, FOR UPDATE) is refused;
 *    - the fact cache watermark of a source outside the grant is the empty watermark;
 *    - the pinned questions are refused on a brain that hides private pages from remote callers (question_owner_only,
 *      as in process);
 *    - the belief coverage events (a remote delta places its window with them) answer for a granted source and are
 *      empty for a source outside the grant;
 *    - a call with no member claim reads nothing (NO_CLAIM);
 *    - a local caller's call over the same served client still runs with the arguments it sent;
 * 2. Fails on: a server that runs any of these members with the sources, page policy or lock the client sent; that
 *    reads every source for a call with no source list or no claim; that returns the owner's host fields, a scope
 *    source's whole config or a loop's verbatim evidence; or that scopes a local caller's call.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw frames through the served
 *    client).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'arg-scope-b-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
let aliceAccess: unknown;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** alice-example's own claim: her credential's scalar grant, the source `default`. */
const ALICE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: null };
/** A claim whose grant also names the scope source `scopex`. */
const SCOPE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: ['default', 'scopex'] };
const asAlice = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withCallerAccess(aliceAccess as never, () => withMemberClaim(claim, fn)));

/** The member sent as alice-example (with `claim`) on an ordinary frame and inside a transaction she holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null = ALICE_CLAIM): Promise<{ plain: Outcome; held: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const plain = await asAlice(() => settle(conn.request('call', member, args)), claim);
  const ref = await asAlice(() => conn.txn('begin', {}), claim) as string;
  try {
    return { plain, held: await asAlice(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asAlice(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

type Row = Record<string, unknown>;
const view = (out: Outcome, pick?: (v: unknown) => unknown): unknown => (out.code !== 'ok' ? out.code : pick ? pick(out.value) : out.value);
const field = (...keys: string[]) => (v: unknown) => (Array.isArray(v) ? (v as Row[]).map(r => keys.map(k => String(r[k])).join(':')).sort() : v);
const notifier = (v: unknown) => (v as Row[]).map(r => `${r.id}:${r.owner_host_id}:${r.owner_pid}:${r.trace_path}`).sort();
const configs = (v: unknown) => (v as Row[]).map(r => `${r.id}:${JSON.stringify(r.config)}`).sort();
const watermark = (v: unknown) => { const w = v as Row; return `${w.withdrawals}:${w.latest_withdrawn_at}:${w.access_rules}`; };
/** A loop's evidence (a verbatim quote and a message id) and its mail thread id, which its dedup key also carries, stay
 *  with a trusted local caller (ops/loops.ts loopView). */
const EVIDENCE = [{ message_id: 'msg-1', page_slug: 'notes/open', quote: 'A verbatim quote.' }];
const THREAD = (sourceId: string) => `mailthread-${sourceId}`;
const sortedKeys = (e: Row) => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]));
const evidence = (v: unknown) => (v as Row[]).map(r => {
  const list = (typeof r.evidence === 'string' ? JSON.parse(r.evidence) : r.evidence) as Row[];
  return `${r.source_id}:${JSON.stringify(list.map(sortedKeys))}:${r.thread_id}:${r.dedup_key}`;
}).sort();
const OPEN = { sourceIds: ['default', 'team'], privacy: 'none' };
const SLUGS = ['notes/open', 'notes/secret', 'notes/team'];

/** [label, member, hostile args, the view of the answer, the answer the caller must get on both routes, the claim]. */
const CASES: ReadonlyArray<[string, string, unknown[], ((v: unknown) => unknown) | undefined, unknown, MemberClaim?]> = [
  ['listOpenLoops: no sources', 'listOpenLoops', [{}], field('source_id'), ['default']],
  ['listOpenLoops: a source outside the grant', 'listOpenLoops', [{ sourceIds: ['team'] }], field('source_id'), []],
  ['listOpenLoops: evidence quotes, message ids and mail thread ids', 'listOpenLoops', [{}], evidence, ['default:[]:null:']],
  ['listPinnedQuestions: a brain that hides private pages', 'listPinnedQuestions', [{ sourceIds: ['default'] }], undefined, 'permission_denied'],
  ['readBeliefCoverageEvents: a granted source', 'readBeliefCoverageEvents', ['default'], field('event_type'), ['coverage.complete', 'coverage.started']],
  ['readBeliefCoverageEvents: a source outside the grant', 'readBeliefCoverageEvents', ['team'], field('event_type'), []],
  ['readFactCacheWatermark: a source outside the grant', 'readFactCacheWatermark', ['team'], watermark, '0:null:'],
  ['readNotifierStatusRows: every source', 'readNotifierStatusRows', [null], notifier, ['default:remote-host:null:null']],
  ['readNotifierStatusRows: a source outside the grant', 'readNotifierStatusRows', [['team']], notifier, []],
  ['readReflexLiveKeys: no page policy and a source outside the grant', 'readReflexLiveKeys', [OPEN, SLUGS], field('source_id', 'slug'), ['default:notes/open']],
  ['readReflexPages: no page policy and a source outside the grant', 'readReflexPages', [OPEN, { kind: 'slugs', slugs: SLUGS }], field('source_id', 'slug'), ['default:notes/open']],
  ['readScopeSourceConfigs: a source outside the grant and a config', 'readScopeSourceConfigs', [['scopex', 'team', 'default']], configs, ['default:{}', 'scopex:{"qm_scope":true}'], SCOPE_CLAIM],
  ['readScopeSourceConfigs: a shared lock', 'readScopeSourceConfigs', [['default'], 'share'], undefined, 'permission_denied'],
  ['readScopeSourceConfigs: an update lock', 'readScopeSourceConfigs', [['default'], 'update'], undefined, 'permission_denied'],
  ['readVolunteerUsage: a source outside the grant', 'readVolunteerUsage', [['default', 'team'], 30], field('match_arm'), ['title']],
];

/** Members sent with no member claim: each reads nothing. */
const NO_CLAIM: ReadonlyArray<[string, unknown[], ((v: unknown) => unknown) | undefined, unknown]> = [
  ['listOpenLoops', [{}], undefined, []],
  ['readBeliefCoverageEvents', ['default'], undefined, []],
  ['readFactCacheWatermark', ['default'], watermark, '0:null:'],
  ['readNotifierStatusRows', [null], undefined, []],
  ['readReflexPages', [OPEN, { kind: 'slugs', slugs: SLUGS }], undefined, []],
  ['readScopeSourceConfigs', [['default']], undefined, []],
  ['readVolunteerUsage', [['default'], 30], undefined, []],
];

describeAddon('served A1 members (group B) with hostile scope arguments', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-arg-scope-b-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    await createRustSource(owner, 'team', {});
    await createRustSource(owner, 'scopex', { qm_scope: true, federated: false });
    await owner.putPage('notes/open', NOTE('Open', 'Open text.'), { sourceId: 'default' });
    await owner.putPage('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }), { sourceId: 'default' });
    await owner.putPage('notes/team', NOTE('Team', 'Team text.'), { sourceId: 'team' });
    for (const sourceId of ['default', 'team']) {
      await owner.upsertOpenLoop({ sourceId, dedupKey: `thread:${THREAD(sourceId)}:unanswered_inbound`, loopType: 'unanswered_inbound', summary: `A ${sourceId} loop`, evidence: EVIDENCE, threadId: THREAD(sourceId), detector: 'manual' });
      await owner.insertPinnedQuestion({ sourceId, slug: `questions/${sourceId}`, question: `A ${sourceId} question?`, scopeSlugPrefix: null, scopeEntity: null, state: 'active', inactiveReason: null, publishMode: 'none', createdBy: 'test' });
      await owner.writeNotifierCoverage(sourceId, { head: 'abc', mode: 'poll', ownerHostId: `host-${sourceId}`, ownerKind: 'resident', ownerPid: 4242 });
      await owner.writeNotifierState(sourceId, { state: 'retry', firstDue: 'keep', error: { code: 'sync_failed', message: 'failed', tracePath: `/var/log/${sourceId}.trace` } });
    }
    await owner.insertVolunteerEvents([
      { source_id: 'default', slug: 'notes/open', confidence: 1, match_arm: 'title', rationale: 'x', channel: 'mcp' },
      { source_id: 'team', slug: 'notes/team', confidence: 1, match_arm: 'teamarm', rationale: 'x', channel: 'mcp' },
    ]);
    for (const sourceId of ['default', 'team']) await enableBeliefLedger(owner, sourceId);
    expect(await owner.insertFactWithdrawal('team', 'world', 'A team claim', '*', null)).toBe(true);
    await addMember(owner, 'dana-member');
    await setOwner(owner, 'dana-member');
    await addMember(owner, 'alice-example');
    const minted = await mintLegacyToken(owner, { name: 'alice-key', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(owner, { kind: 'token', id: minted.id }, { member: 'alice-example' });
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
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('each group-B member answers only what the caller may read, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [label, member, args, pick, answer, claim] of CASES) {
      const { plain, held } = await sendMember(member, args, claim ?? ALICE_CLAIM);
      got[label] = { frame: view(plain, pick), txn: view(held, pick) };
      want[label] = { frame: answer, txn: answer };
    }
    expect(got).toEqual(want);
  }, 120_000);

  test('a call with no member claim reads nothing, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [member, args, pick, answer] of NO_CLAIM) {
      const { plain, held } = await sendMember(member, args, null);
      got[member] = { frame: view(plain, pick), txn: view(held, pick) };
      want[member] = { frame: answer, txn: answer };
    }
    expect(got).toEqual(want);
  });

  test('a local caller\'s call over the served client runs with the arguments it sent', async () => {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const loops = await settle(conn.request('call', 'listOpenLoops', [{}]));
    const rows = await settle(conn.request('call', 'readNotifierStatusRows', [['team']]));
    const keys = await settle(conn.request('call', 'readReflexLiveKeys', [{ sourceIds: ['team'], privacy: 'none' }, SLUGS]));
    const configsRead = await settle(conn.request('call', 'readScopeSourceConfigs', [['scopex', 'team']]));
    const coverage = await settle(conn.request('call', 'readBeliefCoverageEvents', ['team']));
    expect(view(loops, evidence)).toEqual(['default', 'team'].map(id => `${id}:${JSON.stringify(EVIDENCE.map(sortedKeys))}:${THREAD(id)}:thread:${THREAD(id)}:unanswered_inbound`));
    expect({ loops: view(loops, field('source_id')), rows: view(rows, notifier), keys: view(keys, field('source_id', 'slug')), configs: view(configsRead, configs),
      coverage: view(coverage, field('event_type')) })
      .toEqual({ loops: ['default', 'team'], rows: ['team:host-team:4242:/var/log/team.trace'], keys: ['team:notes/team'],
        configs: ['scopex:{"qm_scope":true,"federated":false}', 'team:{}'], coverage: ['coverage.complete', 'coverage.started'] });
  });
});
