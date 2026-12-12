/**
 * BrainEngine parity — `listExtractionPendingPages`, the unverified auto-extracted page list of the `extraction_pending`
 * op that ran through `executeRaw` (engine-sql/cli-reads-ops.ts). The donor file's other cases (cut 6.x) are not ported here.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the list returns the same observable result on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1): scope, order, paging, held, pinned and archived pages,
 *    the source field read as text, and the caller page policy applied before the limit.
 *  - Regression: an engine that answers it differently changes what `extraction_pending` reports, or lists a private
 *    page to a caller who cannot read it.
 *  - Why existing coverage misses it: the statement ran through `executeRaw`, which the parity cases cannot call (D18).
 *  - Seam: none. Typed methods only; generated values (timestamps) are compared by shape. Row order is the engine's own
 *    created_at DESC order, never re-sorted.
 */
import { describe, expect, test } from 'bun:test';
import { archiveSource, createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { EXTRACTION_PROVENANCE_KEY, EXTRACTION_STATUS_KEY, PROVENANCE_AUTO_EXTRACTED, STATUS_UNVERIFIED } from '../../src/core/extraction-review.ts';

const { parityTest } = parityArms(testBackends());

const TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/;

const note = (title: string, body: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
  ({ type: type as 'note', title, compiled_truth: body, frontmatter });

describe('engine parity: extraction pending pages', () => {
  parityTest('listExtractionPendingPages lists unverified auto-extracted pages in scope, newest first', { methods: ['listExtractionPendingPages'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const pending = { [EXTRACTION_PROVENANCE_KEY]: PROVENANCE_AUTO_EXTRACTED, [EXTRACTION_STATUS_KEY]: STATUS_UNVERIFIED, source: 'meetings/2026-04-03' };
    // The read serves sealed pages only (buildVisibilityClause), so each page is sealed; one stays unsealed.
    const sealedPage = (slug: string, fm: Record<string, unknown>, opts?: { sourceId?: string }) =>
      seedPage(engine, { slug, input: note(slug, 'body', fm, 'person'), chunks: [chunk(0, 'body')] }, opts);
    // Seal order: default (older), other, default (newer). The other source's page lands BETWEEN the two default pages, so
    // global newest-first (default:newer, other, default:older) differs from both ascending and descending source grouping.
    await sealedPage('people/older-example', pending);
    await sealedPage('people/verified-example', { ...pending, [EXTRACTION_STATUS_KEY]: 'verified' });
    await engine.putPage('people/unsealed-example', note('Unsealed', 'u', pending, 'person'));
    await sealedPage('people/other-example', pending, { sourceId: 'other' });
    await sealedPage('people/newer-example', pending);
    const view = (rows: Awaited<ReturnType<BrainEngine['listExtractionPendingPages']>>) => {
      for (const r of rows) expect(String(r.created_at)).toMatch(TS);
      return rows.map(({ created_at: _at, ...r }) => r);
    };
    const scoped = await engine.listExtractionPendingPages({ sourceId: 'default', limit: 10, offset: 0 });
    expect(scoped.map(r => r.slug)).toEqual(['people/newer-example', 'people/older-example']);
    const federated = await engine.listExtractionPendingPages({ sourceIds: ['default', 'other'], limit: 10, offset: 0 });
    // The federated read is ONE global created_at DESC list: the other source's page sits between the two default pages,
    // so neither source-ascending nor source-descending grouping yields this order.
    expect(federated.map(r => `${r.source_id}:${r.slug}`)).toEqual(['default:people/newer-example', 'other:people/other-example', 'default:people/older-example']);
    const paged = await engine.listExtractionPendingPages({ sourceId: 'default', limit: 1, offset: 1 });
    expect(paged.map(r => r.slug)).toEqual(['people/older-example']);
    // Federated paging pages that same global list.
    const federatedPaged = await engine.listExtractionPendingPages({ sourceIds: ['default', 'other'], limit: 1, offset: 1 });
    expect(federatedPaged.map(r => `${r.source_id}:${r.slug}`)).toEqual(['other:people/other-example']);
    return { scoped: view(scoped), federated: view(federated), paged: view(paged), federatedPaged: view(federatedPaged) };
  });

  parityTest('listExtractionPendingPages skips held, pinned and archived pages and reads the source field as text', { methods: ['listExtractionPendingPages'] }, async (engine, backend) => {
    await createSource(engine, backend, 'old');
    const pending = { [EXTRACTION_PROVENANCE_KEY]: PROVENANCE_AUTO_EXTRACTED, [EXTRACTION_STATUS_KEY]: STATUS_UNVERIFIED };
    const sealedPage = (slug: string, fm: Record<string, unknown>, opts?: { sourceId?: string }) =>
      seedPage(engine, { slug, input: note(slug, 'body', fm, 'person'), chunks: [chunk(0, 'body')] }, opts);
    await sealedPage('people/no-source', pending);
    await sealedPage('people/number-source', { ...pending, source: 5 });
    await sealedPage('people/object-source', { ...pending, source: { b: 1, a: [true, null] } });
    await sealedPage('people/held', { ...pending, quarantine: 'x' });
    await sealedPage('people/pinned', { ...pending, pinned_question: 'q' });
    await sealedPage('people/archived', { ...pending, source: 'x' }, { sourceId: 'old' });
    await archiveSource(engine, backend, 'old');
    const rows = await engine.listExtractionPendingPages({ limit: 10, offset: 0 });
    for (const r of rows) expect(String(r.created_at)).toMatch(TS);
    // The unscoped read keeps the engine's own order (created_at DESC: the last page sealed first), compared as returned.
    expect(rows.map(r => r.slug)).toEqual(['people/object-source', 'people/number-source', 'people/no-source']);
    return rows.map(({ created_at: _at, ...r }) => r);
  });

  parityTest('listExtractionPendingPages applies the caller page policy before its limit', { methods: ['listExtractionPendingPages'] }, async (engine) => {
    const pending = { [EXTRACTION_PROVENANCE_KEY]: PROVENANCE_AUTO_EXTRACTED, [EXTRACTION_STATUS_KEY]: STATUS_UNVERIFIED };
    const sealedPage = (slug: string, frontmatter: Record<string, unknown>) =>
      seedPage(engine, { slug, input: note(slug, 'body', { ...pending, ...frontmatter }, 'person'), chunks: [chunk(0, 'body')] });
    // The private page sorts first by its newer id; applying the policy after LIMIT would return no public page.
    await sealedPage('people/open-example', {});
    await sealedPage('people/private-example', { visibility: 'private' });
    const local = await engine.listExtractionPendingPages({ sourceId: 'default', limit: 10, offset: 0 });
    const hidden = await withCallerAccess({ hidePrivate: true }, () =>
      engine.listExtractionPendingPages({ sourceId: 'default', excludePrivate: true, limit: 1, offset: 0 }));
    expect(local.map(r => r.slug)).toEqual(['people/private-example', 'people/open-example']);
    expect(hidden.map(r => r.slug)).toEqual(['people/open-example']);
    return { local: local.map(r => r.slug), hidden: hidden.map(r => r.slug) };
  });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/cli-reads-ops.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
