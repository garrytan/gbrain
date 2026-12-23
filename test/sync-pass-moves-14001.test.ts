/**
 * #14001: keepMovedPages (sync-pass-moves.ts) on small random rounds. A page whose file the files show as moved is lost only
 * when every such file belongs to another page the same way (or Git can't say which of several copies is the moved one), a
 * page gets a new file only when the files show it, and a round in which no page is lost keeps its pairs.
 */
import { expect, test } from 'bun:test';
import { keepMovedPages } from '../src/core/persistence/sync-pass-moves.ts';
import type { ShadowPath } from '../src/core/persistence/sync-pass.ts';

const file = (path: string, level: string) => ({ path, state: { level } }) as ShadowPath;
const page = (path: string) => ({ path }) as ShadowPath;

test('10,000 pages with the same text find their 10,000 files, and 10,000 more find none, within 2 s', () => {
  const N = 10_000, files = Array.from({ length: N }, (_, i) => file(`new/${i}.md`, 'same')), pages = Array.from({ length: 2 * N }, (_, i) => page(`old/${i}.md`)), pageOf = new Map<string, ShadowPath>();
  const started = performance.now();
  keepMovedPages(files, pages, pageOf, () => 'same', new Map());
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(new Set(pageOf.values()).size).toBe(N);
});

test('20,000 random rounds', () => {
  let seed = 14001, corrected = 0;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let round = 0; round < 20_000; round++) {
    const files = Array.from({ length: 1 + random(4) }, (_, i) => file(`f${i}`, `t${random(4)}`)), pages = Array.from({ length: 1 + random(4) }, (_, i) => page(`p${i}`));
    const committed = new Map(pages.map(gone => [gone, `t${random(5)}`])), synced = new Map(pages.map(gone => [gone, `t${random(5)}`]));
    const targets = files.map(entry => entry.path), renamedTo = new Map(pages.flatMap(gone => { const [to] = targets.length && random(2) ? targets.splice(random(targets.length), 1) : []; return to ? [[gone.path, to] as const] : []; }));
    const shown = (gone: ShadowPath, entry: ShadowPath) => renamedTo.get(gone.path) === entry.path || committed.get(gone) === entry.state.level;
    const copies = (gone: ShadowPath) => files.filter(entry => entry.state.level === committed.get(gone)).length > pages.filter(other => committed.get(other) === committed.get(gone)).length;
    const pageOf = new Map<string, ShadowPath>();
    for (const gone of pages) if (random(3)) { const open = files.filter(entry => !pageOf.has(entry.path) && (shown(gone, entry) || synced.get(gone) === entry.state.level)); if (open.length) pageOf.set(open[random(open.length)]!.path, gone); }
    const before = new Map(pageOf), lost = pages.filter(gone => ![...before.values()].includes(gone));
    keepMovedPages(files, lost, pageOf, gone => committed.get(gone), renamedTo);
    const saved = [...pageOf.values()];
    expect(new Set(saved).size).toBe(saved.length);
    expect(saved.length).toBeGreaterThanOrEqual(before.size);
    for (const entry of files) {
      const had = before.get(entry.path), has = pageOf.get(entry.path);
      if (has === had) continue;
      expect(shown(has!, entry)).toBe(true);
      if (had) expect(shown(had, entry)).toBe(false);
      corrected++;
    }
    for (const gone of pages) if (!saved.includes(gone)) for (const entry of files) {
      if (renamedTo.get(gone.path) === entry.path || (shown(gone, entry) && !copies(gone))) expect(pageOf.has(entry.path) && shown(pageOf.get(entry.path)!, entry)).toBe(true);
    }
    if (!lost.length) expect(pageOf).toEqual(before);
  }
  expect(corrected).toBeGreaterThan(500);
});
