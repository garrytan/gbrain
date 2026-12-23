/**
 * #14001: keepMovedPages (sync-pass-moves.ts), compared with every possible pairing on small random rounds. No page that had
 * a file is left without one, a pair changes only for one the commits show, and a page is lost only when no such pairing
 * saves it.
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
    const pageOf = new Map<string, ShadowPath>();
    for (const gone of pages) if (random(3)) { const open = files.filter(entry => !pageOf.has(entry.path) && (shown(gone, entry) || synced.get(gone) === entry.state.level)); if (open.length) pageOf.set(open[random(open.length)]!.path, gone); }
    const before = new Map(pageOf), had = new Set(before.values()), lost = pages.filter(gone => !had.has(gone));
    const copies = (oid: string) => files.filter(entry => entry.state.level === oid).length > pages.filter(gone => committed.get(gone) === oid).length;
    const claims = (gone: ShadowPath) => files.filter(entry => renamedTo.get(gone.path) === entry.path || (committed.get(gone) === entry.state.level && !copies(entry.state.level!)));
    keepMovedPages(files, lost, pageOf, gone => committed.get(gone), renamedTo);
    const saved = new Set(pageOf.values());
    expect(saved.size).toBe(pageOf.size);
    for (const gone of had) expect(saved.has(gone)).toBe(true);
    for (const entry of files) if (pageOf.get(entry.path) !== before.get(entry.path)) {
      expect(claims(pageOf.get(entry.path)!)).toContain(entry);
      const holder = before.get(entry.path);
      if (holder) { expect(shown(holder, entry)).toBe(false); corrected++; }
    }
    // Every pairing that leaves the shown pairs alone and lets a page keep its file or take one it has a claim on.
    let most = 0;
    const fixed = new Set([...before].flatMap(([path, gone]) => shown(gone, files.find(entry => entry.path === path)!) ? [path] : []));
    const every = (at: number, taken: ReadonlySet<string>, count: number) => {
      if (at === pages.length) { most = Math.max(most, count); return; }
      const gone = pages[at]!, own = [...before].find(([, holder]) => holder === gone)?.[0];
      if (own !== undefined && fixed.has(own)) return every(at + 1, taken, count + 1);
      const options = [...new Set([...(own === undefined ? [] : [own]), ...claims(gone).map(entry => entry.path)])].filter(path => !taken.has(path));
      for (const path of options) every(at + 1, new Set([...taken, path]), count + 1);
      if (own === undefined) every(at + 1, taken, count);
    };
    every(0, fixed, 0);
    expect({ round, saved: pageOf.size }).toEqual({ round, saved: most });
  }
  expect(corrected).toBeGreaterThan(300);
});
