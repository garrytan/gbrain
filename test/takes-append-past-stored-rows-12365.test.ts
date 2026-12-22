/**
 * #12365: a take appended to a page never takes the row number of a take stored only in the database.
 *
 * Protects: on an unmanaged brain `consolidate` stores the take it promotes from facts in the `takes` table and not in
 * the page's takes fence. `think --take`, `takes extract --from-pages` and the md-first supersede number their new rows
 * past it, so its claim, id and holder stay and its facts still point at it. With write-through off, extraction is
 * refused on its page and writes nothing. Stored fact rows are passed over too, as `takes_add` does. A `consolidate` run that
 * overlaps an append, in either order, stores its take under another number, and one that overlaps another run promotes
 * a cluster once. It leaves a page alone, and says so, while the page's file or stored body lists takes that are not
 * stored, and links no fact to a take removed while it runs. Removing a takes section and putting it back, however
 * often, keeps every take stored only in the database. An append without a named source writes the 'default' page or nothing, and keeps an edit saved to the
 * file meanwhile.
 * Fails when: a writer numbers from the fence text alone, and the mirror upsert (ON CONFLICT (page_id, row_num) DO
 * UPDATE) writes the new claim over the stored take; or a writer reads the used numbers and stores its row later without
 * holding the page's take-number lock in between; or a body rebuilt before a take was stored reads as that take's removal.
 * Seams: `__setChatTransportForTests` (stub classifier, no paid call); an engine proxy that starts the other writer right
 * after a writer read the used numbers. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { extractTakes } from '../src/core/cycle/extract-takes.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractTakesFromPages } from '../src/core/extract-takes-from-pages.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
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

/** `engine` that runs `then` right after the first statement matching `sql`, inside or outside a transaction. */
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
      const engine = afterStatement(brain.engine, /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/, async () => { expect((await think(brain.engine)).take_row).toBe(4); });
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

    test('think --take whose page exists only under another source writes nothing', () => promotedBrain(databaseUrl, async brain => {
      const slug = 'concepts/bob-example-outlook';
      await brain.engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other', 'other')");
      const elsewhere = await brain.engine.putPage(slug, { type: 'concept', title: 'Bob Example outlook', compiled_truth: 'Bob Example.' }, { sourceId: 'other' });
      await brain.engine.addTakesBatch([{ page_id: elsewhere.id, row_num: 1, claim: 'Bob Example sails', kind: 'bet', holder: 'world', weight: 0.6, source: 'notes' }]);
      const result = await persistTakeFromSynthesis(brain.engine, { answer: THINK_CLAIM, synthesisOk: true } as never, { anchor: slug });
      expect({ row: result.take_row, refused: result.warnings.some(w => w.includes('page_not_found')) }).toEqual({ row: null, refused: true });
      expect(existsSync(join(brain.root, `${slug}.md`))).toBe(false);
      expect(await claims({ ...brain, pageId: elsewhere.id })).toEqual([[1, 'Bob Example sails']]);
    }), 180_000);

    test('an edit saved to the file while think --take is numbering is kept', () => promotedBrain(databaseUrl, async brain => {
      const engine = afterStatement(brain.engine, /FROM takes WHERE page_id=\$1$/, async () => {
        writeFileSync(brain.path, readFileSync(brain.path, 'utf8').replace('# Alice Example outlook\n', '# Alice Example outlook\n\nSaved by an editor.\n'));
      });
      expect((await think(engine)).take_row).toBe(4);
      const file = readFileSync(brain.path, 'utf8');
      expect(file).toContain('Saved by an editor.');
      expect(fenceRows(file)).toEqual([...FENCED, [4, THINK_CLAIM]]);
      await expectPromotedKept(brain);
    }), 180_000);

    test('think --take refuses when the file is deleted while it is numbering', () => promotedBrain(databaseUrl, async brain => {
      const engine = afterStatement(brain.engine, /FROM takes WHERE page_id=\$1$/, async () => { rmSync(brain.path); });
      const result = await think(engine);
      expect({ row: result.take_row, refused: result.warnings.some(w => w.includes('mirror_unavailable')) }).toEqual({ row: null, refused: true });
      expect(existsSync(brain.path)).toBe(false);
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED]]);
    }), 180_000);

    test('consolidate leaves the facts of a page deleted while it runs unconsolidated', () => promotedBrain(databaseUrl, async brain => {
      await seedSecond(brain.engine);
      const engine = afterStatement(brain.engine, /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/, async () => { await brain.engine.softDeletePage(SLUG, { sourceId: 'default' }); });
      expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 0, takes_written: 0 });
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED]]);
      expect(await brain.engine.executeRaw('SELECT count(*)::int AS n FROM facts WHERE consolidated_at IS NULL AND consolidated_into IS NULL')).toEqual([{ n: 3 }]);
    }), 180_000);

    test('two overlapping consolidate runs promote one cluster once', () => promotedBrain(databaseUrl, async brain => {
      await seedSecond(brain.engine);
      const engine = afterStatement(brain.engine, /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/, async () => { await runPhaseConsolidate(brain.engine, {}); });
      await runPhaseConsolidate(engine, {});
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, SECOND]]);
      expect(await brain.engine.executeRaw(`SELECT count(*)::int AS n FROM facts f JOIN takes t ON t.id = f.consolidated_into WHERE t.claim = $1`, [SECOND])).toEqual([{ n: 3 }]);
    }), 180_000);

    const databaseOnly = async (brain: Brain) => {
      await brain.engine.setConfig('sync.write_through', 'false');
      _resetWriteThroughCacheForTest();
      await claimWorktree(brain.engine, 'default', brain.root);
    };
    const put = async (engine: BrainEngine, content: string) => {
      const { revision } = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
      await operationsByName.put_page!.handler({ engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as never,
        { slug: SLUG, content, expected_revision: revision });
    };
    const dropTakes = async (engine: BrainEngine) => {
      await put(engine, PAGE.slice(0, PAGE.indexOf('## Takes')));
      expect(await engine.executeRaw("SELECT held_reason FROM derived_generations WHERE state = 'held'")).toEqual([{ held_reason: 'fence_absent' }]);
    };

    // One PGLite connection cannot hold two transactions open.
    if (backend === 'postgres') test('restoring a dropped takes section keeps a take whose consolidate transaction began before the drop', () => promotedBrain(databaseUrl, async brain => {
      await databaseOnly(brain);
      await seedSecond(brain.engine);
      const { engine } = brain;
      let lookedUp = false, dropped = false;
      const consolidating = new Proxy(engine, {
        get(inner, key) {
          if (key === 'executeRaw') return async (text: string, params?: unknown[]) => { lookedUp ||= /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/.test(text); return inner.executeRaw(text, params); };
          if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => inner.transaction(async tx => {
            if (lookedUp && !dropped) { dropped = true; await tx.executeRaw('SELECT now()'); await dropTakes(engine); }
            return fn(tx);
          });
          const value = Reflect.get(inner, key, inner);
          return typeof value === 'function' ? value.bind(inner) : value;
        },
      });
      expect((await runPhaseConsolidate(consolidating, {})).details).toMatchObject({ facts_consolidated: 3, takes_written: 1 });
      expect(dropped).toBe(true);
      await put(engine, PAGE);
      await expectPromotedKept(brain);
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, SECOND]]);
      expect(await engine.executeRaw(`SELECT count(*)::int AS n FROM facts f JOIN takes t ON t.id = f.consolidated_into WHERE t.claim = $1`, [SECOND])).toEqual([{ n: 3 }]);
    }), 180_000);

    const refused = (engine: BrainEngine) => expect(bootstrap(engine)).rejects.toMatchObject({ code: 'take_row_collision' });

    test('takes extract --from-pages with write-through off refuses the page of a promoted take and keeps it', () => promotedBrain(databaseUrl, async brain => {
      await databaseOnly(brain);
      await refused(brain.engine);
      await expectPromotedKept(brain);
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED]]);
    }), 180_000);

    test('takes extract --from-pages with write-through off keeps a take consolidate stores while it is rebuilding a dropped takes section', () => promotedBrain(databaseUrl, async brain => {
      await databaseOnly(brain);
      await dropTakes(brain.engine);
      await seedSecond(brain.engine);
      const engine = afterStatement(brain.engine, /resolved_by FROM takes WHERE page_id=\$1 ORDER BY row_num$/,
        async () => { expect((await runPhaseConsolidate(brain.engine, {})).details).toMatchObject({ takes_written: 1 }); });
      await refused(engine);
      await expectPromotedKept(brain);
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, SECOND]]);
    }), 180_000);

    const importWithoutTakes = async ({ engine, path, pageId }: Brain) => {
      await engine.executeRaw('DELETE FROM takes WHERE page_id = $1', [pageId]);
      await engine.executeRaw('DELETE FROM facts');
      writeFileSync(path, readFileSync(path, 'utf8').replace(/^\| 2 \|.*\n/m, ''));
      expect((await importFromFile(engine, path, `${SLUG}.md`, { noEmbed: true })).status).toBe('imported');
    };
    const leftAlone = async (engine: BrainEngine, where: 'file' | 'database', rows: number[]) => {
      const result = await runPhaseConsolidate(engine, {});
      expect(result).toMatchObject({ status: 'warn', details: { facts_consolidated: 0, takes_written: 0, pages_takes_unstored: 1,
        unstored_takes_pages: [{ source_id: 'default', entity_slug: SLUG, where, rows, fix: { argv: ['gbrain', 'takes', 'rebuild', SLUG, '--source-id', 'default'] } }] } });
      expect(result.summary).toContain('left 1 page(s) alone');
    };
    const openFacts = async (engine: BrainEngine) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM facts WHERE consolidated_at IS NULL AND consolidated_into IS NULL'))[0]!.n;
    const lostLinks = async (engine: BrainEngine) => (await engine.executeRaw<{ n: number }>(
      'SELECT count(*)::int AS n FROM facts f WHERE consolidated_into IS NOT NULL AND NOT EXISTS (SELECT 1 FROM takes t WHERE t.id = f.consolidated_into)'))[0]!.n;
    const secondLinked = (engine: BrainEngine) => engine.executeRaw('SELECT t.claim, count(*)::int AS n FROM facts f JOIN takes t ON t.id = f.consolidated_into WHERE t.claim = $1 GROUP BY 1', [SECOND]);

    test('consolidate leaves a page alone whose takes section was imported before its takes were stored', () => promotedBrain(databaseUrl, async brain => {
      await importWithoutTakes(brain);
      await seedSecond(brain.engine);
      await leftAlone(brain.engine, 'file', [1]);
      rmSync(brain.path);
      await leftAlone(brain.engine, 'database', [1]);
      expect({ claims: await claims(brain), open: await openFacts(brain.engine) }).toEqual({ claims: [], open: 3 });
    }), 180_000);

    test('consolidate with write-through off promotes on a page whose old file lists takes the page no longer has, and numbers past them', () => promotedBrain(databaseUrl, async brain => {
      await databaseOnly(brain);
      writeFileSync(brain.path, readFileSync(brain.path, 'utf8').replace(/^\| 2 \|.*$/m, '| 7 | Alice Example once sailed | bet | world | 0.6 |  | notes |'));
      await seedSecond(brain.engine);
      expect((await runPhaseConsolidate(brain.engine, {})).details).toMatchObject({ takes_written: 1 });
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [8, SECOND]]);
    }), 180_000);

    test('removing the takes section and putting it back, twice, keeps every take stored only in the database', () => promotedBrain(databaseUrl, async brain => {
      await databaseOnly(brain);
      await dropTakes(brain.engine);
      await seedSecond(brain.engine);
      expect((await runPhaseConsolidate(brain.engine, {})).details).toMatchObject({ takes_written: 1 });
      for (let round = 0; round < 2; round++) {
        if (round > 0) await dropTakes(brain.engine);
        await put(brain.engine, PAGE);
        await expectPromotedKept(brain);
        expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, SECOND]]);
        expect(await secondLinked(brain.engine)).toEqual([{ claim: SECOND, n: 3 }]);
      }
    }), 180_000);

    const failingMirror = (engine: BrainEngine): BrainEngine => new Proxy(engine, {
      get(inner, key) {
        if (key === 'addTakesBatch') return async () => { throw new Error('forced mirror failure'); };
        if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => inner.transaction(tx => fn(failingMirror(tx)));
        const value = Reflect.get(inner, key, inner);
        return typeof value === 'function' ? value.bind(inner) : value;
      },
    });

    test('consolidate leaves a page alone while its file lists a take whose database write failed, and promotes past it once it is stored', () => promotedBrain(databaseUrl, async brain => {
      await brain.engine.executeRaw('DELETE FROM facts');
      await brain.engine.executeRaw('DELETE FROM takes WHERE id = $1', [brain.promotedId]);
      await seedSecond(brain.engine);
      expect((await think(failingMirror(brain.engine))).warnings.join(' ')).toContain('forced mirror failure');
      expect(fenceRows(readFileSync(brain.path, 'utf8'))).toEqual([...FENCED, [3, THINK_CLAIM]]);
      const first = await runPhaseConsolidate(brain.engine, {});
      await extractTakes(brain.engine, { repoPath: brain.root });
      if (first.details.takes_written === 0) await runPhaseConsolidate(brain.engine, {});
      expect(await claims(brain)).toEqual([...FENCED, [3, THINK_CLAIM], [4, SECOND]]);
      expect(await secondLinked(brain.engine)).toEqual([{ claim: SECOND, n: 3 }]);
      expect(first.details).toMatchObject({ takes_written: 0, unstored_takes_pages: [{ entity_slug: SLUG, where: 'file', rows: [3] }] });
    }), 180_000);

    test('consolidate links no fact to a take removed while it runs', () => promotedBrain(databaseUrl, async brain => {
      await seedCluster(brain.engine, [PROMOTED, 'Alice Example wants async meetings', 'Alice Example asks for async meetings'], 1);
      const engine = afterStatement(brain.engine, /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/, async () => {
        await brain.engine.executeRaw('UPDATE facts SET consolidated_into = NULL, consolidated_at = NULL WHERE consolidated_into = $1', [brain.promotedId]);
        await brain.engine.executeRaw('DELETE FROM takes WHERE id = $1', [brain.promotedId]);
      });
      expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 0, takes_written: 0 });
      expect({ lost: await lostLinks(brain.engine), open: await openFacts(brain.engine), claims: await claims(brain) }).toEqual({ lost: 0, open: 6, claims: FENCED });
      await runPhaseConsolidate(brain.engine, {});
      expect({ lost: await lostLinks(brain.engine), claims: await claims(brain) }).toEqual({ lost: 0, claims: [...FENCED, [3, PROMOTED]] });
      expect(await brain.engine.executeRaw('SELECT t.claim, count(*)::int AS n FROM facts f JOIN takes t ON t.id = f.consolidated_into GROUP BY 1')).toEqual([{ claim: PROMOTED, n: 3 }]);
    }), 180_000);

    test('consolidate links no fact that moved to another page while it runs', () => promotedBrain(databaseUrl, async brain => {
      await seedSecond(brain.engine);
      const engine = afterStatement(brain.engine, /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/, async () => {
        await brain.engine.executeRaw("UPDATE facts SET entity_slug = 'concepts/bob-example-outlook' WHERE consolidated_into IS NULL");
      });
      expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 0, takes_written: 0 });
      expect({ open: await openFacts(brain.engine), claims: await claims(brain) }).toEqual({ open: 3, claims: [...FENCED, [3, PROMOTED]] });
    }), 180_000);

    test('consolidate leaves a page stored in segments alone until the takes its section lists are stored', () => promotedBrain(databaseUrl, async brain => {
      const big = `${PAGE}\n${'A long line of notes that is kept on the page.\n'.repeat(26_000)}`;
      await brain.engine.setConfig('pages.segmented_storage', 'on');
      writeFileSync(brain.path, big);
      expect((await importFromFile(brain.engine, brain.path, `${SLUG}.md`, { noEmbed: true })).status).toBe('imported');
      expect(await brain.engine.executeRaw('SELECT body_storage FROM pages WHERE id = $1', [brain.pageId])).toEqual([{ body_storage: 'segmented' }]);
      await brain.engine.executeRaw('DELETE FROM takes WHERE page_id = $1', [brain.pageId]);
      await brain.engine.executeRaw('DELETE FROM facts');
      await seedSecond(brain.engine);
      const first = await runPhaseConsolidate(brain.engine, {});
      await databaseOnly(brain);
      await put(brain.engine, `${big}One more line.\n`);
      if (first.details.takes_written === 0) await runPhaseConsolidate(brain.engine, {});
      expect(await claims(brain)).toEqual([...FENCED, [3, SECOND]]);
      expect(await secondLinked(brain.engine)).toEqual([{ claim: SECOND, n: 3 }]);
      expect(first.details).toMatchObject({ takes_written: 0, unstored_takes_pages: [{ entity_slug: SLUG, rows: [1, 2] }] });
    }), 180_000);

    test('consolidate promotes on a page stored in segments', () => promotedBrain(databaseUrl, async brain => {
      await databaseOnly(brain);
      await brain.engine.setConfig('pages.segmented_storage', 'on');
      await put(brain.engine, `${PAGE}\n${'A long line of notes that is kept on the page.\n'.repeat(26_000)}`);
      expect(await brain.engine.executeRaw('SELECT body_storage FROM pages WHERE id = $1', [brain.pageId])).toEqual([{ body_storage: 'segmented' }]);
      await seedSecond(brain.engine);
      expect((await runPhaseConsolidate(brain.engine, {})).details).toMatchObject({ takes_written: 1 });
      expect(await claims(brain)).toEqual([...FENCED, [3, PROMOTED], [4, SECOND]]);
    }), 180_000);

    test('consolidate leaves new facts of a take it promoted before unconsolidated when the page is deleted while it runs', () => promotedBrain(databaseUrl, async brain => {
      await seedCluster(brain.engine, [PROMOTED, 'Alice Example wants async meetings', 'Alice Example asks for async meetings'], 1);
      const engine = afterStatement(brain.engine, /FROM takes\s+WHERE page_id = \$1 AND claim = \$2/, async () => { await brain.engine.softDeletePage(SLUG, { sourceId: 'default' }); });
      await runPhaseConsolidate(engine, {});
      expect(await brain.engine.executeRaw('SELECT count(*)::int AS n FROM facts WHERE consolidated_into IS NULL')).toEqual([{ n: 3 }]);
    }), 180_000);

    test('think --take also passes over a stored fact row numbered past every take', () => promotedBrain(databaseUrl, async brain => {
      await brain.engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, source_markdown_slug, row_num)
        VALUES ('default', $1, 'Alice Example owns a bicycle', 'fact', 'test', 'world', $1, 6)`, [SLUG]);
      expect((await think(brain.engine)).take_row).toBe(7);
      await expectPromotedKept(brain);
    }), 180_000);
  });
}
