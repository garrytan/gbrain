/**
 * C1 carry parity: the large-page guard a remote put_page (and an upload's replace commit) runs before the write is
 * queued (persistence/large-page-guard.ts assertLargePageAdmission), on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the guard measures the stored body the same way on every engine and so gives the same answer: a forced
 *    replacement of a page over the inline read size without expected_revision is refused (revision_required); a
 *    replacement under half the stored body is refused (page_shrink_refused) unless allow_shrink is true; a page at or
 *    under the inline read size, a missing page, a soft-deleted page and an intent with no content all pass. The
 *    refusals carry the same code, message, suggestion, detail and fix bytes on every arm. Segmented pages are
 *    measured by body_bytes.
 *  - Regression: the guard read the stored size with raw SQL, so on a Rust brain every remote put_page that carried
 *    content stopped on engine_capability_missing before the write was queued. The SQL engines keep that statement
 *    byte for byte; the Rust engine reads the same size through its typed member (readStoredBodyBytes).
 *  - Why existing coverage misses it: test/engine-parity/large-page.test.ts reads the typed member directly; the
 *    guard itself never ran on the Rust arm.
 *  - Seam: none. Real engines and the real guard.
 *
 * Strict: a typed `engine_capability_missing` from the guard is a failure, not an accepted Rust refusal.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { DEFAULT_INLINE_BODY_BYTES } from '../../src/core/ops/get-page-body.ts';
import { assertLargePageAdmission } from '../../src/core/persistence/large-page-guard.ts';
import { parityArms } from './harness.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const NOTE = { type: 'note' as const, title: 'Guard note' };
// Over the inline read size, with multi-byte characters so a character count and a byte count differ.
const LARGE_TRUTH = 'é large body line\n'.repeat(Math.ceil((DEFAULT_INLINE_BODY_BYTES + 4096) / 19));
const LARGE_TIMELINE = '- 2026-01-01 € event\n';
const LARGE_BYTES = Buffer.byteLength(LARGE_TRUTH) + Buffer.byteLength(LARGE_TIMELINE);
const SEGMENT = segmentText(`# Part\n${'segment line of the large page\n'.repeat(Math.ceil((DEFAULT_INLINE_BODY_BYTES / 2 + 4096) / 31))}`);

type Outcome = { passed: true } | { code: unknown; message: string; suggestion: unknown; detail: unknown; fix: unknown };

async function guard(engine: BrainEngine, slug: string, intent: Record<string, unknown>): Promise<Outcome> {
  try {
    await assertLargePageAdmission(engine, slug, 'default', intent);
    return { passed: true };
  } catch (error) {
    const e = error as { code?: unknown; message: string; suggestion?: unknown; detail?: unknown; fix?: unknown };
    if (e.code === 'engine_capability_missing') throw new Error(`large-page guard: typed refusal is a parity failure: ${e.message}`);
    if (e.code !== 'revision_required' && e.code !== 'page_shrink_refused') throw error;
    return { code: e.code, message: e.message, suggestion: e.suggestion ?? null, detail: e.detail ?? null, fix: e.fix ?? null };
  }
}

parityTest('the large-page guard measures stored pages and refuses the same replacements with the same bytes on every engine', {
  methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging',
    'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'transaction', 'readStoredBodyBytes'],
  timeout: 120_000,
}, async (engine) => {
  await engine.putPage('notes/guard-large', { ...NOTE, compiled_truth: LARGE_TRUTH, timeline: LARGE_TIMELINE });
  await engine.putPage('notes/guard-small', { ...NOTE, compiled_truth: 'small body', timeline: '' });
  await engine.putPage('notes/guard-gone', { ...NOTE, compiled_truth: LARGE_TRUTH, timeline: '' });
  await engine.softDeletePage('notes/guard-gone');
  await publishSegmentedPage(engine, 'notes/guard-segmented', [SEGMENT, SEGMENT]);

  const half = 'x'.repeat(Math.floor(LARGE_BYTES / 2) - 10);
  const outcomes = {
    forcedUnrevisioned: await guard(engine, 'notes/guard-large', { content: 'short', force: true }),
    shrinkRevisioned: await guard(engine, 'notes/guard-large', { content: half, expected_revision: 1 }),
    shrinkUnforced: await guard(engine, 'notes/guard-large', { content: 'short' }),
    shrinkAllowed: await guard(engine, 'notes/guard-large', { content: 'short', expected_revision: 1, allow_shrink: true }),
    fullSize: await guard(engine, 'notes/guard-large', { content: `${half}${half}`, expected_revision: 1 }),
    uploadShrink: await guard(engine, 'notes/guard-large', { body_ref: { bytes: 100 }, expected_revision: 1 }),
    small: await guard(engine, 'notes/guard-small', { content: 'x', force: true }),
    gone: await guard(engine, 'notes/guard-gone', { content: 'x', force: true }),
    missing: await guard(engine, 'notes/guard-missing', { content: 'x', force: true }),
    noContent: await guard(engine, 'notes/guard-large', { force: true }),
    segmentedShrink: await guard(engine, 'notes/guard-segmented', { content: 'short', expected_revision: 1 }),
  };
  expect((outcomes.forcedUnrevisioned as { code?: unknown }).code).toBe('revision_required');
  expect((outcomes.shrinkRevisioned as { code?: unknown }).code).toBe('page_shrink_refused');
  expect((outcomes.shrinkUnforced as { code?: unknown }).code).toBe('page_shrink_refused');
  expect((outcomes.uploadShrink as { code?: unknown }).code).toBe('page_shrink_refused');
  expect((outcomes.segmentedShrink as { code?: unknown }).code).toBe('page_shrink_refused');
  expect((outcomes.shrinkRevisioned as { detail?: unknown }).detail)
    .toBe(JSON.stringify({ stored_bytes: LARGE_BYTES, content_bytes: half.length, min_bytes: Math.ceil(LARGE_BYTES / 2) }));
  expect((outcomes.segmentedShrink as { detail?: string }).detail).toContain(`"stored_bytes":${SEGMENT.body.byteLength * 2}`);
  for (const key of ['shrinkAllowed', 'fullSize', 'small', 'gone', 'missing', 'noContent'] as const) expect({ key, outcome: outcomes[key] }).toEqual({ key, outcome: { passed: true } });
  // The typed member the Rust guard reads answers the size the SQL engines' statement measures.
  const stored = await engine.readStoredBodyBytes('notes/guard-large', 'default');
  expect(stored).toBe(LARGE_BYTES);
  return { outcomes, stored };
});
