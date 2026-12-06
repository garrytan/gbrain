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

  test('bounds cache size and adapts cleanly when a process moves to a new working set', () => {
    const runTag = `cache-bound-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const firstBatch = Array.from({ length: 4200 }, (_, i) => `${runTag}/a-${i}.md`);
    for (const p of firstBatch) matchesAnyGlob('non-matching-path.md', [p]);

    // Sweeping far past the 4096 cap evicts entries from the first batch instead of growing unbounded.
    for (let i = 0; i < 12_000; i++) {
      matchesAnyGlob('non-matching-path.md', [`${runTag}/b-${i}.md`]);
    }
    let firstBatchRecompiles = 0;
    for (const p of firstBatch.slice(0, 200)) {
      firstBatchRecompiles += countRegExpCompiles(() => matchesAnyGlob(p, [p])).compiles;
    }
    expect(firstBatchRecompiles).toBeGreaterThan(150);

    // Switching to a fresh repo working set caches cleanly across repeated paths.
    const freshRepo = Array.from({ length: 50 }, (_, i) => `${runTag}/repo-b-${i}/*.md`);
    expect(countRegExpCompiles(() => matchesAnyGlob('other-1.md', freshRepo)).compiles).toBe(50);
    const warm = countRegExpCompiles(() => matchesAnyGlob('other-2.md', freshRepo));
    expect(warm.result).toBe(false);
    expect(warm.compiles).toBeLessThanOrEqual(3);
  });

  test('retains cached patterns without thrashing on repeated scans just above the 4096 cap', () => {
    const runTag = `cache-overcap-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Seed an unrelated full working set inside this test so it stays order-independent under `-t`.
    for (let i = 0; i < 4200; i++) {
      matchesAnyGlob('non-matching-path.md', [`${runTag}/seed-${i}.md`]);
    }
    const patterns = Array.from({ length: 4097 }, (_, i) => `${runTag}/over-${i}/*.md`);

    const firstScan = countRegExpCompiles(() => matchesAnyGlob('unrelated/path-1.md', patterns));
    expect(firstScan.result).toBe(false);
    expect(firstScan.compiles).toBe(4097);

    // FIFO/LRU eviction thrashes and recompiles all 4097 patterns on every subsequent path;
    // pseudo-random slot replacement preserves ~45% on scan 2 and converges past 70% by scan 4.
    const secondScan = countRegExpCompiles(() => matchesAnyGlob('unrelated/path-2.md', patterns));
    expect(secondScan.result).toBe(false);
    expect(secondScan.compiles).toBeLessThan(2600);

    matchesAnyGlob('unrelated/path-3.md', patterns);
    const fourthScan = countRegExpCompiles(() => matchesAnyGlob('unrelated/path-4.md', patterns));
    expect(fourthScan.result).toBe(false);
    expect(fourthScan.compiles).toBeLessThan(1400);
    expect(fourthScan.compiles).toBeLessThan(secondScan.compiles);
  });
});
