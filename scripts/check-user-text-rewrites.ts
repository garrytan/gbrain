#!/usr/bin/env bun
/**
 * Shared write and delete path ratchet (docs/ci-guards.md#user-text-rewrites).
 *
 * A file a person also edits is rewritten through one entry point, which reads it exactly, keeps every byte it does not
 * understand and refuses when the file changed meanwhile: `openUserFile` (src/core/user-file.ts) outside the brain, the
 * persistence coordinator or write-through.ts for notes. A page leaves the brain through a soft delete, so its owner can
 * restore it. This guard counts, per file under src/ (TypeScript compiler API), the code that goes around them:
 *
 *   text_rewrite  a write or rename onto a path that the same outermost function also read as UTF-8 text, where bytes that
 *                 are not UTF-8 and edits made in between are lost for good
 *   page_erase    calls to deletePage or deletePages, which erase the row with its takes, facts and versions
 *
 * It reads one function at a time, so a path read in one function and written in another is not seen, and neither is a
 * write behind a helper whose name says neither "write" nor "rename". A reader still has to judge each new row's note.
 *
 * Baseline: scripts/user-text-rewrites-baseline.tsv, rows path<TAB>metric<TAB>count<TAB>note. Every note starts with
 * "own state:" (a file only gbrain edits), "engine:" (the storage method itself), "purge:" (the erase the owner asked
 * for or the end of the restore window) or "to move:" with the change that removes the row. Counts only fall
 * (scripts/lib/count-ratchet.ts); `--prune` lowers stale rows and `--print` prints the current counts.
 *
 * Seam: GBRAIN_GUARD_ROOT (fixture tree root).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { runCountRatchet, tsFiles } from './lib/count-ratchet.ts';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
export const METRICS = ['text_rewrite', 'page_erase'] as const;
type Metric = (typeof METRICS)[number];
const BASELINE = 'scripts/user-text-rewrites-baseline.tsv';
const KINDS = /^(?:own state|engine|purge|to move): \S/;

const TEXT_READS = new Set(['readFileSync', 'readFile', 'readIfExists', 'readTextFile']);
const ERASES = new Set(['deletePage', 'deletePages']);
/** What a collector passes to `CollectorRun.deletePage`, which hides the page: the proof that the item is gone. */
const HIDES = /^['"](?:service_deleted|read_empty)['"]$/;

function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) return calleeName(expr.expression);
  return null;
}

/** A write or rename by name, not a check, a log line or a create-only helper that merely mentions one. */
const replacesFile = (name: string): boolean => /(?:^|[a-z])(?:write|Write|rename|Rename)/.test(name)
  && !/^(?:assert|record|commit|run)|IfAbsent|Exclusive|Refusal$/.test(name);

/** The path a call decodes as text, as written in the source; null for any other call. */
function textRead(call: ts.CallExpression, sf: ts.SourceFile): string | null {
  const name = calleeName(call.expression);
  const [path, encoding] = call.arguments;
  if (name === 'text' && ts.isPropertyAccessExpression(call.expression) && ts.isCallExpression(call.expression.expression)
    && call.expression.expression.expression.getText(sf) === 'Bun.file') return call.expression.expression.arguments[0]?.getText(sf) ?? null;
  if (!name || !path || !TEXT_READS.has(name)) return null;
  if (name === 'readIfExists' || name === 'readTextFile') return path.getText(sf);
  if (encoding && /utf-?8/i.test(encoding.getText(sf))) return path.getText(sf);
  const next = call.parent;
  return ts.isPropertyAccessExpression(next) && next.name.text === 'toString' ? path.getText(sf) : null;
}

export function countBypasses(source: string, fileName = 'x.ts'): Record<Metric, number> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const counts: Record<Metric, number> = { text_rewrite: 0, page_erase: 0 };
  const inspect = (scope: ts.Node): void => {
    const reads = new Set<string>();
    const writes: string[][] = [];
    const walk = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const read = textRead(node, sf);
        const name = calleeName(node.expression);
        if (read) reads.add(read);
        else if (name && ERASES.has(name) && !HIDES.test(node.arguments[1]?.getText(sf) ?? '')) counts.page_erase += 1;
        else if (name && replacesFile(name)) {
          const args = node.arguments.map((arg) => arg.getText(sf));
          // A create-only write ('wx') replaces nothing, and a rename harms only its target.
          if (!args.some((arg) => /['"]wx['"]/.test(arg))) writes.push(/rename/i.test(name) ? args.slice(1) : args);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(scope);
    counts.text_rewrite += writes.filter((args) => args.some((arg) => reads.has(arg))).length;
  };
  const outermost = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) inspect(node);
    else ts.forEachChild(node, outermost);
  };
  outermost(sf);
  return counts;
}

export function scanTree(root: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of tsFiles(join(root, 'src'))) {
    const rel = relative(root, file).replace(/\\/g, '/');
    for (const [metric, n] of Object.entries(countBypasses(readFileSync(file, 'utf8'), rel))) if (n) counts.set(`${rel}\t${metric}`, n);
  }
  return counts;
}

if (import.meta.main) {
  const baseline = join(ROOT, BASELINE);
  const unexplained = (existsSync(baseline) ? readFileSync(baseline, 'utf8').split('\n') : [])
    .filter((line) => line.trim() && !line.startsWith('#') && !KINDS.test(line.split('\t')[3] ?? ''));
  if (unexplained.length && !process.argv.includes('--print')) {
    for (const line of unexplained) console.error(`FAIL: ${BASELINE} the note must start with "own state:", "engine:", "purge:" or "to move:": ${line}`);
    process.exit(1);
  }
  runCountRatchet({
    name: 'check-user-text-rewrites',
    script: 'scripts/check-user-text-rewrites.ts',
    baselineRel: BASELINE,
    anchor: 'docs/ci-guards.md#user-text-rewrites',
    metrics: METRICS,
    why: 'text a person wrote is lost for good when a file is rewritten from a lossy read or a page is erased instead of hidden.',
    riseFix: 'rewrite the file through openUserFile (src/core/user-file.ts), a note through the coordinator or write-through.ts, and hide a page with softDeletePages',
    scan: scanTree,
  }, ROOT, process.argv.slice(2));
}
