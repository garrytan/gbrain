/**
 * BrainEngine parity — segmented page bodies (Wave B storage: segment texts,
 * manifest generations, stagings, the generation flip, GC sweep and
 * per-segment derivation watermarks).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: building, replacing and sweeping a segmented page gives the
 *    same manifest, texts, chunks, refusals and sweep counts on every engine
 *    arm (PGLite always; Postgres with DATABASE_URL; Rust later through
 *    test/engine-parity/harness.ts).
 *  - Regression: an engine that publishes a different live generation,
 *    accepts a stale flip, keeps or drops the wrong rows in a sweep, or
 *    loses a derivation watermark: large-page reads and incremental
 *    pipelines then disagree between engines.
 *  - Why existing coverage misses it: test/large-pages/segment-gc.test.ts and
 *    test/e2e/segment-gc-parity.test.ts run the same cases per engine but
 *    never compare the two engines' observables; the e2e arm skips without
 *    Postgres.
 *  - Seam: none. Real engines, typed methods only (no executeRaw: D18).
 *    Occurrence and page ids come from sequences that a reset does not
 *    rewind on Postgres, so observables map them to ordinals.
 */
import { describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { STAGE_BATCH_BYTES } from '../../src/core/page-body/limits.ts';
import type { ManifestRow, ManifestRowInput, SegmentTextInput } from '../../src/core/page-body/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { chunk, flipInput, hexOf, manifestRow, pageMeta, segmentText, sha256, stagingInput } from '../helpers/page-body-fixtures.ts';
import { parityArms, sorted, type ParityContext, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** File-backed PGLite is essential: reconnect on the harness's in-memory arm is a no-op. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-json-reopen-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    // Postgres shares the already initialized arm schema; its per-case reset removes config rows.
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const ONE = segmentText('# Intro\nfirst segment of the page\n');
const TWO = segmentText('## Middle\nsecond segment, kept across the replace\n');
const THREE = segmentText('## End\nthird segment, retired by the replace\n');
const FOUR = segmentText('## New end\nfourth segment, added by the replace\n');

/** Manifest rows with ids mapped to ordinals of `occurrences` and bytes to hex. */
function manifestView(rows: readonly ManifestRow[], occurrences: readonly number[]) {
  return rows.map((r) => ({
    occurrence: occurrences.indexOf(Number(r.occurrenceId)),
    genFrom: Number(r.genFrom),
    genTo: r.genTo === null ? null : Number(r.genTo),
    seq: Number(r.seq),
    region: r.region,
    sha256: hexOf(r.sha256),
    byteStart: Number(r.byteStart),
    byteLen: Number(r.byteLen),
    cutKind: r.cutKind,
    entryState: r.entryState,
    outline: r.outline,
    dateMin: r.dateMin,
    dateMax: r.dateMax,
    staged: r.stagingId !== null,
  }));
}

/** Stage `texts` (in order) as a generation of `pageId` inside one transaction; returns the staging id. */
async function stage(engine: BrainEngine, input: { pageId: number; slug: string; genFrom: number; texts: readonly SegmentTextInput[];
  occurrences: readonly number[]; chunks?: boolean }) {
  const staging = stagingInput({ slug: input.slug, pageId: input.pageId, mode: input.genFrom === 1 ? 'create' : 'replace' });
  const inserted = await engine.transaction(async (tx) => {
    await tx.openBodyStaging(staging);
    const { inserted: n } = await tx.stageSegmentTexts('default', input.texts, { stagingId: staging.id });
    let byteStart = 0;
    await tx.stageManifestRows(input.texts.map((text, seq) => {
      const row = manifestRow({ pageId: input.pageId, occurrenceId: input.occurrences[seq]!, genFrom: input.genFrom, seq, text, byteStart, stagingId: staging.id });
      byteStart += text.body.byteLength;
      return row;
    }));
    if (input.chunks) {
      const indexes = await tx.stageSegmentChunks(input.pageId, input.genFrom,
        input.texts.map((text, i) => chunk(input.occurrences[i]!, 0, new TextDecoder().decode(text.body))));
      expect(indexes.length).toBe(input.texts.length);
    }
    return n;
  });
  return { stagingId: staging.id, inserted };
}

/** Publish ONE, TWO, THREE as generation 1 of `notes/big`. */
async function publish(engine: BrainEngine, opts: { chunks?: boolean } = {}) {
  const { id: pageId } = await engine.createSegmentedPageShell('notes/big', pageMeta('Big page'), { sourceId: 'default' });
  const occurrences = await engine.allocateBodyOccurrenceIds(3);
  const texts = [ONE, TWO, THREE];
  const { stagingId, inserted } = await stage(engine, { pageId, slug: 'notes/big', genFrom: 1, texts, occurrences, chunks: opts.chunks });
  const flip = await engine.transaction(async (tx) => {
    const result = await tx.flipBodyGeneration(flipInput(pageId, 0, stagingId, texts));
    await tx.setBodyStagingState(stagingId, 'committed');
    return result;
  });
  return { pageId, occurrences, inserted, flip };
}

describe('engine parity: segmented page bodies', () => {
  for (const value of [123456789.12345679, 29149138723805094000]) {
    parityTest(`ordinary float survives a store reopen: ${value}`,
      { methods: ['putPage', 'getPage', 'reconnect', 'connect', 'disconnect'] }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
        await engine.putPage('notes/float-reopen', { type: 'note', title: 'Float reopen', compiled_truth: 'float', timeline: '', frontmatter: { value } });
        const before = JSON.stringify((await engine.getPage('notes/float-reopen'))!.frontmatter);
        await engine.reconnect();
        const after = JSON.stringify((await engine.getPage('notes/float-reopen'))!.frontmatter);
        return { before, after };
      }));
  }

  for (const [label, frontmatter] of [
    ['string-max', { note: '$serde_json::private::RawValue', max: Number.MAX_VALUE }],
    ['key-max', { '$serde_json::private::RawValue': '0', max: Number.MAX_VALUE }],
    ['string-fractions', { note: '$serde_json::private::RawValue', wide: 29149138723805094000, fraction: 123456789.12345679 }],
  ] as const) {
    parityTest(`reserved-name frontmatter floats survive segmented shell ${label}`,
      { methods: ['createSegmentedPageShell', 'getPage'] }, async (engine) => {
        const slug = `notes/reserved-float-shell-${label}`;
        await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved float'), frontmatter }, { sourceId: 'default' });
        return JSON.stringify((await engine.getPage(slug))!.frontmatter);
      });
    parityTest(`reserved-name frontmatter floats survive segmented flip ${label}`,
      { methods: ['createSegmentedPageShell', 'getPage', 'allocateBodyOccurrenceIds', 'openBodyStaging',
        'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState'] }, async (engine) => {
        const slug = `notes/reserved-float-flip-${label}`;
        const meta = { ...pageMeta('Reserved float'), frontmatter };
        const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(), { sourceId: 'default' });
        const occurrences = await engine.allocateBodyOccurrenceIds(1);
        const { stagingId } = await stageApart(engine, { slug, pageId, genFrom: 1, texts: [ONE], occurrences });
        await engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, [ONE], { meta }));
        await engine.setBodyStagingState(stagingId, 'committed');
        return JSON.stringify((await engine.getPage(slug))!.frontmatter);
      });
  }

  // Round 2: a nested reserved key beside a float must survive a later save of the page record.
  const NESTED_RESERVED = { '$serde_json::private::RawValue': '0' };
  parityTest('a nested reserved key beside the largest float survives sealing a segmented shell',
    { methods: ['createSegmentedPageShell', 'getPage', 'sealSegmentedPage'] }, async (engine) => {
      const slug = 'notes/r2-reserved-seal';
      const frontmatter = { data: NESTED_RESERVED, max: Number.MAX_VALUE };
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved seal'), frontmatter }, { sourceId: 'default' });
      const shell = (await engine.getPage(slug))!.frontmatter;
      expect(shell).toEqual(frontmatter);
      await engine.sealSegmentedPage(pageId);
      const sealed = (await engine.getPage(slug))!.frontmatter;
      expect(sealed).toEqual(frontmatter);
      return { shell: JSON.stringify(shell), sealed: JSON.stringify(sealed) };
    });
  parityTest('a nested reserved key beside the largest float survives a flip and then a tag change',
    { methods: ['createSegmentedPageShell', 'getPage', 'allocateBodyOccurrenceIds', 'openBodyStaging',
      'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'addTag'] }, async (engine) => {
      const slug = 'notes/r2-reserved-flip-tag';
      const frontmatter = { data: NESTED_RESERVED, max: Number.MAX_VALUE };
      const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(), { sourceId: 'default' });
      const occurrences = await engine.allocateBodyOccurrenceIds(1);
      const { stagingId } = await stageApart(engine, { slug, pageId, genFrom: 1, texts: [ONE], occurrences });
      await engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, [ONE], { meta: { ...pageMeta('Reserved flip'), frontmatter } }));
      await engine.setBodyStagingState(stagingId, 'committed');
      const flipped = (await engine.getPage(slug))!.frontmatter;
      expect(flipped).toEqual(frontmatter);
      await engine.addTag(slug, 'r2-probe');
      const tagged = (await engine.getPage(slug))!.frontmatter;
      expect(tagged).toEqual(frontmatter);
      return { flipped: JSON.stringify(flipped), tagged: JSON.stringify(tagged) };
    });
  parityTest('a nested reserved key beside a wide float keeps the float bits after sealing',
    { methods: ['createSegmentedPageShell', 'getPage', 'sealSegmentedPage'] }, async (engine) => {
      const slug = 'notes/r2-reserved-wide-seal';
      const x = 5.838770264591312e71;
      const frontmatter = { data: NESTED_RESERVED, x };
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved wide'), frontmatter }, { sourceId: 'default' });
      await engine.sealSegmentedPage(pageId);
      const sealed = (await engine.getPage(slug))!.frontmatter as { data: unknown; x: unknown };
      expect(sealed.data).toEqual(NESTED_RESERVED);
      expect(Object.is(sealed.x, x)).toBe(true);
      return JSON.stringify(sealed);
    });
  // Round 2 case-4 variant: 1e21 is a number serde writes as "1e21" and Postgres as
  // 1000000000000000000000, so a Rust reread of the stored record runs on every build.
  const SERDE_SPELLED = { data: NESTED_RESERVED, big: 1e21 };
  parityTest('a nested reserved key beside a serde-spelled float reads back byte-identical after sealing',
    { methods: ['createSegmentedPageShell', 'getPage', 'sealSegmentedPage'] }, async (engine) => {
      const slug = 'notes/r2-reserved-serde-seal';
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved serde seal'), frontmatter: SERDE_SPELLED }, { sourceId: 'default' });
      const shell = JSON.stringify((await engine.getPage(slug))!.frontmatter);
      await engine.sealSegmentedPage(pageId);
      const sealed = (await engine.getPage(slug))!.frontmatter;
      expect(sealed).toEqual(SERDE_SPELLED);
      expect(JSON.stringify(sealed)).toBe(shell);
      return { shell, sealed: JSON.stringify(sealed) };
    });
  parityTest('a nested reserved key beside a serde-spelled float reads back byte-identical after sealing and a tag change',
    { methods: ['createSegmentedPageShell', 'getPage', 'sealSegmentedPage', 'addTag'] }, async (engine) => {
      const slug = 'notes/r2-reserved-serde-tag';
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved serde tag'), frontmatter: SERDE_SPELLED }, { sourceId: 'default' });
      const before = JSON.stringify((await engine.getPage(slug))!.frontmatter);
      await engine.sealSegmentedPage(pageId);
      await engine.addTag(slug, 'r2-probe');
      const tagged = (await engine.getPage(slug))!.frontmatter;
      expect(tagged).toEqual(SERDE_SPELLED);
      expect(JSON.stringify(tagged)).toBe(before);
      return { before, tagged: JSON.stringify(tagged) };
    });

  parityTest(
    'a segmented page publishes generation 1 from staged texts and manifest rows',
    { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
      'flipBodyGeneration', 'setBodyStagingState', 'readManifest', 'readSegmentTexts', 'transaction'] },
    async (engine) => {
      const shellOnly = await engine.createSegmentedPageShell('notes/shell', pageMeta('Shell'), { sourceId: 'default' });
      const shellManifest = await engine.readManifest(shellOnly.id);
      const { pageId, occurrences, inserted, flip } = await publish(engine);
      const ids = new Set(occurrences);
      expect(ids.size).toBe(3);
      const live = manifestView(await engine.readManifest(pageId), occurrences);
      expect(live.map((r) => r.occurrence)).toEqual([0, 1, 2]);
      expect(live.every((r) => r.genTo === null && !r.staged)).toBe(true);
      const tail = manifestView(await engine.readManifest(pageId, { lastN: 1 }), occurrences);
      const gen1 = manifestView(await engine.readManifest(pageId, { generation: 1 }), occurrences);
      const timeline = await engine.readManifest(pageId, { region: 'timeline' });
      const texts = await engine.readSegmentTexts('default', [ONE.sha256, THREE.sha256, sha256('absent')]);
      expect(sorted([...texts.keys()])).toEqual(sorted([hexOf(ONE.sha256), hexOf(THREE.sha256)]));
      expect(new TextDecoder().decode(texts.get(hexOf(ONE.sha256))!)).toBe('# Intro\nfirst segment of the page\n');
      const again = await engine.stageSegmentTexts('default', [ONE, FOUR]);
      expect(again.inserted).toBe(1);
      const otherSource = await engine.readSegmentTexts('no-such-source', [ONE.sha256]);
      const page = await engine.getPage('notes/big');
      return {
        shellManifest: shellManifest.length,
        inserted,
        flip,
        live,
        tail,
        gen1Matches: JSON.stringify(gen1) === JSON.stringify(live),
        timeline: timeline.length,
        texts: sorted([...texts].map(([k, v]) => `${k}:${v.byteLength}`)),
        again,
        otherSource: otherSource.size,
        page: page ? { slug: page.slug, title: page.title, type: page.type } : null,
      };
    },
  );

  parityTest(
    'a replace flips to generation 2, closes retired rows and refuses a stale generation',
    { methods: ['flipBodyGeneration', 'readManifest', 'stageSegmentChunks', 'getChunks'] },
    async (engine) => {
      const { pageId, occurrences } = await publish(engine, { chunks: true });
      const chunksBefore = (await engine.getChunks('notes/big')).map((c) => c.chunk_text);
      const [newOcc] = await engine.allocateBodyOccurrenceIds(1);
      const all = [...occurrences, newOcc!];
      // Keep ONE and TWO (same occurrences, same offsets), retire THREE, add FOUR.
      const staging = stagingInput({ slug: 'notes/big', pageId, mode: 'replace', baseGeneration: 1 });
      await engine.transaction(async (tx) => {
        await tx.openBodyStaging(staging);
        await tx.stageSegmentTexts('default', [FOUR]);
        await tx.stageManifestRows([manifestRow({ pageId, occurrenceId: newOcc!, genFrom: 2, seq: 2, text: FOUR,
          byteStart: ONE.body.byteLength + TWO.body.byteLength, stagingId: staging.id })]);
        await tx.stageSegmentChunks(pageId, 2, [chunk(newOcc!, 0, new TextDecoder().decode(FOUR.body))]);
      });
      let stale: string | null = null;
      try {
        await engine.transaction((tx) => tx.flipBodyGeneration(flipInput(pageId, 0, staging.id, [ONE, TWO, FOUR])));
      } catch (error) {
        stale = (error as { code?: string }).code ?? (error instanceof Error ? error.constructor.name : 'threw');
      }
      expect(stale).not.toBeNull();
      const flip = await engine.transaction(async (tx) => {
        const result = await tx.flipBodyGeneration(flipInput(pageId, 1, staging.id, [ONE, TWO, FOUR],
          { closeOccurrences: [occurrences[2]!], retireChunkOccurrences: [occurrences[2]!] }));
        await tx.setBodyStagingState(staging.id, 'committed');
        return result;
      });
      const live = manifestView(await engine.readManifest(pageId), all);
      expect(live.map((r) => r.occurrence)).toEqual([0, 1, 3]);
      const gen1 = manifestView(await engine.readManifest(pageId, { generation: 1 }), all);
      const chunksAfter = sorted((await engine.getChunks('notes/big')).map((c) => c.chunk_text));
      return { chunksBefore: sorted(chunksBefore), stale, flip, live, gen1, chunksAfter };
    },
  );

  parityTest(
    'sweepSegments deletes closed rows and unreferenced texts and expires stale stagings',
    { methods: ['sweepSegments', 'readSegmentTexts', 'openBodyStaging', 'readManifest'] },
    async (engine) => {
      const { pageId, occurrences } = await publish(engine);
      const orphan = segmentText('orphan text no manifest row references\n');
      await engine.stageSegmentTexts('default', [orphan]);
      const inGrace = await engine.sweepSegments({ sourceId: 'default' });
      const graceKept = (await engine.readSegmentTexts('default', [orphan.sha256])).size;
      const swept = await engine.sweepSegments({ sourceId: 'default', graceMs: 0 });
      const orphanGone = (await engine.readSegmentTexts('default', [orphan.sha256])).size;
      const liveKept = (await engine.readSegmentTexts('default', [ONE.sha256, TWO.sha256, THREE.sha256])).size;
      // An open staging past its deadlines expires; its staged rows go with it.
      const [occ] = await engine.allocateBodyOccurrenceIds(1);
      const staging = stagingInput({ slug: 'notes/big', pageId, mode: 'replace', baseGeneration: 1 });
      await engine.openBodyStaging(staging);
      await engine.stageSegmentTexts('default', [FOUR], { stagingId: staging.id });
      await engine.stageManifestRows([manifestRow({ pageId, occurrenceId: occ!, genFrom: 2, seq: 3, text: FOUR, byteStart: 999, stagingId: staging.id })]);
      const stagedBefore = (await engine.readManifest(pageId, { stagingId: staging.id })).length;
      const notExpired = await engine.sweepSegments({ sourceId: 'default', expireStagings: true });
      const expired = await engine.sweepSegments({ sourceId: 'default', expireStagings: true, now: new Date(Date.now() + 30 * 86_400_000) });
      const stagedAfter = (await engine.readManifest(pageId, { stagingId: staging.id })).length;
      const live = manifestView(await engine.readManifest(pageId), occurrences).map((r) => r.occurrence);
      return { inGrace, graceKept, swept, orphanGone, liveKept, stagedBefore, notExpired, expired, stagedAfter, live };
    },
  );

  parityTest(
    'segment derivations upsert by (page, kind, occurrence), read in order and retire dead occurrences',
    { methods: ['upsertSegmentDerivations', 'readSegmentDerivations', 'retireSegmentDerivations'] },
    async (engine) => {
      const { pageId, occurrences } = await publish(engine);
      const row = (kind: 'links' | 'timeline', i: number, state: 'done' | 'failed', output: unknown) => ({
        pageId, kind, occurrenceId: occurrences[i]!, version: 1, segmentSha256: sha256(`seg:${i}`), contextHash: sha256(`ctx:${kind}`),
        state, output, receipt: { n: i },
      });
      await engine.upsertSegmentDerivations([row('links', 0, 'done', ['a']), row('links', 1, 'failed', []), row('links', 2, 'done', ['c']),
        row('timeline', 0, 'done', { dates: 1 })]);
      await engine.upsertSegmentDerivations([{ ...row('links', 1, 'done', ['b']), version: 2 }]);
      const view = (rows: Awaited<ReturnType<BrainEngine['readSegmentDerivations']>>) => rows.map((r) => ({
        kind: r.kind, occurrence: occurrences.indexOf(Number(r.occurrenceId)), version: Number(r.version), state: r.state,
        output: r.output, receipt: r.receipt, sha: hexOf(r.segmentSha256), ctx: hexOf(r.contextHash), stamped: typeof r.createdAt === 'string' && typeof r.updatedAt === 'string',
      }));
      const all = view(await engine.readSegmentDerivations(pageId));
      const links = view(await engine.readSegmentDerivations(pageId, { kind: 'links', occurrenceIds: [occurrences[1]!] }));
      expect(links).toHaveLength(1);
      expect(links[0]).toMatchObject({ version: 2, state: 'done', output: ['b'] });
      const retiredLinks = await engine.retireSegmentDerivations(pageId, [occurrences[0]!], { kind: 'links' });
      expect(retiredLinks).toBe(2);
      const retiredAll = await engine.retireSegmentDerivations(pageId, []);
      const left = view(await engine.readSegmentDerivations(pageId));
      return { all, links, retiredLinks, retiredAll, left };
    },
  );
});

// Cases below run each step as its own call, so the Rust arm (no transactions yet) serves them.
import { bodyColumns } from '../helpers/page-body-fixtures.ts';
import { pick } from './harness.ts';

/** What a call threw, by code and message, so the arms compare the refusal a caller branches on. */
async function thrown(run: () => Promise<unknown>): Promise<{ code: string | null; message: string } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { code: typeof code === 'string' ? code : null, message: error instanceof Error ? error.message : String(error) };
  }
}

/** True when the call threw: for refusals whose codes are the database's own (a foreign key, a unique key). */
const refuses = (run: () => Promise<unknown>) => run().then(() => false, () => true);

/** Stage `texts` as rows of a new staging at `genFrom` with separate calls (no outer transaction). */
async function stageApart(engine: BrainEngine, input: { pageId: number; slug: string; genFrom: number; texts: readonly SegmentTextInput[];
  occurrences: readonly number[]; firstSeq?: number; byteStart?: number }) {
  const staging = stagingInput({ slug: input.slug, pageId: input.pageId, mode: input.genFrom === 1 ? 'create' : 'replace',
    baseGeneration: input.genFrom === 1 ? null : input.genFrom - 1 });
  await engine.openBodyStaging(staging);
  const { inserted } = await engine.stageSegmentTexts('default', input.texts, { stagingId: staging.id });
  let byteStart = input.byteStart ?? 0;
  await engine.stageManifestRows(input.texts.map((text, i) => {
    const row = manifestRow({ pageId: input.pageId, occurrenceId: input.occurrences[i]!, genFrom: input.genFrom, seq: (input.firstSeq ?? 0) + i,
      text, byteStart, stagingId: staging.id });
    byteStart += text.body.byteLength;
    return row;
  }));
  return { stagingId: staging.id, inserted };
}

/** Shell plus generation 1 (ONE, TWO, THREE) of `slug`, each step its own call. */
async function publishApart(engine: BrainEngine, slug: string) {
  const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta('Apart page'), { sourceId: 'default' });
  const occurrences = await engine.allocateBodyOccurrenceIds(3);
  const texts = [ONE, TWO, THREE];
  const { stagingId, inserted } = await stageApart(engine, { pageId, slug, genFrom: 1, texts, occurrences });
  const flip = await engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, texts));
  await engine.setBodyStagingState(stagingId, 'committed');
  return { pageId, occurrences, stagingId, inserted, flip };
}

// Not compiled_truth or timeline: PGLite's page of a segmented body refuses whole-body reads of them.
const PAGE_FIELDS = ['slug', 'title', 'type', 'body_storage', 'body_bytes', 'frontmatter'] as const;

describe('engine parity: segmented page bodies, one call at a time', () => {
  parityTest(
    'a segmented page publishes generation 1 from separate staging, manifest and flip calls',
    { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
      'flipBodyGeneration', 'setBodyStagingState', 'readManifest', 'readSegmentTexts', 'getPage'] },
    async (engine) => {
      const { id: shellId } = await engine.createSegmentedPageShell('notes/apart-shell', pageMeta('Shell only'), { sourceId: 'default' });
      const shellPage = await engine.getPage('notes/apart-shell');
      const shellManifest = (await engine.readManifest(shellId)).length;
      const none = await engine.allocateBodyOccurrenceIds(0);
      const { id: pageId } = await engine.createSegmentedPageShell('notes/apart', pageMeta('Apart page'), { sourceId: 'default' });
      const occurrences = await engine.allocateBodyOccurrenceIds(3);
      expect([...occurrences].sort((a, b) => a - b)).toEqual(occurrences);
      const texts = [ONE, TWO, THREE];
      const { stagingId, inserted } = await stageApart(engine, { pageId, slug: 'notes/apart', genFrom: 1, texts, occurrences });
      const staged = manifestView(await engine.readManifest(pageId, { stagingId }), occurrences);
      const liveBefore = (await engine.readManifest(pageId)).length;
      const flip = await engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, texts));
      await engine.setBodyStagingState(stagingId, 'committed');
      await engine.setBodyStagingState(stagingId, 'committed');
      const live = manifestView(await engine.readManifest(pageId), occurrences);
      const tail = manifestView(await engine.readManifest(pageId, { lastN: 2 }), occurrences);
      const gen1 = manifestView(await engine.readManifest(pageId, { generation: 1 }), occurrences);
      const gen0 = (await engine.readManifest(pageId, { generation: 0 })).length;
      const truth = (await engine.readManifest(pageId, { region: 'truth' })).length;
      const timeline = (await engine.readManifest(pageId, { region: 'timeline' })).length;
      const stagedAfter = (await engine.readManifest(pageId, { stagingId })).length;
      const missingPage = (await engine.readManifest(987_654_321)).length;
      const found = await engine.readSegmentTexts('default', [THREE.sha256, ONE.sha256, ONE.sha256, sha256('absent')]);
      const empty = (await engine.readSegmentTexts('default', [])).size;
      const again = await engine.stageSegmentTexts('default', [ONE, FOUR, FOUR]);
      const noTexts = await engine.stageSegmentTexts('default', []);
      const page = await engine.getPage('notes/apart');
      return {
        shellPage: shellPage ? pick(shellPage, PAGE_FIELDS) : null, shellManifest, none, inserted, staged, liveBefore, flip, live, tail,
        gen1Matches: JSON.stringify(gen1) === JSON.stringify(live), gen0, truth, timeline, stagedAfter, missingPage,
        found: sorted([...found].map(([sha, body]) => `${sha}:${new TextDecoder().decode(body)}`)), empty, again, noTexts,
        page: page ? { ...pick(page, PAGE_FIELDS), content_hash: page.content_hash } : null,
      };
    },
  );

  parityTest(
    'a second generation closes retired occurrences and refuses a stale or spent staging',
    { methods: ['flipBodyGeneration', 'readManifest', 'openBodyStaging', 'stageManifestRows', 'setBodyStagingState', 'getPage'] },
    async (engine) => {
      const first = await publishApart(engine, 'notes/apart-two');
      const spent = await thrown(() => engine.flipBodyGeneration(flipInput(first.pageId, 1, first.stagingId, [ONE, TWO, THREE])));
      const [newOcc] = await engine.allocateBodyOccurrenceIds(1);
      const all = [...first.occurrences, newOcc!];
      const { stagingId } = await stageApart(engine, { pageId: first.pageId, slug: 'notes/apart-two', genFrom: 2, texts: [FOUR],
        occurrences: [newOcc!], firstSeq: 2, byteStart: ONE.body.byteLength + TWO.body.byteLength });
      const stale = await thrown(() => engine.flipBodyGeneration(flipInput(first.pageId, 0, stagingId, [ONE, TWO, FOUR])));
      const flip = await engine.flipBodyGeneration(flipInput(first.pageId, 1, stagingId, [ONE, TWO, FOUR],
        { closeOccurrences: [first.occurrences[2]!], meta: { ...pageMeta('Apart page v2'), page_kind: 'markdown' } }));
      await engine.setBodyStagingState(stagingId, 'committed');
      const live = manifestView(await engine.readManifest(first.pageId), all);
      expect(live.map((r) => r.occurrence)).toEqual([0, 1, 3]);
      const gen1 = manifestView(await engine.readManifest(first.pageId, { generation: 1 }), all);
      const gen2Tail = manifestView(await engine.readManifest(first.pageId, { generation: 2, lastN: 1 }), all);
      const page = await engine.getPage('notes/apart-two');
      return { firstFlip: first.flip, spent, stale, flip, live, gen1, gen2Tail,
        page: page ? { ...pick(page, PAGE_FIELDS), content_hash: page.content_hash } : null };
    },
  );

  parityTest(
    'a flip refuses a missing page, a skipped generation, an aborted staging and rows that do not tile the body',
    { methods: ['flipBodyGeneration', 'createSegmentedPageShell', 'setBodyStagingState', 'readManifest', 'getPage'] },
    async (engine) => {
      const { id: pageId } = await engine.createSegmentedPageShell('notes/apart-refuse', pageMeta(), { sourceId: 'default' });
      const occurrences = await engine.allocateBodyOccurrenceIds(2);
      const { stagingId } = await stageApart(engine, { pageId, slug: 'notes/apart-refuse', genFrom: 1, texts: [ONE, TWO], occurrences });
      const missing = await thrown(() => engine.flipBodyGeneration(flipInput(987_654_321, 0, stagingId, [ONE, TWO])));
      const skipped = await thrown(() => engine.flipBodyGeneration({ ...flipInput(pageId, 0, stagingId, [ONE, TWO]), newGeneration: 2 }));
      const short = await thrown(() => engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, [ONE, TWO],
        { body: bodyColumns([ONE, TWO], { body_bytes: ONE.body.byteLength + TWO.body.byteLength + 7, segment_count: 3 }) })));
      const stillStaged = (await engine.readManifest(pageId, { stagingId })).length;
      const stillLive = (await engine.readManifest(pageId)).length;
      await engine.setBodyStagingState(stagingId, 'aborted');
      const aborted = await thrown(() => engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, [ONE, TWO])));
      const page = await engine.getPage('notes/apart-refuse');
      return { missing, skipped, short, stillStaged, stillLive, aborted, page: page ? pick(page, PAGE_FIELDS) : null };
    },
  );

  parityTest(
    'a staging moves through its live states and refuses to revive once it ended',
    { methods: ['openBodyStaging', 'setBodyStagingState'] },
    async (engine) => {
      const staging = stagingInput({ slug: 'notes/apart-states', declaredBytes: 12, declaredSha256: sha256('declared') });
      await engine.openBodyStaging(staging);
      await engine.setBodyStagingState(staging.id, 'sealed');
      await engine.setBodyStagingState(staging.id, 'prepared', { commitRequestId: '00000000-0000-4000-8000-000000000001' });
      await engine.setBodyStagingState(staging.id, 'committed', { commitRequestId: null });
      const sameAgain = await thrown(() => engine.setBodyStagingState(staging.id, 'committed'));
      const abortEnded = await thrown(() => engine.setBodyStagingState(staging.id, 'aborted'));
      const expireEnded = await thrown(() => engine.setBodyStagingState(staging.id, 'expired'));
      const revive = await thrown(() => engine.setBodyStagingState(staging.id, 'prepared'));
      const unknown = '00000000-0000-4000-8000-0000000000ff';
      const unknownPrepared = await thrown(() => engine.setBodyStagingState(unknown, 'prepared'));
      const unknownAborted = await thrown(() => engine.setBodyStagingState(unknown, 'aborted'));
      const expiring = stagingInput({ slug: 'notes/apart-states-2' });
      await engine.openBodyStaging(expiring);
      await engine.setBodyStagingState(expiring.id, 'expired');
      const committeAfterExpiry = await thrown(() => engine.setBodyStagingState(expiring.id, 'committed'));
      return { sameAgain, abortEnded, expireEnded, revive, unknownPrepared, unknownAborted, committeAfterExpiry };
    },
  );

  parityTest(
    'segment writes refuse what the tables refuse',
    { methods: ['openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'createSegmentedPageShell', 'refreshPageBody', 'readManifest', 'getPage'] },
    async (engine) => {
      const { id: pageId } = await engine.createSegmentedPageShell('notes/apart-tables', pageMeta(), { sourceId: 'default' });
      const staging = stagingInput({ slug: 'notes/apart-tables', pageId });
      await engine.openBodyStaging(staging);
      await engine.stageSegmentTexts('default', [ONE]);
      const [occ] = await engine.allocateBodyOccurrenceIds(1);
      const row = manifestRow({ pageId, occurrenceId: occ!, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: staging.id });
      return {
        duplicateStaging: await refuses(() => engine.openBodyStaging(staging)),
        duplicateClient: await refuses(() => engine.openBodyStaging({ ...stagingInput({ slug: 'x' }), clientRequestId: staging.clientRequestId })),
        stagingNoSource: await refuses(() => engine.openBodyStaging(stagingInput({ slug: 'x', sourceId: 'no-such-source' }))),
        stagingNoPage: await refuses(() => engine.openBodyStaging(stagingInput({ slug: 'x', pageId: 987_654_321 }))),
        textNoSource: await refuses(() => engine.stageSegmentTexts('no-such-source', [TWO])),
        textNoStaging: await refuses(() => engine.stageSegmentTexts('default', [TWO], { stagingId: '00000000-0000-4000-8000-0000000000aa' })),
        rowNoPage: await refuses(() => engine.stageManifestRows([{ ...row, pageId: 987_654_321 }])),
        rowNoText: await refuses(() => engine.stageManifestRows([{ ...row, sha256: FOUR.sha256 }])),
        rowTwice: await refuses(() => engine.stageManifestRows([row, row])),
        stagedAfterRefusals: (await engine.readManifest(pageId, { stagingId: staging.id })).length,
        shellTaken: await refuses(() => engine.createSegmentedPageShell('notes/apart-tables', pageMeta(), { sourceId: 'default' })),
        shellNoSource: await refuses(() => engine.createSegmentedPageShell('notes/apart-x', pageMeta(), { sourceId: 'no-such-source' })),
        shellBadSlug: await refuses(() => engine.createSegmentedPageShell('Bad Slug!', pageMeta(), { sourceId: 'default' })),
        refreshSegmented: await refuses(() => engine.refreshPageBody('notes/apart-tables', 'default', 'inline text', '', 'hash')),
        negativeTail: await refuses(() => engine.readManifest(pageId, { lastN: -1 })),
        page: pick((await engine.getPage('notes/apart-tables'))!, PAGE_FIELDS),
      };
    },
  );

  parityTest(
    'segment derivations of a shell page upsert, read in order and retire without an outer transaction',
    { methods: ['upsertSegmentDerivations', 'readSegmentDerivations', 'retireSegmentDerivations', 'createSegmentedPageShell'] },
    async (engine) => {
      const { id: pageId } = await engine.createSegmentedPageShell('notes/apart-derived', pageMeta(), { sourceId: 'default' });
      const occurrences = await engine.allocateBodyOccurrenceIds(3);
      const row = (kind: 'links' | 'timeline', i: number, state: 'done' | 'failed', output: unknown) => ({
        pageId, kind, occurrenceId: occurrences[i]!, version: 1, segmentSha256: sha256(`seg:${i}`), contextHash: sha256(`ctx:${kind}`),
        state, output, receipt: i === 2 ? null : { n: i },
      });
      await engine.upsertSegmentDerivations([row('timeline', 2, 'done', { dates: 1 }), row('links', 2, 'done', ['c']), row('links', 0, 'done', ['a']),
        row('links', 1, 'failed', null)]);
      await engine.upsertSegmentDerivations([{ ...row('links', 1, 'done', ['b']), version: 3 }]);
      await engine.upsertSegmentDerivations([]);
      const view = (rows: Awaited<ReturnType<BrainEngine['readSegmentDerivations']>>) => rows.map((r) => ({
        kind: r.kind, occurrence: occurrences.indexOf(Number(r.occurrenceId)), version: Number(r.version), state: r.state,
        output: r.output, receipt: r.receipt, sha: hexOf(r.segmentSha256), ctx: hexOf(r.contextHash),
        stamped: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(r.createdAt) && r.createdAt <= r.updatedAt,
      }));
      const all = view(await engine.readSegmentDerivations(pageId));
      const timeline = view(await engine.readSegmentDerivations(pageId, { kind: 'timeline' }));
      const picked = view(await engine.readSegmentDerivations(pageId, { occurrenceIds: [occurrences[2]!, occurrences[0]!] }));
      const none = await engine.readSegmentDerivations(pageId, { occurrenceIds: [] });
      const otherPage = await engine.readSegmentDerivations(987_654_321);
      const noPage = await refuses(() => engine.upsertSegmentDerivations([{ ...row('links', 0, 'done', []), pageId: 987_654_321 }]));
      const retiredTimeline = await engine.retireSegmentDerivations(pageId, [occurrences[0]!], { kind: 'timeline' });
      const retiredLinks = await engine.retireSegmentDerivations(pageId, [occurrences[0]!, occurrences[1]!]);
      const left = view(await engine.readSegmentDerivations(pageId));
      return { all, timeline, picked, none, otherPage, noPage, retiredTimeline, retiredLinks, left };
    },
  );

  parityTest(
    'segment chunks stage for the live or a later generation and refuse a stale, missing or unpublished target',
    { methods: ['stageSegmentChunks', 'putPage', 'getPage'] },
    async (engine) => {
      const { pageId, occurrences } = await publishApart(engine, 'notes/chunks-apart');
      const [one, two, three] = occurrences;
      const noChunks = await engine.stageSegmentChunks(pageId, 0, []);
      const stale = await thrown(() => engine.stageSegmentChunks(pageId, 0, [chunk(one!, 0, 'old')]));
      const missing = await thrown(() => engine.stageSegmentChunks(987_654_321, 1, [chunk(one!, 0, 'gone')]));
      const unpublished = await thrown(() => engine.stageSegmentChunks(pageId, 1, [chunk(one!, 0, 'ok'), chunk(three! + 1_000_000, 0, 'stray')]));
      const live = await engine.stageSegmentChunks(pageId, 1, [chunk(one!, 0, 'one'), chunk(two!, 0, 'two'), chunk(two!, 1, 'two more')]);
      const later = await engine.stageSegmentChunks(pageId, 2, [chunk(three! + 1_000_000, 0, 'next')]);
      await engine.putPage('notes/chunks-inline', { type: 'note', title: 'Inline', compiled_truth: 'Inline body.', timeline: '' });
      const inline = await engine.getPage('notes/chunks-inline');
      const inlineNow = await thrown(() => engine.stageSegmentChunks(inline!.id, 0, [chunk(1, 0, 'inline')]));
      const inlineNext = await engine.stageSegmentChunks(inline!.id, 1, [chunk(1, 0, 'inline next')]);
      return { noChunks, stale, missing, unpublished, live, later, inlineNow, inlineNext };
    },
  );

  parityTest(
    'sealing a segmented page shows its chunks at the current revision, again after a replace that keeps older chunks',
    { methods: ['sealSegmentedPage', 'stageSegmentChunks', 'getChunks', 'flipBodyGeneration'] },
    async (engine) => {
      const texts = (rows: Awaited<ReturnType<BrainEngine['getChunks']>>) => sorted(rows.map((c) => c.chunk_text));
      const { pageId, occurrences } = await publishApart(engine, 'notes/sealed');
      const [one, two, three] = occurrences;
      await engine.stageSegmentChunks(pageId, 1, [chunk(one!, 0, 'one'), chunk(two!, 0, 'two'), chunk(three!, 0, 'three')]);
      const unsealed = texts(await engine.getChunks('notes/sealed'));
      await engine.sealSegmentedPage(pageId);
      const sealed = texts(await engine.getChunks('notes/sealed'));
      // A replace that keeps ONE and TWO: their generation-1 chunks stay and show beside FOUR's.
      // (The chunker stamp the seal keeps is not readable through an engine member; the store tests pin it.)
      const [four] = await engine.allocateBodyOccurrenceIds(1);
      const { stagingId } = await stageApart(engine, { pageId, slug: 'notes/sealed', genFrom: 2, texts: [FOUR], occurrences: [four!],
        firstSeq: 2, byteStart: ONE.body.byteLength + TWO.body.byteLength });
      await engine.stageSegmentChunks(pageId, 2, [chunk(four!, 0, 'four')]);
      await engine.flipBodyGeneration(flipInput(pageId, 1, stagingId, [ONE, TWO, FOUR],
        { closeOccurrences: [three!], retireChunkOccurrences: [three!] }));
      await engine.setBodyStagingState(stagingId, 'committed');
      const flipped = texts(await engine.getChunks('notes/sealed'));
      await engine.sealSegmentedPage(pageId, { timelineLead: 'a lead the caller passes' });
      const resealed = texts(await engine.getChunks('notes/sealed'));
      const missing = await thrown(() => engine.sealSegmentedPage(987_654_321));
      return { unsealed, sealed, flipped, resealed, missing };
    },
  );

  parityTest(
    'a sealed segmented page is found by its title and timeline lead',
    { methods: ['sealSegmentedPage', 'searchTitles'] },
    async (engine) => {
      const { pageId } = await publishApart(engine, 'notes/sealed-titles');
      const slugs = async (query: string) => sorted((await engine.searchTitles(query, { limit: 5 })).map((r) => r.slug));
      const unsealed = await slugs('Segmented probe');
      await engine.sealSegmentedPage(pageId);
      // The flip renamed the shell to the fixture title; the stored lead is the fixture's timeline_lead.
      const sealed = { title: await slugs('Segmented probe'), lead: await slugs('zephyrwinds') };
      await engine.sealSegmentedPage(pageId, { timelineLead: 'a caller lead names quillfeather' });
      const passed = { title: await slugs('Segmented probe'), stored: await slugs('zephyrwinds'), lead: await slugs('quillfeather') };
      return { unsealed, sealed, passed };
    },
  );

  parityTest(
    'sealChunks refuses a segmented page and leaves its chunks as they were',
    { methods: ['sealChunks', 'getChunks', 'stageSegmentChunks', 'sealSegmentedPage'] },
    async (engine) => {
      const texts = (rows: Awaited<ReturnType<BrainEngine['getChunks']>>) => sorted(rows.map((c) => c.chunk_text));
      const { pageId, occurrences } = await publishApart(engine, 'notes/seal-refused');
      await engine.stageSegmentChunks(pageId, 1, occurrences.map((o, i) => chunk(o, 0, `segment ${i}`)));
      await engine.sealSegmentedPage(pageId);
      const before = texts(await engine.getChunks('notes/seal-refused'));
      const empty = await thrown(() => engine.sealChunks('notes/seal-refused', []));
      const replace = await thrown(() => engine.sealChunks('notes/seal-refused', [{ chunk_index: 0, chunk_text: 'inline text', chunk_source: 'compiled_truth' }]));
      const after = texts(await engine.getChunks('notes/seal-refused'));
      return { before, empty: empty?.message ?? null, replace: replace?.message ?? null, after };
    },
  );

  parityTest(
    'createVersion and getVersions preserve content_hash on segmented pages (both includeBody modes, setSegmentedVersionHash, shell) and inline control',
    { methods: ['createVersion', 'getVersions', 'getPage', 'setSegmentedVersionHash', 'putPage'] },
    async (engine) => {
      const versionView = (v: Record<string, unknown>, coerceCreatedBigInt = false) => ({
        title: v.title,
        has_content_hash: Object.hasOwn(v, 'content_hash'),
        content_hash: v.content_hash ?? null,
        has_body_storage: Object.hasOwn(v, 'body_storage'),
        body_storage: v.body_storage ?? null,
        body_generation: v.body_generation == null ? null : (coerceCreatedBigInt ? Number(v.body_generation) : v.body_generation),
        body_bytes: v.body_bytes == null ? null : (coerceCreatedBigInt ? Number(v.body_bytes) : v.body_bytes),
        has_compiled_truth: Object.hasOwn(v, 'compiled_truth'),
        compiled_truth: Object.hasOwn(v, 'compiled_truth') ? v.compiled_truth : '<absent>',
        has_timeline: Object.hasOwn(v, 'timeline'),
        timeline: Object.hasOwn(v, 'timeline') ? v.timeline : '<absent>',
      });

      const { pageId } = await publishApart(engine, 'notes/versioned-big');
      const live = await engine.getPage('notes/versioned-big');
      expect(typeof live?.content_hash).toBe('string');
      expect(live!.content_hash!.length).toBe(64);

      const created = await engine.createVersion('notes/versioned-big');
      const [meta] = await engine.getVersions('notes/versioned-big', { includeBody: false });
      const [full] = await engine.getVersions('notes/versioned-big', { includeBody: true });
      expect(Object.hasOwn(created, 'content_hash')).toBe(true);
      expect(created.content_hash).toBe(live!.content_hash);
      expect(Object.hasOwn(meta!, 'content_hash')).toBe(true);
      expect(meta!.content_hash).toBe(live!.content_hash);
      expect(Object.hasOwn(full!, 'content_hash')).toBe(true);
      expect(full!.content_hash).toBe(live!.content_hash);
      expect(typeof meta!.body_generation).toBe('number');
      expect(typeof meta!.body_bytes).toBe('number');
      expect(typeof full!.body_generation).toBe('number');
      expect(typeof full!.body_bytes).toBe('number');

      const updatedHash = 'deadbeef'.repeat(8);
      await engine.transaction(async (tx) => {
        await tx.setSegmentedVersionHash(pageId, 1, updatedHash, 4096);
      });
      const [afterSetMeta] = await engine.getVersions('notes/versioned-big', { includeBody: false });
      const [afterSetFull] = await engine.getVersions('notes/versioned-big', { includeBody: true });
      expect(afterSetMeta!.content_hash).toBe(updatedHash);
      expect(afterSetMeta!.body_bytes).toBe(4096);
      expect(afterSetFull!.content_hash).toBe(updatedHash);
      expect(afterSetFull!.body_bytes).toBe(4096);

      await engine.createSegmentedPageShell('notes/versioned-shell', pageMeta('Shell page'), { sourceId: 'default' });
      const shellCreated = await engine.createVersion('notes/versioned-shell');
      const [shellMeta] = await engine.getVersions('notes/versioned-shell', { includeBody: false });
      const [shellFull] = await engine.getVersions('notes/versioned-shell', { includeBody: true });
      expect(Object.hasOwn(shellCreated, 'content_hash')).toBe(true);
      expect(shellCreated.content_hash).toBeNull();
      expect(Object.hasOwn(shellMeta!, 'content_hash')).toBe(true);
      expect(shellMeta!.content_hash).toBeNull();
      expect(Object.hasOwn(shellFull!, 'content_hash')).toBe(true);
      expect(shellFull!.content_hash).toBeNull();

      await engine.putPage('notes/versioned-inline', {
        type: 'note', title: 'Inline control', compiled_truth: 'inline body', timeline: '2026-01-01: inline',
      });
      const inlineCreated = await engine.createVersion('notes/versioned-inline');
      const [inlineMeta] = await engine.getVersions('notes/versioned-inline', { includeBody: false });
      const [inlineFull] = await engine.getVersions('notes/versioned-inline', { includeBody: true });
      expect(Object.hasOwn(inlineCreated, 'content_hash')).toBe(true);
      expect(inlineCreated.content_hash).toBeNull();
      expect(Object.hasOwn(inlineMeta!, 'content_hash')).toBe(false);
      expect(Object.hasOwn(inlineFull!, 'content_hash')).toBe(false);

      return {
        liveHash: live!.content_hash,
        created: versionView(created as unknown as Record<string, unknown>, true),
        meta: versionView(meta as unknown as Record<string, unknown>),
        full: versionView(full as unknown as Record<string, unknown>),
        afterSetMeta: versionView(afterSetMeta as unknown as Record<string, unknown>),
        afterSetFull: versionView(afterSetFull as unknown as Record<string, unknown>),
        shellCreated: versionView(shellCreated as unknown as Record<string, unknown>, true),
        shellMeta: versionView(shellMeta as unknown as Record<string, unknown>),
        shellFull: versionView(shellFull as unknown as Record<string, unknown>),
        inlineCreated: versionView(inlineCreated as unknown as Record<string, unknown>, true),
        inlineMeta: versionView(inlineMeta as unknown as Record<string, unknown>),
        inlineFull: versionView(inlineFull as unknown as Record<string, unknown>),
      };
    },
  );

  parityTest(
    'pageCollapseFacts reads a segmented page through its stored truth lead',
    { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'flipBodyGeneration', 'pageCollapseFacts', 'putPage'] },
    async (engine) => {
      // Long enough (>= 200 characters) that the collapse facts carry an md5 of the body, not only its length and lead.
      const LONG = segmentText(`# Long\n${'a long segmented body about the pelican migration. '.repeat(6)}\n`);
      const { id: pageId } = await engine.createSegmentedPageShell('notes/long', pageMeta('Long page'), { sourceId: 'default' });
      const occurrences = await engine.allocateBodyOccurrenceIds(1);
      const { stagingId } = await stageApart(engine, { pageId, slug: 'notes/long', genFrom: 1, texts: [LONG], occurrences });
      await engine.flipBodyGeneration(flipInput(pageId, 0, stagingId, [LONG]));
      await engine.setBodyStagingState(stagingId, 'committed');
      const inline = await engine.putPage('notes/short', { type: 'note', title: 'Short', compiled_truth: 'a short inline body', timeline: '' });
      const rows = await engine.pageCollapseFacts([pageId, inline.id], [pageId, inline.id]);
      const view = rows.map((r) => ({ page: r.id === pageId ? 'segmented' : 'inline', body_chars: r.body_chars, hashed: r.body !== null,
        lead: r.lead?.slice(0, 30) ?? null }));
      const segmented = view.find((r) => r.page === 'segmented');
      expect(segmented?.body_chars).toBeGreaterThan(200);
      expect(segmented?.hashed).toBe(true);
      expect(segmented?.lead).toStartWith('# Long');
      return { view, bodies: rows.map((r) => r.body) };
    },
  );

  parityTest(
    'updateSlug of a segmented page versions it by reference with content_hash and then moves it, on PGLite and on the Rust store',
    { methods: ['updateSlug', 'getVersions', 'getPage'] },
    async (engine) => {
      await publishApart(engine, 'notes/renamed-big');
      const liveBefore = await engine.getPage('notes/renamed-big');
      expect(typeof liveBefore?.content_hash).toBe('string');
      expect(liveBefore!.content_hash!.length).toBe(64);
      const moved = await engine.updateSlug('notes/renamed-big', 'notes/renamed-big-2');
      const versionsNoBody = await engine.getVersions('notes/renamed-big-2', { includeBody: false });
      const versionsWithBody = await engine.getVersions('notes/renamed-big-2', { includeBody: true });
      const page = await engine.getPage('notes/renamed-big-2');
      expect(versionsNoBody).toHaveLength(1);
      expect(versionsWithBody).toHaveLength(1);
      expect(Object.hasOwn(versionsNoBody[0]!, 'content_hash')).toBe(true);
      expect(versionsNoBody[0]!.content_hash).toBe(liveBefore!.content_hash);
      expect(Object.hasOwn(versionsWithBody[0]!, 'content_hash')).toBe(true);
      expect(versionsWithBody[0]!.content_hash).toBe(liveBefore!.content_hash);
      return {
        moved,
        liveHash: liveBefore!.content_hash,
        page: page ? { slug: page.slug, title: page.title, content_hash: page.content_hash } : null,
        versionsNoBody: versionsNoBody.map((v) => ({
          title: v.title,
          has_content_hash: Object.hasOwn(v, 'content_hash'),
          content_hash: v.content_hash ?? null,
          body_storage: v.body_storage,
          body_generation: v.body_generation,
          body_bytes: v.body_bytes,
          has_compiled_truth: Object.hasOwn(v, 'compiled_truth'),
          has_timeline: Object.hasOwn(v, 'timeline'),
        })),
        versionsWithBody: versionsWithBody.map((v) => ({
          title: v.title,
          has_content_hash: Object.hasOwn(v, 'content_hash'),
          content_hash: v.content_hash ?? null,
          body_storage: v.body_storage,
          body_generation: v.body_generation,
          body_bytes: v.body_bytes,
          compiled_truth: v.compiled_truth,
          timeline: v.timeline,
        })),
      };
    },
  );
});

// A NUL byte in a bound text parameter: Postgres refuses it with 22021 and its own message (no member name), reading the
// parameters in bind order, so an earlier parameter's cast error beats a later parameter's NUL and a NUL beats a later cast.
const N = '\u0000';
const NUL_REFUSAL = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const OVER_INT = { code: '22003', message: 'value "2147483648" is out of range for type integer' };
const NUL_JSON_REFUSAL = { code: '22P05', message: 'unsupported Unicode escape sequence' };
const badUuid = (text: string) => ({ code: '22P02', message: `invalid input syntax for type uuid: "${text}"` });
const outcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};
const rejectionFields = async (run: () => Promise<unknown>) => {
  try { await run(); } catch (error) { const e = error as { detail?: unknown; where?: unknown }; return { detail: e.detail ?? null, where: e.where ?? null }; }
  return 'resolved';
};
const UUID_A = '11111111-1111-4111-8111-111111111111';

describe('engine parity: a NUL byte in a segmented-body text parameter', () => {
  parityTest('stageSegmentTexts and readSegmentTexts refuse a NUL source or staging id, staging id first, and bind nothing for an empty list', { methods: ['stageSegmentTexts', 'readSegmentTexts'] }, async (engine) => {
    const view = {
      stageEmptyNulSource: await outcome(() => engine.stageSegmentTexts('def' + N, [])),
      stageEmptyNulStaging: await outcome(() => engine.stageSegmentTexts('default', [], { stagingId: UUID_A + N })),
      stageNulSource: await outcome(() => engine.stageSegmentTexts('def' + N, [ONE])),
      stageNulStaging: await outcome(() => engine.stageSegmentTexts('default', [ONE], { stagingId: UUID_A + N })),
      stageNulBoth: await outcome(() => engine.stageSegmentTexts('def' + N, [ONE], { stagingId: UUID_A + N })),
      stageBadStagingNulSource: await outcome(() => engine.stageSegmentTexts('def' + N, [ONE], { stagingId: 'nope' })),
      readEmptyNulSource: await outcome(() => engine.readSegmentTexts('def' + N, [])),
      readNulSource: await outcome(() => engine.readSegmentTexts('def' + N, [ONE.sha256])),
    };
    expect(view).toEqual({
      stageEmptyNulSource: { value: { inserted: 0 } }, stageEmptyNulStaging: { value: { inserted: 0 } },
      stageNulSource: NUL_REFUSAL, stageNulStaging: NUL_REFUSAL, stageNulBoth: NUL_REFUSAL,
      stageBadStagingNulSource: badUuid('nope'),
      readEmptyNulSource: { value: new Map() }, readNulSource: NUL_REFUSAL,
    });
    return view;
  });

  parityTest('stageManifestRows refuses a NUL in any string of any row as unsupported Unicode (22P05), before a later cast error', { methods: ['stageManifestRows'] }, async (engine, backend) => {
    const row = (over: Record<string, unknown> = {}) => ({ ...manifestRow({ pageId: 1, occurrenceId: 1, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: null }), ...over });
    // Named difference: the SQL arms' 22P05 also carries detail "\\u0000 cannot be converted to text." and the JSON text up to the
    // escape as its where; the native error path carries a code and a message only, so the Rust arm answers neither. The view
    // below (compared across arms) holds code and message; this holds each arm's real extra fields.
    const extra = await rejectionFields(() => engine.stageManifestRows([row({ sourceId: 'def' + N })]));
    expect(extra).toEqual(backend === 'rust'
      ? { detail: null, where: null }
      : { detail: '\\u0000 cannot be converted to text.', where: expect.stringMatching(/^JSON data, line 1: .*\\u0000/s) });
    const view = {
      empty: await outcome(() => engine.stageManifestRows([])),
      nulSource: await outcome(() => engine.stageManifestRows([row({ sourceId: 'def' + N })])),
      nulCutKind: await outcome(() => engine.stageManifestRows([row({ cutKind: 'heading' + N })])),
      nulEntryState: await outcome(() => engine.stageManifestRows([row({ entryState: { fence: null, depth: 0, heading: ['In' + N] } })])),
      nulSourceBeforeBadSeq: await outcome(() => engine.stageManifestRows([row({ sourceId: 'def' + N, seq: 2 ** 31 })])),
      nulInLaterRow: await outcome(() => engine.stageManifestRows([row({ seq: 2 ** 31 }), row({ sourceId: 'def' + N })])),
    };
    expect(view).toEqual({
      empty: { value: undefined }, nulSource: NUL_JSON_REFUSAL, nulCutKind: NUL_JSON_REFUSAL, nulEntryState: NUL_JSON_REFUSAL,
      nulSourceBeforeBadSeq: NUL_JSON_REFUSAL, nulInLaterRow: NUL_JSON_REFUSAL,
    });
    return view;
  });

  // The statement carries at most 500 rows and 4 MiB of its own JSON, so rows past either limit are another statement: a NUL
  // in a later batch is read after the earlier batches' casts and writes, a NUL in the same batch before them.
  parityTest('stageManifestRows reads a NUL per statement batch: one in a later batch comes after an earlier batch\'s cast error', { methods: ['stageManifestRows'] }, async (engine) => {
    const row = (over: Record<string, unknown> = {}) => ({ ...manifestRow({ pageId: 1, occurrenceId: 1, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: null }), ...over });
    const rows = (count: number, at: Record<number, Record<string, unknown>>) => Array.from({ length: count }, (_, i) => row({ seq: i, ...at[i] }));
    const big = 'x'.repeat(1_450_000);
    const view = {
      sameBatchNulFirst: await outcome(() => engine.stageManifestRows(rows(500, { 0: { seq: 2 ** 31 }, 499: { sourceId: 'def' + N } }))),
      laterBatchNul: await outcome(() => engine.stageManifestRows(rows(501, { 0: { seq: 2 ** 31 }, 500: { sourceId: 'def' + N } }))),
      sameByteBatchNulFirst: await outcome(() => engine.stageManifestRows(rows(2, { 0: { seq: 2 ** 31, outline: big }, 1: { outline: big, sourceId: 'def' + N } }))),
      laterByteBatchNul: await outcome(() => engine.stageManifestRows(rows(3, { 0: { seq: 2 ** 31, outline: big }, 1: { outline: big }, 2: { outline: big, sourceId: 'def' + N } }))),
    };
    expect(view).toEqual({
      sameBatchNulFirst: NUL_JSON_REFUSAL,
      laterBatchNul: OVER_INT,
      sameByteBatchNulFirst: NUL_JSON_REFUSAL,
      laterByteBatchNul: OVER_INT,
    });
    return view;
  });

  // The byte edge is exact: a batch holds rows while its own JSON document (2 bytes for the brackets, then each row's UTF-8
  // bytes and a comma) fits STAGE_BATCH_BYTES. Row 0 carries `value` in its opaque JSON, and a seq that fails at its cast
  // (22003); row 1 carries a NUL (22P05) and a pad. The pad is sized from JSON.stringify of the SQL encoding, so the
  // edge is the JavaScript count: at the edge both rows share a statement and the NUL is read first; one byte past it,
  // row 0 is a statement of its own and its cast error comes first. An engine that counts `value` with another spelling
  // (`10000000000.0`, `1e21`) splits at another row and answers the other error.
  const MAX_BATCH = STAGE_BATCH_BYTES.postgres;
  const wireRow = (r: ManifestRowInput) => JSON.stringify({
    page_id: r.pageId, occurrence_id: r.occurrenceId, gen_from: r.genFrom, seq: r.seq, region: r.region,
    source_id: r.sourceId, sha256: hexOf(r.sha256), byte_start: r.byteStart, byte_len: r.byteLen,
    line_start: r.lineStart, line_count: r.lineCount, cut_kind: r.cutKind, entry_state: r.entryState,
    protected_regions: r.protectedRegions, facts_slots: r.factsSlots, static_proj_bytes: r.staticProjBytes,
    static_proj_lines: r.staticProjLines, outline: r.outline, date_min: r.dateMin, date_max: r.dateMax,
    hash_state: hexOf(r.hashState), staging_id: r.stagingId,
  });
  const batchSize = (r: ManifestRowInput) => Buffer.byteLength(wireRow(r)) + 1;
  const edgeRows = (over0: Partial<ManifestRowInput>, pastEdge: number) => {
    const base = manifestRow({ pageId: 1, occurrenceId: 1, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: null });
    const row0: ManifestRowInput = { ...base, seq: 2 ** 31, ...over0 };
    const row1 = (pad: number): ManifestRowInput => ({ ...base, seq: 1, sourceId: 'def' + N, outline: ['x'.repeat(pad)] });
    const pad = MAX_BATCH - 2 - batchSize(row0) - batchSize(row1(0)) + pastEdge;
    return [row0, row1(pad)];
  };
  const edgeView = async (engine: BrainEngine, over0: Partial<ManifestRowInput>) => {
    const fit = edgeRows(over0, 0);
    const past = edgeRows(over0, 1);
    // The JavaScript count of the two documents: the edge itself, and one byte past it.
    expect(2 + batchSize(fit[0]!) + batchSize(fit[1]!)).toBe(MAX_BATCH);
    expect(2 + batchSize(past[0]!) + batchSize(past[1]!)).toBe(MAX_BATCH + 1);
    return {
      atTheEdgeOneStatement: await outcome(() => engine.stageManifestRows(fit)),
      onePastTheEdgeTwoStatements: await outcome(() => engine.stageManifestRows(past)),
    };
  };
  const EDGE_VIEW = { atTheEdgeOneStatement: NUL_JSON_REFUSAL, onePastTheEdgeTwoStatements: OVER_INT };

  // The accounting limit includes the helper's conservative final comma byte, as on SQL.
  parityTest('a RawValue-named object keeps the accounted edge and one-byte-over error precedence', { methods: ['stageManifestRows', 'connect', 'disconnect', 'reconnect'] }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const input = { outline: [{ '$serde_json::private::RawValue': '0' }] };
    const before = await edgeView(engine, input);
    expect(before).toEqual(EDGE_VIEW);
    await engine.reconnect();
    const after = await edgeView(engine, input);
    expect(after).toEqual(EDGE_VIEW);
    return { before, after };
  }));

  parityTest('a RawValue-named object round trips unchanged in manifest JSON',
    { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'readManifest', 'getPage', 'connect', 'disconnect', 'reconnect'] }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const slug = 'notes/plain-rawvalue-key';
      const frontmatter = { data: { '$serde_json::private::RawValue': '0' } };
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Plain JSON key'), frontmatter }, { sourceId: 'default' });
      const [occurrenceId] = await engine.allocateBodyOccurrenceIds(1);
      const staging = stagingInput({ slug, pageId });
      await engine.openBodyStaging(staging);
      await engine.stageSegmentTexts('default', [ONE], { stagingId: staging.id });
      const outline = [{ '$serde_json::private::RawValue': '0' }];
      await engine.stageManifestRows([{ ...manifestRow({ pageId, occurrenceId: occurrenceId!, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: staging.id }), outline }]);
      const rows = await engine.readManifest(pageId, { stagingId: staging.id });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outline).toEqual(outline);
      const stored = (await engine.getPage(slug, { sourceId: 'default' }))!.frontmatter;
      expect(stored).toEqual(frontmatter);
      await engine.reconnect();
      const reopened = await engine.readManifest(pageId, { stagingId: staging.id });
      const reopenedFrontmatter = (await engine.getPage(slug, { sourceId: 'default' }))!.frontmatter;
      expect(reopened[0]!.outline).toEqual(outline);
      expect(reopenedFrontmatter).toEqual(frontmatter);
      return { outline: rows[0]!.outline, frontmatter: stored, reopenedOutline: reopened[0]!.outline, reopenedFrontmatter };
    }));

  // Every spelling JSON.stringify gives a number (ECMAScript Number::toString): the integers napi hands over as integers
  // (u32, i32) and the ones it hands over as floats, fractions, exponent forms, and the two zeros.
  const NUMBER_SPELLINGS: Array<[value: number, text: string]> = [
    [0, '0'], [-0, '0'], [1, '1'], [-1, '-1'], [4294967295, '4294967295'], [4294967296, '4294967296'],
    [-2147483648, '-2147483648'], [-2147483649, '-2147483649'], [10000000000, '10000000000'],
    [Number.MAX_SAFE_INTEGER, '9007199254740991'], [Number.MIN_SAFE_INTEGER, '-9007199254740991'], [2 ** 53, '9007199254740992'],
    [0.1, '0.1'], [1.5, '1.5'], [-1.5, '-1.5'], [123456.789, '123456.789'], [1e15, '1000000000000000'], [1e16, '10000000000000000'],
    [1e20, '100000000000000000000'], [123456789012345680000, '123456789012345680000'], [1e21, '1e+21'], [1.5e300, '1.5e+300'],
    [Number.MAX_VALUE, '1.7976931348623157e+308'], [1e-6, '0.000001'], [1e-7, '1e-7'], [1.5e-7, '1.5e-7'], [5e-324, '5e-324'],
  ];
  for (const [value, text] of NUMBER_SPELLINGS) {
    parityTest(`stageManifestRows splits batches at the JavaScript byte count of the number ${text}${Object.is(value, -0) ? ' (-0)' : ''} in an opaque field`,
      { methods: ['stageManifestRows'] }, async (engine) => {
        expect(JSON.stringify(value)).toBe(text);
        const view = await edgeView(engine, { outline: [value] });
        expect(view).toEqual(EDGE_VIEW);
        return view;
      });
  }

  // The same edge for a number in each opaque column, and nested in an object and an array.
  const OPAQUE_FIELDS: Array<[string, (n: number) => Partial<ManifestRowInput>]> = [
    ['entryState', n => ({ entryState: { fence: null, depth: n, heading: ['Intro'] } })],
    ['protectedRegions', n => ({ protectedRegions: [{ kind: 'facts', start: 0, end: n }] })],
    ['factsSlots', n => ({ factsSlots: [n] })],
    ['outline', n => ({ outline: [{ level: 2, text: 'Intro', byte: n, more: [[n]] }] })],
  ];
  for (const [field, over] of OPAQUE_FIELDS) {
    for (const value of [10000000000, 1e21]) {
      parityTest(`stageManifestRows splits batches at the JavaScript byte count of the number ${JSON.stringify(value)} in ${field}`,
        { methods: ['stageManifestRows'] }, async (engine) => {
          const view = await edgeView(engine, over(value));
          expect(view).toEqual(EDGE_VIEW);
          return view;
        });
    }
  }

  // The same edge for the strings JSON.stringify spells: short escapes, \u00XX control characters, characters it leaves
  // raw (U+2028, DEL, non-ASCII, a solidus), and an object key.
  const STRING_SPELLINGS: Array<[name: string, value: string]> = [
    ['quote and backslash', '"\\'], ['solidus', 'a/b'], ['short escapes', '\b\f\n\r\t'], ['control characters', '\u0001\u001f'],
    ['DEL', '\u007f'], ['line and paragraph separators', '  '], ['two-byte and three-byte characters', 'é€'],
    ['four-byte character', '😀'], ['noncharacters', '￿﷐'],
  ];
  for (const [name, value] of STRING_SPELLINGS) {
    parityTest(`stageManifestRows splits batches at the JavaScript byte count of a string with ${name} in an opaque field`,
      { methods: ['stageManifestRows'] }, async (engine) => {
        const view = await edgeView(engine, { outline: [value, { [value]: 1 }] });
        expect(view).toEqual(EDGE_VIEW);
        return view;
      });
  }

  parityTest('refreshPageBody refuses a NUL in any text with 22021, also for a page that is not there', { methods: ['putPage', 'refreshPageBody'] }, async (engine) => {
    await engine.putPage('notes/a', { type: 'note', title: 'A', compiled_truth: 'x', frontmatter: {} });
    const view = {
      slug: await outcome(() => engine.refreshPageBody('notes/a' + N, 'default', 'a', 'b', 'c')),
      source: await outcome(() => engine.refreshPageBody('notes/a', 'def' + N, 'a', 'b', 'c')),
      compiledTruth: await outcome(() => engine.refreshPageBody('notes/a', 'default', 'a' + N, 'b', 'c')),
      timeline: await outcome(() => engine.refreshPageBody('notes/a', 'default', 'a', 'b' + N, 'c')),
      contentHash: await outcome(() => engine.refreshPageBody('notes/a', 'default', 'a', 'b', 'c' + N)),
      missingPage: await outcome(() => engine.refreshPageBody('notes/zzz', 'default', 'a' + N, 'b', 'c')),
    };
    expect(view).toEqual({
      slug: NUL_REFUSAL, source: NUL_REFUSAL, compiledTruth: NUL_REFUSAL, timeline: NUL_REFUSAL, contentHash: NUL_REFUSAL, missingPage: NUL_REFUSAL,
    });
    return view;
  });

  parityTest('openBodyStaging refuses a NUL in any text, in bind order against a malformed uuid', { methods: ['openBodyStaging'] }, async (engine) => {
    const open = (over: Record<string, unknown>) => outcome(() => engine.openBodyStaging(stagingInput({ slug: 's', ...over }) as never));
    const view = {
      kind: await open({ kind: 'put' + N }),
      principalKind: await open({ principalKind: 'l' + N }),
      principalId: await open({ principalId: 'l' + N }),
      sourceId: await open({ sourceId: 'd' + N }),
      slug: await open({ slug: 's' + N }),
      mode: await open({ mode: 'create' + N }),
      id: await open({ id: UUID_A + N }),
      clientRequestId: await open({ clientRequestId: UUID_A + N }),
      sourceIncarnation: await open({ sourceIncarnation: UUID_A + N }),
      baseRevision: await open({ baseRevision: UUID_A + N }),
      badIdNulSource: await open({ id: 'zz', sourceId: 'd' + N }),
      badClientRequestNulSource: await open({ clientRequestId: 'zz', sourceId: 'd' + N }),
      badIncarnationNulSlug: await open({ sourceIncarnation: 'zz', slug: 's' + N }),
      nulSlugBadBaseRevision: await open({ slug: 's' + N, baseRevision: 'zz' }),
      nulPrincipalIdBadId: await open({ principalId: 'a' + N, id: 'zz' }),
    };
    expect(view).toEqual({
      kind: NUL_REFUSAL, principalKind: NUL_REFUSAL, principalId: NUL_REFUSAL, sourceId: NUL_REFUSAL, slug: NUL_REFUSAL, mode: NUL_REFUSAL,
      id: NUL_REFUSAL, clientRequestId: NUL_REFUSAL, sourceIncarnation: NUL_REFUSAL, baseRevision: NUL_REFUSAL,
      badIdNulSource: badUuid('zz'), badClientRequestNulSource: badUuid('zz'), badIncarnationNulSlug: badUuid('zz'),
      nulSlugBadBaseRevision: NUL_REFUSAL, nulPrincipalIdBadId: badUuid('zz'),
    });
    return view;
  });

  parityTest('openBodyStaging reads every spelling of a uuid Postgres accepts, and the page id (22003) before the mode', { methods: ['openBodyStaging'] }, async (engine) => {
    const open = (over: Record<string, unknown>) => outcome(() => engine.openBodyStaging(stagingInput({ slug: 's', ...over }) as never));
    const braced = `{${UUID_A}}`;
    const bare = UUID_A.replaceAll('-', '').toUpperCase();
    const grouped = '2222-2222-2222-4222-8222-2222-2222-2222';
    const overInt = { code: '22003', message: 'value "2147483648" is out of range for type integer' };
    const view = {
      bracedIdOk: await open({ id: braced }),
      bareClientRequestOk: await open({ clientRequestId: bare }),
      groupedIncarnationOk: await open({ sourceIncarnation: grouped }),
      bracedBaseRevisionOk: await open({ baseRevision: braced }),
      bracedIdNulSource: await open({ id: braced, sourceId: 'd' + N }),
      bareIdNulSource: await open({ id: bare, sourceId: 'd' + N }),
      groupedIdNulKind: await open({ id: grouped, kind: 'put' + N }),
      bracedClientRequestNulSource: await open({ clientRequestId: braced, sourceId: 'd' + N }),
      bareIncarnationNulSlug: await open({ sourceIncarnation: bare, slug: 's' + N }),
      bracedBaseRevisionNulMode: await open({ baseRevision: braced, mode: 'create' + N }),
      bracedIdBadClientRequest: await open({ id: braced, clientRequestId: 'zz' }),
      pageIdOver: await open({ pageId: 2 ** 31 }),
      pageIdOverNulMode: await open({ pageId: 2 ** 31, mode: 'replace' + N }),
      pageIdOverBadMode: await open({ pageId: 2 ** 31, mode: 'bogus' }),
      pageIdOverBadBaseRevision: await open({ pageId: 2 ** 31, baseRevision: 'zz' }),
      nulSlugPageIdOver: await open({ pageId: 2 ** 31, slug: 's' + N }),
      pageIdInRangeNulMode: await open({ pageId: 1, mode: 'replace' + N }),
    };
    expect(view).toEqual({
      bracedIdOk: { value: undefined }, bareClientRequestOk: { value: undefined }, groupedIncarnationOk: { value: undefined },
      bracedBaseRevisionOk: { value: undefined },
      bracedIdNulSource: NUL_REFUSAL, bareIdNulSource: NUL_REFUSAL, groupedIdNulKind: NUL_REFUSAL, bracedClientRequestNulSource: NUL_REFUSAL,
      bareIncarnationNulSlug: NUL_REFUSAL, bracedBaseRevisionNulMode: NUL_REFUSAL, bracedIdBadClientRequest: badUuid('zz'),
      pageIdOver: overInt,
      pageIdOverNulMode: overInt, pageIdOverBadMode: overInt, pageIdOverBadBaseRevision: overInt,
      nulSlugPageIdOver: NUL_REFUSAL, pageIdInRangeNulMode: NUL_REFUSAL,
    });
    return view;
  });
});
