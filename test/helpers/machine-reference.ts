/**
 * A fixed piece of work for measuring how fast the machine a perf test runs on is: a pure-JS CPU
 * loop and raw PGLite reads, with no GBrain code. Perf gates compare GBrain's measured time with
 * this measurement from the same run instead of a bare deadline: a slower CPU, a throttled
 * process or a busy runner slows both alike, while a real slowdown of GBrain leaves this alone.
 *
 * The caller scales its budget by `measured / budgetReferenceMs`, where `budgetReferenceMs` is the
 * fixed work's time on a machine that hits the budget exactly (each gate in
 * test/entity-card-perf.slow.test.ts names its own, calibrated on a 2-vCPU sandbox where the fixed
 * work took about 100 ms of thread CPU time and 100 ms of wall time).
 */
import { PGlite } from '@electric-sql/pglite';
import { measureWithoutSteal } from './hypervisor-steal.ts';

const ROWS = 4_000;
const POINT_READS = 200;
const GROUP_READS = 40;
const CPU_ITERATIONS = 20_000_000;
const ROUNDS = 3;

/** The mean of two measurements of the fixed work: the machine just before a pass and just after it. */
export function meanReference(a: MachineReference, b: MachineReference): MachineReference {
  return {
    cpuMs: (a.cpuMs + b.cpuMs) / 2,
    wallMs: (a.wallMs + b.wallMs) / 2,
    cpuLoopMs: (a.cpuLoopMs + b.cpuLoopMs) / 2,
    dbReadsMs: (a.dbReadsMs + b.dbReadsMs) / 2,
    rounds: [...a.rounds, ...b.rounds],
  };
}

/**
 * Runs one measured pass with the fixed work measured immediately before and after it, and returns the pass's value
 * with the mean of those two measurements as its machine reference. A runner that changes speed between the pass and
 * a single reference reading cannot move the ratio: both readings bracket the pass.
 */
export async function betweenReferences<T>(pass: () => Promise<T>): Promise<{ value: T; reference: MachineReference }> {
  const before = await measureMachineReference();
  const value = await pass();
  const after = await measureMachineReference();
  return { value, reference: meanReference(before, after) };
}

export interface MachineReference {
  /** Thread CPU time (user + system) of the fixed workload, median of ROUNDS. */
  cpuMs: number;
  /** Wall time of the same fixed workload, median of ROUNDS. */
  wallMs: number;
  /** CPU-loop portion and PGLite-read portion of cpuMs, in ms. */
  cpuLoopMs: number;
  dbReadsMs: number;
  /** Every round's readings, for the log. */
  rounds: Array<{ cpuMs: number; wallMs: number }>;
}

let dbPromise: Promise<PGlite> | null = null;
let warmed = false;

async function referenceDb(): Promise<PGlite> {
  dbPromise ??= (async () => {
    const db = new PGlite();
    await db.exec(
      `CREATE TABLE ref_rows (id int primary key, grp int, v int, body text);
       INSERT INTO ref_rows SELECT g, g % 97, (g * 7919) % 100003, 'row-' || g FROM generate_series(1, ${ROWS}) g;
       CREATE INDEX ref_rows_grp ON ref_rows (grp);`,
    );
    return db;
  })();
  return dbPromise;
}

function cpuLoop(burn: boolean): number {
  let h = 2166136261;
  for (let i = 0; i < CPU_ITERATIONS; i++) {
    h ^= i + 0x9e3779b9;
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
    h ^= h >>> 15;
  }
  if (burn && h === 0x7fffffff) throw new Error('unreachable');
  return h;
}

async function dbReads(db: PGlite): Promise<number> {
  let acc = 0;
  for (let i = 0; i < POINT_READS; i++) {
    const r = await db.query<{ v: number }>('SELECT v FROM ref_rows WHERE id = $1', [((i * 37) % ROWS) + 1]);
    acc += r.rows[0]!.v;
  }
  for (let i = 0; i < GROUP_READS; i++) {
    const r = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM ref_rows WHERE grp = $1', [i % 97]);
    acc += r.rows[0]!.n;
  }
  return acc;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** Runs the fixed workload ROUNDS times and returns its median CPU and wall time, in ms. */
export async function measureMachineReference(): Promise<MachineReference> {
  const db = await referenceDb();
  if (!warmed) {
    // One discarded round: compiles the CPU loop and warms PGLite's statement cache.
    cpuLoop(true);
    await dbReads(db);
    warmed = true;
  }
  const rounds: Array<{ cpuMs: number; wallMs: number; cpuLoopMs: number; dbReadsMs: number }> = [];
  for (let r = 0; r < ROUNDS; r++) {
    const { value } = await measureWithoutSteal(async () => {
      const t0 = performance.now();
      const c0 = process.threadCpuUsage();
      cpuLoop(true);
      const c1 = process.threadCpuUsage();
      await dbReads(db);
      const c2 = process.threadCpuUsage();
      const wallMs = performance.now() - t0;
      const cpuLoopMs = (c1.user + c1.system - c0.user - c0.system) / 1000;
      const dbReadsMs = (c2.user + c2.system - c0.user - c0.system) / 1000 - cpuLoopMs;
      return { cpuMs: cpuLoopMs + dbReadsMs, wallMs, cpuLoopMs, dbReadsMs };
    });
    rounds.push(value);
  }
  return {
    cpuMs: median(rounds.map(r => r.cpuMs)),
    wallMs: median(rounds.map(r => r.wallMs)),
    cpuLoopMs: median(rounds.map(r => r.cpuLoopMs)),
    dbReadsMs: median(rounds.map(r => r.dbReadsMs)),
    rounds: rounds.map(({ cpuMs, wallMs }) => ({ cpuMs, wallMs })),
  };
}
