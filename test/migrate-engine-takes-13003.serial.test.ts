/**
 * #13003: `gbrain migrate` keeps takes. The copier used to leave the takes table behind, so grades, hand-added takes and
 * every row tied to a take were gone once the config switched. Runs the real command between two PGLite brains. A second
 * run after a failed one is in migrate-engine-takes-retry-13003.serial.test.ts and migrate-engine-takes-recopy-13003.serial.test.ts;
 * who may read a moved take, and a target that already holds takes, in migrate-engine-takes-access-13003.serial.test.ts;
 * the Postgres directions are in test/e2e/migrate-engine-takes-13003.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { configPath } from '../src/core/config.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { seedTakes, SYNTH_PAGE, takeRows, TAKE_PAGE } from './helpers/migrate-takes-fixture.ts';
import { activeEngine, beforeTargetStatement, failTargetStatement, migrate, noTargetYet, nonOwnerSees, onTarget, output, pageId, refuse23514, source, useTwoBrains } from './helpers/migrate-two-brains.ts';

describe('gbrain migrate keeps takes (#13003)', () => {
  useTwoBrains();

  test('takes, grades and every row tied to a take arrive unchanged', async () => {
    const seeded = await seedTakes(source);
    const before = await takeRows(source);
    noTargetYet();
    for (const [name, rows] of Object.entries(before)) expect([name, rows.length]).not.toEqual([name, 0]);

    await migrate();

    expect(currentExitCode()).toBe(0);
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => {
      expect(await takeRows(target)).toEqual(before);
      // The hold still hides the take, and a new take gets an id nothing else has.
      expect((await target.listTakes({ page_slug: TAKE_PAGE, active: true })).map(t => t.id)).toEqual([seeded.graded]);
      const [page] = await target.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [TAKE_PAGE]);
      await target.addTakesBatch([{ page_id: page!.id, row_num: 3, claim: 'added after the move', kind: 'take', holder: 'self' }]);
      const [added] = await target.executeRaw<{ id: number }>('SELECT id FROM takes WHERE row_num = 3');
      expect(Number(added!.id)).toBeGreaterThan(seeded.high);
    });
    expect(output.join('\n')).toMatch(/takes\s+3/);
  }, 120_000);

  test('a move that stops while saving the holds leaves no take without its hold, and the next run finishes it', async () => {
    await seedTakes(source);
    const before = await takeRows(source);
    const restore = failTargetStatement(sql => sql.includes('INSERT INTO needs_rederive'), new Error('Connection terminated unexpectedly'));
    try { await expect(migrate()).rejects.toThrow('Connection terminated'); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
    expect(await takeRows(source)).toEqual(before);
    await onTarget(async target => {
      expect(await target.executeRaw(`SELECT id FROM takes`)).toEqual([]);
    });

    await migrate();
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => { expect(await takeRows(target)).toEqual(before); });
  }, 120_000);

  for (const [what, edit, kept] of [
    ['a setting another command saves', (file: string, saved: object) => writeFileSync(file, JSON.stringify({ ...saved, schema_pack: 'saved-meanwhile' })), 'saved-meanwhile'],
    ['every setting when the file disappears', (file: string) => rmSync(file), 'saved-before'],
  ] as const) test(`${what} while the takes copy is kept at the switch`, async () => {
    await seedTakes(source);
    const file = configPath(), saved = { ...JSON.parse(readFileSync(file, 'utf8')), schema_pack: 'saved-before' };
    writeFileSync(file, JSON.stringify(saved));
    const restore = beforeTargetStatement(sql => sql.startsWith('LOCK TABLE takes'), () => edit(file, saved));
    try { await migrate(); } finally { restore(); }
    expect(activeEngine()).toBe('pglite');
    expect(JSON.parse(readFileSync(file, 'utf8')).schema_pack).toBe(kept);
  }, 120_000);

  test('a take that cannot be copied keeps the old brain active and is named', async () => {
    const { graded } = await seedTakes(source);
    const before = await takeRows(source);
    const restore = failTargetStatement((sql, params) => /INSERT INTO "?takes"?/.test(sql) && !!params?.some(p => String(p).includes('acme-example ships by June')),
      Object.assign(new Error('value rejected by a check'), { code: '23514' }));
    try { await migrate(); } finally { restore(); }
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain(`takes id ${graded}`);

    _resetCliExitVerdictForTests();
    await migrate();
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => { expect(await takeRows(target)).toEqual(before); });
  }, 120_000);

  test('takes on a deleted page stay behind with it, and the summary says so', async () => {
    await seedTakes(source);
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE slug = $1', [TAKE_PAGE]);
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(output.join('\n')).toContain('3 on deleted pages not copied');
    await onTarget(async target => {
      const rows = await takeRows(target);
      expect(rows.takes).toEqual([]);
      expect(rows.take_proposals).toHaveLength(1);
      expect(rows.take_purges).toHaveLength(1);
    });
  }, 120_000);

  test('a take keeps everything but its vector when the target sizes vectors differently', async () => {
    const { graded } = await seedTakes(source);
    await source.executeRaw(`UPDATE takes SET write_origin = '{"embedding": null}'::jsonb WHERE id = $1`, [graded]);
    const before = await takeRows(source);
    await onTarget(async target => {
      await target.initSchema();
      await target.executeRaw('DROP INDEX IF EXISTS idx_takes_embedding_hnsw');
      await target.executeRaw('ALTER TABLE takes ALTER COLUMN embedding TYPE vector(8)');
    });
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(output.join('\n')).toContain('1 embedding(s) dropped');
    await onTarget(async target => {
      const strip = (rows: unknown[]) => (rows as Array<Record<string, unknown>>).map(({ embedding: _e, embedded_at: _a, embedding_model: _m, embedded_text_hash: _h, ...rest }) => rest);
      const after = await takeRows(target);
      expect(strip(after.takes!)).toEqual(strip(before.takes!));
      expect(await target.executeRaw('SELECT id FROM takes WHERE id = $1 AND embedding IS NULL AND embedded_at IS NULL', [graded])).toHaveLength(1);
      expect({ ...after, takes: [] }).toEqual({ ...before, takes: [] });
    });
  }, 120_000);

  test('a take is still reached from the page its fact came from', async () => {
    const { graded, factId } = await seedTakes(source);
    await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, 'default'), ('takes', $3, 'facts', $1, 'default')",
      [String(factId), String(await pageId(source, SYNTH_PAGE)), String(graded)]);
    await migrate();
    await onTarget(async target => {
      expect(await target.executeRaw(`SELECT t.derived_id AS take FROM derivation_inputs f JOIN derivation_inputs t ON t.input_table = 'facts' AND t.input_id = f.derived_id AND t.derived_table = 'takes'
        WHERE f.derived_table = 'facts' AND f.input_table = 'pages' AND f.input_id = $1`, [String(await pageId(target, SYNTH_PAGE))])).toEqual([{ take: String(graded) }]);
    });
  }, 120_000);

  test('a fact that two notes state outlives the first one after the move (#13291)', async () => {
    const { factId } = await seedTakes(source);
    const edge = async (table: string, page: number, window = '') => source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, $2, $3, 'default')",
      [String(factId), table, `${page}${window}`]);
    await edge('pages', await pageId(source, SYNTH_PAGE));
    for (const page of [await pageId(source, TAKE_PAGE), 999_999]) { await edge('restating_pages', page); await edge('restating_windows', page, ':7:2:abc'); }
    await migrate();
    await onTarget(async target => {
      const inputs = async () => (await target.executeRaw<{ at: string }>("SELECT input_table || ' ' || input_id AS at FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1 AND input_table <> 'takes' ORDER BY 1", [String(factId)])).map(r => r.at);
      const [first, second] = [await pageId(target, SYNTH_PAGE), await pageId(target, TAKE_PAGE)];
      expect(second).not.toBe(await pageId(source, TAKE_PAGE));
      expect(await inputs()).toEqual([`pages ${first}`, `restating_pages ${second}`, `restating_windows ${second}:7:2:abc`]);
      await target.softDeletePage(SYNTH_PAGE, { sourceId: 'default' });
      expect(await inputs()).toContain(`pages ${second}`);
      expect(await target.executeRaw('SELECT id FROM facts WHERE id = $1 AND expired_at IS NULL', [factId])).toHaveLength(1);
    });
  }, 120_000);

  test('hundreds of takes arrive complete, and one the target refuses is named', async () => {
    const page = await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
    await source.addTakesBatch(Array.from({ length: 450 }, (_, i) => ({ page_id: page.id, row_num: i + 1, claim: `claim number ${i + 1}.`, kind: 'take' as const, holder: 'self' })));
    const before = await takeRows(source);
    const [refused] = await source.executeRaw<{ id: number }>("SELECT id FROM takes WHERE claim = 'claim number 333.'");
    const restore = refuse23514('claim number 333.');
    try { await migrate(); } finally { restore(); }
    expect(output.join('\n')).toContain(`the target refused takes id ${refused!.id} (invalid_data)`);
    expect(activeEngine()).toBe('postgres');

    _resetCliExitVerdictForTests();
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(takeRows)).toEqual(before);
  }, 120_000);

  test('a member added to the target while the move runs stops the takes', async () => {
    await seedTakes(source);
    const restore = beforeTargetStatement(sql => /INSERT INTO "?takes"?/.test(sql), "INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice')");
    try { await migrate(); } finally { restore(); }
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain('other people can read one of the two databases now');
    await onTarget(async target => { expect(await target.executeRaw('SELECT id FROM takes')).toEqual([]); });
  }, 120_000);

  test('a page the target would show to more people stops the takes', async () => {
    await seedTakes(source);
    const restore = beforeTargetStatement(sql => sql.includes('page_readers'), `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE slug = '${TAKE_PAGE}'`);
    try { await migrate(); } finally { restore(); }
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain(`the takes on default/${TAKE_PAGE}`);
    await onTarget(async target => { expect(await target.executeRaw('SELECT id FROM takes')).toEqual([]); });
  }, 120_000);

  test('a statement timeout stops the move instead of blaming a take', async () => {
    await seedTakes(source);
    const restore = failTargetStatement(sql => /INSERT INTO "?takes"?/.test(sql), Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    try { await expect(migrate()).rejects.toThrow('statement timeout'); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).not.toContain('the target refused takes id');
  }, 120_000);

  test('a brain that keeps everything owner-only marks each copied take', async () => {
    const { graded, factId } = await seedTakes(source);
    await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', $1, 'facts', $2, 'default')", [String(graded), String(factId)]);
    await source.executeRaw('SELECT gbrain_owner_only_hold()');
    await source.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded')");
    const hidden = await source.executeRaw<{ id: string }>("SELECT id::text AS id FROM takes WHERE gbrain_owner_only_lineage('takes', id) ORDER BY id");
    expect(hidden.map(t => t.id)).toContain(String(graded));
    await migrate();
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => {
      expect(await target.executeRaw("SELECT row_id AS id FROM owner_only_marks WHERE row_table = 'takes' ORDER BY row_id::int")).toEqual(hidden);
    });
  }, 120_000);

  test('an input page recorded by name, or deleted, stays on the record', async () => {
    const { graded, factId } = await seedTakes(source);
    const gone = await source.putPage('notes/gone-example', { type: 'note', title: 'Gone', compiled_truth: 'gone', timeline: '', frontmatter: {} });
    await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, 'default'), ('takes', $3, 'pages', $4, 'default')",
      [String(factId), `default:${SYNTH_PAGE}`, String(graded), String(gone.id)]);
    await source.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone-example'");
    await migrate();
    await onTarget(async target => {
      expect(await target.executeRaw("SELECT derived_table, derived_id, input_id FROM derivation_inputs WHERE input_table = 'pages' AND input_id LIKE '%:%' ORDER BY 1")).toEqual([
        { derived_table: 'facts', derived_id: String(factId), input_id: `default:${SYNTH_PAGE}` },
      ]);
      // The deleted page moved along, so the edge names it by its id there: a purge on the target finds it.
      expect(await target.executeRaw("SELECT d.derived_id, p.slug, p.deleted_at IS NOT NULL AS deleted FROM derivation_inputs d JOIN pages p ON p.id::text = d.input_id WHERE d.derived_table = 'takes' AND d.input_table = 'pages' AND p.slug = 'notes/gone-example'")).toEqual([
        { derived_id: String(graded), slug: 'notes/gone-example', deleted: true },
      ]);
    });
  }, 120_000);
});
