/**
 * #14075, through the real CLI on Postgres: `gbrain migrate --force` into a database that already holds a brain.
 * - The preview and the question name what gets replaced; the finished move names a copy of it, and the SQL in
 *   docs/guides/move-to-postgres.md#kept-copy makes that copy the database's brain again, row for row.
 * - A database that also holds another program's table is refused before anything there changes.
 * - The older copier (Windows, and Postgres to PGLite) keeps the same copy.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../../src/commands/migrate-engine.ts';
import { clearTargetKeepingCopy } from '../../src/commands/migrate-force.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { GRADUATION_INVENTORY } from '../../src/core/persistence/graduation-inventory.ts';
import { keepCopyOfTarget, lockBrainTables } from '../../src/core/persistence/graduation-kept-copy.ts';
import { codeOf, DATABASE_URL, digestChanges, emptyTarget, gbrain, graduationTest, planHashOf, stateDigest, TARGET_ENV } from '../helpers/graduation-e2e.ts';
import { useGraduationCases } from '../helpers/graduation-cli-cases.ts';
import { rollback, withTarget, type Case } from '../helpers/graduation-scenarios.ts';
import { withEnv } from '../helpers/with-env.ts';

const { fresh } = useGraduationCases();
const migrate = (c: Case, ...extra: string[]) =>
  gbrain(['migrate', '--to', 'postgres', '--url-env', TARGET_ENV, '--force', '--json', ...extra], { home: c.fx.home, env: { [TARGET_ENV]: c.target.url }, timeoutMs: 900_000 });

/** A case whose target already holds the brain of another computer, and that computer's CLI. */
async function occupied(name: string) {
  const c = await fresh(name);
  const other = (args: string[], stdin?: string) => gbrain(args, { home: join(c.fx.dir, 'other-home'), env: { GBRAIN_DATABASE_URL: c.target.url }, ...(stdin ? { stdin } : {}) });
  for (const n of [1, 2, 3]) expect((await other(['put', `notes/old-${n}`, '--source', 'default'], `# Old ${n}\n\nOnly in this database ${n}.\n`)).code).toBe(0);
  expect((await other(['remember', 'Widget-co ships on Fridays', '--entity', 'companies/widget-co', '--provenance', 'test'])).code).toBe(0);
  return { c, other, digest: async () => (await stateDigest(join(c.fx.dir, '.none'), c.target.url)).target };
}

/** Runs the SQL of the guide, with the schema put in, the way its reader does. */
async function bringBack(url: string, schema: string): Promise<void> {
  const guide = readFileSync(join(import.meta.dir, '../../docs/guides/move-to-postgres.md'), 'utf8');
  const sql = /```sql\n(DO \$restore\$[\s\S]*?)```/.exec(guide)![1]!.replace(/gbrain_kept_[0-9a-f]+/, schema);
  const { default: postgres } = await import('#postgres');
  const client = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try { await client.unsafe(sql); } finally { await client.end(); }
}

describe.skipIf(!DATABASE_URL)('migrate --force into a database that holds a brain (#14075)', () => {
  graduationTest('names what it replaces, keeps a copy, and the documented SQL brings it back row for row', async () => {
    const { c, other, digest } = await occupied('force-copy');
    const before = await digest();
    const question = await migrate(c);
    expect(question.code).toBe(3);
    expect(String(question.json?.user_message)).toMatch(/already holds data, and this move replaces it; rows per table: pages \(\d+\), facts \(1\)/);
    const preview = await migrate(c, '--plan');
    const [{ rows: pages }] = preview.json?.plan?.wipes;
    expect(preview.json?.plan?.wipes[0]).toEqual({ relation: 'pages', rows: pages });
    expect(await digest()).toEqual(before);

    const run = await migrate(c, '--yes', '--expect', String(planHashOf(preview.json)));
    expect({ code: run.code, stderr: run.code === 0 ? '' : run.stderr.slice(-3000) }).toEqual({ code: 0, stderr: '' });
    const kept = run.json?.kept_copy;
    expect(kept.tables).toContainEqual({ relation: 'pages', rows: pages });
    await withTarget(c.target.url, async t => {
      expect(await t.executeRaw(`SELECT slug FROM public.pages WHERE slug LIKE 'notes/old-%'`)).toEqual([]);
      expect(await t.executeRaw(`SELECT slug FROM ${kept.schema}.pages WHERE slug LIKE 'notes/old-%' ORDER BY slug`)).toEqual([1, 2, 3].map(n => ({ slug: `notes/old-${n}` })));
    });

    const back = await rollback(c);
    const result = back.confirmed ?? back.first;
    expect({ code: result.code, said: result.code === 0 ? '' : result.stdout.slice(-3000) }).toEqual({ code: 0, said: '' });
    expect(result.json?.kept_copy?.schema).toBe(kept.schema);
    await bringBack(c.target.url, kept.schema);

    const after = await digest();
    const changed = Object.keys({ ...before, ...after }).filter(name => before[name] !== after[name] && !name.endsWith('_seq'));
    expect(changed).toEqual([]);
    const read = await other(['get', 'notes/old-2']);
    expect(read.stdout).toContain('Only in this database 2.');
    expect((await other(['put', 'notes/old-4', '--source', 'default'], 'saved after coming back\n')).code).toBe(0);
  }, 900_000);

  graduationTest('refuses a database that also holds another program\'s table before it changes anything', async () => {
    const { c, other, digest } = await occupied('force-other-table');
    await withTarget(c.target.url, t => t.executeRaw('CREATE TABLE example_invoices (id int)'));
    const before = await digest();
    const preview = await migrate(c, '--plan');
    expect(JSON.stringify(preview.json?.plan?.blockers)).toContain('example_invoices');
    const run = await migrate(c, '--yes', '--expect', String(planHashOf(preview.json)));
    expect(codeOf(run.json)).toBe('graduation_target_unsupported');
    expect(String(run.json?.message)).toContain('example_invoices');
    expect(digestChanges({ files: {}, target: before }, { files: {}, target: await digest() })).toEqual([]);
    expect((await other(['get', 'notes/old-1'])).stdout).toContain('Only in this database 1.');
    expect((await gbrain(['put', 'notes/still-writable', '--source', 'default'], { home: c.fx.home, stdin: 'the brain on this computer still takes notes\n' })).code).toBe(0);
  }, 900_000);

  const homes: string[] = [];
  afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

  type Target = Awaited<ReturnType<typeof emptyTarget>>;
  /** Moves a brain with one page over `target` with the older copier; returns the schema it names, if any. */
  async function olderCopier(target: Target): Promise<string | undefined> {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-force-legacy-'));
    homes.push(home);
    const source = new PGLiteEngine();
    const lines: string[] = [];
    const log = console.log;
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { saveConfig } = await import('../../src/core/config.ts');
        const path = join(home, 'source.pglite');
        saveConfig({ engine: 'pglite', database_path: path });
        await source.connect({ database_path: path });
        await source.initSchema();
        await source.putPage('notes/new', { type: 'note', title: 'New', compiled_truth: 'Moved.', timeline: '', frontmatter: {} });
        console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
        try { await runMigrateEngine(source, ['--to', 'postgres', '--url', target.url, '--force']); } finally { console.log = log; }
        expect(currentExitCode()).toBe(0);
        _resetCliExitVerdictForTests();
      });
    } finally { await source.disconnect(); }
    return /gbrain_kept_[0-9a-f]+/.exec(lines.join('\n'))?.[0];
  }
  const old = { type: 'note' as const, title: 'Old', compiled_truth: 'Only in this database.', timeline: '', frontmatter: {} };

  test('the older copier keeps the same copy, which the documented SQL brings back without touching anything else', async () => {
    const target = await emptyTarget();
    try {
      await withTarget(target.url, async t => {
        await t.initSchema();
        await t.putPage('notes/old', old);
        await t.executeRaw("SELECT setval('page_body_occurrence_id_seq', 500)");
        await t.executeRaw('CREATE TABLE public.example_invoices (id int)');
      });
      const schema = (await olderCopier(target))!;
      await withTarget(target.url, async t => {
        expect(await t.executeRaw('SELECT slug FROM public.pages')).toEqual([{ slug: 'notes/new' }]);
        expect(await t.executeRaw(`SELECT slug, compiled_truth FROM ${schema}.pages`)).toEqual([{ slug: 'notes/old', compiled_truth: 'Only in this database.' }]);
        expect(await t.executeRaw('SELECT relname FROM pg_class WHERE relnamespace = to_regnamespace($1) AND relkind = \'r\' AND NOT relrowsecurity', [schema])).toEqual([]);
        await t.executeRaw('INSERT INTO public.example_invoices VALUES (7)');
        await t.executeRaw("SELECT setval('page_body_occurrence_id_seq', 1, false)");
      });
      await bringBack(target.url, schema);
      await withTarget(target.url, async t => {
        expect(await t.executeRaw('SELECT slug FROM public.pages')).toEqual([{ slug: 'notes/old' }]);
        expect(await t.executeRaw('SELECT id FROM public.example_invoices')).toEqual([{ id: 7 }]);
        expect(await t.executeRaw("SELECT nextval('page_body_occurrence_id_seq')::int AS next")).toEqual([{ next: 501 }]);
      });
    } finally { await target.close(); }
  }, 180_000);

  test('copies the brain where the connection finds it, also when an empty schema is the current one', async () => {
    const target = await emptyTarget();
    try {
      await withTarget(target.url, async t => {
        await t.initSchema();
        await t.putPage('notes/old', old);
        // The usual search_path is "$user", public.
        await t.executeRaw('DO $$ BEGIN EXECUTE format(\'CREATE SCHEMA %I\', current_user); END $$');
        const kept = await t.transaction(async tx => keepCopyOfTarget(tx, 'gbrain_kept_example', await lockBrainTables(tx, GRADUATION_INVENTORY)));
        expect(kept.tables).toContainEqual({ relation: 'pages', rows: 1 });
      });
    } finally { await target.close(); }
  }, 180_000);

  test('the older copier keeps a fact another computer saved after it looked', async () => {
    const target = await emptyTarget();
    const { default: postgres } = await import('#postgres');
    const other = postgres(target.url, { max: 1, prepare: false, onnotice: () => {} });
    try {
      await withTarget(target.url, t => t.initSchema());
      const locked = Promise.withResolvers<void>();
      const saving = other.begin(async tx => {
        await tx`LOCK TABLE facts IN SHARE ROW EXCLUSIVE MODE`;
        await tx`INSERT INTO facts (source_id, fact, source) VALUES ('default', 'saved meanwhile', 'cli:remember')`;
        locked.resolve();
        for (let waiting = 0; !waiting; await Bun.sleep(50)) [{ waiting }] = await tx`SELECT count(*)::int AS waiting FROM pg_locks WHERE relation = 'facts'::regclass AND NOT granted` as unknown as [{ waiting: number }];
      });
      await locked.promise;
      await withTarget(target.url, async t => {
        await Promise.all([clearTargetKeepingCopy(t, { engine: 'postgres', database_url: target.url }), saving]);
        expect(await t.executeRaw('SELECT fact FROM public.facts')).toEqual([]);
        const [kept] = await t.executeRaw<{ name: string }>("SELECT nspname AS name FROM pg_namespace WHERE nspname LIKE 'gbrain\\_kept\\_%'");
        expect(await t.executeRaw(`SELECT fact FROM ${kept!.name}.facts`)).toEqual([{ fact: 'saved meanwhile' }]);
      });
    } finally { await other.end(); await target.close(); }
  }, 180_000);

  test('the older copier keeps marks and holds when no page is left, and makes no copy of an empty brain', async () => {
    const target = await emptyTarget();
    try {
      await withTarget(target.url, t => t.initSchema());
      expect(await olderCopier(target)).toBeUndefined();
      await withTarget(target.url, async t => {
        await t.executeRaw('DELETE FROM pages');
        await t.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', '12')");
      });
      const schema = await olderCopier(target);
      await withTarget(target.url, async t => {
        expect(await t.executeRaw(`SELECT row_table, row_id::text FROM ${schema}.owner_only_marks WHERE row_table <> '*'`)).toEqual([{ row_table: 'facts', row_id: '12' }]);
      });
    } finally { await target.close(); }
  }, 180_000);
});
