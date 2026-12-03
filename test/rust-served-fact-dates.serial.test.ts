/**
 * Served fact-date reads for a remote caller (multi-user trunk follow-up B; coordinator ruling EMBER-mu-order:0715-PST).
 * memory_recall (ops/qm-memory.ts) dates the facts it read with `readFactWrittenDates` and flags the caller's own member-page
 * facts with `readOwnMemberFactIds`. Both members take fact ids the client chose and neither statement filters by privacy, so
 * over the served wire the brain server checks the ids first (served/remote-fact-guard.ts).
 *
 * Mode: each block runs on one route that turns multi-user mode on: `env` sets GBRAIN_RUST_MULTIUSER=1 in-run (after the
 * preload), as the other served files do; `config` leaves it unset and writes the brain's own config row
 * engine.rust.multiuser = true before the owner opens.
 *
 * 1. Protects (both served call paths: an ordinary call frame and a call in a transaction the caller holds):
 *    - a remote caller gets the written date of a fact it may read: a world fact on an open page, a fact on its own
 *      member page, private or world, a low-tier world fact while trust.read_policy is `label`, and an expired world fact
 *      (recall include_expired already reads it remotely);
 *    - one fact id it may not read refuses the whole call with permission_denied/read_out_of_scope, and nothing is read:
 *      another member's private member-page fact, a private fact off any member page, a world fact on a private page, a
 *      world fact on a page whose readers leave the caller out, an audit row, a world fact on a page whose readers name
 *      the caller while access.members_read_lineage is off (the in-process read leaves it out too), a fact in a source
 *      outside the caller's grant, an id that names no fact, and, under trust.read_policy=filter, a fact below the floor;
 *    - more than MAX_FACT_IDS ids refuse before any read (invalid_params/too_many_ids);
 *    - the own-page read answers only the caller's own private member-page facts, and refuses the same ids the date read does;
 *    - a local caller's call over the same served client runs with the ids it sent.
 * 2. Fails on: a server that refuses either member to a remote caller (memory_recall on a served Rust brain refused with
 *    engine_capability_missing for every caller), or that answers the date of a fact the caller may not read.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw frames through the served
 *    client). Synthetic data only.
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
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { READ_POLICY_KEY } from '../src/core/eligibility/policy.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
/** served/remote-fact-guard.ts MAX_FACT_IDS, written out so the file loads on a tree without the guard (the fail-first run). */
const MAX_FACT_IDS = 1000;
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'fact-dates-owner-token';
const ALICE = 'alice-example';
const BOB = 'bob-example';
const NOTE = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: `Text of ${title}.`, timeline: '', frontmatter }) as never;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`, value: e.message }));
const ALICE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: null };
const REFUSED = 'permission_denied:read_out_of_scope';

/** [source, page slug, page frontmatter]. */
const PAGES: ReadonlyArray<[string, string, Record<string, unknown>]> = [
  ['default', 'notes/open', {}],
  ['default', 'notes/hush', { visibility: 'private' }],
  ['default', 'notes/alice', { readable_by: [ALICE] }],
  ['default', 'notes/bob', { readable_by: [BOB] }],
  ['default', `memory/members/${ALICE}`, { readable_by: [`member:${ALICE}`] }],
  ['default', `memory/members/${BOB}`, { readable_by: [`member:${BOB}`] }],
  ['team', 'notes/team', {}],
];

/** [name, source, page slug, visibility, valid_from]: each fact's written date is its valid_from day in UTC. */
const FACTS: ReadonlyArray<[string, string, string, 'world' | 'private', string]> = [
  ['open', 'default', 'notes/open', 'world', '2026-05-06T12:00:00Z'],
  ['alice-page', 'default', 'notes/alice', 'world', '2026-04-07T09:00:00Z'],
  ['own-world', 'default', `memory/members/${ALICE}`, 'world', '2026-03-04T10:00:00Z'],
  ['own-private', 'default', `memory/members/${ALICE}`, 'private', '2026-03-06T10:00:00Z'],
  ['bob-private', 'default', `memory/members/${BOB}`, 'private', '2026-03-07T10:00:00Z'],
  ['plain-private', 'default', 'notes/open', 'private', '2026-03-08T10:00:00Z'],
  ['hush-page', 'default', 'notes/hush', 'world', '2026-03-09T10:00:00Z'],
  ['bob-page', 'default', 'notes/bob', 'world', '2026-03-10T10:00:00Z'],
  ['team', 'team', 'notes/team', 'world', '2026-03-11T10:00:00Z'],
  ['audit', 'default', 'notes/open', 'world', '2026-03-12T10:00:00Z'],
  ['low-trust', 'default', 'notes/open', 'world', '2026-03-13T10:00:00Z'],
  ['expired', 'default', 'notes/open', 'world', '2026-03-14T10:00:00Z'],
];
/** Per-fact writer and trust tier where they differ from the default (`test`, the store's default tier). */
const WRITER: Readonly<Record<string, string>> = { audit: TERMINAL_AUDIT_SOURCE };
const TIER: Readonly<Record<string, string>> = { 'low-trust': 'external_untrusted' };
// `low-trust` is readable while trust.read_policy is `label` (the default) and refused under `filter`; `expired` stays
// readable: a remote caller already reads expired world facts and their dates through recall include_expired.
const READABLE = ['open', 'own-private', 'own-world', 'low-trust', 'expired'];
// `alice-page` sits on a page whose readers name alice-example: an ordinary member reads it only with
// access.members_read_lineage on (off here), as in process (engine-parity/memory-recall-dates.test.ts).
// `audit` is an audit row (facts/audit-sources.ts): no recall arm returns it.
const UNREADABLE = ['alice-page', 'bob-private', 'plain-private', 'hush-page', 'bob-page', 'team', 'audit', 'missing'];
const day = (name: string) => FACTS.find(f => f[0] === name)![4].slice(0, 10);

for (const route of ['env', 'config'] as const) describeAddon(`served fact-date reads for a remote caller (${route} route)`, () => {
  let dir = '';
  let owner: RustEngine;
  let listener: ServedListener;
  let client: RustEngine;
  let aliceAccess: unknown;
  const id: Record<string, number> = { missing: 999_999_999 };
  const nameOf = (factId: unknown) => Object.keys(id).find(k => id[k] === Number(factId)) ?? `unknown:${String(factId)}`;

  const asAlice = <T,>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess(aliceAccess as never, () => withMemberClaim(ALICE_CLAIM, fn)));
  /** The member sent as alice-example on an ordinary frame and inside a transaction she holds. */
  async function sendMember(member: string, args: unknown[]): Promise<{ frame: Outcome; txn: Outcome }> {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const frame = await asAlice(() => settle(conn.request('call', member, args)));
    const ref = await asAlice(() => conn.txn('begin', {})) as string;
    try {
      return { frame, txn: await asAlice(() => settle(conn.request('call', member, args, { txn: ref }))) };
    } finally { await asAlice(() => conn.txn('rollback', { txn: ref })).catch(() => undefined); }
  }
  const datesOf = (out: Outcome) => (out.code !== 'ok' ? out.code
    : Object.fromEntries((out.value as Array<{ id: number | string; d: string }>).map(r => [nameOf(r.id), r.d]).sort(([a], [b]) => a.localeCompare(b))));
  const namesOf = (out: Outcome) => (out.code !== 'ok' ? out.code : (out.value as Array<{ id: number | string }>).map(r => nameOf(r.id)).sort());
  const both = (answer: unknown) => ({ frame: answer, txn: answer });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-fact-dates-${route}-`));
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
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null } as never; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    expect(owner.multiuser).toBe(true);
    await createRustSource(owner, 'team', {});
    for (const [sourceId, slug, frontmatter] of PAGES) await owner.putPage(slug, NOTE(slug, frontmatter), { sourceId });
    for (const [i, [name, sourceId, slug, visibility, validFrom]] of FACTS.entries()) {
      const out = await owner.insertFacts([{
        fact: `fact ${name}`, kind: 'fact', visibility, source: WRITER[name] ?? 'test', entity_slug: null, source_markdown_slug: slug, row_num: i + 1, valid_from: new Date(validFrom),
      }] as never, { source_id: sourceId });
      id[name] = Number(out.ids[0]);
      if (TIER[name]) await setRowTier(owner, { table: 'facts', id: id[name]!, sourceId, tier: TIER[name] as never });
    }
    expect(await owner.expireFact(id.expired!)).toBe(true);
    await addMember(owner, 'dana-member');
    await setOwner(owner, 'dana-member');
    await addMember(owner, ALICE);
    await addMember(owner, BOB);
    const minted = await mintLegacyToken(owner, { name: 'alice-key', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(owner, { kind: 'token', id: minted.id }, { member: ALICE });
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

  test('a remote caller gets the written date of each fact it may read', async () => {
    const out = await sendMember('readFactWrittenDates', [READABLE.map(n => id[n]!)]);
    const want = Object.fromEntries([...READABLE].sort().map(n => [n, day(n)]));
    expect({ frame: datesOf(out.frame), txn: datesOf(out.txn) }).toEqual(both(want));
  });

  test('one fact id the caller may not read refuses the whole date read, and an empty list reads nothing', async () => {
    const got: Record<string, unknown> = {};
    for (const name of UNREADABLE) {
      const out = await sendMember('readFactWrittenDates', [[id.open!, id[name]!]]);
      got[name] = { frame: datesOf(out.frame), txn: datesOf(out.txn) };
    }
    const none = await sendMember('readFactWrittenDates', [[]]);
    got.none = { frame: datesOf(none.frame), txn: datesOf(none.txn) };
    expect(got).toEqual({ ...Object.fromEntries(UNREADABLE.map(n => [n, both(REFUSED)])), none: both({}) });
  });

  test('the own-page read answers only the caller\'s own private member-page facts, and refuses an id it may not read', async () => {
    const own = await sendMember('readOwnMemberFactIds', ['default', READABLE.map(n => id[n]!)]);
    const got: Record<string, unknown> = { readable: { frame: namesOf(own.frame), txn: namesOf(own.txn) } };
    for (const name of UNREADABLE) {
      const out = await sendMember('readOwnMemberFactIds', ['default', [id['own-private']!, id[name]!]]);
      got[name] = { frame: namesOf(out.frame), txn: namesOf(out.txn) };
    }
    expect(got).toEqual({ readable: both(['own-private']), ...Object.fromEntries(UNREADABLE.map(n => [n, both(REFUSED)])) });
  });

  test('under trust.read_policy=filter a fact below the floor refuses the whole read, as the caller\'s own fact reads leave it out', async () => {
    await owner.setConfig(READ_POLICY_KEY, 'filter');
    try {
      const low = await sendMember('readFactWrittenDates', [[id.open!, id['low-trust']!]]);
      const open = await sendMember('readFactWrittenDates', [[id.open!]]);
      expect({ low: { frame: datesOf(low.frame), txn: datesOf(low.txn) }, open: { frame: datesOf(open.frame), txn: datesOf(open.txn) } })
        .toEqual({ low: both(REFUSED), open: both({ open: day('open') }) });
    } finally { await owner.setConfig(READ_POLICY_KEY, 'label'); }
  });

  test('more ids than the bound refuse before any read', async () => {
    const many = Array.from({ length: MAX_FACT_IDS + 1 }, () => id.open!);
    const dates = await sendMember('readFactWrittenDates', [many]);
    const own = await sendMember('readOwnMemberFactIds', ['default', many]);
    const at = Array.from({ length: MAX_FACT_IDS }, () => id.open!);
    const bound = await sendMember('readFactWrittenDates', [at]);
    const got: unknown = { dates: { frame: datesOf(dates.frame), txn: datesOf(dates.txn) }, own: { frame: namesOf(own.frame), txn: namesOf(own.txn) },
      bound: { frame: datesOf(bound.frame), txn: datesOf(bound.txn) } };
    expect(got).toEqual({ dates: both('invalid_params:too_many_ids'), own: both('invalid_params:too_many_ids'), bound: both({ open: day('open') }) });
  });

  test('a local caller\'s call over the served client runs with the ids it sent', async () => {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const named = FACTS.map(f => f[0]);
    const all = await settle(conn.request('call', 'readFactWrittenDates', [[...named.map(n => id[n]!), id.missing!]]));
    expect(datesOf(all)).toEqual(Object.fromEntries([...named].sort().map(n => [n, day(n)])));
  });
});
