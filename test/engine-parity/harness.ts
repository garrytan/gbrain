/**
 * BrainEngine parity harness: one scenario, every engine arm, same answer.
 *
 * `parityArms(testBackends())` opens one engine per selected backend:
 * PGLite on every run, Postgres too when DATABASE_URL is set, and the Rust
 * engine last when GBRAIN_TEST_RUST_ARM=1 (rust-arm.ts says what it owes
 * each case). The Rust arm slots into `openArm()`/`resetArm()` (the
 * exhaustive switch below): no parity case changes.
 *
 * `const { parityTest } = parityArms(testBackends());` then
 * `parityTest(name, { methods }, scenario)` runs `scenario` on each arm in
 * turn, from a reset brain, and then:
 *   1. fails when a method named in `methods` was not called on the engine
 *      handle (a coverage declaration has to be backed by a real call);
 *   2. fails when two arms returned different observables (`toEqual`).
 * Scenarios assert engine-independent expectations inline and return only
 * stable, comparable data (no timestamps, no generated ids unless reset
 * makes them deterministic). Assertions go through typed BrainEngine
 * methods, never `executeRaw` (D18: the Rust engine has no SQL dialect).
 *
 * A case that needs a capability some arm lacks declares `requires`
 * (arm-capabilities.ts): raw SQL runs on the SQL arms and must be refused by
 * the Rust arm; the Postgres-only schema migration lock runs on Postgres only.
 *
 * `methods` is read statically by `test/engine-parity/coverage.ts` to build
 * `test/engine-parity/coverage.tsv`, so it must be an array literal of
 * string literals.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { COVERAGE_KEY } from '../../src/core/belief/keys.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { enableBeliefLedger } from '../../src/core/belief/coverage.ts';
import type { EngineConfig } from '../../src/core/types.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from '../helpers/reset-pglite.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import type { TestBackend } from '../helpers/test-backends.ts';
import { armHas, isAnyCapabilityRefusal, isCapabilityRefusal, missingCapability, refusalSource, type EngineCapability, type RefusalSource } from './arm-capabilities.ts';
import { assertEveryServedMethodProven, proofSummary, skippedProofError, type CaseRecord } from './method-proof.ts';
import {
  archiveRustSource, createRustSource, newRustBrain, openRustBrain, refreshRustPageOrigin, DIVERGENCE_NORMALIZERS, readDivergences, removeBrainDir, rustArmRequested, rustMemberCapability, rustRefusal, type DivergenceRow,
} from './rust-arm.ts';

/** The backends a parity arm can run on: the SQL ones every suite selects, and the opt-in Rust engine. */
export type ParityBackend = TestBackend | 'rust';

/** A callable BrainEngine member name. */
export type EngineMethod = {
  [K in keyof BrainEngine]-?: NonNullable<BrainEngine[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof BrainEngine];

export interface ParityArm {
  backend: ParityBackend;
  engine: BrainEngine;
  close: () => Promise<void>;
  /** Build a second, not yet connected engine of this arm and the config `connect` takes. */
  unconnected: () => { engine: BrainEngine; config: EngineConfig };
}

/** Per-case facilities beyond the arm's engine. */
export interface ParityContext {
  /**
   * A second engine of the case's arm, not connected yet, with the config to
   * connect it (PGLite: a new in-memory brain; Postgres: the arm's database).
   * Calls on it count toward `methods`. The harness disconnects it after the
   * case, so lifecycle cases (connect, disconnect) never touch the shared arm.
   */
  unconnectedEngine(): { engine: BrainEngine; config: EngineConfig };
}

export interface ParityCaseOpts {
  /** BrainEngine methods this case covers. Each must be called on every arm. */
  methods: readonly EngineMethod[];
  /**
   * A capability the scenario needs (test/engine-parity/arm-capabilities.ts).
   * Arms with it run the scenario and compare answers. On an arm without it,
   * a `refuses` capability means the scenario must throw the typed
   * `engine_capability_missing` refusal, and an `n/a` capability skips the arm.
   */
  requires?: EngineCapability;
  /**
   * The options or inputs of a SERVED member (or of a member of a store it hands out) that the Rust store declines, which
   * this case reaches: on Rust the case must end on the typed refusal of exactly this option of this member (`option` is
   * the text in the refusal's parentheses, `(option listColumnsOnly)` giving `listColumnsOnly`, or `(none)` for a refusal
   * of the member itself). A served member's own capability excuses nothing else, and an entry the case no longer raises fails.
   */
  declines?: readonly Decline[];
  timeout?: number;
}

/** One option or input a served member declines on the Rust arm. */
export interface Decline { member: string; option: string }

export type ParityScenario<T> = (engine: BrainEngine, backend: ParityBackend, ctx: ParityContext) => Promise<T>;

function assertNever(value: never): never {
  throw new Error(`engine-parity: unhandled test backend ${String(value)}`);
}

/** The Rust arm: a new brain directory per case (reset), removed when the arm closes. */
async function openRustArm(): Promise<ParityArm> {
  const opened = await openRustBrain();
  await opened.engine.initSchema();
  const dirs = [opened.dir];
  const arm: ParityArm = {
    backend: 'rust',
    engine: opened.engine as unknown as BrainEngine,
    close: async () => {
      await arm.engine.disconnect();
      for (const dir of [...dirs, (arm.engine as unknown as { databasePath: string }).databasePath]) removeBrainDir(dir);
    },
    unconnected: () => {
      const brain = newRustBrain();
      dirs.push(brain.dir);
      return { engine: brain.engine as unknown as BrainEngine, config: { engine: 'pglite', database_path: brain.dir } as never };
    },
  };
  return arm;
}

async function resetRustArm(arm: ParityArm): Promise<void> {
  const previous = arm.engine as unknown as { databasePath: string };
  await arm.engine.disconnect();
  removeBrainDir(previous.databasePath);
  arm.engine = (await openRustBrain()).engine as unknown as BrainEngine;
  // Match the initialized SQL arms; fresh-database cases use unconnectedEngine instead.
  await arm.engine.initSchema();
  // The brain directories of every reset are removed here; the arm's own list only holds what `unconnected` made.
}

async function openArm(backend: ParityBackend): Promise<ParityArm> {
  switch (backend) {
    case 'rust':
      return openRustArm();
    case 'pglite': {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      return { backend, engine, close: () => engine.disconnect(),
        unconnected: () => ({ engine: new PGLiteEngine(), config: { engine: 'pglite' } }) };
    }
    case 'postgres': {
      const { engine, databaseUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      return { backend, engine, close,
        unconnected: () => ({ engine: new PostgresEngine(), // An instance pool, never the module-level singleton other code shares.
        config: { engine: 'postgres', database_url: databaseUrl, poolSize: 2 } as EngineConfig }) };
    }
    default:
      return assertNever(backend);
  }
}

/** Infrastructure rows every reset keeps (mirrors test/helpers/reset-pglite.ts). */
const PRESERVED_TABLES = ['schema_version', 'page_generation_clock', 'persistence_brain'];

/**
 * Postgres: the schema's enabled event trigger sends resetPgliteState down its
 * TRUNCATE path (~2.8 s a test). Delete every row under replica role instead
 * (truncateCascade, ~ms); sequences keep counting, so cases never compare ids.
 */
async function resetPostgres(engine: BrainEngine): Promise<void> {
  await disposePersistenceConsumer(engine);
  const tables = await engine.executeRaw<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT (c.relname = ANY($1::text[]))`,
    [PRESERVED_TABLES],
  );
  if (tables.length > 0) await truncateCascade(engine, tables.map((t) => t.relname));
  await engine.executeRaw(
    `UPDATE persistence_brain SET brain_id = gen_random_uuid(), enabled = false, activated_at = NULL WHERE singleton = 1`,
  );
  // Match resetPgliteState: row deletion does not clear the sticky owner-only catalog marker.
  await engine.executeRaw('COMMENT ON TABLE owner_only_marks IS NULL');
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
  );
}

/** Return the arm to an empty brain (default source only). Harness-only SQL: cases never use it. */
export async function resetArm(arm: ParityArm): Promise<void> {
  switch (arm.backend) {
    case 'rust':
      await resetRustArm(arm);
      return;
    case 'pglite':
      await resetPgliteState(arm.engine as PGLiteEngine);
      return;
    case 'postgres':
      await resetPostgres(arm.engine);
      return;
    default:
      return assertNever(arm.backend);
  }
}

/**
 * Fixture: register a second source (BrainEngine has no typed "create source"
 * method). Harness-only SQL behind the backend switch; a Rust arm supplies its
 * own path here. Cases call this instead of executeRaw.
 */
export async function createSource(engine: BrainEngine, backend: ParityBackend, id: string, config: Record<string, unknown> = {}, localPath?: string): Promise<void> {
  switch (backend) {
    case 'rust':
      await createRustSource(engine, id, config, localPath);
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config, local_path) VALUES ($1, $1, $2::text::jsonb, $3) ON CONFLICT (id) DO NOTHING`,
        [id, JSON.stringify(config), localPath ?? null],
      );
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: set a page's `updated_at` to an exact microsecond time (`iso`), for cases that need two pages written in the
 * same millisecond. BrainEngine has no write that takes a page time, so the SQL arms set it with harness-only SQL. The
 * Rust store has no such write either: its arm keeps the microsecond time of each write, so a case writes the pages in
 * the order its stamps put them, and the Rust order matches.
 */
export async function stampUpdatedAt(engine: BrainEngine, backend: ParityBackend, sourceId: string, slug: string, iso: string): Promise<void> {
  switch (backend) {
    case 'rust':
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw('UPDATE pages SET updated_at = $3::text::timestamptz WHERE source_id = $1 AND slug = $2', [sourceId, slug, iso]);
      return;
    default:
      return assertNever(backend);
  }
}

/** Fixture: archive a source (BrainEngine has no typed "archive source"). Harness-only SQL, as in `createSource`. */
export async function archiveSource(engine: BrainEngine, backend: ParityBackend, id: string): Promise<void> {
  switch (backend) {
    case 'rust':
      await archiveRustSource(engine, id);
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [id]);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: record a live page's file origin, as an importer does. The SQL arms use the typed `refreshPageOrigin`; the Rust
 * engine does not serve that member yet, so its arm writes the same record through the store.
 */
export async function setPageOrigin(engine: BrainEngine, backend: ParityBackend, slug: string, refresh: { sourceId: string; sourcePath: string; sourceUri?: string | null }): Promise<void> {
  if (backend === 'rust') return refreshRustPageOrigin(engine, slug, refresh);
  await engine.refreshPageOrigin(slug, refresh);
}

/**
 * Fixture: start belief-ledger coverage on a source, so its ledger probe reports a coverage event. The ledger has no
 * typed enable method; this runs the production enable path behind the backend switch, as `createSource` does.
 */
export async function enableBeliefCoverage(engine: BrainEngine, backend: ParityBackend, sourceId: string): Promise<void> {
  switch (backend) {
    case 'rust': {
      // This fixture's caller creates an empty source: no page/subject baseline is needed. Insert the same start and
      // completion states as the SQL enable path; observation still calls RustEngine.readLedgerSource, not the store.
      const { brain } = (engine as unknown as RustEngine).openStore('readLedgerSource');
      const source = await brain.readLedgerSource(sourceId);
      if (!source) throw new Error(`source not found: ${sourceId}`);
      expect(await engine.listPages({ sourceId, limit: 1 })).toEqual([]);
      const run = randomUUID();
      const mode = await brain.writerReleaseRows({ kind: 'brain_mode' });
      const rows: BeliefEventInsertRow[] = ['coverage.started', 'coverage.complete'].map((event_type, ord) => ({
        event_key: randomUUID().replaceAll('-', ''), source_id: sourceId, source_incarnation: source.incarnation,
        page_lifetime: null, slug: '', subject_kind: 'coverage', subject_key: COVERAGE_KEY, event_type,
        origin: 'live', trust_tier: 'unknown', writer_tier: null, tier_basis: 'unknown', visibility: 'world',
        publication_id: randomUUID(), ord, source_time: null, valid_from: null, valid_until: null,
        value: null, value_hash: null, prior_hash: null, state_hash: '',
        cause: JSON.stringify({ op: event_type, run, ...(ord ? { certified: mode.enabled, pages: 0 } : {}) }),
        claim_fp: null, purged: false, redacted_fields: null,
      }));
      expect(await brain.insertBeliefEvents(rows)).toBe(2);
      await brain.markBeliefCommits(rows.map(row => row.publication_id));
      return;
    }
    case 'pglite':
    case 'postgres':
      await enableBeliefLedger(engine, sourceId);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: put a folder access rule (`kind: 'rule'`) or a pending coverage prefix (`kind: 'pending'`) on `prefix` of a
 * source, so the folder-restriction read has something to find. Harness-only SQL behind the backend switch.
 */
export async function restrictFolder(engine: BrainEngine, backend: ParityBackend, sourceId: string, prefix: string, kind: 'rule' | 'pending'): Promise<void> {
  switch (backend) {
    case 'rust': {
      // The store's own writes (no BrainEngine member writes rules): the same rule row the SQL arms insert.
      const brain = (engine as RustEngine).openStore('restrictFolder').brain;
      await brain.putAccessPolicyState(sourceId);
      if (kind === 'rule') {
        await brain.putAccessRule({ source_id: sourceId, rule_id: 'parity-rule', prefix, readable_by: ['member:parity'], revision: 1 });
      } else {
        await brain.putAccessPendingCoverage({ source_id: sourceId, prefix, reason: 'pending' });
      }
      return;
    }
    case 'pglite':
    case 'postgres':
      await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
      if (kind === 'rule') {
        await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'parity-rule', $2, ARRAY['member:parity'], 1)`, [sourceId, prefix]);
      } else {
        await engine.executeRaw(`INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ($1, $2, 'pending')`, [sourceId, prefix]);
      }
      return;
    default:
      return assertNever(backend);
  }
}

/** The `declines` member of a typed refusal that the case threw itself, because no engine call raised it. */
export const CASE_RAISED = 'the case itself';

/** The member call that raised each typed refusal, for refusals whose own text names no member. */
const raisedBy = new WeakMap<object, string>();

/**
 * The member and option a refusal is about. A refusal no recorded call raised is the case's own (it threw it, or built it
 * from an error it did not get from the engine): it is never credited to the member its text names, and must be listed
 * under `CASE_RAISED`. A refusal a recorded call raised names what it names, else the call that raised it.
 */
function sourceOf(error: unknown, calls?: ReadonlySet<string>): RefusalSource | null {
  const named = refusalSource(error);
  const call = typeof error === 'object' && error !== null ? raisedBy.get(error) : undefined;
  if (call === undefined) return isAnyCapabilityRefusal(error) ? { member: CASE_RAISED, option: named?.option ?? '(none)' } : null;
  // A refusal that names a member the case called itself, raised by another call, belongs to the call that raised it:
  // the member it names did not refuse, so it must not be credited as refused. (A member of a store the engine handed
  // out is not in `calls`, so a delegated store keeps the name its refusal carries.)
  if (named !== null && named.member !== '' && !(call !== named.member && calls?.has(named.member))) return named;
  return { member: call, option: named?.option ?? '(none)' };
}

/** Keep a typed refusal a recorded call raised: any form of it, thrown at once or later, whether or not the case catches it. */
function noteRefusal(error: unknown, origin: string, refusals: unknown[]): void {
  if (typeof error !== 'object' || error === null || !isAnyCapabilityRefusal(error)) return;
  if (!refusals.includes(error)) refusals.push(error);
  if (!raisedBy.has(error)) raisedBy.set(error, origin);
}

/** The members that hand out a store: what they return is recorded too, but its calls are not members of the engine. */
const HANDLE_MEMBER = /Store$|^openStore$/;

/**
 * Wrap what an engine member handed out (a store handle, or `openStore`'s `{ brain }`) so a refusal raised by one of its
 * methods is kept, thrown at once or later, with that method as its origin. Its calls are not added to the case's `calls`.
 */
function recordHandle<V>(value: V, refusals: unknown[], depth = 0): V {
  if (typeof value !== 'object' || value === null) return value;
  return new Proxy(value as object, {
    get(target, prop, receiver) {
      const member = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string') return member;
      if (typeof member === 'object' && member !== null && prop === 'brain' && depth < 1) return recordHandle(member, refusals, depth + 1);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = (member as (...a: unknown[]) => unknown).apply(target, args);
        } catch (error) {
          noteRefusal(error, prop, refusals);
          throw error;
        }
        if (result instanceof Promise) return result.catch((error: unknown) => { noteRefusal(error, prop, refusals); throw error; });
        return result;
      };
    },
  }) as V;
}

/** Wrap an engine so every direct method call on the handle is recorded. */
export function recordingEngine(engine: BrainEngine, calls: Set<string>, refusals: unknown[] = []): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        calls.add(prop);
        // The transaction handle is an engine too: record the calls made on it.
        let entered = false;
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => { entered = true; return fn(recordingEngine(tx, calls, refusals)); }, ...args.slice(1)];
        }
        // A refusal that comes out of a transaction callback was raised inside it (by a recorded call, or by the case); only
        // a refusal of the transaction itself, before the callback ran, belongs to this call.
        const keep = (error: unknown) => { if (!entered) noteRefusal(error, prop, refusals); };
        let result: unknown;
        try {
          result = (value as (...a: unknown[]) => unknown).apply(target, args);
        } catch (error) {
          keep(error);
          throw error;
        }
        const handed = (out: unknown) => (HANDLE_MEMBER.test(prop) ? recordHandle(out, refusals) : out);
        if (!(result instanceof Promise)) return handed(result);
        // Keep every typed refusal a member raised: a case may catch one and carry on (the Rust arm reads them).
        return result.then(handed, (error: unknown) => { keep(error); throw error; });
      };
    },
  });
}

export interface ParitySuite {
  /** Run `scenario` on every arm from a reset brain; compare the returned observables. */
  parityTest<T>(name: string, opts: ParityCaseOpts, scenario: ParityScenario<T>): void;
  /** The open arms (valid inside tests). */
  arms(): readonly ParityArm[];
  /** Reset one arm's brain (its engine and directory) for a direct store read. */
  resetArm(arm: ParityArm): Promise<void>;
  /** The backends this file registered arms for (fixed at registration; valid in a file's own afterAll). */
  selected(): readonly ParityBackend[];
}

/**
 * Register arm setup/teardown for the current test file and return its
 * `parityTest`. Call once at the top level of a parity file:
 * `const { parityTest } = parityArms(testBackends());`
 * Each file makes the zero-argument `testBackends()` call itself, so
 * `scripts/check-postgres-lane-coverage.ts` sees the file's Postgres arm and
 * requires its row in `test/postgres-unit-arms.txt` (the lane that runs the
 * Postgres arm in CI). `test/engine-parity/coverage.test.ts` pins that call.
 */
export function parityArms(backends: readonly TestBackend[]): ParitySuite {
  let arms: ParityArm[] = [];
  const selected: ParityBackend[] = [...backends, ...(rustArmRequested() ? ['rust' as const] : [])];
  const testFile = callerTestFile(new Error().stack);
  const tally: RustTally = { compared: 0, refused: 0, diverged: 0, cases: [] };
  // Cases that reached the Rust arm against cases registered: a filtered run (`-t`) skips some, and then the per-member proof is not asked.
  let registered = 0;
  let rustReached = 0;
  if (rustArmRequested()) PARITY_TALLIES.set(callerTestFile(new Error().stack), tally);
  const sqlTally = {
    pglite: { served: 0, refused: 0, skipped: 0 },
    postgres: { served: 0, refused: 0, skipped: 0 },
  };
  beforeAll(async () => {
    const opened: ParityArm[] = [];
    try {
      for (const backend of selected) opened.push(await openArm(backend));
    } catch (error) {
      for (const arm of opened) await arm.close();
      throw error;
    }
    arms = opened;
  }, 120_000);
  afterAll(async () => {
    const closing = arms;
    arms = [];
    for (const arm of closing) await arm.close();
    for (const backend of ['pglite', 'postgres'] as const) {
      if (!closing.some(arm => arm.backend === backend)) continue;
      const counts = sqlTally[backend];
      console.log(`[${backend} arm] ${testFile}: ${counts.served} served, ${counts.refused} typed refusals, ${counts.skipped} capability exclusions`);
    }
    if (closing.some((arm) => arm.backend === 'rust')) {
      console.log(`[rust arm] ${testFile}: ${tally.compared} equal to PGLite, ${tally.refused} stopped on a typed refusal, ${tally.diverged} expected divergences`);
      // Totals cannot say which member was compared: every served member some case declares needs one successful comparison.
      if (rustReached === registered) {
        console.log(proofSummary(testFile, tally.cases ?? []));
        assertEveryServedMethodProven(testFile, tally.cases ?? []);
      } else {
        const skipped = skippedProofError(testFile, rustReached, registered, process.env);
        if (skipped !== null) throw new Error(skipped);
      }
    }
  }, 60_000);

  function parityTest<T>(name: string, opts: ParityCaseOpts, scenario: ParityScenario<T>): void {
    registered++;
    test(name, async () => {
      expect(arms.length).toBeGreaterThan(0);
      const results: Array<{ backend: ParityBackend; value: T }> = [];
      for (const arm of arms) {
        await resetArm(arm);
        const calls = new Set<string>();
        const refusals: unknown[] = [];
        const extra: BrainEngine[] = [];
        const ctx: ParityContext = {
          unconnectedEngine: () => {
            const { engine, config } = arm.unconnected();
            extra.push(engine);
            return { engine: recordingEngine(engine, calls, refusals), config };
          },
        };
        const runs = armHas(arm.backend, opts.requires);
        if (arm.backend === 'rust') rustReached++;
        if (!runs && missingCapability(opts.requires!).kind === 'n/a') {
          if (arm.backend !== 'rust') sqlTally[arm.backend].skipped++;
          continue;
        }
        if (arm.backend === 'rust') {
          const divergence = readDivergences().find((row) => row.file === testFile && row.name === name);
          try {
            await checkRustArm({ name, opts, run: () => scenario(recordingEngine(arm.engine, calls, refusals), arm.backend, ctx), calls, refusals,
              reference: results[0], divergence }, tally);
          } finally {
            for (const engine of extra) await engine.disconnect().catch(() => undefined);
          }
          continue;
        }
        let value: T;
        try {
          if (!runs) {
            // The arm lacks a `refuses` capability: the scenario must stop on the typed refusal.
            const refusal = await scenario(recordingEngine(arm.engine, calls), arm.backend, ctx).then(() => null, (e: unknown) => e);
            expect({ backend: arm.backend, refused: isCapabilityRefusal(refusal, opts.requires!) })
              .toEqual({ backend: arm.backend, refused: true });
            sqlTally[arm.backend].refused++;
            continue;
          }
          value = await scenario(recordingEngine(arm.engine, calls), arm.backend, ctx);
        } catch (error) {
          if (error instanceof Error) error.message = `[${arm.backend}] ${error.message}`;
          throw error;
        } finally {
          // A case may already have disconnected it; a second disconnect is harmless or refused.
          for (const engine of extra) await engine.disconnect().catch(() => undefined);
        }
        const missing = opts.methods.filter((m) => !calls.has(m));
        expect({ backend: arm.backend, declaredButNotCalled: missing }).toEqual({ backend: arm.backend, declaredButNotCalled: [] });
        results.push({ backend: arm.backend, value });
        sqlTally[arm.backend].served++;
      }
      const [first, ...rest] = results;
      for (const other of rest) {
        expect({ backend: other.backend, value: other.value }).toEqual({ backend: other.backend, value: first!.value });
      }
    }, opts.timeout ?? 60_000);
  }

  return { parityTest, arms: () => arms, resetArm, selected: () => selected };
}

/**
 * The Rust arm's running tally for the parity file that called `parityArms` (`compared`, `refused`, `diverged`): a
 * file's trailing test pins the counts so a case that silently starts refusing (or comparing) where it did not fails
 * instead of still exiting 0.
 */
export function rustArmTally(file: string): RustTally {
  const tally = PARITY_TALLIES.get(file);
  if (!tally) throw new Error(`rustArmTally: no tally for ${file}; call it after the parity cases of that file registered`);
  return tally;
}
/**
 * The per-file tallies, keyed by the parity file's path, so a file can pin its own counts. `parityArms` records one
 * when it registers the Rust arm.
 */
const PARITY_TALLIES = new Map<string, RustTally>();

/** `test/engine-parity/x.test.ts`, the parity file that called `parityArms` (read off the stack), as a divergence row names it. */
function callerTestFile(stack: string | undefined): string {
  const found = /test\/engine-parity\/[\w.-]+\.test\.ts/.exec((stack ?? '').split('\n').slice(2).join('\n'));
  return found?.[0] ?? '';
}

/** What the Rust arm did with each case of one file, printed when the file finishes. */
export interface RustTally { compared: number; refused: number; diverged: number; cases?: CaseRecord[] }

export interface RustCase<T> {
  name: string;
  opts: ParityCaseOpts;
  run: () => Promise<T>;
  calls: Set<string>;
  /** The typed refusals the engine raised during the case, including ones the case caught. */
  refusals: unknown[];
  /** What the first arm returned: the answer the Rust arm is compared with. */
  reference: { backend: ParityBackend; value: T } | undefined;
  divergence: DivergenceRow | undefined;
}

/**
 * The Rust arm's check for one case (rust-arm.ts). A case has exactly three acceptable outcomes on Rust:
 *  - it ends on the typed refusal of a capability it reaches (a member Rust does not serve, or an option a served
 *    member declines): counted as refused;
 *  - it returns the value the reference arm returned: counted as equal;
 *  - it returns a value that differs from the reference in exactly the way its row in test/rust-expected-divergence/
 *    names (a named normaliser maps both sides to one value, and the raw values must still differ so a stale row
 *    fails): counted as diverged.
 * Anything else fails: a refusal the case caught on its way to some other failure, or to a value, does not make it pass,
 * and a divergence row never excuses a thrown error.
 */
export async function checkRustArm<T>(c: RustCase<T>, tally: RustTally): Promise<void> {
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await c.run() };
  } catch (error) {
    outcome = { error };
  }
  // Only a member the case actually called can excuse a refusal: a declared member it never reached did not raise it.
  const reached = [...c.calls];
  const refusing = reached.filter((m) => rustRefusal(m) !== null);
  // The capabilities a refusal may name. A refusal the case caught on its way to a value must not go unnoticed whichever
  // member raised it, so `caught` counts all of them, including the capability of a member Rust serves (it declined an option).
  const capabilities = new Set(reached.map((m) => rustMemberCapability(m)).filter((x): x is string => x !== null));
  if (c.opts.requires !== undefined && !armHas('rust', c.opts.requires)) capabilities.add(c.opts.requires);
  const named = (e: unknown, among: Iterable<string>) => [...among].filter((capability) => isCapabilityRefusal(e, capability as EngineCapability));
  const refusedBy = (e: unknown) => named(e, capabilities).length > 0;
  const caught = c.refusals.length;
  // A listed decline must still be raised: an entry the case no longer reaches is stale.
  const declines = c.opts.declines ?? [];
  const ended = 'error' in outcome ? [outcome.error] : [];
  const raised = (d: Decline) => [...c.refusals, ...ended].some((r) => { const from = sourceOf(r, c.calls); return from?.member === d.member && from.option === d.option; });
  const stale = declines.filter((d) => !raised(d));
  const staleError = () => new Error(`[rust] "${c.name}" lists ${stale.map((d) => `${d.member} (${d.option})`).join(', ')} in \`declines\`, but the case no longer raises that refusal; remove the entry`);

  if ('error' in outcome) {
    // What excuses a refusal. A member the store serves excuses it only through `declines`, for that exact option or
    // input: its own capability alone says nothing, since any other refusal of the member would pass too. A refusal of
    // any other member is excused by the capability of a member the case called that Rust does not serve, or by the
    // `requires` it declared. The terminal refusal and every refusal the case caught on the way must each be excused:
    // one that is not listed or named does not vanish behind an accepted terminal refusal.
    const from = sourceOf(outcome.error, c.calls);
    const unserved = new Set(reached.filter((m) => rustRefusal(m) !== null).map((m) => rustMemberCapability(m)).filter((x): x is string => x !== null));
    if (c.opts.requires !== undefined && !armHas('rust', c.opts.requires)) unserved.add(c.opts.requires);
    // A member the Rust store does not serve may refuse; whatever else refused (a served member, or a member of a store it handed out) must be listed.
    const servedBy = (source: RefusalSource | null) => source !== null && rustRefusal(source.member) === null;
    const listedBy = (source: RefusalSource | null) => source !== null && declines.some((d) => d.member === source.member && d.option === source.option);
    const excusedRefusal = (e: unknown) => { const source = sourceOf(e, c.calls); return servedBy(source) ? listedBy(source) && refusedBy(e) : named(e, unserved).length > 0; };
    const servedMember = servedBy(from);
    const listed = listedBy(from);
    const excused = excusedRefusal(outcome.error) && c.refusals.every(excusedRefusal);
    // Only the terminal outcome counts: a refusal caught earlier does not excuse a different failure.
    if (!excused) {
      if (outcome.error instanceof Error) {
        const unlisted = from !== null && servedMember && !listed
          ? ` (${from.member} is a member the store serves and refused ${from.option === '(none)' ? 'itself' : `its option ${from.option}`}; the case must list it in \`declines\`: { member: '${from.member}', option: '${from.option}' })`
          : '';
        outcome.error.message = `[rust] ${outcome.error.message}${unlisted}${caught > 0 ? ` (the case had caught ${caught} typed refusal(s) before this)` : ''}`;
      }
      throw outcome.error;
    }
    if (stale.length > 0) throw staleError();
    if (c.divergence) {
      throw new Error(`[rust] "${c.name}" has a row in test/rust-expected-divergence/ (${c.divergence.reason}) but now stops on a typed refusal; remove the row`);
    }
    tally.refused++;
    // Declared members the case never reached were not compared; the file-level proof needs another case for each.
    tally.cases?.push({ ...record(c), outcome: 'refused', refusedBy: named(outcome.error, capabilities), refusedMembers: from === null ? [] : [from.member] });
    return;
  }

  if (stale.length > 0) throw staleError();
  // It returned. A case that reaches a refusing member, or caught a refusal, must not finish as if nothing happened.
  expect({ backend: 'rust', case: c.name, reachesRefusingMember: refusing.length > 0 && capabilities.size > 0, caughtRefusals: caught })
    .toEqual({ backend: 'rust', case: c.name, reachesRefusingMember: false, caughtRefusals: 0 });
  const missing = c.opts.methods.filter((m) => !c.calls.has(m));
  expect({ backend: 'rust', declaredButNotCalled: missing }).toEqual({ backend: 'rust', declaredButNotCalled: [] });
  const reference = c.reference!;
  let same = true;
  try {
    expect({ backend: 'rust', value: outcome.value }).toEqual({ backend: 'rust', value: reference.value });
  } catch (error) {
    if (!c.divergence) throw error;
    same = false;
  }
  if (!c.divergence) {
    tally.compared++;
    tally.cases?.push({ ...record(c), outcome: 'equal' });
    return;
  }
  if (same) {
    throw new Error(`[rust] "${c.name}" has a row in test/rust-expected-divergence/ (${c.divergence.reason}) but now matches ${reference.backend}; remove the row`);
  }
  const normalize = DIVERGENCE_NORMALIZERS[c.divergence.normalizer];
  if (normalize === undefined) throw new Error(`[rust] "${c.name}": the divergence row names the normaliser "${c.divergence.normalizer}", which does not exist`);
  // Different, but only in what the row names: both sides must agree once that is set aside.
  expect({ backend: 'rust', case: c.name, normalizedBy: c.divergence.normalizer, value: normalize(outcome.value) })
    .toEqual({ backend: 'rust', case: c.name, normalizedBy: c.divergence.normalizer, value: normalize(reference.value) });
  tally.diverged++;
  tally.cases?.push({ ...record(c), outcome: 'diverged' });
}

/** The parts of a case's record that do not depend on how it ended. */
function record(c: RustCase<unknown>): Omit<CaseRecord, 'outcome'> {
  return { name: c.name, declared: [...c.opts.methods], called: [...c.calls], notCompared: c.opts.methods.filter((m) => !c.calls.has(m)) };
}

/** Sorted copy, for order-free comparisons. */
export function sorted<T>(values: Iterable<T>, key: (v: T) => string = (v) => String(v)): T[] {
  return [...values].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** Pick listed keys from a row, mapping Dates to a fixed marker so arms compare. */
export function pick<T extends object, K extends keyof T>(row: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) {
    const v = row[k];
    (out as Record<K, unknown>)[k] = v instanceof Date ? '<date>' : v;
  }
  return out;
}

/** A 1536-d unit vector on axis `idx`: deterministic, engine-independent. */
export function basisEmbedding(idx: number, dim = 1536): Float32Array {
  const emb = new Float32Array(dim);
  emb[idx % dim] = 1;
  return emb;
}
