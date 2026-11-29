/**
 * A remote caller whose member claim names more than 256 sources (multi-user lane L3, slice g1; coordinator ruling
 * EMBER-L3-g0-final:0543-PST, fix 1). A served client sends the caller's source allowlist on each call frame
 * (member-claim.ts memberClaimOf: a token grant, a bound connection's set or the federated set). The brain server
 * parsed a claim with more than 256 sources as no claim, so every guarded read answered empty: the caller lost its
 * data with no error.
 *
 * Mode: each block runs on one route that turns multi-user mode on: `env` sets GBRAIN_RUST_MULTIUSER=1 in-run (after the
 * preload), as the other served files do; `config` leaves it unset and writes the brain's own config row
 * engine.rust.multiuser = true before the owner opens (coordinator ruling EMBER-L3-g1-cap:1313-PST, note 1).
 *
 * 1. Protects (both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - a claim with 300 sources that include `team` reads the `team` rows, as a claim with two sources does
 *      (an open loop list with no source list, and the reflex pages of a source list), and still no private page;
 *    - a claim with more sources than the brain server reads is refused with a named error
 *      (owner_ipc_protocol, reason claim_invalid), never answered empty;
 *    - the bound is exact: a claim with 4096 sources (MAX_CLAIM_SOURCES) reads its sources, and one with 4097 is refused
 *      by name;
 *    - a claim that is not the claim shape (an empty client id, an unknown key) is refused the same way;
 *    - a call with no claim still reads nothing (a missing claim is not a refusal).
 * 2. Fails on: a server that parses a wide claim as no claim (empty answers), or that answers a claim it cannot read
 *    with an empty result instead of a refusal.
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
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'claim-sources-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; reason?: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: e.code ?? String(e.message), reason: e.reason, value: null }));
/** A world-only remote caller: no identity, so a private page never reads. */
const WORLD = { identity: [], audience: null, audienceIdentities: [] };
const asCaller = <T,>(fn: () => Promise<T>, claim: unknown) =>
  withRemoteCaller(true, () => withCallerAccess(WORLD as never, () => withMemberClaim(claim as MemberClaim | null, fn)));

/** The member sent under `claim` on an ordinary frame and inside a transaction the caller holds. */
async function sendMember(member: string, args: unknown[], claim: unknown): Promise<{ frame: Outcome; txn: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const frame = await asCaller(() => settle(conn.request('call', member, args)), claim);
  const ref = await asCaller(() => conn.txn('begin', {}), null) as string;
  try {
    return { frame, txn: await asCaller(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asCaller(() => conn.txn('rollback', { txn: ref }), null).catch(() => undefined); }
}

type Row = Record<string, unknown>;
const field = (...keys: string[]) => (v: unknown) => (v as Row[]).map(r => keys.map(k => String(r[k])).join(':')).sort();
const view = (out: Outcome, pick: (v: unknown) => unknown): unknown => (out.code === 'ok' ? pick(out.value) : `${out.code}:${out.reason}`);
const sources = (n: number) => ['default', 'team', ...Array.from({ length: n - 2 }, (_, i) => `wide-${i}`)];
const claimOf = (allowedSources: string[]): MemberClaim => ({ clientId: 'wide-client', sourceId: 'default', allowedSources });
const SLUGS = ['notes/open', 'notes/secret', 'notes/team'];
const REFLEX_ARGS = [{ sourceIds: ['default', 'team'], privacy: 'none' }, { kind: 'slugs', slugs: SLUGS }];

for (const route of ['env', 'config'] as const) describeAddon(`served calls under a member claim with many sources (${route} route)`, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-claim-sources-${route}-`));
    if (route === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
    else {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
      await seed.connect({ engine: 'rust', database_path: dir } as never);
      await seed.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
      await seed.disconnect();
    }
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    expect(owner.multiuser).toBe(true);
    await createRustSource(owner, 'team', {});
    await owner.putPage('notes/open', NOTE('Open', 'Open text.'), { sourceId: 'default' });
    await owner.putPage('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }), { sourceId: 'default' });
    await owner.putPage('notes/team', NOTE('Team', 'Team text.'), { sourceId: 'team' });
    for (const sourceId of ['default', 'team']) {
      await owner.upsertOpenLoop({ sourceId, dedupKey: `loop-${sourceId}`, loopType: 'unanswered_inbound', summary: `A ${sourceId} loop`, evidence: [], detector: 'manual' });
    }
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

  test('a claim with 300 sources reads what a claim with two sources reads, on both routes', async () => {
    const got: Record<string, unknown> = {};
    for (const n of [2, 300]) {
      const loops = await sendMember('listOpenLoops', [{}], claimOf(sources(n)));
      const pages = await sendMember('readReflexPages', REFLEX_ARGS, claimOf(sources(n)));
      got[`${n} sources`] = {
        loops: { frame: view(loops.frame, field('source_id')), txn: view(loops.txn, field('source_id')) },
        pages: { frame: view(pages.frame, field('source_id', 'slug')), txn: view(pages.txn, field('source_id', 'slug')) },
      };
    }
    const want = { loops: { frame: ['default', 'team'], txn: ['default', 'team'] },
      pages: { frame: ['default:notes/open', 'team:notes/team'], txn: ['default:notes/open', 'team:notes/team'] } };
    expect(got).toEqual({ '2 sources': want, '300 sources': want });
  });

  test('a claim the brain server cannot read is refused with a named error, never answered empty', async () => {
    const REFUSED = 'owner_ipc_protocol:claim_invalid';
    const cases: Record<string, unknown> = {
      'more sources than the server reads': claimOf(sources(5000)),
      'an empty client id': { clientId: '', sourceId: 'default', allowedSources: null },
      'an unknown key': { clientId: 'wide-client', sourceId: 'default', allowedSources: null, extra: true },
    };
    const got: Record<string, unknown> = {};
    for (const [label, claim] of Object.entries(cases)) {
      const loops = await sendMember('listOpenLoops', [{}], claim);
      got[label] = { frame: view(loops.frame, field('source_id')), txn: view(loops.txn, field('source_id')) };
    }
    const refused = { frame: REFUSED, txn: REFUSED };
    expect(got).toEqual({ 'more sources than the server reads': refused, 'an empty client id': refused, 'an unknown key': refused });
  });

  test('the bound is exact: a claim with 4096 sources reads its sources, and one with 4097 is refused by name', async () => {
    const got: Record<string, unknown> = {};
    for (const n of [4096, 4097]) {
      const loops = await sendMember('listOpenLoops', [{}], claimOf(sources(n)));
      got[`${n} sources`] = { frame: view(loops.frame, field('source_id')), txn: view(loops.txn, field('source_id')) };
    }
    const REFUSED = 'owner_ipc_protocol:claim_invalid';
    expect(got).toEqual({ '4096 sources': { frame: ['default', 'team'], txn: ['default', 'team'] }, '4097 sources': { frame: REFUSED, txn: REFUSED } });
  });

  test('a call with no claim still reads nothing, on both routes', async () => {
    const loops = await sendMember('listOpenLoops', [{}], null);
    expect({ frame: view(loops.frame, field('source_id')), txn: view(loops.txn, field('source_id')) }).toEqual({ frame: [], txn: [] });
  });
});
