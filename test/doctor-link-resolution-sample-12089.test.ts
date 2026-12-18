/**
 * #12089: link_resolution_opportunity decides whether it sampled by the rows
 * it can read, not by the slug index.
 *
 * Protects: the check scans the 1,000 newest live pages in scope; the bound is
 * crossed when there are more live rows in scope than that, which it now
 * counts in the sampled statement itself. The basename index (`getAllSlugs`)
 * holds distinct slugs, so a slug shared across sources shrinks it below the
 * row count, and a soft-deleted page's slug grows it above.
 * Fails when: the boundary uses the slug count (master: two sources, 1,001
 * live rows, 1,000 distinct slugs, the only bare wikilink in the oldest row:
 * "No bare wikilinks found" with no sample note and no `exact: false`;
 * 1,000 live rows plus 5 soft-deleted ones: a sample of "1005 pages" claimed
 * over a complete read).
 *
 * PGLite (the check's SQL is engine-neutral).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkLinkResolutionOpportunity } from '../src/commands/doctor/checks/calibration.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw("INSERT INTO sources(id, name) VALUES ('src-b', 'src-b') ON CONFLICT (id) DO NOTHING");
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

beforeEach(async () => { await engine.executeRaw('DELETE FROM pages'); });

const insertPages = (sourceId: string, from: number, to: number) => engine.executeRaw(
  `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter)
   SELECT $1, 'notes/n-' || g, 'note', 'n', 'plain text', '', '{}'::jsonb FROM generate_series($2::int, $3::int) g`,
  [sourceId, from, to]);

describe('#12089 link_resolution_opportunity sample boundary', () => {
  test('a slug shared across sources: 1,001 rows over 1,000 slugs is a sample of 1,000 of 1,001, inexact', async () => {
    // The oldest row (lowest id) holds the only bare wikilink and shares its slug with a newer row of another source.
    await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter)
      VALUES ('src-b', 'notes/n-1', 'note', 'n', 'see [[n-5]] for the orchard notes', '', '{}'::jsonb)`);
    await insertPages('default', 1, 1000);
    const [count] = await engine.executeRaw<{ rows: number; slugs: number }>(
      'SELECT count(*)::int AS rows, count(DISTINCT slug)::int AS slugs FROM pages WHERE deleted_at IS NULL');
    expect(count).toEqual({ rows: 1001, slugs: 1000 });

    const check = await checkLinkResolutionOpportunity(engine);
    expect(check.message).toContain('(scanned the 1000 most-recent of 1001 pages)');
    expect(check.details).toMatchObject({ exact: false, bound: 'sample', limit: 1000, sampled: 1000, total_pages: 1001 });
  }, 120_000);

  test('scoped to the 1,000-row source the same brain is read completely', async () => {
    await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter)
      VALUES ('src-b', 'notes/n-1', 'note', 'n', 'see [[n-5]] for the orchard notes', '', '{}'::jsonb)`);
    await insertPages('default', 1, 1000);
    const check = await checkLinkResolutionOpportunity(engine, undefined, { sourceIds: ['default'] });
    expect(check.message).not.toContain('scanned the');
    expect(check.details?.exact).not.toBe(false);
  }, 120_000);

  test('soft-deleted pages do not turn a complete read into a claimed sample', async () => {
    await insertPages('default', 1, 1005);
    await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug IN ('notes/n-1', 'notes/n-2', 'notes/n-3', 'notes/n-4', 'notes/n-5')");
    const check = await checkLinkResolutionOpportunity(engine);
    expect(check.message).not.toContain('scanned the');
    expect(check.details?.exact).not.toBe(false);
  }, 120_000);
});
