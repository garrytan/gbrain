/**
 * `enrich --dry-run` and `extract-conversation-facts --dry-run` preview every page they would work on, on the read-only
 * engine the CLI opens for `--dry-run` (#12116), and report what the same dry run reports on a writable engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: a dry run of either command reads its candidates and counts them; it needs no database write, so the
 *     read-only engine changes nothing about its answer.
 *  2. Regression: both commands took their per-page `withRefreshingLock` before looking at the page, also in a dry run.
 *     Since #12116 the guard refuses `acquireCycleLock`, so every page failed: enrich reported no candidate looked at
 *     and exited 0, extract-conversation-facts reported 0 segments and a $0 estimate and exited 1. Both tests fail on master.
 *  3. Existing coverage: read-only-nowrite-guard pins that dry runs write nothing; the enrich and
 *     extract-conversation-facts suites run their dry runs on a writable engine. Neither runs the two together.
 *  4. Seam: none. The exported core functions run on `createReadOnlyEngine`, the wrapper the CLI's connection uses.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { runEnrichCore } from '../src/commands/enrich.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`dry-run previews on the read-only engine (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.putPage('people/alice-example', {
      type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example runs the widget programme.', timeline: '',
    } as never);
    await engine.putPage('conversations/team-sync', {
      type: 'conversation', title: 'Team sync', timeline: '',
      compiled_truth: [
        '**Alice Example** (2026-10-01 9:00 AM): The widget launch moves to November.',
        '**Bob Example** (2026-10-01 9:01 AM): Agreed, I will tell Acme Example.',
        '**Alice Example** (2026-10-01 9:02 AM): Please also book the review.',
      ].join('\n'),
    } as never);
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('enrich --dry-run looks at every candidate, as it does on a writable connection', async () => {
    const preview = (e: BrainEngine) => runEnrichCore(e, { sourceId: 'default', dryRun: true, types: ['person'] } as never);
    const summary = (r: Awaited<ReturnType<typeof preview>>) => ({
      candidates: r.candidates_considered, failed: r.pages_failed,
      looked_at: (r.would_enrich ?? 0) + r.pages_skipped_insufficient,
    });
    const writable = summary(await preview(engine));
    expect(writable).toEqual({ candidates: 1, failed: 0, looked_at: 1 });
    expect(summary(await preview(createReadOnlyEngine(engine, 'connect:read_only')))).toEqual(writable);
  }, 120_000);

  test('extract-conversation-facts --dry-run counts the same pages and segments, as it does on a writable connection', async () => {
    const preview = (e: BrainEngine) => runExtractConversationFactsCore(e, { sourceId: 'default', dryRun: true } as never);
    const summary = (r: Awaited<ReturnType<typeof preview>>) => ({
      processed: r.pages_processed, segments: r.segments_processed,
      failed: ((r as { failed_pages?: Array<{ slug: string; error: string }> }).failed_pages ?? []).map(p => `${p.slug}: ${p.error}`),
    });
    const writable = summary(await preview(engine));
    expect(writable).toEqual({ processed: 1, segments: 1, failed: [] });
    expect(summary(await preview(createReadOnlyEngine(engine, 'connect:read_only')))).toEqual(writable);
  }, 120_000);
});
