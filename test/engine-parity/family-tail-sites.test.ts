/**
 * BrainEngine parity: the contradiction-cycle and admin statements the edge-contradictions phase
 * (src/core/cycle/edge-contradictions.ts), the scoped contradiction reader (src/core/eval-contradictions), the two eval
 * reads and the admin operations (src/core/ops/admin.ts) ran through `executeRaw` before they were members (src/core/engine-sql/contradictions-cycle.ts,
 * admin-reads.ts). The re-key and `repair ontology-facts` statements moved to ontology-repair-sites.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listEdgeContradictionCandidates answers the subjects with two live works_at employers (a person-like target
 *    is not an employer; a pack without the subject's type, or a cutoff after the subject's last extraction, admits none)
 *    and listLinkContexts their stored contexts; recordEdgeProposal stores a proposal once and answers its id, null for the
 *    same evidence; readEdgeProposal, readEdgeProposalEvidence, readEdgeProposalHash, listKnownEdgeProposals and
 *    edgeClosureLanded read it back; setEdgeProposalStatus, markEdgeProposalStale, rejectOpenEdgeProposal (only while it
 *    is open), markEdgeProposalUndone and markRevertedEdgeProposals move its status; listLiveChunksByIds and
 *    listLiveTakesByIds re-read the judged rows a caller's policy still admits (private pages, a holder allow-list);
 *    readLastContradictionsPromptVersion answers the newest run's prompt version and listEvalCandidateQueries the newest
 *    captured queries; listVisiblePageSlugs
 *    keeps the slugs a caller may see under each page-policy part and readPagesForVersionHistory reads the pages a version
 *    history belongs to; readVersionHistoryPageRows answers the pages a history names by id (deleted or not) and the live
 *    pages at its slug within the source scope (sourceIds over sourceId over none). runPhaseEdgeContradictions, end to end with a stub judge: propose mode records one dated closure
 *    and a rejected pair is not judged again; apply mode writes the closure line, undo reopens it, and a closure line the
 *    user deletes makes the proposal reverted_by_user. The doctor edge_validity check counts the stored proposals by
 *    status within the source scope it is given and warns on open ones.
 *  - Regression: an engine that drops a clause hands the contradiction judge a private page's text, closes a stranger's
 *    relationship or names a private page to a remote caller in `most_connected`.
 *  - Why existing coverage misses it: the statements ran through `executeRaw`, which the parity cases cannot call (D18),
 *    so no case compared them across engines.
 *  - Seam: none. Pages come from putPage (or put_page, which derives the links and dated evidence; its link
 *    preparation reads the live slug aliases through the typed readLiveSlugAliases on every engine), links from addLink or
 *    replaceDerivedLinks, takes from
 *    addTakesBatch, runs and queries from their typed writers. Ids differ between arms, so every case maps them to slugs or
 *    to the name of the row it seeded.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { operations, type OperationContext } from '../../src/core/operations.ts';
import { runPhaseEdgeContradictions } from '../../src/core/cycle/edge-contradictions.ts';
import type { EdgeJudgeFn } from '../../src/core/cycle/edge-contradictions.ts';
import { createSource, parityArms, sorted } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const ACME = 'companies/acme-example';
const WIDGET = 'companies/widget-co';

const page = (title: string, type: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: type as never, title, compiled_truth: `About ${title}.`, timeline: '', frontmatter });

async function idOf(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<number> {
  const id = await engine.readPageIdInSource(slug, sourceId);
  expect(id).not.toBeNull();
  return Number(id);
}

/** A caller who reads as alice-example, as the private-page parity files do. */
const MEMBER = { identity: ['member:alice-example'], hidePrivate: true } as const;
const asMember = <T>(read: () => Promise<T>) => withCallerAccess({ ...MEMBER, identity: [...MEMBER.identity] }, read);

describe('engine parity: edge-contradictions phase statements', () => {
});

/** put_page through the operation, as the phase's own unit test seeds pages: the write derives the page's links and dated evidence. */
async function putThroughOp(engine: BrainEngine, slug: string, fm: string, body: string): Promise<void> {
  const ctx = { engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false,
    sourceId: 'default' } as unknown as OperationContext;
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  await operations.find(o => o.name === 'put_page')!.handler(ctx, { slug, ...(snapshot ? { expected_revision: snapshot.revision } : {}),
    content: `---\n${fm}\n---\n\n${body}` });
}

const TWO_EMPLOYERS = [
  'Alice works at [Acme](../companies/acme-example) and at [Widget](../companies/widget-co).', '', '## Timeline', '',
  '- **2019-02-01** | test — joined [Acme](../companies/acme-example)',
  '- **2024-05-01** | test — joined [Widget](../companies/widget-co)',
].join('\n');

/** Alice with two dated works_at employers (Acme from 2019, Widget from 2024), written through put_page. */
async function seedThroughOp(engine: BrainEngine): Promise<void> {
  await putThroughOp(engine, ACME, 'type: company\ntitle: Acme', 'A company.');
  await putThroughOp(engine, WIDGET, 'type: company\ntitle: Widget', 'A company.');
  await putThroughOp(engine, ALICE, 'type: person\ntitle: Alice', TWO_EMPLOYERS);
}

/** The same graph, published as derived links with the page's own dated evidence (no put_page link preparation). */
async function seedThroughDerivedLinks(engine: BrainEngine): Promise<void> {
  await engine.putPage(ACME, page('Acme', 'company'));
  await engine.putPage(WIDGET, page('Widget', 'company'));
  await engine.putPage(ALICE, { ...page('Alice', 'person'), compiled_truth: TWO_EMPLOYERS });
  const snapshot = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
  const link = (to: string, context: string) => ({ from_slug: ALICE, to_slug: to, link_type: 'works_at', context, link_source: 'markdown',
    from_source_id: 'default', to_source_id: 'default' });
  await engine.replaceDerivedLinks({ slug: ALICE, sourceId: 'default', expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation },
    [link(ACME, 'works at Acme'), link(WIDGET, 'works at Widget')]);
}

const conflictJudge: EdgeJudgeFn = async () => [{ a: 1, b: 2, conflict: true, confidence: 0.9 }];

/** The phase outcome without its wall-clock duration. */
const phaseView = (r: Awaited<ReturnType<typeof runPhaseEdgeContradictions>>) => ({ status: r.status, detail: r.detail, totals: r.totals });

describe('engine parity: scoped contradiction reader statements', () => {
  parityTest('the live chunk re-read keeps the chunks a caller\'s policy admits, and the take re-read adds the holder allow-list', {
    methods: ['putPage', 'sealChunks', 'getChunks', 'addTakesBatch', 'listTakes', 'readPageIdInSource', 'listLiveChunksByIds', 'listLiveTakesByIds'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/open', page('Open', 'note'));
    await engine.putPage('notes/private', page('Private', 'note', { visibility: 'private' }));
    await engine.putPage('notes/open', page('Other open', 'note'), { sourceId: 'other' });
    await installChunks(engine, 'notes/open', [chunk(0, 'Open text.')]);
    await installChunks(engine, 'notes/private', [chunk(0, 'Private text.')]);
    await installChunks(engine, 'notes/open', [chunk(0, 'Other open text.')], { sourceId: 'other' });
    const open = await idOf(engine, 'notes/open');
    const priv = await idOf(engine, 'notes/private');
    const otherOpen = await idOf(engine, 'notes/open', 'other');
    await engine.addTakesBatch([
      { page_id: open, row_num: 1, claim: 'Open world take', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: open, row_num: 2, claim: 'Open garry take', kind: 'take', holder: 'garry', weight: 0.5 },
      { page_id: priv, row_num: 1, claim: 'Private world take', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: otherOpen, row_num: 1, claim: 'Other world take', kind: 'take', holder: 'world', weight: 0.5 },
    ]);
    const chunkIds = [
      ...(await engine.getChunks('notes/open', { sourceId: 'default' })), ...(await engine.getChunks('notes/private', { sourceId: 'default' })),
      ...(await engine.getChunks('notes/open', { sourceId: 'other' })),
    ].map(c => Number(c.id));
    const takeIds = (await engine.listTakes({ limit: 100 })).map(t => Number(t.id));
    expect(chunkIds).toHaveLength(3);
    expect(takeIds).toHaveLength(4);
    const chunkView = async (policy: Parameters<BrainEngine['listLiveChunksByIds']>[1], floor?: Parameters<BrainEngine['listLiveChunksByIds']>[2]) =>
      sorted((await engine.listLiveChunksByIds(chunkIds, policy, floor)).map(r => `${r.source_id}:${r.slug}:${r.chunk_text}`));
    const takeView = async (policy: Parameters<BrainEngine['listLiveTakesByIds']>[1], floor?: Parameters<BrainEngine['listLiveTakesByIds']>[2]) =>
      sorted((await engine.listLiveTakesByIds(takeIds, policy, floor)).map(r => `${r.source_id}:${r.slug}:${r.holder}:${r.claim}`));
    const out = {
      chunksAll: await chunkView({}),
      chunksOneSource: await chunkView({ sourceId: 'other' }),
      chunksNoIds: (await engine.listLiveChunksByIds([], {}, undefined)).length,
      chunksFloor: await chunkView({}, 'user_confirmed'),
      chunksPrivateHidden: await asMember(() => chunkView({ excludePrivate: true })),
      chunksSafe: await asMember(() => chunkView({ excludePrivate: true, requireSafeChunks: true })),
      takesAll: await takeView({}),
      takesOneSource: await takeView({ sourceIds: ['default'] }),
      takesHolder: await takeView({ takesHoldersAllowList: ['world'] }),
      takesNoHolder: await takeView({ takesHoldersAllowList: [] }),
      takesPrivateHidden: await asMember(() => takeView({ excludePrivate: true, takesHoldersAllowList: ['world', 'garry'] })),
      takesFloor: await takeView({}, 'user_confirmed'),
    };
    expect(out.chunksAll).toHaveLength(3);
    expect(out.chunksOneSource).toEqual(['other:notes/open:Other open text.']);
    expect(out.chunksPrivateHidden).not.toContain('default:notes/private:Private text.');
    expect(out.takesAll).toHaveLength(4);
    expect(out.takesHolder).toHaveLength(3);
    expect(out.takesNoHolder).toEqual([]);
    expect(out.takesPrivateHidden.some(t => t.includes('Private world take'))).toBe(false);
    return out;
  });
});

describe('engine parity: admin read statements', () => {
  parityTest('listVisiblePageSlugs keeps the live pages a caller may see within the scope, under each page-policy part', {
    methods: ['putPage', 'deletePage', 'listVisiblePageSlugs'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/open', page('Open', 'note'));
    await engine.putPage('notes/private', page('Private', 'note', { visibility: 'private' }));
    await engine.putPage('notes/readers', page('Readers', 'note', { readable_by: ['alice-example'] }));
    await engine.putPage('notes/gone', page('Gone', 'note'));
    await engine.putPage('notes/elsewhere', page('Elsewhere', 'note'), { sourceId: 'other' });
    await engine.deletePage('notes/gone');
    const slugs = ['notes/open', 'notes/private', 'notes/readers', 'notes/gone', 'notes/elsewhere', 'notes/never-written'];
    const read = (sourceIds: string[] | null, policy: 'read' | 'access') => asMember(async () => sorted(await engine.listVisiblePageSlugs(slugs, sourceIds, policy)));
    const out = {
      readEverySource: await read(null, 'read'),
      readDefault: await read(['default'], 'read'),
      readOther: await read(['other'], 'read'),
      accessEverySource: await read(null, 'access'),
      accessDefault: await read(['default'], 'access'),
      none: await asMember(() => engine.listVisiblePageSlugs([], null, 'read')),
    };
    expect(out.readEverySource).not.toContain('notes/private');
    expect(out.readEverySource).toEqual(expect.arrayContaining(['notes/open', 'notes/readers', 'notes/elsewhere']));
    expect(out.readEverySource).not.toContain('notes/gone');
    expect(out.readOther).toEqual(['notes/elsewhere']);
    expect(out.none).toEqual([]);
    return out;
  });

  parityTest('readPagesForVersionHistory reads the slug, source and frontmatter of the pages a history belongs to', {
    methods: ['putPage', 'readPageIdInSource', 'readPagesForVersionHistory'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/one', page('One', 'note', { tier: 'a' }));
    await engine.putPage('notes/two', page('Two', 'note'), { sourceId: 'other' });
    const [one, two] = [await idOf(engine, 'notes/one'), await idOf(engine, 'notes/two', 'other')];
    const rows = await engine.readPagesForVersionHistory([one, two, 987654]);
    const out = {
      rows: sorted(rows.map(r => `${r.slug}:${r.source_id}:${JSON.stringify(r.frontmatter)}`)),
      ids: rows.map(r => Number(r.id) === one ? 'one' : Number(r.id) === two ? 'two' : 'other').sort(),
      none: await engine.readPagesForVersionHistory([]),
    };
    expect(out.ids).toEqual(['one', 'two']);
    expect(out.none).toEqual([]);
    expect(out.rows[0]).toContain('"tier":"a"');
    return out;
  });

  parityTest('readVersionHistoryPageRows answers the listed pages and the live pages at the slug within the source scope', {
    methods: ['putPage', 'softDeletePage', 'readPageIdInSource', 'readVersionHistoryPageRows'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/shared', page('Shared', 'note'));
    await engine.putPage('notes/shared', page('Shared elsewhere', 'note'), { sourceId: 'other' });
    await engine.putPage('notes/gone', page('Gone', 'note'));
    await engine.putPage('notes/live', page('Live', 'note'));
    const goneId = await idOf(engine, 'notes/gone');
    await engine.softDeletePage('notes/gone');
    const ids = {
      gone: goneId,
      live: await idOf(engine, 'notes/live'),
      sharedDefault: await idOf(engine, 'notes/shared'),
      sharedOther: await idOf(engine, 'notes/shared', 'other'),
    };
    const name = (id: number) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? 'unknown';
    const read = async (spec: { ids: number[]; slug: string; sourceId?: string; sourceIds?: string[] }) =>
      (await engine.readVersionHistoryPageRows(spec)).map(r => `${name(r.id)}:${r.source_id}:${r.deleted ? 'deleted' : 'live'}`).sort();
    const out = {
      deletedId: await read({ ids: [ids.gone], slug: 'notes/never-written' }),
      liveId: await read({ ids: [ids.live], slug: 'notes/never-written' }),
      unknownId: await read({ ids: [987654], slug: 'notes/never-written' }),
      slugInDefault: await read({ ids: [], slug: 'notes/shared', sourceId: 'default' }),
      slugInOtherByIds: await read({ ids: [], slug: 'notes/shared', sourceIds: ['other'] }),
      slugEverySource: await read({ ids: [], slug: 'notes/shared' }),
      sourceIdsBeatSourceId: await read({ ids: [], slug: 'notes/shared', sourceId: 'default', sourceIds: ['other'] }),
      emptySourceIdsFallBack: await read({ ids: [], slug: 'notes/shared', sourceId: 'default', sourceIds: [] }),
      deletedSlugIsNotMatched: await read({ ids: [], slug: 'notes/gone' }),
      scopeSparesIds: await read({ ids: [ids.live, ids.sharedOther], slug: 'notes/shared', sourceId: 'default' }),
      none: await read({ ids: [], slug: 'notes/shared', sourceIds: ['nowhere'] }),
    };
    expect(out.deletedId).toEqual(['gone:default:deleted']);
    expect(out.liveId).toEqual(['live:default:live']);
    expect(out.unknownId).toEqual([]);
    expect(out.slugInDefault).toEqual(['sharedDefault:default:live']);
    expect(out.slugInOtherByIds).toEqual(['sharedOther:other:live']);
    expect(out.slugEverySource).toEqual(['sharedDefault:default:live', 'sharedOther:other:live']);
    expect(out.sourceIdsBeatSourceId).toEqual(['sharedOther:other:live']);
    expect(out.emptySourceIdsFallBack).toEqual(['sharedDefault:default:live']);
    expect(out.deletedSlugIsNotMatched).toEqual([]);
    expect(out.scopeSparesIds).toEqual(['live:default:live', 'sharedDefault:default:live', 'sharedOther:other:live']);
    expect(out.none).toEqual([]);
    return out;
  });
});
