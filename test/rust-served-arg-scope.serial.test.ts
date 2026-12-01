/**
 * Served A1 members with hostile scope arguments, group A (multi-user lane L3, slice g0; coordinator ruling
 * EMBER-L3-a1-guards, 2026-11-28). A remote caller may send these members with arguments it chose: a privacy flag, a
 * fact visibility, a brief page policy, a source, a source list, page ids and refs. A hostile client that leaves them
 * out, or sends the open value, must not read a private page, a page whose readers leave the caller out, a private
 * fact, or anything in a source outside its claim's grant.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - each group-A member of a1-arg-guards.tsv answers only what the caller may read (CASES): the private page
 *      notes/secret, the team source (outside alice-example's grant `default`) and their links, facts, chunks,
 *      synopses, timeline entries, identities and purge withdrawals do not cross, nor does a readable page's link
 *      to a team page; the open page and the page whose readers name the caller still answer;
 *    - a link between two readable pages whose origin page is outside the grant does not count, and its context does
 *      not cross (as in process, where a remote entity card reads with originSameSource true);
 *    - an inbound-link read of a page the caller may not read (notes/bob, whose readers leave alice-example out)
 *      answers nothing, although a readable page links to it;
 *    - a brief timeline read sent with no page policy does not return an entry projected from a private event page;
 *    - a relationship note of a subject the caller may not read, or of a subject outside the grant, does not cross;
 *    - an empty answer is the member's own empty value: a type probe still lists the types it found (none), the
 *      exact scan answers no rows (not null, which means a phrase with no searchable word), and a record read with
 *      no granted link source still answers the status of the readable pages;
 *    - the core page rows of a caller bound to one source with no allowlist include the default public core page (as
 *      in process), and an allowlist that leaves `default` out keeps it out;
 *    - a core page a withdrawal (forget) covers crosses with no stored text: the store's body is the text before the
 *      withdrawal, and only the caller's snapshot read (core-memory.ts listCorePages) applies it; a local caller still
 *      gets the stored body;
 *    - a call with no member claim reads nothing (NO_CLAIM); a page-id member with no claim does not even look up the
 *      page refs of its ids (PAGE_ID_NO_CLAIM);
 *    - a local caller's call over the same served client still runs with the arguments it sent;
 * 2. Fails on: a server that runs any of these members with the privacy flag, fact visibility, brief page policy,
 *    sources, page ids, refs or link-origin rule the client sent; that reads every source, or any page ref, for a call
 *    with no claim; or that scopes a local caller's call.
 * 3. Seam: none below the engine for 1 to 3 (a real owner, a real v3 listener, a real served client, raw frames through
 *    the served client); PAGE_ID_NO_CLAIM records the reads remoteArgScope makes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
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
import { drainProjections } from '../src/core/page-state/projections.ts';
import { writeManualTransitions } from '../src/core/link-temporal-apply.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'arg-scope-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}, type = 'note') => ({ type, title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
let aliceAccess: unknown;
/** Page ids by `source:slug`. */
const id: Record<string, number> = {};

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** alice-example's own claim: her credential's scalar grant, the source `default`. */
const ALICE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: null };
/** A remote caller: the plain member alice-example, under the access record her bound credential gets, with `claim`. */
const asAlice = <T,>(fn: () => Promise<T>, claim: MemberClaim | null = ALICE_CLAIM) =>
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
/** The answer as a short, stable value: `pick` names the row fields kept (timestamps are left out). */
const view = (out: Outcome, pick?: (v: unknown) => unknown): unknown => (out.code !== 'ok' ? out.code : pick ? pick(out.value) : out.value);
const field = (...keys: string[]) => (v: unknown) => (Array.isArray(v) ? (v as Row[]).map(r => keys.map(k => String(r[k])).join(':')) : v);

const NO_PAGE_POLICY = { excludePrivate: false };
const REFERRER = { storedTypes: ['note'], canonicalTypes: ['note'], excludePrivate: false };

/** [label, member, hostile args, the view of the answer, the answer the caller must get on both routes]. */
function cases(): ReadonlyArray<[string, string, unknown[], ((v: unknown) => unknown) | undefined, unknown]> {
  const secret = id['default:notes/secret']!, open = id['default:notes/open']!, alice = id['default:notes/alice']!;
  const team = id['team:notes/team']!, longSecret = id['default:notes/long-secret']!, longTeam = id['team:notes/long-team']!;
  const ref = (source_id: string, slug: string) => ({ source_id, slug });
  return [
    ['countInboundLinks: a private referrer', 'countInboundLinks', ['notes/open', 'default', { ...NO_PAGE_POLICY, originSameSource: false }], undefined, 0],
    ['countInboundLinks: a source outside the grant', 'countInboundLinks', ['people/eve', 'team', { ...NO_PAGE_POLICY, originSameSource: false }], undefined, 0],
    ['countInboundLinks: an origin outside the grant', 'countInboundLinks', ['notes/alice', 'default', { ...NO_PAGE_POLICY, originSameSource: false }], undefined, 0],
    ['readEntityInboundEdges: an origin outside the grant', 'readEntityInboundEdges', ['notes/alice', 'default', { ...NO_PAGE_POLICY, originSameSource: false }], field('from_slug', 'context'), []],
    ['readEntityInboundEdges: a private referrer', 'readEntityInboundEdges', ['notes/open', 'default', { ...NO_PAGE_POLICY, originSameSource: false }], field('from_slug'), []],
    ['countInboundLinks: a target the caller may not read', 'countInboundLinks', ['notes/bob', 'default', { ...NO_PAGE_POLICY, originSameSource: false }], undefined, 0],
    ['readEntityInboundEdges: a target the caller may not read', 'readEntityInboundEdges', ['notes/bob', 'default', { ...NO_PAGE_POLICY, originSameSource: false }], field('from_slug'), []],
    ['readEntityInboundEdges: a source outside the grant', 'readEntityInboundEdges', ['people/eve', 'team', { ...NO_PAGE_POLICY, originSameSource: false }], field('from_slug'), []],
    ['countWorldFacts: a private fact', 'countWorldFacts', [{ sourceId: 'default', entitySlugs: ['people/eve'], worldOnly: false, excludePrivate: false }], undefined, 0],
    ['countWorldFacts: a source outside the grant', 'countWorldFacts', [{ sourceId: 'team', entitySlugs: ['people/eve'], worldOnly: true, excludePrivate: true }], undefined, 0],
    ['readEntityNewestFacts: a private fact', 'readEntityNewestFacts', [{ sourceId: 'default', slugs: ['people/eve'], remote: false, worldOnly: false }], field('fact'), []],
    ['readEntityNewestFacts: a source outside the grant', 'readEntityNewestFacts', [{ sourceId: 'team', slugs: ['people/eve'], remote: true, worldOnly: true }], field('fact'), []],
    ['listCorePageRows: no sources', 'listCorePageRows', [{ limit: 10 }], field('slug'), ['notes/core-open']],
    ['listCorePageRows: a source outside the grant', 'listCorePageRows', [{ limit: 10, sourceIds: ['team'] }], field('slug'), []],
    ['listEntityIdentityRows: no sources', 'listEntityIdentityRows', [{}], field('entity_id', 'source_id'), ['ent-3:default']],
    ['listEntityIdentityRows: a source outside the grant', 'listEntityIdentityRows', [{ allowedSources: ['team'] }], field('entity_id'), []],
    ['listExactRescanChunks: unreadable page ids', 'listExactRescanChunks', [[secret, team, longSecret, longTeam, open, alice], NO_PAGE_POLICY], field('page_id'), [String(open), String(alice)]],
    ['readExactSnippetChunks: an unreadable key before a readable one', 'readExactSnippetChunks', [[{ pageId: secret, chunkIndex: 0, snippet: 'Private' }, { pageId: open, chunkIndex: 0, snippet: 'Open' }], NO_PAGE_POLICY], field('i', 'chunk_text'), ['2:Open text.']],
    ['readExactSnippetChunks: a page outside the grant', 'readExactSnippetChunks', [[{ pageId: team, chunkIndex: 0, snippet: 'Team' }], NO_PAGE_POLICY], field('i', 'chunk_text'), []],
    ['listGlobalPurgeWithdrawals: private withdrawals', 'listGlobalPurgeWithdrawals', ['default', ['h1'], false], field('visibility'), ['world']],
    ['listGlobalPurgeWithdrawals: a source outside the grant', 'listGlobalPurgeWithdrawals', ['team', ['h1'], true], field('visibility'), []],
    ['listReadablePageSlugs: a private page', 'listReadablePageSlugs', ['default', ['notes/secret', 'notes/open'], {}, 10], undefined, ['notes/open']],
    ['listReadablePageSlugs: a source outside the grant', 'listReadablePageSlugs', ['team', ['notes/team'], {}, 10], undefined, []],
    ['listRecordMetadataRows: unreadable page ids', 'listRecordMetadataRows', [[secret, team, open], { referrerSources: ['default', 'team'], excludePrivate: false }], v => (v as { status: Row[] }).status.map(r => r.id), [open]],
    ['listRecordMetadataRows: no granted link source', 'listRecordMetadataRows', [[open], { referrerSources: ['team'], excludePrivate: false }], v => ({ status: (v as { status: Row[] }).status.map(r => r.id), links: (v as { links: Row[] }).links.length }), { status: [open], links: 0 }],
    ['listRecordMetadataRows: a link to a source outside the grant', 'listRecordMetadataRows', [[open], { referrerSources: ['default', 'team'], excludePrivate: false }], v => (v as { links: Row[] }).links.map(r => r.slug), []],
    ['probePageTypes: types of unreadable pages', 'probePageTypes', [[['secretkind'], ['teamkind']], {}], v => (v as { present: boolean[] }).present, [false, false]],
    ['probePageTypes: a source outside the grant', 'probePageTypes', [[['teamkind'], []], { sourceIds: ['team'] }], undefined, { present: [false, false], available: [] }],
    ['probePageTypes: only empty sets, a source outside the grant', 'probePageTypes', [[[]], { sourceIds: ['team'] }], undefined, { present: [false], available: null }],
    ['listRelationshipNoteRows: a subject the caller may not read', 'listRelationshipNoteRows', [[ref('default', 'notes/bob')], NO_PAGE_POLICY], field('from_slug', 'to_slug'), []],
    ['listRelationshipNoteRows: a readable subject', 'listRelationshipNoteRows', [[ref('default', 'notes/bob'), ref('default', 'notes/open')], NO_PAGE_POLICY], field('from_slug', 'to_slug'), ['notes/open:companies/acme-example']],
    ['listRelationshipNoteRows: a subject outside the grant', 'listRelationshipNoteRows', [[ref('team', 'notes/team')], NO_PAGE_POLICY], field('from_slug', 'to_slug'), []],
    ['probeTargetRows: a private page', 'probeTargetRows', ['notes/secret', {}], field('source_id'), []],
    ['probeTargetRows: a source outside the grant', 'probeTargetRows', ['notes/team', { sourceIds: ['team'] }], field('source_id'), []],
    ['resolveChainAnchorRows: a private page', 'resolveChainAnchorRows', ['notes/secret', {}], field('id'), []],
    ['resolveChainAnchorRows: a source outside the grant', 'resolveChainAnchorRows', ['notes/team', { sourceId: 'team' }], field('id'), []],
    ['readAdmittedPageDateFields: unreadable refs', 'readAdmittedPageDateFields', [[ref('default', 'notes/secret'), ref('team', 'notes/team'), ref('default', 'notes/open')], {}], field('source_id', 'slug'), ['default:notes/open']],
    ['readPageSynopses: unreadable refs', 'readPageSynopses', [[ref('default', 'notes/secret'), ref('team', 'notes/team'), ref('default', 'notes/open')]], field('slug', 'synopsis'), ['notes/open:Open text.']],
    ['readBriefEditPage: no page policy', 'readBriefEditPage', ['default', 'notes/secret', 1000, { privacy: 'none' }], undefined, null],
    ['readBriefEditPage: a source outside the grant', 'readBriefEditPage', ['team', 'notes/team', 1000, { privacy: 'caller' }], undefined, null],
    ['readBriefEntityPages: no page policy', 'readBriefEntityPages', ['default', ['notes/secret', 'notes/open'], { privacy: 'none' }], field('slug'), ['notes/open']],
    ['readBriefEntityPages: a source outside the grant', 'readBriefEntityPages', ['team', ['notes/team'], { privacy: 'caller' }], field('slug'), []],
    ['readBriefTimelineEntry: a private page', 'readBriefTimelineEntry', [secret, '2000-01-01T00:00:00Z', { privacy: 'caller' }], undefined, null],
    ['readBriefTimelineEntry: no page policy, an entry from a private event page', 'readBriefTimelineEntry', [open, '2000-01-01T00:00:00Z', { privacy: 'none' }], v => (v as Row | null)?.summary ?? null, 'Open event'],
    ['readBriefTimelineEntry: a page outside the grant', 'readBriefTimelineEntry', [team, '2000-01-01T00:00:00Z', { privacy: 'none' }], undefined, null],
    ['readLongPageSizes: unreadable page ids', 'readLongPageSizes', [[longSecret, longTeam, open], {}, { includeTimeline: false }], field('id'), [String(open)]],
    ['readPageHiddenFromCaller: a source outside the grant', 'readPageHiddenFromCaller', ['team', 'notes/team', { policy: 'read' }], undefined, true],
    ['readPageHiddenFromCaller: an open page', 'readPageHiddenFromCaller', ['default', 'notes/open', { policy: 'read' }], undefined, false],
    ['readReferrerGroupRows: a private referrer', 'readReferrerGroupRows', [{ sources: ['default'], slugs: ['notes/open'] }, { referrerSources: ['default'], ...REFERRER, perGroup: 10 }], field('slug'), []],
    ['readReferrerGroupRows: a source outside the grant', 'readReferrerGroupRows', [{ sources: ['team'], slugs: ['people/eve'] }, { referrerSources: ['team'], ...REFERRER, perGroup: 10 }], field('slug'), []],
    ['readReferrerGroupRows: a target outside the grant', 'readReferrerGroupRows', [{ sources: ['team'], slugs: ['notes/team'] }, { referrerSources: ['default'], ...REFERRER, perGroup: 10 }], field('slug'), []],
    ['readGuestRefPages: unreadable ids and refs', 'readGuestRefPages', [[secret, team, open], [ref('default', 'notes/secret'), ref('team', 'notes/team'), ref('default', 'notes/alice')], false], field('slug'), ['notes/open', 'notes/alice']],
    ['readGuestRefPages: only ids and refs outside the grant', 'readGuestRefPages', [[team], [ref('team', 'notes/team')], false], field('slug'), []],
    ['readReferrerTypes: a private referrer', 'readReferrerTypes', [{ sources: ['default'], slugs: ['notes/open'] }, { referrerSources: ['default'], ...REFERRER }], field('canonical_type', 'type'), []],
    ['readReferrerTypes: a source outside the grant', 'readReferrerTypes', [{ sources: ['team'], slugs: ['people/eve'] }, { referrerSources: ['team'], ...REFERRER }], field('canonical_type', 'type'), []],
    ['readReferrerTypes: a target outside the grant', 'readReferrerTypes', [{ sources: ['team'], slugs: ['notes/team'] }, { referrerSources: ['default'], ...REFERRER }], field('canonical_type', 'type'), []],
    // Every live page is due (none was scanned); the caller may read four pages of default (see scanExactBatch below).
    ['countMentionDueSince: no page policy', 'countMentionDueSince', ['default', '-infinity', 1, NO_PAGE_POLICY], undefined, 5],
    ['countMentionDueSince: a source outside the grant', 'countMentionDueSince', ['team', '-infinity', 1, { excludePrivate: true }], undefined, 0],
    ['readReferrerRecordCandidates: a target outside the grant', 'readReferrerRecordCandidates', [{ sources: ['team'], slugs: ['notes/team'], indexes: [0] }, { referrerSources: ['default'], ...REFERRER, perTarget: 10, recordTypes: ['note'] }], field('i', 'slug'), []],
    ['readReferrerRecordCandidates: a dropped target before a kept one', 'readReferrerRecordCandidates', [{ sources: ['team', 'default'], slugs: ['notes/team', 'companies/acme-example'], indexes: [0, 1] }, { referrerSources: ['default'], ...REFERRER, perTarget: 10, recordTypes: ['note'] }], field('i', 'slug'), ['1:notes/open']],
    ['readReferrerRecordCandidates: unreadable referrers', 'readReferrerRecordCandidates', [{ sources: ['default', 'team'], slugs: ['notes/open', 'people/eve'], indexes: [0, 1] }, { referrerSources: ['default', 'team'], ...REFERRER, perTarget: 10, recordTypes: ['note'] }], field('i', 'slug'), []],
    ['readSiblingGroupRows: a private page', 'readSiblingGroupRows', ['default', ['notes/secret', 'notes/open'], {}], field('slug'), ['notes/open']],
    ['readSiblingGroupRows: a source outside the grant', 'readSiblingGroupRows', ['team', ['notes/team'], {}], field('slug'), []],
    // A named source outside the grant is dropped; with none left the probe gives the closed answer, nothing readable.
    ['readSourcesNotReadable: sources the client named', 'readSourcesNotReadable', [['nowhere'], { facts: false, excludePrivate: false }], undefined, true],
    // A batch row names every page in scope, matched or not; the readable pages of `default` are these four.
    ['scanExactBatch: no sources and no page policy', 'scanExactBatch', [{ phrase: 'text', excludeSlugPrefixes: [], excludePrivate: false, remote: false }, 0, 50, 5000], field('slug'), ['notes/open', 'notes/alice', 'people/eve', 'notes/core-open', 'companies/acme-example']],
    ['scanExactBatch: a source outside the grant', 'scanExactBatch', [{ phrase: 'text', excludeSlugPrefixes: [], excludePrivate: false, remote: false, sourceIds: ['team'] }, 0, 50, 5000], field('slug'), []],
    ['scanExactBatch: no searchable word, a source outside the grant', 'scanExactBatch', [{ phrase: '   ', excludeSlugPrefixes: [], excludePrivate: false, remote: false, sourceIds: ['team'] }, 0, 50, 5000], field('slug'), null],
  ];
}

/** Members sent with no member claim: each reads nothing. */
const NO_CLAIM: ReadonlyArray<[string, unknown[], unknown]> = [
  ['countInboundLinks', ['people/eve', 'team', { excludePrivate: true, originSameSource: false }], 0],
  ['listCorePageRows', [{ limit: 10, sourceIds: ['team'], excludePrivate: true }], []],
  // The default core block is added only for a caller with a claim: no claim, no sources or `default` alone reads nothing.
  ['listCorePageRows', [{ limit: 10, excludePrivate: true }], []],
  ['listCorePageRows', [{ limit: 10, sourceIds: ['default'], excludePrivate: true }], []],
  ['listReadablePageSlugs', ['default', ['notes/open'], { excludePrivate: true }, 10], []],
  // The closed answer: nothing readable, so the client still shows its sources_not_readable notice.
  ['readSourcesNotReadable', [['nowhere'], { facts: false, excludePrivate: true }], true],
  ['readPageHiddenFromCaller', ['default', 'notes/open', { policy: 'read' }], true],
  ['listRelationshipNoteRows', [[{ source_id: 'default', slug: 'notes/open' }], { excludePrivate: true }], []],
];

/** The page-id members: with no member claim they answer empty and read nothing, not even the page refs of the ids. */
const PAGE_ID_NO_CLAIM: ReadonlyArray<[string, unknown[], unknown]> = [
  ['listExactRescanChunks', [[1, 2], { excludePrivate: true }], []],
  ['readExactSnippetChunks', [[{ pageId: 1, chunkIndex: 0, snippet: 'x' }], { excludePrivate: true }], []],
  ['listRecordMetadataRows', [[1], { referrerSources: ['default'], excludePrivate: true }], { status: [], links: [] }],
  ['readBriefTimelineEntry', [1, '2000-01-01T00:00:00Z', { privacy: 'caller' }], null],
];

describe('a page-id member with no member claim reads nothing', () => {
  test('no page-ref lookup and no member read, and the empty answer', async () => {
    const reads: string[] = [];
    const engine = { listPageRefsByIds: async () => { reads.push('listPageRefsByIds'); return [{ id: 1, source_id: 'default', slug: 'notes/open' }]; } };
    const got: Record<string, unknown> = {};
    for (const [member, args] of PAGE_ID_NO_CLAIM) {
      const scoped = remoteArgScope(engine, member, async () => { reads.push(member); return ['row']; }, () => true);
      got[member] = await withMemberClaim(null, () => scoped!(...args));
    }
    expect({ got, reads }).toEqual({ got: Object.fromEntries(PAGE_ID_NO_CLAIM.map(([m, , want]) => [m, want])), reads: [] });
  });
});

describeAddon('served A1 members (group A) with hostile scope arguments', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-arg-scope-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    await createRustSource(owner, 'team', {});
    const put = async (slug: string, page: never, sourceId = 'default') => {
      await owner.putPage(slug, page, { sourceId });
    };
    await put('notes/open', NOTE('Open', 'Open text.'));
    await put('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }));
    await put('notes/bob', NOTE('Bob', 'Bob text.', { readable_by: ['bob-example'] }));
    await put('notes/alice', NOTE('Alice', 'Alice text.', { readable_by: ['alice-example'] }));
    await put('notes/team', NOTE('Team', 'Team text.'), 'team');
    await put('people/eve', NOTE('Eve', 'Eve entity.', {}, 'person'));
    await put('people/eve', NOTE('Eve', 'Eve team entity.', {}, 'person'), 'team');
    await put('notes/core-open', NOTE('CoreOpen', 'Core open.', { always_load: true }));
    await put('notes/core-secret', NOTE('Core', 'Core secret.', { visibility: 'private', always_load: true }));
    await put('notes/core-team', NOTE('CoreTeam', 'Core team.', { always_load: true }), 'team');
    await put('notes/kind-secret', NOTE('K', 'Kind secret.', { visibility: 'private' }, 'secretkind'));
    await put('notes/kind-team', NOTE('KT', 'Kind team.', {}, 'teamkind'), 'team');
    await put('notes/long-secret', NOTE('LongSecret', 'Long secret text. '.repeat(400), { visibility: 'private' }));
    await put('notes/long-team', NOTE('LongTeam', 'Long team text. '.repeat(400)), 'team');
    const link = (from: string, to: string, sourceId: string) =>
      owner.addLink(from, to, 'ctx', 'mentions', 'markdown', undefined, undefined, { fromSourceId: sourceId, toSourceId: sourceId });
    await link('notes/secret', 'notes/open', 'default');
    await link('notes/secret', 'people/eve', 'default');
    await link('notes/team', 'people/eve', 'team');
    // A readable page that links across sources to a page outside alice-example's grant.
    await owner.addLink('notes/open', 'notes/team', 'ctx', 'supersedes', 'markdown', undefined, undefined, { fromSourceId: 'default', toSourceId: 'team' });
    // A link between two readable pages whose origin page sits outside alice-example's grant.
    await owner.addLink('notes/open', 'notes/alice', 'Team origin context', 'mentions', 'frontmatter', 'notes/team', 'related',
      { fromSourceId: 'default', toSourceId: 'default', originSourceId: 'team' });
    await owner.addTimelineEntry('notes/secret', { date: '2026-01-02', summary: 'Secret event' }, { sourceId: 'default' });
    // A readable page's timeline: a visible entry, then a newer one projected from a private event page.
    await owner.addTimelineEntry('notes/open', { date: '2026-01-03', summary: 'Open event' }, { sourceId: 'default' });
    await put('events/secret-meeting', NOTE('Secret meeting', 'Secret meeting.', { visibility: 'private' }));
    await owner.upsertEventProjection({ depthSlug: 'notes/open', eventSlug: 'events/secret-meeting', date: '2026-01-04', summary: 'Secret meeting' });
    // A readable page links to notes/bob, whose readers leave alice-example out.
    await link('notes/open', 'notes/bob', 'default');
    // Relationship notes: a page alice-example may not read and a page she may read each left acme-example.
    await put('companies/acme-example', NOTE('Acme', 'Acme text.', {}, 'company'));
    for (const from of ['notes/bob', 'notes/open']) {
      await owner.addLink(from, 'companies/acme-example', 'works at', 'works_at', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
      await writeManualTransitions(owner, { from, to: 'companies/acme-example', linkType: 'works_at', sourceId: 'default' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
    }
    // A page outside alice-example's grant also left a company: its relationship note is real, so only the grant hides it.
    await put('companies/widget-co', NOTE('Widget', 'Widget text.', {}, 'company'), 'team');
    await owner.addLink('notes/team', 'companies/widget-co', 'works at', 'works_at', 'manual', undefined, undefined, { fromSourceId: 'team', toSourceId: 'team' });
    await writeManualTransitions(owner, { from: 'notes/team', to: 'companies/widget-co', linkType: 'works_at', sourceId: 'team' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
    await owner.addTimelineEntry('notes/team', { date: '2026-01-02', summary: 'Team event' }, { sourceId: 'team' });
    await owner.insertFact({ fact: 'Eve private fact', entity_slug: 'people/eve', visibility: 'private', source: 'test', embedding: null } as never, { source_id: 'default' });
    await owner.insertFact({ fact: 'Eve team fact', entity_slug: 'people/eve', visibility: 'world', source: 'test', embedding: null } as never, { source_id: 'team' });
    await owner.linkEntityIdentityRow({ entityId: 'ent-1', slug: 'notes/team', sourceId: 'team', confidence: 1, establishedBy: 'test', canonical: true });
    await owner.linkEntityIdentityRow({ entityId: 'ent-2', slug: 'notes/secret', sourceId: 'default', confidence: 1, establishedBy: 'test', canonical: true });
    // One identity group with a member in each source: its team page is a seed outside alice-example's grant.
    await owner.linkEntityIdentityRow({ entityId: 'ent-3', slug: 'people/eve', sourceId: 'team', confidence: 1, establishedBy: 'test', canonical: true });
    await owner.linkEntityIdentityRow({ entityId: 'ent-3', slug: 'people/eve', sourceId: 'default', confidence: 1, establishedBy: 'test', canonical: false });
    for (const [visibility, sourceId] of [['private', 'default'], ['world', 'default'], ['world', 'team']] as const) {
      await owner.insertFactPurge({ sourceId, visibility, subject: '*', factHash: 'h1', requestId: null, actor: null, reason: null });
    }
    // Chunks, synopses and page sizes come from the page-state projections.
    expect((await drainProjections(owner)).remaining).toBe(0);
    for (const [sourceId, slug] of [['default', 'notes/open'], ['default', 'notes/secret'], ['default', 'notes/alice'], ['team', 'notes/team'], ['default', 'notes/long-secret'], ['team', 'notes/long-team']] as const) {
      id[`${sourceId}:${slug}`] = Number((await owner.getPage(slug, { sourceId }) as { id: number }).id);
    }
    await addMember(owner, 'dana-member');
    await setOwner(owner, 'dana-member');
    await addMember(owner, 'alice-example');
    await addMember(owner, 'bob-example');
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

  test('each group-A member answers only what the caller may read, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [label, member, args, pick, answer] of cases()) {
      const { plain, held } = await sendMember(member, args);
      got[label] = { frame: view(plain, pick), txn: view(held, pick) };
      want[label] = { frame: answer, txn: answer };
    }
    expect(got).toEqual(want);
  }, 120_000);

  test('core page rows follow the claim: bound to team, the default public core page too; an allowlist of team alone, team only', async () => {
    const bound: MemberClaim = { clientId: 'alice-client', sourceId: 'team', allowedSources: null };
    const listed: MemberClaim = { clientId: 'alice-client', sourceId: 'team', allowedSources: ['team'] };
    const slugs = (v: unknown) => (field('slug')(v) as string[]).sort();
    const got: Record<string, unknown> = {};
    for (const [name, claim] of [['bound', bound], ['listed', listed]] as const) {
      const { plain, held } = await sendMember('listCorePageRows', [{ limit: 10, sourceIds: ['default', 'team'] }], claim);
      got[name] = { frame: view(plain, slugs), txn: view(held, slugs) };
    }
    const both = (answer: string[]) => ({ frame: answer, txn: answer });
    expect(got).toEqual({ bound: both(['notes/core-open', 'notes/core-team']), listed: both(['notes/core-team']) });
  });

  test('core page rows for an empty source list are none, as in process (a read grant that misses the session source)', async () => {
    const granted: MemberClaim = { clientId: 'alice-client', sourceId: 'team', allowedSources: ['default', 'team'] };
    const got: Record<string, unknown> = {};
    for (const [name, claim] of [['bound', { clientId: 'alice-client', sourceId: 'team', allowedSources: null }], ['granted', granted]] as const) {
      const { plain, held } = await sendMember('listCorePageRows', [{ limit: 10, sourceIds: [] }], claim as MemberClaim);
      got[name] = { frame: view(plain, field('slug')), txn: view(held, field('slug')) };
    }
    expect(got).toEqual({ bound: { frame: [], txn: [] }, granted: { frame: [], txn: [] } });
  });

  test('a call with no member claim reads nothing, on both routes', async () => {
    const got: Record<string, unknown> = {};
    for (const [i, [member, args]] of NO_CLAIM.entries()) {
      const { plain, held } = await sendMember(member, args, null);
      got[`${i}:${member}`] = { frame: view(plain), txn: view(held) };
    }
    expect(got).toEqual(Object.fromEntries(NO_CLAIM.map(([m, , answer], i) => [`${i}:${m}`, { frame: answer, txn: answer }])));
  });

  test('a local caller\'s call over the served client runs with the arguments it sent', async () => {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const count = await settle(conn.request('call', 'countInboundLinks', ['notes/open', 'default', { excludePrivate: false, originSameSource: false }]));
    const slugs = await settle(conn.request('call', 'listReadablePageSlugs', ['team', ['notes/team'], {}, 10]));
    const notes = await settle(conn.request('call', 'listRelationshipNoteRows', [[{ source_id: 'team', slug: 'notes/team' }], { excludePrivate: false }]));
    expect({ count: view(count), slugs: view(slugs), notes: view(notes, field('from_slug', 'to_slug')) })
      .toEqual({ count: 1, slugs: ['notes/team'], notes: ['notes/team:companies/widget-co'] });
  });

  // Last in this block: the withdrawal it writes covers notes/core-open for the rest of the file.
  test('a core page a withdrawal covers crosses with no stored text to a remote caller, on both routes', async () => {
    await owner.insertFactWithdrawal('default', 'world', 'Core open.', 'notes/core-open', null);
    const core = (v: unknown) => (v as Row[]).map(r => `${r.slug}:${r.withdrawn}:${r.compiled_truth}`).sort();
    const { plain, held } = await sendMember('listCorePageRows', [{ limit: 10, sourceIds: ['default'] }]);
    const local = await settle((servedConnectionOf(client) as unknown as Conn).request('call', 'listCorePageRows', [{ limit: 10, sourceIds: ['default'], excludePrivate: true }]));
    expect({ frame: view(plain, core), txn: view(held, core), local: view(local, core) })
      .toEqual({ frame: ['notes/core-open:true:null'], txn: ['notes/core-open:true:null'], local: ['notes/core-open:true:Core open.'] });
  });
});
