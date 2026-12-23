/**
 * #14001: keepMovedPages (sync-pass-moves.ts), compared with every possible pairing on small random rounds. No page that had
 * a file is left without one, a pair changes only for one the commits show, and a page is lost only when no such pairing
 * saves it.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepMovedPages, moveClaims, pathMoves, type MoveClaim, type MoveEvidence, type PathMoves } from '../src/core/persistence/sync-pass-moves.ts';
import type { ShadowPath } from '../src/core/persistence/sync-pass.ts';

const file = (path: string, level: string) => ({ path, state: { level } }) as ShadowPath;
const page = (path: string) => ({ path }) as ShadowPath;

const evidence = (more: Partial<MoveEvidence>): MoveEvidence => ({ git: null, baseline: new Map(), moves: new Map(), ...more });
const at = (path: string, level: string, tree: string | null = level) => ({ path, state: { level, tree } }) as ShadowPath;

test('10,000 moved pages, half of them with one text, are settled within 2 s; more than 50 files with one text are left to Git', () => {
  const N = 10_000, text = (i: number) => i % 2 ? 'same' : `text ${i}`;
  const files = Array.from({ length: N }, (_, i) => at(`new/${i}.md`, text(i), null)), pages = Array.from({ length: N }, (_, i) => page(`old/${i}.md`)), pageOf = new Map<string, ShadowPath>();
  const started = performance.now();
  keepMovedPages(pages, pageOf, moveClaims(files, pages, evidence({ baseline: new Map(pages.map((gone, i) => [gone.path, text(i)])), git: new Map([['new/1.md', { from: 'old/3.md', at: 'disk' }]]) })));
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(pageOf.size).toBe(N / 2 + 1);
  expect(pageOf.get('new/1.md')!.path).toBe('old/3.md');
});

test('what the commits show about a moved file', () => {
  const list = ({ git, bytes, copies = [] }: MoveClaim) => [git, ...bytes, ...copies.map(path => `copy: ${path}`)];
  const claim = (file: ShadowPath, more: Partial<MoveEvidence>) => { const gone = page('old.md'); return list(moveClaims([file], [gone], evidence(more))(gone)); };
  const baseline = new Map([['old.md', 'A']]), moved: PathMoves = { added: [1], removed: [] }, renamed = (to: 'commit' | 'disk') => new Map([['new.md', { from: 'old.md', at: to }]]);
  const removed = (commit: number, blob?: string): PathMoves => ({ added: [], removed: [commit], ...(blob ? { blob } : {}) });
  const same = (moves: MoveEvidence['moves']) => claim(at('new.md', 'A'), { baseline, moves, git: renamed('commit') });
  // Moved in one commit, by way of a third name, or on disk; and added again after a commit without it, which may be a copy.
  expect(same(new Map([['old.md', { ...removed(1), to: 'new.md' }], ['new.md', moved]]))).toEqual(['new.md', 'new.md']);
  expect(same(new Map([['old.md', { ...removed(4), to: 'new.md' }], ['new.md', moved]]))).toEqual(['new.md', 'new.md']);
  expect(same(new Map([['old.md', removed(4)], ['new.md', moved]]))).toEqual([undefined, 'copy: new.md']);
  expect(claim(at('new.md', 'A', null), { baseline })).toEqual([undefined, 'new.md']);
  // A merge lists the move of the branch it brings in once more.
  expect(same(new Map([['old.md', { added: [], removed: [0, 1], to: 'new.md' }], ['new.md', { added: [0, 1], removed: [] }]]))).toEqual(['new.md', 'new.md']);
  // A copy made before the old file went, one that was there all along, and one made while the old file was back.
  expect(same(new Map([['old.md', removed(0)], ['new.md', moved]]))).toEqual([undefined]);
  expect(claim(at('new.md', 'A'), { baseline })).toEqual([undefined]);
  expect(same(new Map([['old.md', { added: [2], removed: [0, 3] }], ['new.md', moved]]))).toEqual([undefined]);
  expect(claim(at('new.md', 'A'), { baseline, moves: new Map([['new.md', moved]]), git: renamed('commit') })).toEqual([undefined]);
  // A file the commits show another page's file became is that page's alone, unless it was changed on disk since; a page moved with its bytes has it first.
  const pair = (more: Partial<ShadowPath['state']>, exact: boolean) => {
    const files = [{ path: 'new.md', state: { level: 'B', tree: 'B', ...more } } as ShadowPath, at('copy.md', 'A')], pages = [page('old.md'), page('other.md')];
    const claimOf = moveClaims(files, pages, evidence({ baseline: new Map([['old.md', 'A'], ['other.md', 'B']]), git: new Map([['new.md', { from: 'other.md', at: 'commit' }], ['copy.md', { from: 'old.md', at: 'commit' }]]),
      moves: new Map([['old.md', { ...removed(2), to: 'new.md' }], ['other.md', removed(2)], ['new.md', { added: [2], removed: [], from: { path: 'old.md', exact } }], ['copy.md', moved]]) }));
    return pages.map(gone => list(claimOf(gone)));
  };
  expect(pair({}, true)).toEqual([['new.md', 'copy: copy.md'], [undefined]]);
  expect(pair({}, false)).toEqual([[undefined, 'copy: copy.md'], [undefined]]);
  expect(pair({ tree: 'A' }, true)).toEqual([[undefined, 'copy: copy.md'], [undefined, 'copy: new.md']]);
  // The old file had other bytes by the time it left; the new one was changed on disk since.
  expect(same(new Map([['old.md', removed(1, 'B')], ['new.md', moved]]))).toEqual([undefined]);
  expect(claim(at('new.md', 'C', 'A'), { baseline, moves: new Map([['old.md', removed(1)], ['new.md', moved]]), git: renamed('commit') })).toEqual([undefined]);
});

test('a page that would be deleted takes a copy, and a page with a file does not leave it for one', () => {
  const [moved, removed] = [page('moved.md'), page('removed.md')], round = (lost: ShadowPath, holder: ShadowPath) => {
    const pageOf = new Map([['new.md', holder]]);
    keepMovedPages([lost], pageOf, gone => gone === moved ? { bytes: [], copies: ['copy.md'], unsure: false } : { bytes: ['new.md'], unsure: false });
    return [...pageOf].map(([path, gone]) => [path, gone.path]);
  };
  expect(round(removed, moved)).toEqual([['new.md', 'moved.md']]);
  expect(round(moved, removed)).toEqual([['new.md', 'removed.md'], ['copy.md', 'moved.md']]);
});

test('pathMoves reads what a range of commits did to a path, a merged branch included', async () => {
  const root = mkdtempSync(join(tmpdir(), 'path-moves-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (text: Record<string, string>, ...moves: string[][]) => { for (const [path, body] of Object.entries(text)) writeFileSync(join(root, path), body); for (const [from, to] of moves) git('mv', from!, to!); git('add', '-A'); git('commit', '-qm', 'change'); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q', '-b', 'main');
    const start = commit({ 'a.md': 'one\n', 'b.md': 'two\n', 'c.md': 'three\n' });
    git('checkout', '-q', '-b', 'side');
    commit({ 'a.md': 'four\n' });
    commit({}, ['a.md', 'a b.md']);
    git('checkout', '-q', 'main');
    commit({ 'd.md': 'two\n' });
    git('merge', '-q', '--no-edit', 'side');
    const head = commit({}, ['b.md', 'e.md']);
    const moves = (await pathMoves(root, head, start, ['a.md', 'a b.md', 'b.md', 'c.md', 'd.md', 'e.md']))!, blob = (path: string) => git('rev-parse', path);
    expect(moves.get('b.md')).toEqual({ added: [], removed: [0], to: 'e.md' });
    expect(moves.get('e.md')).toEqual({ added: [0], removed: [], blob: blob('HEAD:e.md'), from: { path: 'b.md', exact: true } });
    expect(moves.get('c.md')).toBeUndefined();
    expect(moves.get('a.md')).toEqual({ added: [], removed: [1, expect.any(Number)], blob: blob('HEAD:a b.md'), to: 'a b.md' });
    expect(moves.get('a b.md')!.added).toEqual(moves.get('a.md')!.removed);
    expect(moves.get('a b.md')!.from).toEqual({ path: 'a.md', exact: true });
    expect(moves.get('d.md')!.added[0]).toBeGreaterThan(0);
    expect(moves.get('d.md')!.from).toBeUndefined();
    git('mv', 'e.md', 'staged.md');
    writeFileSync(join(root, 'staged.md'), 'edited on disk\n');
    const staged = (await pathMoves(root, head, start, ['b.md', 'e.md', 'staged.md'], { staged: true }))!;
    expect(staged.get('b.md')).toEqual({ added: [], removed: [1], to: 'staged.md' });
    expect(staged.get('staged.md')).toEqual({ added: [0], removed: [], blob: blob('HEAD:e.md'), from: { path: 'b.md', exact: true } });
    expect((await pathMoves(root, head, head, ['e.md'], { staged: true }))!.get('e.md')).toEqual({ added: [], removed: [0], to: 'staged.md' });
    expect((await pathMoves(root, head, head, ['e.md']))!.size).toBe(0);
    expect(await pathMoves(root, head, 'not-a-commit', ['a.md'])).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pathMoves follows a file through its renames, not to a copy or to a file put in its place', async () => {
  const root = mkdtempSync(join(tmpdir(), 'path-moves-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const long = (name: string) => Array.from({ length: 20 }, (_, i) => `Line ${i} of ${name}.\n`).join('');
  const commit = (change: () => void) => { change(); git('add', '-A'); git('commit', '-qm', 'change'); return git('rev-parse', 'HEAD'); };
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  try {
    git('init', '-q', '-b', 'main');
    const start = commit(() => { for (const name of ['one', 'two', 'three']) write(`${name}.md`, long(name)); });
    commit(() => { git('mv', 'one.md', 'middle.md'); git('mv', 'three.md', 'gone.md'); });
    commit(() => { git('mv', 'middle.md', 'last.md'); git('mv', 'two.md', 'edited.md'); write('edited.md', `${long('two')}More.\n`); git('rm', '-q', 'gone.md'); });
    commit(() => { write('copy.md', long('one')); write('last.md', 'Other words.\n'); });
    const head = commit(() => { write('gone.md', long('three')); });
    const from = async (...paths: string[]) => { const moves = (await pathMoves(root, head, start, paths))!; return paths.map(path => moves.get(path)?.from); };
    expect(await from('last.md', 'copy.md', 'edited.md', 'gone.md')).toEqual([
      { path: 'one.md', exact: true }, undefined, { path: 'two.md', exact: false }, undefined]);
    const moves = (await pathMoves(root, head, start, ['one.md', 'two.md', 'three.md']))!;
    expect(['one.md', 'two.md', 'three.md'].map(path => moves.get(path)?.to)).toEqual(['last.md', 'edited.md', undefined]);
  } finally { rmSync(root, { recursive: true, force: true }); }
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
    keepMovedPages(lost, pageOf, gone => ({ ...(renamedTo.has(gone.path) ? { git: renamedTo.get(gone.path)! } : {}), bytes: files.filter(entry => entry.state.level === committed.get(gone)).map(entry => entry.path), unsure: copies(committed.get(gone)!) }));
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
