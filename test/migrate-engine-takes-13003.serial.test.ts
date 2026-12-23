/**
 * #13003: `gbrain migrate` keeps takes. The copier used to leave the takes table behind, so grades, hand-added takes and
 * every row tied to a take were gone once the config switched. Runs the real command between two PGLite brains; the
 * Postgres directions are in test/e2e/migrate-engine-takes-13003.test.ts.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { seedTakes, SYNTH_PAGE, takeRows, TAKE_PAGE } from './helpers/migrate-takes-fixture.ts';

const ENV = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL'] as const;
type RawFn = PGLiteEngine['executeRaw'];

describe('gbrain migrate keeps takes (#13003)', () => {
  let saved: Record<string, string | undefined>;
  let exitCode: typeof process.exitCode;
  let base: string;
  let targetPath: string;
  let source: PGLiteEngine;
  let output: string[];
  let restores: Array<() => void>;

  beforeEach(async () => {
    _resetCliExitVerdictForTests();
    saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
    exitCode = process.exitCode;
    for (const k of ENV) delete process.env[k];
    base = mkdtempSync(join(tmpdir(), 'gbrain-migrate-takes-'));
    process.env.GBRAIN_HOME = join(base, 'home');
    targetPath = join(base, 'target.pglite');
    saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });
    output = [];
    restores = (['log', 'warn', 'error'] as const).map(level => {
      const spy = spyOn(console, level).mockImplementation((...args: unknown[]) => { output.push(args.join(' ')); });
      return () => spy.mockRestore();
    });
    source = new PGLiteEngine();
    await source.connect({});
    await source.initSchema();
  });

  afterEach(async () => {
    for (const restore of restores) restore();
    await source.disconnect();
    _resetCliExitVerdictForTests();
    process.exitCode = exitCode ?? 0;
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(base, { recursive: true, force: true });
  });

  const migrate = (...extra: string[]) => runMigrateEngine(source, ['--to', 'pglite', '--path', targetPath, ...extra]);
  const activeEngine = () => loadConfigFileOnly()?.engine;

  async function onTarget<T>(fn: (target: PGLiteEngine) => Promise<T>): Promise<T> {
    const target = new PGLiteEngine();
    await target.connect({ database_path: targetPath });
    try { return await fn(target); } finally { await target.disconnect(); }
  }

  /** Fails every statement `when` picks, on any engine other than the source. */
  function failTargetStatement(when: (sql: string, params?: unknown[]) => boolean, error: Error): () => void {
    const original = PGLiteEngine.prototype.executeRaw;
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(function (this: PGLiteEngine, ...args: Parameters<RawFn>) {
      if (this !== source && !Object.prototype.isPrototypeOf.call(source, this) && when(args[0], args[1] as unknown[])) return Promise.reject(error);
      return original.apply(this, args);
    } as RawFn);
    return () => spy.mockRestore();
  }

  /** Runs `add` once, just before the first statement `when` picks: a statement on the target, or a function. */
  function beforeTargetStatement(when: (sql: string) => boolean, add: string | (() => void)): () => void {
    const original = PGLiteEngine.prototype.executeRaw;
    let done = false;
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<RawFn>) {
      if (!done && this !== source && !Object.prototype.isPrototypeOf.call(source, this) && when(args[0])) { done = true; if (typeof add === 'string') await original.call(this, add); else add(); }
      return original.apply(this, args);
    } as RawFn);
    return () => spy.mockRestore();
  }

  test('takes, grades and every row tied to a take arrive unchanged', async () => {
    const seeded = await seedTakes(source);
    const before = await takeRows(source);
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

  const refuse23514 = (claim: string) => failTargetStatement((sql, params) => /INSERT INTO "?takes"?/.test(sql) && !!params?.some(p => String(p).includes(claim)),
    Object.assign(new Error('value rejected by a check'), { code: '23514' }));
  const pageId = async (engine: PGLiteEngine, slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
  const nonOwnerSees = async (engine: PGLiteEngine) => (await engine.listTakes({ excludePrivate: true })).map(t => t.claim).sort();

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

  describe('a run after a failed one', () => {
    async function failOnce() {
      await seedTakes(source);
      const restore = refuse23514('acme-example ships by June');
      try { await migrate(); } finally { restore(); }
      expect(currentExitCode()).toBe(1);
      _resetCliExitVerdictForTests();
    }

    test('refuses another database that is at the same path now', async () => {
      await failOnce();
      rmSync(targetPath, { recursive: true, force: true });
      const kept = await onTarget(async target => { await target.initSchema(); await seedTakes(target); return takeRows(target); });
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(activeEngine()).toBe('postgres');
      expect(output.join('\n')).toContain('Nothing shows that the database at the target is the one the earlier migration was copying into');
      expect(await onTarget(takeRows)).toEqual(kept);
    }, 120_000);

    test('refuses to delete take history added to the target since', async () => {
      await failOnce();
      await onTarget(target => target.executeRaw("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id) VALUES ('default', 'people/bob-example', 'h', 'v', 'r', 'added later', 'bet', 'self', 0.5, 'm')"));
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(output.join('\n')).toContain("Target brain's take_proposals table already has rows about takes");
      expect(await onTarget(t => t.executeRaw('SELECT claim_text FROM take_proposals'))).toEqual([{ claim_text: 'added later' }]);
    }, 120_000);

    /** Leaves the manifest and the target as a release that copied no takes would have. */
    async function asOlderRelease() {
      const manifestPath = join(process.env.GBRAIN_HOME!, '.gbrain', 'migrate-manifest.json');
      const { run: _run, ...older } = JSON.parse(readFileSync(manifestPath, 'utf8'));
      writeFileSync(manifestPath, JSON.stringify(older));
      await onTarget(target => target.executeRaw("DELETE FROM config WHERE key LIKE 'migrate.cop%'"));
    }

    /** Stops a run while it empties the tables it fills again, long before the takes. */
    async function failBeforeTakes() {
      const restore = failTargetStatement(sql => /DELETE FROM "?files"?/.test(sql), new Error('Connection terminated unexpectedly'));
      try { await expect(migrate()).rejects.toThrow('Connection terminated'); } finally { restore(); }
      expect(activeEngine()).toBe('postgres');
    }

    /** Stops a run at the switch itself, once its takes have landed. */
    async function failAtSwitch() {
      const config = join(process.env.GBRAIN_HOME!, '.gbrain', 'config.json');
      const kept = readFileSync(config, 'utf8');
      const restore = beforeTargetStatement(sql => sql.startsWith('LOCK TABLE takes'), () => { rmSync(config); mkdirSync(config); });
      try { await expect(migrate()).rejects.toThrow(); } finally { restore(); rmSync(config, { recursive: true }); writeFileSync(config, kept, { mode: 0o600 }); }
      expect(activeEngine()).toBe('postgres');
    }

    const visibleClaims = (target: PGLiteEngine) => target.listTakes({ takesHoldersAllowList: ['self', 'world'] }).then(takes => takes.map(t => t.claim));

    test('a run that failed anywhere before the end left no takes, so one hidden since is never shown', async () => {
      await seedTakes(source);
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: { visibility: 'private' } });
      await failBeforeTakes();
      const none = Object.fromEntries(Object.keys(await takeRows(source)).map(table => [table, []]));
      expect(await onTarget(takeRows)).toEqual(none);

      const [{ id }] = await source.executeRaw<{ id: string }>('SELECT id::text AS id FROM takes WHERE row_num = 1');
      await source.markNeedsRederive('takes', [id], 'default', null, 'input_purged', []);
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
      const before = await takeRows(source);
      const restore = failTargetStatement(sql => /INSERT INTO "?facts"?/.test(sql), new Error('Connection terminated unexpectedly'));
      try { await migrate().catch(() => undefined); } finally { restore(); }
      expect(activeEngine()).toBe('postgres');
      expect(await onTarget(visibleClaims)).toEqual([]);

      _resetCliExitVerdictForTests();
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(takeRows)).toEqual(before);
    }, 120_000);

    test('a run that stopped at the switch is not run again over its takes, and --force starts over', async () => {
      await seedTakes(source);
      const before = await takeRows(source);
      await failAtSwitch();
      const kept = await onTarget(async target => {
        await target.resolveTake(await pageId(target, TAKE_PAGE), 2, { quality: 'incorrect', resolvedBy: 'self' });
        return takeRows(target);
      });
      expect(kept.takes).toHaveLength(before.takes!.length);
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(output.join('\n')).toContain("Target brain's takes table already has rows about takes");
      expect(await onTarget(takeRows)).toEqual(kept);
      _resetCliExitVerdictForTests();
      await migrate('--force');
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(takeRows)).toEqual(before);
    }, 120_000);

    test('stops when another move starts filling the same database', async () => {
      await seedTakes(source);
      const restore = beforeTargetStatement(sql => sql.startsWith('LOCK TABLE takes'), "UPDATE config SET value = 'another run' WHERE key = 'migrate.copy_run'");
      try { await migrate(); } finally { restore(); }
      expect(currentExitCode()).toBe(1);
      expect(activeEngine()).toBe('postgres');
      expect(output.join('\n')).toContain('another move is filling that database now');
      expect(await onTarget(t => t.executeRaw('SELECT id FROM takes'))).toEqual([]);
    }, 120_000);

    for (const [what, insert, rows] of [
      ['facts', "INSERT INTO facts (source_id, fact, source) VALUES ('default', 'only copy of this fact', 'cli:remember')", 'SELECT fact FROM facts'],
      ['takes', "INSERT INTO takes (page_id, row_num, claim, kind, holder) SELECT id, 9, 'only copy of this take', 'take', 'self' FROM pages WHERE slug = 'people/bob-example'", 'SELECT claim FROM takes'],
    ] as const) test(`after a run by an older release, refuses a new database at the same path that has ${what} of its own, until --force`, async () => {
      await failOnce();
      await asOlderRelease();
      rmSync(targetPath, { recursive: true, force: true });
      const kept = await onTarget(async target => {
        await target.initSchema();
        if (what === 'takes') await target.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Bob note.', timeline: '', frontmatter: {} });
        await target.executeRaw(insert);
        return target.executeRaw(rows);
      });
      expect(kept).toHaveLength(1);
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(activeEngine()).toBe('postgres');
      expect(output.join('\n')).toContain('Target brain is not empty');
      expect(await onTarget(t => t.executeRaw(rows))).toEqual(kept);

      _resetCliExitVerdictForTests();
      const before = await takeRows(source);
      await migrate('--force');
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(takeRows)).toEqual(before);
    }, 120_000);

    test('goes on when a page with a hidden take changed on this brain since', async () => {
      const { graded } = await seedTakes(source);
      await source.markNeedsRederive('takes', [String(graded)], 'default', null, 'input_purged', []);
      await failBeforeTakes();
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example (new)', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
      const before = await takeRows(source);
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(takeRows)).toEqual(before);
    }, 120_000);

    for (const [table, insert] of [
      ['needs_rederive', "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('takes', '7', 'default', 'added since')"],
      ['owner_only_marks', "INSERT INTO owner_only_marks (row_table, row_id) VALUES ('takes', '7')"],
      ['derivation_inputs', "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('takes', '7', 'pages', 'default:people/bob-example', 'default')"],
    ] as const) test(`refuses to go on over rows about takes added to ${table} on the target since`, async () => {
      await failOnce();
      const rows = (target: PGLiteEngine) => target.executeRaw(`SELECT * FROM ${table}`);
      const kept = await onTarget(async target => { await target.executeRaw(insert); return rows(target); });
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(activeEngine()).toBe('postgres');
      expect(output.join('\n')).toContain(`Target brain's ${table} table already has rows about takes`);
      expect(await onTarget(rows)).toEqual(kept);
    }, 120_000);

    test('copies a timeline entry, tag and raw data added to a page that did not change itself', async () => {
      await failOnce();
      const updated = () => source.executeRaw('SELECT updated_at::text AS at, content_hash FROM pages WHERE slug = $1', [TAKE_PAGE]);
      const page = await updated();
      const id = await pageId(source, TAKE_PAGE);
      await source.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-01-03', 'test', 'added since', '')", [id]);
      await source.executeRaw("INSERT INTO tags (page_id, tag) VALUES ($1, 'added-since')", [id]);
      await source.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'added-since', '{"kept": true}'::jsonb)`, [id]);
      expect(await updated()).toEqual(page);
      await migrate();
      expect(activeEngine()).toBe('pglite');
      await onTarget(async target => {
        expect(await target.executeRaw("SELECT summary FROM timeline_entries WHERE summary = 'added since'")).toHaveLength(1);
        expect(await target.getTags(TAKE_PAGE)).toContain('added-since');
        expect((await target.getRawData(TAKE_PAGE, 'added-since')).map(r => r.data)).toEqual([{ kept: true }]);
      });
    }, 120_000);

    test('drops a tag and raw data taken off a page since', async () => {
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
      await source.addTag(TAKE_PAGE, 'kept');
      await source.addTag(TAKE_PAGE, 'taken-off');
      await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain' });
      await failOnce();
      await source.removeTag(TAKE_PAGE, 'taken-off');
      await source.executeRaw('DELETE FROM raw_data');
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(async t => [await t.getTags(TAKE_PAGE), await t.getRawData(TAKE_PAGE)])).toEqual([['kept'], []]);
    }, 120_000);

    for (const [table, insert, column] of [
      ['facts', "INSERT INTO facts (source_id, fact, source) VALUES ('default', 'only copy of this fact', 'cli:remember')", 'fact'],
      ['open_loops', "INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector) VALUES ('default', 'k', 'decision_pending', 'only copy of this loop', 'manual')", 'summary'],
      ['loop_suppressions', "INSERT INTO loop_suppressions (source_id, kind, value) VALUES ('default', 'sender', 'noreply@example.com')", 'value'],
      ['files', "INSERT INTO files (source_id, filename, storage_path, content_hash) VALUES ('default', 'a.txt', 'only/a.txt', 'h')", 'storage_path'],
    ] as const) test(`never deletes a row added to ${table} on the target since, until --force`, async () => {
      await failOnce();
      const rows = (target: PGLiteEngine) => target.executeRaw(`SELECT ${column} FROM ${table} ORDER BY id`);
      const kept = await onTarget(async target => { await target.executeRaw(insert); return rows(target); });
      await expect(migrate()).rejects.toThrow(`The new database's ${table} table has 1 row that this brain doesn't have`);
      expect(activeEngine()).toBe('postgres');
      expect(await onTarget(rows)).toEqual(kept);
      const before = await takeRows(source);
      await migrate('--force');
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(takeRows)).toEqual(before);
      expect(await onTarget(rows)).toEqual(await rows(source));
    }, 120_000);

    test('starts over when something was purged on this brain since', async () => {
      await failOnce();
      await source.executeRaw('UPDATE sources SET purge_epoch = purge_epoch + 1');
      await migrate();
      expect(currentExitCode()).toBe(1);
      expect(activeEngine()).toBe('postgres');
      expect(output.join('\n')).toContain('Something was permanently removed from this brain since the migration started');
      _resetCliExitVerdictForTests();
      await migrate('--force');
      expect(activeEngine()).toBe('pglite');
    }, 120_000);

    /** Changes a copied page's rows on the target, but not the page. */
    const changeCopy = () => onTarget(async target => {
      const id = await pageId(target, TAKE_PAGE);
      await target.executeRaw(`UPDATE raw_data SET data = '{"edited": "in the new database"}'::jsonb WHERE page_id = $1`, [id]);
      await target.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-01-04', 'test', 'only in the new database', '')", [id]);
    });
    const copyRows = (target: PGLiteEngine) => target.executeRaw(`SELECT r.data, (SELECT string_agg(t.summary, ',') FROM timeline_entries t WHERE t.page_id = p.id) AS entries
      FROM raw_data r JOIN pages p ON p.id = r.page_id WHERE p.slug = $1`, [TAKE_PAGE]);

    test('keeps raw data and timeline entries changed on the target since', async () => {
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
      await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain' });
      await failOnce();
      await changeCopy();
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(copyRows)).toEqual([{ data: { edited: 'in the new database' }, entries: 'only in the new database' }]);
    }, 120_000);

    test('stops when a page changed on both databases, and never replaces the copy', async () => {
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
      await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain' });
      await failOnce();
      await changeCopy();
      await source.putRawData(TAKE_PAGE, 'crm', { from: 'this brain, later' });
      for (let run = 0; run < 2; run++) {
        await migrate();
        expect(currentExitCode()).toBe(1);
        expect(activeEngine()).toBe('postgres');
        expect(output.join('\n')).toContain(`${TAKE_PAGE}: the copy in the new database changed too`);
        expect(await onTarget(copyRows)).toEqual([{ data: { edited: 'in the new database' }, entries: 'only in the new database' }]);
      }
    }, 120_000);

    test('copies a changed page again until all of it has landed', async () => {
      await failOnce();
      await source.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example (new)', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
      await source.addTimelineEntry(TAKE_PAGE, { date: '2026-01-02', source: 'test', summary: 'met alice-example', detail: '' });
      const restore = failTargetStatement(sql => sql.includes('DELETE FROM timeline_entries WHERE page_id'), Object.assign(new Error('value rejected by a check'), { code: '23514' }));
      try { await migrate(); } finally { restore(); }
      expect(activeEngine()).toBe('postgres');
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(t => t.executeRaw("SELECT summary FROM timeline_entries WHERE date = '2026-01-02'"))).toEqual([{ summary: 'met alice-example' }]);
    }, 120_000);

    test('copies every page again when --force stopped halfway', async () => {
      await source.putPage('notes/plain-example', { type: 'note', title: 'Plain', compiled_truth: 'plain', timeline: '', frontmatter: {} });
      await failOnce();
      const restore = failTargetStatement(sql => sql === 'DELETE FROM owner_only_marks WHERE row_table <> \'*\'', new Error('Connection terminated unexpectedly'));
      try { await expect(migrate('--force')).rejects.toThrow('Connection terminated'); } finally { restore(); }
      expect(activeEngine()).toBe('postgres');
      await migrate('--force');
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(t => t.executeRaw('SELECT count(*)::int AS n FROM pages'))).toEqual(await source.executeRaw('SELECT count(*)::int AS n FROM pages'));
    }, 120_000);

    test('goes on when a page landed but the run died before recording it', async () => {
      await failOnce();
      const manifestPath = join(process.env.GBRAIN_HOME!, '.gbrain', 'migrate-manifest.json');
      writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), completed_slugs: [], page_digests: {} }));
      expect(await onTarget(t => t.executeRaw('SELECT count(*)::int AS n FROM pages'))).toEqual([{ n: 2 }]);
      const before = await takeRows(source);
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(takeRows)).toEqual(before);
    }, 120_000);

    test('copies a page the target lost', async () => {
      await source.putPage('notes/plain-example', { type: 'note', title: 'Plain', compiled_truth: 'plain', timeline: '', frontmatter: {} });
      await failOnce();
      await onTarget(t => t.executeRaw("DELETE FROM pages WHERE slug = 'notes/plain-example'"));
      await migrate();
      expect(activeEngine()).toBe('pglite');
      expect(await onTarget(t => t.executeRaw("SELECT title FROM pages WHERE slug = 'notes/plain-example'"))).toEqual([{ title: 'Plain' }]);
    }, 120_000);
  });
});
