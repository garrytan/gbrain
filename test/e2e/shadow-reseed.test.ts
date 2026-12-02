/**
 * `gbrain engine shadow reseed` (src/commands/engine-shadow-reseed.ts) on a real Postgres primary with the real addon.
 *
 * Protects: one reseed run stops shadow mode, moves the old store and seed.json under `retired/<date-time>/` (nothing is
 * deleted), seeds a new store with the same code as `seed`, and turns shadow mode on again with the settings state.json
 * recorded; shadow mode that was off stays off; a seed that stops on its budget is finished by running the same
 * `reseed --yes --expect <plan_hash>` again, and the plan hash is still the one the operator confirmed.
 * Regression it catches: a reseed that loses the old store, forgets that shadow mode was on, resets the recorded sample
 * rates, or needs a second plan after a stopped seed.
 * Needs DATABASE_URL and the addon (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 or GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a
 * missing addon an error; the Rust engine workflow's shadow-follow job runs it so). The refusals
 * (authoritative store, disk floor, wrong hash) run without either: test/shadow-reseed.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { openRustStore } from '../../src/core/rust-engine/store.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import type { ReseedStep } from '../../src/commands/engine-shadow-reseed.ts';
import { discoverSeedTables, lockNames, SeedReadsLimitedError } from '../../src/shadow/seed-reads.ts';
import { lockTables } from '../../src/shadow/marks-probe.ts';
import { readSeedRecord } from '../../src/shadow/seed.ts';
import { readShadowState } from '../../src/shadow/state.ts';
import { expectFinishedSeed, inSeedHome, runSeedCommand, steppingBudget, type SeedBudgetCase } from '../helpers/shadow-seed-budget.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { bindEngineToSchema, readSchemaIdentity } from '../../src/shadow/schema-bound.ts';
import { notePrerequisiteSkip } from '../helpers/prerequisite-skip.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON) notePrerequisiteSkip('GBRAIN_TEST_REQUIRE_RUST_ADDON', import.meta.path);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const d = hasDatabase() ? describe : describe.skip;
const withAddon = test.skipIf(!HAVE_ADDON);

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let addon: RustAddon;
const dirs: string[] = [];
class Crash extends Error {}

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-reseed-pg-'));
  dirs.push(dir);
  return dir;
};
const hashOf = (text: string): string => /plan_hash: ([0-9a-f]{16})/.exec(text)![1]!;
const retiredEntries = (dir: string): string[] => (existsSync(join(dir, 'retired')) ? readdirSync(join(dir, 'retired')) : []);

d('gbrain engine shadow reseed on Postgres', () => {
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => {
    await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  const reseedCase = (): SeedBudgetCase =>
    ({ primary: engine, addon, home: tempDir(), config: { engine: 'postgres', database_url: 'postgresql://example.invalid/brain' } });

  /** A seeded store and shadow mode on with settings that differ from every default. */
  async function seededAndOn(c: SeedBudgetCase, dir: string): Promise<string> {
    await fillSeedFixture(engine);
    await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed']));
    const plan = await runSeedCommand(c, ['start', '--plan', '--sample-rate', '0.3', '--write-sample-rate', '0.02', '--queue-bound', '64']);
    expect(plan.code, plan.err).toBe(0);
    const go = await runSeedCommand(c, ['start', '--yes', '--expect', hashOf(plan.out), '--sample-rate', '0.3', '--write-sample-rate', '0.02', '--queue-bound', '64']);
    expect(go.code, go.err).toBe(0);
    expect(readShadowState(dir)?.enabled).toBe(true);
    return readSeedRecord(dir)!.seed_id;
  }

  withAddon('--plan, then --yes --expect: the old store and seed.json move under retired/, a new seed finishes, and shadow mode is on again with the old settings', async () => {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      const oldSeed = await seededAndOn(c, dir);
      // The ledger, the reports and the drills stay where they are.
      const kept = ['ledger/2026-11-01.jsonl', 'reports/provisional.json', 'drills/backup.json'];
      for (const f of kept) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), `{"file":"${f}"}\n`); }
      const plan = await runSeedCommand(c, ['reseed', '--plan']);
      expect(plan.code, plan.err).toBe(0);
      expect(plan.out).toContain(oldSeed);
      // --plan writes nothing: shadow mode is still on, the old seed is still in place, nothing is retired.
      expect(readShadowState(dir)?.enabled).toBe(true);
      expect(readSeedRecord(dir)?.seed_id).toBe(oldSeed);
      expect(retiredEntries(dir)).toEqual([]);

      const run = await runSeedCommand(c, ['reseed', '--yes', '--expect', hashOf(plan.out)], { now: () => new Date('2026-11-29T18:20:30.000Z') });
      expect(run.code, run.err).toBe(0);
      expect(run.out).toContain('Reseeded');

      // The old store and seed.json are under retired/<date-time>/, not deleted.
      const retired = retiredEntries(dir);
      expect(retired.length).toBe(1);
      const aside = join(dir, 'retired', retired[0]!);
      expect(existsSync(join(aside, 'store'))).toBe(true);
      expect(JSON.parse(readFileSync(join(aside, 'seed.json'), 'utf8')).seed_id).toBe(oldSeed);
      // A new seed, a new store that answers the fixture reads, the ledger left where it was.
      const fresh = readSeedRecord(dir)!;
      expect(fresh.seed_id).not.toBe(oldSeed);
      expect(fresh.relations.pages?.imported).toBe(2);
      await expectFinishedSeed(c, dir, { code: 0, out: 'Seeded the Rust store from brain', err: '' });
      for (const f of kept) expect(readFileSync(join(dir, f), 'utf8')).toBe(`{"file":"${f}"}\n`);
      // Shadow mode is on again with the recorded settings.
      const state = readShadowState(dir)!;
      expect(state.enabled).toBe(true);
      expect(state.sample_rate).toBe(0.3);
      expect(state.write_sample_rate).toBe(0.02);
      expect(state.queue_bound).toBe(64);
      expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
      // The command ran once: the plan hash of a finished reseed is spent (the old seed is gone).
      const again = await runSeedCommand(c, ['reseed', '--yes', '--expect', hashOf(plan.out)]);
      expect(again.code).toBe(3);
      expect(readSeedRecord(dir)?.seed_id).toBe(fresh.seed_id);
    });
  }, 120_000);

  withAddon('shadow mode that was off stays off after a reseed', async () => {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      await fillSeedFixture(engine);
      await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed']));
      const oldSeed = readSeedRecord(dir)!.seed_id;
      const plan = await runSeedCommand(c, ['reseed', '--plan']);
      const run = await runSeedCommand(c, ['reseed', '--yes', '--expect', hashOf(plan.out), '--batch-rows', '1']);
      expect(run.code, run.err).toBe(0);
      expect(run.err).toContain('each read capped under 60 s'); // the piece seed's start line: --batch-rows reached it
      expect(retiredEntries(dir).length).toBe(1);
      expect(readSeedRecord(dir)?.seed_id).not.toBe(oldSeed);
      expect(readShadowState(dir)?.enabled ?? false).toBe(false);
    });
  }, 120_000);

  withAddon('a seed that stops on its budget is finished by the same reseed --yes --expect command, with the same hash', async () => {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      const oldSeed = await seededAndOn(c, dir);
      const plan = await runSeedCommand(c, ['reseed', '--plan']);
      const hash = hashOf(plan.out);
      const stopped = await runSeedCommand(c, ['reseed', '--yes', '--expect', hash], steppingBudget());
      expect(stopped.code).toBe(1);
      expect(stopped.err).toContain('reached its 30-minute budget');
      expect(stopped.err).toContain(`gbrain engine shadow reseed --yes --expect ${hash}`);
      // The old store is already under retired/; shadow mode is off; the new store is partial.
      expect(retiredEntries(dir).length).toBe(1);
      expect(readSeedRecord(dir)).toBeNull();
      expect(readShadowState(dir)?.enabled).toBe(false);
      // The plan still shows the same hash while the reseed is unfinished.
      const replan = await runSeedCommand(c, ['reseed', '--plan']);
      expect(replan.code, replan.err).toBe(0);
      expect(hashOf(replan.out)).toBe(hash);
      // The same command, with room for the budget, restarts the new seed from the start and finishes.
      const rerun = await runSeedCommand(c, ['reseed', '--yes', '--expect', hash, '--budget-minutes', 'none']);
      expect(rerun.code, rerun.err).toBe(0);
      expect(retiredEntries(dir).length).toBe(1);
      expect(readSeedRecord(dir)?.seed_id).not.toBe(oldSeed);
      const state = readShadowState(dir)!;
      expect(state.enabled).toBe(true);
      expect(state.sample_rate).toBe(0.3);
      expect(state.queue_bound).toBe(64);
      expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
    });
  }, 120_000);

  /** The next `reseed --yes` throws right after `step`, the way a crash would; returns the thrown value. */
  const crashAfter = async (c: SeedBudgetCase, args: string[], step: ReseedStep): Promise<unknown> => {
    try {
      await runSeedCommand(c, args, { reseedAfterStep: async s => { if (s === step) throw new Crash(step); } });
    } catch (e) { return e; }
    return null;
  };

  for (const step of ['store_moved', 'seed_json_moved', 'seeded'] as const) {
    withAddon(`a stop after ${step} on the real store is finished by the same command and hash, into the one retirement directory`, async () => {
      const c = reseedCase();
      await inSeedHome(c, {}, async dir => {
        const oldSeed = await seededAndOn(c, dir);
        const plan = await runSeedCommand(c, ['reseed', '--plan']);
        const hash = hashOf(plan.out);
        expect(await crashAfter(c, ['reseed', '--yes', '--expect', hash], step)).toBeInstanceOf(Crash);
        const entries = retiredEntries(dir);
        expect(entries.length).toBe(1);
        expect(existsSync(join(dir, 'reseed.json'))).toBe(true);
        // The plan the operator confirmed is still the plan, whichever rename the stop followed.
        const replan = await runSeedCommand(c, ['reseed', '--plan']);
        expect(replan.code, replan.err).toBe(0);
        expect(hashOf(replan.out)).toBe(hash);
        const rerun = await runSeedCommand(c, ['reseed', '--yes', '--expect', hash]);
        expect(rerun.code, rerun.err).toBe(0);
        expect(retiredEntries(dir)).toEqual(entries);
        const aside = join(dir, 'retired', entries[0]!);
        expect(JSON.parse(readFileSync(join(aside, 'seed.json'), 'utf8')).seed_id).toBe(oldSeed);
        expect(existsSync(join(aside, 'store'))).toBe(true);
        expect(existsSync(join(aside, 'reseed.json'))).toBe(true);
        expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
        expect(readSeedRecord(dir)?.seed_id).not.toBe(oldSeed);
        await expectFinishedSeed(c, dir, { code: 0, out: 'Seeded the Rust store from brain', err: '' });
        expect(readShadowState(dir)?.enabled).toBe(true);
        expect(readShadowState(dir)?.sample_rate).toBe(0.3);
      });
    }, 120_000);
  }

  /** A second engine on the same database whose new connections resolve `search_path` to `gbrain_other, public` (a database-level setting, not the URL). */
  async function otherSchema(): Promise<{ other: BrainEngine; apply: () => Promise<void>; undo: () => Promise<void>; close: () => Promise<void> }> {
    const [{ name }] = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name');
    await engine.executeRaw('CREATE SCHEMA IF NOT EXISTS gbrain_other');
    const apply = async (): Promise<void> => { await engine.executeRaw(`ALTER DATABASE "${name}" SET search_path = gbrain_other, public`); };
    await apply();
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    const second = new PostgresEngine();
    await second.connect({ database_url: url.toString(), poolSize: 2 });
    const [{ search_path }] = await second.executeRaw<{ search_path: string }>('SHOW search_path');
    expect(search_path).toBe('gbrain_other, public');
    const other = Object.create(second, { disconnect: { value: async () => undefined } }) as BrainEngine;
    return { other, apply, undo: async () => { await engine.executeRaw(`ALTER DATABASE "${name}" RESET search_path`); }, close: () => second.disconnect() };
  }

  withAddon('a search_path that changed between --plan and --yes refuses, and a stopped reseed is not finished under another schema', async () => {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      await fillSeedFixture(engine);
      await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed']));
      const oldSeed = readSeedRecord(dir)!.seed_id;
      const plan = await runSeedCommand(c, ['reseed', '--plan']);
      expect(plan.code, plan.err).toBe(0);
      expect(plan.out).toContain('PostgreSQL schema public');
      const hash = hashOf(plan.out);
      const { other, apply, undo, close: closeOther } = await otherSchema();
      try {
        // --yes under the other schema: the plan hash is not the one that was printed, and nothing moved.
        const refused = await runSeedCommand(c, ['reseed', '--yes', '--expect', hash], { openPrimary: async () => other });
        expect(refused.code).toBe(3);
        expect(refused.err).toContain('plan_changed');
        expect(retiredEntries(dir)).toEqual([]);
        expect(readSeedRecord(dir)?.seed_id).toBe(oldSeed);
        expect(existsSync(join(dir, 'reseed.json'))).toBe(false);

        // A run that stopped after it moved the store is not finished under the other schema either.
        await undo();
        expect(await crashAfter(c, ['reseed', '--yes', '--expect', hash], 'store_moved')).toBeInstanceOf(Crash);
        const entries = retiredEntries(dir);
        expect(entries.length).toBe(1);
        expect(JSON.parse(readFileSync(join(dir, 'reseed.json'), 'utf8')).schema.schema).toBe('public');
        await apply();
        for (const args of [['reseed', '--plan'], ['reseed', '--yes', '--expect', hash]]) {
          const again = await runSeedCommand(c, args, { openPrimary: async () => other });
          expect(again.code).toBe(1);
          expect(again.err).toContain('shadow_reseed_refused');
          expect(again.err).toContain('brain_changed');
          expect(retiredEntries(dir)).toEqual(entries);
          expect(existsSync(join(dir, 'reseed.json'))).toBe(true);
          expect(readSeedRecord(dir)?.seed_id).toBe(oldSeed);
        }

        // Under the schema the plan was confirmed for, the same command finishes it.
        await undo();
        const done = await runSeedCommand(c, ['reseed', '--yes', '--expect', hash]);
        expect(done.code, done.err).toBe(0);
        expect(readSeedRecord(dir)?.seed_id).not.toBe(oldSeed);
        expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
      } finally {
        await undo();
        await closeOther();
      }
    });
  }, 120_000);

  const LOGIN = 'gbrain_reseed_schema_login';

  /**
   * A login that is not a superuser (a superuser skips the USAGE check), whose `search_path` is `brain_b, public`, with table
   * privileges in both schemas and USAGE on `public` only: it resolves to `public`, and to `brain_b` once USAGE on it is granted.
   * `brain_b` holds a copy of the brain's tables with its own pages. Roles are cluster-wide, so the caller holds the Postgres lock
   * (flock) around the whole run; the role goes before the database does.
   */
  async function schemaLogin(): Promise<{ login: BrainEngine; grant: () => Promise<void>; revoke: () => Promise<void>; drop: () => Promise<void> }> {
    const [{ name }] = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name');
    await engine.executeRaw('CREATE SCHEMA brain_b');
    await engine.executeRaw(`DO $copy$ DECLARE t text; BEGIN
      FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition LOOP
        EXECUTE format('CREATE TABLE brain_b.%I (LIKE public.%I INCLUDING DEFAULTS)', t, t);
      END LOOP; END $copy$`);
    await engine.executeRaw('INSERT INTO brain_b.sources SELECT * FROM public.sources');
    await engine.executeRaw('INSERT INTO brain_b.pages SELECT * FROM public.pages');
    await engine.executeRaw("UPDATE brain_b.pages SET slug = 'brain-b/' || slug, title = 'Brain B ' || title");
    await engine.executeRaw(`DROP ROLE IF EXISTS ${LOGIN}`);
    await engine.executeRaw(`CREATE ROLE ${LOGIN} LOGIN PASSWORD 'shadow-example' NOSUPERUSER BYPASSRLS`);
    for (const g of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA brain_b', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) {
      await engine.executeRaw(`GRANT ${g} TO ${LOGIN}`);
    }
    await engine.executeRaw(`ALTER ROLE ${LOGIN} SET search_path = brain_b, public`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`; url.username = LOGIN; url.password = 'shadow-example';
    const reader = new PostgresEngine();
    await reader.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 3 } as never);
    const login = Object.create(reader, { disconnect: { value: async () => undefined } }) as BrainEngine;
    return {
      login,
      grant: async () => { await engine.executeRaw(`GRANT USAGE ON SCHEMA brain_b TO ${LOGIN}`); },
      revoke: async () => { await engine.executeRaw(`REVOKE USAGE ON SCHEMA brain_b FROM ${LOGIN}`); },
      drop: async () => {
        await reader.disconnect().catch(() => undefined);
        await engine.executeRaw(`DROP OWNED BY ${LOGIN}`);
        await engine.executeRaw(`DROP ROLE IF EXISTS ${LOGIN}`);
      },
    };
  }

  /** The run of one reseed on `schemaLogin`: the plan, then `--yes` with `change` landing inside the open of the new store. */
  async function reseedWhileSchemaChanges(startUsable: boolean, change: 'grant' | 'revoke'): Promise<void> {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      await fillSeedFixture(engine);
      await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed']));
      const { login, grant, revoke, drop } = await schemaLogin();
      try {
        if (startUsable) await grant();
        const as = { openPrimary: async () => login };
        const plan = await runSeedCommand(c, ['reseed', '--plan'], as);
        expect(plan.code, plan.err).toBe(0);
        expect(plan.out).toContain(`PostgreSQL schema ${startUsable ? 'brain_b' : 'public'}`);
        const hash = hashOf(plan.out);
        // The new store is the open of the run at the store path while nothing is there (the old store was moved aside): the change
        // lands inside it. The reseed's sizing opens a scratch store under `.seed-plan-*` before anything moves; that open is not it.
        const openStore = async (a: object, path: string): Promise<Awaited<ReturnType<typeof openRustStore>>> => {
          const fresh = path === join(dir, 'store') && !existsSync(path);
          const store = await openRustStore(a as RustAddon, path);
          if (fresh) await (change === 'grant' ? grant() : revoke());
          return store;
        };
        const asked = ['reseed', '--yes', '--expect', hash, '--json'];
        const first = await runSeedCommand(c, asked, { ...as, openStore: openStore as never });
        const pageTitles = async (): Promise<[string | undefined, boolean]> => {
          const rust = openRustEngine({ addon, databasePath: join(dir, 'store') });
          await rust.connect({ engine: 'pglite', database_path: join(dir, 'store') } as never);
          try { return [(await rust.getPage('people/alice-example'))?.title, (await rust.getPage('brain-b/people/alice-example')) !== null]; } finally { await rust.disconnect(); }
        };
        if (startUsable) {
          // The plan approved brain_b and public; brain_b is no longer usable, so the resolved list is not the approved one.
          expect(first.code, first.err).toBe(1);
          expect(JSON.parse(first.out).code).toBe('brain_changed');
          expect(readSeedRecord(dir)).toBeNull();
          await grant();
          expect((await runSeedCommand(c, ['reseed', '--yes', '--expect', hash], as)).code).toBe(0);
          expect(await pageTitles()).toEqual([undefined, true]);
        } else {
          // The plan approved public alone; brain_b becoming usable changes nothing the seed reads: it is held to the approved list.
          expect(first.code, first.err).toBe(0);
          expect(await pageTitles()).toEqual(['Alice Example', false]);
        }
      } finally {
        await drop();
      }
    });
  }

  // Fails on the unfixed code: the schema was checked once, when the brain opened, and the seed's own discovery and snapshot ran
  // later on whatever the login resolved to by then. USAGE on brain_b granted while the seed waited for the new store made every
  // seed read resolve to brain_b, and its rows were copied under the plan made for public.
  withAddon('a schema that becomes usable while the seed waits for the new store is not read: the new store holds the planned schema\'s rows only', async () => {
    await reseedWhileSchemaChanges(false, 'grant');
  }, 180_000);

  withAddon('a schema of the approved list that stops being usable while the seed waits for the new store refuses with brain_changed and copies no row', async () => {
    await reseedWhileSchemaChanges(true, 'revoke');
  }, 180_000);

  const BOUND_LOGIN = 'gbrain_bound_schema_login';

  /**
   * A login (not a superuser) whose path is `brain_b, public`, with USAGE on both, a `probe_rows` table in each that it may
   * read and write, and repeatable read as its default isolation (as a pooled login may have). The engine the reseed's seed
   * and writer hooks run on is this login held to the schemas it resolves to now (`bindEngineToSchema`).
   */
  async function boundLogin(): Promise<{ bound: BrainEngine; revoke: () => Promise<void>; drop: () => Promise<void> }> {
    const [{ name }] = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name');
    await engine.executeRaw('CREATE SCHEMA IF NOT EXISTS brain_b');
    await engine.executeRaw('CREATE TABLE public.probe_rows (id int)');
    await engine.executeRaw('CREATE TABLE brain_b.probe_rows (id int)');
    // The brain turns row security on for each new table; the probe tables carry no policy, so it is turned off again here.
    for (const t of ['public.probe_rows', 'brain_b.probe_rows']) await engine.executeRaw(`ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`);
    await engine.executeRaw(`DROP ROLE IF EXISTS ${BOUND_LOGIN}`);
    await engine.executeRaw(`CREATE ROLE ${BOUND_LOGIN} LOGIN PASSWORD 'shadow-example' NOSUPERUSER`);
    for (const g of ['USAGE ON SCHEMA public', 'USAGE ON SCHEMA brain_b', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public', 'SELECT, INSERT ON public.probe_rows', 'SELECT, INSERT ON brain_b.probe_rows']) {
      await engine.executeRaw(`GRANT ${g} TO ${BOUND_LOGIN}`);
    }
    await engine.executeRaw(`ALTER ROLE ${BOUND_LOGIN} SET search_path = brain_b, public`);
    await engine.executeRaw(`ALTER ROLE ${BOUND_LOGIN} SET default_transaction_isolation = 'repeatable read'`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`; url.username = BOUND_LOGIN; url.password = 'shadow-example';
    const reader = new PostgresEngine();
    await reader.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 2 } as never);
    const identity = await readSchemaIdentity((sql, params) => reader.executeRaw<Record<string, unknown>>(sql, params ?? []));
    expect(identity.schemas).toEqual(['brain_b', 'public']);
    return {
      bound: bindEngineToSchema(reader, identity),
      revoke: async () => { await engine.executeRaw(`REVOKE USAGE ON SCHEMA brain_b FROM ${BOUND_LOGIN}`); },
      drop: async () => {
        await reader.disconnect().catch(() => undefined);
        await engine.executeRaw(`DROP OWNED BY ${BOUND_LOGIN}`);
        await engine.executeRaw(`DROP ROLE IF EXISTS ${BOUND_LOGIN}`);
      },
    };
  }

  // Fails on the unfixed code: the bound transaction ran its schema check (a query) before the caller's first statement, so under
  // a repeatable read default the snapshot was fixed before the piece's locks. A policy committed between the check and the locks
  // then filtered the rows while the piece's reads-complete test still read the old policy.
  test('a transaction held to the approved schema takes no snapshot before its own first statement', async () => {
    const { bound, drop } = await boundLogin();
    try {
      const seen = await bound.transaction(async tx => {
        await engine.executeRaw('INSERT INTO brain_b.probe_rows VALUES (1)'); // committed after the transaction began, before its first statement
        const [row] = await tx.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM probe_rows');
        return row!.n;
      });
      expect(seen).toBe(1);
    } finally {
      await drop();
    }
  }, 60_000);

  // Fails on the unfixed code: the schema was checked only before the caller's statements, so USAGE on brain_b revoked while the
  // transaction waited (a writer hook waits for its advisory lock) sent its unqualified statements to public and they committed.
  test('an approved schema that stops being usable during a transaction held to it refuses with brain_changed and writes nothing', async () => {
    const { bound, revoke, drop } = await boundLogin();
    try {
      let refused: unknown = null;
      await bound.transaction(async tx => {
        await revoke();
        await tx.executeRaw('INSERT INTO probe_rows VALUES (2)');
      }).catch(e => { refused = e; });
      expect(`${(refused as { code?: string } | null)?.code}: ${(refused as Error | null)?.message}`).toStartWith('brain_changed: ');
      expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM public.probe_rows'))[0]!.n).toBe(0);
      expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM brain_b.probe_rows'))[0]!.n).toBe(0);
    } finally {
      await drop();
    }
  }, 60_000);

  // A brain may live in a schema whose name is a reserved word (a valid quoted identifier). The seed's piece names every
  // table of the schema in one LOCK TABLE: an unquoted `select.pages` there is a syntax error (42601), so every seed failed.
  test('a brain in a schema named with a reserved word is found and locked by the seed\'s table discovery', async () => {
    await engine.executeRaw('CREATE SCHEMA "select"');
    try {
      await engine.executeRaw('CREATE TABLE "select".pages (id int PRIMARY KEY)');
      await engine.executeRaw('CREATE TABLE "select"."User Notes" (id int PRIMARY KEY)');
      const names = await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL search_path = "select"');
        const query = (sql: string, params?: unknown[]) => tx.executeRaw<Record<string, unknown>>(sql, params ?? []);
        const found = await discoverSeedTables(query);
        await lockTables(query, lockNames(found, false));
        return found.tables.map(t => t.name);
      });
      expect(names).toEqual(['"select"."User Notes"', '"select".pages']);
    } finally {
      await engine.executeRaw('DROP SCHEMA "select" CASCADE');
    }
  }, 60_000);

  withAddon('a store another process holds (a real open handle) refuses with store_held and moves nothing', async () => {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      await fillSeedFixture(engine);
      await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed']));
      const oldSeed = readSeedRecord(dir)!.seed_id;
      const plan = await runSeedCommand(c, ['reseed', '--plan']);
      const holder = await openRustStore(addon, join(dir, 'store'));
      let refused;
      try { refused = await runSeedCommand(c, ['reseed', '--yes', '--expect', hashOf(plan.out)]); } finally { await holder.close(); }
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('store_held');
      expect(retiredEntries(dir)).toEqual([]);
      expect(readSeedRecord(dir)?.seed_id).toBe(oldSeed);
      expect(existsSync(join(dir, 'reseed.json'))).toBe(false);
    });
  }, 120_000);

  withAddon('reseed --json on a primary whose reads are limited prints ONE failure document with the typed refusal, the retirement directory and the retry command', async () => {
    const c = reseedCase();
    await inSeedHome(c, {}, async dir => {
      await fillSeedFixture(engine);
      await expectFinishedSeed(c, dir, await runSeedCommand(c, ['seed']));
      const plan = await runSeedCommand(c, ['reseed', '--plan']);
      const hash = hashOf(plan.out);
      // Reads are limited for the seed's copy, after the old store moved; the reseed's sizing before the move reads only the catalog.
      const limited = new Proxy(engine, {
        get: (target, prop) => (prop === 'transaction' && retiredEntries(dir).length > 0
          ? async () => { throw new SeedReadsLimitedError(['public.derivation_inputs'], 'reader', 'public', 'none'); }
          : prop === 'disconnect' ? async () => undefined : Reflect.get(target, prop, target)),
      }) as unknown as BrainEngine;
      const run = await runSeedCommand(c, ['reseed', '--yes', '--expect', hash, '--json'], { openPrimary: async () => limited });
      expect(run.code).toBe(1);
      const doc = JSON.parse(run.out) as Record<string, unknown>; // one document: this throws on two
      expect(doc.reseeded).toBe(false);
      expect(doc.code).toBe('seed_reads_limited');
      expect(doc.tables).toEqual(['public.derivation_inputs']);
      expect(doc.role).toBe('reader');
      expect(doc.outcome).toBe('none');
      expect(String(doc.fix)).toContain('authorized complete-read login');
      expect(String(doc.retired_to)).toContain('/retired/');
      expect(doc.retry).toBe(`gbrain engine shadow reseed --yes --expect ${hash}`);
      expect(run.err).toContain('Tables: public.derivation_inputs');
      // The old store is kept in the retirement directory; the rerun says how to finish.
      expect(retiredEntries(dir).length).toBe(1);
    });
  }, 120_000);
});
