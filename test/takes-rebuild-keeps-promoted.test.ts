/**
 * #13212: `gbrain takes rebuild`, and every other takes reconcile, deleted a take stored only in the database (the one
 * `consolidate` promotes from facts) because the page's takes section does not list it, and left the facts pointing at a
 * missing take. A take goes only when the section once held it. PGLite and Postgres; unmanaged and managed brains.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractTakes, type ExtractTakesResult } from '../src/core/cycle/extract-takes.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withManagedFixtureWrite } from './helpers/managed-e2e-fixture-write.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SLUG = 'people/alice-example', OTHER = 'people/bob-example', CARRIED = 'Bob Example runs the design team';
const PROMOTED = 'Alice Example prefers async meetings';
const SHIPS = 'Alice Example ships weekly', HIRES = 'Alice Example hires a designer', LEAVES = 'Alice Example leaves in spring';
const body = (rows: Array<[number, string]>) => `# Alice Example

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
${rows.map(([n, claim]) => `| ${n} | ${claim} | bet | world | 0.6 |  | notes |\n`).join('')}<!--- gbrain:takes:end -->
`;

const takes = async (engine: BrainEngine, slug = SLUG) => (await engine.executeRaw<{ row_num: number; claim: string }>(
  'SELECT t.row_num, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.row_num', [slug])).map(t => [t.row_num, t.claim]);
const linked = async (engine: BrainEngine) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM facts f JOIN takes t ON t.id = f.consolidated_into'))[0]!.n;
const rebuild = (engine: BrainEngine, slug = SLUG) => operationsByName.takes_rebuild!.handler({ engine, config: { engine: engine.kind }, logger: console, dryRun: false, remote: false,
  sourceId: 'default' } as never, { slug }) as Promise<ExtractTakesResult>;
/** Replaces the page body the way an import does: the body it replaces is kept as a version. */
async function edit(engine: BrainEngine, rows: Array<[number, string]>, slug = SLUG): Promise<void> {
  await engine.createVersion(slug, { sourceId: 'default' });
  await engine.putPage(slug, { type: 'person', title: 'Alice Example', compiled_truth: body(rows), timeline: '' });
}
async function promote(engine: BrainEngine): Promise<void> {
  const vector = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;
  for (const [i, fact] of [PROMOTED, 'Alice Example likes async meetings', 'Alice Example favors async meetings'].entries()) {
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, embedding, embedded_at, embedding_model, embedded_text_hash)
      VALUES ('default', $1, $2, 'fact', 'test', 'world', $3, now() - interval '30 hours', $4::vector, now(), 'openai:text-embedding-3-large', md5($2))`, [SLUG, fact, i === 0 ? 1 : 0.8, vector]);
  }
  expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 3, takes_written: 1 });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  /** An unmanaged brain whose page lists takes 1 and 2, with take 3 promoted by `consolidate`. */
  const brain = (run: (engine: BrainEngine) => Promise<void>) => async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: body([[1, SHIPS], [2, HIRES]]), timeline: '' });
      await rebuild(engine);
      await promote(engine);
      expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[1, SHIPS], [2, HIRES], [3, PROMOTED]], linked: 3 });
      await run(engine);
    } finally { await close(); }
  };

  describe(`${backend}: a takes reconcile keeps a take the section never held`, () => {
    for (const [form, run] of [['takes rebuild', (e: BrainEngine) => rebuild(e)], ['extract takes from the database', (e: BrainEngine) => extractTakes(e, { source: 'db' })]] as const) {
      test(`${form} keeps the promoted take and its facts, and says so`, brain(async engine => {
        for (let i = 0; i < 2; i++) expect(await run(engine)).toMatchObject({ warnings: [], takesUpserted: 2, takesKept: 1 });
        expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[1, SHIPS], [2, HIRES], [3, PROMOTED]], linked: 3 });
        expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ takes_written: 0 });
      }), 180_000);

      test(`${form} still deletes a take the user removed from the section, next to a promoted one`, brain(async engine => {
        await edit(engine, [[2, HIRES]]);
        expect(await run(engine)).toMatchObject({ warnings: [], takesKept: 1 });
        expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[2, HIRES], [3, PROMOTED]], linked: 3 });
      }), 180_000);

      test(`${form} skips a section row that has the promoted take's number, and stores it once it has its own`, brain(async engine => {
        await edit(engine, [[1, SHIPS], [2, HIRES], [3, LEAVES]]);
        for (let i = 0; i < 2; i++) expect((await run(engine)).warnings).toEqual([expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 3 was not indexed')]);
        expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[1, SHIPS], [2, HIRES], [3, PROMOTED]], linked: 3 });
        await edit(engine, [[1, SHIPS], [2, HIRES], [4, LEAVES]]);
        expect(await run(engine)).toMatchObject({ warnings: [] });
        expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[1, SHIPS], [2, HIRES], [3, PROMOTED], [4, LEAVES]], linked: 3 });
      }), 180_000);
    }

    test('a section emptied on purpose deletes its takes and keeps the promoted one', brain(async engine => {
      await edit(engine, []);
      await rebuild(engine);
      expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[3, PROMOTED]], linked: 3 });
    }), 180_000);

    test('a claim changed in the section replaces the take it changed', brain(async engine => {
      await edit(engine, [[1, SHIPS], [2, LEAVES]]);
      expect(await rebuild(engine)).toMatchObject({ warnings: [] });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, LEAVES], [3, PROMOTED]]);
    }), 180_000);

    test('a take promoted under the number of a section row that was not indexed yet is kept', brain(async engine => {
      await engine.executeRaw('DELETE FROM derived_generations');
      await engine.executeRaw('DELETE FROM takes WHERE row_num < 3');
      await engine.executeRaw('UPDATE takes SET row_num = 1');
      const result = await rebuild(engine);
      expect(result.warnings).toEqual([expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 1')]);
      expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[1, PROMOTED], [2, HIRES]], linked: 3 });
    }), 180_000);

    test('a database-only take without facts survives a section added later that numbers a row like it, however often the page changes', brain(async engine => {
      await engine.putPage(OTHER, { type: 'person', title: 'Bob Example', compiled_truth: '# Bob Example\n\nNo takes yet.\n', timeline: '' });
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [OTHER]);
      await engine.addTakesBatch([{ page_id: id, row_num: 1, claim: CARRIED, kind: 'take', holder: 'world', weight: 0.5, active: true }]);
      for (const claims of [[SHIPS], [SHIPS, HIRES], [LEAVES]]) {
        await edit(engine, claims.map((claim, i) => [i + 1, claim]), OTHER);
        expect((await rebuild(engine, OTHER)).warnings).toEqual([expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 1')]);
        expect((await takes(engine, OTHER))[0]).toEqual([1, CARRIED]);
      }
    }), 180_000);

    test('takes a rename moved onto a page, numbered from 100001, are kept next to its own section', brain(async engine => {
      await engine.putPage(OTHER, { type: 'person', title: 'Bob Example', compiled_truth: body([[1, CARRIED], [2, LEAVES]]), timeline: '' });
      await rebuild(engine, OTHER);
      const graded = () => engine.executeRaw("SELECT id, resolved_quality, resolved_source FROM takes WHERE claim = ANY($1::text[]) ORDER BY id", [[CARRIED, LEAVES]]);
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [OTHER]);
      await engine.resolveTake(id, 1, { quality: 'correct', source: 'grader note', resolvedBy: 'system' });
      const before = await graded();
      await engine.executeRaw(`UPDATE takes SET page_id = (SELECT id FROM pages WHERE slug = $1), row_num = 100000 + row_num WHERE page_id = (SELECT id FROM pages WHERE slug = $2)`, [SLUG, OTHER]);
      const moved = [[1, SHIPS], [2, HIRES], [3, PROMOTED], [100001, CARRIED], [100002, LEAVES]];
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 3 });
      expect(await takes(engine)).toEqual(moved);
      await edit(engine, [[2, HIRES]]);
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 3 });
      expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: moved.slice(1), linked: 3 });
      // The next take added by command continues from there in the section itself, so removing that one removes it.
      const NEXT = 'Alice Example keeps the design team';
      await edit(engine, [[2, HIRES], [100003, NEXT]]);
      await rebuild(engine);
      expect(await takes(engine)).toEqual([...moved.slice(1), [100003, NEXT]]);
      await edit(engine, [[2, HIRES]]);
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 3 });
      expect(await takes(engine)).toEqual(moved.slice(1));
      expect(await graded()).toEqual(before);
    }), 180_000);

    test('a stored take whose claim drifted from its own section row is restored from the section', brain(async engine => {
      await engine.executeRaw("UPDATE takes SET claim = 'Drifted claim' WHERE row_num = 2");
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 1 });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
    }), 180_000);

    for (const from of ['database', 'file'] as const) test(`a page stored in segments keeps database-only takes over section rows with their numbers when it is reconciled from its ${from}`, brain(async engine => {
      await engine.setConfig('pages.segmented_storage', 'on');
      const text = `${body([[2, HIRES], [3, LEAVES], [4, SHIPS]])}\n${'A long line of notes that is kept on the page.\n'.repeat(26_000)}`;
      const { page, revision } = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
      await engine.executeRaw('UPDATE takes SET row_num = 9 WHERE row_num = 3');
      await operationsByName.put_page!.handler({ engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as never,
        { slug: SLUG, content: `---\ntype: person\ntitle: Alice Example\n---\n${text}`, expected_revision: revision });
      expect(await engine.executeRaw('SELECT body_storage FROM pages WHERE id = $1', [page.id])).toEqual([{ body_storage: 'segmented' }]);
      await engine.executeRaw('DELETE FROM takes WHERE row_num IN (3, 4)');
      await engine.executeRaw('UPDATE takes SET row_num = 3 WHERE row_num = 9');
      await engine.addTakesBatch([{ page_id: page.id, row_num: 4, claim: CARRIED, kind: 'take', holder: 'world', weight: 0.5, active: true }]);
      for (const rebuild of [false, true]) {
        const repoPath = mkdtempSync(join(tmpdir(), 'gbrain-rebuild-segmented-'));
        try {
          mkdirSync(join(repoPath, 'people'));
          writeFileSync(join(repoPath, `${SLUG}.md`), text);
          const result = await extractTakes(engine, from === 'file' ? { source: 'fs', repoPath, rebuild } : { source: 'db', slugs: [SLUG], rebuild });
          expect(result).toMatchObject({ takesKept: 2, warnings: [expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 3'), expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 4')] });
          expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[2, HIRES], [3, PROMOTED], [4, CARRIED]], linked: 3 });
        } finally { rmSync(repoPath, { recursive: true, force: true }); }
      }
    }), 180_000);

    test('a moved take is kept when the page once listed another take under its number', brain(async engine => {
      await edit(engine, [[1, SHIPS], [2, HIRES], [100001, LEAVES]]);
      await rebuild(engine);
      await edit(engine, [[1, SHIPS], [2, HIRES]]);
      await rebuild(engine);
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
      await engine.addTakesBatch([{ page_id: id, row_num: 100001, claim: CARRIED, kind: 'take', holder: 'world', weight: 0.5, active: true }]);
      await engine.executeRaw("UPDATE takes SET created_at = (SELECT max(snapshot_at) FROM page_versions) - interval '1 millisecond' WHERE claim = $1", [CARRIED]);
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 2 });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED], [100001, CARRIED]]);
      await edit(engine, [[1, SHIPS], [2, HIRES], [100001, LEAVES]]);
      expect((await rebuild(engine)).warnings).toEqual([expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 100001 was not indexed')]);
      expect((await takes(engine))[3]).toEqual([100001, CARRIED]);
    }), 180_000);

    test('a take that shares only its number with a section row is kept once versions of the page were pruned', brain(async engine => {
      await engine.executeRaw("UPDATE takes SET claim = 'Not in any version' WHERE row_num = 2");
      await engine.executeRaw('UPDATE pages SET version_history_gap_at = now()');
      expect((await rebuild(engine)).warnings).toEqual([expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 2 was not indexed')]);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, 'Not in any version'], [3, PROMOTED]]);
    }), 180_000);

    test('a drifted take is restored on a page with more versions than are read, next to an older take the page never listed', brain(async engine => {
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
      await engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, snapshot_at)
        SELECT id, compiled_truth, timeline, frontmatter, now() - n * interval '1 day' FROM pages, generate_series(1, 1001) n WHERE id = $1`, [id]);
      await engine.executeRaw("UPDATE takes SET created_at = now() - interval '9 years' WHERE row_num = 3");
      await engine.executeRaw("UPDATE takes SET claim = 'Drifted claim' WHERE row_num = 2");
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 1 });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
    }), 180_000);

    test('a dry run counts what a run would keep and store, and writes nothing', brain(async engine => {
      await edit(engine, [[1, SHIPS], [3, LEAVES]]);
      const before = await takes(engine);
      expect(await extractTakes(engine, { source: 'db', slugs: [SLUG], rebuild: true, dryRun: true })).toMatchObject({ takesUpserted: 1, takesKept: 1, warnings: [expect.stringContaining('TAKES_ROW_NUM_TAKEN: row 3')] });
      expect(await takes(engine)).toEqual(before);
    }), 180_000);

    test('the page history alone shows that a take was removed', brain(async engine => {
      await engine.executeRaw('DELETE FROM derived_generations');
      await edit(engine, [[1, SHIPS]]);
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[1, SHIPS], [3, PROMOTED]]);
    }), 180_000);

    test('a kept take goes after it is listed once and removed again', brain(async engine => {
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
      await engine.addTakesBatch([{ page_id: id, row_num: 7, claim: LEAVES, kind: 'bet', holder: 'world', weight: 0.6, active: true }]);
      expect(await rebuild(engine)).toMatchObject({ takesKept: 2 });
      await edit(engine, [[1, SHIPS], [2, HIRES], [7, LEAVES]]);
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 1 });
      await edit(engine, [[1, SHIPS], [2, HIRES]]);
      await rebuild(engine);
      expect({ takes: await takes(engine), linked: await linked(engine) }).toEqual({ takes: [[1, SHIPS], [2, HIRES], [3, PROMOTED]], linked: 3 });
    }), 180_000);

    test('a managed brain keeps a take stored only in the database, and a second rebuild writes nothing', () => managedBrain(async ({ engine }) => {
      await rebuild(engine);
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
      await withManagedFixtureWrite(engine, ['default'], tx => tx.addTakesBatch([{ page_id: id, row_num: 3, claim: PROMOTED, kind: 'fact', holder: 'self', weight: 1, active: true }]));
      const requests = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests'))[0]!.n;
      const before = await requests();
      expect(await rebuild(engine)).toMatchObject({ warnings: [], takesKept: 1 });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
      expect(await requests()).toBe(before);
    }, { databaseUrl, setup: async ({ engine }) => {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: body([[1, SHIPS], [2, HIRES]]), timeline: '' });
    } }), 180_000);
  });
}
