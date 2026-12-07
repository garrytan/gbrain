/**
 * The engine swap refuses a managed brain unless this build's Rust destination can hold it AND the managed-swap switch
 * (`engine.swap.managed` / `GBRAIN_SWAP_MANAGED=1`, off by default) is on (docs/guides/engine-swap.md#managed_storage).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain from a swap that would leave it unmanaged: the swap does
 * not yet carry the managed-mode tables (persistence_brain and the rest are not copied to the Rust store), so a managed
 * brain that swapped would wake up on Rust with its writer coordinator off. Serving managed mode on Rust is not enough;
 * the switch stays off until the cutover carries that state. (2) Fails when, with the switch off (unset, `0`, or config
 * `false`), `gbrain engine swap --to rust --plan` shows a plan, reads a readiness criterion or writes anything for a
 * brain whose `persistence_brain.enabled` is true; when the refusal loses its reason, exit code, next step, the switch
 * name or guide anchor; when a build that does not serve managed mode lets the switch through; when the switch (env or
 * config) gives a managed brain a plan that names any Rust known loss other than row 74a, the managed connector sync of
 * every kind but GitHub (rows 61a, 64 and 74 are closed, so `managed_known_losses` names row 74a only and the text plan
 * has one "known loss" line, never "no loss"); when an unmanaged brain is refused or its plan carries the field; and when
 * `MANAGED_RUST_LOSSES` and the open managed-mode rows of the RUST_ENGINE.md conflict table disagree (the table is read
 * by its `#`, `Class` and `State` headers; a synthetic table proves the check sees an open row and a mismatch). (3) No
 * existing test sets managed storage on a swap with the switch. (4) No seam: a real PGLite brain (Postgres too when
 * DATABASE_URL is set) and the real command; only the shadow status reader is injected, to prove it is never called,
 * and the build that does not serve managed mode is the real HELD_FOR_CALLERS table with the entry the lift removed put
 * back for the test.
 *
 * The epoch re-check (docs/guides/engine-swap.md#evidence_epoch_changed): (1) protects the swap gate from a false READY
 * judged on a superseded evidence epoch, on a brain whose managed storage turned on after the last storage-mode check,
 * or on an older status than one the plan read. (2) Fails when a new epoch that opens during the last storage-mode check
 * still gives a plan, when any awaited read follows that check (managed storage turned on during it gets the 2-day
 * minimum), or when a later same-epoch status the plan read is dropped for an earlier one. (3) No existing test
 * changes the epoch or the storage mode between the status read and the verdict. (4) The epoch opens and managed
 * storage turns on inside the brain's own queries (the engine's executeRaw), so the order is the real one.
 *
 * The 2-day override (docs/guides/engine-swap.md#the-readiness-policy): (1) protects a managed brain from criterion 1's
 * shortened minimum: a managed brain that the swap lets through (this build holds managed storage and the managed-swap
 * switch is on) always needs the full 14 shadow days. (2) Fails when a managed brain's plan applies override
 * c1-dec1-swap or passes criterion 1 on 2.5 days of shadow, or when the same shadow stops passing on a brain without
 * managed storage. (3) The policy unit test pins the same rule on `policyInForce` alone; no other test plans a managed
 * brain with a ready shadow. (4) No seam: the real command and a real brain whose persistence_brain.enabled is true.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { managedLossesDigest, MANAGED_RUST_LOSSES } from '../src/core/engine-swap/plan.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { MANAGED_MODE_RELATIONS, planEngineSwap } from '../src/core/engine-swap/plan.ts';
import { HELD_FOR_CALLERS } from '../src/core/rust-engine/store-capabilities.ts';
import type { ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { testBackends } from './helpers/test-backends.ts';
import { noSeedGaps, readinessReadyFor } from './helpers/swap-ready-status.ts';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { swapRecordPath, SWAP_RECORD_VERSION } from '../src/core/engine-swap/record.ts';
import { shadowBrainKey } from '../src/shadow/state.ts';
import { toEngineConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { fencePrimary } from '../src/core/engine-swap/fence.ts';
import { dropGraduationFence, graduationFenceStatus, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { resolveSyncPersistenceMode } from '../src/core/persistence/sync-authority.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { managedResumeError, SWAP_RECOVERY } from '../src/core/engine-swap/refusals.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import type { GBrainConfig } from '../src/core/config.ts';

interface Run { code: number; stdout: string; error: string; statusReads: number }

async function swapPlan(engine: BrainEngine, json = true, env: Record<string, string> = {}, duringStatusRead: () => Promise<unknown> = async () => undefined): Promise<Run> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  const code = await runEngineSwap(['--to', 'rust', '--plan', ...(json ? ['--json'] : [])], {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    readShadowStatus: async () => { statusReads++; await duringStatusRead(); return null; }, resolveBrain: () => 'host',
    env, home: '', now: new Date('2026-11-22T00:00:00Z'),
    out: t => { stdout += t; },
    writeError: (e, o) => {
      const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false });
      error = (o.json ? r.stdout : r.stderr) ?? r.stdout ?? r.stderr ?? '';
      return r.exitCode;
    },
  });
  return { code, stdout, error, statusReads };
}

/** A managed plan names one Rust known loss, row 74a (the managed connector sync of every kind but GitHub); rows 61a, 64 and 74 are closed. */
function expectNamedLosses(losses: unknown): void {
  expect(Array.isArray(losses)).toBe(true);
  const list = losses as string[];
  expect(list).toHaveLength(1);
  for (const closed of ['row 61a', 'row 64', 'row 74 ', 'row 74)', 'row 74,', 'isMirrorOnlyPage', 'findLiveFileClaimants']) expect(list[0]).not.toContain(closed);
  expect(list[0]).toContain('row 74a');
  // Every connector kind that refuses is named; GitHub syncs.
  for (const kind of ['Google', 'meetings', 'Slack', 'iMessage', 'Apple Contacts']) expect(list[0]).toContain(kind);
  expect(list[0]).toContain('connector-kind-stop.ts');
  expect(list[0]).toContain('A GitHub connector source syncs on a Rust brain as on PGLite');
  expect(list[0]).toContain('nothing is fetched, admitted or written');
  expect(list[0]).toContain('Owner: lane LM, due 2026-12-18');
}

/** The text plan carries one "known loss" line per entry: one, for the connector sync. */
function expectKnownLossLines(stdout: string): void {
  expect(stdout).toContain('Way back:');
  const lines = stdout.split('\n').filter(l => l.includes('known loss'));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('row 74a');
  expect(stdout).not.toMatch(/no (known )?loss/i);
}

const CONFLICT_HEADING = '## Open before `rust` can be selected';

/**
 * The managed-mode rows of the RUST_ENGINE.md conflict table: a row whose `Class` says "managed mode only", open when its
 * `State` does not start with "Closed". The table runs to the next `## ` heading or the next table, and continues past
 * prose paragraphs between its rows. Columns are found by header; a missing heading, header or row refuses.
 */
function managedRows(markdown: string): { row: string; open: boolean }[] {
  const lines = markdown.split('\n');
  const at = lines.indexOf(CONFLICT_HEADING);
  if (at < 0) throw new Error('conflict table heading not found');
  const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim());
  const headerAt = lines.findIndex((l, i) => i > at && l.startsWith('|'));
  if (headerAt < 0) throw new Error('conflict table header not found');
  const header = cells(lines[headerAt]!);
  const [num, cls, state] = ['#', 'Class', 'State'].map(name => header.indexOf(name));
  if (num! < 0 || cls! < 0 || state! < 0) throw new Error(`conflict table header lacks #, Class or State: ${header.join(', ')}`);
  const rows: string[][] = [];
  for (const line of lines.slice(headerAt + 2)) {
    if (line.startsWith('## ')) break;
    // A separator line starts another table: the line before it was that table's header, not a conflict row.
    if (/^\|[\s|:-]+\|$/.test(line.trim())) { rows.pop(); break; }
    if (!line.startsWith('|')) continue;
    rows.push(cells(line));
  }
  if (rows.length === 0) throw new Error('conflict table has no rows');
  for (const row of rows) {
    if (row.length !== header.length) throw new Error(`conflict table row has ${row.length} cells, not ${header.length}: ${row[0]}`);
  }
  return rows.filter(r => /managed mode only/i.test(r[cls!]!)).map(r => ({ row: r[num!]!, open: !/^Closed/.test(r[state!]!) }));
}
const openManagedRows = (markdown: string) => managedRows(markdown).filter(r => r.open).map(r => r.row);

/** The conflict rows the losses name ("row 64"), sorted. */
const rowsNamed = (losses: readonly string[]) =>
  [...new Set(losses.flatMap(l => [...l.matchAll(/\brows? (\d+[a-z]?)\b/g)].map(m => m[1]!)))].sort();

describe('the managed-storage refusals name no way out that drops a deletion review hold', () => {
  // The swap does not carry persistence_* or op_checkpoints (rust/docs/store/seed.md), so a brain whose managed storage
  // is turned off and then swapped loses each page's deletion review hold. No refusal and no guide text may offer that.
  const unmanagedResume = /turn managed storage off (for this brain|for it first|and resume)|storage off and resume|runs on Rust without managed mode/i;
  const cause = Object.assign(new OperationError('engine_swap_refused', 'managed'), { reason: 'managed_storage' });
  const run = { run_id: '00000000-0000-4000-8000-00000000d1a1', state: 'checkpointed', plan_hash: 'abcd1234abcd1234' };

  test('a resume refused with the fence down, partial or up offers only waiting for managed mode on Rust', () => {
    for (const fence of [{ state: 'down' }, { state: 'partial', fenced: 3, tables: 9 }, { state: 'up' }] as const) {
      const doc = managedResumeError(cause, run, fence).toJSON() as { fix: { user_message: string } };
      expect(doc.fix.user_message).not.toMatch(unmanagedResume);
      expect(doc.fix.user_message).toContain('copies the managed-mode tables to the Rust engine');
    }
    const down = managedResumeError(cause, run, { state: 'down' }).toJSON() as { fix: { user_message: string } };
    expect(down.fix.user_message).toContain('deletion review');
  });

  test('the guide section and the recovery row offer no unmanaged swap either', () => {
    const guide = readFileSync(new URL('../docs/guides/engine-swap.md', import.meta.url), 'utf8');
    const start = guide.indexOf('<a id="managed_storage"></a>');
    const section = guide.slice(start, guide.indexOf('<a id="refresh_unsettled"></a>', start));
    expect(start).toBeGreaterThan(-1);
    expect(section.replace(/\n/g, ' ')).not.toMatch(unmanagedResume);
    expect(section).toContain('deletion review');
    expect(SWAP_RECOVERY.managed_storage.retry).not.toMatch(/turning managed storage off is the user's decision/);
  });
});

describe('the managed known losses match the open managed-mode rows of the conflict table', () => {
  const synthetic = (state: string) => [CONFLICT_HEADING, '', 'Intro.', '', '| # | Code | Class | State |', '|---|---|---|---|',
    '| 7 | Some keyword path | Resource use | Open |', '', 'A paragraph between rows; the table goes on.', '',
    `| 9 | A managed write | Named stop, managed mode only: a raw read | ${state} |`,
    '| 10 | Another write | Was a known loss, managed mode only | Closed on a branch. |', '', 'Measured:', '',
    '| Member | p50 | Meets |', '|---|---|---|', '| a managed mode only read | 1 ms | Open |', '', '## Next section', '',
    '| 11 | After the section | Named stop, managed mode only | Open |'].join('\n');

  test('RUST_ENGINE.md has one open managed-mode row, row 74a, and MANAGED_RUST_LOSSES names it', () => {
    const doc = readFileSync(new URL('../internal/docs/designs/RUST_ENGINE.md', import.meta.url), 'utf8');
    // The parser reaches the rows past the prose paragraph in the table: rows 61a and 64 are read, and closed.
    expect(managedRows(doc).filter(r => ['61a', '64', '74'].includes(r.row))).toEqual([{ row: '61a', open: false }, { row: '64', open: false }, { row: '74', open: false }]);
    expect(openManagedRows(doc)).toEqual(['74a']);
    expect(rowsNamed(MANAGED_RUST_LOSSES)).toEqual(openManagedRows(doc).sort());
    expect(MANAGED_RUST_LOSSES).toHaveLength(1);
  });

  test('the check sees an open managed row (positive control) and a list that disagrees with it (mismatch control)', () => {
    expect(openManagedRows(synthetic('Confirmed, open. Owner: a lane.'))).toEqual(['9']);
    expect(openManagedRows(synthetic('Closed on a branch.'))).toEqual([]);
    expect(rowsNamed(['A write stops (RUST_ENGINE.md conflict row 9).'])).toEqual(openManagedRows(synthetic('Confirmed, open.')));
    expect(rowsNamed([])).not.toEqual(openManagedRows(synthetic('Confirmed, open.')));
    expect(rowsNamed(['A write stops (row 9).'])).not.toEqual(openManagedRows(synthetic('Closed.')));
  });

  test('a table without its heading, a Class column or rows refuses rather than reads as no open row', () => {
    expect(() => openManagedRows('no table here')).toThrow('heading not found');
    expect(() => openManagedRows(synthetic('Open').replace('| Class |', '| Kind |'))).toThrow('lacks #, Class or State');
    expect(() => openManagedRows([CONFLICT_HEADING, '', '| # | Code | Class | State |', '|---|---|---|---|', ''].join('\n'))).toThrow('no rows');
    expect(() => openManagedRows(synthetic('Open').replace('| 7 | Some keyword path |', '| 7 | Some | keyword path |'))).toThrow('5 cells, not 4');
  });
});

/** A shadow status that passes every criterion on 2026-12-01 (test/helpers/swap-ready-status.ts), for epoch `epoch`. */
function readyStatus(epoch: string, started: string): ShadowStatus {
  return { ...readinessReadyFor(), epoch_id: epoch, epoch_started_at: started };
}

interface Trace extends Run { events: string[]; handed: ShadowStatus[] }
interface TraceHooks {
  /** The status the n-th status read returns (default: READY on the current epoch). */
  status?: (n: number, epoch: string) => ShadowStatus;
  /** Runs inside the n-th status read, before it returns. */
  duringStatus?: (n: number) => Promise<unknown>;
  /** Runs right after the m-th storage-mode query returns, with a setter for the epoch the files name. */
  afterMode?: (m: number, setEpoch: (id: string) => void) => void;
  /** The environment the command reads (default: none; GBRAIN_SWAP_MANAGED=1 lets a managed brain plan). */
  env?: Record<string, string>;
}

/** The real plan command on a brain whose shadow is READY on epoch e1, recording the order of its reads: `mode` (the
 * brain's own storage-mode query, through the engine's executeRaw), `status` (a shadow status read) and `epoch` (the
 * epoch-file re-check). `handed` is every status document the plan was given, in order. */
async function tracedPlan(engine: BrainEngine, hooks: TraceHooks = {}): Promise<Trace> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  let modes = 0;
  let epoch = 'e1';
  const events: string[] = [];
  const handed: ShadowStatus[] = [];
  const wrapped = Object.assign(Object.create(engine), {
    disconnect: async () => undefined,
    executeRaw: async (...args: Parameters<BrainEngine['executeRaw']>) => {
      const rows = await engine.executeRaw(...args);
      if (/FROM persistence_brain\b/.test(String(args[0]))) { events.push('mode'); hooks.afterMode?.(++modes, (id) => { epoch = id; }); }
      return rows;
    },
  }) as BrainEngine;
  const code = await runEngineSwap(['--to', 'rust', '--plan', '--json'], {
    openEngine: async () => wrapped,
    readShadowStatus: async () => {
      const n = ++statusReads;
      events.push('status');
      await hooks.duringStatus?.(n);
      const doc = hooks.status ? hooks.status(n, epoch) : readyStatus(epoch, epoch === 'e1' ? '2026-11-10T00:00:00Z' : '2026-12-01T00:00:00Z');
      handed.push(doc);
      return doc;
    },
    readEpochId: () => { events.push('epoch'); return epoch; },
    readGapEvidence: noSeedGaps,
    resolveBrain: () => 'host', env: hooks.env ?? {}, home: '', now: new Date('2026-12-01T00:00:00Z'),
    out: t => { stdout += t; },
    writeError: (e, o) => {
      const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false });
      error = (o.json ? r.stdout : r.stderr) ?? r.stdout ?? r.stderr ?? '';
      return r.exitCode;
    },
  });
  return { code, stdout, error, statusReads, events, handed };
}

/** What the plan did after its last storage-mode query: only reads that cannot wait (the epoch-file re-check). */
const afterLastMode = (events: string[]): string[] => events.slice(events.lastIndexOf('mode') + 1);

async function managedNow(engine: BrainEngine): Promise<boolean> {
  const rows = await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1');
  return rows[0]?.enabled === true;
}

/** Every persistence row the swap could touch, as text, so "nothing was written" is checked, not assumed. */
async function persistenceSnapshot(engine: BrainEngine): Promise<string> {
  const rows = await engine.executeRaw<{ t: string }>(
    `SELECT (SELECT to_jsonb(b)::text FROM persistence_brain b WHERE singleton=1) AS t
     UNION ALL SELECT count(*)::text FROM persistence_worktree_refreshes`);
  return rows.map(r => r.t).join('|');
}

const CLAIMED = 'work-example';
const WORKTREE = '00000000-0000-4000-8000-0000000c1a11';

/** A source a writer claims at its current incarnation, on a brain whose managed mode is off (the claim classic sync refuses). */
async function claimSource(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('${CLAIMED}', '${CLAIMED}') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WORKTREE}') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id)
    SELECT id, incarnation, '${WORKTREE}' FROM sources WHERE id='${CLAIMED}' ON CONFLICT (source_id) DO NOTHING`);
}

async function unclaimSource(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id='${CLAIMED}'`);
  await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id='${WORKTREE}'`);
  await engine.executeRaw(`DELETE FROM sources WHERE id='${CLAIMED}'`);
}

interface Resumed { code: number; doc: Record<string, any> | null; stdout: string; started: boolean; after: Record<string, any> | null }

/**
 * `gbrain engine swap --to rust --resume` (plus `extra`) on `engine`, with a run record in `state` under a fresh GBRAIN_HOME.
 * The run itself is never reached: the first state it would start throws, and `started` says whether it did.
 */
async function resumeRecorded(engine: BrainEngine, record: Record<string, unknown>, extra: string[] = [], env: Record<string, string> = {}, argv?: string[]): Promise<Resumed> {
  const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-resume-'));
  const config = { engine: 'pglite' as const, database_path: join(gh, 'brain.pglite') };
  mkdirSync(join(gh, '.gbrain'), { recursive: true });
  writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify(config));
  let error = '';
  let stdout = '';
  let started = false;
  let recordPath = '';
  try {
    const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
      recordPath = swapRecordPath(shadowBrainKey(toEngineConfig(config as never))!);
      mkdirSync(dirname(recordPath), { recursive: true });
      writeFileSync(recordPath, JSON.stringify({ version: SWAP_RECORD_VERSION, plan_hash: 'abcd1234abcd1234', policy_hash: 'p', brain: { key: 'k', engine: 'pglite', database_path: config.database_path }, rust_store: '', shadow_dir: '', started_at: '2026-11-22T00:00:00Z', updated_at: '2026-11-22T00:00:00Z', error: null, ...record }));
      return runEngineSwap(argv ?? ['--to', 'rust', '--resume', ...extra, '--json'], {
        openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
        readShadowStatus: async () => null, resolveBrain: () => 'host', env, home: '', now: new Date('2026-11-22T00:00:00Z'),
        run: { brainInUse: () => false, beforeState: () => { started = true; throw new Error('the run started'); }, addonCheck: async () => null },
        out: t => { stdout += t; },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      });
    });
    const after = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, any> : null;
    return { code, doc: error ? JSON.parse(error) : null, stdout, started, after };
  } finally {
    rmSync(gh, { recursive: true, force: true });
  }
}

for (const kind of testBackends()) {
describe(`engine swap refuses a managed brain unless this build's Rust can hold it and the managed-swap switch is on (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.unsetConfig('engine.swap.managed');
  });

  const ON = { GBRAIN_SWAP_MANAGED: '1' };

  /** Runs `body` as a build whose Rust engine does not serve managed_persistence (the table entry the lift removed, put back). */
  async function withoutManagedMode<T>(body: () => Promise<T>): Promise<T> {
    HELD_FOR_CALLERS.managed_persistence = ['a build that does not serve managed mode (test)'];
    try { return await body(); } finally { delete HELD_FOR_CALLERS.managed_persistence; }
  }

  test('on a build that does not serve managed mode, a managed brain is refused with managed_storage even with the switch on, before any criterion is read, and nothing is written', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await withoutManagedMode(() => swapPlan(engine, true, ON));
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.statusReads).toBe(0);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('managed_storage');
    expect(env.class).toBe('consent');
    expect(env.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
    expect(env.fix.next).toBe('ask_user');
    expect(env.fix.verify.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    expect(String(env.fix.user_message)).toContain('managed storage');
    expect(String(env.fix.user_message)).toContain("the Rust engine of this build cannot hold a managed brain");
    expect(String(env.detail)).toContain('The current engine keeps authority; nothing was written.');
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  // The plan waits up to a minute for settled shadow status after its first storage-mode check. Managed storage turned
  // on during that wait must still refuse: the 2-day minimum is never granted from the check made before the wait.
  test('managed storage turned on during the settled-status wait is refused with managed_storage', async () => {
    const run = await swapPlan(engine, true, {}, () => engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
    expect(run.statusReads).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.code).toBe(3);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('managed_storage');
  });

  test('the human-readable refusal names managed storage and the guide', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const run = await withoutManagedMode(() => swapPlan(engine, false, ON));
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage, which this build of the Rust engine does not support.');
    expect(run.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
  });

  for (const [label, env, config] of [
    ['unset', {}, null],
    ['GBRAIN_SWAP_MANAGED=0', { GBRAIN_SWAP_MANAGED: '0' }, null],
    ['config engine.swap.managed false', {}, 'false'],
  ] as const) {
    test(`with the managed-swap switch off (${label}), a managed brain is refused with managed_storage before any criterion is read, and nothing is written`, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      if (config !== null) await engine.setConfig('engine.swap.managed', config);
      const before = await persistenceSnapshot(engine);
      const run = await swapPlan(engine, true, { ...env });
      expect(run.code).toBe(3);
      expect(run.stdout).toBe('');
      expect(run.statusReads).toBe(0);
      const doc = JSON.parse(run.error);
      expect(doc.code).toBe('engine_swap_refused');
      expect(doc.reason).toBe('managed_storage');
      expect(doc.class).toBe('consent');
      expect(doc.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
      expect(doc.fix.next).toBe('ask_user');
      expect(doc.fix.verify.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
      expect(String(doc.why)).toContain('so the swap does not carry managed mode');
      expect(String(doc.fix.user_message)).toContain('engine.swap.managed');
      expect(String(doc.fix.user_message)).toContain('GBRAIN_SWAP_MANAGED=1');
      expect(String(doc.fix.user_message)).not.toContain('cannot hold a managed brain');
      expect(String(doc.detail)).toContain('The current engine keeps authority; nothing was written.');
      expect(await persistenceSnapshot(engine)).toBe(before);
      const text = await swapPlan(engine, false, { ...env });
      expect(text.code).toBe(3);
      expect(text.stdout).toBe('');
      expect(text.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage, and the managed-swap switch is off, so the swap does not carry managed mode to the Rust engine.');
      expect(text.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
    });
  }

  for (const [label, env, config] of [
    ['GBRAIN_SWAP_MANAGED=1', ON, null],
    ['config engine.swap.managed true', {}, 'true'],
  ] as const) {
    test(`with the managed-swap switch on (${label}) and a build that serves managed mode, a managed brain gets its plan with its known losses`, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      if (config !== null) await engine.setConfig('engine.swap.managed', config);
      const before = await persistenceSnapshot(engine);
      const run = await swapPlan(engine, true, { ...env });
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
      expect(run.statusReads).toBe(1);
      expect(JSON.parse(run.stdout).from).toBe(kind);
      // RUST_ENGINE.md conflict rows 61a, 64 and 74 are closed; row 74a (the managed connector sync of every kind but GitHub) is the one open loss.
      expectNamedLosses(JSON.parse(run.stdout).managed_known_losses);
      const text = await swapPlan(engine, false, { ...env });
      expect(text.code).toBe(0);
      expectKnownLossLines(text.stdout);
      expect(await persistenceSnapshot(engine)).toBe(before);
    });
  }

  test('the plan builder the run and --resume call refuses a managed brain with the switch off, whatever reaches it', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let reads = 0;
    await expect(planEngineSwap(engine, { readShadowStatus: async () => { reads++; return null; } })).rejects.toMatchObject({ code: 'engine_swap_refused', reason: 'managed_storage' });
    expect(reads).toBe(0);
    expect((await planEngineSwap(engine, { readShadowStatus: async () => { reads++; return null; }, managedSwapEnv: '1' })).from).toBe(kind);
  });

  test('an unmanaged brain still gets its plan, with the switch off or on', async () => {
    expect((await swapPlan(engine, true, ON)).code).toBe(0);
    const run = await swapPlan(engine);
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
    expect('managed_known_losses' in JSON.parse(run.stdout)).toBe(false);
    expect((await swapPlan(engine, false)).stdout).not.toContain('known loss');
  });

  test('GBRAIN_SWAP_MANAGED wins over the stored config both ways, and the refusal names the source that decided', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engine.setConfig('engine.swap.managed', 'true');
    const off = await swapPlan(engine, true, { GBRAIN_SWAP_MANAGED: '0' });
    expect(off.code).toBe(3);
    expect(JSON.parse(off.error).reason).toBe('managed_storage');
    expect(String(JSON.parse(off.error).detail)).toContain('GBRAIN_SWAP_MANAGED is set and is not on');
    await engine.setConfig('engine.swap.managed', 'false');
    const on = await swapPlan(engine, true, ON);
    expect(on.code).toBe(0);
    expectNamedLosses(JSON.parse(on.stdout).managed_known_losses);
    const stored = await swapPlan(engine, true, {});
    expect(String(JSON.parse(stored.error).detail)).toContain('the stored config engine.swap.managed is not on');
    await engine.unsetConfig('engine.swap.managed');
    const unset = await swapPlan(engine, true, {});
    expect(String(JSON.parse(unset.error).detail)).toContain('neither GBRAIN_SWAP_MANAGED nor config engine.swap.managed is set');
  });

  test('an empty GBRAIN_SWAP_MANAGED is set and reads as off: it does not fall back to a stored true', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engine.setConfig('engine.swap.managed', 'true');
    const run = await swapPlan(engine, true, { GBRAIN_SWAP_MANAGED: '' });
    expect(run.code).toBe(3);
    expect(run.statusReads).toBe(0);
    expect(JSON.parse(run.error).reason).toBe('managed_storage');
    expect((await swapPlan(engine, true, {})).code).toBe(0);
  });

  test('the plan hash binds managed mode: the same brain managed has a different hash, so an unmanaged preview cannot approve a managed run', async () => {
    const unmanaged = JSON.parse((await swapPlan(engine, true, ON)).stdout);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const managed = JSON.parse((await swapPlan(engine, true, ON)).stdout);
    expect(managed.managed_known_losses).toBeDefined();
    expect(managed.plan_hash).not.toBe(unmanaged.plan_hash);
    // Nothing else moved between the two reads: an unmanaged plan's hash is stable.
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    expect(JSON.parse((await swapPlan(engine, true, ON)).stdout).plan_hash).toBe(unmanaged.plan_hash);
  });

  test('the managed-mode tables a swap must carry are every persistence table of the schema except the graduation custody row', async () => {
    const rows = await engine.executeRaw<{ relname: string }>(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r','p') AND c.relname LIKE 'persistence\\_%' ORDER BY c.relname`);
    const schema = rows.map(r => r.relname).filter(name => name !== 'persistence_graduation');
    expect(schema.length).toBeGreaterThan(2);
    expect([...MANAGED_MODE_RELATIONS].sort()).toEqual(schema);
  });

  test('--resume refused on a managed brain names the recorded run, its state and the live fence, and how to finish it', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a1';
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-managed-resume-'));
    const config = { engine: 'pglite' as const, database_path: join(gh, 'brain.pglite') };
    mkdirSync(join(gh, '.gbrain'), { recursive: true });
    writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify(config));
    try {
      // The message follows the live fence, not the recorded state: the fence commits before the record advances, so a
      // run recorded at `fenced` can have no fence and one recorded at `checkpointed` can have it up.
      for (const [state, fenced] of [['fenced', false], ['checkpointed', true]] as const) {
        if (fenced) {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
          await withGraduationRun(engine, RUN_ID, async tx => { await tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); });
        }
        let error = '';
        const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
          const recordPath = swapRecordPath(shadowBrainKey(toEngineConfig(config as never))!);
          mkdirSync(dirname(recordPath), { recursive: true });
          writeFileSync(recordPath, JSON.stringify({ version: SWAP_RECORD_VERSION, run_id: RUN_ID, plan_hash: 'abcd1234abcd1234', policy_hash: 'p', brain: { key: 'k', engine: 'pglite', database_path: config.database_path }, rust_store: '', shadow_dir: '', state, started_at: '2026-11-22T00:00:00Z', updated_at: '2026-11-22T00:00:00Z', error: null }));
          return runEngineSwap(['--to', 'rust', '--resume', '--json'], {
            openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
            readShadowStatus: async () => null, resolveBrain: () => 'host', env: {}, home: '', now: new Date('2026-11-22T00:00:00Z'),
            run: { brainInUse: () => false },
            out: () => undefined,
            writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
          });
        });
        expect(code).toBe(3);
        const doc = JSON.parse(error);
        expect(doc.reason).toBe('managed_storage');
        expect(doc.message).toContain('The resume is refused');
        expect(String(doc.why)).toContain(RUN_ID);
        expect(String(doc.why)).toContain(`stopped at ${state}`);
        expect(String(doc.message)).toContain(fenced ? 'with the write fence up' : 'the write fence is not up');
        expect(doc.fix.requires_exclusive).toBe(fenced);
        // A bare `--resume` would only repeat this refusal, so the fix asks the user and names no command to rerun.
        expect(doc.fix.argv).toBeUndefined();
        expect(String(doc.fix.user_message)).toContain(fenced ? 'the fence also refuses the write that would turn managed storage off' : 'Which do you want?');
        expect(String(doc.fix.user_message)).not.toContain('GBRAIN_SWAP_MANAGED=1');
        expect(String(doc.fix.user_message)).not.toContain('Nothing changed');
      }
    } finally {
      await dropGraduationFence(engine);
      await engine.executeRaw('DELETE FROM persistence_graduation');
      rmSync(gh, { recursive: true, force: true });
    }
  });

  test('a source a writer claims while managed storage is off makes the brain managed for the swap: the plan refuses without the switch and names the claim, the claim stays and classic sync still refuses the source', async () => {
    await claimSource(engine);
    try {
      expect(await engine.isSourceClaimed(CLAIMED)).toBe(true);
      const refused = await swapPlan(engine);
      expect(refused.code).toBe(3);
      expect(refused.statusReads).toBe(0);
      const env = JSON.parse(refused.error);
      expect(env.reason).toBe('managed_storage');
      expect(String(env.why)).toContain(`a writer claims source(s) ${CLAIMED}`);
      expect(String(env.why)).toContain('persistence_brain.enabled is false');
      // With the switch on, the plan names the managed losses, so its hash approves a managed run: the run then asks whether
      // the Rust seed plan copies the managed-mode tables (persistence_source_bindings among them) before any write.
      const planned = await swapPlan(engine, true, ON);
      expect(planned.code).toBe(0);
      expectNamedLosses(JSON.parse(planned.stdout).managed_known_losses);
      expect(await engine.isSourceClaimed(CLAIMED)).toBe(true);
      const sync = await resolveSyncPersistenceMode(engine, { sourceId: CLAIMED } as never).then(() => null, (e: unknown) => e);
      expect((sync as OperationError).code).toBe('writer_coordinator_required');
    } finally {
      await unclaimSource(engine);
    }
  });

  test('--resume of a run whose write fence is not up reads the plan again: a plan that is not ready refuses before the run starts, and the record does not move', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a2';
    for (const state of ['planned', 'checkpointed'] as const) {
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state, managed: false });
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.code).toBe('engine_swap_refused');
      expect(r.doc!.reason).toBe('no_shadow');
      expect(String(r.doc!.message)).toContain('NOT READY');
    }
  });

  test('--resume of a checkpointed run whose write fence is up on only some tables reads the plan again: an OAuth client added on an unfenced table since the stop refuses the resume', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a5';
    try {
      await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
      await engine.executeRaw('DROP TRIGGER gbrain_graduation_fence ON oauth_clients');
      expect((await graduationFenceStatus(engine)).unfenced).toEqual(['oauth_clients']);
      // A sign-in app registers while the run is stopped: the swap floor refuses a brain with remote callers.
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method,
        client_id_issued_at) VALUES ('app-example', 'x', 'app-example', '{}', '{client_credentials}', 'read', 'client_secret_post', 0)`);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'checkpointed', managed: false });
      expect(r.started).toBe(false);
      expect(r.code).not.toBe(0);
      expect(r.doc!.code).toBe('engine_swap_refused');
      expect(r.doc!.reason).toBe('remote_access_unserved');
    } finally {
      // The fence first: with it up the delete is refused, and the client would stay for every later test.
      await dropGraduationFence(engine);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = 'app-example'`);
      await engine.executeRaw('DELETE FROM persistence_graduation');
    }
  });

  test('--resume refused on a managed brain whose write fence is up on only some tables says those tables refuse writes, never that the brain takes writes', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a3';
    try {
      await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
      await withGraduationRun(engine, RUN_ID, async tx => { await tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); });
      await engine.executeRaw('DROP TRIGGER gbrain_graduation_fence ON config');
      const status = await graduationFenceStatus(engine);
      expect(status.unfenced).toEqual(['config']);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'checkpointed', managed: true });
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.reason).toBe('managed_storage');
      expect(String(r.doc!.message)).toContain(`with the write fence up on ${status.fenced} of ${status.tables} tables`);
      expect(String(r.doc!.message)).not.toContain('takes writes');
      expect(r.doc!.fix.requires_exclusive).toBe(true);
      expect(String(r.doc!.fix.user_message)).toContain('the fence also refuses the write that would turn managed storage off');
    } finally {
      await dropGraduationFence(engine);
      await engine.executeRaw('DELETE FROM persistence_graduation');
    }
  });

  // A refused approval changes nothing: the record says managed only once the checks that apply to the resume pass.
  test('a --resume --expect <managed plan> that a plan check refuses leaves the record unapproved: managed stays false and no managed approval is written', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const hash = JSON.parse((await swapPlan(engine, true, ON)).stdout).plan_hash as string;
    const r = await resumeRecorded(engine, { run_id: '00000000-0000-4000-8000-00000000e5b1', state: 'planned', managed: false }, ['--expect', hash], ON);
    expect(r.started).toBe(false);
    expect(r.code).toBe(3);
    expect(r.doc!.reason).toBe('no_shadow');
    expect(r.after!.managed).toBe(false);
    expect(r.after!.managed_approval).toBeUndefined();
    expect(r.after!.updated_at).toBe('2026-11-22T00:00:00Z');
  });

  // An approval binds the managed plan it read. A run approved for another managed plan (other losses) asks again, so a
  // bare --resume never carries an old approval over to losses the user has not read.
  test('a bare --resume of a run approved for another managed plan asks to approve the current one, and the record does not move', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const hash = JSON.parse((await swapPlan(engine, true, ON)).stdout).plan_hash as string;
    const old = [
      { managed: true, plan_hash: 'abcd1234abcd1234' },
      { managed: true, plan_hash: hash, managed_approval: { plan_hash: 'abcd1234abcd1234', losses_digest: '0000000000000000', at: '2026-11-21T00:00:00Z' } },
    ];
    for (const record of old) {
      const r = await resumeRecorded(engine, { run_id: '00000000-0000-4000-8000-00000000e5b2', state: 'planned', ...record }, [], ON);
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.reason).toBe('managed_storage');
      expect(r.doc!.fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--resume', '--expect', hash, '--json']);
      expect(String(r.doc!.why)).toContain('abcd1234abcd1234');
      expect(r.after!.managed_approval).toEqual((record as { managed_approval?: unknown }).managed_approval);
      // Only a record with a losses digest can say the losses changed. A record an earlier build wrote has no digest:
      // the plan hash also binds readiness, routes and policy, so it says only that the plan hash changed.
      const legacy = (record as { managed_approval?: unknown }).managed_approval === undefined;
      for (const text of [String(r.doc!.why), String(r.doc!.fix.user_message)]) {
        if (legacy) {
          expect(text).toContain('plan hash changed');
          expect(text).toContain('does not say which managed losses were approved');
          expect(text).not.toContain('losses have changed');
          expect(text).not.toContain('loses on the Rust engine has changed');
        } else {
          expect(text).not.toContain('plan hash changed');
        }
      }
      if (!legacy) {
        expect(String(r.doc!.why)).toContain('what a managed brain loses on the Rust engine has changed');
        expect(String(r.doc!.fix.user_message)).toContain('the managed losses have changed');
      }
    }
    // A run started on the current managed plan is not asked again: the resume reads the plan and its checks decide.
    const current = await resumeRecorded(engine, { run_id: '00000000-0000-4000-8000-00000000e5b3', state: 'planned', managed: true, plan_hash: hash }, [], ON);
    expect(current.doc!.reason).toBe('no_shadow');
  });

  // The approval binds the losses, not the plan hash: a run approved for a plan whose hash differs (readiness, routes or
  // policy moved) but that named the same losses is not asked again, and the record keeps the approval it has.
  test('a bare --resume of a run approved for a managed plan with the same losses digest and another plan hash is not asked again, and the approval stays as recorded', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const plan = JSON.parse((await swapPlan(engine, true, ON)).stdout) as { plan_hash: string; managed_known_losses: string[] };
    expect(plan.managed_known_losses.length).toBeGreaterThan(0);
    const approval = { plan_hash: 'abcd1234abcd1234', losses_digest: managedLossesDigest(plan.managed_known_losses), at: '2026-11-21T00:00:00Z' };
    expect(approval.plan_hash).not.toBe(plan.plan_hash);
    const r = await resumeRecorded(engine, { run_id: '00000000-0000-4000-8000-00000000e5b4', state: 'planned', managed: true, plan_hash: 'abcd1234abcd1234', managed_approval: approval }, [], ON);
    expect(r.started).toBe(false);
    expect(r.doc!.reason).toBe('no_shadow');
    expect(r.after!.managed).toBe(true);
    expect(r.after!.managed_approval).toEqual(approval);
    expect(r.after!.updated_at).toBe('2026-11-22T00:00:00Z');
  });

  test('a run started on a managed plan records the full approval: that plan hash, the digest of its losses in order, and the start time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-swap-start-'));
    try {
      const deps = { recordPath: join(dir, 'run.json'), primary: { kind: 'pglite' }, config: { database_path: join(dir, 'brain.pglite') }, brainKey: 'k',
        rustStore: join(dir, 'store'), shadowDir: dir, now: () => new Date('2026-11-22T00:00:00Z') } as unknown as SwapRunDeps;
      const losses = ['loss one', 'loss two'];
      const record = startRecord(deps, 'feed1234feed1234', 'policyhash', true, undefined, losses);
      const written = JSON.parse(readFileSync(deps.recordPath, 'utf8'));
      for (const r of [record, written]) {
        expect(r.managed).toBe(true);
        expect(r.managed_approval).toEqual({ plan_hash: 'feed1234feed1234', losses_digest: managedLossesDigest(losses), at: '2026-11-22T00:00:00.000Z' });
      }
      expect(managedLossesDigest(losses)).not.toBe(managedLossesDigest([...losses].reverse()));
      rmSync(deps.recordPath);
      const unmanaged = startRecord(deps, 'feed1234feed1234', 'policyhash', false, undefined, losses);
      expect('managed_approval' in unmanaged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--status shows the managed plan a run was approved for, and a run with no managed approval shows no approval line', async () => {
    const approval = { plan_hash: 'feed1234feed1234', losses_digest: '0123456789abcdef', at: '2026-11-21T00:00:00Z' };
    const shown = await resumeRecorded(engine, { run_id: '00000000-0000-4000-8000-00000000e5b5', state: 'planned', managed: true, managed_approval: approval }, [], {}, ['--status']);
    expect(shown.code).toBe(0);
    expect(shown.stdout.split('\n')).toContain('  approved for the managed plan feed1234feed1234 at 2026-11-21T00:00:00Z');
    const plain = await resumeRecorded(engine, { run_id: '00000000-0000-4000-8000-00000000e5b6', state: 'planned', managed: false }, [], {}, ['--status']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).not.toContain('approved for the managed plan');
  });

  test('--resume of a run that already succeeded is refused with nothing to resume, on an unmanaged brain and on a managed one', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a4';
    for (const managed of [false, true]) {
      await engine.executeRaw(`UPDATE persistence_brain SET enabled=${managed} WHERE singleton=1`);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'succeeded', managed });
      expect(r.code).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.doc!.code).toBe('invalid_params');
      expect(String(r.doc!.message)).toContain('already succeeded; there is nothing to resume');
      expect(r.doc!.fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    }
  });

  // The order is the guarantee: after the last storage-mode query the plan makes only the epoch-file re-check, which
  // cannot wait (it returns a value, not a promise), and then judges. Nothing can turn managed storage on in between.
  test('a READY shadow on a stable epoch gives a READY plan; after the last storage-mode check only the epoch file is read', async () => {
    const run = await tracedPlan(engine);
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).verdict).toBe('READY');
    expect(run.events).toEqual(['mode', 'status', 'mode', 'epoch']);
    expect(afterLastMode(run.events)).toEqual(['epoch']);
  });

  // The status (a file) and the storage mode (a row) share no snapshot. A new candidate that opens an epoch during the
  // last storage-mode check must refuse, retryably: a plan judged on the earlier epoch would say READY on stale evidence.
  test('an epoch that opens during the last storage-mode check refuses evidence_epoch_changed, never READY on the old epoch', async () => {
    const before = await persistenceSnapshot(engine);
    const run = await tracedPlan(engine, { afterMode: (m, setEpoch) => { if (m >= 2) setEpoch('e2'); } });
    expect(run.stdout).toBe('');
    expect(run.code).toBe(1);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('evidence_epoch_changed');
    expect(env.class).toBe('retryable');
    expect(env.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#evidence_epoch_changed');
    expect(env.fix.next).toBe('run');
    expect(env.fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    expect(String(env.detail)).toContain('epoch before: e1; epoch after: e2');
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  // Managed storage is not an epoch input, so an epoch re-check cannot see it turn on. Any read the plan awaits after its
  // first status read is a moment another connection can turn it on in; each one flips it here. A flip that lands before
  // the verdict must refuse managed_storage, and no awaited read may follow the last storage-mode check.
  test('managed storage turned on during any read after the first status read refuses managed_storage, never READY', async () => {
    const run = await tracedPlan(engine, { duringStatus: (n) => n >= 2 ? engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1') : Promise.resolve() });
    if (await managedNow(engine)) {
      expect(run.stdout).toBe('');
      expect(run.code).toBe(3);
      expect(JSON.parse(run.error).reason).toBe('managed_storage');
    }
    expect(afterLastMode(run.events)).toEqual(['epoch']);
  });

  // The plan judges the newest status it read: a privacy divergence in a later same-epoch read is never dropped for an
  // earlier clean one.
  test('the plan never judges an older status than one it read: a same-epoch privacy divergence it saw is not READY', async () => {
    const run = await tracedPlan(engine, { status: (n, epoch) => ({ ...readyStatus(epoch, '2026-11-10T00:00:00Z'), privacy_diverged: n >= 2 ? 1 : 0 }) });
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    const verdict = JSON.parse(run.stdout).verdict;
    if (run.handed.at(-1)!.privacy_diverged! > 0) expect(verdict).not.toBe('READY');
    else expect(verdict).toBe('READY');
    expect(run.statusReads).toBe(1);
  });

  // The swap lets a managed brain plan when this build's Rust holds managed storage and the switch is on. The 2-day
  // override of criterion 1 is for a brain without managed storage only, so the same shadow reads differently on each.
  test('a managed brain gets no 2-day override: a 2.5-day shadow passes criterion 1 without managed storage and fails it on a managed brain', async () => {
    const twoAndAHalfDays = (_n: number, epoch: string): ShadowStatus => readyStatus(epoch, '2026-11-28T12:00:00Z');
    const criterion1 = (run: Trace): { state: string; detail: string; lines: string[] } => JSON.parse(run.stdout).criteria.find((c: { n: number }) => c.n === 1);

    const unmanaged = await tracedPlan(engine, { env: ON, status: twoAndAHalfDays });
    expect(unmanaged.error).toBe('');
    expect(unmanaged.code).toBe(0);
    expect(JSON.parse(unmanaged.stdout).policy.override).toMatchObject({ id: 'c1-dec1-swap', applies: true, why: null });
    expect(criterion1(unmanaged).state).toBe('pass');
    expect(criterion1(unmanaged).lines).toEqual(['minimum in force: 2 days, from override c1-dec1-swap until 2026-12-14T08:00:00.000Z']);

    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const managed = await tracedPlan(engine, { env: ON, status: twoAndAHalfDays });
    expect(managed.error).toBe('');
    expect(managed.code).toBe(0);
    const plan = JSON.parse(managed.stdout);
    expect(plan.managed_known_losses).toBeDefined();
    expect(plan.policy.override).toMatchObject({ id: 'c1-dec1-swap', applies: false, why: 'managed' });
    expect(plan.policy.text).toContain('does not apply: this brain uses managed storage');
    expect(plan.policy.text).toContain('minimum shadow duration 14 days');
    expect(criterion1(managed).state).toBe('fail');
    expect(criterion1(managed).detail).toContain('2.5 of 14 days in the epoch');
    expect(criterion1(managed).lines).toEqual(['minimum in force: 14 days, the default (override c1-dec1-swap does not apply: this brain uses managed storage)']);
    expect(plan.verdict).toBe('NOT READY');
    // The two plans differ in their hash: an approval of the unmanaged plan cannot carry the override to a managed brain.
    expect(plan.plan_hash).not.toBe(JSON.parse(unmanaged.stdout).plan_hash);
  });
});
}
