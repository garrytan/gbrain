#!/usr/bin/env bun
/**
 * Remote-flag read ratchet (docs/ci-guards.md#remote-flag-reads). This header
 * is its documentation; `bun run check:remote-flag-reads`, in `bun run verify`
 * (scripts/run-verify-parallel.sh), next to `check:remote-privacy-reads`.
 *
 * A local `gbrain <op> --as <member>` preview runs op handlers with
 * `ctx.remote === false`, so a read-visibility decision keyed on `ctx.remote`
 * leaks to the preview. Visibility is decided with `appliesHiddenCitationPolicy(ctx)`,
 * `worldOnlyFacts(...)` or `readerSourceScope(ctx)`. The reads of `ctx.remote`
 * that remain are write-trust, transport, or still-open read-visibility rows;
 * scripts/remote-flag-reads-baseline.tsv names each one and the list only
 * shrinks.
 *
 * Scope: every `.ts` file under src/core/ops/, plus src/core/verbs.ts and every
 * `.ts` file under src/core/verbs/ (`.d.ts` excluded).
 *
 * What counts: every textual occurrence of `ctx.remote` or `ctx?.remote`
 * (regex `\bctx\??\.remote\b`), in code AND in comments and doc comments: a
 * comment that still says "keyed on ctx.remote" counts, so prose goes away with
 * the read it describes. Other spellings (`opts.remote`, `reader.remote`, a
 * destructured `const { remote } = ctx`, `ctx['remote']`) are not counted.
 *
 * Keying: an occurrence belongs to its enclosing unit, named by the TypeScript
 * compiler API: an operation object (an object literal with a string `name` and
 * a `handler`) as `op:<name>`; a function or method as its name (class members
 * as `Class.member`); a function assigned to a variable or property as that
 * name; a top-level declaration as its name; anything else as `<module>`. A
 * doc comment is counted with the declaration that follows it. Rows carry no
 * line numbers.
 *
 * Baseline: scripts/remote-flag-reads-baseline.tsv, rows
 * `path<TAB>unit<TAB>count<TAB>class<TAB>note`, byte-sorted by path then unit,
 * under a header line `# ceiling: N`. Classes: WRITE-TRUST (the read gates a
 * write, so a preview may not widen it), TRANSPORT (the read is about the
 * transport: stdio versus HTTP, a recorded `remote` field), OPEN (a
 * read-visibility row still to be converted to the helpers above).
 *
 * Rules (every violation is reported, then one exit):
 *   1. a unit with more reads than its row (or no row)    -> FAIL (new read)
 *   2. a row whose count is now lower (or no reads at all) -> FAIL (stale; shrink it)
 *   3. the rows sum above the ceiling in the header       -> FAIL (the list grew)
 *   4. the ceiling is above the rows' sum                 -> FAIL (stale; lower it)
 *   5. a duplicate, malformed, unsorted or unknown-class row, or a missing
 *      or malformed ceiling                               -> FAIL
 *
 * Modes:
 *   --prune            rewrite the file with the current (lower) counts and a
 *                      ceiling equal to the new total; drops rows with no
 *                      reads; never raises a count and never adds a row.
 *   --write            regenerate the whole file from the tree, keeping class
 *                      and note where the key survives; a new key is written
 *                      as OPEN with note TODO. The ceiling becomes the new
 *                      total, and --write REFUSES (exit 1) when that total is
 *                      above the existing ceiling. For the lead to run at the
 *                      end of a conversion wave, then review the diff.
 *   --raise-ceiling    with --write only: lets the ceiling go up. Reviewers
 *                      must reject any change that raises the ceiling or adds
 *                      to a row's count; the flag is not a way to land a read.
 *                      Creating the file the first time needs no flag.
 *
 * Seam: GBRAIN_GUARD_ROOT (fixture tree root; baseline read from
 * <root>/scripts/remote-flag-reads-baseline.tsv).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
export const BASELINE_REL = 'scripts/remote-flag-reads-baseline.tsv';
const ANCHOR = 'docs/ci-guards.md#remote-flag-reads';
export const CLASSES = new Set(['WRITE-TRUST', 'TRANSPORT', 'OPEN']);
const READ = /\bctx\??\.remote\b/g;
const FIX = 'decide read visibility with appliesHiddenCitationPolicy(ctx), worldOnlyFacts(...) or readerSourceScope(ctx), never with ctx.remote (a local `--as <member>` preview runs with ctx.remote === false)';

export interface UnitReads { path: string; unit: string; count: number; lines: number[] }

// ---- scan -------------------------------------------------------------------

function tsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

interface Unit { start: number; end: number; name: string }

const isFn = (n: ts.Node | undefined): boolean => !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

function propName(name: ts.PropertyName | undefined, sf: ts.SourceFile): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
  return name.getText(sf);
}

/** The op name of an operation object literal: a string-literal `name` property next to a `handler`. */
function opName(obj: ts.ObjectLiteralExpression, sf: ts.SourceFile): string | null {
  let name: string | null = null;
  let hasHandler = false;
  for (const p of obj.properties) {
    const key = ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) ? propName(p.name, sf) : null;
    if (key === 'handler') hasHandler = true;
    if (key === 'name' && ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) name = p.initializer.text;
  }
  return hasHandler ? name : null;
}

/** Every named unit of a file with its full range (leading comments included). */
export function unitsOf(sf: ts.SourceFile): Unit[] {
  const units: Unit[] = [];
  const add = (node: ts.Node, name: string): void => { units.push({ start: node.getFullStart(), end: node.end, name }); };
  const visit = (n: ts.Node): void => {
    const top = n.parent === sf;
    if (top) {
      if (ts.isFunctionDeclaration(n) && n.name) add(n, n.name.text);
      else if (ts.isVariableStatement(n)) {
        const first = n.declarationList.declarations[0];
        add(n, first && ts.isIdentifier(first.name) ? first.name.text : '<module>');
      } else if ((ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n)) && n.name) add(n, n.name.text);
    }
    if (ts.isClassDeclaration(n) && n.name) {
      for (const m of n.members) {
        if (ts.isConstructorDeclaration(m)) add(m, `${n.name.text}.constructor`);
        else if (ts.isClassStaticBlockDeclaration(m)) add(m, `${n.name.text}.static`);
        else if (m.name) add(m, `${n.name.text}.${propName(m.name as ts.PropertyName, sf)}`);
      }
    } else if (ts.isFunctionDeclaration(n) && n.name && !top) add(n, n.name.text);
    else if (ts.isVariableDeclaration(n) && !top && n.parent.parent.parent !== sf && ts.isIdentifier(n.name) && isFn(n.initializer)) add(n, n.name.text);
    else if (ts.isPropertyAssignment(n) && isFn(n.initializer)) {
      const key = propName(n.name, sf);
      if (key && key !== 'handler') add(n, key);
    } else if (ts.isMethodDeclaration(n) && ts.isObjectLiteralExpression(n.parent)) {
      const key = propName(n.name, sf);
      if (key && key !== 'handler') add(n, key);
    } else if (ts.isObjectLiteralExpression(n)) {
      const op = opName(n, sf);
      if (op) add(n, `op:${op}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return units;
}

export function scanSource(path: string, text: string): UnitReads[] {
  const matches = [...text.matchAll(READ)];
  if (!matches.length) return [];
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const units = unitsOf(sf).sort((a, b) => (a.end - a.start) - (b.end - b.start));
  const out = new Map<string, UnitReads>();
  for (const m of matches) {
    const pos = m.index ?? 0;
    const unit = units.find((u) => u.start <= pos && pos < u.end)?.name ?? '<module>';
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
    const hit = out.get(unit) ?? { path, unit, count: 0, lines: [] };
    hit.count++;
    hit.lines.push(line);
    out.set(unit, hit);
  }
  return [...out.values()];
}

function scopeFiles(root: string): string[] {
  const files = tsFiles(join(root, 'src/core/ops'));
  if (existsSync(join(root, 'src/core/verbs.ts'))) files.push(join(root, 'src/core/verbs.ts'));
  files.push(...tsFiles(join(root, 'src/core/verbs')));
  return files;
}

export function scanTree(root: string): UnitReads[] {
  return scopeFiles(root).flatMap((abs) => scanSource(relative(root, abs).replace(/\\/g, '/'), readFileSync(abs, 'utf8')));
}

// ---- baseline ---------------------------------------------------------------

export interface Row { lineNo: number; raw: string; path: string; unit: string; count: number; cls: string; note: string; problem: string | null }
export interface Baseline { ceiling: number | null; ceilingProblem: string | null; rows: Row[] }

const byteCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const keyOf = (path: string, unit: string): string => `${path}\t${unit}`;

export function parseBaseline(text: string): Baseline {
  let ceiling: number | null = null;
  let ceilingProblem: string | null = "missing the header line '# ceiling: <N>'";
  const rows: Row[] = [];
  text.split('\n').forEach((raw, i) => {
    if (raw.trim() === '') return;
    if (raw.startsWith('#')) {
      const m = /^#\s*ceiling:\s*(\S*)\s*$/.exec(raw);
      if (m) {
        if (/^\d+$/.test(m[1]) && ceiling === null) { ceiling = Number(m[1]); ceilingProblem = null; }
        else ceilingProblem = ceiling === null ? `ceiling '${m[1]}' is not a non-negative integer` : 'more than one ceiling line';
      }
      return;
    }
    const [path = '', unit = '', count = '', cls = '', note = '', ...extra] = raw.split('\t');
    const problem = !path || !unit || !count || !cls || extra.length ? "use 'path<TAB>unit<TAB>count<TAB>class<TAB>note'"
      : !/^[1-9]\d*$/.test(count) ? `count '${count}' is not a positive integer`
      : !CLASSES.has(cls) ? `unknown class '${cls}' (one of ${[...CLASSES].join(', ')})`
      : null;
    rows.push({ lineNo: i + 1, raw, path, unit, count: Number(count) || 0, cls, note, problem });
  });
  return { ceiling, ceilingProblem, rows };
}

export function renderBaseline(ceiling: number, rows: Array<{ path: string; unit: string; count: number; cls: string; note: string }>): string {
  const sorted = [...rows].sort((a, b) => byteCompare(keyOf(a.path, a.unit), keyOf(b.path, b.unit)));
  return [
    '# Remote flag read ratchet baseline (docs/ci-guards.md#remote-flag-reads).',
    '# Enforced by scripts/check-remote-flag-reads.ts via `bun run check:remote-flag-reads` (in verify).',
    '# Counts every `ctx.remote` / `ctx?.remote` occurrence, code and comments, per (path, enclosing unit).',
    '# Rows: path<TAB>unit<TAB>count<TAB>class<TAB>note, byte-sorted by path then unit.',
    '#   class  WRITE-TRUST | TRANSPORT | OPEN (an open read-visibility row, to be converted; see the script header)',
    '# The list only shrinks: the rows may not sum above the ceiling, and the ceiling may only be lowered.',
    '# Never raise the ceiling or a count; reviewers reject any change that does.',
    `# ceiling: ${ceiling}`,
    ...sorted.map((r) => [r.path, r.unit, r.count, r.cls, r.note].join('\t')),
    '',
  ].join('\n');
}

// ---- evaluation -------------------------------------------------------------

export interface Evaluation { violations: string[]; total: number; baseline: Baseline; hits: UnitReads[] }

export function evaluate(root: string, baselineText: string | null): Evaluation {
  const baseline = parseBaseline(baselineText ?? '');
  const hits = scanTree(root);
  const violations: string[] = [];
  const listed = new Map<string, Row>();
  let total = 0;
  let prev: string | null = null;

  if (baselineText === null) violations.push(`FAIL: ${BASELINE_REL}:1 baseline file missing\n      Fix:  git checkout ${BASELINE_REL}`);
  else if (baseline.ceilingProblem) violations.push(`FAIL: ${BASELINE_REL}:1 ${baseline.ceilingProblem}\n      Fix:  the header carries '# ceiling: <N>', the pinned sum of the rows`);

  for (const row of baseline.rows) {
    const where = `${BASELINE_REL}:${row.lineNo}`;
    if (row.problem) {
      violations.push(`FAIL: ${where} malformed row '${row.raw.replace(/\t/g, ' ')}'\n      Fix:  ${row.problem}`);
      continue;
    }
    const key = keyOf(row.path, row.unit);
    if (listed.has(key)) {
      violations.push(`FAIL: ${where} duplicate row '${key.replace(/\t/g, ' ')}'\n      Fix:  merge the two rows into one (or: bun scripts/check-remote-flag-reads.ts --prune)`);
      continue;
    }
    if (prev !== null && byteCompare(prev, key) >= 0) {
      violations.push(`FAIL: ${where} row '${key.replace(/\t/g, ' ')}' is out of byte order\n      Fix:  sort the rows by path then unit (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
    prev = key;
    listed.set(key, row);
    total += row.count;
  }

  const found = new Map(hits.map((h) => [keyOf(h.path, h.unit), h]));
  for (const [key, row] of listed) {
    const hit = found.get(key);
    if (!hit) {
      violations.push(`FAIL: ${BASELINE_REL}:${row.lineNo} stale row: ${row.path} ${row.unit} no longer reads ctx.remote\n      Fix:  delete this row; the allowlist only shrinks (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    } else if (hit.count < row.count) {
      violations.push(`FAIL: ${hit.path}:${hit.lines[0]} stale row: ${hit.unit} reads ctx.remote ${hit.count} time(s), the allowlist says ${row.count}\n      Fix:  lower the row to ${hit.count} and the ceiling with it (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
  }
  for (const hit of hits) {
    const row = listed.get(keyOf(hit.path, hit.unit));
    if (row && hit.count <= row.count) continue;
    violations.push(`FAIL: ${hit.path}:${hit.lines[0]} ${hit.count} ctx.remote read(s) in ${hit.unit} (lines ${hit.lines.join(', ')}), the allowlist allows ${row?.count ?? 0}\n      Fix:  ${FIX}`);
  }

  if (baseline.ceiling !== null) {
    if (total > baseline.ceiling) {
      violations.push(`FAIL: ${BASELINE_REL}:1 the allowlist grew: its rows sum to ${total}, the ceiling is ${baseline.ceiling}\n      Fix:  remove the added rows or counts; the ceiling is pinned and never raised. Convert the read instead: ${FIX}`);
    } else if (total < baseline.ceiling && !baseline.rows.some((r) => r.problem)) {
      violations.push(`FAIL: ${BASELINE_REL}:1 stale ceiling: the rows sum to ${total}, the ceiling is ${baseline.ceiling}\n      Fix:  lower '# ceiling:' to ${total} (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
  }
  return { violations, total, baseline, hits };
}

// ---- modes ------------------------------------------------------------------

/** Lower counts, drop rows with no reads, set the ceiling to the new total. Never raises a count or adds a row. */
export function prunedBaseline(ev: Evaluation): string {
  const found = new Map(ev.hits.map((h) => [keyOf(h.path, h.unit), h.count]));
  const seen = new Set<string>();
  const kept: Array<{ path: string; unit: string; count: number; cls: string; note: string }> = [];
  for (const row of ev.baseline.rows) {
    const key = keyOf(row.path, row.unit);
    if (row.problem || seen.has(key)) continue;
    seen.add(key);
    const count = Math.min(row.count, found.get(key) ?? 0);
    if (count > 0) kept.push({ path: row.path, unit: row.unit, count, cls: row.cls, note: row.note });
  }
  return renderBaseline(kept.reduce((s, r) => s + r.count, 0), kept);
}

/** The file regenerated from the tree. Throws when the total is above the existing ceiling and `raise` is false. */
export function writtenBaseline(root: string, existing: string | null, raise: boolean): string {
  const old = parseBaseline(existing ?? '');
  const prior = new Map(old.rows.filter((r) => !r.problem).map((r) => [keyOf(r.path, r.unit), r]));
  const rows = scanTree(root).map((h) => {
    const was = prior.get(keyOf(h.path, h.unit));
    return { path: h.path, unit: h.unit, count: h.count, cls: was?.cls ?? 'OPEN', note: was?.note ?? 'TODO' };
  });
  const total = rows.reduce((s, r) => s + r.count, 0);
  if (old.ceiling !== null && total > old.ceiling && !raise) {
    throw new Error(`refusing to write: the tree reads ctx.remote ${total} time(s), above the ceiling ${old.ceiling}. Convert reads to appliesHiddenCitationPolicy(ctx) instead; --raise-ceiling is for the first write only and reviewers reject it.`);
  }
  return renderBaseline(total, rows);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const baselinePath = join(ROOT, BASELINE_REL);
  const text = existsSync(baselinePath) ? readFileSync(baselinePath, 'utf8') : null;
  if (args.includes('--raise-ceiling') && !args.includes('--write')) {
    console.error('check-remote-flag-reads: --raise-ceiling only goes with --write');
    process.exit(1);
  }
  if (args.includes('--write')) {
    try {
      writeFileSync(baselinePath, writtenBaseline(ROOT, text, args.includes('--raise-ceiling')));
    } catch (e) {
      console.error(`check-remote-flag-reads: ${(e as Error).message}`);
      process.exit(1);
    }
    console.log(`check-remote-flag-reads: wrote ${BASELINE_REL}`);
    process.exit(0);
  }
  const ev = evaluate(ROOT, text);
  if (args.includes('--prune')) {
    if (text === null) {
      console.error(`FAIL: ${BASELINE_REL}:1 baseline file missing; create it with --write`);
      process.exit(1);
    }
    writeFileSync(baselinePath, prunedBaseline(ev));
    const after = evaluate(ROOT, readFileSync(baselinePath, 'utf8'));
    console.log(`check-remote-flag-reads: pruned ${BASELINE_REL}`);
    if (after.violations.length) {
      for (const v of after.violations) console.error(v);
      process.exit(1);
    }
    process.exit(0);
  }
  if (ev.violations.length) {
    for (const v of ev.violations) console.error(v);
    console.error('Why:  a local `gbrain <op> --as <member>` preview runs handlers with ctx.remote === false, so a read-visibility decision keyed on ctx.remote leaks to the preview. The allowlist only shrinks.');
    console.error(`See:  ${ANCHOR}`);
    console.error(`check-remote-flag-reads: ${ev.violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(`check-remote-flag-reads: ok (${ev.baseline.rows.length} rows, ${ev.total} reads, ceiling ${ev.baseline.ceiling})`);
}
