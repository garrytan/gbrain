/** A1 context/origin and fence overlay: stored populated rows and positive world projections. */
import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { loadFenceChunkOverlay, worldLinkContexts } from '../../src/core/eligibility/fence-overlay.ts';
import { prepareMarkdownChunks } from '../../src/core/markdown-chunks.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string, body = `${title} body`, timeline = '') => ({ type: 'note' as const, title, compiled_truth: body, timeline });
async function served<T>(body: () => Promise<T>): Promise<T> {
  try { return await body(); } catch (cause) { throw new Error('A1 context-overlay success contract failed', { cause }); }
}
const native = (engine: BrainEngine) => (engine as unknown as RustEngine).openStore('a1-overlay-fixture').brain;

parityTest('A1C1 context matches exact and ellipsis asks with live, dead and segmented origin bodies',
  { methods: ['readLinkContextMatches', 'readLinkContextOriginPages'] }, async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'context-other');
    const from = await engine.putPage('context/from', page('From', 'alpha joined beta in march', 'Timeline entry'));
    const origin = await engine.putPage('context/origin', page('Origin', 'origin explains beta'));
    const dead = await engine.putPage('context/dead', page('Dead', 'deleted origin body'));
    await engine.putPage('context/to', page('To'));
    await engine.putPage('context/from', page('Twin', 'other source body'), { sourceId: 'context-other' });
    const segmented = await publishSegmentedPage(engine, 'context/segmented', [segmentText('# Segmented\nnot inline\n')]);
    for (const [type, context, owner] of [
      ['works_at', 'alpha joined beta in march', undefined], ['mentions', 'origin explains beta', 'context/origin'],
      ['advises', 'deleted origin body', 'context/dead'],
    ] as const) {
      await engine.addLinksBatch([{ from_slug: 'context/from', to_slug: 'context/to', link_type: type,
        context, link_source: 'markdown', from_source_id: 'default', to_source_id: 'default', origin_slug: owner }]);
    }
    await engine.softDeletePage('context/dead');
    const ask = (i: number, linkType: string, context: string, fromSourceId = 'default', toSlug = 'context/to') =>
      ({ i, fromSourceId, fromSlug: 'context/from', toSourceId: 'default', toSlug, linkType, context });
    const ids = new Map([[from.id, 'from'], [origin.id, 'origin'], [dead.id, 'dead']]);
    const rows = (await engine.readLinkContextMatches([
      ask(0, 'works_at', 'alpha joined beta in march'), ask(1, 'works_at', 'alpha joined…'),
      ask(2, 'works_at', 'unmatched…'), ask(3, 'mentions', 'origin explains beta'),
      ask(4, 'advises', 'deleted origin body'), ask(5, 'works_at', 'alpha joined beta in march', 'context-other'),
      ask(6, 'works_at', 'alpha joined beta in march', 'default', 'context/missing'),
    ])).map(r => ({ ...r, page_id: r.page_id === null ? null : ids.get(r.page_id) }));
    expect(rows).toEqual([
      { i: 0, context: 'alpha joined beta in march', link_source: 'markdown', page_id: 'from' },
      { i: 1, context: 'alpha joined beta in march', link_source: 'markdown', page_id: 'from' },
      { i: 3, context: 'origin explains beta', link_source: 'markdown', page_id: 'origin' },
      { i: 4, context: 'deleted origin body', link_source: 'markdown', page_id: null },
    ]);
    const bodies = (await engine.readLinkContextOriginPages([from.id, origin.id, dead.id, segmented.pageId, 2_000_000_000]))
      .map(r => ({ ...r, id: ids.get(r.id) }));
    expect(bodies).toEqual([
      { id: 'from', source_id: 'default', slug: 'context/from', compiled_truth: 'alpha joined beta in march', timeline: 'Timeline entry' },
      { id: 'origin', source_id: 'default', slug: 'context/origin', compiled_truth: 'origin explains beta', timeline: '' },
      { id: 'dead', source_id: 'default', slug: 'context/dead', compiled_truth: 'deleted origin body', timeline: '' },
    ]);
    expect(await engine.readLinkContextMatches([])).toEqual([]);
    expect(await engine.readLinkContextOriginPages([])).toEqual([]);
    return { rows, bodies };
  }));

parityTest('A1C2 world context keeps real public excerpts and manual notes, hides private fence text and stale excerpts',
  { methods: ['readLinkContextMatches', 'readLinkContextOriginPages'] }, async engine => served(async () => {
    const publicText = 'public alpha explains beta';
    const privateText = 'private alpha secret';
    const body = `${publicText}\n\n${renderFactsTable([{ rowNum: 1, claim: privateText, kind: 'fact', confidence: 1,
      visibility: 'private', notability: 'high', active: true }])}`;
    await engine.putPage('world/origin', page('World origin', body));
    await engine.putPage('world/target', page('World target'));
    for (const [link_type, context, link_source] of [
      ['mentions', publicText, 'markdown'], ['works_with', privateText, 'markdown'],
      ['cites', 'stale body excerpt', 'markdown'], ['advises', 'manual author note', 'manual'],
    ] as const) await engine.addLinksBatch([{ from_slug: 'world/origin', to_slug: 'world/target', link_type, context, link_source }]);
    const rows = [
      { link_type: 'mentions', context: publicText }, { link_type: 'mentions', context: 'public alpha…' },
      { link_type: 'works_with', context: privateText }, { link_type: 'cites', context: 'stale body excerpt' },
      { link_type: 'advises', context: 'manual author note' }, { link_type: 'mentions', context: '' },
    ];
    const edge = (r: typeof rows[number]) => ({ from: { sourceId: 'default', slug: 'world/origin' },
      to: { sourceId: 'default', slug: 'world/target' }, linkType: r.link_type });
    const world = await worldLinkContexts(engine, true, rows, edge);
    const local = await worldLinkContexts(engine, false, rows, edge);
    expect(world.map(r => r.context)).toEqual([publicText, 'public alpha…', '', '', 'manual author note', '']);
    expect(local).toEqual(rows);
    // worldLinkContexts intentionally catches read errors; direct positive calls above and here prevent false green.
    expect(await engine.readLinkContextMatches([{ i: 7, fromSourceId: 'default', fromSlug: 'world/origin',
      toSourceId: 'default', toSlug: 'world/target', linkType: 'mentions', context: publicText }])).toHaveLength(1);
    return { world, local };
  }));

async function purgeFixture(engine: BrainEngine, backend: ParityBackend, sourceId: string, visibility: string, subject: string, claim: string) {
  const factHash = createHash('sha256').update(claim).digest('hex');
  if (backend === 'rust') {
    expect(await native(engine).insertFactPurge({ sourceId, visibility, subject, factHash, requestId: null, actor: null, reason: null })).toBe(true);
  } else {
    expect((await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [claim]))[0]!.hash).toBe(factHash);
    await engine.executeRaw('INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) VALUES($1,$2,$3,$4)', [sourceId, visibility, subject, factHash]);
  }
}

parityTest('A1O1 overlay returns ordered purge, tier, private-row and hold flags plus nonempty visible chunks',
  { methods: ['readFenceOverlayRows'] }, async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'fp-other');
    const slug = 'overlay/page';
    const claims = ['purged alpha', 'purged bravo', 'visible charlie', 'visible delta', 'visible echo', 'visible foxtrot'];
    const body = renderFactsTable(claims.map((claim, i) => ({ rowNum: i + 1, claim, kind: 'fact', confidence: 1,
      visibility: 'world', notability: 'high', active: true })));
    await engine.putPage(slug, page('Overlay', body));
    for (const [source, visibility, subject, claim] of [
      ['default', 'world', '*', claims[0]!], ['default', 'world', slug, claims[1]!],
      ['default', 'world', 'overlay/unrelated', claims[3]!], ['default', 'private', '*', claims[4]!],
      ['fp-other', 'world', '*', claims[5]!],
    ]) await purgeFixture(engine, backend, source!, visibility!, subject!, claim!);
    const incoming = claims.map((claim, i) => ({ row_num: i + 1, claim, visibility: 'world', fp: null }));
    const target = { sourceId: 'default', slug };
    const rows = await engine.readFenceOverlayRows(target, incoming, { hideHeld: true });
    expect(rows.map(r => r.row_num)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rows.map(r => r.purged)).toEqual([true, true, false, false, false, false]);
    expect(rows.map(r => r.held)).toEqual([false, false, false, false, false, false]);
    expect(rows.map(r => r.narrower)).toEqual([false, false, false, false, false, false]);
    const overlay = await loadFenceChunkOverlay(engine, { ...target, compiled_truth: body }, { hideHeld: true });
    expect(overlay).toBeDefined();
    if (!overlay) throw new Error('populated purge overlay must exist');
    expect([...overlay.omit].sort()).toEqual([1, 2]);
    const chunks = await prepareMarkdownChunks({ compiled_truth: body, timeline: '' }, undefined, overlay);
    expect(chunks.length).toBeGreaterThan(0);
    const text = chunks.map(c => c.chunk_text).join('\n');
    for (const hidden of claims.slice(0, 2)) expect(text).not.toContain(hidden);
    for (const visible of claims.slice(2)) expect(text).toContain(visible);
    expect(await engine.readFenceOverlayRows(target, [], { hideHeld: true })).toEqual([]);
    expect((await engine.readFenceOverlayRows({ sourceId: 'fp-other', slug }, incoming.slice(0, 2), { hideHeld: false }))
      .map(r => ({ row_num: r.row_num, page_tier: r.page_tier, row_tier: r.row_tier, held: r.held, purged: r.purged })))
      .toEqual([1, 2].map(row_num => ({ row_num, page_tier: null, row_tier: null, held: false, purged: false })));
    // Additional populated stored facts/hold prove the positive flags, not only all-false defaults.
    const flaggedSlug = 'overlay/flags';
    const flagPage = await engine.putPage(flaggedSlug, page('Flags'));
    const fact = (claim: string, visibility: string, row_num: number) => ({ fact: claim, visibility,
      source: 'fixture', source_markdown_slug: flaggedSlug, row_num });
    if (backend === 'rust') {
      await native(engine).restorePageTrust({ pageId: flagPage.id, trustTier: 'external_untrusted', writeOrigin: null });
      // insertFact intentionally ignores fence coordinates; the existing batch writer stores them.
      const inserted = await native(engine).insertFacts({ rows: [fact('private stored claim', 'private', 7),
        fact('public stored claim', 'world', 8)], sourceId: 'default' });
      expect(inserted.inserted).toBe(2);
      await native(engine).upsertWriteGateHold({ kind: 'fact', source_id: 'default', slug: flaggedSlug,
        fingerprint: 'overlay-held', detector_version: 1, tier: 'agent_written', reason_families: [], reasons: [],
        detector_error: false, payload: {}, write_origin: null, request_id: null });
    } else {
      await engine.executeRaw("UPDATE pages SET trust_tier='external_untrusted' WHERE id=$1", [flagPage.id]);
      for (const [claim, visibility, number] of [['private stored claim', 'private', 7], ['public stored claim', 'world', 8]]) {
        await engine.executeRaw(`INSERT INTO facts(source_id,fact,visibility,source,source_markdown_slug,row_num)
          VALUES('default',$1,$2,'fixture',$3,$4)`, [claim, visibility, flaggedSlug, number]);
      }
      await engine.executeRaw(`INSERT INTO write_gate_holds(kind,source_id,slug,fingerprint,detector_version,tier,payload)
        VALUES('fact','default',$1,'overlay-held',1,'agent_written','{}'::jsonb)`, [flaggedSlug]);
    }
    const flaggedIncoming = [{ row_num: 8, claim: 'public stored claim', visibility: 'world', fp: 'overlay-held' },
      { row_num: 7, claim: 'private stored claim', visibility: 'private', fp: null },
      { row_num: 99, claim: 'missing row', visibility: 'world', fp: 'unmatched-hold' }];
    const flaggedTarget = { sourceId: 'default', slug: flaggedSlug };
    const flagged = await engine.readFenceOverlayRows(flaggedTarget, flaggedIncoming, { hideHeld: true });
    expect(flagged).toEqual([
      { row_num: 8, page_tier: 'external_untrusted', row_tier: 'unknown', row_flagged: false, purged: false, held: true, narrower: false },
      { row_num: 7, page_tier: 'external_untrusted', row_tier: 'unknown', row_flagged: false, purged: false, held: false, narrower: true },
      { row_num: 99, page_tier: 'external_untrusted', row_tier: null, row_flagged: null, purged: false, held: false, narrower: false },
    ]);
    expect((await engine.readFenceOverlayRows(flaggedTarget, flaggedIncoming, { hideHeld: false })).map(r => r.narrower)).toEqual([false, false, false]);
    expect((await engine.readFenceOverlayRows({ sourceId: 'fp-other', slug: flaggedSlug }, flaggedIncoming, { hideHeld: true }))
      .every(r => r.page_tier === null && r.row_tier === null && !r.held && !r.narrower)).toBe(true);
    return { rows, flagged, omit: [...overlay.omit].sort(), visible: claims.slice(2).map(c => text.includes(c)) };
  }));
