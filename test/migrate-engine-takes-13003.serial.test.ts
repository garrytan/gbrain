/**
 * #13003: `gbrain migrate` keeps takes. The copier used to leave the takes table behind, so grades, hand-added takes and
 * every row tied to a take were gone once the config switched. Runs the real command between two PGLite brains. A second
 * run after a failed one is in migrate-engine-takes-retry-13003.serial.test.ts and migrate-engine-takes-recopy-13003.serial.test.ts;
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

  test('owner-only takes stay owner-only', async () => {
    await source.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('private-example', 'private-example', '{"owner_only": true}'::jsonb)`);
    const secret = await source.putPage('notes/private-example', { type: 'note', title: 'Private', compiled_truth: 'private', timeline: '', frontmatter: {} }, { sourceId: 'private-example' });
    const { graded, high } = await seedTakes(source);
    // One take came from the owner-only page; another is marked because its owner-only origin is gone.
    await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', $1, 'pages', $2, 'private-example')", [String(graded), String(secret.id)]);
    await source.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('takes', $1)", [String(high)]);
    await source.addTakesBatch([{ page_id: secret.id, row_num: 1, claim: 'private claim', kind: 'take', holder: 'self' }]);
    const ownerOnly = (engine: PGLiteEngine) => engine.executeRaw(
      `SELECT t.id::int AS id FROM takes t WHERE gbrain_owner_only_lineage('takes', t.id) OR gbrain_owner_only_lineage('pages', t.page_id) ORDER BY t.id`);
    const before = await ownerOnly(source);
    expect(before).toHaveLength(3);
    await migrate();
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => {
      expect(await ownerOnly(target)).toEqual(before);
      // The take in the owner-only source is covered by that source, so sharing the source later opens it as before.
      expect(await target.executeRaw("SELECT row_id FROM owner_only_marks WHERE row_table = 'takes' ORDER BY row_id::int")).toEqual([{ row_id: String(graded) }, { row_id: String(high) }]);
    });
  }, 120_000);

  test('a target holding takes on a deleted page is refused, not overwritten', async () => {
    await onTarget(async target => {
      await target.initSchema();
      await seedTakes(target);
      await target.executeRaw('DELETE FROM facts');
      await target.executeRaw('UPDATE pages SET deleted_at = now()');
    });
    const kept = await onTarget(takeRows);
    await source.putPage('notes/a', { type: 'note', title: 'A', compiled_truth: 'a', timeline: '', frontmatter: {} });
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(output.join('\n')).toContain('Target brain is not empty');
    expect(await onTarget(takeRows)).toEqual(kept);
  }, 120_000);

  test('a target that cannot be checked for saved facts is not treated as empty', async () => {
    const kept = await onTarget(async target => {
      await target.initSchema();
      await target.insertFact({ fact: 'only copy of this fact', source: 'cli:remember' }, { source_id: 'default' });
      return target.executeRaw('SELECT id, fact FROM facts');
    });
    const restore = failTargetStatement(sql => /SELECT 1 AS one FROM "?facts"?/.test(sql),
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    try { await expect(migrate()).rejects.toThrow('statement timeout'); } finally { restore(); }
    expect(activeEngine()).toBe('postgres');
    expect(await onTarget(t => t.executeRaw('SELECT id, fact FROM facts'))).toEqual(kept);
  }, 120_000);


  /** Everything the old brain holds, as text. */
  async function snapshot(engine: PGLiteEngine): Promise<string> {
    const tables = await engine.executeRaw<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    const parts = [];
    for (const { name } of tables) parts.push(`${name}: ${JSON.stringify(await engine.executeRaw(`SELECT to_jsonb(t)::text AS row FROM "${name}" t ORDER BY 1`))}`);
    return parts.join('\n');
  }

  describe('takes whose privacy the copy cannot bring along stop the move before anything is copied', () => {
    async function expectRefused(reason: string) {
      const before = await snapshot(source);
      await expect(migrate()).rejects.toMatchObject({ code: 'writer_coordinator_required', reason });
      expect(activeEngine()).toBe('postgres');
      expect(await snapshot(source)).toBe(before);
      await onTarget(async target => {
        for (const table of ['pages', 'takes', 'facts']) expect(await target.executeRaw(`SELECT 1 FROM ${table}`)).toEqual([]);
      });
    }

    test('a folder rule', async () => {
      await seedTakes(source);
      await source.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING");
      await source.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'people-alice', 'people/', ARRAY['member:alice-example']::text[], 1, true)");
      await source.executeRaw('UPDATE pages SET folder_rule_ids = gbrain_access_folder_rules(source_id, slug)');
      await expectRefused('takes_page_access');
    }, 120_000);

    test('a page that came from an owner-only page', async () => {
      await source.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('private-example', 'private-example', '{"owner_only": true}'::jsonb)`);
      const secret = await source.putPage('notes/private-example', { type: 'note', title: 'Private', compiled_truth: 'private', timeline: '', frontmatter: {} }, { sourceId: 'private-example' });
      await seedTakes(source);
      await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'private-example')", [String(await pageId(source, TAKE_PAGE)), String(secret.id)]);
      await expectRefused('takes_page_access');
    }, 120_000);

    test('another member of the brain', async () => {
      await seedTakes(source);
      await source.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice')");
      await expectRefused('takes_read_policy');
    }, 120_000);

    test('a target set to ignore an old spelling of the privacy label that this brain honors by default', async () => {
      await seedTakes(source);
      await onTarget(async target => { await target.initSchema(); await target.setConfig('visibility.honor_aliases', 'false'); });
      await expectRefused('takes_read_policy');
    }, 120_000);

    test('a target set to ignore an old spelling of the privacy label that this brain is set to honor', async () => {
      await seedTakes(source);
      await source.setConfig('visibility.honor_aliases', 'true');
      await onTarget(async target => { await target.initSchema(); await target.setConfig('visibility.honor_aliases', 'false'); });
      await expectRefused('takes_read_policy');
    }, 120_000);

    test('a database from before grades had a quality', async () => {
      await seedTakes(source);
      await source.executeRaw("UPDATE config SET value = '42' WHERE key = 'version'");
      await expectRefused('takes_schema_behind');
    }, 120_000);
  });

  test('a brain without takes still moves when its access rules stay behind', async () => {
    await source.putPage('people/bob-example', { type: 'person', title: 'Bob', compiled_truth: 'Bob.', timeline: '', frontmatter: {} });
    await source.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice')");
    await migrate();
    expect(activeEngine()).toBe('pglite');
  }, 120_000);

  test('a take on a private page stays private', async () => {
    const page = await source.putPage('notes/private-example', { type: 'note', title: 'Private', compiled_truth: 'private', timeline: '', frontmatter: { visibility: 'private' } });
    const open = await source.putPage('notes/open-example', { type: 'note', title: 'Open', compiled_truth: 'open', timeline: '', frontmatter: {} });
    await source.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'private claim', kind: 'take', holder: 'world' }, { page_id: open.id, row_num: 1, claim: 'open claim', kind: 'take', holder: 'world' }]);
    expect(await nonOwnerSees(source)).toEqual(['open claim']);
    await migrate();
    expect(activeEngine()).toBe('pglite');
    expect(await onTarget(nonOwnerSees)).toEqual(['open claim']);
  }, 120_000);

  test('a page made private between a failed run and the next one arrives private, with its takes', async () => {
    await seedTakes(source);
    const restore = refuse23514('acme-example ships by June');
    try { await migrate(); } finally { restore(); }
    expect(currentExitCode()).toBe(1);
    await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example (private)', compiled_truth: 'Alice note.', timeline: '', frontmatter: { visibility: 'private' } });
    const before = await takeRows(source);

    _resetCliExitVerdictForTests();
    await migrate();
    expect(activeEngine()).toBe('pglite');
    await onTarget(async target => {
      expect(await nonOwnerSees(target)).toEqual([]);
      expect(await target.executeRaw('SELECT title FROM pages WHERE slug = $1', [TAKE_PAGE])).toEqual([{ title: 'Alice Example (private)' }]);
      expect(await takeRows(target)).toEqual(before);
    });
  }, 120_000);

  test('a refused take leaves the old brain as it was, and copied facts keep their holds', async () => {
    const { factId } = await seedTakes(source);
    await source.markNeedsRederive('facts', [String(factId)], 'default', null, 'input_purged', []);
    const before = await snapshot(source);
    const restore = refuse23514('acme-example ships by June');
    try { await migrate(); } finally { restore(); }
    expect(currentExitCode()).toBe(1);
    expect(activeEngine()).toBe('postgres');
    expect(await snapshot(source)).toBe(before);
    await onTarget(async target => {
      expect(await target.executeRaw('SELECT id FROM takes')).toEqual([]);
      expect(await target.executeRaw('SELECT derived_table, derived_id FROM needs_rederive')).toEqual([{ derived_table: 'facts', derived_id: String(factId) }]);
    });
  }, 120_000);

  test('a new take never gets the id of one that stayed behind', async () => {
    await seedTakes(source);
    const gone = await source.putPage('notes/gone-example', { type: 'note', title: 'Gone', compiled_truth: 'gone', timeline: '', frontmatter: {} });
    await source.addTakesBatch([{ page_id: gone.id, row_num: 1, claim: 'left behind', kind: 'take', holder: 'self' }]);
    const [left] = await source.executeRaw<{ id: number }>("SELECT id FROM takes WHERE claim = 'left behind'");
    const fact = await source.insertFact({ fact: 'points at the take left behind', source: 'cli:remember' }, { source_id: 'default' });
    await source.executeRaw('UPDATE facts SET consolidated_at = now(), consolidated_into = $1 WHERE id = $2', [left!.id, fact.id]);
    await source.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone-example'");
    await migrate();
    await onTarget(async target => {
      await target.addTakesBatch([{ page_id: await pageId(target, TAKE_PAGE), row_num: 3, claim: 'added after the move', kind: 'take', holder: 'self' }]);
      const [added] = await target.executeRaw<{ id: number }>('SELECT id FROM takes WHERE row_num = 3');
      expect(Number(added!.id)).toBeGreaterThan(Number(left!.id));
    });
  }, 120_000);

  test('a target with only review history is refused, and --force leaves none of its privacy marks on the new takes', async () => {
    const { graded } = await seedTakes(source);
    const before = await takeRows(source);
    await onTarget(async target => {
      await target.initSchema();
      await target.executeRaw("INSERT INTO trust_proposals (action, source_id, target_table, target_id, before_state, after_state, proposer) VALUES ('confirm', 'default', 'facts', 1, '{}'::jsonb, '{}'::jsonb, 'agent')");
    });
    await migrate();
    expect(currentExitCode()).toBe(1);
    expect(output.join('\n')).toContain('its trust_proposals table has rows');

    await onTarget(async target => {
      await target.markNeedsRederive('takes', [String(graded)], 'default', null, 'input_purged', []);
      await target.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('takes', $1)", [String(graded)]);
      await target.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', $1, 'facts', '999', 'default')", [String(graded)]);
      await target.executeRaw('SELECT gbrain_owner_only_hold()');
    });
    _resetCliExitVerdictForTests();
    await migrate('--force');
    expect(currentExitCode()).toBe(0);
    await onTarget(async target => {
      expect(await takeRows(target)).toEqual(before);
      expect(await target.executeRaw('SELECT * FROM owner_only_marks')).toEqual([]);
      expect((await target.listTakes({ page_slug: TAKE_PAGE, active: true })).map(t => t.id)).toEqual([graded]);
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

  test('an input page recorded by name, or left behind, stays on the record', async () => {
    const { graded, factId } = await seedTakes(source);
    const gone = await source.putPage('notes/gone-example', { type: 'note', title: 'Gone', compiled_truth: 'gone', timeline: '', frontmatter: {} });
    await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, 'default'), ('takes', $3, 'pages', $4, 'default')",
      [String(factId), `default:${SYNTH_PAGE}`, String(graded), String(gone.id)]);
    await source.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone-example'");
    await migrate();
    await onTarget(async target => {
      expect(await target.executeRaw("SELECT derived_table, derived_id, input_id FROM derivation_inputs WHERE input_table = 'pages' AND input_id LIKE '%:%' ORDER BY 1")).toEqual([
        { derived_table: 'facts', derived_id: String(factId), input_id: `default:${SYNTH_PAGE}` },
        { derived_table: 'takes', derived_id: String(graded), input_id: 'default:notes/gone-example' },
      ]);
    });
  }, 120_000);
});
