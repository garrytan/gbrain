#!/usr/bin/env bun
/**
 * The sparse checkout CI runs on (docs/receipt-archives.md).
 *
 * The repository is about 2.3 GiB at its tip, and almost all of it is published receipts under docs/benchmarks/
 * that no test reads. CI clones with `filter: blob:none` (commits and trees only, about 6 MiB for the whole
 * history) and checks out this sparse set, so a job downloads only the files it can read: every file outside
 * docs/benchmarks/, every file directly in docs/benchmarks/, every Markdown file (the link check reads them all),
 * the preregistration registry, every artifact docs/receipts-manifest.json pins, and the paths listed in
 * scripts/ci-sparse-paths.txt, which are the other receipts tests and validators read. With --prereg-results it
 * adds every JSON result file the registry names, which `bun eval/runner/prereg.ts` reads for its attestation.
 *
 *   bun scripts/ci-sparse-checkout.ts patterns [--prereg-results]     print the sparse-checkout patterns
 *   bun scripts/ci-sparse-checkout.ts apply [--prereg-results]        in CI: set them and check every listed and pinned
 *                                                                     path is checked out
 *
 * A test that starts reading another file under docs/benchmarks/ fails in CI with ENOENT until that path, or its
 * directory with a trailing slash, is added to scripts/ci-sparse-paths.txt. `apply` refuses outside CI (it would
 * shrink a working checkout) unless given --force; `git sparse-checkout disable` undoes it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
export const PATHS_FILE = join(import.meta.dir, 'ci-sparse-paths.txt');
export const BASE_PATTERNS = ['/*', '!/docs/benchmarks/*/', '*.md', '/docs/benchmarks/preregistrations.d/'];

/** Paths from a ci-sparse-paths.txt body: one repository-relative file or directory (with a trailing slash) per line; # starts a comment. */
export function listedPaths(text: string): string[] {
  const paths = text.split('\n').map(l => l.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean);
  for (const p of paths) {
    if (p.startsWith('/') || p.split('/').includes('..') || /[*?[\]\\!]/.test(p)) throw new Error(`ci-sparse-paths.txt: ${JSON.stringify(p)} must be a plain repository-relative path`);
  }
  return paths;
}

/** The covered artifact paths a receipts manifest pins. */
export function manifestPaths(manifest: { entries?: Array<{ status?: string; artifact_path?: string | null }> }): string[] {
  return (manifest.entries ?? []).filter(e => e.status === 'covered' && typeof e.artifact_path === 'string').map(e => e.artifact_path!);
}

/** The sparse-checkout patterns, anchored and de-duplicated, base patterns first. */
export function patterns(paths: string[]): string[] {
  return [...BASE_PATTERNS, ...[...new Set(paths)].sort().map(p => `/${p}`)];
}

function git(args: string[], input?: string): string {
  const r = spawnSync('git', args, { cwd: ROOT, input, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/** The tracked JSON files the preregistration registry's result globs match: the files prereg.ts reads for attestations. */
function preregResults(): string[] {
  const registries = ['docs/benchmarks/preregistrations.json', ...git(['ls-tree', '--name-only', 'HEAD', 'docs/benchmarks/preregistrations.d/']).split('\n').filter(f => f.endsWith('.json'))];
  const globs = registries.flatMap(f => (JSON.parse(git(['cat-file', 'blob', `HEAD:${f}`])) as { experiments?: Array<{ results?: string[] }> }).experiments ?? []).flatMap(e => e.results ?? []);
  if (!globs.length) return [];
  return git(['ls-files', '-z', '--', ...new Set(globs)]).split('\0').filter(f => f.endsWith('.json'));
}

function wanted(withResults: boolean): { listed: string[]; pinned: string[] } {
  const manifest = JSON.parse(git(['cat-file', 'blob', 'HEAD:docs/receipts-manifest.json']));
  return { listed: listedPaths(readFileSync(PATHS_FILE, 'utf8')), pinned: [...manifestPaths(manifest), ...(withResults ? preregResults() : [])] };
}

if (import.meta.main) {
  const command = process.argv[2];
  try {
    const { listed, pinned } = wanted(process.argv.includes('--prereg-results'));
    const all = patterns([...listed, ...pinned]);
    if (command === 'patterns') {
      console.log(all.join('\n'));
    } else if (command === 'apply') {
      if (process.env.CI !== 'true' && !process.argv.includes('--force')) throw new Error('apply shrinks this checkout to the CI set; it runs in CI, or here with --force (undo: git sparse-checkout disable)');
      git(['sparse-checkout', 'set', '--no-cone', '--stdin'], `${all.join('\n')}\n`);
      const missing = listed.filter(p => !existsSync(join(ROOT, p)));
      if (missing.length) throw new Error(`scripts/ci-sparse-paths.txt lists ${missing.length} path(s) the tree no longer has; remove them: ${missing.slice(0, 10).join(', ')}`);
      const unpinned = pinned.filter(p => !existsSync(join(ROOT, p)));
      if (unpinned.length) throw new Error(`${unpinned.length} manifest artifact or result file(s) are not checked out, so a check that reads them would skip them: ${unpinned.slice(0, 10).join(', ')} (a sparse pattern cannot match a name with * ? [ or \\ literally; rename such a file)`);
      const states = git(['ls-files', '-t']).split('\n').filter(Boolean);
      const present = states.filter(l => !l.startsWith('S ')).length;
      console.log(`CI_SPARSE: ${all.length} patterns (${listed.length} listed paths, ${pinned.length} manifest artifacts and result files); ${present} of ${states.length} tracked files checked out`);
    } else {
      console.error('usage: bun scripts/ci-sparse-checkout.ts patterns | apply [--prereg-results] [--force]');
      process.exit(2);
    }
  } catch (e) {
    console.error(`ci-sparse-checkout: ${(e as Error).message}`);
    process.exit(1);
  }
}
