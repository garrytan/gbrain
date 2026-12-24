/**
 * #13003: `gbrain migrate` keeps who may read a take. Split from migrate-engine-takes-13003.serial.test.ts to keep each serial
 * file well under the pool's per-file wall clock: takes stay as private as they were, a move whose privacy the copy cannot
 * bring along stops before anything is copied, and a target that already holds takes or review history is not overwritten.
 * Runs the real command between two PGLite brains.
 */
import { describe, expect, test } from 'bun:test';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { seedTakes, SYNTH_PAGE, takeRows, TAKE_PAGE } from './helpers/migrate-takes-fixture.ts';
import { activeEngine, beforeTargetStatement, failTargetStatement, migrate, noTargetYet, nonOwnerSees, onTarget, output, pageId, refuse23514, source, useTwoBrains } from './helpers/migrate-two-brains.ts';

describe('gbrain migrate keeps who may read a take (#13003)', () => {
  useTwoBrains();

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
});
