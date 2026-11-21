/**
 * The Rust arm's pinned case outcomes (test/engine-parity/rust-case-outcomes.tsv): one row per parity case, naming what
 * the Rust arm did with it. A case has exactly one of four outcomes:
 *   equal     it returned the answer PGLite returned;
 *   refused   it ended on a typed refusal of a capability the Rust engine does not serve;
 *   diverged  it returned an answer that differs in exactly the way a test/rust-expected-divergence/ row names;
 *   skipped   the case needs a capability that is not applicable to the Rust arm.
 * The row also records whether the answer was `data` or `empty` (nothing in it but nulls, empty lists and empty text),
 * the members the case declares, and, for a refused case, the members that refused.
 *
 * A Rust parity run fails when any case does something other than its row says, in either direction: a case that
 * turns equal into refused or empty fails, and so does a case that improves (refused into equal) until the pin is
 * regenerated. Two cases that swap places therefore no longer cancel out, as they did under the per-file counts this
 * file used to pin. A case with no row, and a row whose case is gone, fail too.
 *
 * A refusal is accepted only from a member the case declares (`methods`) that the Rust engine does not serve. A case
 * that ends refused on anything else (a setup step such as a raw-SQL seed, or a served member declining an input)
 * never reaches the member it is about, so it is a refused setup in a positive case and fails, unless
 * rust-setup-refusals.tsv names it. That list is edited by hand, never by the regenerate command: it is the fixture
 * debt to burn down, and it fails a run when a listed case no longer ends that way (delete its row).
 *
 * The file-level checks run only when every case of the file reached an outcome, so a `-t` filter or a failed case
 * never trips the stale-row check.
 *
 * Regenerate the pin (one command; it runs every parity file with the Rust arm, one Bun process per file as CI does,
 * and writes the file only when every run passes):
 *   bun test/engine-parity/rust-tally.ts --write
 */
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RUST_CASE_PINS_PATH = join(import.meta.dir, 'rust-case-outcomes.tsv');
export const RUST_SETUP_REFUSALS_PATH = join(import.meta.dir, 'rust-setup-refusals.tsv');
export const RUST_TALLY_REGEN = 'bun test/engine-parity/rust-tally.ts --write';
/** Set by the regenerate command: each finished case appends its row here instead of checking its pin. */
const OUT_ENV = 'GBRAIN_TEST_PARITY_TALLY_OUT';
const HEADER = 'file\tcase\toutcome\tanswer\tmethods\trefusing';
const NONE = '-';

export type CaseOutcome = 'equal' | 'refused' | 'diverged' | 'skipped';
const OUTCOMES: readonly string[] = ['equal', 'refused', 'diverged', 'skipped'];
/** `empty`: the answer holds nothing (a constant empty answer passes as equal on a fresh brain). `-`: no answer. */
export type CaseAnswer = 'data' | 'empty' | typeof NONE;
const ANSWERS: readonly string[] = ['data', 'empty', NONE];

export interface CaseRow {
  file: string;
  name: string;
  outcome: CaseOutcome;
  answer: CaseAnswer;
  /** The members the case declares (`methods`), sorted, comma-joined. */
  methods: string;
  /** The reached members the Rust engine refuses, sorted, comma-joined; `-` unless the case ended refused. */
  refusing: string;
}

/** True when the answer holds nothing: null, undefined, empty text, an empty collection, or one holding only those. */
export function isEmptyAnswer(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true;
  if (Array.isArray(value)) return value.every(isEmptyAnswer);
  if (value instanceof Map) return [...value.values()].every(isEmptyAnswer);
  if (value instanceof Set) return [...value].every(isEmptyAnswer);
  if (ArrayBuffer.isView(value)) return value.byteLength === 0;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.values(value as Record<string, unknown>).every(isEmptyAnswer);
  }
  return false;
}

export function caseKey(file: string, name: string): string { return `${file}\t${name}`; }

function renderRow(row: CaseRow): string {
  for (const cell of [row.file, row.name, row.methods, row.refusing]) {
    if (/[\t\n]/.test(cell)) throw new Error(`[rust arm] ${row.file}: the case name or members ${JSON.stringify(cell)} hold a tab or newline, which the pin cannot store`);
  }
  return [row.file, row.name, row.outcome, row.answer, row.methods === '' ? NONE : row.methods, row.refusing === '' ? NONE : row.refusing].join('\t');
}

export function parsePins(text: string): Map<string, CaseRow> {
  const pins = new Map<string, CaseRow>();
  for (const [i, line] of text.split('\n').slice(1).entries()) {
    if (line.trim() === '') continue;
    const [file, name, outcome, answer, methods, refusing, ...extra] = line.split('\t');
    if (extra.length > 0 || refusing === undefined || !OUTCOMES.includes(outcome!) || !ANSWERS.includes(answer!)) {
      throw new Error(`${RUST_CASE_PINS_PATH}:${i + 2}: not a pin row; run ${RUST_TALLY_REGEN}`);
    }
    const key = caseKey(file!, name!);
    if (pins.has(key)) throw new Error(`${RUST_CASE_PINS_PATH}:${i + 2}: a second row for "${name}" in ${file}`);
    pins.set(key, { file: file!, name: name!, outcome: outcome as CaseOutcome, answer: answer as CaseAnswer, methods: methods!, refusing: refusing });
  }
  return pins;
}

/** Rows sorted by file; the cases of one file keep the order the file registers them in. */
export function renderPins(rows: Iterable<CaseRow>): string {
  const sortedRows = [...rows].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return [HEADER, ...sortedRows.map(renderRow)].join('\n') + '\n';
}

function readPins(): Map<string, CaseRow> {
  try {
    return parsePins(readFileSync(RUST_CASE_PINS_PATH, 'utf8'));
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return new Map();
    throw error;
  }
}

/** One parity file's cases as the Rust arm settles them: each is checked against its pin, or recorded for a regenerate. */
export interface CaseLedger {
  file: string;
  /** null while regenerating: rows are written to `out` instead of being checked. */
  pins: Map<string, CaseRow> | null;
  out: string | undefined;
  seen: Set<string>;
  /** The cases of this file rust-setup-refusals.tsv lets end refused on a setup step, and the ones that did. */
  setupAllowed: Set<string>;
  setupSeen: Set<string>;
}

/** A ledger for `file`, or null for a file outside test/engine-parity/ (doctor-catalog-probes, rust-arm-harness: no pin row). */
export function openLedger(file: string, pins?: Map<string, CaseRow>, env: Record<string, string | undefined> = process.env,
  setupAllowed: ReadonlySet<string> = readSetupRefusals(file)): CaseLedger | null {
  if (file === '') return null;
  const out = env[OUT_ENV] || undefined;
  return { file, pins: out ? null : (pins ?? readPins()), out, seen: new Set(), setupAllowed: new Set(setupAllowed), setupSeen: new Set() };
}

/** The case names rust-setup-refusals.tsv lists for `file`. */
export function readSetupRefusals(file: string, text?: string): Set<string> {
  let body = text;
  if (body === undefined) {
    try {
      body = readFileSync(RUST_SETUP_REFUSALS_PATH, 'utf8');
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return new Set();
      throw error;
    }
  }
  const names = new Set<string>();
  for (const line of body.split('\n').slice(1)) {
    const [rowFile, name] = line.split('\t');
    if (rowFile === file && name !== undefined) names.add(name);
  }
  return names;
}

/** True when the list lets `name` end refused on a setup step; records that it did, for the stale-row check. */
export function allowsSetupRefusal(ledger: CaseLedger, name: string): boolean {
  if (!ledger.setupAllowed.has(name)) return false;
  ledger.setupSeen.add(name);
  return true;
}

const answerWord = (row: Pick<CaseRow, 'outcome' | 'answer'>) => (row.answer === NONE ? row.outcome : `${row.outcome} with ${row.answer}`);

function drift(pin: CaseRow, now: CaseRow): string {
  const was = answerWord(pin);
  const is = answerWord(now);
  const regen = `When the change is intended, run ${RUST_TALLY_REGEN} and commit rust-case-outcomes.tsv.`;
  if (pin.outcome === 'equal' && now.outcome === 'refused') {
    return `was ${was} and now stops on a typed refusal (${now.refusing}). A case that PGLite answers and Rust answered must keep answering. Fix the member. ${regen}`;
  }
  if (pin.outcome === 'equal' && now.answer === 'empty' && pin.answer === 'data') {
    return `was ${was} and now answers with nothing. An equal answer must not decay into an empty one. Fix the member. ${regen}`;
  }
  if (pin.outcome === 'refused' && (now.outcome === 'equal' || now.outcome === 'diverged')) {
    return `was pinned ${was} and now is ${is}: an improvement that is not pinned yet. Pin it so a later regression fails. ${regen}`;
  }
  if (pin.outcome === now.outcome && pin.answer === 'empty' && now.answer === 'data') {
    return `was pinned ${was} and now is ${is}: an improvement that is not pinned yet. Pin it so a later regression fails. ${regen}`;
  }
  const parts = [`was pinned ${was}`, `now is ${is}`];
  if (pin.methods !== now.methods) parts.push(`declares ${now.methods} where the pin has ${pin.methods}`);
  if (pin.refusing !== now.refusing) parts.push(`refuses on ${now.refusing} where the pin has ${pin.refusing}`);
  return `${parts.join(', ')}. ${regen}`;
}

/** Check one settled case against its pin (or record it while regenerating). Throws when it differs or has no row. */
export function settleCase(ledger: CaseLedger, observed: Omit<CaseRow, 'file'>): void {
  const now: CaseRow = { file: ledger.file, ...observed, methods: observed.methods || NONE, refusing: observed.refusing || NONE };
  const key = caseKey(ledger.file, now.name);
  if (ledger.seen.has(key)) throw new Error(`[rust arm] ${ledger.file}: two cases are named "${now.name}"; the case pin names cases by file and name, so rename one`);
  ledger.seen.add(key);
  if (ledger.out !== undefined) {
    appendFileSync(ledger.out, `${renderRow(now)}\n`);
    return;
  }
  const pin = ledger.pins!.get(key);
  if (pin === undefined) throw new Error(`[rust arm] ${ledger.file}: "${now.name}" has no row in test/engine-parity/rust-case-outcomes.tsv; run ${RUST_TALLY_REGEN}`);
  if (pin.outcome !== now.outcome || pin.answer !== now.answer || pin.methods !== now.methods || pin.refusing !== now.refusing) {
    throw new Error(`[rust arm] ${ledger.file}: "${now.name}" ${drift(pin, now)}`);
  }
}

/**
 * After the last case of a file: fail when the pin holds a row for a case the file no longer has. Runs only when every
 * case reached an outcome (`registered` is the number of parity cases the file declared).
 */
export function finishLedger(ledger: CaseLedger, registered: number): void {
  if (ledger.seen.size !== registered) return;
  const fixed = [...ledger.setupAllowed].filter((name) => !ledger.setupSeen.has(name));
  if (fixed.length > 0) {
    throw new Error(`[rust arm] ${ledger.file}: rust-setup-refusals.tsv lists ${fixed.length} case(s) that no longer end refused on a setup step ` +
      `(${fixed.slice(0, 3).map((n) => `"${n}"`).join(', ')}${fixed.length > 3 ? ', ...' : ''}); delete their rows (the file is edited by hand)`);
  }
  if (ledger.pins === null) return;
  const stale = [...ledger.pins.values()].filter((row) => row.file === ledger.file && !ledger.seen.has(caseKey(row.file, row.name)));
  if (stale.length > 0) {
    throw new Error(`[rust arm] ${ledger.file}: rust-case-outcomes.tsv has ${stale.length} row(s) for cases the file no longer has ` +
      `(${stale.slice(0, 3).map((r) => `"${r.name}"`).join(', ')}${stale.length > 3 ? ', ...' : ''}); run ${RUST_TALLY_REGEN}`);
  }
}

async function regenerate(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'rust-tally-'));
  const out = join(dir, 'rows.tsv');
  writeFileSync(out, '');
  try {
    const files = readdirSync(import.meta.dir).filter((f) => f.endsWith('.test.ts')).sort();
    let failed = 0;
    for (const f of files) {
      const proc = Bun.spawn(['bun', 'test', '--timeout=60000', `test/engine-parity/${f}`], {
        cwd: join(import.meta.dir, '..', '..'),
        env: { ...process.env, GBRAIN_TEST_RUST_ARM: '1', [OUT_ENV]: out },
        stdout: 'inherit', stderr: 'inherit',
      });
      if ((await proc.exited) !== 0) { failed++; console.error(`rust-tally: test/engine-parity/${f} failed`); }
    }
    if (failed > 0) {
      console.error(`rust-tally: ${failed} file(s) failed; rust-case-outcomes.tsv is unchanged`);
      return 1;
    }
    writeFileSync(RUST_CASE_PINS_PATH, renderPins(parsePins(`${HEADER}\n${readFileSync(out, 'utf8')}`).values()));
    console.log(`rust-tally: wrote ${RUST_CASE_PINS_PATH}`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (!process.argv.includes('--write')) {
    console.error(`usage: ${RUST_TALLY_REGEN}`);
    process.exit(2);
  }
  process.exit(await regenerate());
}
