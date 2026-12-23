/** #13003: a `gbrain migrate` that follows a failed one copies what changed here since, and keeps what changed on the target. */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { takeRows, TAKE_PAGE } from './helpers/migrate-takes-fixture.ts';
import { activeEngine, failOnce, failTargetStatement, migrate, onTarget, output, pageId, source, useTwoBrains } from './helpers/migrate-two-brains.ts';

describe('gbrain migrate copies changed pages when it runs again after a failed run (#13003)', () => {
  useTwoBrains();

  test('copies a timeline entry, tag and raw data added to a page that did not change itself', async () => {
    await failOnce();
    const updated = () => source.executeRaw('SELECT updated_at::text AS at, content_hash FROM pages WHERE slug = $1', [TAKE_PAGE]);
    const page = await updated();
    const id = await pageId(source, TAKE_PAGE);
    await source.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-01-03', 'test', 'added since', '')", [id]);
    await source.executeRaw("INSERT INTO tags (page_id, tag) VALUES ($1, 'added-since')", [id]);
    await source.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'added-since', '{"kept": true}'::jsonb)`, [id]);
    expect(await updated()).toEqual(page);
    await migrate();
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => {
      expect(await target.executeRaw("SELECT summary FROM timeline_entries WHERE summary = 'added since'")).toHaveLength(1);
      expect(await target.getTags(TAKE_PAGE)).toContain('added-since');
      expect((await target.getRawData(TAKE_PAGE, 'added-since')).map(r => r.data)).toEqual([{ kept: true }]);
    });
  }, 120_000);

  test('drops a tag and raw data taken off a page since', async () => {
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    await source.addTag(TAKE_PAGE, 'kept');
    await source.addTag(TAKE_PAGE, 'taken-off');
    await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain' });
    await failOnce();
    await source.removeTag(TAKE_PAGE, 'taken-off');
    await source.executeRaw('DELETE FROM raw_data');
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(async t => [await t.getTags(TAKE_PAGE), await t.getRawData(TAKE_PAGE)])).toEqual([['kept'], []]);
  }, 120_000);

  for (const [table, insert, column] of [
    ['facts', "INSERT INTO facts (source_id, fact, source) VALUES ('default', 'only copy of this fact', 'cli:remember')", 'fact'],
    ['open_loops', "INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector) VALUES ('default', 'k', 'decision_pending', 'only copy of this loop', 'manual')", 'summary'],
    ['loop_suppressions', "INSERT INTO loop_suppressions (source_id, kind, value) VALUES ('default', 'sender', 'noreply@example.com')", 'value'],
    ['files', "INSERT INTO files (source_id, filename, storage_path, content_hash) VALUES ('default', 'a.txt', 'only/a.txt', 'h')", 'storage_path'],
  ] as const) test(`never deletes a row added to ${table} on the target since, until --force`, async () => {
    await failOnce();
    const rows = (target: PGLiteEngine) => target.executeRaw(`SELECT ${column} FROM ${table} ORDER BY id`);
    const kept = await onTarget(async target => { await target.executeRaw(insert); return rows(target); });
    await expect(migrate()).rejects.toThrow(`The new database's ${table} table has 1 row that this brain doesn't have`);
    expect(activeEngine()).toBe('postgres');
    expect(await onTarget(rows)).toEqual(kept);
    const before = await takeRows(source);
    await migrate('--force');
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
    expect(await onTarget(rows)).toEqual(await rows(source));
  }, 120_000);

  /** Changes a copied page's rows on the target, but not the page. */
  const changeCopy = () => onTarget(async target => {
    const id = await pageId(target, TAKE_PAGE);
    await target.executeRaw(`UPDATE raw_data SET data = '{"edited": "in the new database"}'::jsonb WHERE page_id = $1`, [id]);
    await target.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-01-04', 'test', 'only in the new database', '')", [id]);
  });

  const copyRows = (target: PGLiteEngine) => target.executeRaw(`SELECT r.data, (SELECT string_agg(t.summary, ',') FROM timeline_entries t WHERE t.page_id = p.id) AS entries
    FROM raw_data r JOIN pages p ON p.id = r.page_id WHERE p.slug = $1`, [TAKE_PAGE]);

  test('keeps raw data and timeline entries changed on the target since', async () => {
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain' });
    await failOnce();
    await changeCopy();
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(copyRows)).toEqual([{ data: { edited: 'in the new database' }, entries: 'only in the new database' }]);
  }, 120_000);

  test('stops when a page changed on both databases, and never replaces the copy', async () => {
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain' });
    await failOnce();
    await changeCopy();
    await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain, later' });
    for (let run = 0; run < 2; run++) {
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(activeEngine()).toBe('postgres');
      expect(output.join('\n')).toContain(`${TAKE_PAGE}: the copy in the new database changed too`);
      expect(await onTarget(copyRows)).toEqual([{ data: { edited: 'in the new database' }, entries: 'only in the new database' }]);
    }
  }, 120_000);

  test('copies a changed page again until all of it has landed', async () => {
    await failOnce();
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example (new)', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    await source.addTimelineEntry(TAKE_PAGE, { date: '2026-01-02', source: 'test', summary: 'met alice-example', detail: '' });
    const restore = failTargetStatement(sql => sql.includes('DELETE FROM timeline_entries WHERE page_id'), Object.assign(new Error('value rejected by a check'), { code: '23514' }));
    try { await migrate(); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(t => t.executeRaw("SELECT summary FROM timeline_entries WHERE date = '2026-01-02'"))).toEqual([{ summary: 'met alice-example' }]);
  }, 120_000);

  test('copies every page again when --force stopped halfway', async () => {
    await source.putPage('notes/plain-example', { type: 'note', title: 'Plain', compiled_truth: 'plain', timeline: '', frontmatter: {} });
    await failOnce();
    const restore = failTargetStatement(sql => sql === 'DELETE FROM owner_only_marks WHERE row_table <> \'*\'', new Error('Connection terminated unexpectedly'));
    try { await expect(migrate('--force')).rejects.toThrow('Connection terminated'); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
    await migrate('--force');
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(t => t.executeRaw('SELECT count(*)::int AS n FROM pages'))).toEqual(await source.executeRaw('SELECT count(*)::int AS n FROM pages'));
  }, 120_000);

  test('goes on when a page landed but the run died before recording it', async () => {
    await failOnce();
    const manifestPath = join(process.env.GBRAIN_HOME!, '.gbrain', 'migrate-manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), completed_slugs: [], page_digests: {} }));
    expect(await onTarget(t => t.executeRaw('SELECT count(*)::int AS n FROM pages'))).toEqual([{ n: 2 }]);
    const before = await takeRows(source);
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
  }, 120_000);

  test('copies a page the target lost', async () => {
    await source.putPage('notes/plain-example', { type: 'note', title: 'Plain', compiled_truth: 'plain', timeline: '', frontmatter: {} });
    await failOnce();
    await onTarget(t => t.executeRaw("DELETE FROM pages WHERE slug = 'notes/plain-example'"));
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(t => t.executeRaw("SELECT title FROM pages WHERE slug = 'notes/plain-example'"))).toEqual([{ title: 'Plain' }]);
  }, 120_000);
});
