/**
 * The Rust store mutant audit: catalog types, edit application, result classification and the
 * summary. Pure functions only (no process, network or addon), so test/scripts/rust-mutants.test.ts
 * runs without a build. run.ts does the building and test running; summary.ts reads the results.
 *
 * The catalog is a RECONSTRUCTED set: the original 29-mutant benchmark was never kept (see
 * scripts/rust-mutants/README.md).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Edit {
  /** Repo-relative path of the file to change. */
  file: string;
  /** Exact text; it must occur exactly once in the file, or the mutant is stale. */
  find: string;
  replace: string;
}

export interface Mutant {
  id: string;
  area: string;
  description: string;
  edits: Edit[];
  /** What the Nov 20 audit recorded. Informational: it orders the fast phase, nothing else. */
  nov20: { result: 'caught' | 'survived'; files: string[]; note?: string };
  note?: string;
}

export interface Catalog {
  about: string;
  mutants: Mutant[];
}

/** M01..M31 without M08 and M29 (no TypeScript caller reaches the mutated code). */
export const EXPECTED_IDS: string[] = Array.from({ length: 31 }, (_, i) => `M${String(i + 1).padStart(2, '0')}`).filter(
  (id) => id !== 'M08' && id !== 'M29',
);

export const PARITY_DIR = 'test/engine-parity';
export const CLI_PARITY_FILE = 'test/rust-cli-parity.serial.test.ts';

export function loadCatalog(root: string): Catalog {
  return JSON.parse(readFileSync(join(root, 'scripts/rust-mutants/catalog.json'), 'utf8')) as Catalog;
}

/** The catalog narrowed to a comma-separated id list; an empty or absent list keeps every mutant, an unknown id throws. */
export function selectMutants(catalog: Catalog, ids: string | undefined): Mutant[] {
  const wanted = (ids ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (wanted.length === 0) return catalog.mutants;
  const unknown = wanted.filter((id) => !catalog.mutants.some((m) => m.id === id));
  if (unknown.length > 0) throw new Error(`no such mutant in the catalog: ${unknown.join(', ')}`);
  return catalog.mutants.filter((m) => wanted.includes(m.id));
}

export function countOccurrences(text: string, find: string): number {
  if (find === '') return 0;
  let count = 0;
  for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + find.length)) count++;
  return count;
}

export type EditCheck = { ok: true; mutated: Map<string, string> } | { ok: false; stale: { file: string; count: number }[] };

/**
 * Apply every edit of a mutant to the given file contents. `read` returns a file's current text.
 * Edits to one file are applied in order, each against the text the earlier ones left. A find text
 * that does not occur exactly once in the text it meets makes the mutant stale; nothing is applied.
 */
export function applyEdits(edits: Edit[], read: (file: string) => string): EditCheck {
  const texts = new Map<string, string>();
  const stale: { file: string; count: number }[] = [];
  for (const edit of edits) {
    const text = texts.get(edit.file) ?? read(edit.file);
    const count = countOccurrences(text, edit.find);
    if (count !== 1) {
      stale.push({ file: edit.file, count });
      continue;
    }
    const at = text.indexOf(edit.find);
    texts.set(edit.file, text.slice(0, at) + edit.replace + text.slice(at + edit.find.length));
  }
  return stale.length > 0 ? { ok: false, stale } : { ok: true, mutated: texts };
}

/** The build log shows cargo compiled the store crate (the one every mutant changes). */
export function buildLogCompiledStore(log: string): boolean {
  return /^\s*Compiling gbrain-store v\S+/m.test(log);
}

export type Outcome = 'caught' | 'survived' | 'stale' | 'error';

export interface TestFileRun {
  file: string;
  /** exit code 0 and at least one test passed */
  passed: boolean;
  seconds: number;
}

export interface BaselineResult {
  outcome: 'ok' | 'error';
  reason?: string;
  head?: string;
  /** Files that passed with no mutant; only these can catch one. */
  passed: string[];
  /** Files that failed (or ran no test) with no mutant; they are ignored for every mutant. */
  failed: string[];
  seconds: number;
}

export interface MutantResult {
  id: string;
  outcome: Outcome;
  reason?: string;
  /** Files that passed in the baseline and failed under the mutant: the catch. */
  failingFiles: string[];
  /** Files that failed under the mutant but were already red (or not run) in the baseline. */
  ignoredFailures: string[];
  filesRun: number;
  filesAvailable: number;
  stoppedEarly: boolean;
  seconds: number;
}

/** Split the files that failed under a mutant into those that count and those the baseline already failed. */
export function classifyFailures(
  failedUnderMutant: string[],
  baselinePassed: string[],
): { failingFiles: string[]; ignoredFailures: string[] } {
  const passed = new Set(baselinePassed);
  return {
    failingFiles: failedUnderMutant.filter((f) => passed.has(f)),
    ignoredFailures: failedUnderMutant.filter((f) => !passed.has(f)),
  };
}

/** Fast phase first: the files that caught the mutant on Nov 20 (when they still exist), then the CLI test. */
export function fastPhaseFiles(mutant: Mutant, available: string[]): string[] {
  const have = new Set(available);
  const named = mutant.nov20.files.map((name) => `${PARITY_DIR}/${name}.test.ts`).filter((f) => have.has(f));
  return have.has(CLI_PARITY_FILE) ? [...named, CLI_PARITY_FILE] : named;
}

export interface Summary {
  total: number;
  caught: string[];
  survived: string[];
  stale: string[];
  error: string[];
  /** One line each: `M07 error: no result file (the job did not finish)`. */
  notes: string[];
  baseline: { outcome: 'ok' | 'error' | 'missing'; reason?: string; passed: number; failed: number };
  /** The audit could not run at all (no usable baseline): the one case the workflow reports as a failure. */
  broken: boolean;
  headline: string;
}

/** Build the summary. A mutant with no result file counts as `error`, never as caught or survived. */
export function summarize(
  catalog: Catalog,
  results: Map<string, MutantResult>,
  baseline: BaselineResult | undefined,
): Summary {
  const caught: string[] = [];
  const survived: string[] = [];
  const stale: string[] = [];
  const error: string[] = [];
  const notes: string[] = [];
  for (const mutant of catalog.mutants) {
    const result = results.get(mutant.id);
    if (!result) {
      error.push(mutant.id);
      notes.push(`${mutant.id} error: no result file (the job did not run or did not finish)`);
      continue;
    }
    switch (result.outcome) {
      case 'caught':
        caught.push(mutant.id);
        break;
      case 'survived':
        survived.push(mutant.id);
        break;
      case 'stale':
        stale.push(mutant.id);
        notes.push(`${mutant.id} stale: ${result.reason ?? 'a find text is not unique'}`);
        break;
      default:
        error.push(mutant.id);
        notes.push(`${mutant.id} error: ${result.reason ?? 'unknown'}`);
    }
  }
  const total = catalog.mutants.length;
  const base = baseline
    ? { outcome: baseline.outcome, reason: baseline.reason, passed: baseline.passed.length, failed: baseline.failed.length }
    : { outcome: 'missing' as const, reason: 'no baseline result file', passed: 0, failed: 0 };
  const broken = base.outcome !== 'ok';
  const parts = [`${survived.length} survived`];
  if (stale.length > 0) parts.push(`${stale.length} stale`);
  if (error.length > 0) parts.push(`${error.length} error`);
  const headline = broken
    ? `no audit: the baseline run failed (${base.reason ?? 'no result'})`
    : `caught ${caught.length}/${total} (${parts.join(', ')})`;
  return { total, caught, survived, stale, error, notes, baseline: base, broken, headline };
}

export function renderSummary(catalog: Catalog, summary: Summary, results: Map<string, MutantResult>): string {
  const byId = new Map(catalog.mutants.map((m) => [m.id, m]));
  const lines: string[] = [`## Rust store mutant audit: ${summary.headline}`, ''];
  lines.push(
    `Reconstructed set of ${summary.total} one-line mutants of rust/crates/gbrain-store/src (not the original benchmark). ` +
      `Report only: this run never blocks a pull request or a merge.`,
    '',
  );
  const b = summary.baseline;
  lines.push(`Baseline (no mutant): ${b.outcome}${b.reason ? ` (${b.reason})` : ''}; ${b.passed} test files passed, ${b.failed} did not (ignored for every mutant).`, '');
  const row = (id: string): string => {
    const m = byId.get(id);
    const r = results.get(id);
    const files = r && r.failingFiles.length > 0 ? r.failingFiles.map((f) => `\`${f.replace(/^test\//, '')}\``).join(', ') : '';
    return `| ${id} | ${m?.area ?? ''} | ${m?.description ?? ''} | ${r?.outcome ?? 'error'} | ${files} |`;
  };
  const table = (title: string, ids: string[]): void => {
    if (ids.length === 0) return;
    lines.push(`### ${title} (${ids.length})`, '', '| ID | Area | Mutation | Result | Failing files |', '|---|---|---|---|---|', ...ids.map(row), '');
  };
  table('Survivors', summary.survived);
  table('Stale (the find text no longer matches exactly once)', summary.stale);
  table('Error (no proof the mutated crate compiled, or the run broke)', summary.error);
  if (summary.notes.length > 0) lines.push('Notes:', '', ...summary.notes.map((n) => `- ${n}`), '');
  table('Caught', summary.caught);
  const surviving = summary.survived.map((id) => byId.get(id)).filter((m): m is Mutant => !!m);
  const expected = surviving.filter((m) => m.note);
  if (expected.length > 0) {
    lines.push('Expected survivors:', '', ...expected.map((m) => `- ${m.id}: ${m.note}`), '');
  }
  return lines.join('\n');
}
