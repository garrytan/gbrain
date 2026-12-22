/**
 * #12365: a take appended to a page never takes the row number of a take stored only in the database.
 *
 * Protects: on an unmanaged brain `consolidate` stores the take it promotes from facts in the `takes` table and not in
 * the page's takes fence. `think --take`, `takes extract --from-pages` (from the page's file, and from the database when
 * write-through is off) and the md-first supersede number their new rows past it, so its claim, id and holder stay and
 * its facts still point at it. Stored fact rows are passed over too, as `takes_add` does. A `consolidate` run that
 * overlaps an append, in either order, stores its take under another number, and an append without a named source reads
 * the numbers of the page whose file it writes.
 * Fails when: a writer numbers from the fence text alone, and the mirror upsert (ON CONFLICT (page_id, row_num) DO
 * UPDATE) writes the new claim over the stored take; or a writer reads the used numbers and stores its row later without
 * holding the page's take-number lock in between.
 * Seams: `__setChatTransportForTests` (stub classifier, no paid call); an engine proxy that starts the other writer right
 * after a writer read the used numbers. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { extractTakes } from '../src/core/cycle/extract-takes.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractTakesFromPages } from '../src/core/extract-takes-from-pages.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { parseTakesFence } from '../src/core/takes-fence.ts';
import { supersedeTakeOnPage } from '../src/core/takes-write.ts';
import { persistTakeFromSynthesis } from '../src/core/think/persist-take.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SLUG = 'concepts/alice-example-outlook';
const FENCED: Array<[number, string]> = [[1, 'Alice Example ships weekly'], [2, 'Alice Example joins Acme Example']];
const PROMOTED = 'Alice Example prefers async meetings';
const THINK_CLAIM = 'Alice Example will run the 2027 offsite.';
const EXTRACTED = ['Alice Example mentors new hires', 'Alice Example will publish a book'];
const PAGE = `---
type: concept
title: Alice Example outlook
---

# Alice Example outlook

${'Alice Example leads widget design at Acme Example and writes long memos about it. '.repeat(4)}

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
${FENCED.map(([row, claim]) => `| ${row} | ${claim} | bet | world | 0.6 |  | notes |\n`).join('')}<!--- gbrain:takes:end -->
`;

beforeAll(() => {
  configureGateway({ chat_model: 'anthropic:claude-haiku-4-5-20251001', embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536,
    env: { ANTHROPIC_API_KEY: 'test-key', OPENAI_API_KEY: 'sk-test-fake' } });
  __setChatTransportForTests(async () => {
    const text = JSON.stringify(EXTRACTED.map(claim => ({ claim, kind: 'bet', weight: 0.7 })));
    return { text, blocks: [{ type: 'text' as const, text }], stopReason: 'end' as const,
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5-20251001', providerId: 'anthropic' };
  });
});
afterAll(() => { __setChatTransportForTests(null); resetGateway(); });

interface Brain { engine: BrainEngine; root: string; path: string; pageId: number; promotedId: number }

/** Facts about the page with one vector, old enough for `consolidate` to promote the first one. */
async function seedCluster(engine: BrainEngine, facts: string[], axis: number): Promise<void> {
  const vector = `[${Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0)).join(',')}]`;
  for (const [i, fact] of facts.entries()) {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, embedding, embedded_at, embedding_model, embedded_text_hash)
       VALUES ('default', $1, $2, 'fact', 'test', 'world', $3, now() - interval '30 hours', $4::vector, now(), 'openai:text-embedding-3-large', md5($2))`,
      [SLUG, fact, i === 0 ? 1 : 0.8, vector]);
  }
}

/** `engine` that runs `then` once, right after the first statement matching `sql`, inside or outside a transaction. */
function afterStatement(engine: BrainEngine, sql: RegExp, then: () => Promise<void>): BrainEngine {
  let done = false;
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(inner, key) {
      if (key === 'executeRaw') return async (text: string, params?: unknown[]) => {
        const rows = await inner.executeRaw(text, params);
        if (!done && sql.test(text)) { done = true; await then(); }
        return rows;
      };
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => inner.transaction(tx => fn(wrap(tx)));
      const value = Reflect.get(inner, key, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
  return wrap(engine);
}

/** An unmanaged brain whose page holds takes 1 and 2 in its fence, and take 3 in the database only, promoted by `consolidate`. */
async function promotedBrain(databaseUrl: string | undefined, run: (brain: Brain) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-append-stored-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const root = join(home, 'brain'), path = join(root, `${SLUG}.md`);
        mkdirSync(join(root, 'concepts'), { recursive: true });
        writeFileSync(path, PAGE);
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
        await engine.setConfig('sync.repo_path', root);
        expect((await importFromFile(engine, path, `${SLUG}.md`, { noEmbed: true })).status).toBe('imported');
        await extractTakes(engine, { repoPath: root });
        await seedCluster(engine, [PROMOTED, 'Alice Example likes async meetings', 'Alice Example favors async meetings'], 0);
        expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 3, takes_written: 1 });
        const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [SLUG]);
        const [take] = await engine.executeRaw<{ id: number; row_num: number; claim: string }>("SELECT id, row_num, claim FROM takes WHERE page_id = $1 AND holder = 'self'", [id]);
        expect({ row: take?.row_num, claim: take?.claim }).toEqual({ row: 3, claim: PROMOTED });
        expect(parseTakesFence(readFileSync(path, 'utf8')).takes.map(t => t.rowNum)).toEqual([1, 2]);
        await run({ engine, root, path, pageId: Number(id), promotedId: Number(take!.id) });
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const claims = async ({ engine, pageId }: Brain) => (await engine.executeRaw<{ row_num: number; claim: string }>(
  'SELECT row_num, claim FROM takes WHERE page_id = $1 ORDER BY row_num', [pageId])).map(t => [t.row_num, t.claim]);
const fenceRows = (text: string) => parseTakesFence(text).takes.map(t => [t.rowNum, t.claim]);
async function expectPromotedKept({ engine, promotedId }: Brain): Promise<void> {
  expect(await engine.executeRaw('SELECT row_num, claim, kind, holder, active FROM takes WHERE id = $1', [promotedId]))
    .toEqual([{ row_num: 3, claim: PROMOTED, kind: 'fact', holder: 'self', active: true }]);
  expect(await engine.executeRaw('SELECT count(*)::int AS n FROM facts WHERE consolidated_into = $1', [promotedId])).toEqual([{ n: 3 }]);
}
const think = (engine: BrainEngine) => persistTakeFromSynthesis(engine, { answer: THINK_CLAIM, synthesisOk: true } as never, { anchor: SLUG, sourceId: 'default' });
const bootstrap = (engine: BrainEngine) => extractTakesFromPages(engine, { bootstrapEnabled: true, sourceIdFilter: 'default', maxPages: 1, includeCovered: true });

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`${backend}: a take appended past a take consolidate stored`, () => {
    test('think --take keeps the promoted take and its facts, and appends after it', () => promotedBrain(databaseUrl, async brain => {
      const result = await think(brain.engine);
      expect({ row: result.take_row, warnings: result.warnings }).toEqual({ row: 4, warnings: [] });
      await expectPromotedKept(brain);
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, THINK_CLAIM]]);
      expect(fenceRows(readFileSync(brain.path, 'utf8'))).toEqual([...FENCED, [4, THINK_CLAIM]]);
    }), 180_000);

    test('takes extract --from-pages keeps the promoted take and appends every claim after it', () => promotedBrain(databaseUrl, async brain => {
      expect(await bootstrap(brain.engine)).toMatchObject({ claims_extracted: 2, pages_skipped: 0, mirror_warnings: 0 });
      await expectPromotedKept(brain);
      const added = [[4, EXTRACTED[0]], [5, EXTRACTED[1]]];
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], ...added]);
      expect(fenceRows(readFileSync(brain.path, 'utf8'))).toEqual([...FENCED, ...added]);
    }), 180_000);

    test('takes extract --from-pages with write-through off keeps the promoted take', () => promotedBrain(databaseUrl, async brain => {
      await brain.engine.setConfig('sync.write_through', 'false');
      _resetWriteThroughCacheForTest();
      await claimWorktree(brain.engine, 'default', brain.root);
      expect(await bootstrap(brain.engine)).toMatchObject({ claims_extracted: 2, pages_skipped: 0 });
      await expectPromotedKept(brain);
      const added = [[4, EXTRACTED[0]], [5, EXTRACTED[1]]];
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], ...added]);
      expect(fenceRows((await brain.engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!.page.compiled_truth)).toEqual([...FENCED, ...added]);
    }), 180_000);

    test('the md-first supersede keeps the promoted take and numbers the replacement after it', () => promotedBrain(databaseUrl, async brain => {
      const result = await supersedeTakeOnPage({ engine: brain.engine, slug: SLUG, brainDir: brain.root, sourceId: 'default' }, 2, { claim: 'Alice Example stays at Acme Example' });
      expect(result).toMatchObject({ oldRow: 2, newRow: 4 });
      await expectPromotedKept(brain);
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, 'Alice Example stays at Acme Example']]);
      expect(await brain.engine.executeRaw('SELECT superseded_by FROM takes WHERE page_id = $1 AND row_num = 2', [brain.pageId])).toEqual([{ superseded_by: 4 }]);
    }), 180_000);

    const SECOND = 'Alice Example owns the widget roadmap';
    const seedSecond = (engine: BrainEngine) => seedCluster(engine, [SECOND, 'Alice Example runs the widget roadmap', 'Alice Example leads the widget roadmap'], 1);
    const expectBothKept = async (brain: Brain) => {
      await expectPromotedKept(brain);
      expect((await claims(brain)).map(([, claim]) => claim).sort()).toEqual([...FENCED.map(([, claim]) => claim), PROMOTED, SECOND, THINK_CLAIM].sort());
      expect(await brain.engine.executeRaw(`SELECT count(*)::int AS n FROM facts f JOIN takes t ON t.id = f.consolidated_into WHERE t.claim = $1`, [SECOND])).toEqual([{ n: 3 }]);
      const [mine] = await brain.engine.executeRaw<{ row_num: number }>('SELECT row_num FROM takes WHERE page_id = $1 AND claim = $2', [brain.pageId, THINK_CLAIM]);
      expect(fenceRows(readFileSync(brain.path, 'utf8'))).toEqual([...FENCED, [mine!.row_num, THINK_CLAIM]]);
    };

    test('a consolidate run that starts while think --take is numbering stores its take under another number', () => promotedBrain(databaseUrl, async brain => {
      await seedSecond(brain.engine);
      let consolidated: Promise<unknown> = Promise.resolve();
      const engine = afterStatement(brain.engine, /FROM takes WHERE page_id=\$1$/, async () => {
        consolidated = runPhaseConsolidate(brain.engine, {});
        await Promise.race([consolidated, new Promise(resolve => setTimeout(resolve, 1_500))]);
      });
      expect((await think(engine)).warnings).toEqual([]);
      await consolidated;
      await expectBothKept(brain);
    }), 180_000);

    test('think --take that finishes while consolidate is numbering keeps its number and its claim', () => promotedBrain(databaseUrl, async brain => {
      await seedSecond(brain.engine);
      const engine = afterStatement(brain.engine, /MAX\(row_num\)/, async () => { expect((await think(brain.engine)).take_row).toBe(4); });
      expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 3, takes_written: 1 });
      await expectBothKept(brain);
    }), 180_000);

    test('think --take with no named source numbers past the takes of the default source page it writes', () => promotedBrain(databaseUrl, async brain => {
      await brain.engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other', 'other')");
      const twin = await brain.engine.putPage(SLUG, { type: 'concept', title: 'Alice Example twin', compiled_truth: 'Another page.' }, { sourceId: 'other' });
      // An unordered lookup returns the first row on disk: rewriting the default page's row moves it behind the twin.
      await brain.engine.executeRaw('UPDATE pages SET updated_at = now() WHERE id = $1', [brain.pageId]);
      const result = await persistTakeFromSynthesis(brain.engine, { answer: THINK_CLAIM, synthesisOk: true } as never, { anchor: SLUG });
      expect(result.take_row).toBe(4);
      await expectPromotedKept(brain);
      expect(await brain.engine.executeRaw('SELECT count(*)::int AS n FROM takes WHERE page_id = $1', [twin.id])).toEqual([{ n: 0 }]);
    }), 180_000);

    test('think --take also passes over a stored fact row numbered past every take', () => promotedBrain(databaseUrl, async brain => {
      await brain.engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, source_markdown_slug, row_num)
        VALUES ('default', $1, 'Alice Example owns a bicycle', 'fact', 'test', 'world', $1, 6)`, [SLUG]);
      expect((await think(brain.engine)).take_row).toBe(7);
      await expectPromotedKept(brain);
    }), 180_000);
  });
}
