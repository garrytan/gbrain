/**
 * The md-first takes appenders that `think --take` and the unmanaged `takes extract --from-pages` use
 * (`addTakeToPage`, `appendTakesToPageMdFirst` in src/core/takes-write.ts) number a new row past every
 * take stored for the page, as the durable takes_add does, not only past the rows of the page's fence.
 *
 * Protects: a take the database holds beyond the fence (unmanaged `consolidate` writes its takes
 * there) keeps its row, id and claim when a take is appended to the page; the appended rows take
 * the next free numbers, in the fence and in the database alike.
 * Fails when: the appenders take the fence's next number, so the mirror upsert (ON CONFLICT
 * (page_id, row_num) DO UPDATE) writes the new claim over the stored take.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { appendTakesToPageMdFirst } from '../src/core/takes-write.ts';
import { persistTakeFromSynthesis } from '../src/core/think/persist-take.ts';
import { parseTakesFence } from '../src/core/takes-fence.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const FENCE = ['## Takes', '', '<!--- gbrain:takes:begin -->', '', '| # | claim | kind | who | weight | since | source |',
  '|---|-------|------|-----|--------|-------|--------|',
  '| 1 | Alice ships weekly | take | world | 0.7 | 2026-01-01 | notes |',
  '| 2 | Alice will join Acme | bet | world | 0.6 | 2026-01-01 | notes |', '<!--- gbrain:takes:end -->'].join('\n');
/** The take unmanaged consolidate promotes from the owner's facts: stored only in the database, after the fence rows. */
const CONSOLIDATED = { row_num: 3, claim: 'Alice prefers async meetings', kind: 'fact', holder: 'self', weight: 0.8, since_date: '2026-02-01', source: 'session-1' };

for (const backend of testBackends()) {
  describe(`${backend}: appended takes number past the takes stored for the page`, () => {
    let engine: BrainEngine;
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-append-stored-'));
    const slugs: string[] = [];

    const seed = async (slug: string) => {
      slugs.push(slug);
      const page = await engine.putPage(slug, { type: 'person', title: 'Alice', compiled_truth: `Alice prose.\n\n${FENCE}\n`, timeline: '' });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Alice ships weekly', kind: 'take', holder: 'world', weight: 0.7, since_date: '2026-01-01', source: 'notes' },
        { page_id: page.id, row_num: 2, claim: 'Alice will join Acme', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2026-01-01', source: 'notes' },
        { page_id: page.id, ...CONSOLIDATED },
      ]);
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const path = join(repo, `${slug}.md`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, serializePageToMarkdown(snapshot.page, snapshot.tags));
      const [consolidated] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1 AND row_num = 3', [page.id]);
      return { pageId: page.id, path, consolidatedId: Number(consolidated.id) };
    };
    const stored = async (pageId: number) => (await engine.executeRaw<{ id: number | bigint; row_num: number; claim: string; holder: string; kind: string }>(
      'SELECT id, row_num, claim, holder, kind FROM takes WHERE page_id = $1 ORDER BY row_num', [pageId])).map(r => ({ ...r, id: Number(r.id), row_num: Number(r.row_num) }));

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      await engine.setConfig('sync.repo_path', repo);
    }, 120_000);

    afterAll(async () => {
      for (const slug of slugs) await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
      await engine.unsetConfig('sync.repo_path');
      await engine.disconnect();
      rmSync(repo, { recursive: true, force: true });
    });

    test('think --take appends at row 4 and leaves the consolidated take 3 as it was', async () => {
      const { pageId, path, consolidatedId } = await seed('people/alice-example-think');
      const result = await persistTakeFromSynthesis(engine, { answer: 'Alice will run the 2027 offsite.', synthesisOk: true, taint_refs: [] },
        { anchor: 'people/alice-example-think', sourceId: 'default' });
      expect(result.warnings).toEqual([]);
      expect(result.take_row).toBe(4);
      const rows = await stored(pageId);
      expect(rows.map(r => [r.row_num, r.claim])).toEqual([[1, 'Alice ships weekly'], [2, 'Alice will join Acme'],
        [3, CONSOLIDATED.claim], [4, 'Alice will run the 2027 offsite.']]);
      expect(rows[2]).toMatchObject({ id: consolidatedId, holder: 'self', kind: 'fact' });
      expect(parseTakesFence(readFileSync(path, 'utf8')).takes.map(t => t.rowNum)).toEqual([1, 2, 4]);
    });

    test('the unmanaged takes bootstrap appends at rows 4 and 5 and leaves take 3 as it was', async () => {
      const { pageId, path, consolidatedId } = await seed('people/alice-example-bootstrap');
      const { rowNums } = await appendTakesToPageMdFirst({ engine, slug: 'people/alice-example-bootstrap', brainDir: repo, sourceId: 'default' }, [
        { claim: 'Alice mentors new hires', kind: 'take', holder: 'brain', weight: 0.6, source: 'cli:takes-bootstrap-from-pages' },
        { claim: 'Alice will publish a book', kind: 'bet', holder: 'brain', weight: 0.3, source: 'cli:takes-bootstrap-from-pages' },
      ]);
      expect(rowNums).toEqual([4, 5]);
      const rows = await stored(pageId);
      expect(rows.map(r => [r.row_num, r.claim])).toEqual([[1, 'Alice ships weekly'], [2, 'Alice will join Acme'],
        [3, CONSOLIDATED.claim], [4, 'Alice mentors new hires'], [5, 'Alice will publish a book']]);
      expect(rows[2]).toMatchObject({ id: consolidatedId, holder: 'self', kind: 'fact' });
      expect(parseTakesFence(readFileSync(path, 'utf8')).takes.map(t => t.rowNum)).toEqual([1, 2, 4, 5]);
    });
  });
}
