/**
 * `gbrain reindex-frontmatter --slug-prefix <p>` failed every time with
 * "invalid escape string": the LIKE clause said ESCAPE '\\\\' in the TS source,
 * which reaches SQL as two backslashes, while the prefix itself is escaped with
 * one. Unscoped runs never built that clause, so only the prefix path broke.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { backfillEffectiveDate } from '../src/core/backfill-effective-date.ts';
import { runReindexFrontmatter } from '../src/commands/reindex-frontmatter.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

const seed = async (slug: string, date: string) => engine.executeRaw(
  `INSERT INTO pages (slug, type, title, compiled_truth, page_kind, frontmatter, effective_date)
   VALUES ($1, 'note', $1, 'body', 'markdown', $2::jsonb, NULL)`,
  [slug, { event_date: date }],
);
const dates = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; d: string | null }>(
  `SELECT slug, to_char(effective_date, 'YYYY-MM-DD') AS d FROM pages ORDER BY slug`)).map(r => [r.slug, r.d]));

beforeEach(async () => {
  await (engine as any).db.exec('DELETE FROM pages');
  await seed('meetings/standup-example', '2024-06-01');
  await seed('meetings/retro-example', '2024-06-02');
  await seed('notes/idea-example', '2024-06-03');
  await seed('a_b/under-example', '2024-06-04');
  await seed('axb/wild-example', '2024-06-05');
  await seed('100%/pct-example', '2024-06-06');
});

describe('reindex-frontmatter --slug-prefix', () => {
  test('a dry run scoped to a prefix examines only that prefix instead of throwing', async () => {
    const result = await runReindexFrontmatter(engine, { dryRun: true, json: true, slugPrefix: 'meetings/' });
    expect(result.status).toBe('dry_run');
    expect(result.examined).toBe(2);
    expect(await dates()).toMatchObject({ 'meetings/standup-example': null, 'notes/idea-example': null });
  });

  test('a real run scoped to a prefix writes those pages and leaves the rest untouched', async () => {
    const result = await backfillEffectiveDate(engine, { slugPrefix: 'meetings/' });
    expect(result.examined).toBe(2);
    expect(await dates()).toEqual({
      '100%/pct-example': null, 'a_b/under-example': null, 'axb/wild-example': null,
      'meetings/retro-example': '2024-06-02', 'meetings/standup-example': '2024-06-01', 'notes/idea-example': null,
    });
  });

  test('_ and % in a prefix are literal, not wildcards', async () => {
    expect((await backfillEffectiveDate(engine, { dryRun: true, slugPrefix: 'a_b/' })).examined).toBe(1);
    expect((await backfillEffectiveDate(engine, { dryRun: true, slugPrefix: '100%/' })).examined).toBe(1);
  });

  test('a prefix that matches nothing examines nothing, and an unscoped run still sees every page', async () => {
    expect((await backfillEffectiveDate(engine, { dryRun: true, slugPrefix: 'nothing-here/' })).examined).toBe(0);
    expect((await backfillEffectiveDate(engine, { dryRun: true })).examined).toBe(6);
  });
});
