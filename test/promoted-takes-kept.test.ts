/**
 * A take the removed `consolidate` step promoted from facts is stored in the database and not in its page's takes section.
 *
 * Protects: no write of the page and no takes command deletes such a take or stores another claim over it (#12365, #13212,
 * #13283). A section row with its number is stored, and the promoted take moves to a free number with its id, grade,
 * citations and facts. A take the section once listed is still removed with its row.
 * Fails when: a reconcile reads a missing section row as a removal, or a section row finds its take by number alone.
 * PGLite always, Postgres when DATABASE_URL is set; unmanaged and managed brains.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractTakes, type ExtractTakesResult } from '../src/core/cycle/extract-takes.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { parseTakesFence, renderTakesFence } from '../src/core/takes-fence.ts';
import { addTakeToPage, appendTakesToPageMdFirst, resolveTakeOnPage, supersedeTakeOnPage, updateTakeOnPage } from '../src/core/takes-write.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withManagedFixtureWrite } from './helpers/managed-e2e-fixture-write.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SLUG = 'people/alice-example', PROMOTED = 'Alice Example prefers async meetings';
const SHIPS = 'Alice Example ships weekly', HIRES = 'Alice Example hires a designer', LEAVES = 'Alice Example leaves in spring';
type Row = [number, string];
const NOTES = '# Alice Example\n\nNotes.\n';
const body = (rows: Row[], own: number[] = []) => `${NOTES}\n## Takes\n\n${renderTakesFence(rows.map(([rowNum, claim]) => ({ rowNum, claim, active: true, source: 'notes', weight: 0.6,
  ...(own.includes(rowNum) ? { kind: 'fact' as const, holder: 'self' } : { kind: 'bet' as const, holder: 'world' }) })))}\n`;
const quiet = { info() {}, warn() {}, error() {} };
const op = async (engine: BrainEngine, name: string, params: Record<string, unknown>) => await operationsByName[name]!.handler({ engine, config: { engine: engine.kind, embedding_disabled: true },
  sourceId: 'default', remote: false, dryRun: false, logger: quiet } as never, params) as Record<string, unknown>;
const put = async (engine: BrainEngine, text: string) => {
  const snapshot = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
  return op(engine, 'put_page', { slug: SLUG, content: `---\ntype: person\ntitle: Alice Example\n---\n\n${text}`, ...(snapshot ? { expected_revision: snapshot.revision } : {}) });
};
const rebuild = (engine: BrainEngine) => op(engine, 'takes_rebuild', { slug: SLUG }) as Promise<unknown> as Promise<ExtractTakesResult>;
const takes = async (engine: BrainEngine) => (await engine.executeRaw<{ row_num: number; claim: string }>(
  'SELECT t.row_num, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.row_num', [SLUG])).map(t => [Number(t.row_num), t.claim]);
const own = async (engine: BrainEngine) => (await engine.executeRaw<{ id: number; resolved_quality: string | null; facts: number; cited: number }>(`SELECT t.id, t.resolved_quality,
    (SELECT count(*)::int FROM facts f WHERE f.consolidated_into = t.id) AS facts,
    (SELECT count(*)::int FROM synthesis_evidence s WHERE s.take_page_id = t.page_id AND s.take_row_num = t.row_num) AS cited FROM takes t WHERE t.claim = $1 AND t.kind = 'fact' AND t.holder = 'self'`, [PROMOTED]))
  .map(t => ({ ...t, id: Number(t.id) }));

/** Stores a take and its facts the way `consolidate` did: in one transaction, not in the page. */
async function promote(engine: BrainEngine, row_num: number, managed = false): Promise<void> {
  const write = async (tx: BrainEngine) => {
    const [{ id }] = await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]);
    await tx.addTakesBatch([{ page_id: Number(id), row_num, claim: PROMOTED, kind: 'fact', holder: 'self', weight: 0.5, source: 'session-example', active: true }]);
    await tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, consolidated_at, consolidated_into)
      SELECT 'default', $1, f, 'fact', 'test', 'world', 0.8, now(), (SELECT id FROM takes WHERE claim = $2) FROM unnest($3::text[]) AS f`,
    [SLUG, PROMOTED, [PROMOTED, 'Alice Example likes async meetings', 'Alice Example favors async meetings']]);
    await tx.executeRaw(`UPDATE takes SET resolved_at = now(), resolved_quality = 'correct', resolved_outcome = true, resolved_by = 'grader' WHERE claim = $1`, [PROMOTED]);
    await tx.addSynthesisEvidence([{ synthesis_page_id: Number(id), take_page_id: Number(id), take_row_num: row_num, citation_index: 1 }]);
  };
  await (managed ? withManagedFixtureWrite(engine, ['default'], write) : engine.transaction(write));
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const plain = (run: (engine: BrainEngine) => Promise<void>) => async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try { await run(engine); } finally { await close(); }
  };

  for (const managed of [false, true]) describe(`${backend}, ${managed ? 'managed' : 'unmanaged'}: a promoted take its page's section never listed`, () => {
    const brain = (run: (engine: BrainEngine) => Promise<void>) => managed ? () => managedBrain(({ engine }) => run(engine), { databaseUrl }) : plain(run);
    /** The section lists takes 1 and 2; the database also holds the promoted take 3. */
    const listed = (run: (engine: BrainEngine) => Promise<void>) => brain(async engine => {
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      await promote(engine, 3, managed);
      await run(engine);
    });

    for (const [form, run] of [['takes rebuild', rebuild], ['extract takes', (e: BrainEngine) => extractTakes(e, { source: 'db' })]] as const) {
      test(`${form} keeps it, and a second run finds nothing to do`, listed(async engine => {
        const before = await own(engine);
        for (let i = 0; i < 2; i++) expect(await run(engine)).toMatchObject({ warnings: [] });
        expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
        expect(await own(engine)).toEqual(before);
      }), 180_000);
    }

    test('a take removed from the section goes, and the promoted one stays', listed(async engine => {
      const before = await own(engine);
      await put(engine, body([[2, HIRES]]));
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[2, HIRES], [3, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
    }), 180_000);

    test('a section row with its number is stored, and it moves with its id, grade, citation and facts', listed(async engine => {
      const before = await own(engine);
      expect(before).toMatchObject([{ resolved_quality: 'correct', facts: 3, cited: 1 }]);
      await put(engine, body([[1, SHIPS], [2, HIRES], [3, LEAVES]]));
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, LEAVES], [4, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
      expect(await engine.executeRaw('SELECT resolved_at FROM takes WHERE claim = $1', [LEAVES])).toEqual([{ resolved_at: null }]);
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [4, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
    }), 180_000);

    test('taking the section out and putting it back, with a take in its place, keeps it', listed(async engine => {
      const before = await own(engine);
      await put(engine, NOTES);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
      await put(engine, NOTES);
      await put(engine, body([[1, SHIPS], [3, LEAVES]]));
      expect(await takes(engine)).toEqual([[1, SHIPS], [3, LEAVES], [4, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
    }), 180_000);

    test('a first takes section on its page starts at 1 beside it', brain(async engine => {
      await put(engine, NOTES);
      await promote(engine, 1, managed);
      const before = await own(engine);
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
    }), 180_000);

    test('once the section lists it, taking its row out removes it', listed(async engine => {
      await put(engine, body([[1, SHIPS], [2, HIRES], [3, PROMOTED]], [3]));
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, PROMOTED]]);
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      await rebuild(engine);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES]]);
    }), 180_000);
  });

  describe(`${backend}: takes written to the page's file first`, () => {
    const files = (run: (brain: { engine: BrainEngine; target: { engine: BrainEngine; slug: string; brainDir: string; sourceId: string }; path: string }) => Promise<void>) => plain(async engine => {
      const root = mkdtempSync(join(tmpdir(), 'gbrain-promoted-'));
      try {
        await put(engine, body([[1, SHIPS], [2, HIRES]]));
        await promote(engine, 3);
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
        const path = join(root, `${SLUG}.md`);
        mkdirSync(join(root, 'people'));
        writeFileSync(path, `---\ntype: person\ntitle: Alice Example\n---\n\n${body([[1, SHIPS], [2, HIRES]])}`);
        await run({ engine, path, target: { engine, slug: SLUG, brainDir: root, sourceId: 'default' } });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
    const NEW = { claim: LEAVES, kind: 'bet' as const, holder: 'world' };

    for (const [form, add] of [
      ['think --take', target => addTakeToPage(target, NEW)],
      ['takes extract --from-pages', target => appendTakesToPageMdFirst(target, [NEW])],
      ['takes supersede', target => supersedeTakeOnPage(target, 2, NEW)],
    ] as Array<[string, (target: Parameters<typeof addTakeToPage>[0]) => Promise<{ mirror: { mirror_warning?: string } }>]>) test(`${form} stores its row beside the promoted take`, files(async ({ engine, target, path }) => {
      const before = await own(engine);
      expect((await add(target)).mirror.mirror_warning).toBeUndefined();
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, LEAVES], [4, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
      expect(parseTakesFence(readFileSync(path, 'utf8')).takes.map(t => t.rowNum)).toEqual([1, 2, 3]);
      await extractTakes(engine, { source: 'fs', repoPath: target.brainDir });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, LEAVES], [4, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
    }), 180_000);

    for (const [form, change] of [
      ['update', target => updateTakeOnPage(target, 3, { weight: 0.9 })],
      ['resolve', target => resolveTakeOnPage(target, 3, { quality: 'incorrect', resolvedBy: 'alice-example' })],
    ] as Array<[string, (target: Parameters<typeof addTakeToPage>[0]) => Promise<{ mirror: { mirror_warning?: string } }>]>) test(`takes ${form} of a file row with its number, not synced yet, leaves it alone`, files(async ({ engine, target, path }) => {
      const before = await own(engine);
      writeFileSync(path, readFileSync(path, 'utf8').replace(renderTakesFenceOf(body([[1, SHIPS], [2, HIRES]])), renderTakesFenceOf(body([[1, SHIPS], [2, HIRES], [3, LEAVES]]))));
      expect((await change(target)).mirror.mirror_warning).toBeUndefined();
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, LEAVES], [4, PROMOTED]]);
      expect(await own(engine)).toEqual(before);
    }), 180_000);
  });
}

function renderTakesFenceOf(text: string): string {
  return text.slice(text.indexOf('<!--- gbrain:takes:begin'), text.indexOf('gbrain:takes:end') + 'gbrain:takes:end -->'.length);
}
