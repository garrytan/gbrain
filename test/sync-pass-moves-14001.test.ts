/**
 * #14001: keepMovedPages (sync-pass-moves.ts), compared with every possible pairing on small random rounds. It must save as
 * many pages as any pairing can, put the pages Git shows as moved first, and leave a round alone when no page is lost.
 */
import { describe, expect, test } from 'bun:test';
import { keepMovedPages } from '../src/core/persistence/sync-pass-moves.ts';
import type { ShadowPath } from '../src/core/persistence/sync-pass.ts';

const file = (path: string, level: string) => ({ path, state: { level } }) as ShadowPath;
const page = (path: string) => ({ path }) as ShadowPath;

test('10,000 same-text pages find their 10,000 files, and 10,000 more find none, within 2 s', () => {
  const N = 10_000, files = Array.from({ length: N }, (_, i) => file(`new/${i}.md`, 'same')), pages = Array.from({ length: 2 * N }, (_, i) => page(`old/${i}.md`)), pageOf = new Map<string, ShadowPath>();
  const started = performance.now();
  keepMovedPages(files, pages, pageOf, () => ['same'], new Map());
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(new Set(pageOf.values()).size).toBe(N);
});

describe('against every pairing', () => {
  let seed = 14001;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  test('4,000 random rounds', () => {
    let corrected = 0;
    for (let round = 0; round < 4_000; round++) {
      const files = Array.from({ length: 1 + random(4) }, (_, i) => file(`f${i}`, `t${random(4)}`)), pages = Array.from({ length: 1 + random(4) }, (_, i) => page(`p${i}`));
      const blobs = new Map(pages.map(gone => [gone, [...new Set([`t${random(4)}`, `t${random(4)}`])]]));
      const targets = files.map(entry => entry.path), git = new Map(pages.flatMap(gone => { const [to] = targets.length && random(2) ? targets.splice(random(targets.length), 1) : []; return to ? [[gone.path, to] as const] : []; }));
      const claims = (gone: ShadowPath) => files.filter(entry => git.get(gone.path) === entry.path || blobs.get(gone)!.includes(entry.state.level!));
      const pageOf = new Map<string, ShadowPath>();
      for (const gone of pages) if (random(3)) { const open = claims(gone).filter(entry => !pageOf.has(entry.path)); if (open.length) pageOf.set(open[random(open.length)]!.path, gone); }
      const before = new Map(pageOf), lost = pages.filter(gone => ![...pageOf.values()].includes(gone));
      keepMovedPages(files, lost, pageOf, gone => blobs.get(gone)!, git);
      let most = 0, mostMoved = 0;
      const every = (at: number, taken: ReadonlySet<ShadowPath>, saved: number, moved: number) => {
        if (at === pages.length) { most = Math.max(most, saved); mostMoved = Math.max(mostMoved, moved); return; }
        const gone = pages[at]!;
        every(at + 1, taken, saved, moved);
        for (const entry of claims(gone)) if (!taken.has(entry)) every(at + 1, new Set([...taken, entry]), saved + 1, moved + (git.has(gone.path) ? 1 : 0));
      };
      every(0, new Set(), 0, 0);
      const saved = [...pageOf.values()];
      expect(new Set(saved).size).toBe(saved.length);
      for (const [path, gone] of pageOf) expect(claims(gone).map(entry => entry.path)).toContain(path);
      expect({ round, saved: saved.length, moved: saved.filter(gone => git.has(gone.path)).length }).toEqual({ round, saved: most, moved: mostMoved });
      if (!lost.length) expect(pageOf).toEqual(before);
      else if (saved.length > before.size) corrected++;
    }
    expect(corrected).toBeGreaterThan(500);
  });
});
