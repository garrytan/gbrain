/**
 * #11092 (regex memoization slice): `matchesAnyGlob` in `src/core/sync.ts` memoizes
 * compiled `globToRegex` patterns in a bounded cache so large exclude lists do not
 * recompile every pattern on every synced path.
 */
import { describe, expect, test } from 'bun:test';
import { matchesAnyGlob } from '../src/core/sync.ts';

function countRegExpCompiles<T>(fn: () => T): { result: T; compiles: number } {
  let compiles = 0;
  const OriginalRegExp = globalThis.RegExp;
  globalThis.RegExp = new Proxy(OriginalRegExp, {
    construct(target, args, newTarget) {
      compiles++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    return { result: fn(), compiles };
  } finally {
    globalThis.RegExp = OriginalRegExp;
  }
}

describe('matchesAnyGlob regex memoization (#11092)', () => {
  test('matches glob semantics across *, **, **/, ?, special regex characters, and backslashes', () => {
    expect(matchesAnyGlob('notes/a.md', undefined)).toBe(false);
    expect(matchesAnyGlob('notes/a.md', [])).toBe(false);
    expect(matchesAnyGlob('notes/a.md', ['notes/*.md'])).toBe(true);
    expect(matchesAnyGlob('notes/sub/a.md', ['notes/*.md'])).toBe(false);
    expect(matchesAnyGlob('notes/a.md', ['notes/**/*.md'])).toBe(true);
    expect(matchesAnyGlob('notes/sub/deep/a.md', ['notes/**/*.md'])).toBe(true);
    expect(matchesAnyGlob('notes\\sub\\a.md', ['notes/**/*.md'])).toBe(true);
    expect(matchesAnyGlob('notes/x1.md', ['notes/x?.md'])).toBe(true);
    expect(matchesAnyGlob('notes/x12.md', ['notes/x?.md'])).toBe(false);
    expect(matchesAnyGlob('drafts/report[1].(v2)+$.md', ['drafts/report[1].(v2)+$.md'])).toBe(true);
    expect(matchesAnyGlob('drafts/report1.v2.md', ['drafts/report[1].(v2)+$.md'])).toBe(false);
  });

  test('compiles each pattern once across repeated path checks instead of recompiling on every call', () => {
    const runTag = `cache-hit-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const patterns = Array.from({ length: 50 }, (_, i) => `${runTag}/exclude-${i}/*.md`);
    const paths = Array.from({ length: 40 }, (_, i) => `other/page-${i}.md`);

    const first = countRegExpCompiles(() => {
      let matched = 0;
      for (const p of paths) {
        if (matchesAnyGlob(p, patterns)) matched++;
      }
      return matched;
    });
    expect(first.result).toBe(0);
    // Uncached implementation compiles 50 * 40 = 2000 RegExps; memoized compiles only 50.
    expect(first.compiles).toBe(patterns.length);

    const second = countRegExpCompiles(() => matchesAnyGlob(`${runTag}/exclude-25/doc.md`, patterns));
    expect(second.result).toBe(true);
    expect(second.compiles).toBe(0);
  });

  test('bounds cache size so unbounded unique patterns evict older entries instead of leaking memory', () => {
    const runTag = `cache-bound-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const firstPattern = `${runTag}/p-0.md`;
    expect(matchesAnyGlob(firstPattern, [firstPattern])).toBe(true);
    expect(countRegExpCompiles(() => matchesAnyGlob(firstPattern, [firstPattern])).compiles).toBe(0);

    // Fill well past the bounded cache cap (4096).
    const lastPattern = `${runTag}/p-4200.md`;
    for (let i = 1; i <= 4200; i++) {
      matchesAnyGlob('non-matching-path.md', [`${runTag}/p-${i}.md`]);
    }

    // Recent entry stays cached, while the oldest entry was evicted and recompiles cleanly.
    expect(countRegExpCompiles(() => matchesAnyGlob(lastPattern, [lastPattern])).compiles).toBe(0);
    const recompiled = countRegExpCompiles(() => matchesAnyGlob(firstPattern, [firstPattern]));
    expect(recompiled.result).toBe(true);
    expect(recompiled.compiles).toBe(1);
  });
});
