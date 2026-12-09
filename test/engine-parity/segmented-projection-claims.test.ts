/**
 * BrainEngine parity — the segmented projector's and the segmented import's typed members (part 5b-06).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: claimSegmentedProjection, renewSegmentedProjectionClaim and releaseSegmentedProjectionClaim take, hold,
 *    lose and give back a page's queued projection job alike (claimed / held / absent; a renew of a claim another build
 *    took over answers false; a release puts the job back so the next claim takes it). readSegmentedProjectionPage
 *    answers the live segmented page and null for an inline, deleted, missing or other-source page.
 *    retireStaleSegmentChunks deletes, at most `maxRows` at a time, exactly the chunk rows the live generation does not
 *    hold (a closed occurrence's rows, an older duplicate of a live occurrence) and keeps every live row.
 *    lockBodyStagingState answers a staging's state, or null for an unknown staging. readManifestSeqAt answers the seq of
 *    the live manifest row holding a byte offset at a generation, ignoring staged rows. readChunkInputHashes answers every
 *    stored chunk row of a page with its recorded embedding input hash.
 *  - Regression: an engine that answers one of these differently lets two builds project one page at once, leaves stale
 *    chunk rows searchable or deletes live ones, flips a create whose staging is gone, splices at the wrong segment, or
 *    re-embeds (or fails to re-embed) chunks after a contextual mode change.
 *  - Seam: none. Real engines, typed members only. Ids and revisions are generated per arm, so observables map them to
 *    ordinals or to their shape.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SegmentTextInput } from '../../src/core/page-body/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const ONE = segmentText('# Intro\nfirst segment about quillwort\n');
const TWO = segmentText('## Middle\nsecond segment about heron\n');
const THREE = segmentText('## End\nthird segment about ibex\n');
const FOUR = segmentText('## Inserted\nfourth segment about marmot\n');
const TWO_AGAIN = 'second segment about heron, chunked again';
const textOf = (t: SegmentTextInput) => new TextDecoder().decode(t.body);
const SLUG = 'notes/big';
const REF = { sourceId: 'default', slug: SLUG };
const claimOf = (n: number) => `segmented_projecting:00000000-0000-4000-8000-00000000000${n}`;

/** Publish ONE, TWO, THREE (one chunk each) as generation 1 of `slug`; occurrence ordinals 0..2, a fourth is spare. */
async function publish(engine: BrainEngine, slug = SLUG, sourceId = 'default', texts: SegmentTextInput[] = [ONE, TWO, THREE]) {
  const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta('Big page'), { sourceId });
  const occ = await engine.allocateBodyOccurrenceIds(4);
  const staging = stagingInput({ slug, pageId, mode: 'create', sourceId });
  await engine.openBodyStaging(staging);
  await engine.stageSegmentTexts(sourceId, texts, { stagingId: staging.id });
  let byteStart = 0;
  await engine.stageManifestRows(texts.map((text, seq) => {
    const row = manifestRow({ pageId, occurrenceId: occ[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id, sourceId });
    byteStart += text.body.byteLength;
    return row;
  }));
  await engine.stageSegmentChunks(pageId, 1, texts.map((text, i) => chunk(occ[i]!, 0, textOf(text))));
  await engine.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
  await engine.setBodyStagingState(staging.id, 'committed');
  return { pageId, occ, stagingId: staging.id };
}

/**
 * Stage generation 2 (ONE, FOUR new, TWO moved and chunked again; THREE leaves) and, unless `flip` is false, flip it
 * without retiring any chunk row: THREE's row and TWO's generation-1 row stay behind as stale rows.
 */
async function replace(engine: BrainEngine, pageId: number, occ: readonly number[], flip = true) {
  const staging = stagingInput({ slug: SLUG, pageId, mode: 'replace', baseGeneration: 1 });
  await engine.openBodyStaging(staging);
  await engine.stageSegmentTexts('default', [FOUR], { stagingId: staging.id });
  await engine.stageManifestRows([
    manifestRow({ pageId, occurrenceId: occ[3]!, genFrom: 2, seq: 1, text: FOUR, byteStart: ONE.body.byteLength, stagingId: staging.id }),
    manifestRow({ pageId, occurrenceId: occ[1]!, genFrom: 2, seq: 2, text: TWO, byteStart: ONE.body.byteLength + FOUR.body.byteLength, stagingId: staging.id }),
  ]);
  await engine.stageSegmentChunks(pageId, 2, [chunk(occ[3]!, 0, textOf(FOUR)), chunk(occ[1]!, 0, TWO_AGAIN)]);
  if (!flip) return staging.id;
  await engine.flipBodyGeneration(flipInput(pageId, 1, staging.id, [ONE, FOUR, TWO], { closeOccurrences: [occ[1]!, occ[2]!] }));
  await engine.setBodyStagingState(staging.id, 'committed');
  return staging.id;
}

const chunkTexts = async (engine: BrainEngine) =>
  (await engine.getChunks(SLUG, { sourceId: 'default', includeUnsealed: true })).map(c => c.chunk_text).sort();

describe('engine parity: segmented projection claims and segmented import members', () => {
  parityTest('claimSegmentedProjection, renewSegmentedProjectionClaim and releaseSegmentedProjectionClaim take, hold, lose and give back a queued job alike', {
    methods: ['claimSegmentedProjection', 'renewSegmentedProjectionClaim', 'releaseSegmentedProjectionClaim', 'createSegmentedPageShell'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'acme-b');
    await publish(engine);
    const claim = (n: number, ref = REF) => engine.claimSegmentedProjection(ref, claimOf(n));
    const renew = (n: number, ref = REF) => engine.renewSegmentedProjectionClaim(ref, claimOf(n));
    const release = (n: number, ref = REF) => engine.releaseSegmentedProjectionClaim(ref, claimOf(n));
    const out: Record<string, unknown> = {};
    out.first = await claim(1);
    out.second = await claim(2);
    out.renewHolder = await renew(1);
    out.renewOther = await renew(2);
    await release(2);
    out.afterReleaseOfOther = await claim(3);
    await release(1);
    out.afterRelease = await claim(3);
    out.renewTakenOver = await renew(1);
    out.renewNewHolder = await renew(3);
    out.inTransaction = await engine.transaction(async tx => ({ renew: await tx.renewSegmentedProjectionClaim(REF, claimOf(3)),
      claim: await tx.claimSegmentedProjection(REF, claimOf(4)) }));
    out.missingPage = await claim(5, { sourceId: 'default', slug: 'notes/none' });
    out.missingSource = await claim(5, { sourceId: 'no-such-source', slug: SLUG });
    out.otherSource = await claim(5, { sourceId: 'acme-b', slug: SLUG });
    out.renewMissing = await renew(5, { sourceId: 'default', slug: 'notes/none' });
    await release(5, { sourceId: 'default', slug: 'notes/none' });
    expect(out).toMatchObject({ first: 'claimed', second: 'held', renewHolder: true, renewOther: false, afterReleaseOfOther: 'held',
      afterRelease: 'claimed', renewTakenOver: false, renewNewHolder: true, missingPage: 'absent', missingSource: 'absent' });
    return out;
  });

  parityTest('renewSegmentedProjectionClaim refuses a non-holder on a populated queued page', {
    methods: ['renewSegmentedProjectionClaim'], timeout: 60_000,
  }, async (engine) => {
    await publish(engine);
    const result = await engine.renewSegmentedProjectionClaim(REF, claimOf(8));
    expect(result).toBe(false);
    return result;
  });

  parityTest('releaseSegmentedProjectionClaim leaves a populated queue ready for the next claimant', {
    methods: ['releaseSegmentedProjectionClaim', 'claimSegmentedProjection'], timeout: 60_000,
  }, async (engine) => {
    await publish(engine);
    await engine.releaseSegmentedProjectionClaim(REF, claimOf(8));
    const result = await engine.claimSegmentedProjection(REF, claimOf(9));
    expect(result).toBe('claimed');
    return result;
  });

  parityTest('a large segmented import keeps generation and staging reads under the page lock', {
    methods: ['readSegmentedProjectionPage', 'lockBodyStagingState', 'readManifestSeqAt', 'retireStaleSegmentChunks'], timeout: 60_000,
  }, async (engine) => {
    const texts = ['quillwort', 'heron', 'ibex'].map(label => segmentText(`${label} synthetic text.\n`.repeat(20_000)));
    const { pageId, occ, stagingId } = await publish(engine, SLUG, 'default', texts);
    const result = await engine.transaction(async tx => {
      await tx.lockPageKeys([REF]);
      const page = await tx.readSegmentedProjectionPage('default', SLUG);
      return {
        generation: Number(page?.body_generation), bytes: Number(page?.body_bytes),
        staging: await tx.lockBodyStagingState(stagingId),
        middle: await tx.readManifestSeqAt(pageId, 1, texts[0]!.body.byteLength),
        retired: await tx.retireStaleSegmentChunks(pageId, 1, occ.slice(0, 3), 10),
      };
    });
    expect(result.bytes).toBeGreaterThan(1_000_000);
    expect(result).toMatchObject({ generation: 1, staging: 'committed', middle: 1, retired: 0 });
    return result;
  });

  parityTest('readSegmentedProjectionPage answers the live segmented page and null for inline, deleted, missing and other-source pages', {
    methods: ['readSegmentedProjectionPage', 'createSegmentedPageShell', 'putPage', 'softDeletePage'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'acme-b');
    const { pageId } = await publish(engine);
    await publish(engine, 'notes/gone');
    await engine.softDeletePage('notes/gone', { sourceId: 'default' });
    await engine.putPage('notes/inline', { type: 'note', title: 'Inline', compiled_truth: 'Inline body.', timeline: '', frontmatter: {} } as never);
    const page = await engine.readSegmentedProjectionPage('default', SLUG);
    const shape = page && {
      ...page, id: Number(page.id) === pageId, body_generation: Number(page.body_generation), body_bytes: Number(page.body_bytes),
      knowledge_revision: typeof page.knowledge_revision === 'string' && page.knowledge_revision.length > 0,
      text_projection_revision: page.text_projection_revision === null ? null : typeof page.text_projection_revision,
    };
    expect(shape?.body_bytes).toBe(ONE.body.byteLength + TWO.body.byteLength + THREE.body.byteLength);
    return {
      page: shape,
      deleted: await engine.readSegmentedProjectionPage('default', 'notes/gone'),
      inline: await engine.readSegmentedProjectionPage('default', 'notes/inline'),
      missing: await engine.readSegmentedProjectionPage('default', 'notes/none'),
      otherSource: await engine.readSegmentedProjectionPage('acme-b', SLUG),
      inTransaction: (await engine.transaction(tx => tx.readSegmentedProjectionPage('default', SLUG)))?.title ?? null,
    };
  });

  parityTest('retireStaleSegmentChunks deletes only the rows the live generation does not hold, maxRows at a time', {
    methods: ['retireStaleSegmentChunks', 'flipBodyGeneration', 'stageSegmentChunks', 'getChunks'],
  }, async (engine) => {
    const { pageId, occ } = await publish(engine);
    await replace(engine, pageId, occ);
    const live = [occ[0]!, occ[3]!, occ[1]!];
    const out: Record<string, unknown> = { before: await chunkTexts(engine) };
    out.unknownPage = await engine.retireStaleSegmentChunks(987654, 2, live, 10);
    out.noRows = await engine.retireStaleSegmentChunks(pageId, 2, live, 0);
    out.firstBatch = await engine.retireStaleSegmentChunks(pageId, 2, live, 1);
    out.afterFirst = await chunkTexts(engine);
    out.secondBatch = await engine.transaction(async tx => {
      await tx.lockPageKeys([REF]);
      return tx.retireStaleSegmentChunks(pageId, 2, live, 10);
    });
    out.afterSecond = await chunkTexts(engine);
    out.nothingLeft = await engine.retireStaleSegmentChunks(pageId, 2, live, 10);
    expect(out).toMatchObject({ unknownPage: 0, noRows: 0, firstBatch: 1, secondBatch: 1, nothingLeft: 0,
      afterSecond: [textOf(FOUR), textOf(ONE), TWO_AGAIN].sort() });
    return out;
  });

  parityTest('lockBodyStagingState answers a staging\'s state through its life and null for an unknown staging', {
    methods: ['lockBodyStagingState', 'openBodyStaging', 'setBodyStagingState'],
  }, async (engine) => {
    const { pageId, occ, stagingId } = await publish(engine);
    const staged = await replace(engine, pageId, occ, false);
    const out = {
      committed: await engine.lockBodyStagingState(stagingId),
      open: await engine.transaction(tx => tx.lockBodyStagingState(staged)),
      unknown: await engine.lockBodyStagingState('00000000-0000-4000-8000-000000000999'),
      aborted: await engine.transaction(async tx => {
        await tx.setBodyStagingState(staged, 'aborted');
        return tx.lockBodyStagingState(staged);
      }),
    };
    expect(out).toEqual({ committed: 'committed', open: 'open', unknown: null, aborted: 'aborted' });
    return out;
  });

  parityTest('readManifestSeqAt answers the live row holding a byte offset at a generation and ignores staged rows', {
    methods: ['readManifestSeqAt', 'stageManifestRows', 'flipBodyGeneration'],
  }, async (engine) => {
    const { pageId, occ } = await publish(engine);
    const one = ONE.body.byteLength;
    const two = TWO.body.byteLength;
    const at = (generation: number, offsets: number[]) => Promise.all(offsets.map(p => engine.readManifestSeqAt(pageId, generation, p)));
    const offsets = [0, one - 1, one, one + two - 1, one + two, one + two + 1000];
    const out: Record<string, unknown> = { gen1: await at(1, offsets) };
    await replace(engine, pageId, occ, false);
    out.gen1WithStaged = await at(1, offsets);
    out.gen2Unflipped = await at(2, offsets);
    out.gen0 = await at(0, [0]);
    out.unknownPage = await engine.readManifestSeqAt(987654, 1, 0);
    expect(out.gen1).toEqual([0, 0, 1, 1, 2, 2]);
    return out;
  });

  parityTest('readChunkInputHashes answers every stored chunk row of a page with its recorded input hash', {
    methods: ['readChunkInputHashes', 'upsertChunks', 'putPage'],
  }, async (engine) => {
    const { pageId } = await publish(engine);
    const inline = await engine.putPage('notes/inline', { type: 'note', title: 'Inline', compiled_truth: 'Inline body.', timeline: '', frontmatter: {} } as never);
    const vec = new Float32Array(1536);
    vec[3] = 1;
    await engine.upsertChunks('notes/inline', [
      { chunk_index: 0, chunk_text: 'Inline chunk with a vector.', chunk_source: 'compiled_truth', embedding: vec, embedding_input_hash: 'input-hash-a', model: 'text-embedding-3-large' },
      { chunk_index: 1, chunk_text: 'Inline chunk without one.', chunk_source: 'compiled_truth' },
    ]);
    const read = async (id: number) => {
      const rows = await engine.readChunkInputHashes(id);
      const ids = rows.map(r => Number(r.id)).sort((a, b) => a - b);
      return rows.map(r => ({ ordinal: ids.indexOf(Number(r.id)), hash: r.embedding_input_hash })).sort((a, b) => a.ordinal - b.ordinal);
    };
    const out = {
      segmented: await read(pageId),
      inline: await read(inline.id),
      unknown: await read(987654),
      inTransaction: (await engine.transaction(tx => tx.readChunkInputHashes(inline.id))).length,
    };
    expect(out).toMatchObject({ inline: [{ ordinal: 0, hash: 'input-hash-a' }, { ordinal: 1, hash: null }], unknown: [], inTransaction: 2 });
    expect(out.segmented).toHaveLength(3);
    return out;
  });
});
