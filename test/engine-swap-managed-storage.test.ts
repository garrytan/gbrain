/**
 * The engine swap refuses a managed brain only where this build's Rust destination cannot hold it
 * (docs/guides/engine-swap.md#managed_storage).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain from a swap the Rust engine cannot finish: a build whose
 * Rust engine does not serve managed_persistence would fail the cutover after the write fence is up. This build's Rust
 * engine serves managed mode on a single host (lane LM slice 2), so a managed brain gets its plan like any other; managed
 * mode on a multi-user Rust store waits for the multi-user branch (slice 3). (2) Fails when, on a build that holds
 * managed_persistence back, `gbrain engine swap --to rust --plan` shows a plan, reads a readiness criterion or writes
 * anything for a brain whose `persistence_brain.enabled` is true, when the refusal loses its reason, exit code, next step
 * or guide anchor, or when a managed brain on a build that serves managed mode is refused; when that managed plan names
 * any Rust known loss other than row 74a, the managed connector sync of every kind but GitHub (rows 61a, 64 and 74 are
 * closed, so `managed_known_losses` names row 74a only and the text plan has one "known loss" line, never "no loss") or
 * an unmanaged plan carries the field; and when `MANAGED_RUST_LOSSES` and the open managed-mode
 * rows of the RUST_ENGINE.md conflict table disagree (the table is read by its `#`, `Class` and `State` headers; a
 * synthetic table proves the check sees an open row and a mismatch). (3) No existing test sets
 * managed storage on a swap. (4) No seam: a real PGLite brain (Postgres too when DATABASE_URL is set) and the real
 * command; only the shadow status reader is injected, to prove it is never called, and the build that does not serve
 * managed mode is the real HELD_FOR_CALLERS table with the entry the lift removed put back for the test.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { MANAGED_RUST_LOSSES } from '../src/core/engine-swap/plan.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { HELD_FOR_CALLERS } from '../src/core/rust-engine/store-capabilities.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

interface Run { code: number; stdout: string; error: string; statusReads: number }

async function swapPlan(engine: BrainEngine, json = true, env: Record<string, string> = {}): Promise<Run> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  const code = await runEngineSwap(['--to', 'rust', '--plan', ...(json ? ['--json'] : [])], {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    readShadowStatus: async () => { statusReads++; return null; }, resolveBrain: () => 'host',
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

describe('the managed known losses match the open managed-mode rows of the conflict table', () => {
  const synthetic = (state: string) => [CONFLICT_HEADING, '', 'Intro.', '', '| # | Code | Class | State |', '|---|---|---|---|',
    '| 7 | Some keyword path | Resource use | Open |', '', 'A paragraph between rows; the table goes on.', '',
    `| 9 | A managed write | Named stop, managed mode only: a raw read | ${state} |`,
    '| 10 | Another write | Was a known loss, managed mode only | Closed on a branch. |', '', 'Measured:', '',
    '| Member | p50 | Meets |', '|---|---|---|', '| a managed mode only read | 1 ms | Open |', '', '## Next section', '',
    '| 11 | After the section | Named stop, managed mode only | Open |'].join('\n');

  test('RUST_ENGINE.md has one open managed-mode row, row 74a, and MANAGED_RUST_LOSSES names it', () => {
    const doc = readFileSync(new URL('../docs/designs/RUST_ENGINE.md', import.meta.url), 'utf8');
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

/** Every persistence row the swap could touch, as text, so "nothing was written" is checked, not assumed. */
async function persistenceSnapshot(engine: BrainEngine): Promise<string> {
  const rows = await engine.executeRaw<{ t: string }>(
    `SELECT (SELECT to_jsonb(b)::text FROM persistence_brain b WHERE singleton=1) AS t
     UNION ALL SELECT count(*)::text FROM persistence_worktree_refreshes`);
  return rows.map(r => r.t).join('|');
}

for (const kind of testBackends()) {
describe(`engine swap refuses a managed brain only where this build's Rust cannot hold it (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  });

  /** Runs `body` as a build whose Rust engine does not serve managed_persistence (the table entry the lift removed, put back). */
  async function withoutManagedMode<T>(body: () => Promise<T>): Promise<T> {
    HELD_FOR_CALLERS.managed_persistence = ['a build that does not serve managed mode (test)'];
    try { return await body(); } finally { delete HELD_FOR_CALLERS.managed_persistence; }
  }

  test('on a build that does not serve managed mode, a managed brain is refused with managed_storage, before any criterion is read, and nothing is written', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await withoutManagedMode(() => swapPlan(engine));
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

  test('the human-readable refusal names managed storage and the guide', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const run = await withoutManagedMode(() => swapPlan(engine, false));
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage, which this build of the Rust engine does not support.');
    expect(run.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
  });

  test('on a build that serves managed mode, a managed brain gets its plan: the Rust engine holds managed storage on one host', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await swapPlan(engine);
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
    // RUST_ENGINE.md conflict rows 61a, 64 and 74 are closed; row 74a (the managed connector sync of every kind but GitHub) is the one open loss.
    expectNamedLosses(JSON.parse(run.stdout).managed_known_losses);
    const text = await swapPlan(engine, false);
    expect(text.code).toBe(0);
    expectKnownLossLines(text.stdout);
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  test('an unmanaged brain still gets its plan', async () => {
    const run = await swapPlan(engine);
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
    expect('managed_known_losses' in JSON.parse(run.stdout)).toBe(false);
    expect((await swapPlan(engine, false)).stdout).not.toContain('known loss');
  });
});
}
