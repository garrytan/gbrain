/**
 * #13283: a take stored only in the database (one `consolidate` promotes from facts) can have the number of a row of its
 * page's takes section.
 *
 * Protects: no write of the page and no takes command deletes, overwrites, renumbers or grades such a take. The rest of
 * the page is saved, the section row that has its number is not stored, and the save, `gbrain sync`, `gbrain takes
 * rebuild` and `gbrain doctor` name that row with a free number until it is settled. A take a person removes from the
 * section is still removed, also when the whole section was taken out first; an edited row still updates its own take.
 * Fails when: a writer finds a section row's take by its number alone, or decides outside the page lock.
 * Seams: an engine proxy that runs one write right before a transaction; the injected grading judge. PGLite always,
 * Postgres when DATABASE_URL is set; unmanaged and managed brains.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takesNotStoredCheck } from '../src/commands/doctor/checks/generations.ts';
import { printSyncResult, type SyncResult } from '../src/commands/sync.ts';
import { extractTakes, type ExtractTakesResult } from '../src/core/cycle/extract-takes.ts';
import { runPhaseGradeTakes, type JudgeFn } from '../src/core/cycle/grade-takes.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { renderTakesFence, type ParsedTake } from '../src/core/takes-fence.ts';
import { addTakeToPage, resolveTakeOnPage, supersedeTakeOnPage, updateTakeOnPage } from '../src/core/takes-write.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { withManagedFixtureWrite } from './helpers/managed-e2e-fixture-write.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SLUG = 'people/alice-example', OWN = 'Alice Example prefers async meetings';
const SHIPS = 'Alice Example ships weekly', HIRES = 'Alice Example hires a designer', LEAVES = 'Alice Example leaves in spring';
type Row = [number, string, Partial<ParsedTake>?];
const fence = (rows: Row[], reserved: number[] = []) => renderTakesFence(rows.map(([rowNum, claim, more]) => ({ rowNum, claim, kind: 'bet', holder: 'world', weight: 0.6, source: 'notes', active: true, ...more })), reserved);
const NOTES = '# Alice Example\n\nNotes.\n';
const body = (rows: Row[], reserved: number[] = []) => `${NOTES}\n## Takes\n\n${fence(rows, reserved)}\n`;
const page = (text: string, title = 'Alice Example') => `---\ntype: person\ntitle: ${title}\n---\n\n${text}`;

const quiet = { info() {}, warn() {}, error() {} };
const context = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: quiet }) as never;
const op = async (engine: BrainEngine, name: string, params: Record<string, unknown>) => await operationsByName[name]!.handler(context(engine), params) as Record<string, unknown>;
const put = async (engine: BrainEngine, text: string) => {
  const snapshot = await engine.readPageSnapshot(SLUG, { sourceId: 'default', includeDeleted: true });
  return op(engine, 'put_page', { slug: SLUG, content: page(text), ...(snapshot ? { expected_revision: snapshot.revision } : {}) });
};
const rebuild = (engine: BrainEngine) => op(engine, 'takes_rebuild', { slug: SLUG }) as Promise<unknown> as Promise<ExtractTakesResult>;
const takes = async (engine: BrainEngine) => (await engine.executeRaw<{ row_num: number; claim: string }>(
  'SELECT t.row_num, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.row_num', [SLUG])).map(t => [Number(t.row_num), t.claim]);
const pageId = async (engine: BrainEngine) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [SLUG]))[0]!.id);
const whole = (engine: BrainEngine, claim = OWN) => engine.executeRaw('SELECT * FROM takes WHERE claim = $1', [claim]);
const doctor = async (engine: BrainEngine) => (await takesNotStoredCheck(engine)).details!.rows;
const unstored = (row_num: number, free_row_num: number) => ({ source_id: 'default', slug: SLUG, row_num, free_row_num });

const withTempDir = async (prefix: string, run: (root: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
};

/** Changes the tables as no gbrain writer does. */
const fixture = <T>(managed: boolean, engine: BrainEngine, write: (tx: BrainEngine) => Promise<T>) => managed ? withManagedFixtureWrite(engine, ['default'], write) : write(engine);

/** Stores the take the way `consolidate` does: in the table, not in the page. */
const store = async (engine: BrainEngine, row_num: number, managed = false, claim = OWN) => {
  await fixture(managed, engine, async tx => tx.addTakesBatch([{ page_id: await pageId(tx), row_num, claim, kind: 'fact', holder: 'self', weight: 0.5, active: true }]));
};
/** A page whose takes section was never indexed; `consolidate` numbers from the table, so its take has the number of row 1. */
const unindexed = async (engine: BrainEngine, managed = false, rows: Row[] = [[1, SHIPS]]) => {
  await put(engine, body(rows));
  await fixture(managed, engine, async tx => { await tx.executeRaw('DELETE FROM takes'); await tx.executeRaw("DELETE FROM derived_generations WHERE kind = 'take_fence'"); });
  await store(engine, 1, managed);
};
/** `engine` that runs `write` once, right before its first call of `method` for which `when` holds. */
const interrupted = (engine: BrainEngine, method: 'transaction' | 'readPageSnapshot', write: () => Promise<unknown>, when = () => true) => {
  let done = false;
  return new Proxy(engine, {
    get(inner, key) {
      const value = Reflect.get(inner, key, inner);
      if (typeof value !== 'function') return value;
      return key !== method ? value.bind(inner) : async (...args: unknown[]) => { if (!done && when()) { done = true; await write(); } return value.apply(inner, args); };
    },
  });
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const unmanagedBrain = (run: (engine: BrainEngine) => Promise<void>, setup?: (engine: BrainEngine) => Promise<void>) => async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try { await setup?.(engine); await run(engine); } finally { await close(); }
  };
  const brain = (managed: boolean, run: (engine: BrainEngine) => Promise<void>, setup?: (engine: BrainEngine) => Promise<void>) => managed
    ? () => managedBrain(({ engine }) => run(engine), { databaseUrl, setup: async ({ engine }) => { await setup?.(engine); } }) : unmanagedBrain(run, setup);

  for (const managed of [false, true]) describe(`${backend}, ${managed ? 'managed' : 'unmanaged'}: a page save and a take its section never listed`, () => {
    test('a section taken out and put back keeps the take', brain(managed, async engine => {
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      await store(engine, 3, managed);
      const before = await whole(engine);
      await put(engine, NOTES);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, OWN]]);
      expect(await put(engine, body([[1, SHIPS], [2, HIRES]]))).not.toHaveProperty('takes_kept');
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES], [3, OWN]]);
      expect(await whole(engine)).toEqual(before);
    }), 180_000);

    test('a take the user removes is still removed when the whole section was taken out first', brain(managed, async engine => {
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      await store(engine, 3, managed);
      await put(engine, NOTES);
      await put(engine, body([[1, SHIPS]]));
      expect(await takes(engine)).toEqual([[1, SHIPS], [3, OWN]]);
      expect(await doctor(engine)).toEqual([]);
    }), 180_000);

    test('a row that was never indexed is removed: the take with its number stays, and the save says so', brain(managed, async engine => {
      await unindexed(engine, managed);
      const before = await whole(engine);
      const saved = await put(engine, body([]));
      expect(await whole(engine)).toEqual(before);
      expect(saved.takes_kept).toMatchObject({ rows: [1], why: expect.stringContaining('To remove it, list it once') });
      expect(await doctor(engine)).toEqual([]);
    }), 180_000);

    test('only the prose changes: the take stays, and the row with its number is named until it is renumbered', brain(managed, async engine => {
      await unindexed(engine, managed);
      const before = await whole(engine);
      for (const notes of ['More notes.', 'Even more notes.']) {
        const saved = await put(engine, body([[1, SHIPS]]).replace('Notes.', notes));
        expect(await whole(engine)).toEqual(before);
        expect(saved.takes_not_stored).toMatchObject({ rows: [{ row_num: 1, free_row_num: 2 }], why: expect.stringContaining('Give the row a free number, such as 2') });
        expect(await takes(engine)).toEqual([[1, OWN]]);
        expect(await doctor(engine)).toEqual([unstored(1, 2)]);
      }
      expect(await put(engine, body([[2, SHIPS]]))).not.toHaveProperty('takes_not_stored');
      expect(await takes(engine)).toEqual([[1, OWN], [2, SHIPS]]);
      expect(await whole(engine)).toEqual(before);
      expect(await doctor(engine)).toEqual([]);
    }), 180_000);

    test('no takes command changes the take through the section row that has its number', brain(managed, async engine => {
      await unindexed(engine, managed);
      const before = await whole(engine), text = async () => (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!.page.compiled_truth, page = await text();
      for (const [name, params] of [['takes_update', { weight: 0.7 }], ['takes_resolve', { quality: 'correct', evidence: 'notes' }], ['takes_supersede', { claim: LEAVES }], ['takes_remove', {}]] as const) {
        const refused = await op(engine, name, { page_slug: SLUG, slug: SLUG, row_num: 1, ...params }).then(() => null, error => (error as { code: string }).code);
        expect({ name, stored: await whole(engine), page: await text(), refused }).toEqual({ name, stored: before, page, refused: 'invalid_params' });
      }
      expect(await takes(engine)).toEqual([[1, OWN]]);
    }), 180_000);

    test('a row that says it was superseded by one that is not stored points at no take', brain(managed, async engine => {
      const rows: Row[] = [[1, SHIPS], [2, HIRES, { active: false, source: 'superseded by #1' }]];
      await unindexed(engine, managed, rows);
      const pointers = () => engine.executeRaw('SELECT row_num, claim, superseded_by FROM takes ORDER BY row_num');
      const stored = [{ row_num: 1, claim: OWN, superseded_by: null }, { row_num: 2, claim: HIRES, superseded_by: null }];
      await put(engine, body(rows).replace('Notes.', 'More notes.'));
      expect(await pointers()).toEqual(stored);
      await rebuild(engine);
      expect(await pointers()).toEqual(stored);
      await put(engine, body([[3, SHIPS], [2, HIRES, { active: false, source: 'superseded by #3' }]]));
      expect(await pointers()).toEqual([stored[0], { ...stored[1], superseded_by: 3 }, { row_num: 3, claim: SHIPS, superseded_by: null }]);
    }), 180_000);

    test('an edited row still updates its own take: another claim, another holder, and a page deleted and saved again', brain(managed, async engine => {
      await put(engine, body([[1, SHIPS], [2, HIRES]]));
      const ids = async () => engine.executeRaw('SELECT id, row_num, claim, holder FROM takes ORDER BY row_num');
      const [first, second] = await ids();
      expect(await put(engine, body([[1, LEAVES], [2, HIRES, { holder: 'brain' }]]))).not.toHaveProperty('takes_not_stored');
      expect(await ids()).toEqual([{ ...first, claim: LEAVES }, { ...second, holder: 'brain' }]);
      await op(engine, 'delete_page', { slug: SLUG, expected_revision: (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!.revision });
      expect(await put(engine, body([[1, SHIPS], [2, HIRES, { holder: 'brain' }]]))).not.toHaveProperty('takes_not_stored');
      expect((await takes(engine))).toEqual([[1, SHIPS], [2, HIRES]]);
      expect(await doctor(engine)).toEqual([]);
    }), 180_000);

    test('a number one section lists and the other reserves for a removed take stores no row', brain(managed, async engine => {
      const timeline = `<!-- timeline -->\n\n## Takes\n\n${fence([[7, LEAVES]])}\n`;
      expect((await rebuild(engine)).warnings).toEqual([expect.stringContaining('TAKES_ROW_NUM_COLLISION: duplicate row_num 7')]);
      expect(await takes(engine)).toEqual([]);
      await expect(put(engine, `${body([], [7]).replace('Notes.', 'More notes.')}\n${timeline}`)).rejects.toMatchObject({ reason: 'row_collision' });
      expect(await takes(engine)).toEqual([]);
    }, async engine => {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: body([], [7]), timeline: `## Takes\n\n${fence([[7, LEAVES]])}\n` });
    }), 180_000);

    test('a page quarantined after a rebuild looked it up keeps its takes', brain(managed, async engine => {
      const quarantine = () => fixture(managed, engine, tx => tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reasons":["junk_pattern_match"],"assessed_at":"2026-01-01T00:00:00.000Z","fallback":false}}'::jsonb WHERE slug = $1`, [SLUG]));
      await extractTakes(interrupted(engine, managed ? 'readPageSnapshot' : 'transaction', quarantine), { source: 'db', slugs: [SLUG], rebuild: true });
      expect(await engine.executeRaw("SELECT 1 AS n FROM pages WHERE frontmatter ? 'quarantine'")).toEqual([{ n: 1 }]);
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, HIRES]]);
    }, async engine => {
      const save = (rows: Row[]) => engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: body(rows), timeline: '' });
      const { id } = await save([[1, SHIPS], [2, HIRES]]);
      await engine.addTakesBatch([[1, SHIPS], [2, HIRES]].map(([row_num, claim]) => ({ page_id: id, row_num: Number(row_num), claim: String(claim), kind: 'bet', holder: 'world', weight: 0.6, source: 'notes', active: true })));
      await engine.createVersion(SLUG, { sourceId: 'default' });
      await save([]);
    }), 180_000);
  });

  describe(`${backend}: the other writers and a take the section never listed`, () => {
    test('gbrain sync keeps the take when the section is taken out and put back, and keeps naming a row it does not store', () => managedBrain(async ({ engine, root }) => {
      const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const sync = async (text: string, path = `${SLUG}.md`) => {
        mkdirSync(join(root, 'people'), { recursive: true }); writeFileSync(join(root, path), page(text)); git('add', '-A'); git('commit', '-qm', 'edit');
        return performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
      };
      const printed = (result: SyncResult) => { let out = ''; printSyncResult(result, { write: (line: string) => { out += line; return true; } } as NodeJS.WriteStream); return out; };
      await sync(body([[1, SHIPS]]));
      await store(engine, 2, true);
      const before = await whole(engine);
      await sync(NOTES);
      expect(await sync(body([[1, SHIPS]]))).toMatchObject({ status: 'synced' });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, OWN]]);
      // A page whose section was stored before its takes were: here the row's take is taken away and the number used again.
      await withManagedFixtureWrite(engine, ['default'], async tx => { await tx.executeRaw('DELETE FROM takes WHERE row_num = 1'); await tx.executeRaw('UPDATE takes SET row_num = 1'); });
      const kept = await whole(engine);
      const named = await sync(body([[1, SHIPS]]).replace('Notes.', 'More notes.'));
      expect(await whole(engine)).toEqual(kept);
      expect(named).toMatchObject({ status: 'synced', takes_not_stored: { count: 1, rows: [unstored(1, 2)] } });
      expect(printed(named)).toContain(`Row #1 of the takes section of ${SLUG} is not stored`);
      expect((await sync('# Bob Example\n', 'people/bob-example.md')).takes_not_stored).toEqual({ count: 1, rows: [unstored(1, 2)] });
      expect(await whole(engine)).toEqual(kept);
      expect(readFileSync(join(root, `${SLUG}.md`), 'utf8')).toBe(page(body([[1, SHIPS]]).replace('Notes.', 'More notes.')));
      expect(await sync(body([[2, SHIPS]]))).not.toHaveProperty('takes_not_stored');
      expect(await takes(engine)).toEqual([[1, OWN], [2, SHIPS]]);
      expect(await doctor(engine)).toEqual([]);
      expect((await whole(engine))[0]).toMatchObject({ id: (before[0] as { id: number }).id });
      await settleManagedGitEffects(engine);
    }, { databaseUrl, setup: ({ root }) => {
      for (const args of [['init', '-q'], ['config', 'user.name', 'Example'], ['config', 'user.email', 'example@example.invalid']]) execFileSync('git', ['-C', root, ...args]);
      writeFileSync(join(root, 'README.md'), 'Example\n');
      execFileSync('git', ['-C', root, 'add', '-A']); execFileSync('git', ['-C', root, 'commit', '-qm', 'start']);
    } }), 240_000);

    for (const trusted of [false, true]) test(`the file-first takes writers change neither the file nor ${trusted ? 'a take the owner confirmed' : 'the take'} when a section row has its number`, unmanagedBrain(async engine => {
      await unindexed(engine, false, [[1, SHIPS], [2, HIRES]]);
      if (trusted) await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE takes SET trust_tier = 'user_confirmed'")));
      await withTempDir('gbrain-takes-file-', async root => {
        const path = join(root, `${SLUG}.md`), text = page(body([[1, SHIPS], [2, HIRES]]));
        mkdirSync(join(root, 'people')); writeFileSync(path, text);
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
        const target = { engine, slug: SLUG, brainDir: root, sourceId: 'default' }, before = await whole(engine);
        for (const write of [() => updateTakeOnPage(target, 1, { weight: 0.9 }), () => resolveTakeOnPage(target, 1, { quality: 'correct', resolvedBy: 'world' } as never), () => supersedeTakeOnPage(target, 1, { claim: LEAVES })]) {
          const refused = await write().then(() => null, error => (error as Error).message);
          expect({ stored: await whole(engine), file: readFileSync(path, 'utf8'), refused }).toEqual({ stored: before, file: text, refused: expect.stringContaining('another take has number 1') });
        }
        // The section's own rows still change, take and file.
        await updateTakeOnPage(target, 2, { weight: 0.9 });
        await resolveTakeOnPage(target, 2, { quality: 'correct', resolvedBy: 'world' } as never);
        expect(await engine.executeRaw('SELECT claim, resolved_quality FROM takes WHERE row_num = 2')).toEqual([{ claim: HIRES, resolved_quality: 'correct' }]);
      });
    }), 180_000);

    test('a grade never lands on another take that got the judged take\'s number while it was judged', unmanagedBrain(async engine => {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: NOTES, timeline: '' });
      const id = await pageId(engine);
      await engine.addTakesBatch([{ page_id: id, row_num: 3, claim: OWN, kind: 'bet', holder: 'world', weight: 0.6, since_date: '2020-01-01', active: true }]);
      let judged = false, moved = false;
      // The last step before the grade is written: the judged take has moved and another one has its number.
      const engineAtResolve = interrupted(engine, 'transaction', async () => {
        moved = true;
        await engine.executeRaw('UPDATE takes SET row_num = 4 WHERE row_num = 3');
        await engine.addTakesBatch([{ page_id: id, row_num: 3, claim: LEAVES, kind: 'bet', holder: 'world', weight: 0.6, since_date: '2020-01-01', active: true }]);
      }, () => judged);
      const judge: JudgeFn = async () => { judged = true; return { verdict: 'correct', confidence: 1, reasoning: 'held' }; };
      const grade = (on: BrainEngine) => runPhaseGradeTakes(context(on), { judge, evidenceRetriever: async () => 'evidence', autoResolve: true, autoResolveThreshold: 0.9, minAgeMonths: 6 });
      const grades = () => engine.executeRaw('SELECT claim, resolved_quality FROM takes ORDER BY row_num DESC');
      await grade(engineAtResolve);
      expect(moved).toBe(true);
      expect(await grades()).toEqual([{ claim: OWN, resolved_quality: null }, { claim: LEAVES, resolved_quality: null }]);
      await grade(engine);
      expect(await grades()).toEqual([{ claim: OWN, resolved_quality: 'correct' }, { claim: LEAVES, resolved_quality: 'correct' }]);
    }), 180_000);

    test('on a managed brain a take whose holder or kind changes while it is judged gets no grade until it is judged again', () => managedBrain(async ({ engine }) => {
      const since = { sinceDate: '2020-01-01' }, edited = { ...since, holder: 'brain', kind: 'hunch' } as const;
      await put(engine, body([[1, SHIPS, since]]));
      const judged: string[] = [];
      const judge: JudgeFn = async ({ take }) => {
        judged.push(take.holder);
        if (judged.length === 1) await put(engine, body([[1, SHIPS, edited]]));
        return { verdict: 'correct', confidence: 1, reasoning: 'held' };
      };
      const grade = () => runPhaseGradeTakes(context(engine), { judge, evidenceRetriever: async () => 'evidence', autoResolve: true, autoResolveThreshold: 0.9, minAgeMonths: 6 });
      const grades = () => engine.executeRaw('SELECT claim, kind, holder, resolved_quality FROM takes');
      await grade();
      expect(await grades()).toEqual([{ claim: SHIPS, kind: 'hunch', holder: 'brain', resolved_quality: null }]);
      await grade();
      expect(judged).toEqual(['world', 'brain']);
      expect(await grades()).toEqual([{ claim: SHIPS, kind: 'hunch', holder: 'brain', resolved_quality: 'correct' }]);
    }, { databaseUrl }), 180_000);

    test('a take added while the file-based extraction runs is kept', unmanagedBrain(engine => withTempDir('gbrain-takes-added-', async root => {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: body([[1, SHIPS]]), timeline: '' });
      mkdirSync(join(root, 'people')); writeFileSync(join(root, `${SLUG}.md`), page(body([[1, SHIPS]])));
      const extract = (on: BrainEngine) => extractTakes(on, { source: 'fs', repoPath: root, rebuild: true });
      await extract(engine);
      let added: unknown;
      // Right after the extraction has read the file, before it locks the page.
      await extract(interrupted(engine, 'transaction', async () => {
        added = await addTakeToPage({ engine, slug: SLUG, sourceId: 'default', brainDir: root }, { claim: LEAVES, kind: 'bet', holder: 'world', weight: 0.6 });
      }));
      expect(added).toMatchObject({ rowNum: 2, mirror: { written: true } });
      expect(await takes(engine)).toEqual([[1, SHIPS], [2, LEAVES]]);
    })), 180_000);

    test('engine.supersedeTake locks the page before it picks a number', unmanagedBrain(async engine => {
      await store(engine, 1);
      const id = await pageId(engine);
      const replacement = { claim: LEAVES, kind: 'bet', holder: 'world', weight: 0.6 } as const;
      if (backend === 'pglite') {
        await engine.supersedeTake(id, 1, replacement);
        expect(await takes(engine)).toEqual([[1, OWN], [2, LEAVES]]);
        return;
      }
      let superseding: Promise<{ newRow: number }>;
      await engine.transaction(async tx => {
        await tx.executeRaw('SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE', [id]);
        superseding = engine.supersedeTake(id, 1, replacement);
        await Bun.sleep(1000);
        await tx.addTakesBatch([{ page_id: id, row_num: 2, claim: SHIPS, kind: 'bet', holder: 'world', weight: 0.6, active: true }]);
      });
      expect(await superseding!).toMatchObject({ newRow: 3 });
      expect(await takes(engine)).toEqual([[1, OWN], [2, SHIPS], [3, LEAVES]]);
      expect(await engine.executeRaw('SELECT superseded_by FROM takes WHERE row_num = 1')).toEqual([{ superseded_by: 3 }]);
    }, async engine => { await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: NOTES, timeline: '' }); }), 180_000);

    test('a kept take and the rows that name it stay as they are, whatever a newer file lists', unmanagedBrain(async engine => {
      await unindexed(engine);
      await store(engine, 5, false, HIRES);
      await engine.executeRaw("UPDATE takes SET active = false, superseded_by = 1, source = 'notes; superseded by #1' WHERE row_num = 5");
      const before = await engine.executeRaw('SELECT * FROM takes ORDER BY id');
      await withTempDir('gbrain-takes-newer-', async root => {
        // The file on disk already lists the number a database rebuild calls free.
        mkdirSync(join(root, 'people')); writeFileSync(join(root, `${SLUG}.md`), page(body([[1, SHIPS], [6, LEAVES]])));
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
        for (let i = 0; i < 2; i++) {
          const rebuilt = await rebuild(engine);
          expect(await engine.executeRaw('SELECT * FROM takes ORDER BY id')).toEqual(before);
          expect(rebuilt).toMatchObject({ takesKept: 2, takesNotStored: [unstored(1, 6)] });
        }
        await extractTakes(engine, { source: 'fs', repoPath: root, rebuild: true });
        expect(await takes(engine)).toEqual([[1, OWN], [5, HIRES], [6, LEAVES]]);
        expect(await whole(engine)).toEqual(before.filter(row => (row as { claim: string }).claim === OWN));
      });
    }), 180_000);
  });
}
