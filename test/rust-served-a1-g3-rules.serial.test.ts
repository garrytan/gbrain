/**
 * The g3 rules of the served argument scope (multi-user lane L3, slice g3, group D of the A1 pin file): a remote
 * caller's read by a slug, a prefix, a title or a page list answers only pages the caller may read, in the sources of
 * its member claim's grant, under the brain's remote read policy.
 *
 * Mode: each block runs on one route that turns multi-user mode on: `env` sets GBRAIN_RUST_MULTIUSER=1 in-run (after the
 * preload), as the other served files do; `config` leaves it unset and writes the brain's own config row
 * engine.rust.multiuser = true before the owner opens.
 *
 * 1. Protects (both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - the existence and title reads of client-named slugs (findExactBasenameCandidates, readLiveSlugs,
 *      listLivePageTitles, listPageAliasNames, readPageTitle, readPageReferenceDate, readPageAliasRows,
 *      readTextMentionPages, readEntityIdentityIdsForPages) say nothing of a private page, a private page in the trash,
 *      a page of a source outside the grant, or any page when the call has no member claim;
 *    - the two limited slug reads (at most two slugs) take their slugs from the pages the caller may read, so private
 *      pages never fill their places; they take at most 64 slugs of at most 4096 bytes each;
 *    - the prefix, title and seed reads (readPrefixCandidates, readPrefixTitleMatches, readSeedTitleSlugs,
 *      listNameVariantCandidates) list no private page, and the prefix directory read names no directory of private
 *      pages, whatever page policy the client sent;
 *    - the entity anchored pages read answers nothing for an entity page the caller may not read, and lists only
 *      anchored pages the caller may read;
 *    - the belief history read sends only rows the caller may read (not their ids), a slug or a subject key that names
 *      only unreadable events answers as a missing one with every time window and cursor, the caller's own reader still
 *      pages through every row it may read, and nothing of a source outside the grant is answered;
 *    - a run of hidden belief events longer than any scan budget (600) leaves no trace: a hidden-only subject key, key list,
 *      time window or cursor answers as an absent one, with no continuation marker, and the readable events behind the run are
 *      found a page at a time;
 *    - a belief link whose endpoint or origin page lies in a source outside the grant (named by lifetime or by slug) is not
 *      sent, whatever the limit and the cursor, and no id, slug or lifetime of that page crosses;
 *    - a page event of the belief history is sent without its `counts` (totals over every subject of the page, the private
 *      ones too), so a link to a private page cannot be counted from a readable page;
 *    - nothing in a sent page event commits to the totals it lacks: the value hash is of the value as sent (no count tuple\n *      reproduces it), and the prior hash and the page state hash (a hash over every subject of the page, private ones\n *      too) are not sent;\n *    - on a brain whose operator relaxed privacy for remote reads, the reads answer as in process: a private page
 *      reads, and the grant still holds;
 *    - a cancelled call stops before it reads a batch of pages for the caller.
 * 2. Fails on: a server that answers a slug, a title, an alias, a prefix, a seed, a name variant, an anchored page, a
 *    directory or a belief row (or the id of one) of a private page; that lets a private page take one of the two places of a limited
 *    read; that reads a page of a source outside the grant; that answers a call with no claim; that sends an unbounded
 *    slug list to a limited read; or that keeps reading for a cancelled call.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw calls through the served
 *    client); the local answers are the owner's own calls.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { REMOTE_PRIVATE_PAGES_KEY, __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { BeliefEventInsertRow } from '../src/core/engine-sql/belief-ledger.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { readBeliefHistoryPage } from '../src/core/belief/history.ts';
import { valueHash } from '../src/core/belief/keys.ts';
import { decisionId } from '../src/core/entities/identity-decisions.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'g3-rules-owner-token';
const PAGE = (type: string, title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type, title, compiled_truth: body, timeline: '', frontmatter }) as never;
const HIDDEN = { visibility: 'private' };
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
const ids: Record<string, number> = {};

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; reason?: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: e.code ?? String(e.message), reason: e.reason, value: null }));
/** A world-only remote caller: no identity, so a private page reads only where the brain's policy lets it. */
const WORLD = { identity: [], audience: null, audienceIdentities: [] };
const asCaller = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withCallerAccess(WORLD as never, () => withMemberClaim(claim, fn)));

/** The member sent under `claim` on an ordinary frame and inside a transaction the caller holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null): Promise<{ frame: Outcome; txn: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const frame = await asCaller(() => settle(conn.request('call', member, args)), claim);
  const ref = await asCaller(() => conn.txn('begin', {}), claim) as string;
  try {
    return { frame, txn: await asCaller(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asCaller(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

type Row = Record<string, unknown>;
type Pick = (v: unknown) => unknown;
const same: Pick = v => v;
const field = (...keys: string[]): Pick => v => (Array.isArray(v) ? (v as Row[]).map(r => keys.map(k => String(r[k])).join(':')).sort() : v);
const sorted: Pick = v => (Array.isArray(v) ? [...(v as string[])].sort() : v);
const view = (out: Outcome, pick: Pick): unknown => (out.code === 'ok' ? pick(out.value) : `${out.code}:${out.reason}`);
const both = async (member: string, args: unknown[], claim: MemberClaim | null, pick: Pick) => {
  const { frame, txn } = await sendMember(member, args, claim);
  return { frame: view(frame, pick), txn: view(txn, pick) };
};
const twice = (answer: unknown) => ({ frame: answer, txn: answer });

const claim = (sourceId: string, allowedSources: string[] | null): MemberClaim => ({ clientId: 'g3-client', sourceId, allowedSources });
/** A caller granted three sources, one of them (`spare`) with no page. */
const WIDE = claim('default', ['default', 'team', 'spare']);
const BOUND_DEFAULT = claim('default', null);
/** A caller whose allowlist leaves `default` out. */
const TEAM_LIST = claim('team', ['team', 'spare']);

const ALICE = 'people/alice-example';
const REL_SUBJECT = 'people/rel-subject';
const BOB = 'people/bob-example';
const NAMED = [ALICE, 'notes/hush', 'notes/gone-hush', 'people/eve'];
const VARIANTS = { types: ['person'], slugPatterns: [], probes: ['%alice%'], limit: 20 };
const anchored: Pick = v => {
  const found = v as { entity: { title: string | null } | null; pages: Array<{ id: number }> };
  const slugs = Object.fromEntries(Object.entries(ids).map(([slug, id]) => [id, slug]));
  return { entity: found.entity?.title ?? null, pages: found.pages.map(p => slugs[p.id] ?? `id:${p.id}`).sort() };
};

const GROUP_AUTO = [{ source_id: 'idg', slug: 'people/carol-example' }, { source_id: 'idg', slug: 'people/dana-member' }, { source_id: 'idx', slug: 'people/dana-member' }];
const GROUP_PERSON = [{ source_id: 'idg', slug: 'orgs/carol-example' }, { source_id: 'idg', slug: 'orgs/dana-member' }];
const GROUP_NAMED = [{ source_id: 'idg', slug: 'orgs/widget-co' }, { source_id: 'idx', slug: 'orgs/widget-co' }];
/** Stored ids: an automatic group (`dedupe-auto/` + the member hash), a person group (`person-` + the member hash) and a hand-named one. */
const IDENTITY_GROUPS = [
  [`dedupe-auto/${decisionId(GROUP_AUTO)}`, GROUP_AUTO], [`person-${decisionId(GROUP_PERSON)}`, GROUP_PERSON], ['widget-co-board', GROUP_NAMED],
] as const;
const IDG = claim('idg', ['idg']);
const IDWIDE = claim('idg', ['idg', 'idx']);
const IDX = claim('idx', ['idx']);

for (const route of ['env', 'config'] as const) describeAddon(`the g3 rules of the served argument scope (${route} route)`, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-g3-rules-${route}-`));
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
    await createRustSource(owner, 'spare', {});
    const put = (slug: string, page: ReturnType<typeof PAGE>, sourceId = 'default') => owner.putPage(slug, page, { sourceId });
    await put(ALICE, PAGE('person', 'Alice Example', 'Alice Example leads the widget work.'));
    await put('people/alice-hush', PAGE('person', 'Alice Hush', 'Alice Hush is a private page.', HIDDEN));
    await put('people/eve', PAGE('person', 'Eve', 'Eve is a private page.', HIDDEN));
    await put('notes/hush', PAGE('note', 'Hush', 'Alice Example met the hush group.', HIDDEN));
    await put('notes/alice-meeting', PAGE('note', 'Alice meeting', 'Alice Example met the team.'));
    await put('notes/gone-hush', PAGE('note', 'Gone Hush', 'Alice Example was here.', HIDDEN));
    await put('aaa-hush/alice-note', PAGE('note', 'Hush A', 'Private directory page.', HIDDEN));
    await put('aab-hush/alice-note', PAGE('note', 'Hush B', 'Private directory page.', HIDDEN));
    await put(BOB, PAGE('person', 'Bob Example', 'Bob Example works at Acme.'), 'team');
    // The displacement pages live in the `spare` source, which no other test reads: readable controls that fill a limit, and private
    // pages that sort or rank ahead of them, so a policy applied after the limit would take their places.
    const spare = (slug: string, page: ReturnType<typeof PAGE>) => put(slug, page, 'spare');
    for (let n = 0; n < 10; n += 1) await spare(`ledger/co-${String(n).padStart(2, '0')}`, PAGE('note', 'Ledger Co', 'A ledger company.'));
    await spare('ledger/co-hid', PAGE('note', 'Ledger Co', 'A private ledger company.', HIDDEN));
    await spare('ledger/ref', PAGE('note', 'Ledger Ref', 'A readable page that links to a private one.'));
    await spare('ledger/ref2', PAGE('note', 'Ledger Ref Two', 'A second readable page that links to a private one.'));
    await spare('ledger/hush-ref', PAGE('note', 'Ledger Hush Ref', 'A private page that links to readable ones.', HIDDEN));
    for (let n = 0; n < 4; n += 1) await spare(`ledger/tt-a${n}`, PAGE('note', 'Ledger Title', 'Private.', HIDDEN));
    await spare('ledger/tt-z', PAGE('note', 'Ledger Title', 'Readable.'));
    for (let n = 0; n < 2; n += 1) await spare(`ledger/seed-a${n}`, PAGE('ledgerseed', 'Ledger Seed', 'Private.', HIDDEN));
    await spare('ledger/seed-z', PAGE('ledgerseed', 'Ledger Seed', 'Readable.'));
    await spare('ledger/acme-example-quill', PAGE('person', 'Acme Example Quill', 'The entity.'));
    await spare('ledger/acme-example-hush', PAGE('person', 'Acme Example Hush', 'A private entity.', HIDDEN));
    for (let n = 0; n < 2; n += 1) await spare(`ledger/mention-${n}`, PAGE('note', 'Mention', 'Acme Example Quill came by.'));
    for (let n = 0; n < 10; n += 1) await spare(`ledger/hushmention-${String(n).padStart(2, '0')}`, PAGE('note', 'Hush Mention', 'Acme Example Quill came by in private.', HIDDEN));
    const spareLink = (from: string, to: string, fromSourceId = 'spare') => owner.addLink(from, to, 'ctx', 'mentions', 'markdown', undefined, undefined, { fromSourceId, toSourceId: 'spare' });
    await spareLink('ledger/ref', 'ledger/co-hid');
    await spareLink('ledger/ref2', 'ledger/co-hid');
    await spareLink('ledger/hush-ref', 'ledger/co-03');
    await spareLink('ledger/ref', 'ledger/co-07');
    await spareLink('notes/alice-meeting', 'ledger/co-05', 'default');
    for (const slug of [ALICE, 'notes/alice-meeting', 'notes/hush', 'people/eve', 'people/alice-hush', 'notes/gone-hush']) {
      ids[slug] = Number((await owner.getPage(slug, { sourceId: 'default' }))!.id);
    }
    await owner.softDeletePage('notes/gone-hush', { sourceId: 'default' });
    await owner.setPageAliases(ALICE, 'default', ['ally']);
    await owner.setPageAliases('notes/hush', 'default', ['hushy']);
    await owner.setPageAliases('notes/gone-hush', 'default', ['gone']);
    await owner.setPageAliases(BOB, 'team', ['bobby']);
    for (const [entityId, slug, sourceId] of [['ent-alice', ALICE, 'default'], ['ent-hush', 'notes/hush', 'default'], ['ent-bob', BOB, 'team']] as const) {
      await owner.linkEntityIdentityRow({ entityId, slug, sourceId, confidence: 1, establishedBy: 'test', canonical: true });
    }
    // Identity groups that span a source the caller reads and one it does not (or a private page): the ids a store keeps for an
    // automatic group are a hash of every member, so a caller that saw one could test a guess at a member it may not read.
    await createRustSource(owner, 'idg', {});
    await createRustSource(owner, 'idx', {});
    for (const [slug, sourceId, hidden] of [
      ['people/carol-example', 'idg', false], ['people/dana-member', 'idg', false], ['people/dana-member', 'idx', false],
      ['orgs/carol-example', 'idg', false], ['orgs/dana-member', 'idg', true],
      ['orgs/widget-co', 'idg', false], ['orgs/widget-co', 'idx', false],
    ] as const) await put(slug, PAGE('person', slug.split('/')[1]!, 'An identity group member.', hidden ? HIDDEN : {}), sourceId);
    for (const [entityId, members] of IDENTITY_GROUPS) {
      for (const [at, m] of members.entries()) await owner.linkEntityIdentityRow({ entityId, slug: m.slug, sourceId: m.source_id, confidence: 1, establishedBy: 'test', canonical: at === 0 });
    }
    // A readable person in `rel` whose relationships name a readable company in `rel`, a private company in `rel` and a company in `relaway`,
    // a source outside the grant of the claims below: the targets a relationship note may name, and two it may not.
    await createRustSource(owner, 'rel', {});
    await createRustSource(owner, 'relaway', {});
    await put(REL_SUBJECT, PAGE('person', 'Rel Subject', 'A person with relationships.'), 'rel');
    await put('companies/rel-open', PAGE('company', 'Rel Open', 'A readable company.'), 'rel');
    await put('companies/rel-hush', PAGE('company', 'Rel Hush', 'A private company.', HIDDEN), 'rel');
    await put('companies/rel-away', PAGE('company', 'Rel Away', 'A company in a source outside the grant.'), 'relaway');
    for (const [to, toSourceId] of [['companies/rel-open', 'rel'], ['companies/rel-hush', 'rel'], ['companies/rel-away', 'relaway']] as const) {
      await owner.addLink(REL_SUBJECT, to, `works at ${to}`, 'works_at', 'manual', undefined, undefined, { fromSourceId: 'rel', toSourceId });
    }
    // The ledger baselines every page now there: one event per page, world or private by the page's own visibility.
    for (const sourceId of ['default', 'team']) await enableBeliefLedger(owner, sourceId);
    __resetPrivateVisibilityCacheForTests();
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    __resetPrivateVisibilityCacheForTests();
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('the slug reads name only pages the caller may read, on both routes', async () => {
    // What the owner itself answers, private pages included: the answers the remote caller must not match.
    const local = {
      live: sorted(await owner.readLiveSlugs('default', NAMED)),
      titles: field('slug')(await owner.listLivePageTitles('default', NAMED)),
      aliases: field('slug')(await owner.listPageAliasNames('default', NAMED)),
    };
    // The alias rows of a page in the trash stay: the read does not look at the page.
    expect(local).toEqual({ live: ['notes/hush', ALICE, 'people/eve'], titles: ['notes/hush', ALICE, 'people/eve'], aliases: ['notes/gone-hush', 'notes/hush', ALICE] });
    expect({
      live: await both('readLiveSlugs', ['default', NAMED], WIDE, sorted),
      liveLimited: await both('readLiveSlugs', ['default', NAMED, { limit: 2 }], WIDE, sorted),
      basenames: await both('findExactBasenameCandidates', ['default', NAMED], WIDE, sorted),
      titles: await both('listLivePageTitles', ['default', NAMED], WIDE, field('slug', 'title')),
      aliases: await both('listPageAliasNames', ['default', NAMED], WIDE, field('slug', 'alias_norm')),
    }).toEqual({
      live: twice([ALICE]),
      liveLimited: twice([ALICE]),
      basenames: twice([ALICE]),
      titles: twice([`${ALICE}:Alice Example`]),
      aliases: twice([`${ALICE}:ally`]),
    });
  });

  test('a limited slug read is not filled by private pages: its two places go to pages the caller may read', async () => {
    // Two private live pages come first in the list: a read that dropped them after its limit would answer nothing.
    const list = ['notes/hush', 'people/eve', 'people/alice-hush', ALICE];
    expect({
      basenames: await both('findExactBasenameCandidates', ['default', list], BOUND_DEFAULT, sorted),
      live: await both('readLiveSlugs', ['default', list, { limit: 2 }], BOUND_DEFAULT, sorted),
    }).toEqual({ basenames: twice([ALICE]), live: twice([ALICE]) });
  });

  test('the title, date and alias reads of one page or a page list answer only readable pages, on both routes', async () => {
    const dated = (await owner.readPageReferenceDate('default', 'notes/hush')) as string;
    expect(dated).toMatch(/^\d{4}-/);
    expect(await owner.readPageTitle('default', 'notes/gone-hush')).toBe('Gone Hush');
    expect({
      title: await both('readPageTitle', ['default', ALICE], WIDE, same),
      'title of a private page': await both('readPageTitle', ['default', 'notes/hush'], WIDE, same),
      'title of a private page in the trash': await both('readPageTitle', ['default', 'notes/gone-hush'], WIDE, same),
      'title of a page of a source outside the grant': await both('readPageTitle', ['team', BOB], BOUND_DEFAULT, same),
      'title of a page of a granted source': await both('readPageTitle', ['team', BOB], WIDE, same),
      'title with no claim': await both('readPageTitle', ['default', ALICE], null, same),
      date: await both('readPageReferenceDate', ['default', ALICE], WIDE, v => typeof v),
      'date of a private page': await both('readPageReferenceDate', ['default', 'notes/hush'], WIDE, same),
      'date of a page of a source outside the grant': await both('readPageReferenceDate', ['team', BOB], BOUND_DEFAULT, same),
      'date with no claim': await both('readPageReferenceDate', ['default', ALICE], null, same),
      aliases: await both('readPageAliasRows', [['default', 'team'], [...NAMED, BOB]], WIDE, field('source_id', 'slug', 'alias_norm')),
      'aliases of a bound caller': await both('readPageAliasRows', [['default', 'team'], [...NAMED, BOB]], BOUND_DEFAULT, field('source_id', 'slug', 'alias_norm')),
      'aliases of a source outside the grant': await both('readPageAliasRows', [['team'], [BOB]], BOUND_DEFAULT, same),
      'aliases with no claim': await both('readPageAliasRows', [['default'], [ALICE]], null, same),
      mentions: await both('readTextMentionPages', [['default', 'team'], [...NAMED, BOB, 'notes/alice-meeting']], WIDE, field('source_id', 'slug')),
      'mentions of a source outside the grant': await both('readTextMentionPages', [['team'], [BOB]], BOUND_DEFAULT, same),
      'mentions with no claim': await both('readTextMentionPages', [['default'], [ALICE]], null, same),
    }).toEqual({
      title: twice('Alice Example'),
      'title of a private page': twice(null),
      'title of a private page in the trash': twice(null),
      'title of a page of a source outside the grant': twice(null),
      'title of a page of a granted source': twice('Bob Example'),
      'title with no claim': twice(null),
      date: twice('string'),
      'date of a private page': twice(null),
      'date of a page of a source outside the grant': twice(null),
      'date with no claim': twice(null),
      aliases: twice([`default:${ALICE}:ally`, `team:${BOB}:bobby`]),
      'aliases of a bound caller': twice([`default:${ALICE}:ally`]),
      'aliases of a source outside the grant': twice([]),
      'aliases with no claim': twice([]),
      mentions: twice(['default:notes/alice-meeting', `default:${ALICE}`, `team:${BOB}`]),
      'mentions of a source outside the grant': twice([]),
      'mentions with no claim': twice([]),
    });
  });

  test('the entity identity read keeps pages the caller may read in a granted source, on both routes', async () => {
    // The ids are the answer's own (g1, g2, ...): the pages named and the number of groups they fall in are what stays.
    const slugsAndGroups: Pick = v => (Array.isArray(v) ? { slugs: (v as Row[]).map(r => String(r.slug)).sort(), groups: new Set((v as Row[]).map(r => r.entity_id)).size } : v);
    const pages = [{ sourceId: 'default', slug: ALICE }, { sourceId: 'default', slug: 'notes/hush' }, { sourceId: 'team', slug: BOB }];
    expect(field('slug')(await owner.readEntityIdentityIdsForPages(pages))).toEqual([BOB, 'notes/hush', ALICE].sort());
    expect({
      wide: await both('readEntityIdentityIdsForPages', [pages], WIDE, slugsAndGroups),
      bound: await both('readEntityIdentityIdsForPages', [pages], BOUND_DEFAULT, slugsAndGroups),
      outside: await both('readEntityIdentityIdsForPages', [pages], TEAM_LIST, slugsAndGroups),
      none: await both('readEntityIdentityIdsForPages', [pages], null, same),
    }).toEqual({
      wide: twice({ slugs: [ALICE, BOB].sort(), groups: 2 }),
      bound: twice({ slugs: [ALICE], groups: 1 }),
      outside: twice({ slugs: [BOB], groups: 1 }),
      none: twice([]),
    });
  });

  test('the entity identity read sends no id that is stored for a group or derived from its members, and groups the pages it sends by an id of its own, on both routes', async () => {
    const pages = [...GROUP_AUTO, ...GROUP_PERSON, ...GROUP_NAMED].map(m => ({ sourceId: m.source_id, slug: m.slug }));
    // What a caller could compute offline from a guess at the members: the stored ids and every hash they hold.
    const stored: string[] = IDENTITY_GROUPS.map(([id]) => id);
    const hashes = [decisionId(GROUP_AUTO), decisionId(GROUP_PERSON)];
    expect([...new Set(((await owner.readEntityIdentityIdsForPages(pages)) as Array<{ entity_id: string }>).map(r => r.entity_id))].sort()).toEqual([...stored].sort());
    const shape: Pick = v => {
      const rows = v as Array<{ entity_id: string; source_id: string; slug: string }>;
      const groups = new Map<string, string[]>();
      for (const r of rows) groups.set(r.entity_id, [...groups.get(r.entity_id) ?? [], `${r.source_id}:${r.slug}`]);
      const ids = rows.map(r => r.entity_id);
      return {
        groups: [...groups.values()].map(g => g.sort().join(' ')).sort(),
        leaks: ids.filter(id => stored.includes(id) || hashes.some(h => id.includes(h)) || id.includes('widget') || id.includes('board')),
        automatic: ids.filter(id => id.startsWith('dedupe-auto/')).length,
      };
    };
    expect({
      wide: await both('readEntityIdentityIdsForPages', [pages], IDWIDE, shape),
      bound: await both('readEntityIdentityIdsForPages', [pages], IDG, shape),
      outside: await both('readEntityIdentityIdsForPages', [pages], IDX, shape),
    }).toEqual({
      wide: twice({
        groups: ['idg:orgs/carol-example', 'idg:orgs/widget-co idx:orgs/widget-co', 'idg:people/carol-example idg:people/dana-member idx:people/dana-member'],
        leaks: [], automatic: 3,
      }),
      bound: twice({ groups: ['idg:orgs/carol-example', 'idg:orgs/widget-co', 'idg:people/carol-example idg:people/dana-member'], leaks: [], automatic: 2 }),
      outside: twice({ groups: ['idx:orgs/widget-co', 'idx:people/dana-member'], leaks: [], automatic: 1 }),
    });
  });

  test('the prefix, title, seed and name-variant reads list no private page, on both routes', async () => {
    const prefix = { pattern: 'people/alice%' };
    expect({
      local: field('slug')(await owner.readPrefixCandidates('default', prefix)),
      localVariants: field('slug')(await owner.listNameVariantCandidates('default', VARIANTS)),
    }).toEqual({ local: ['people/alice-example', 'people/alice-hush'], localVariants: ['people/alice-example', 'people/alice-hush'] });
    expect({
      prefix: await both('readPrefixCandidates', ['default', prefix], WIDE, field('slug')),
      prefixes: await both('readPrefixCandidates', ['default', { patterns: ['people/alice%', 'notes/%'] }], WIDE, field('slug')),
      'prefix of a source outside the grant': await both('readPrefixCandidates', ['team', { pattern: 'people/%' }], BOUND_DEFAULT, same),
      'prefix with no claim': await both('readPrefixCandidates', ['default', prefix], null, same),
      'private title': await both('readPrefixTitleMatches', ['default', ['people/alice%'], 'alice hush'], WIDE, field('slug')),
      'public title': await both('readPrefixTitleMatches', ['default', ['people/alice%'], 'alice example'], WIDE, field('slug')),
      'title of a source outside the grant': await both('readPrefixTitleMatches', ['team', ['people/%'], 'bob example'], BOUND_DEFAULT, same),
      'private seed': await both('readSeedTitleSlugs', ['default', ['person'], 'Alice Hush'], WIDE, sorted),
      'public seed': await both('readSeedTitleSlugs', ['default', ['person'], 'Alice Example'], WIDE, sorted),
      'seed of a source outside the grant': await both('readSeedTitleSlugs', ['team', ['person'], 'Bob Example'], BOUND_DEFAULT, same),
      variants: await both('listNameVariantCandidates', ['default', VARIANTS], WIDE, field('slug')),
      'variants of a source outside the grant': await both('listNameVariantCandidates', ['team', { ...VARIANTS, probes: ['%bob%'] }], BOUND_DEFAULT, same),
      'variants with no claim': await both('listNameVariantCandidates', ['default', VARIANTS], null, same),
    }).toEqual({
      prefix: twice(['people/alice-example']),
      prefixes: twice(['notes/alice-meeting', 'people/alice-example']),
      'prefix of a source outside the grant': twice([]),
      'prefix with no claim': twice([]),
      'private title': twice([]),
      'public title': twice(['people/alice-example']),
      'title of a source outside the grant': twice([]),
      'private seed': twice([]),
      'public seed': twice([ALICE]),
      'seed of a source outside the grant': twice([]),
      variants: twice(['people/alice-example']),
      'variants of a source outside the grant': twice([]),
      'variants with no claim': twice([]),
    });
  });

  test('the prefix directory read names no directory of private pages, whatever page policy the client sent', async () => {
    // Two directories hold only private pages and sort first: a read that limits before it filters would name them.
    const patterns = ['%/alice-note', ALICE];
    expect(sorted((await owner.readPrefixDirs('default', patterns)) as string[])).toHaveLength(2);
    expect({
      none: await both('readPrefixDirs', ['default', patterns, 'none'], WIDE, sorted),
      omitted: await both('readPrefixDirs', ['default', patterns], WIDE, sorted),
      caller: await both('readPrefixDirs', ['default', patterns, 'caller'], WIDE, sorted),
      floor: await both('readPrefixDirs', ['default', patterns, 'floor'], WIDE, sorted),
      outside: await both('readPrefixDirs', ['team', ['%/bob%'], 'none'], BOUND_DEFAULT, same),
      noClaim: await both('readPrefixDirs', ['default', patterns, 'none'], null, same),
    }).toEqual({
      none: twice(['people']), omitted: twice(['people']), caller: twice(['people']), floor: twice(['people']),
      outside: twice([]), noClaim: twice([]),
    });
  });

  test('the entity anchored pages read answers nothing for an unreadable entity and lists only readable pages, on both routes', async () => {
    // The owner lists the private note that names the entity, and the private entity's own title.
    expect({ alice: anchored(await owner.readEntityAnchoredPages('default', ALICE)), eve: anchored(await owner.readEntityAnchoredPages('default', 'people/eve')) })
      .toEqual({ alice: { entity: 'Alice Example', pages: ['notes/alice-meeting', 'notes/hush'] }, eve: { entity: 'Eve', pages: [] } });
    expect({
      alice: await both('readEntityAnchoredPages', ['default', ALICE], WIDE, anchored),
      'private entity': await both('readEntityAnchoredPages', ['default', 'people/eve'], WIDE, same),
      'entity in the trash': await both('readEntityAnchoredPages', ['default', 'notes/gone-hush'], WIDE, same),
      'entity of a source outside the grant': await both('readEntityAnchoredPages', ['team', BOB], BOUND_DEFAULT, same),
      'entity with no claim': await both('readEntityAnchoredPages', ['default', ALICE], null, same),
    }).toEqual({
      alice: twice({ entity: 'Alice Example', pages: ['notes/alice-meeting'] }),
      'private entity': twice({ entity: null, pages: [] }),
      'entity in the trash': twice({ entity: null, pages: [] }),
      'entity of a source outside the grant': twice({ entity: null, pages: [] }),
      'entity with no claim': twice({ entity: null, pages: [] }),
    });
  });

  test('the limited reads apply the caller\'s page policy before their limit, so private pages take no place and move no count, on both routes', async () => {
    const SPARE = claim('spare', ['spare', 'default']);
    const SPARE_ONLY = claim('spare', ['spare']);
    const controls = Array.from({ length: 10 }, (_, n) => `ledger/co-${String(n).padStart(2, '0')}`);
    const countOf = (v: unknown, slug: string) => Number((v as Array<{ slug: string; connection_count: number }>).find(r => r.slug === slug)?.connection_count ?? -1);
    // The owner sees the private page first (more links and chunks), so a limit before the policy would push a control out.
    const local = (await owner.readPrefixCandidates('spare', { pattern: 'ledger/co-%' })) as Array<{ slug: string }>;
    expect(local[0]!.slug).toBe('ledger/co-hid');
    // The answer holds the ten readable pages and no private one; the links of a private page add no count, and a link from a granted source does.
    const rows = await both('readPrefixCandidates', ['spare', { patterns: ['ledger/co-%'] }], SPARE, same);
    expect({ count: countOf(rows.frame, 'ledger/co-03'), linked: countOf(rows.frame, 'ledger/co-07'), fromDefault: countOf(rows.frame, 'ledger/co-05') })
      .toEqual({ count: 0, linked: 1, fromDefault: 1 });
    expect([...(rows.frame as Array<{ slug: string }>).map(r => r.slug)].sort()).toEqual(controls);
    expect(rows.frame).toEqual(rows.txn);
    // A link from a source outside the grant adds no count.
    const narrow = await both('readPrefixCandidates', ['spare', { patterns: ['ledger/co-%'] }], SPARE_ONLY, same);
    expect({ fromDefault: countOf(narrow.frame, 'ledger/co-05'), linked: countOf(narrow.frame, 'ledger/co-07') }).toEqual({ fromDefault: 0, linked: 1 });
    // The single-pattern form keeps its limit of five and still fills it from readable pages.
    const single = await both('readPrefixCandidates', ['spare', { pattern: 'ledger/co-%' }], SPARE, v => (v as unknown[]).length);
    expect(single).toEqual(twice(5));

    const owned = (await owner.readPrefixTitleMatches('spare', ['ledger/tt-%'], 'ledger title')) as Array<{ slug: string }>;
    expect(owned.map(r => r.slug)).toEqual(['ledger/tt-a0', 'ledger/tt-a1', 'ledger/tt-a2']);
    expect({
      titles: await both('readPrefixTitleMatches', ['spare', ['ledger/tt-%'], 'ledger title'], SPARE, field('slug')),
      seeds: await both('readSeedTitleSlugs', ['spare', ['ledgerseed'], 'Ledger Seed'], SPARE, sorted),
    }).toEqual({ titles: twice(['ledger/tt-z']), seeds: twice(['ledger/seed-z']) });
    expect((await owner.readSeedTitleSlugs('spare', ['ledgerseed'], 'Ledger Seed')).length).toBe(2);
    expect(await both('readSeedTitleSlugs', ['spare', ['ledgerseed'], 'Ledger Seed'], SPARE_ONLY, sorted)).toEqual(twice(['ledger/seed-z']));
  });

  test('a prefix candidate counts a link only when its origin page is absent, or one the caller may read in its grant, on both routes', async () => {
    const WIDE_SPARE = claim('spare', ['spare', 'team']);
    const SPARE_ONLY = claim('spare', ['spare']);
    const put = (slug: string, page: ReturnType<typeof PAGE>, sourceId: string) => owner.putPage(slug, page, { sourceId });
    await put('origin/acme-example', PAGE('company', 'Origin Acme Example', 'A company.'), 'spare');
    await put('origin/alice-example-open', PAGE('note', 'Origin Alice Example Open', 'A readable page that links to the company.'), 'spare');
    await put('origin/dana-member-open', PAGE('note', 'Origin Dana Member Open', 'A readable page.'), 'spare');
    await put('origin/eve', PAGE('note', 'Origin Eve', 'A private page.', HIDDEN), 'spare');
    await put('origin/carol-example-away', PAGE('note', 'Origin Carol Example Away', 'A page of another source.'), 'team');
    const link = (origin?: string, originSourceId?: string) => owner.addLink('origin/alice-example-open', 'origin/acme-example', 'ctx', 'mentions', 'markdown', origin, undefined,
      { fromSourceId: 'spare', toSourceId: 'spare', ...(originSourceId ? { originSourceId } : {}) });
    await link();
    await link('origin/dana-member-open', 'spare');
    await link('origin/eve', 'spare');
    await link('origin/carol-example-away', 'team');
    const countOf = (v: unknown) => Number((v as Array<{ slug: string; connection_count: number }>).find(r => r.slug === 'origin/acme-example')?.connection_count ?? -1);
    const read = (c: MemberClaim) => both('readPrefixCandidates', ['spare', { pattern: 'origin/acme-%' }], c, countOf);
    // The owner counts every link; a caller counts the link with no origin and the one with a readable origin in its grant.
    expect(countOf(await owner.readPrefixCandidates('spare', { pattern: 'origin/acme-%' }))).toBe(4);
    expect(await read(SPARE_ONLY)).toEqual(twice(2));
    expect(await read(WIDE_SPARE)).toEqual(twice(3));
  });

  test('a link anchors a page only when its origin page is absent, or one the caller may read in its grant, on both routes', async () => {
    const WIDE_SPARE = claim('spare', ['spare', 'team']);
    const SPARE_ONLY = claim('spare', ['spare']);
    const put = (slug: string, page: ReturnType<typeof PAGE>, sourceId: string) => owner.putPage(slug, page, { sourceId });
    await put('anchor/acme-example', PAGE('company', 'Anchor Acme Example', 'A company.'), 'spare');
    // None of these names the entity, so a link is the only thing that anchors them.
    for (const slug of ['alice-example-open', 'bob-example-open', 'carol-example-via-eve', 'dana-member-via-away']) await put(`anchor/${slug}`, PAGE('note', `Anchor ${slug}`, 'A note.'), 'spare');
    await put('anchor/dana-member-open', PAGE('note', 'Anchor Dana Member Open', 'A readable page.'), 'spare');
    await put('anchor/eve', PAGE('note', 'Anchor Eve', 'A private page.', HIDDEN), 'spare');
    await put('anchor/carol-example-away', PAGE('note', 'Anchor Carol Example Away', 'A page of another source.'), 'team');
    const link = (from: string, origin?: string, originSourceId?: string) => owner.addLink(`anchor/${from}`, 'anchor/acme-example', 'ctx', 'mentions', 'markdown', origin, undefined,
      { fromSourceId: 'spare', toSourceId: 'spare', ...(originSourceId ? { originSourceId } : {}) });
    await link('alice-example-open');
    await link('bob-example-open', 'anchor/dana-member-open', 'spare');
    await link('carol-example-via-eve', 'anchor/eve', 'spare');
    await link('dana-member-via-away', 'anchor/carol-example-away', 'team');
    const slugs = (v: unknown) => (v as { pages: Array<{ slug: string }> }).pages.map(p => p.slug.replace('anchor/', '')).sort();
    const read = (c: MemberClaim) => both('readEntityAnchoredPages', ['spare', 'anchor/acme-example'], c, slugs);
    // The owner reads every anchor; a caller reads the ones whose link has no origin or an origin it may read in its grant.
    expect(slugs(await owner.readEntityAnchoredPages('spare', 'anchor/acme-example'))).toEqual(['alice-example-open', 'bob-example-open', 'carol-example-via-eve', 'dana-member-via-away']);
    expect(await read(SPARE_ONLY)).toEqual(twice(['alice-example-open', 'bob-example-open']));
    expect(await read(WIDE_SPARE)).toEqual(twice(['alice-example-open', 'bob-example-open', 'dana-member-via-away']));
  });

  test('the anchored pages read fills its ten places from readable pages only, and a private entity answers as a missing one, on both routes', async () => {
    const SPARE = claim('spare', ['spare']);
    const names = (v: unknown) => (v as { entity: { title: string | null } | null; pages: Array<{ id: number }> }).pages.length;
    // The owner gets ten private pages, all newer than the two readable ones.
    expect(names(await owner.readEntityAnchoredPages('spare', 'ledger/acme-example-quill'))).toBe(10);
    const found = await both('readEntityAnchoredPages', ['spare', 'ledger/acme-example-quill'], SPARE, v => ({ entity: (v as { entity: { title: string } | null }).entity?.title ?? null, pages: names(v) }));
    expect(found).toEqual(twice({ entity: 'Acme Example Quill', pages: 2 }));
    expect({
      hidden: await both('readEntityAnchoredPages', ['spare', 'ledger/acme-example-hush'], SPARE, same),
      missing: await both('readEntityAnchoredPages', ['spare', 'ledger/no-such'], SPARE, same),
    }).toEqual({ hidden: twice({ entity: null, pages: [] }), missing: twice({ entity: null, pages: [] }) });
  });

  test('the belief history read sends only rows the caller may read, and a page it may not read answers as a missing page, on both routes', async () => {
    const spec = (over: Row = {}) => ({ sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, ...over });
    const raw = (await owner.readBeliefHistoryRows(spec() as never)) as Row[];
    const allowed = (await readBeliefHistoryPage(owner, { sourceId: 'default', remote: true })).rows.map(r => Number(r.id));
    // Coverage events, the baselines of private pages and of the soft-deleted page are among the raw rows; the caller may read two.
    expect(raw.length).toBeGreaterThan(allowed.length + 3);
    expect(allowed).toHaveLength(2);
    const hidden = raw.filter(r => !allowed.includes(Number(r.id)));
    const rowsOf = (v: unknown) => v as Row[];
    // The whole raw rows of readable events cross, and no row of an unreadable one in any shape: not its id, not a stub.
    const shapes = (v: unknown) => rowsOf(v).map(r => ({ id: Number(r.id), keys: Object.keys(r).sort(), subject: r.subject_key !== null && r.subject_key !== undefined, slug: typeof r.slug }));
    const wanted = raw.filter(r => allowed.includes(Number(r.id))).map(r => ({ id: Number(r.id), keys: Object.keys(r).sort(), subject: true, slug: 'string' }));
    expect(await both('readBeliefHistoryRows', [spec()], WIDE, shapes)).toEqual(twice(wanted));
    const hiddenIds = new Set(hidden.map(r => Number(r.id)));
    expect(await both('readBeliefHistoryRows', [spec()], WIDE, v => rowsOf(v).filter(r => hiddenIds.has(Number(r.id))).length)).toEqual(twice(0));
    // A slug, a subject key and a time window that name only unreadable events answer as ones that name nothing.
    const now = Date.now();
    const windows: Array<[string, Row]> = [
      ['plain', {}], ['after an hour ago', { recordedAfter: new Date(now - 3_600_000).toISOString() }], ['until next hour', { recordedUntil: new Date(now + 3_600_000).toISOString() }],
      ['a window around the seed', { recordedAfter: new Date(now - 3_600_000).toISOString(), recordedUntil: new Date(now + 3_600_000).toISOString() }],
      ['a window long before', { recordedAfter: '2000-01-01T00:00:00Z', recordedUntil: '2001-01-01T00:00:00Z' }],
      ['a cursor', { afterId: 1 }], ['a cursor of one row', { afterId: 0, limit: 1 }], ['newest first', { descending: true, beforeId: 1_000_000 }], ['newest first, one row', { descending: true, beforeId: 1_000_000, limit: 1 }],
    ];
    const missing: Record<string, unknown> = {};
    for (const [name, over] of windows) missing[name] = await both('readBeliefHistoryRows', [spec({ ...over, slug: 'no/such-page' })], WIDE, same);
    expect(missing).toEqual(Object.fromEntries(windows.map(([name]) => [name, twice([])])));
    for (const slug of ['notes/hush', 'people/eve', 'people/alice-hush', 'notes/gone-hush']) {
      const asked: Record<string, unknown> = {};
      for (const [name, over] of windows) asked[name] = await both('readBeliefHistoryRows', [spec({ ...over, slug })], WIDE, same);
      expect({ slug, asked }).toEqual({ slug, asked: missing });
    }
    const hiddenKey = String(hidden.find(r => r.slug === 'notes/hush')?.subject_key ?? hidden[0]!.subject_key);
    for (const over of [{ subjectKey: hiddenKey }, { subjectKeys: [hiddenKey] }, { subjectKeys: [hiddenKey], limit: 1 }, { subjectKey: hiddenKey, descending: true, beforeId: 1_000_000, limit: 1 }]) {
      expect({ over, a: await both('readBeliefHistoryRows', [spec(over)], WIDE, same) }).toEqual({ over, a: twice([]) });
    }
    // A readable page keeps its history, and a page of another granted source answers its own.
    expect(await both('readBeliefHistoryRows', [spec({ slug: ALICE })], WIDE, v => rowsOf(v).map(r => r.slug))).toEqual(twice([ALICE]));
    expect(await both('readBeliefHistoryRows', [spec({ sourceId: 'team' })], WIDE, v => rowsOf(v).map(r => r.slug))).toEqual(twice([BOB]));
    expect({
      outside: await both('readBeliefHistoryRows', [spec({ sourceId: 'team' })], BOUND_DEFAULT, same),
      none: await both('readBeliefHistoryRows', [spec()], null, same),
      'a page of a source outside the grant': await both('readBeliefHistoryRows', [spec({ sourceId: 'team', slug: BOB })], BOUND_DEFAULT, same),
    }).toEqual({ outside: twice([]), none: twice([]), 'a page of a source outside the grant': twice([]) });
    // The caller's own history reader pages on what it was sent, however small its pages: it reads every row it may read.
    for (const limit of [1, 2, 100]) {
      for (const descending of [false, true]) {
        const seen: number[] = [];
        let cursor: number | undefined;
        for (let pages = 0; pages < 20; pages += 1) {
          const page = await asCaller(() => readBeliefHistoryPage(client, { sourceId: 'default', remote: true, limit, descending, ...(descending ? { beforeId: cursor } : { afterId: cursor ?? 0 }) }), WIDE);
          seen.push(...page.rows.map(r => Number(r.id)));
          if (page.lastScannedId === null || page.scanned < limit) break;
          cursor = page.lastScannedId;
        }
        expect({ limit, descending, seen: [...seen].sort((x, y) => x - y) }).toEqual({ limit, descending, seen: allowed });
      }
    }
  });

  test('a long run of hidden belief events leaves no trace: a hidden-only subject, key list, window and cursor answer as absent ones, on both routes', async () => {
    // The `spare` source holds 600 events the caller may not read (more than any scan budget a server could set), then two it may.
    const incarnation = (await owner.readLedgerSource('spare'))!.incarnation;
    // A link key by the writers' grammar: a page lifetime, the target page by incarnation and slug (a page that does not exist hides nothing), a kind. Only page and link events are read remotely.
    const SPARE_LT = '00000000-0000-4000-8000-0000000000e2';
    await owner.mintBeliefLifetime({ lifetime: SPARE_LT, sourceId: 'spare', incarnation, slug: 'ledger/ref', pageId: Number((await owner.getPage('ledger/ref', { sourceId: 'spare' }))!.id) });
    const lkey = (name: string) => JSON.stringify(['l', `L:${SPARE_LT}`, `S:${incarnation}:notes/${name}`, 'mentions', null, null]);
    const PUBLICATION = '00000000-0000-4000-8000-0000000000e1';
    const event = (n: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow => ({
      event_key: n.toString(16).padStart(4, '0'), source_id: 'spare', source_incarnation: incarnation, page_lifetime: SPARE_LT, slug: 'ledger/ref', subject_kind: 'link',
      subject_key: lkey(`run-${n}`), event_type: 'link.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row', visibility: 'private',
      publication_id: PUBLICATION, ord: n, source_time: null, valid_from: null, valid_until: null, value: JSON.stringify({ link_kind: 'mentions' }), value_hash: `vh${n}`,
      prior_hash: null, state_hash: `sh${n}`, cause: JSON.stringify({ op: 'put_page' }), claim_fp: null, purged: false, redacted_fields: null, ...over,
    });
    await owner.insertBeliefEvents(Array.from({ length: 600 }, (_, i) => event(0x100 + i, { subject_key: i % 2 === 0 ? lkey('run-even') : lkey('run-odd') })));
    await new Promise(resolve => setTimeout(resolve, 60));
    const hiddenOnly = new Date().toISOString();
    await new Promise(resolve => setTimeout(resolve, 60));
    await owner.insertBeliefEvents([event(0x400, { visibility: 'world', subject_key: lkey('late-a') }), event(0x401, { visibility: 'world', subject_key: lkey('late-b') })]);
    await owner.markBeliefCommits([PUBLICATION]);
    const spec = (over: Row = {}) => ({ sourceId: 'spare', slug: null, subjectKey: null, afterId: 0, limit: 1, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, ...over });
    const SPARE = claim('spare', ['spare']);
    const keys: Pick = v => (Array.isArray(v) ? (v as Row[]).map(r => (r.continuation === true ? 'marker' : String(r.subject_key))) : v);
    const lastId = Number(((await owner.readBeliefHistoryRows(spec({ limit: 5000 }) as never)) as Row[]).at(-1)!.id);
    const ask = async (over: Row) => (await both('readBeliefHistoryRows', [spec(over)], SPARE, keys)).frame;
    const hiddenAsks = {
      subjectKey: await ask({ subjectKey: lkey('run-even') }), subjectKeys: await ask({ subjectKeys: [lkey('run-even'), lkey('run-odd')] }),
      window: await ask({ recordedAfter: '2000-01-01T00:00:00Z', recordedUntil: hiddenOnly }), after: await ask({ afterId: lastId }), descendingBefore: await ask({ descending: true, beforeId: 0x1ff }),
    };
    const absentAsks = {
      subjectKey: await ask({ subjectKey: lkey('absent') }), subjectKeys: await ask({ subjectKeys: [lkey('absent'), lkey('none')] }),
      window: await ask({ recordedAfter: '2000-01-01T00:00:00Z', recordedUntil: '2001-01-01T00:00:00Z' }), after: await ask({ afterId: lastId + 100 }), descendingBefore: await ask({ descending: true, beforeId: 1 }),
    };
    expect(hiddenAsks).toEqual(absentAsks);
    expect(Object.values(absentAsks).flat()).toEqual([]);
    // With a limit of 1 the readable events are still found, one at a time, behind the whole run, and no marker is sent.
    const first = await ask({});
    const afterFirst = await ask({ afterId: Number(((await owner.readBeliefHistoryRows(spec({ limit: 5000, subjectKeys: [lkey('late-a')] }) as never)) as Row[])[0]!.id) });
    const newest = await ask({ descending: true });
    expect({ first, afterFirst, newest }).toEqual({ first: [lkey('late-a')], afterFirst: [lkey('late-b')], newest: [lkey('late-b')] });
    const all = await ask({ limit: 5000 });
    expect(all).toEqual([lkey('late-a'), lkey('late-b')]);
    // The caller's own reader walks the same way, a page at a time.
    const seen: string[] = [];
    let cursor = 0;
    for (let pages = 0; pages < 5; pages += 1) {
      const page = await asCaller(() => readBeliefHistoryPage(client, { sourceId: 'spare', remote: true, limit: 1, afterId: cursor }), SPARE);
      seen.push(...page.rows.map(r => r.subject_key));
      if (page.lastScannedId === null || page.scanned < 1) break;
      cursor = page.lastScannedId;
    }
    expect(seen).toEqual([lkey('late-a'), lkey('late-b')]);
  });

  test('a belief link to a page of a source outside the grant is not sent, whether it names the page by lifetime, by slug or as its origin, on both routes', async () => {
    await createRustSource(owner, 'ring', {});
    const ringIds: Record<string, number> = {};
    for (const slug of ['notes/ring-open', 'notes/ring-near']) {
      await owner.putPage(slug, PAGE('note', slug, 'A page of the ring source.'), { sourceId: 'ring' });
      ringIds[slug] = Number((await owner.getPage(slug, { sourceId: 'ring' }))!.id);
    }
    const ring = (await owner.readLedgerSource('ring'))!.incarnation;
    const teamInc = (await owner.readLedgerSource('team'))!.incarnation;
    const LT = { open: '00000000-0000-4000-8000-0000000000f1', near: '00000000-0000-4000-8000-0000000000f2' };
    await owner.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'ring', incarnation: ring, slug: 'notes/ring-open', pageId: ringIds['notes/ring-open']! });
    await owner.mintBeliefLifetime({ lifetime: LT.near, sourceId: 'ring', incarnation: ring, slug: 'notes/ring-near', pageId: ringIds['notes/ring-near']! });
    const bob = String(((await owner.readBeliefHistoryRows({ sourceId: 'team', slug: BOB, subjectKey: null, afterId: 0, limit: 5, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false } as never)) as Row[])[0]!.page_lifetime);
    expect(bob).toMatch(/^[0-9a-f-]{36}$/);
    const PUBLICATION = '00000000-0000-4000-8000-0000000000e2';
    const link = (n: number, key: Array<string | null>, label: Row) => ({
      event_key: `b${n}`, source_id: 'ring', source_incarnation: ring, page_lifetime: LT.open, slug: 'notes/ring-open', subject_kind: 'link', subject_key: JSON.stringify(['l', ...key]),
      event_type: 'link.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row', visibility: 'world', publication_id: PUBLICATION, ord: n,
      source_time: null, valid_from: null, valid_until: null, value: JSON.stringify({ link_kind: 'mentions' }), value_hash: `lvh${n}`, prior_hash: null, state_hash: `lsh${n}`,
      cause: JSON.stringify({ op: 'put_page', label: { from: ['ring', 'notes/ring-open'], ...label } }), claim_fp: null, purged: false, redacted_fields: null,
    }) as BeliefEventInsertRow;
    await owner.insertBeliefEvents([
      link(1, [`L:${LT.open}`, `L:${bob}`, 'mentions', null, null], { to: ['team', BOB] }),
      link(2, [`L:${LT.open}`, `S:${teamInc}:people/bob-nolife`, 'mentions', null, null], { to: ['team', 'people/bob-nolife'] }),
      link(3, [`L:${LT.open}`, `L:${LT.near}`, 'mentions', null, `L:${bob}`], { to: ['ring', 'notes/ring-near'], origin: ['team', BOB] }),
      link(4, [`L:${LT.open}`, `L:${LT.near}`, 'mentions', null, null], { to: ['ring', 'notes/ring-near'] }),
    ]);
    await owner.markBeliefCommits([PUBLICATION]);
    const spec = (over: Row = {}) => ({ sourceId: 'ring', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, ...over });
    const RING = claim('ring', ['ring']);
    const RING_TEAM = claim('ring', ['ring', 'team']);
    const keys: Pick = v => (Array.isArray(v) ? (v as Row[]).map(r => String(r.event_type) + ':' + String(r.subject_key).replaceAll(bob, 'BOB')) : v);
    const text: Pick = v => JSON.stringify(v);
    const near = `link.asserted:${JSON.stringify(['l', `L:${LT.open}`, `L:${LT.near}`, 'mentions', null, null])}`;
    expect({
      ringOnly: await both('readBeliefHistoryRows', [spec()], RING, keys),
      oneAtATime: await both('readBeliefHistoryRows', [spec({ limit: 1 })], RING, keys),
      newest: await both('readBeliefHistoryRows', [spec({ limit: 1, descending: true })], RING, keys),
    }).toEqual({ ringOnly: twice([near]), oneAtATime: twice([near]), newest: twice([near]) });
    // Nothing of the page in `team` crosses in any column.
    const wire = await both('readBeliefHistoryRows', [spec()], RING, text);
    expect(JSON.stringify(wire)).not.toMatch(new RegExp(`${bob}|people/bob|${teamInc}`));
    // A caller granted both sources reads all four links (the positive control).
    expect(await both('readBeliefHistoryRows', [spec()], RING_TEAM, v => (v as Row[]).length)).toEqual(twice(4));
    // A subject key of a hidden link answers as one that matches nothing.
    expect(await both('readBeliefHistoryRows', [spec({ subjectKey: JSON.stringify(['l', `L:${LT.open}`, `L:${bob}`, 'mentions', null, null]) })], RING, same)).toEqual(twice([]));
  });

  test('a belief link that names a page the caller may not read is not sent, by lifetime or by slug, and no fact event is sent, on both routes', async () => {
    await createRustSource(owner, 'orbit', {});
    const ids: Record<string, number> = {};
    for (const [slug, frontmatter] of [['notes/orbit-open', {}], ['notes/orbit-near', {}], ['notes/orbit-hidden', HIDDEN], ['notes/orbit-bare', HIDDEN]] as const) {
      await owner.putPage(slug, PAGE('note', slug, 'A page of the orbit source.', frontmatter), { sourceId: 'orbit' });
      ids[slug] = Number((await owner.getPage(slug, { sourceId: 'orbit' }))!.id);
    }
    const inc = (await owner.readLedgerSource('orbit'))!.incarnation;
    const LT = { open: '00000000-0000-4000-8000-0000000000a1', near: '00000000-0000-4000-8000-0000000000a2', hidden: '00000000-0000-4000-8000-0000000000a3' };
    for (const [lifetime, slug] of [[LT.open, 'notes/orbit-open'], [LT.near, 'notes/orbit-near'], [LT.hidden, 'notes/orbit-hidden']] as const) {
      await owner.mintBeliefLifetime({ lifetime, sourceId: 'orbit', incarnation: inc, slug, pageId: ids[slug]! });
    }
    const PUBLICATION = '00000000-0000-4000-8000-0000000000e3';
    const label = (entity: string | null) => JSON.stringify({ op: 'put_page', label: { subject_slug: 'notes/orbit-open', ...(entity ? { entity_slug: entity } : {}) } });
    // A link key by the writers' grammar: the open page by its lifetime, the target by lifetime or by incarnation and slug, a kind. A fact key names its page the same way.
    const linkKey = (to: string) => JSON.stringify(['l', `L:${LT.open}`, to, 'mentions', null, null]);
    const factKey = (n: number) => JSON.stringify(['f', `L:${LT.open}`, `v${n}`, `ffp${n}`, 'world']);
    const row = (n: number, over: Partial<BeliefEventInsertRow>) => ({
      event_key: `c${n}`, source_id: 'orbit', source_incarnation: inc, page_lifetime: LT.open, slug: 'notes/orbit-open', subject_kind: 'link', subject_key: linkKey(`L:${LT.near}`),
      event_type: 'link.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row', visibility: 'world', publication_id: PUBLICATION, ord: n,
      source_time: null, valid_from: null, valid_until: null, value: JSON.stringify({ link_kind: 'mentions' }), value_hash: `fvh${n}`, prior_hash: null, state_hash: `fsh${n}`,
      cause: label(null), claim_fp: null, purged: false, redacted_fields: null, ...over,
    }) as BeliefEventInsertRow;
    const linkRow = (n: number, to: string, toPage: string) => row(n, { subject_key: linkKey(to), cause: JSON.stringify({ op: 'put_page', label: { from: ['orbit', 'notes/orbit-open'], to: ['orbit', toPage] } }) });
    const factRow = (n: number, over: Partial<BeliefEventInsertRow>) => row(n, { subject_kind: 'fact', event_type: 'fact.asserted', subject_key: factKey(n), value: JSON.stringify({ fact: `claim ${n}` }), claim_fp: `ffp${n}`, ...over });
    await owner.insertBeliefEvents([
      linkRow(1, `L:${LT.hidden}`, 'notes/orbit-hidden'),
      linkRow(2, `S:${inc}:notes/orbit-hidden`, 'notes/orbit-hidden'),
      linkRow(3, `S:${inc}:notes/orbit-bare`, 'notes/orbit-bare'),
      factRow(4, { value: JSON.stringify({ fact: 'b', entity: `S:${inc}:notes/orbit-hidden` }) }),
      factRow(5, {}),
      factRow(6, { cause: label('notes/orbit-near'), value: JSON.stringify({ fact: 'c', entity: `L:${LT.near}` }) }),
      linkRow(7, `L:${LT.near}`, 'notes/orbit-near'),
    ]);
    await owner.markBeliefCommits([PUBLICATION]);
    const spec = (over: Row = {}) => ({ sourceId: 'orbit', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, ...over });
    const ORBIT = claim('orbit', ['orbit']);
    const keys: Pick = v => (Array.isArray(v) ? (v as Row[]).filter(r => r.subject_kind === 'fact' || r.subject_kind === 'link').map(r => String(r.subject_key)) : v);
    const text: Pick = v => JSON.stringify(v);
    expect({
      all: await both('readBeliefHistoryRows', [spec()], ORBIT, keys),
      removal: await both('readBeliefHistoryRows', [spec({ subjectKey: linkKey(`L:${LT.hidden}`) })], ORBIT, same),
    }).toEqual({ all: twice([linkKey(`L:${LT.near}`)]), removal: twice([]) });
    const wire = await both('readBeliefHistoryRows', [spec()], ORBIT, text);
    expect(JSON.stringify(wire)).not.toMatch(new RegExp(`${LT.hidden}|orbit-hidden|orbit-bare`));
    // The same read in process, with no server between, answers the same link.
    expect((await readBeliefHistoryPage(owner, { sourceId: 'orbit', remote: true })).rows.filter(r => r.subject_kind === 'fact' || r.subject_kind === 'link').map(r => r.subject_key)).toEqual([linkKey(`L:${LT.near}`)]);
  });

  test('a readable page event carries no totals of the subjects behind it, so a link to a private page adds nothing a caller can count, on both routes', async () => {
    const TALLY = claim('tally', ['tally']);
    await createRustSource(owner, 'tally', {});
    const put = (slug: string, page: ReturnType<typeof PAGE>) => owner.putPage(slug, page, { sourceId: 'tally' });
    await put('notes/widget-co-note', PAGE('note', 'Widget Co Note', 'A readable page that links to a private one.'));
    await put('people/eve', PAGE('person', 'Eve', 'A private page.', HIDDEN));
    await owner.addLink('notes/widget-co-note', 'people/eve', 'ctx', 'mentions', 'markdown', undefined, undefined, { fromSourceId: 'tally', toSourceId: 'tally' });
    await enableBeliefLedger(owner, 'tally');
    const spec = { sourceId: 'tally', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
    const pageEvents = (v: unknown) => (v as Row[]).filter(r => r.subject_kind === 'page' && r.slug === 'notes/widget-co-note');
    const asObject = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as Row | null;
    // The owner's own history keeps the totals: one link, to the private page.
    const local = pageEvents(await owner.readBeliefHistoryRows(spec as never));
    expect(local).toHaveLength(1);
    expect(asObject(local[0]!.value)!.counts).toMatchObject({ links: 1 });
    // The caller reads the same page event, without the totals.
    const seen = await both('readBeliefHistoryRows', [spec], TALLY, v => pageEvents(v).map(r => ({ id: Number(r.id), type: r.event_type, revision: asObject(r.value)!.revision_after, counts: 'counts' in asObject(r.value)! })));
    expect(seen).toEqual(twice([{ id: Number(local[0]!.id), type: 'baseline', revision: asObject(local[0]!.value)!.revision_after, counts: false }]));
    const wire = await both('readBeliefHistoryRows', [spec], TALLY, v => JSON.stringify(v).includes('"counts"'));
    expect(wire).toEqual(twice(false));
  });

  test('a readable page event commits to nothing it lacks: no hash of it lets a caller test a guess at the totals, on both routes and in process', async () => {
    const TALLY = claim('tally', ['tally']);
    await createRustSource(owner, 'tally', {});
    const put = (slug: string, page: ReturnType<typeof PAGE>) => owner.putPage(slug, page, { sourceId: 'tally' });
    await put('notes/widget-co-note', PAGE('note', 'Widget Co Note', 'A readable page that links to a private one.'));
    await put('people/eve', PAGE('person', 'Eve', 'A private page.', HIDDEN));
    await owner.addLink('notes/widget-co-note', 'people/eve', 'ctx', 'mentions', 'markdown', undefined, undefined, { fromSourceId: 'tally', toSourceId: 'tally' });
    await enableBeliefLedger(owner, 'tally');
    const spec = { sourceId: 'tally', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
    const asObject = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as Row | null;
    const pageEvents = (v: unknown) => (v as Row[]).filter(r => r.subject_kind === 'page' && r.slug === 'notes/widget-co-note');
    const local = pageEvents(await owner.readBeliefHistoryRows(spec as never));
    expect(local).toHaveLength(1);
    const whole = asObject(local[0]!.value)!;
    // The owner's row hashes its whole value, totals included, and every guess at the totals is a small tuple.
    expect(local[0]!.value_hash).toBe(valueHash(whole));
    const guesses = new Set<string>();
    for (let facts = 0; facts < 4; facts++) for (let takes = 0; takes < 4; takes++) for (let links = 0; links < 4; links++) for (let link_transitions = 0; link_transitions < 4; link_transitions++) {
      guesses.add(valueHash({ ...whole, counts: { facts, takes, links, link_transitions } }));
    }
    expect(guesses.has(String(local[0]!.value_hash))).toBe(true);
    const commitments = (rows: Row[]) => rows.map(r => ({ guessed: guesses.has(String(r.value_hash)), prior: r.prior_hash ?? null, state: r.state_hash === local[0]!.state_hash }));
    const seen = await both('readBeliefHistoryRows', [spec], TALLY, v => commitments(pageEvents(v)));
    expect(seen).toEqual(twice([{ guessed: false, prior: null, state: false }]));
    // The in-process remote reader sends the same.
    const inProcess = (await readBeliefHistoryPage(owner, { sourceId: 'tally', remote: true })).rows as unknown as Row[];
    expect(commitments(pageEvents(inProcess))).toEqual([{ guessed: false, prior: null, state: false }]);
    // Every other row of a remote read leaves out the page state hash too: it covers the private subjects of the page.
    const states = await both('readBeliefHistoryRows', [spec], TALLY, v => (v as Row[]).filter(r => r.state_hash === local[0]!.state_hash).length);
    expect(states).toEqual(twice(0));
  });

  test('the limited slug reads take at most 64 slugs of at most 4096 bytes, on both routes', async () => {
    const many = Array.from({ length: 64 }, (_, i) => `notes/n-${i}`);
    expect({
      full: await both('readLiveSlugs', ['default', many], WIDE, sorted),
      'too many': await both('readLiveSlugs', ['default', [...many, 'notes/more']], WIDE, same),
      'too long': await both('readLiveSlugs', ['default', ['notes/a'.padEnd(4097, 'x')]], WIDE, same),
      'longest': await both('findExactBasenameCandidates', ['default', ['notes/a'.padEnd(4096, 'x')]], WIDE, same),
      'basenames too many': await both('findExactBasenameCandidates', ['default', [...many, 'notes/more']], WIDE, same),
      'basenames too long': await both('findExactBasenameCandidates', ['default', ['notes/a'.padEnd(4097, 'x')]], WIDE, same),
      'outside the grant too many': await both('readLiveSlugs', ['team', [...many, 'notes/more']], BOUND_DEFAULT, same),
    }).toEqual({
      full: twice([]),
      'too many': twice('permission_denied:too_many_slugs'),
      'too long': twice('permission_denied:slug_too_long'),
      longest: twice([]),
      'basenames too many': twice('permission_denied:too_many_slugs'),
      'basenames too long': twice('permission_denied:slug_too_long'),
      'outside the grant too many': twice([]),
    });
  });

  test('the alias and text-mention reads refuse a source list and slug list whose pairs pass 16384, counting the distinct sources of the grant and the distinct slugs, on both routes', async () => {
    const slugsOf = (n: number) => Array.from({ length: n }, (_, i) => `notes/pair-${i}`);
    const LIMIT = 16_384;
    const out: Record<string, unknown> = {};
    for (const member of ['readPageAliasRows', 'readTextMentionPages']) {
      out[member] = {
        'one source, at the limit': await both(member, [['default'], slugsOf(LIMIT)], WIDE, same),
        'one source, over': await both(member, [['default'], slugsOf(LIMIT + 1)], WIDE, same),
        'two sources, at the limit': await both(member, [['default', 'team'], slugsOf(LIMIT / 2)], WIDE, same),
        'two sources, over': await both(member, [['default', 'team'], slugsOf(LIMIT / 2 + 1)], WIDE, same),
        'repeated slugs count once': await both(member, [['default', 'default'], Array.from({ length: LIMIT * 2 }, () => 'notes/pair-0')], WIDE, same),
        'a source outside the grant counts for nothing': await both(member, [['default', 'no-such-source', 'another-one'], slugsOf(LIMIT)], BOUND_DEFAULT, same),
      };
    }
    const expected = {
      'one source, at the limit': twice([]),
      'one source, over': twice('permission_denied:probe_too_large'),
      'two sources, at the limit': twice([]),
      'two sources, over': twice('permission_denied:probe_too_large'),
      'repeated slugs count once': twice([]),
      'a source outside the grant counts for nothing': twice([]),
    };
    expect(out).toEqual({ readPageAliasRows: expected, readTextMentionPages: expected });
  });

  test('every list read by slug refuses a slug over 4096 bytes and a product of sources and slug bytes over 16 MiB, before any native read, on both routes', async () => {
    const oversized = 'a'.repeat(4097);
    // Two bytes a character after the two-byte prefix: 2047 of them make 4096 bytes (allowed), 2048 make 4098 (not).
    const two = (n: number) => `n/${'é'.repeat(n)}`;
    // 4096 distinct slugs of 4096 bytes are 16 MiB for one source (the budget) and 32 MiB for two.
    const heavy = Array.from({ length: 4096 }, (_, i) => `${String(i).padStart(6, '0')}${'x'.repeat(4090)}`);
    const pairRead = ['readPageAliasRows', 'readTextMentionPages'];
    const members: Array<[string, (slugs: string[]) => unknown[]]> = [
      ['readPageAliasRows', slugs => [['default', 'team'], slugs]],
      ['readTextMentionPages', slugs => [['default', 'team'], slugs]],
      ['listLivePageTitles', slugs => ['default', slugs]],
      ['listPageAliasNames', slugs => ['default', slugs]],
      ['readEntityIdentityIdsForPages', slugs => [slugs.map(slug => ({ sourceId: 'default', slug }))]],
    ];
    const refused = (reason: string) => `permission_denied:${reason}`;
    const direct: Record<string, unknown> = {};
    for (const [member, args] of members) {
      // The native reads the scope lets through: a refused list must make none.
      let natives = 0;
      const scoped = remoteArgScope(owner, member, async () => { natives += 1; return []; }, () => true)!;
      const answer = (slugs: string[]) => asCaller(() => scoped(...args(slugs)), WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
      const outcome = { oversized: await answer([ALICE, oversized]), twoByteOversized: await answer([two(2048)]), natives };
      direct[member] = { ...outcome, twoByteAllowed: await answer([two(2047)]), overBudget: await answer(heavy), overPairs: await answer(Array.from({ length: 16_385 }, (_, i) => `n/p-${i}`)), nativesAfter: natives };
    }
    expect(direct).toEqual(Object.fromEntries(members.map(([member]) => [member, {
      oversized: refused('slug_too_long'), twoByteOversized: refused('slug_too_long'), natives: 0,
      twoByteAllowed: 'answered',
      // The two pair reads take two sources: their product is over the budget. The identity read lists the source id with every slug,
      // and the call's lists count every string in them, so its list of exactly the budget in slug bytes is over too. The two one-source reads are at it.
      overBudget: [...pairRead, 'readEntityIdentityIdsForPages'].includes(member) ? refused('probe_too_large') : 'answered',
      // No list names more than 16384 distinct entries: the one-source reads refuse over that count too, as the pair reads and the identity read do.
      overPairs: refused('probe_too_large'),
      nativesAfter: member === 'listLivePageTitles' || member === 'listPageAliasNames' ? 2 : 1,
    }])));
    // Through the served client, on an ordinary frame and inside a transaction.
    const served: Record<string, unknown> = {};
    for (const [member, args] of members) {
      served[member] = { oversized: await both(member, args([ALICE, oversized]), WIDE, same), ...(pairRead.includes(member) ? { overBudget: await both(member, args(heavy), WIDE, same) } : {}) };
    }
    expect(served).toEqual(Object.fromEntries(members.map(([member]) => [member, {
      oversized: twice(refused('slug_too_long')), ...(pairRead.includes(member) ? { overBudget: twice(refused('probe_too_large')) } : {}),
    }])));
  });

  test('every lifted member that takes a client list refuses a list of more than 16384 distinct entries, an entry over 4096 bytes and more than 16 MiB of entries, and a prefix list of more than 64 patterns, before any native read', async () => {
    const MANY = Array.from({ length: 16_385 }, (_, i) => `n/p-${i}`);
    const AT_LIMIT = MANY.slice(0, 16_384);
    // 4097 distinct entries of 4096 bytes are over 16 MiB and under the count cap.
    const HEAVY = Array.from({ length: 4097 }, (_, i) => `${String(i).padStart(6, '0')}${'x'.repeat(4090)}`);
    const refs = (items: unknown[]) => items.map(slug => ({ source_id: 'default', slug }));
    const reflex = { sourceIds: ['default'], privacy: 'caller' };
    const lists: Array<[string, (items: string[]) => unknown[], string?]> = [
      ['listReadablePageSlugs', items => ['default', items, { sourceId: 'default' }, 2]],
      ['readBriefEntityPages', items => ['default', items, { privacy: 'none' }]],
      ['readSiblingGroupRows', items => ['default', items, {}]],
      ['readReflexLiveKeys', items => [reflex, items]],
      ['readReflexPages', items => [reflex, { kind: 'titles', titlesLc: items }]],
      ['readEntityNewestFacts', items => [{ sourceId: 'default', slugs: items }]],
      ['countWorldFacts', items => [{ sourceId: 'default', entitySlugs: items }]],
      
      ['listGlobalPurgeWithdrawals', items => ['default', items, false]],
      ['probePageTypes', items => [[items], { sourceId: 'default' }]],
      ['scanExactBatch', items => [{ sourceIds: ['default'], phrase: 'alice', excludeSlugPrefixes: items }, 0, 10, 1000]],
      ['listRelationshipNoteRows', items => [items.map(slug => ({ slug, source_id: 'default' })), {}]],
      ['readAdmittedPageDateFields', items => [refs(items), {}]],
      ['readPageSynopses', items => [refs(items), {}]],
      ['readGuestRefPages', items => [[], refs(items), false]],
      ['readReferrerGroupRows', items => [{ sources: items.map(() => 'default'), slugs: items }, { referrerSources: ['default'] }]],
      // The prefix and title lists: the resolver builds two patterns for each directory, so more than 64 is not its call.
      ['readPrefixDirs', items => ['default', items, 'caller'], 'too_many_patterns'],
      ['readPrefixTitleMatches', items => ['default', items, 'alice'], 'too_many_patterns'],
      ['readPrefixCandidates', items => ['default', { patterns: items }], 'too_many_patterns'],
      ['readSeedTitleSlugs', items => ['default', items, 'alice'], 'too_many_types'],
      // The name-variant reads take five slug patterns and the words of a name: they are bounded like the prefix lists.
      ['listNameVariantCardCandidates', items => ['default', { types: ['person'], slugPatterns: items, probes: [], limit: 5 }, {}], 'too_many_patterns'],
    ];
    const refused = (reason: string) => `permission_denied:${reason}`;
    let natives = 0;
    const orig = owner.readCallerPageAccess.bind(owner);
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async (...args: Parameters<RustEngine['readCallerPageAccess']>) => {
      natives += 1;
      return orig(...args);
    }) as never);
    const out: Record<string, unknown> = {};
    try {
      for (const [member, args, small] of lists) {
        const scoped = remoteArgScope(owner, member, async () => { natives += 1; return []; }, () => true)!;
        const answer = (items: string[]) => asCaller(() => scoped(...args(items)), WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
        const before = natives;
        const refusals = { tooLong: await answer(['n/a', 'a'.repeat(4097)]), tooMany: await answer(MANY), overBudget: await answer(HEAVY), nativesDuringRefusals: natives - before };
        out[member] = { ...refusals, atTheLimit: await answer(small ? MANY.slice(0, 64) : AT_LIMIT), overSmall: small ? await answer(MANY.slice(0, 65)) : undefined };
      }
    } finally { spy.mockRestore(); }
    expect(out).toEqual(Object.fromEntries(lists.map(([member, , small]) => [member, {
      tooLong: refused('slug_too_long'),
      // A prefix list over 16384 entries hits the call's list bound first; one of 65 hits its own.
      tooMany: refused('probe_too_large'),
      overBudget: refused('probe_too_large'),
      nativesDuringRefusals: 0,
      atTheLimit: 'answered',
      overSmall: small ? refused(small) : undefined,
    }])));
    // A list of page ids has the same count cap; a lone prefix pattern the same size cap; both before any native read.
    const idList = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    let idReads = 0;
    const sizes = remoteArgScope(owner, 'readLongPageSizes', async () => { idReads += 1; return []; }, () => true)!;
    const one = remoteArgScope(owner, 'readPrefixCandidates', async () => { idReads += 1; return []; }, () => true)!;
    const settleCall = (run: () => Promise<unknown>) => asCaller(run, WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
    expect({
      idsOver: await settleCall(() => sizes(idList(16_385), { sourceId: 'default' }, {})),
      readsAfterIdsOver: idReads,
      idsAt: await settleCall(() => sizes(idList(16_384), { sourceId: 'default' }, {})),
      idsRepeated: await settleCall(() => sizes(idList(16_384).concat(idList(16_384)), { sourceId: 'default' }, {})),
      patternOver: await settleCall(() => one('default', { pattern: 'p'.repeat(4097) })),
      patternAt: await settleCall(() => one('default', { pattern: 'p'.repeat(4096) })),
    }).toEqual({ idsOver: refused('probe_too_large'), readsAfterIdsOver: 0, idsAt: 'answered', idsRepeated: 'answered', patternOver: refused('pattern_too_long'), patternAt: 'answered' });
    // Through the served client, on an ordinary frame and inside a transaction.
    expect({
      dirs: await both('readPrefixDirs', ['default', MANY.slice(0, 65), 'caller'], WIDE, same),
      titles: await both('readPrefixTitleMatches', ['default', MANY.slice(0, 65), 'alice'], WIDE, same),
      candidates: await both('readPrefixCandidates', ['default', { patterns: MANY.slice(0, 65) }], WIDE, same),
      seed: await both('readSeedTitleSlugs', ['default', MANY.slice(0, 65), 'alice'], WIDE, same),
      siblings: await both('readSiblingGroupRows', ['default', MANY, {}], WIDE, same),
      long: await both('readBriefEntityPages', ['default', ['a'.repeat(4097)], { privacy: 'none' }], WIDE, same),
    }).toEqual({
      dirs: twice(refused('too_many_patterns')), titles: twice(refused('too_many_patterns')), candidates: twice(refused('too_many_patterns')),
      seed: twice(refused('too_many_types')), siblings: twice(refused('probe_too_large')), long: twice(refused('slug_too_long')),
    });
  });

  test('a list argument that is a scalar, a binary value, a map or an object is refused before any native read, and so is a list entry that is not a string, for every g3 member', async () => {
    const belief = (subjectKeys: unknown) => [{ sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 10, recordedAfter: null, recordedUntil: null, subjectKeys, beforeId: null, descending: false }];
    const variants = (over: Record<string, unknown>) => ['default', { types: ['person'], slugPatterns: ['people/%'], probes: ['%alice%'], limit: 5, ...over }, {}];
    const lists: Array<[string, (bad: unknown) => unknown[]]> = [
      ['findExactBasenameCandidates', bad => ['default', bad]],
      ['readLiveSlugs', bad => ['default', bad]],
      ['listLivePageTitles', bad => ['default', bad]],
      ['listPageAliasNames', bad => ['default', bad]],
      ['readPageAliasRows', bad => [['default'], bad]],
      ['readTextMentionPages', bad => [['default'], bad]],
      ['readEntityIdentityIdsForPages', bad => [bad]],
      ['readPrefixCandidates', bad => ['default', { patterns: bad }]],
      ['readPrefixTitleMatches', bad => ['default', bad, 'alice']],
      ['readPrefixDirs', bad => ['default', bad, 'caller']],
      ['readSeedTitleSlugs', bad => ['default', bad, 'alice']],
      ['listNameVariantCardCandidates', bad => variants({ types: bad })],
      ['listNameVariantCardCandidates', bad => variants({ slugPatterns: bad })],
      ['listNameVariantCardCandidates', bad => variants({ probes: bad })],
      ['listNameVariantCandidates', bad => ['default', { types: bad, slugPatterns: [], probes: ['%a%'], limit: 5 }]],
      ['listNameVariantCandidates', bad => ['default', { types: ['person'], slugPatterns: bad, probes: ['%a%'], limit: 5 }]],
      ['listNameVariantCandidates', bad => ['default', { types: ['person'], slugPatterns: [], probes: bad, limit: 5 }]],
      ['readBeliefHistoryRows', belief],
    ];
    const refused = 'permission_denied:invalid_argument';
    // A short string is the form that costs nothing to send and that the adapter spreads into one entry for each character.
    const confusions: Array<[string, unknown]> = [['scalar', 'abc'], ['binary', Buffer.from('abc')], ['map', new Map([['a', 'b']])], ['object', { 0: 'abc' }], ['number', 7]];
    let natives = 0;
    const orig = owner.readCallerPageAccess.bind(owner);
    const spies = [
      spyOn(owner, 'readCallerPageAccess').mockImplementation((async (...args: Parameters<RustEngine['readCallerPageAccess']>) => { natives += 1; return orig(...args); }) as never),
      spyOn(owner, 'listVisibleNameVariantCandidates').mockImplementation((async () => { natives += 1; return []; }) as never),
    ];
    const out: Record<string, unknown> = {};
    try {
      for (const [member, args] of lists) {
        const scoped = remoteArgScope(owner, member, async () => { natives += 1; return []; }, () => true)!;
        const answer = (bad: unknown) => asCaller(() => scoped(...args(bad)), WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
        const row: Record<string, string> = {};
        for (const [name, bad] of confusions) row[name] = await answer(bad);
        // An entry that is not a string, inside a list that is one.
        row.entryNumber = await answer([7]);
        row.entryBinary = await answer([Buffer.from('abc')]);
        const key = `${member} ${JSON.stringify(args('X')).slice(0, 60)}`;
        out[key] = row;
      }
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(natives).toBe(0);
    const all = { scalar: refused, binary: refused, map: refused, object: refused, number: refused, entryNumber: refused, entryBinary: refused };
    // A page list drops an entry that is not a page row (it is never forwarded), so only its entries answer; the list itself is refused.
    const dropsEntries = { ...all, entryNumber: 'answered', entryBinary: 'answered' };
    expect(Object.fromEntries(Object.entries(out).filter(([key, row]) => JSON.stringify(row) !== JSON.stringify(key.startsWith('readEntityIdentityIdsForPages ') ? dropsEntries : all)))).toEqual({});
    // The single-value arguments (a slug, a title) answer closed or refuse, and read nothing, whatever shape they have.
    const singles: Array<[string, (bad: unknown) => unknown[]]> = [
      ['readPageTitle', bad => ['default', bad]], ['readPageReferenceDate', bad => ['default', bad]], ['readEntityAnchoredPages', bad => ['default', bad]],
      ['readPrefixTitleMatches', bad => ['default', ['people/a'], bad]], ['readSeedTitleSlugs', bad => ['default', ['person'], bad]],
    ];
    let singleNatives = 0;
    for (const [member, args] of singles) {
      const scoped = remoteArgScope(owner, member, async () => { singleNatives += 1; return []; }, () => true)!;
      for (const [name, bad] of confusions) if (name !== 'scalar') await asCaller(() => scoped(...args(bad)), WIDE).catch(() => undefined);
    }
    expect(singleNatives).toBe(0);
    // The same through the served client, on an ordinary frame and inside a transaction.
    expect({
      dirs: await both('readPrefixDirs', ['default', 'abc', 'caller'], WIDE, same),
      candidates: await both('readPrefixCandidates', ['default', { patterns: 'abc' }], WIDE, same),
      aliasRows: await both('readPageAliasRows', [['default'], 'abc'], WIDE, same),
    }).toEqual({ dirs: twice(refused), candidates: twice(refused), aliasRows: twice(refused) });
  });

  test('a string outside a list of more than 64 KiB is refused, and a list read forwards only the checked list to the store', async () => {
    const seen: unknown[][] = [];
    const take = (member: string) => remoteArgScope(owner, member, async (...args: unknown[]) => { seen.push([member, ...args]); return []; }, () => true)!;
    const answer = (run: () => Promise<unknown>) => asCaller(run, WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
    const out = {
      longTitle: await answer(() => take('readPrefixTitleMatches')('default', ['people/a'], 'a'.repeat(64 * 1024 + 1))),
      title: await answer(() => take('readPrefixTitleMatches')('default', ['people/a'], 'a'.repeat(64 * 1024))),
      // A page row with more fields than the two it names, and a repeated slug: the store gets the two fields and each slug once.
      pages: await answer(() => take('readEntityIdentityIdsForPages')([{ sourceId: 'default', slug: ALICE, extra: 'x'.repeat(1000), more: [1, 2, 3] }, { sourceId: 'default', slug: ALICE }])),
      slugs: await answer(() => take('listLivePageTitles')('default', [ALICE, ALICE, BOB])),
    };
    expect(out).toEqual({ longTitle: refused('argument_too_long'), title: 'answered', pages: 'answered', slugs: 'answered' });
    expect(seen).toEqual([
      ['readPrefixTitleMatches', 'default', ['people/a'], 'a'.repeat(64 * 1024), 'caller'],
      ['readEntityIdentityIdsForPages', [{ sourceId: 'default', slug: ALICE }, { sourceId: 'default', slug: ALICE }]],
      ['listLivePageTitles', 'default', [ALICE, BOB]],
    ]);
    function refused(reason: string) { return `permission_denied:${reason}`; }
  });

  test('the argument walker treats a binary value as one value and bounds the nodes it visits', async () => {
    let natives = 0;
    const scoped = remoteArgScope(owner, 'readPageTitle', async () => { natives += 1; return null; }, () => true)!;
    const answer = (...args: unknown[]) => asCaller(() => scoped(...args), WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
    // The views a decoded frame holds (owner-ipc/codec.ts): none is walked a byte at a time.
    const views = [Buffer.alloc(100_000), new Uint8Array(100_000), new Float64Array(10_000), new ArrayBuffer(1000)];
    let walked = 0;
    const real = Object.values;
    const spy = spyOn(Object, 'values').mockImplementation(((o: object) => { if (ArrayBuffer.isView(o) || o instanceof ArrayBuffer) walked += 1; return real(o); }) as never);
    const out: Record<string, string> = {};
    try {
      for (const [i, view] of views.entries()) out[`view${i}`] = await answer('default', 'notes/public', view);
    } finally { spy.mockRestore(); }
    // More nodes than any call names (a list of 16384 entries is the most one list holds): refused before any read.
    const wide = Object.fromEntries(Array.from({ length: 270_000 }, (_, i) => [`k${i}`, i]));
    const nested = Array.from({ length: 16 }, () => Array.from({ length: 16_384 }, (_, i) => ({ a: i, b: i })));
    const got: Record<string, unknown> = {
      ...out, walked,
      wide: await answer('default', 'notes/public', wide),
      nested: await answer('default', 'notes/public', nested),
      aBigView: await answer('default', 'notes/public', Buffer.alloc(17 << 20)),
      natives,
    };
    expect(got).toEqual({
      view0: 'answered', view1: 'answered', view2: 'answered', view3: 'answered', walked: 0,
      wide: 'permission_denied:probe_too_large', nested: 'permission_denied:probe_too_large', aBigView: 'permission_denied:probe_too_large',
      natives: 4,
    });
  });

  test('a query argument that is a binary view, a list, a map or an object of another class is refused before it is copied', async () => {
    const answerWith = (member: string, natives: { n: number }) => {
      const scoped = remoteArgScope(owner, member, async () => { natives.n += 1; return []; }, () => true)!;
      return (...args: unknown[]) => asCaller(() => scoped(...args), WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
    };
    const refused = 'permission_denied:invalid_argument';
    // The object a client sends for a query is a plain record. A view over bytes is enumerated one property per byte by a spread, a list or a
    // map has no named fields, and an instance of another class is not what a decoded frame holds.
    class Query { patterns = ['people/%']; types = ['person']; slugPatterns = ['people/%']; probes = ['%alice%']; limit = 5; sourceId = 'default'; }
    const shapes: Array<[string, unknown]> = [['buffer', Buffer.alloc(64 << 10)], ['bytes', new Uint8Array(1024)], ['floats', new Float64Array(64)], ['arraybuffer', new ArrayBuffer(8)], ['list', ['x']], ['map', new Map([['limit', 5]])], ['instance', new Query()]];
    const positions: Array<[string, (bad: unknown) => unknown[]]> = [
      ['readPrefixCandidates', bad => ['default', bad]],
      ['listNameVariantCardCandidates', bad => ['default', bad, {}]],
      ['listNameVariantCandidates', bad => ['default', bad]],
      ['readBeliefHistoryRows', bad => [bad]],
    ];
    const natives = { n: 0 };
    const got: Record<string, Record<string, string>> = {};
    for (const [member, args] of positions) {
      const answer = answerWith(member, natives);
      got[member] = {};
      for (const [name, bad] of shapes) got[member]![name] = await answer(...args(bad));
    }
    const all = Object.fromEntries(shapes.map(([name]) => [name, refused]));
    expect(got).toEqual(Object.fromEntries(positions.map(([member]) => [member, all])));
    expect(natives.n).toBe(0);
  });

  test('a source list of the alias and text-mention reads that is no list of strings is refused, and an omitted or null one is the whole grant', async () => {
    const answerWith = (member: string, natives: { n: number }) => {
      const scoped = remoteArgScope(owner, member, async () => { natives.n += 1; return []; }, () => true)!;
      return (...args: unknown[]) => asCaller(() => scoped(...args), WIDE).then(() => 'answered', (e: { code?: string; reason?: string }) => `${e.code}:${e.reason}`);
    };
    const refused = 'permission_denied:invalid_argument';
    // A source list that is omitted or null is the whole grant; one that is a text, a binary value, a map, an object or a number, or holds an entry that is not a text, is refused.
    const sourcesNatives = { n: 0 };
    const out: Record<string, Record<string, string>> = {};
    for (const member of ['readPageAliasRows', 'readTextMentionPages']) {
      const answer = answerWith(member, sourcesNatives);
      const row: Record<string, string> = {};
      for (const [name, bad] of [['text', 'default'], ['binary', Buffer.from('default')], ['map', new Map([['a', 'b']])], ['object', { 0: 'default' }], ['number', 7], ['entryNumber', [7]], ['entryBinary', [Buffer.from('default')]]] as Array<[string, unknown]>) {
        const before = sourcesNatives.n;
        row[name] = await answer(bad, ['people/alice-example']);
        if (row[name] === 'answered') row[name] = `answered (${sourcesNatives.n - before} native)`;
      }
      out[member] = row;
    }
    expect(out).toEqual(Object.fromEntries(['readPageAliasRows', 'readTextMentionPages'].map(member => [member, { text: refused, binary: refused, map: refused, object: refused, number: refused, entryNumber: refused, entryBinary: refused }])));
    expect(sourcesNatives.n).toBe(0);
    const whole = { n: 0 };
    const kept = { omitted: await answerWith('readPageAliasRows', whole)(undefined, ['people/alice-example']), none: await answerWith('readPageAliasRows', whole)(null, ['people/alice-example']) };
    expect({ kept, natives: whole.n }).toEqual({ kept: { omitted: 'answered', none: 'answered' }, natives: 2 });
  });

  test('a cancelled slug read stops before it reads a batch of pages for the caller', async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const orig = owner.readCallerPageAccess.bind(owner);
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async (...args: Parameters<RustEngine['readCallerPageAccess']>) => {
      calls += 1;
      return orig(...args);
    }) as never);
    ctrl.abort();
    const scoped = remoteArgScope(owner, 'readLiveSlugs', (...args) => owner.readLiveSlugs(...(args as Parameters<RustEngine['readLiveSlugs']>)), () => true)!;
    const rows = remoteArgScope(owner, 'listLivePageTitles', (...args) => owner.listLivePageTitles(...(args as Parameters<RustEngine['listLivePageTitles']>)), () => true)!;
    const outcome: string[] = [];
    try {
      for (const run of [() => scoped('default', NAMED), () => rows('default', NAMED)]) {
        outcome.push(await withRequestSignal(ctrl.signal, () => asCaller(run, WIDE)).then(() => 'answered', (e: { name?: string }) => String(e.name)));
      }
    } finally { spy.mockRestore(); }
    expect({ outcome, calls }).toEqual({ outcome: ['AbortError', 'AbortError'], calls: 0 });
  });

  test('on a brain whose operator relaxed privacy for remote reads the reads answer as in process where the brain sets the policy, and the grant holds', async () => {
    const patterns = ['%/alice-note', ALICE];
    const reads = async () => ({
      live: await both('readLiveSlugs', ['default', NAMED], WIDE, sorted),
      title: await both('readPageTitle', ['default', 'notes/hush'], WIDE, same),
      dirs: await both('readPrefixDirs', ['default', patterns, 'none'], WIDE, v => (v as string[]).length),
      floor: await both('readPrefixDirs', ['default', patterns, 'floor'], WIDE, sorted),
      outside: await both('readLiveSlugs', ['team', [BOB]], claim('default', ['default']), same),
    });
    await owner.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
    __resetPrivateVisibilityCacheForTests();
    let relaxed: unknown;
    try { relaxed = await reads(); } finally {
      await owner.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'hidden');
      __resetPrivateVisibilityCacheForTests();
    }
    expect(relaxed).toEqual({
      live: twice(['notes/hush', ALICE, 'people/eve']),
      // The single-page reads now take the caller's own page policy natively, so a relaxed brain answers null where get_page answers the page (loss 1, extended).
      title: twice(null),
      // The directory read keeps the caller's own page policy (members' readers and the caller's hatch), which a relaxed brain does not lift:
      // it answers less than get_page does (the named fail-closed loss).
      dirs: twice(1),
      // A client that asks for the private floor still gets it.
      floor: twice(['people']),
      outside: twice([]),
    });
  });

  test('the reflex reads serve only the caller\'s grant and page policy: a source list outside the grant, a source list that is no list, a relaxed page policy and a call with no claim read no page the caller may not', async () => {
    const REFLEX = [ALICE, 'people/eve', BOB];
    const reads = [
      ['readReflexPages', (scope: unknown) => [scope, { kind: 'slugs', slugs: REFLEX }]],
      ['readReflexLiveKeys', (scope: unknown) => [scope, REFLEX]],
    ] as const;
    const keyed = field('source_id', 'slug');
    const out: Record<string, unknown> = {};
    for (const [member, args] of reads) {
      const read = (scope: unknown, who: MemberClaim | null) => both(member, args(scope), who, keyed);
      out[member] = {
        // The control: a source in the grant and a readable page.
        granted: await read({ sourceIds: ['default'], privacy: 'caller' }, BOUND_DEFAULT),
        // A source list outside the grant reads nothing of it; one that names it among granted sources reads the granted ones only.
        outside: await read({ sourceIds: ['team'], privacy: 'caller' }, BOUND_DEFAULT),
        mixed: await read({ sourceIds: ['default', 'team'], privacy: 'caller' }, BOUND_DEFAULT),
        // A source list that is no list, or none, is the grant.
        scalar: await read({ sourceIds: 'team', privacy: 'caller' }, BOUND_DEFAULT),
        missing: await read({ privacy: 'caller' }, BOUND_DEFAULT),
        // A page policy that reads private pages is served as the caller's; the private page of the grant stays hidden.
        relaxed: await read({ sourceIds: ['default'], privacy: 'none' }, BOUND_DEFAULT),
        floor: await read({ sourceIds: ['default'], privacy: 'floor' }, BOUND_DEFAULT),
        // A caller granted `team` and `spare` reads its own source and nothing of `default`.
        teamControl: await read({ sourceIds: ['team'], privacy: 'caller' }, TEAM_LIST),
        teamOutside: await read({ sourceIds: ['default'], privacy: 'caller' }, TEAM_LIST),
        noClaim: await read({ sourceIds: ['default'], privacy: 'caller' }, null),
      };
    }
    const alice = twice([`default:${ALICE}`]);
    const none = twice([]);
    const expected = {
      granted: alice, outside: none, mixed: alice, scalar: alice, missing: alice, relaxed: alice, floor: alice,
      teamControl: twice([`team:${BOB}`]), teamOutside: none, noClaim: none,
    };
    expect(out).toEqual({ readReflexPages: expected, readReflexLiveKeys: expected });
  });

  test('listRelationshipNoteRows names no target outside the caller\'s grant or on a page the caller may not read, and keeps a readable granted target', async () => {
    const REL = claim('rel', ['rel']);
    const subjects = [{ source_id: 'rel', slug: REL_SUBJECT }];
    const rows = (who: MemberClaim | null, opts: unknown = { excludePrivate: true }) => both('listRelationshipNoteRows', [subjects, opts], who, field('source_id', 'from_slug', 'to_slug'));
    const name = (...to: string[]) => twice(to.map(slug => `rel:${REL_SUBJECT}:${slug}`).sort());
    // What the owner itself answers: the three relationships, the private and the other source's target included.
    expect(field('source_id', 'from_slug', 'to_slug')(await owner.listRelationshipNoteRows(subjects, { excludePrivate: false }))).toEqual(
      ['companies/rel-away', 'companies/rel-hush', 'companies/rel-open'].map(slug => `rel:${REL_SUBJECT}:${slug}`));
    expect({
      // The caller granted `rel` reads the target in `rel` and not the private one or the one in `relaway`.
      granted: await rows(REL),
      // The privacy flag left out, or false, is the caller's own page policy.
      noFlag: await rows(REL, {}),
      flagOff: await rows(REL, { excludePrivate: false }),
      // The caller's own source list names the other source: it is the grant, not a way past it.
      namesAway: await rows(REL, { excludePrivate: true, targetSources: ['rel', 'relaway'] }),
      // A caller granted both sources reads the target in `relaway` too, never the private one.
      bothGranted: await rows(claim('rel', ['rel', 'relaway'])),
      // A caller whose grant leaves out the subject's source reads nothing.
      subjectOutside: await rows(claim('relaway', ['relaway'])),
      noClaim: await rows(null),
    }).toEqual({
      granted: name('companies/rel-open'), noFlag: name('companies/rel-open'), flagOff: name('companies/rel-open'), namesAway: name('companies/rel-open'),
      bothGranted: name('companies/rel-away', 'companies/rel-open'), subjectOutside: twice([]), noClaim: twice([]),
    });
  });
});
