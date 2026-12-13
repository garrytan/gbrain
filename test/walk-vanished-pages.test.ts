/**
 * A page or folder deleted while `check-backlinks` or `lint` walks the brain.
 *
 * Protects: both cycle phases keep going when a concurrent sync, delete or `git pull`
 * removes entries between a directory listing and the stat that follows it.
 * Regression: an unguarded `lstatSync`/`readdirSync` in either walker turns one
 * vanished page into a failed phase (`ENOENT`). Existing coverage walks static trees.
 * No production seam: cases delete at the backlinks walker's own `setImmediate` yield,
 * or through a spy on `fs.readdirSync` where no yield separates listing from reading.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKLINKS_YIELD_EVERY, findBacklinkGapsAsync, runBacklinksCore } from '../src/commands/backlinks.ts';
import { runLintCore } from '../src/commands/lint.ts';

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function brain(folders: string[], pagesPerFolder: number): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-walk-vanished-'));
  roots.push(root);
  for (const folder of folders) {
    mkdirSync(join(root, folder));
    for (let i = 0; i < pagesPerFolder; i++) writeFileSync(join(root, folder, `page-${i}.md`), `# Page ${i}\n`);
  }
  return root;
}

/**
 * Runs `body` with `fs.readdirSync` wrapped: `before` runs ahead of each listing, and `ghosts`
 * names entries a listing reports first although they no longer exist on disk.
 */
async function withListing(before: (path: string) => void, body: () => Promise<unknown>,
  ghosts: (path: string) => string[] = () => []): Promise<void> {
  const listing = fs.readdirSync;
  const spy = spyOn(fs, 'readdirSync').mockImplementation(((path: string, options?: never) => {
    before(path);
    return [...ghosts(path), ...(listing(path, options) as unknown as string[])];
  }) as typeof fs.readdirSync);
  try { await body(); } finally { spy.mockRestore(); }
}

/** Runs `mutate` at the scan's first yield, after BACKLINKS_YIELD_EVERY pages were read. */
async function scanWhile(root: string, mutate: () => void) {
  setImmediate(mutate);
  return findBacklinkGapsAsync(root);
}

describe('check-backlinks: entries that vanish mid-walk are skipped', () => {
  const pages = BACKLINKS_YIELD_EVERY * 3;

  test('pages deleted after their folder was listed', async () => {
    const root = brain(['notes'], pages);
    const gaps = await scanWhile(root, () => {
      for (let i = 0; i < pages; i++) rmSync(join(root, 'notes', `page-${i}.md`));
    });
    expect(gaps).toEqual([]);
  });

  test('sibling folders deleted after the parent was listed', async () => {
    const folders = ['a', 'b', 'c'];
    const root = brain(folders, BACKLINKS_YIELD_EVERY);
    const reads = spyOn(fs, 'readFileSync');
    try {
      // At the first yield one folder is done; remove the two the walk has not entered.
      const gaps = await scanWhile(root, () => {
        const done = String(reads.mock.calls.at(-1)![0]);
        for (const f of folders) if (!done.startsWith(join(root, f) + '/')) rmSync(join(root, f), { recursive: true });
      });
      expect(gaps).toEqual([]);
    } finally {
      reads.mockRestore();
    }
  });

  test('a folder replaced by a file while its pages are being walked', async () => {
    const root = brain(['notes'], pages);
    const gaps = await scanWhile(root, () => {
      rmSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes'), 'now a file\n');
    });
    expect(gaps).toEqual([]);
  });

  test('a folder deleted between its stat and its listing', async () => {
    const root = brain(['notes'], 1);
    await withListing(
      (path) => { if (path === join(root, 'notes')) rmSync(path, { recursive: true }); },
      async () => expect(await findBacklinkGapsAsync(root)).toEqual([]),
    );
  });

  test('the walk goes on past a vanished entry and reports the gaps that remain', async () => {
    const root = brain(['people'], 0);
    writeFileSync(join(root, 'people', 'alice-example.md'), '# Alice\n');
    writeFileSync(join(root, 'keeper.md'), '# Keeper\n\n[Alice](people/alice-example)\n');
    // `gone.md` is listed first by the root and is already deleted when it is read.
    await withListing(() => {}, async () => {
      const result = await runBacklinksCore({ action: 'check', dir: root });
      expect(result.gaps?.map(g => [g.sourcePage, g.targetPage])).toEqual([['keeper.md', 'people/alice-example.md']]);
    }, (path) => (path === root ? ['gone.md'] : []));
  });

  test('a missing brain directory still throws', async () => {
    const root = brain([], 0);
    rmSync(root, { recursive: true });
    await expect(findBacklinkGapsAsync(root)).rejects.toThrow('ENOENT');
  });
});

describe('lint: entries that vanish mid-walk are skipped', () => {
  test('a listed page that is already deleted', async () => {
    const root = brain(['notes'], 2);
    await withListing(() => {}, async () => {
      expect((await runLintCore({ target: root })).pages_scanned).toBe(2);
    }, (path) => (path === root ? ['gone.md'] : []));
  });

  test('a folder deleted between its stat and its listing', async () => {
    const root = brain(['notes', 'other'], 2);
    await withListing(
      (path) => { if (path === join(root, 'notes')) rmSync(path, { recursive: true }); },
      async () => expect((await runLintCore({ target: root })).pages_scanned).toBe(2),
    );
  });
});
