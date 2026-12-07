/**
 * BrainEngine parity — the F5 proof: a bare-slug prose reference in a linking page's stored timeline bullet (the shape a
 * member's extract_entities entry keeps after fix 681708ee23 stripped its link markup) still derives an owner-only edge to
 * the hidden page it names, and that derived edge never reaches a non-owner through any read the engine serves.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the owner's managed stale-links derivation (the real `extractManagedStaleLinks` over the stored body and
 *    canonical timeline) turns the linking page's plain-text `meetings/private` bullet into the same `mentions` edge
 *    `linking -> meetings/private` on every arm, with the same counts, and the owner's trusted-local reads still see that
 *    edge afterwards (the counter's positive). A member whose grant does not include the hidden page reads the linking
 *    page, its other edges, its graph walk and its search hits with no trace of the derived edge: no edge row on any
 *    get_links shape (plain, `status: all`, `during`), no backlink, no graph path, no search hit, no wanted-pages target,
 *    and every hidden-page read answers exactly what a missing page answers (no slug, no title, no count, no error
 *    difference) on get_backlinks (plain, `group: page`, `status: all`), get_page and traverse_graph.
 *  - Regression: fix 681708ee23 removed the member-visible `[source](source)` markup from the bullet but disclosed that
 *    the plain-text name still auto-links on the owner's own maintenance run, so the derived edge is the residual; the
 *    read side must already filter it (the same caller read policy list reads and derived links apply), and this test
 *    proves it does — the accepted fix stands only while this holds.
 *  - Why existing coverage misses it: test/extract-entities-managed.test.ts pins the stored markup on the SQL arms and
 *    never reads the derived edge as a non-owner; the parity link-read cases read edges the owner wrote on purpose, never
 *    an edge a maintenance run derived from prose that names a hidden page.
 *  - Seam: the derivation runs through typed engine members on every arm (bare-slug derivation parity is pinned with
 *    counts in the first case); the reads go through the real dispatch — the owner's as trusted-local reads (the context
 *    the derivation and the owner's CLI run in; a remote connection of the owner reads a `readable_by` page no better
 *    than any other unlisted reader, by design), the member's as a remote call whose `auth.member` names the member the
 *    verifier would carry, so the caller access record, the read policy and the reply shape are the ones a member's
 *    connection gets. The hidden page carries `readable_by: ['member:alice-example']`, so the member identity here
 *    (`member-example`) cannot read it.
 *  - Scope note: the linking page's own stored bullet names `meetings/private` in plain text — the member's own words,
 *    which the accepted fix keeps — so an origin page's stored text (a link row's origin context, a timeline entry) is
 *    not an existence revelation here; the assertions target the derived edge and every aggregate, error and existence
 *    surface.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { extractManagedStaleLinks } from '../../src/core/persistence/links-maintenance.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { parityArms } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HIDDEN = 'meetings/private';
const OPEN = 'notes/open';
const LINKING = 'people/cedar-example';
const MISSING = 'meetings/no-such-meeting';
/** Words only the hidden page carries, so a search for them can only answer by naming it. */
const HIDDEN_WORDS = 'offsite ledger';
/** The post-fix member bullet, stored on the linking page's markdown timeline: plain text, no `](` markup. */
const BULLET = '- **2026-12-07** | meetings/private — Referenced in meetings/private — Lunch with Cedar Example.';

async function seed(engine: BrainEngine): Promise<void> {
  await engine.setConfig('access.owner_member', 'owner-example');
  await engine.putPage(HIDDEN, { type: 'meeting' as never, title: 'Offsite Planning', compiled_truth: `Offsite ledger notes for the team.`, timeline: '',
    frontmatter: { readable_by: ['member:alice-example'] } });
  await installChunks(engine, HIDDEN, [chunk(0, 'Offsite ledger notes for the team.')]);
  await engine.putPage(OPEN, { type: 'note' as never, title: 'Open', compiled_truth: 'Open notes.', timeline: '', frontmatter: {} });
  await installChunks(engine, OPEN, [chunk(0, 'Open notes.')]);
  await engine.putPage(LINKING, { type: 'person' as never, title: 'Cedar Example', compiled_truth: 'Cedar Example. See notes/open.',
    timeline: `## Timeline\n\n${BULLET}\n`, frontmatter: {} });
  await installChunks(engine, LINKING, [chunk(0, 'Cedar Example. See notes/open.'), chunk(1, BULLET, { chunk_source: 'timeline' })]);
  __resetPrivateVisibilityCacheForTests();
}

/** The edges of a link list, as stable text: `from>to:type`, sorted (row order is the store's). */
const edges = (links: Awaited<ReturnType<BrainEngine['getLinks']>>) =>
  links.map((l) => `${l.from_slug}>${l.to_slug}:${l.link_type}`).sort();

/** A reply with each page's own slug replaced, so a hidden page's answer compares with a missing page's: the two
 * envelopes may name the slug that was asked for (every reply does), and nothing else may differ. */
const slugless = (reply: any): string => JSON.stringify(reply).split(HIDDEN).join('<slug>').split(MISSING).join('<slug>');

/** The endpoint pairs of any link-listing reply: a bare row array, `{ links }` or `{ rows }`. */
const endpointPairs = (reply: any): string[] => {
  const rows: Array<{ from_slug?: string; to_slug?: string; slug?: string }> = Array.isArray(reply) ? reply : reply?.links ?? reply?.rows ?? [];
  return rows.map((r) => `${r.from_slug}>${r.to_slug}`).sort();
};

/** A credential the verifier would carry: `auth.member` names the live member, so no lookup runs. */
const auth = (member: string): AuthInfo => ({ token: `tok-${member}`, clientId: `client-${member}`, scopes: [], member: { id: member, groups: [] } });

/** One tools/call through the real dispatch: a member's remote call, or the owner's trusted-local one. */
async function call(engine: BrainEngine, backend: string, opts: { member?: string; local?: boolean }, tool: string, params: Record<string, unknown>): Promise<any> {
  const result = await dispatchToolCall(engine, tool, params, {
    ...(opts.local ? { remote: false } : { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'] }),
    config: { engine: backend === 'rust' ? 'pglite' : backend },
    ...(opts.member ? { auth: auth(opts.member) } : {}),
  } as never);
  const text = result.content[0]?.text ?? '';
  try { return JSON.parse(text); } catch { return { text }; }
}

describe('engine parity: an owner-only derived edge never reaches a non-owner (F5 proof)', () => {
  parityTest('the owner-run derivation derives the same bare-slug edge to the hidden page on every arm, with the same counts', {
    methods: ['putPage', 'getLinks', 'getBacklinks', 'setConfig'],
  }, async (engine) => {
    await seed(engine);
    expect(edges(await engine.getLinks(LINKING))).toEqual([]);
    // The owner's (or a maintenance-context caller's) real stale-links derivation over the stored body and timeline.
    const counts = await extractManagedStaleLinks(engine, { mentions: false });
    const ownerLinks = edges(await engine.getLinks(LINKING));
    const ownerBacklinksHidden = edges(await engine.getBacklinks(HIDDEN));
    // The positive the counter must find: the derived edge exists, and an owner-context read still sees it.
    expect(ownerLinks).toEqual([`${LINKING}>${HIDDEN}:mentions`, `${LINKING}>${OPEN}:mentions`]);
    expect(ownerBacklinksHidden).toEqual([`${LINKING}>${HIDDEN}:mentions`]);
    expect({
      pages: counts.pages, created: counts.created, removed: counts.removed, timeline: counts.timeline,
      skipped: counts.skipped, remaining: counts.remaining,
    }).toEqual({ pages: 3, created: 2, removed: 0, timeline: 1, skipped: 0, remaining: 0 });
    return {
      counts: { pages: counts.pages, created: counts.created, removed: counts.removed, timeline: counts.timeline, skipped: counts.skipped, remaining: counts.remaining },
      ownerLinks, ownerBacklinksHidden,
    };
  });

  parityTest('the derived edge reaches no non-owner read, and the reader still sees the linking page and its other edges', {
    methods: ['putPage', 'setConfig'],
  }, async (engine, backend) => {
    await seed(engine);
    await extractManagedStaleLinks(engine, { mentions: false });
    __resetPrivateVisibilityCacheForTests();

    // The owner-context read still carries the derived edge and the edge's target (the counter's positive, on every arm).
    const ownerLinks = await call(engine, backend, { local: true }, 'get_links', { slug: LINKING });
    const ownerEdgeRows = endpointPairs(ownerLinks);
    expect(ownerEdgeRows).toEqual([`${LINKING}>${HIDDEN}`, `${LINKING}>${OPEN}`]);
    const ownerSearch = await call(engine, backend, { local: true }, 'search_exact', { phrase: HIDDEN_WORDS });
    expect((ownerSearch.matches ?? []).map((m: { slug: string }) => m.slug)).toContain(HIDDEN);
    const ownerFind = await call(engine, backend, { local: true }, 'find_pages', { pattern: 'meetings/*' });
    expect((ownerFind.pages ?? []).map((p: { slug: string }) => p.slug)).toContain(HIDDEN);

    // The member whose grant does not include the hidden page: every read it can make.
    const memberLinks = await call(engine, backend, { member: 'member-example' }, 'get_links', { slug: LINKING });
    const memberEdgeRows = endpointPairs(memberLinks);
    // Positive control: the filtering is real, not a blanket empty result.
    expect(memberEdgeRows).toEqual([`${LINKING}>${OPEN}`]);
    const memberLinksAll = await call(engine, backend, { member: 'member-example' }, 'get_links', { slug: LINKING, status: 'all' });
    expect(endpointPairs(memberLinksAll)).toEqual([`${LINKING}>${OPEN}`]);
    const memberLinksDuring = await call(engine, backend, { member: 'member-example' }, 'get_links', { slug: LINKING, during: '2026' });
    expect(endpointPairs(memberLinksDuring)).toEqual([`${LINKING}>${OPEN}`]);

    // The hidden page answers exactly what a missing page answers, on every read shape.
    const hiddenBacklinks = await call(engine, backend, { member: 'member-example' }, 'get_backlinks', { slug: HIDDEN });
    const missingBacklinks = await call(engine, backend, { member: 'member-example' }, 'get_backlinks', { slug: MISSING });
    expect(slugless(hiddenBacklinks)).toEqual(slugless(missingBacklinks));
    const hiddenBacklinksPaged = await call(engine, backend, { member: 'member-example' }, 'get_backlinks', { slug: HIDDEN, group: 'page' });
    const missingBacklinksPaged = await call(engine, backend, { member: 'member-example' }, 'get_backlinks', { slug: MISSING, group: 'page' });
    expect(slugless(hiddenBacklinksPaged)).toEqual(slugless(missingBacklinksPaged));
    const hiddenBacklinksHistory = await call(engine, backend, { member: 'member-example' }, 'get_backlinks', { slug: HIDDEN, status: 'all' });
    const missingBacklinksHistory = await call(engine, backend, { member: 'member-example' }, 'get_backlinks', { slug: MISSING, status: 'all' });
    expect(slugless(hiddenBacklinksHistory)).toEqual(slugless(missingBacklinksHistory));
    const hiddenGet = await call(engine, backend, { member: 'member-example' }, 'get_page', { slug: HIDDEN });
    const missingGet = await call(engine, backend, { member: 'member-example' }, 'get_page', { slug: MISSING });
    expect(slugless(hiddenGet)).toEqual(slugless(missingGet));
    const hiddenGraph = await call(engine, backend, { member: 'member-example' }, 'traverse_graph', { slug: HIDDEN, depth: 3 });
    const missingGraph = await call(engine, backend, { member: 'member-example' }, 'traverse_graph', { slug: MISSING, depth: 3 });
    expect(slugless(hiddenGraph)).toEqual(slugless(missingGraph));

    // The graph walk from the linking page reaches the open page and never the hidden one.
    const memberGraph = await call(engine, backend, { member: 'member-example' }, 'traverse_graph', { slug: LINKING, depth: 3 });
    const graphEndpoints = endpointPairs(memberGraph);
    expect(graphEndpoints).toEqual([`${LINKING}>${OPEN}`]);

    // Search for the hidden page's own words answers what a search for nothing answers (latency aside), and the owner's
    // reads just above found the page, so the empty answers are the filter, not an empty index.
    const memberSearchHidden = await call(engine, backend, { member: 'member-example' }, 'search_exact', { phrase: HIDDEN_WORDS });
    const memberSearchNothing = await call(engine, backend, { member: 'member-example' }, 'search_exact', { phrase: 'zzqx no such notes anywhere' });
    const withoutLatency = (reply: any) => { const { latency_ms: _latency, phrase: _phrase, ...rest } = reply; return JSON.stringify(rest); };
    expect(withoutLatency(memberSearchHidden)).toEqual(withoutLatency(memberSearchNothing));
    expect(JSON.stringify(memberSearchHidden.unreadable ?? {})).not.toContain(HIDDEN);
    // A search for the bare slug names no hidden page: only the member's own linking page may carry the words.
    const memberSearchSlug = await call(engine, backend, { member: 'member-example' }, 'search_exact', { phrase: HIDDEN });
    expect((memberSearchSlug.matches ?? []).map((m: { slug: string }) => m.slug)).not.toContain(HIDDEN);
    // A find by the hidden page's name pattern answers what a pattern that matches nothing answers (the echoed pattern aside).
    const memberFindHidden = await call(engine, backend, { member: 'member-example' }, 'find_pages', { pattern: 'meetings/*' });
    const memberFindNothing = await call(engine, backend, { member: 'member-example' }, 'find_pages', { pattern: 'meetings/no-such-*' });
    const withoutEcho = (reply: any) => { const { pattern: _pattern, ...rest } = reply; return JSON.stringify(rest); };
    expect(withoutEcho(memberFindHidden)).toEqual(withoutEcho(memberFindNothing));

    // The linking page is still readable, with its own words (the member's own bullet; the accepted fix keeps it).
    const memberGet = await call(engine, backend, { member: 'member-example' }, 'get_page', { slug: LINKING, include_content: true });
    expect(memberGet.title).toContain('Cedar Example');
    expect(memberGet.error).toBeUndefined();

    // The hidden page exists, so no derived reference lists it as a wanted (missing) target either.
    const memberWanted = await call(engine, backend, { member: 'member-example' }, 'wanted_pages', {});
    expect((memberWanted.targets ?? []).map((t: { target: string }) => t.target)).not.toContain(HIDDEN);

    return {
      memberEdgeRows, graphEndpoints, ownerEdgeRows,
      hiddenEqualsMissing: slugless(hiddenGet) === slugless(missingGet),
      memberSearchHidden: (memberSearchHidden.matches ?? []).length,
    };
  });
});
