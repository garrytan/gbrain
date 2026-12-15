/**
 * C1 carry parity: `gbrain embed --stale` on a fresh brain, and the pending-projection reads behind it, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after an import with no embedding, `embed --stale` embeds every imported chunk and reports the same
 *    counts on every arm. The pending-projection reads (countArchivedEmbeddingWork, countEmbedPendingProjections,
 *    listEmbedPendingProjections, listEmbedProjectionRepairPages, readPageIsSegmented) and the segmented embed page
 *    read (readSegmentedEmbedPage) answer the same for inline, unsealed segmented, sealed segmented, embed_skip and
 *    archived-source pages, under each scope option.
 *  - Regression: prepareEmbeddingProjections (src/core/embedding-readiness.ts) counted, listed and walked the pages
 *    waiting for a projection through `executeRaw`, which the Rust engine refuses, so every `embed --stale` on a Rust
 *    brain stopped at countBlocked with `engine_capability_missing`. The Rust engine served no readSegmentedEmbedPage.
 *  - Why existing coverage misses it: the embed --stale tests run on PGLite or on a mock engine, and no parity case ran
 *    prepareEmbeddingProjections on a Rust arm.
 *  - Seam: none. Real engines, the real embed core (runEmbedCore) and the real import command; only the embedding
 *    provider is a deterministic stub.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SegmentTextInput } from '../../src/core/page-body/types.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { runImport } from '../../src/commands/import.ts';
import { runEmbedCore } from '../../src/commands/embed.ts';
import { chunk, flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { parityArms, archiveSource, createSource, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const DIMS = 1536;
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** The engine, with every typed refusal recorded in `refused` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, refused: string[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refused.push(prop);
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

/** A deterministic unit vector of the text (never all zero). */
function vectorOf(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) * 31 + i) % DIMS] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map(x => x / norm);
}

/** Runs `fn` with a gateway whose embedding provider is the stub; `sent` collects every input. */
async function withStub<T>(fn: (sent: string[]) => Promise<T>): Promise<T> {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
  const sent: string[] = [];
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(vectorOf) };
  }) as never);
  try {
    return await fn(sent);
  } finally {
    __setEmbedTransportForTests(null);
    resetGateway();
  }
}

function writeTree(pages: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-embed-stale-'));
  roots.push(root);
  for (const [slug, body] of Object.entries(pages)) {
    mkdirSync(join(root, slug.split('/')[0]!), { recursive: true });
    writeFileSync(join(root, `${slug}.md`), body);
  }
  return root;
}

const ONE = segmentText('# Intro\nfirst segment about quillwort\n');
const TWO = segmentText('## Middle\nsecond segment about heron\n');
const textOf = (t: SegmentTextInput) => new TextDecoder().decode(t.body);

/** Publish ONE, TWO (one chunk each, or none) as generation 1 of `slug`; sealed only when `seal`. */
async function segmented(engine: BrainEngine, slug: string, opts: { chunks: boolean; seal: boolean }) {
  const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(`Big ${slug}`), { sourceId: 'default' });
  const texts = [ONE, TWO];
  const occ = await engine.allocateBodyOccurrenceIds(texts.length);
  const staging = stagingInput({ slug, pageId, mode: 'create' });
  await engine.openBodyStaging(staging);
  await engine.stageSegmentTexts('default', texts, { stagingId: staging.id });
  let byteStart = 0;
  await engine.stageManifestRows(texts.map((text, seq) => {
    const row = manifestRow({ pageId, occurrenceId: occ[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id });
    byteStart += text.body.byteLength;
    return row;
  }));
  if (opts.chunks) await engine.stageSegmentChunks(pageId, 1, texts.map((text, i) => chunk(occ[i]!, 0, textOf(text))));
  await engine.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
  await engine.setBodyStagingState(staging.id, 'committed');
  if (opts.seal) await engine.sealSegmentedPage(pageId);
  return pageId;
}

const PAGES: Record<string, string> = {
  'notes/rivers': '---\ntype: note\ntitle: Rivers\n---\n\nRivers carry water and silt to the sea. The delta grows where the river slows.\n',
  'notes/mountains': '---\ntype: note\ntitle: Mountains\n---\n\nMountains rise where plates meet. Snow on the peaks feeds the rivers below.\n',
};

describe('c1 carry: embed --stale reads on a fresh brain', () => {
  parityTest('embed --stale after an import with no embedding embeds every imported chunk', {
    methods: ['countEmbedPendingProjections', 'countArchivedEmbeddingWork', 'upsertChunks', 'getChunks'],
    // Merged tree: the per-page lease is served now, so the embed gets further. The next Rust stop is the content-drift
    // sweep after the embed: lockState (content-drift-sweep.ts:106) locks its config cursor row through `executeRaw`
    // inside a transaction, which the Rust engine refuses; the embed prints a warning and swallows it. The chunks are
    // embedded on every arm. When the sweep's cursor lock is typed, this marker comes off and the pin below becomes 2.
    rustKnownGap: { reason: 'content-drift-sweep.ts:106 lockState reads its cursor row through executeRaw', error: /executeRaw[\s\S]*transaction/ },
  }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const root = writeTree(PAGES);
    await runImport(engine, [root, '--no-embed']);
    const before = await engine.getChunks('notes/rivers', { sourceId: 'default' });
    const result = await withStub(async (sent) => {
      const out = await runEmbedCore(engine, { stale: true });
      return { embedded: out.embedded, skipped: out.skipped, total_chunks: out.total_chunks, pages_processed: out.pages_processed, failures: out.failures, sent: sent.length };
    });
    const stored: Record<string, Array<{ chunk_index: number; embedded: boolean }>> = {};
    for (const slug of Object.keys(PAGES)) {
      stored[slug] = (await engine.getChunks(slug, { sourceId: 'default' })).map(c => ({ chunk_index: c.chunk_index, embedded: c.embedded_at !== null }));
    }
    expect(refused).toEqual([]);
    expect(before.length).toBeGreaterThan(0);
    expect(Object.values(stored).flat().every(c => c.embedded)).toBe(true);
    return { result, stored };
  });

  parityTest('the pending-projection reads answer the same for each page kind and scope', {
    methods: ['countArchivedEmbeddingWork', 'countEmbedPendingProjections', 'listEmbedPendingProjections', 'listEmbedProjectionRepairPages', 'readPageIsSegmented', 'readSegmentedEmbedPage'],
  }, async (raw, backend) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    await engine.putPage('notes/inline', { type: 'note', title: 'Inline', compiled_truth: 'An inline page about otters.', timeline: '' }, { sourceId: 'default' });
    await engine.putPage('notes/skipped', { type: 'note', title: 'Skipped', compiled_truth: 'A skipped page.', timeline: '', frontmatter: { embed_skip: true } }, { sourceId: 'default' });
    const unsealed = await segmented(engine, 'notes/big-unsealed', { chunks: false, seal: false });
    const sealed = await segmented(engine, 'notes/big-sealed', { chunks: true, seal: true });
    await createSource(engine, backend, 'old');
    await engine.putPage('old/page', { type: 'note', title: 'Old', compiled_truth: 'A page of an archived source.', timeline: '' }, { sourceId: 'old' });
    await archiveSource(engine, backend, 'old');
    const inlineId = Number((await engine.getPage('notes/inline', { sourceId: 'default' }))!.id);

    const scopes = {
      all: {},
      active: { activeSourcesOnly: true },
      existing: { existingChunksOnly: true },
      old: { sourceId: 'old' },
      stale: { stale: { column: 'embedding' } },
      staleSig: { activeSourcesOnly: true, stale: { column: 'embedding', signature: 'sig-other', includeNullSignature: true } },
    };
    const counts: Record<string, number> = {};
    const lists: Record<string, unknown> = {};
    const repair: Record<string, string[]> = {};
    for (const [name, scope] of Object.entries(scopes)) {
      counts[name] = await engine.countEmbedPendingProjections(scope);
      lists[name] = await engine.listEmbedPendingProjections(scope, 10);
      const rows = await engine.listEmbedProjectionRepairPages(scope, 0, 10);
      repair[name] = rows.map(r => `${r.source_id}:${r.slug}`);
      if (rows.length > 0) {
        expect(rows.every(r => typeof r.id === 'number')).toBe(true);
        repair[`${name}>first`] = (await engine.listEmbedProjectionRepairPages(scope, rows[0]!.id, 10)).map(r => `${r.source_id}:${r.slug}`);
      }
    }
    lists.firstOnly = await engine.listEmbedPendingProjections({}, 1);
    const archived = {
      embedding: await engine.countArchivedEmbeddingWork({ column: 'embedding' }),
      nullColumn: await engine.countArchivedEmbeddingWork({ column: null }),
      unsealed: await engine.countArchivedEmbeddingWork({ column: 'embedding', includeUnsealed: true }),
      otherSource: await engine.countArchivedEmbeddingWork({ sourceId: 'default', column: 'embedding' }),
      signature: await engine.countArchivedEmbeddingWork({ signature: 'sig-other', includeNullSignature: true, column: 'embedding' }),
    };
    const isSegmented = {
      unsealed: await engine.readPageIsSegmented(unsealed),
      sealed: await engine.readPageIsSegmented(sealed),
      inline: await engine.readPageIsSegmented(inlineId),
      missing: await engine.readPageIsSegmented(999_999),
    };
    const page = (row: Awaited<ReturnType<BrainEngine['readSegmentedEmbedPage']>>) => row && { ...row, id: row.id === sealed ? '<sealed>' : row.id };
    const embedPage = {
      byId: page(await engine.readSegmentedEmbedPage({ id: sealed })),
      bySlug: page(await engine.readSegmentedEmbedPage({ sourceId: 'default', slug: 'notes/big-sealed' })),
      unsealed: await engine.readSegmentedEmbedPage({ id: unsealed }),
      inline: await engine.readSegmentedEmbedPage({ sourceId: 'default', slug: 'notes/inline' }),
      missing: await engine.readSegmentedEmbedPage({ id: 999_999 }),
    };
    expect(refused).toEqual([]);
    expect(isSegmented).toEqual({ unsealed: true, sealed: true, inline: false, missing: false });
    expect(embedPage.byId?.body_storage).toBe('segmented');
    expect(embedPage.unsealed).toBeNull();
    expect(counts.all).toBeGreaterThan(0);
    return { counts, lists, repair, archived, isSegmented, embedPage };
  });
});

// The reads case is served by the Rust store. A readiness read that starts refusing would end that case on a typed
// refusal, which the harness counts as a stop, not a failure; this pin fails instead. Carry alone, the embed case fails
// on the Rust arm at the per-page lease (page-embedding-lease.ts:87, minion_queue), which the embed swallows; on the
// merged tree it is a rustKnownGap at the content-drift sweep's cursor lock (content-drift-sweep.ts:106).
test('the Rust arm compares the reads case of this file and stops nothing on a typed refusal', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-embed-stale-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
