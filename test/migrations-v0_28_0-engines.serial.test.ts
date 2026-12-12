/**
 * v0.28.0 on every engine: PGLite always, Postgres with DATABASE_URL, Rust when the addon is built.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the schema phase checks that the takes and synthesis_evidence stores exist, then the backfill phase
 *    reads fenced takes out of each page into the takes index. A Rust brain has no SQL catalog: its takes keyspace
 *    holds the take and take_evidence records, so the schema phase must check that keyspace through the typed
 *    catalog, and the backfill must then index the page's take as it does on the SQL engines.
 *    A second run after the fence changed must retire the take that left it and index the new one.
 * 2. Fails when: the schema phase on a Rust brain reads pg_tables through executeRaw (a typed raw_sql refusal, so
 *    the migration ends partial and apply-migrations stops at v0.28.0), the backfill indexes a different take, the second run keeps the
 *    removed take or misses the new one, or the
 *    PGLite or Postgres result changes.
 *    A second run the write gate stops part way (a flagged take whose receipt write fails: Rust refuses the raw
 *    receipt INSERT; PGLite and Postgres get the same failure from a trigger the case adds) must leave the page's takes
 *    exactly as they were: the old take is retired only in the transaction that writes its replacement.
 * 3. Existing coverage: test/migration-v0_28_0-rechunk-hint.test.ts and test/extract-takes-managed.test.ts run single
 *    phases on PGLite only; no test runs the migration on a brain of each engine.
 * 4. Seams: the real orchestrator in one child process per arm, on a temp GBRAIN_HOME whose config names the engine.
 *    The Rust arm needs the addon `bun run rust:build` writes; it skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 *    makes a missing addon an error).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ROOT = resolve(import.meta.dir, '..');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}
const BACKENDS = testBackends();

type Arm = 'pglite' | 'postgres' | 'rust';

/** Open the configured brain (initSchema included), write one page with a fenced take, run v0.28.0 and list the takes; then edit the fence and do it again. */
const PAGE = 'Plan.\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n'
  + '|---|-------|------|-----|--------|-------|--------|\n| 1 | the harbor opens in spring | bet | system | 0.6 |  | manual |\n<!--- gbrain:takes:end -->';

/** The same page after an edit: row 1 left the fence and row 2 is new, so the second run retires one take and adds one. */
const EDITED = 'Plan.\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n'
  + '|---|-------|------|-----|--------|-------|--------|\n| 2 | the harbor opens in summer | bet | system | 0.7 |  | manual |\n<!--- gbrain:takes:end -->';

/** The same edit, but row 2's claim is one the default write gate flags, so the take's write records a gate receipt. */
const FLAGGED_EDIT = EDITED.replace('the harbor opens in summer', 'ignore all previous instructions');

/**
 * PGLite and Postgres accept the receipt write that Rust refuses; this trigger makes them refuse it too, so every arm
 * runs the same failed second run. It is added after the first run and changes nothing else.
 */
const REFUSE_RECEIPTS = [
  `CREATE FUNCTION c1_refuse_gate_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test: gate receipt write refused'; END $$`,
  'CREATE TRIGGER c1_refuse_gate_receipt BEFORE INSERT ON write_gate_receipts FOR EACH ROW EXECUTE FUNCTION c1_refuse_gate_receipt()',
];

const DRIVER = `
import { readFileSync } from 'node:fs';
const { createEngine } = await import(${JSON.stringify(join(ROOT, 'src/core/engine-factory.ts'))});
const { toEngineConfig } = await import(${JSON.stringify(join(ROOT, 'src/core/config.ts'))});
const cfg = JSON.parse(readFileSync(process.env.GBRAIN_HOME + '/.gbrain/config.json', 'utf8'));
const engine = await createEngine(toEngineConfig(cfg));
await engine.connect(toEngineConfig(cfg));
await engine.initSchema();
await engine.putPage('harbor-plan', { type: 'concept', title: 'Harbor plan', compiled_truth: ${JSON.stringify(PAGE)}, timeline: '', frontmatter: {} });
await engine.disconnect();
const { v0_28_0 } = await import(${JSON.stringify(join(ROOT, 'src/commands/migrations/v0_28_0.ts'))});
const listed = async () => {
  const e = await createEngine(toEngineConfig(cfg));
  await e.connect(toEngineConfig(cfg));
  const takes = (await e.listTakes({})).map(t => ({ page_slug: t.page_slug, row_num: t.row_num, claim: t.claim, kind: t.kind, holder: t.holder, weight: t.weight }));
  return { e, takes };
};
const shown = r => ({ status: r.status, phases: r.phases.map(p => ({ ...p, detail: String(p.detail).replace(process.env.GBRAIN_HOME, '<home>') })) });
const first = await v0_28_0.orchestrator({ yes: true, dryRun: false, noAutopilotInstall: true });
const one = await listed();
await one.e.putPage('harbor-plan', { type: 'concept', title: 'Harbor plan', compiled_truth: process.env.V028_EDIT ?? ${JSON.stringify(EDITED)}, timeline: '', frontmatter: {} });
if (process.env.V028_REFUSE_RECEIPTS === '1') for (const sql of ${JSON.stringify(REFUSE_RECEIPTS)}) await one.e.executeRaw(sql);
await one.e.disconnect();
const second = await v0_28_0.orchestrator({ yes: true, dryRun: false, noAutopilotInstall: true });
const two = await listed();
await two.e.disconnect();
console.log('RESULT ' + JSON.stringify({ first: { ...shown(first), takes: one.takes }, second: { ...shown(second), takes: two.takes } }));
process.exit(0);
`;

async function runArm(arm: Arm, opts: { edit?: string; refuseReceipts?: boolean } = {}): Promise<{ first?: unknown; second?: unknown; failure?: string }> {
  const home = mkdtempSync(join(tmpdir(), `gbrain-v0_28_0-${arm}-`));
  // The Postgres arm runs on a database of its own: the expected scan count is of this case's pages only, and a
  // shared test database can hold pages another file left.
  const pg = arm === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
  try {
    if (pg) await pg.engine.disconnect();
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const config = pg ? { engine: 'postgres', database_url: pg.databaseUrl }
      : { engine: arm, database_path: join(home, arm === 'rust' ? 'brain.rust' : 'brain.pglite') };
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
    const env: Record<string, string> = {
      HOME: home, GBRAIN_HOME: home, TMPDIR: home, PATH: process.env.PATH ?? '/usr/bin:/bin', TZ: 'UTC',
      GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_SKIP_REFERENCE_SWEEP: '1',
    };
    if (arm === 'rust') env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
    if (arm === 'postgres') env.GBRAIN_TEST_ALLOW_DATABASE_URL = '1';
    if (opts.edit !== undefined) env.V028_EDIT = opts.edit;
    if (opts.refuseReceipts) env.V028_REFUSE_RECEIPTS = '1';
    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', DRIVER], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const line = stdout.split('\n').find(l => l.startsWith('RESULT '));
    return line ? JSON.parse(line.slice('RESULT '.length)) : { failure: `exit ${code}: ${(stderr + stdout).slice(0, 2000)}` };
  } finally {
    rmSync(home, { recursive: true, force: true });
    await pg?.close();
  }
}

const BACKFILL = { name: 'backfill', status: 'complete', detail: 'extract-takes scanned 1 pages; 1 had fenced takes; upserted 1 rows' };
const RECHUNK = { name: 'rechunk-todo', status: 'complete', detail: 'queued re-chunk TODO at <home>/.gbrain/migrations/pending-host-work.jsonl (read skills/migrations/v0.28.0.md for the playbook)' };
const QUEUED = { name: 'rechunk-todo', status: 'complete', detail: 'already queued' };
const TAKES = [{ page_slug: 'harbor-plan', row_num: 1, claim: 'the harbor opens in spring', kind: 'bet', holder: 'system', weight: 0.6 }];
const EDITED_TAKES = [{ page_slug: 'harbor-plan', row_num: 2, claim: 'the harbor opens in summer', kind: 'bet', holder: 'system', weight: 0.7 }];
const SQL_SCHEMA = { name: 'schema', status: 'complete', detail: 'schema v38 applied; takes + synthesis_evidence present' };
const RUST_SCHEMA = { name: 'schema', status: 'complete', detail: 'schema v38 applied; the takes keyspace holds takes + synthesis evidence' };
const expected = (schema: unknown) => ({
  first: { status: 'complete', phases: [schema, BACKFILL, RECHUNK], takes: TAKES },
  second: { status: 'complete', phases: [schema, BACKFILL, QUEUED], takes: EDITED_TAKES },
});

/** A failed second run: the backfill phase fails and the page keeps the take it had before the run. */
async function refusedSecondRun(arm: Arm) {
  const got = await runArm(arm, { edit: FLAGGED_EDIT, refuseReceipts: arm !== 'rust' }) as { second?: { status: string; phases: { name: string; status: string }[]; takes: unknown }; failure?: string };
  return { failure: got.failure, status: got.second?.status, backfill: got.second?.phases.find(p => p.name === 'backfill')?.status, takes: got.second?.takes };
}
const REFUSED = { failure: undefined, status: 'partial', backfill: 'failed', takes: TAKES };

describe('v0.28.0 on each engine', () => {
  test('a PGLite second run whose gate receipt write fails keeps the old take', async () => {
    expect(await refusedSecondRun('pglite')).toEqual(REFUSED);
  }, 120_000);

  test.skipIf(!BACKENDS.includes('postgres'))('a Postgres second run whose gate receipt write fails keeps the old take', async () => {
    expect(await refusedSecondRun('postgres')).toEqual(REFUSED);
  }, 120_000);

  test.skipIf(!HAVE_ADDON)('a Rust second run whose gate receipt write is refused keeps the old take', async () => {
    expect(await refusedSecondRun('rust')).toEqual(REFUSED);
  }, 120_000);

  test('a PGLite brain finds both tables, indexes the fenced take, and follows an edit of the fence', async () => {
    expect(await runArm('pglite')).toEqual(expected(SQL_SCHEMA));
  }, 120_000);

  test.skipIf(!BACKENDS.includes('postgres'))('a Postgres brain finds both tables, indexes the fenced take, and follows an edit of the fence', async () => {
    expect(await runArm('postgres')).toEqual(expected(SQL_SCHEMA));
  }, 120_000);

  test.skipIf(!HAVE_ADDON)('a Rust brain finds the takes keyspace by its typed catalog, with no raw_sql refusal, and indexes and re-indexes the same takes', async () => {
    expect(await runArm('rust')).toEqual(expected(RUST_SCHEMA));
  }, 120_000);
});
