/**
 * #13003, #12746: carryPageTakes row by row: the surviving page's takes stay as they are, how moved takes are numbered, what
 * stays behind, lineage, owner-only marks, a grade saved during the move, and a login row-level security limits.
 *
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractTakesFromDb } from '../src/core/cycle/extract-takes.ts';
import { operationsByName } from '../src/core/operations.ts';
import { carryPageTakes, repeatedTakesNote, type CarryPageTakesOptions } from '../src/core/page-state/carry-page-takes.ts';
import { movePageIdReferences, moveSlugBindings } from '../src/core/page-state/rename-alias.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) {
  describe(`carryPageTakes (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    }, 120_000);

    afterAll(async () => {
      if (engine) await disposePersistenceConsumer(engine);
      if (close) await close();
      else if (engine) await engine.disconnect();
    });

    const fenceBody = (rows: string[]) => ['## Takes', '', TAKES_FENCE_BEGIN, '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|',
      ...rows, TAKES_FENCE_END].join('\n');
    const line = (row: number, claim: string, since: string, weight = 0.8, source = 'memo') => `| ${row} | ${claim} | bet | world | ${weight} | ${since} | ${source} |`;
    const bet = (page_id: number, row_num: number, claim: string, since_date = '2026-01', weight = 0.8, source = 'memo') =>
      ({ page_id, row_num, claim, kind: 'bet', holder: 'world', weight, since_date, source });
    const wrong = { outcome: false, quality: 'incorrect' as const, source: 'books', resolvedBy: 'operator' };
    const right = { outcome: true, quality: 'correct' as const, source: 'audit', resolvedBy: 'operator' };
    const rowsOf = async (pageId: number) => (await engine.executeRaw<{ row_num: number; claim: string; since_date: string; resolved_quality: string | null }>(
      'SELECT row_num, claim, since_date, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num', [pageId])).map(t => [Number(t.row_num), t.claim, t.since_date, t.resolved_quality]);
    const whole = (pageId: number) => engine.executeRaw("SELECT to_jsonb(t) - 'updated_at' AS row FROM takes t WHERE t.page_id=$1 ORDER BY t.row_num", [pageId]);
    const idAt = async (pageId: number, row: number) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=$2', [pageId, row]))[0]!.id);

    async function pages(toBody = 'New', fromBody = 'Old') {
      const source = `carry-${randomUUID().slice(0, 12)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [source]);
      const put = (slug: string, text: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text }, { sourceId: source });
      const from = await put('notes/bet-old', fromBody), to = await put('notes/bet-new', toBody);
      return { source, from, to, put,
        move: (opts?: CarryPageTakesOptions) => maintenanceTransaction(engine, tx => movePageIdReferences(tx, from.id, to.id, opts)),
        purge: () => engine.executeRaw('DELETE FROM pages WHERE id=$1', [from.id]),
        extract: () => extractTakesFromDb(engine, { slugs: ['notes/bet-new'], sourceId: source }) };
    }

    for (const [what, own, moved, removes] of [
      ['both graded', wrong, right, 100_001], ['only the moved take graded', null, right, 1], ['only its own take graded', wrong, null, 100_001],
    ] as const) {
      test(`the same take on both pages stays twice, and the surviving page's own row is untouched (${what})`, async () => {
        const { source, from, to, move, purge, extract } = await pages(fenceBody([line(1, 'Revenue doubles', '2026-01')]));
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles'), bet(to.id, 1, 'Revenue doubles')]);
        if (own) await engine.resolveTake(to.id, 1, own);
        if (moved) await engine.resolveTake(from.id, 1, moved);
        else await engine.executeRaw("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, $2, '2027-06-30', 'owner')",
          [await idAt(from.id, 1), createHash('sha256').update('Revenue doubles').digest('hex')]);
        const before = await whole(to.id);
        const { repeated } = await move();
        await purge();
        expect((await whole(to.id)).slice(0, 1)).toEqual(before);
        const both = [[1, 'Revenue doubles', '2026-01', own?.quality ?? null], [100_001, 'Revenue doubles', '2026-01', moved?.quality ?? null]];
        expect(await rowsOf(to.id)).toEqual(both);
        await extract();
        expect(await rowsOf(to.id)).toEqual(both);
        expect(repeated).toEqual([{ row_num: 100_001, own_row_num: 1, graded: !!moved, own_graded: !!own }]);
        const note = repeatedTakesNote(source, 'notes/bet-new', repeated)!;
        expect(note).toContain('#1 and #100001 are the same take');
        expect(note).toContain(`gbrain takes remove notes/bet-new --row ${removes} --source-id ${source}`);
      });
    }

    test('an ungraded copy nothing refers to stays behind, and one with a record or another trust level moves', async () => {
      const { from, to, put, move, purge } = await pages();
      const claims = ['Bare copy', 'Cited copy', 'Consolidated copy', 'Trusted copy'];
      await engine.addTakesBatch(claims.flatMap((claim, i) => [bet(from.id, i + 1, claim), bet(to.id, i + 1, claim)]));
      const citer = await put('notes/bet-citer', 'Cites');
      await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1,$2,2,1)', [citer.id, from.id]);
      const fact = await engine.insertFact({ fact: 'Consolidated copy', entity_slug: 'notes/bet-old', source: 'cli:remember' }, { source_id: from.source_id });
      await engine.consolidateFact(fact.id, await idAt(from.id, 3));
      await engine.executeRaw("UPDATE takes SET trust_tier='external_untrusted' WHERE page_id=$1 AND row_num=4", [to.id]);
      const before = await whole(to.id);
      await move();
      await purge();
      expect((await whole(to.id)).slice(0, 4)).toEqual(before);
      expect((await rowsOf(to.id)).slice(4).map(t => t[1])).toEqual(claims.slice(1));
      expect(await engine.executeRaw('SELECT take_page_id, take_row_num FROM synthesis_evidence WHERE synthesis_page_id=$1', [citer.id])).toEqual([{ take_page_id: to.id, take_row_num: 100_001 }]);
      expect(await engine.executeRaw('SELECT consolidated_into::int AS take FROM facts WHERE id=$1', [fact.id])).toEqual([{ take: await idAt(to.id, 100_002) }]);
    });

    for (const [what, row] of [
      ['date', line(1, 'Revenue doubles', '2026-03')], ['weight', line(1, 'Revenue doubles', '2025-03', 0.1)], ['source', line(1, 'Revenue doubles', '2025-03', 0.8, 'board deck')],
    ] as const) {
      test(`a moved grade never lands on a fence row that states the claim with another ${what}`, async () => {
        const { from, to, move, extract } = await pages(fenceBody([row]));
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2025-03')]);
        await engine.resolveTake(from.id, 1, wrong);
        await move();
        expect(await rowsOf(to.id)).toEqual([[100_001, 'Revenue doubles', '2025-03', 'incorrect']]);
        await extract();
        const [listed, moved] = await rowsOf(to.id);
        expect([listed![0], listed![3], moved]).toEqual([1, null, [100_001, 'Revenue doubles', '2025-03', 'incorrect']]);
      });
    }

    test('a take keeps its number where the surviving page\'s section states it, unless a stored take or another grade is there', async () => {
      const graded = (row: number, claim: string, quality: string) => `| ${row} | ${claim} | bet | world | 0.8 | 2026-01 | memo | ${quality} | audit |  |  | operator | 2026-05-01 |`;
      const body = ['## Takes', '', TAKES_FENCE_BEGIN, '| # | claim | kind | who | weight | since | source | quality | evidence | value | unit | by | resolved |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
        '| 1 | In the section | bet | world | 0.8 | 2026-01 | memo |  |  |  |  |  |  |', '| 2 | Stored already | bet | world | 0.8 | 2026-01 | memo |  |  |  |  |  |  |',
        graded(3, 'Same grade', 'correct'), graded(4, 'Other grade', 'incorrect'), TAKES_FENCE_END].join('\n');
      const { from, to, move, extract } = await pages(body);
      await engine.addTakesBatch([bet(to.id, 2, 'Stored already'), ...['In the section', 'Stored already', 'Same grade', 'Other grade'].map((claim, i) => bet(from.id, i + 1, claim))]);
      for (const row of [1, 2, 3, 4]) await engine.resolveTake(from.id, row, right);
      await engine.executeRaw("UPDATE takes SET resolved_at='2026-05-01T09:30:00Z' WHERE page_id=$1", [from.id]);
      await move();
      const after = [[1, 'In the section', '2026-01', 'correct'], [2, 'Stored already', '2026-01', null], [3, 'Same grade', '2026-01', 'correct'],
        [100_001, 'Stored already', '2026-01', 'correct'], [100_002, 'Other grade', '2026-01', 'correct']];
      expect(await rowsOf(to.id)).toEqual(after);
      await extract();
      const extracted = await rowsOf(to.id);
      expect(extracted.filter(t => t[0] !== 4)).toEqual(after);
      expect(extracted.find(t => t[0] === 4)?.[1]).toBe('Other grade');
    });

    test('a take the section now states under another number: a graded one is named twice, an ungraded copy is left to the section unless another take has that number', async () => {
      const { from, to, move, extract } = await pages(fenceBody([line(1, 'Blocked', '2026-01'), line(2, 'Graded', '2026-01'), line(3, 'Ungraded', '2026-01')]));
      await engine.addTakesBatch([bet(to.id, 1, 'Its own take'), bet(from.id, 1, 'Graded'), bet(from.id, 2, 'Ungraded'), bet(from.id, 3, 'Blocked')]);
      await engine.resolveTake(from.id, 1, right);
      expect((await move()).repeated).toEqual([{ row_num: 100_001, own_row_num: 2, graded: true, own_graded: false }]);
      await extract();
      expect(await rowsOf(to.id)).toEqual([[1, 'Its own take', '2026-01', null], [2, 'Graded', '2026-01', null], [3, 'Ungraded', '2026-01', null],
        [100_001, 'Graded', '2026-01', 'correct'], [100_002, 'Blocked', '2026-01', null]]);
    });

    for (const versions of [false, true]) test(`the surviving page keeps its graded take when a rename replaces its text${versions ? ' and brings versions along' : ''}`, async () => {
      const own = fenceBody([line(1, 'Its own bet', '2026-01')]), text = fenceBody([line(1, 'Renamed bet', '2026-01')]);
      const { source, from, to, put, move, extract } = await pages(own, text);
      await extractTakesFromDb(engine, { sourceId: source });
      await engine.resolveTake(to.id, 1, wrong);
      await engine.resolveTake(from.id, 1, right);
      if (versions) await engine.createVersion('notes/bet-old', { sourceId: source });
      await engine.createVersion('notes/bet-new', { sourceId: source });
      await put('notes/bet-new', text);
      await maintenanceTransaction(engine, tx => moveSlugBindings(tx, source, 'notes/bet-old', 'notes/bet-new'));
      await move();
      const result = await extract();
      const kept = [[1, 'Its own bet', '2026-01', 'incorrect'], [100_001, 'Renamed bet', '2026-01', 'correct']];
      expect(await rowsOf(to.id)).toEqual(kept);
      expect(JSON.stringify(result)).toContain('100002');
      await extract();
      expect(await rowsOf(to.id)).toEqual(kept);
    });

    test('extracted takes land on their own rows again, leaving no duplicates', async () => {
      const body = fenceBody([line(1, 'Revenue doubles', '2026-03', 0.83), line(2, 'Revenue doubles', '2025-03', 1.4, 'memo \\| appendix'), '| 4 | ~~Revenue halves~~ | bet | world | 0.5 |  | superseded by #1 |']);
      const { source, from, to, move, extract } = await pages(body, body);
      await extractTakesFromDb(engine, { slugs: ['notes/bet-old'], sourceId: source });
      await engine.resolveTake(from.id, 1, right);
      const stored = (pageId: number) => engine.executeRaw('SELECT id, row_num, superseded_by, source, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num', [pageId]);
      const before = await stored(from.id);
      expect(before).toHaveLength(3);
      await move();
      expect(await stored(to.id)).toEqual(before);
      await extract();
      expect(await stored(to.id)).toEqual(before);
    });

    test('moved takes never share a number across several renames, and stay clear of the number a person would type next', async () => {
      const { from, to, put, move } = await pages(fenceBody([line(1, 'Revenue doubles', '2028-03')]));
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2025-03'), bet(from.id, 2, 'Revenue doubles', '2026-03'), bet(to.id, 1, 'Revenue doubles', '2028-03')]);
      await engine.resolveTake(from.id, 1, wrong);
      await move();
      expect((await rowsOf(to.id)).map(t => [t[0], t[2]])).toEqual([[1, '2028-03'], [100_001, '2025-03'], [100_002, '2026-03']]);

      await engine.executeRaw('UPDATE pages SET compiled_truth=$2 WHERE id=$1', [to.id, fenceBody([line(1, 'Revenue doubles', '2028-03'), line(100_003, 'Added later', '2028-03')])]);
      const second = await put('notes/bet-older', 'Older');
      await engine.addTakesBatch([bet(second.id, 1, 'Revenue doubles', '2023-03'), bet(second.id, 100_001, 'Revenue doubles', '2024-03')]);
      await engine.resolveTake(second.id, 100_001, right);
      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, second.id, to.id));
      const both = await rowsOf(to.id);
      expect(both.slice(3)).toEqual([[200_001, 'Revenue doubles', '2023-03', null], [200_002, 'Revenue doubles', '2024-03', 'correct']]);

      const next = await put('notes/bet-newest', 'Newest');
      await maintenanceTransaction(engine, tx => movePageIdReferences(tx, to.id, next.id));
      expect((await rowsOf(next.id)).map(t => [t[0], t[2], t[3]])).toEqual(both.map((t, i) => [300_001 + i, t[2], t[3]]));
    });

    test('a section that already uses the largest number still lets the move finish', async () => {
      const { from, to, move } = await pages();
      await engine.addTakesBatch([bet(from.id, 1, 'First'), bet(from.id, 2, 'Second'), bet(to.id, 2_147_483_647, 'Largest')]);
      await move();
      expect((await rowsOf(to.id)).map(t => t[1]).sort()).toEqual(['First', 'Largest', 'Second']);
    });

    test('a replaced take names its replacement by the new number, in its link and its text', async () => {
      const { from, to, move } = await pages();
      const replaced = (row: number, claim: string, by: number) => ({ ...bet(from.id, row, claim, '2026-01', 0.8, `memo; superseded by #${by}`), active: false, superseded_by: by });
      await engine.addTakesBatch([replaced(1, 'Old view', 2), bet(from.id, 2, 'New view'), replaced(3, 'Older view', 4), bet(from.id, 4, 'Copied view'), bet(to.id, 2, 'Unrelated'), bet(to.id, 7, 'Copied view')]);
      await engine.resolveTake(from.id, 1, right);
      await engine.resolveTake(from.id, 3, wrong);
      await move();
      expect(await engine.executeRaw('SELECT row_num, claim, superseded_by, source FROM takes WHERE page_id=$1 AND row_num>100000 ORDER BY row_num', [to.id])).toEqual([
        { row_num: 100_001, claim: 'Old view', superseded_by: 100_002, source: 'memo; superseded by #100002' },
        { row_num: 100_002, claim: 'New view', superseded_by: null, source: 'memo' },
        { row_num: 100_003, claim: 'Older view', superseded_by: 7, source: 'memo; superseded by #7' },
      ]);
    });

    test('a take whose claim is purged on the surviving page stays on the old page, and one replaced by it no longer names it', async () => {
      const { source, from, to, move } = await pages();
      await engine.addTakesBatch([bet(from.id, 1, 'Purged claim'), { ...bet(from.id, 2, 'Kept claim', '2026-01', 0.8, 'superseded by #1'), active: false, superseded_by: 1 }]);
      const purged = await idAt(from.id, 1);
      await engine.executeRaw("INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ($1, 'notes/bet-new', gbrain_fact_fingerprint('Purged claim'))", [source]);
      const before = await whole(from.id);
      await move();
      expect(await whole(from.id)).toEqual(before.filter(r => Number((r as { row: { id: number } }).row.id) === purged));
      expect(await engine.executeRaw('SELECT claim, superseded_by, source FROM takes WHERE page_id=$1', [to.id])).toEqual([{ claim: 'Kept claim', superseded_by: null, source: 'superseded' }]);
    });

    test('what is recorded against a moved take follows it, and it keeps what the old page was derived from', async () => {
      const { source, from, to, put, move, purge } = await pages();
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles')]);
      const id = await idAt(from.id, 1);
      const upstream = await put('notes/upstream', 'Upstream');
      const edge = (derived: [string, number], input: [string, number]) => engine.executeRaw(
        'INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ($1,$2,$3,$4,$5)', [derived[0], String(derived[1]), input[0], String(input[1]), source]);
      await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES($1,$1,'{"owner_only":true}')`, [`${source}-private`]);
      await edge(['takes', id], ['pages', from.id]);
      await edge(['pages', from.id], ['pages', upstream.id]);
      await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, $2, 'input_purged')", [String(from.id), source]);
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', $1)", [String(from.id)]);
      await engine.executeRaw("INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence) VALUES ($1, 'v1', 'judge', 'sig', 'correct', 0.9)", [id]);
      await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1,$1,1,1)', [from.id]);
      await move();
      await purge();
      expect(await engine.executeRaw('SELECT id::int AS id, page_id, row_num FROM takes WHERE page_id=$1', [to.id])).toEqual([{ id, page_id: to.id, row_num: 100_001 }]);
      expect((await engine.executeRaw<{ input_id: string }>("SELECT input_id FROM derivation_inputs WHERE derived_table='takes' AND derived_id=$1 ORDER BY input_id::int", [String(id)])).map(r => Number(r.input_id))).toEqual([to.id, upstream.id]);
      expect(await engine.executeRaw("SELECT reason FROM needs_rederive WHERE derived_table='takes' AND derived_id=$1", [String(id)])).toEqual([{ reason: 'input_purged' }]);
      expect(await engine.executeRaw("SELECT 1 FROM owner_only_marks WHERE row_table='takes' AND row_id=$1", [String(id)])).toHaveLength(1);
      expect(await engine.executeRaw('SELECT verdict FROM take_grade_cache WHERE take_id=$1', [id])).toEqual([{ verdict: 'correct' }]);
      expect(await engine.executeRaw('SELECT synthesis_page_id, take_page_id, take_row_num FROM synthesis_evidence WHERE take_page_id=$1', [to.id])).toEqual([{ synthesis_page_id: to.id, take_page_id: to.id, take_row_num: 100_001 }]);
    });

    test('a take of an owner-only page is marked when it moves, also when a restore lost the note that the brain has owner-only data', async () => {
      const { from, to, move } = await pages();
      await engine.addTakesBatch([bet(from.id, 1, 'Private bet')]);
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', $1)", [String(from.id)]);
      const [note] = await engine.executeRaw<{ text: string | null }>("SELECT obj_description('owner_only_marks'::regclass, 'pg_class') AS text");
      try {
        await engine.executeRaw("UPDATE sources SET config = '{}' WHERE config->>'owner_only' = 'true'");
        await engine.executeRaw('COMMENT ON TABLE owner_only_marks IS NULL');
        expect(await engine.executeRaw('SELECT gbrain_owner_only_lineage() AS held')).toEqual([{ held: false }]);
        await move();
        expect(await engine.executeRaw("SELECT row_id FROM owner_only_marks WHERE row_table = 'takes' AND row_id = $1", [String(await idAt(to.id, 100_001))])).toHaveLength(1);
      } finally {
        await engine.executeRaw(`COMMENT ON TABLE owner_only_marks IS ${note?.text ? `'${note.text}'` : 'NULL'}`);
        await engine.executeRaw("DELETE FROM owner_only_marks WHERE row_table = 'pages' AND row_id = $1", [String(from.id)]);
      }
    });

    test('the surviving page\'s section is read only when there are takes to move, and a move goes on when it cannot be read', async () => {
      const { from, to } = await pages();
      await engine.executeRaw("UPDATE pages SET body_storage='segmented', compiled_truth=NULL, timeline=NULL, body_bytes=3 WHERE id=$1", [to.id]);
      let reads = 0;
      const carry = () => maintenanceTransaction(engine, tx => carryPageTakes(tx, from.id, to.id, { liveFence: async () => { reads++; return null; } }));
      await carry();
      expect(reads).toBe(0);
      await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles')]);
      await engine.resolveTake(from.id, 1, right);
      await carry();
      expect(reads).toBe(1);
      const [[row, , , quality]] = await rowsOf(to.id) as [[number, string, string, string]];
      expect(row).toBeGreaterThan(1_000_000_000);
      expect(quality).toBe('correct');
    });

    describe('through the page writers', () => {
      let cli: LocalRegistration;
      beforeAll(async () => { cli = await registerLocalWriter(engine, 'cli'); });
      const call = (op: string, source: string, params: Record<string, unknown>) => withVerifiedLocalRegistration(engine, cli, () => operationsByName[op]!.handler({ engine,
        config: { engine: engine.kind, embedding_disabled: true } as never, remote: false, sourceId: source, dryRun: false, logger: { info() {}, warn() {}, error() {} } },
      { slug: 'notes/bet-new', request_id: randomUUID(), ...params }));
      const remove = (source: string, row: number) => call('takes_remove', source, { row_num: row }).then(() => 'removed', (error: Error) => error.message);

      test('a moved take stays through a page saved without its takes section, the section restored from a backup, a sync and a second rename', async () => {
        const section = fenceBody([line(1, 'In the section', '2026-01')]);
        const { source, from, to, put, move, purge, extract } = await pages(section);
        const save = async (body: string) => call('put_page', source, { expected_revision: (await engine.readPageSnapshot('notes/bet-new', { sourceId: source }))!.revision, content: `---\ntype: note\ntitle: notes/bet-new\n---\n\n${body}\n` });
        await extract();
        await engine.addTakesBatch([bet(from.id, 1, 'Moved')]);
        await engine.resolveTake(from.id, 1, right);
        await move();
        await purge();
        await save('The section was lost in an edit.');
        await save(section);
        await extract();
        expect(await rowsOf(to.id)).toEqual([[1, 'In the section', '2026-01', null], [100_001, 'Moved', '2026-01', 'correct']]);
        const next = await put('notes/bet-newest', section);
        await maintenanceTransaction(engine, tx => movePageIdReferences(tx, to.id, next.id));
        expect(await rowsOf(next.id)).toEqual([[1, 'In the section', '2026-01', null], [200_001, 'Moved', '2026-01', 'correct']]);
      }, 60_000);

      test('takes remove drops one of two graded rows, then keeps the last one', async () => {
        const { source, from, to, move, purge } = await pages(fenceBody([line(1, 'Revenue doubles', '2026-01')]));
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles'), bet(from.id, 2, 'Only here'), bet(to.id, 1, 'Revenue doubles')]);
        for (const [page, row] of [[from.id, 1], [from.id, 2], [to.id, 1]] as const) await engine.resolveTake(page, row, right);
        await move();
        await purge();
        expect(await remove(source, 100_002)).not.toBe('removed');
        expect(await remove(source, 100_001)).toBe('removed');
        expect((await rowsOf(to.id)).map(t => [t[0], t[3]])).toEqual([[1, 'correct'], [100_002, 'correct']]);
        expect(await remove(source, 1)).toContain('Resolved takes are immutable');
        expect(await rowsOf(to.id)).toHaveLength(2);
      }, 60_000);

      test('takes remove drops the page\'s own ungraded row and refuses the graded one', async () => {
        const { source, from, to, move, purge } = await pages(fenceBody([line(1, 'Revenue doubles', '2026-01')]));
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles'), bet(to.id, 1, 'Revenue doubles')]);
        await engine.resolveTake(from.id, 1, right);
        await move();
        await purge();
        expect(await remove(source, 100_001)).not.toBe('removed');
        expect(await remove(source, 1)).toBe('removed');
        expect(await rowsOf(to.id)).toEqual([[100_001, 'Revenue doubles', '2026-01', 'correct']]);
      }, 60_000);
    });

    if (kind === 'postgres') {
      for (const page of ['surviving', 'old'] as const) {
        test(`a grade saved on the ${page} page while the takes move is kept`, async () => {
          const { from, to, move, purge } = await pages();
          await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles'), bet(to.id, 1, 'Revenue doubles')]);
          const target = page === 'surviving' ? to.id : from.id;
          let moving: Promise<unknown>;
          await engine.transaction(async tx => {
            await tx.resolveTake(target, 1, right);
            moving = move();
            await Promise.race([moving, Bun.sleep(1_500)]);
          });
          await moving!;
          await purge();
          expect((await rowsOf(to.id)).map(t => [t[0], t[3]])).toEqual(page === 'surviving' ? [[1, 'correct']] : [[1, null], [100_001, 'correct']]);
        }, 60_000);
      }

      test('a login that row-level security limits is refused before anything is written', async () => {
        const src = `rls-${randomUUID().slice(0, 8)}`;
        const role = `gbrain_carry_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [src]);
        const from = await engine.putPage('notes/rls-old', { type: 'note', title: 'Old', compiled_truth: 'Old' }, { sourceId: src });
        const to = await engine.putPage('notes/rls-new', { type: 'note', title: 'New', compiled_truth: 'New' }, { sourceId: src });
        const citer = await engine.putPage('notes/rls-citer', { type: 'note', title: 'Citer', compiled_truth: 'Cites' }, { sourceId: src });
        await engine.addTakesBatch([bet(from.id, 1, 'Revenue doubles', '2026-01')]);
        await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1,$2,1,1)', [citer.id, from.id]);
        const tables = (await engine.executeRaw<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname='public' ORDER BY 1")).map(r => r.t);
        const open = (table: string) => engine.executeRaw(`CREATE POLICY "${role}_open" ON "${table}" FOR ALL TO "${role}" USING (true) WITH CHECK (true)`);
        const carryAsRole = () => engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL ROLE "${role}"`);
          return carryPageTakes(tx, from.id, to.id);
        });
        await engine.executeRaw(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        try {
          await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO "${role}"`);
          await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${role}"`);
          await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
          for (const table of tables) await open(table);
          for (const table of ['takes', 'synthesis_evidence', 'take_horizons', 'take_purges', 'take_grade_cache', 'write_gate_receipts']) {
            await engine.executeRaw(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
            await engine.executeRaw(`DROP POLICY "${role}_open" ON "${table}"`);
            await expect(carryAsRole()).rejects.toThrow(`rls_visibility_required: carrying a page's takes requires complete access on ${table}`);
            await open(table);
          }
          expect(await rowsOf(from.id)).toHaveLength(1);
          expect(await engine.executeRaw('SELECT take_page_id FROM synthesis_evidence WHERE synthesis_page_id=$1', [citer.id])).toEqual([{ take_page_id: from.id }]);
          expect((await carryAsRole()).movedTakeIds).toHaveLength(1);
          expect(await engine.executeRaw('SELECT take_page_id FROM synthesis_evidence WHERE synthesis_page_id=$1', [citer.id])).toEqual([{ take_page_id: to.id }]);
        } finally {
          await engine.executeRaw(`DROP OWNED BY "${role}"`);
          await engine.executeRaw(`DROP ROLE "${role}"`);
        }
      }, 120_000);
    }
  });
}
