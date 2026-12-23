/**
 * Which test files a change is most likely to break, best first. The READY
 * check (gate.ts plan --mode ready) runs the top of this list once.
 *
 * Four signals, with fixed weights: how few imports away a changed source file
 * is, whether a changed fixture is named in the test, how many rare words of
 * the changed lines the test shares, and whether the file names match.
 * Docs: scripts/stress/README.md#ready-check.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path';
import { Glob } from 'bun';
import { allTestFiles } from './plan.ts';

export type Signal = 'imports' | 'helper' | 'fixture' | 'words' | 'name';
export interface Affected { file: string; score: number; why: Signal }

const IMPORT_WEIGHT = 6;
const FIXTURE_WEIGHT = 12;
const WORD_WEIGHT = 10;
const NAME_WEIGHT = 4;
/** Three imports away; beyond that a central module reaches nearly every test. */
const MAX_DISTANCE = 3;
/** A word found in more tests than this share says nothing about a change. */
const COMMON_WORD_SHARE = 0.08;
const COMMON_NAME_SHARE = 0.05;

const SOURCES = ['src/**/*.{ts,tsx,js,mjs,json}', 'test/**/*.{ts,js,mjs,tsx}', 'scripts/**/*.{ts,mjs,js}', 'evals/**/*.ts'];
const STATIC_IMPORT = /(?:^|[;\n])\s*(?:import|export)\s+(type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g;
const DYNAMIC_IMPORT = /(?:\bimport|\brequire)\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]/g;

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
const words = (text: string) => text.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? [];

/** For every source file, the files that import it directly (type-only imports left out). */
export function importersOf(root: string): Map<string, string[]> {
  const importers = new Map<string, string[]>();
  for (const pattern of SOURCES) for (const raw of new Glob(pattern).scanSync({ cwd: root })) {
    const file = raw.replace(/\\/g, '/');
    if (file.includes('node_modules')) continue;
    if (!importers.has(file)) importers.set(file, []);
    if (file.endsWith('.json')) continue;
    const text = readFileSync(join(root, file), 'utf8');
    const specs = new Set<string>();
    for (const m of text.matchAll(STATIC_IMPORT)) if (!m[1]) specs.add(m[2]!);
    for (const m of text.matchAll(DYNAMIC_IMPORT)) specs.add(m[1]!);
    const targets = new Set<string>();
    for (const spec of specs) {
      const path = normalize(join(dirname(file), spec)).replace(/\\/g, '/');
      const target = [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, path.replace(/\.js$/, '.ts')].find(p => isFile(join(root, p)));
      if (target) targets.add(target);
    }
    for (const target of targets) importers.set(target, [...(importers.get(target) ?? []), file]);
  }
  return importers;
}

/** Import distance from `start` to every file that reaches it within `max` steps. */
function distances(importers: Map<string, string[]>, start: string, max: number): Map<string, number> {
  const seen = new Map([[start, 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const at = seen.get(queue[i]!)!;
    if (at >= max) continue;
    for (const next of importers.get(queue[i]!) ?? []) if (!seen.has(next)) { seen.set(next, at + 1); queue.push(next); }
  }
  return seen;
}

/** Words of the added and removed `src/` lines, with the number of lines each is on; comment lines don't count. */
function changedWords(diff: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of diff.split('\n')) {
    if (!/^[+-]/.test(line) || /^(\+\+\+|---)/.test(line) || /^[+-]\s*(\/\/|\*|\/\*)/.test(line)) continue;
    for (const word of new Set(words(line))) out.set(word, (out.get(word) ?? 0) + 1);
  }
  return out;
}

/** Every test file related to the change between two commits, best first; `root` is a checkout of `head`. */
export function rankAffected(root: string, base: string, head: string): Affected[] | { error: string } {
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const listed = git('diff', '--name-only', '--no-renames', '-z', base, head);
  const diff = git('diff', '-U0', '--no-color', base, head, '--', 'src', ':!*.generated.ts');
  if (listed.status !== 0 || diff.status !== 0) return { error: `git diff ${base} ${head} failed (${(listed.stderr || diff.stderr).trim()}). Next: fetch both commits and re-run` };
  const changed = listed.stdout.split('\0').filter(Boolean);

  const tests = allTestFiles(root);
  const text = new Map(tests.map(t => [t, readFileSync(join(root, t), 'utf8')]));
  const importers = importersOf(root);
  const parts = new Map<string, Partial<Record<Signal, number>>>();
  const add = (test: string, signal: Signal, value: number) => {
    const p = parts.get(test) ?? {};
    p[signal] = (p[signal] ?? 0) + value;
    parts.set(test, p);
  };

  const sources = changed.filter(f => f.startsWith('src/') && importers.has(f));
  for (const source of sources) {
    const near = [...distances(importers, source, MAX_DISTANCE)].filter(([f, d]) => d > 0 && text.has(f));
    for (let d = 1, reached = 0; d <= MAX_DISTANCE; d++) {
      const at = near.filter(([, k]) => k === d);
      reached += at.length;
      for (const [test] of at) add(test, 'imports', IMPORT_WEIGHT / (d * d) / Math.log2(2 + reached));
    }
  }
  for (const helper of changed.filter(f => f.startsWith('test/') && importers.has(f) && !text.has(f))) {
    const direct = (importers.get(helper) ?? []).filter(f => text.has(f));
    for (const test of direct) add(test, 'helper', IMPORT_WEIGHT / Math.log2(2 + direct.length));
  }

  for (const file of changed) {
    const name = basename(file);
    if (text.has(file) || name.length < 6 || (/^(src|docs|changelog\.d|behavior-changes\.d)\//.test(file) && /\.(ts|md)$/.test(file))) continue;
    const stem = name.split('.')[0]!;
    let named = tests.filter(t => text.get(t)!.includes(name));
    if (!named.length && stem.length > 7) named = tests.filter(t => text.get(t)!.includes(stem));
    for (const test of named) add(test, 'fixture', FIXTURE_WEIGHT / Math.log2(2 + named.length));
  }

  const query = changedWords(diff.stdout);
  const uses = new Map<string, Map<string, number>>();
  const length = new Map<string, number>();
  for (const [test, body] of text) {
    const all = words(body);
    length.set(test, all.length);
    for (const word of all) if (query.has(word)) {
      const by = uses.get(word) ?? new Map<string, number>();
      by.set(test, (by.get(test) ?? 0) + 1);
      uses.set(word, by);
    }
  }
  const average = [...length.values()].reduce((s, n) => s + n, 0) / Math.max(1, tests.length);
  const shared = new Map<string, number>();
  for (const [word, by] of uses) {
    if (by.size > tests.length * COMMON_WORD_SHARE) continue;
    const rarity = Math.log(1 + (tests.length - by.size + 0.5) / (by.size + 0.5));
    for (const [test, n] of by) {
      const saturated = (n * 2.2) / (n + 1.2 * (0.25 + (0.75 * length.get(test)!) / average));
      shared.set(test, (shared.get(test) ?? 0) + rarity * rarity * saturated * Math.sqrt(Math.min(query.get(word)!, 3)));
    }
  }
  addScaled(shared, 'words', WORD_WEIGHT);

  const byName = new Map<string, string[]>();
  for (const test of tests) for (const part of new Set(test.slice(5).toLowerCase().replace('.test.ts', '').split(/[^a-z0-9]+/))) {
    if (part.length > 2) byName.set(part, [...(byName.get(part) ?? []), test]);
  }
  const alike = new Map<string, number>();
  for (const source of sources) for (const part of new Set(source.slice(4, -3).toLowerCase().split(/[^a-z0-9]+/))) {
    const same = byName.get(part);
    if (!same || same.length >= tests.length * COMMON_NAME_SHARE) continue;
    for (const test of same) alike.set(test, (alike.get(test) ?? 0) + Math.log(tests.length / same.length) / Math.sqrt(sources.length));
  }
  addScaled(alike, 'name', NAME_WEIGHT);

  function addScaled(values: Map<string, number>, signal: Signal, weight: number) {
    let max = 0;
    for (const v of values.values()) if (v > max) max = v;
    if (max > 0) for (const [test, v] of values) add(test, signal, (weight * v) / max);
  }

  return [...parts].map(([file, p]) => {
    const entries = Object.entries(p) as Array<[Signal, number]>;
    return { file, score: entries.reduce((s, [, v]) => s + v, 0), why: entries.reduce((a, b) => (b[1] > a[1] ? b : a))[0] };
  }).sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : 1));
}
