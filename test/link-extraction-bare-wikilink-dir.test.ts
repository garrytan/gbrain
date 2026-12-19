/**
 * A bare wikilink (`[[name]]`, no `/`) resolves against the linking page's
 * directory, then each ancestor, before the root, the way the FS walker
 * (resolveSlug) resolves it. Before the fix the DB path (`extract --stale`,
 * the sweep a full or large sync leaves the extraction to, put_page
 * auto-link) tried only the root-exact slug (#4062): `[[d]]` on `notes/a`
 * linked a root page `d` where the FS walker linked `notes/d`, and nothing
 * when there was no root page. A classic sync of up to 100 changes extracts
 * through the FS walker, so the same tree got different edges depending on
 * the path that last extracted the page. With `link_resolution.global_basename`
 * off, a name in no ancestor directory still links only a root page.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { extractLinksFromFile, extractStaleFromDB } from '../src/commands/extract.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';

let engine: PGLiteEngine;
/** A second brain for the sync case, which compares two brains of one tree. */
let other: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  other = new PGLiteEngine();
  await other.connect({});
  await other.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  await other.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await resetPgliteState(other);
});

const PAGES = ['notes/a', 'notes/d', 'd', 'notes/sub/a', 'notes/sub/g', 'notes/g', 'notes/meeting-notes', 'e', 'archive/f'];

const NEAREST: Array<{ page: string; body: string; expected: string[] }> = [
  { page: 'notes/a', body: 'See [[d]].', expected: ['notes/d'] },
  { page: 'notes/sub/a', body: 'See [[d|the D note]].', expected: ['notes/d'] },
  { page: 'notes/sub/a', body: 'See [[g#Plan]].', expected: ['notes/sub/g'] },
  { page: 'notes/a', body: 'See [[Meeting Notes]].', expected: ['notes/meeting-notes'] },
];
const FALLBACK: Array<{ page: string; body: string; expected: string[] }> = [
  { page: 'notes/a', body: 'See [[e]].', expected: ['e'] },
  { page: 'notes/a', body: 'See [[f]].', expected: [] },
];

async function seed(): Promise<Set<string>> {
  for (const slug of PAGES) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: {} });
  }
  return new Set(PAGES);
}

async function dbTargets(page: string, body: string, allSlugs: Set<string>): Promise<string[]> {
  const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
  const { candidates } = await extractPageLinks(page, body, {}, 'note', resolver, { skipFrontmatter: true });
  return candidates.map(c => c.targetSlug).filter(t => allSlugs.has(t));
}

describe('bare wikilinks resolve against the page directory first', () => {
  test('DB mode links the nearest page of that name: the page directory, then each ancestor, before the root', async () => {
    const allSlugs = await seed();
    for (const { page, body, expected } of NEAREST) expect(await dbTargets(page, body, allSlugs)).toEqual(expected);
  });

  test('the root stays the fallback, and a name in another folder still needs link_resolution.global_basename', async () => {
    const allSlugs = await seed();
    for (const { page, body, expected } of FALLBACK) expect(await dbTargets(page, body, allSlugs)).toEqual(expected);
  });

  test('FS and DB modes resolve every case to the same target', async () => {
    const allSlugs = await seed();
    for (const { page, body, expected } of [...NEAREST, ...FALLBACK]) {
      const fs = (await extractLinksFromFile(body, `${page}.md`, allSlugs)).map(l => l.to_slug);
      expect(fs).toEqual(expected);
      expect(await dbTargets(page, body, allSlugs)).toEqual(fs);
    }
  });
});

describe('classic sync: the same tree gets the same edges from either extraction path', () => {
  test('a full sync and extract --stale link what a small incremental sync links', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-bare-wikilink-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    try {
      git('init', '-q');
      git('config', 'user.email', 'writer@example.invalid');
      git('config', 'user.name', 'Example Writer');
      writeFileSync(join(repo, 'start.md'), '# Start\n\nThe first note.\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'start');
      const brain = async (e: PGLiteEngine) => {
        await runSources(e, ['add', 'notes', '--no-federated']);
        return e;
      };
      const sync = (e: PGLiteEngine, noExtract: boolean) =>
        performSync(e, { repoPath: repo, sourceId: 'notes', noPull: true, noEmbed: true, noExtract });
      const edges = async (e: PGLiteEngine) => (await e.executeRaw<{ edge: string }>(
        `SELECT f.slug || ' -> ' || t.slug AS edge FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
          WHERE f.source_id = 'notes' ORDER BY 1`)).map(r => r.edge);

      // Brain A takes the next commit as a small incremental sync, which extracts through the FS walker.
      const incremental = await brain(engine);
      await sync(incremental, true);
      mkdirSync(join(repo, 'notes'));
      writeFileSync(join(repo, 'notes/plan.md'), '# Plan\n\nAgreed in [[standup]].\n');
      writeFileSync(join(repo, 'notes/standup.md'), '# Standup\n\nThe weekly standup.\n');
      writeFileSync(join(repo, 'standup.md'), '# Standup\n\nThe company standup.\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'notes');
      await sync(incremental, false);

      // Brain B imports the same tree with a full sync and extracts with extract --stale, the DB path.
      const full = await brain(other);
      await sync(full, false);
      await extractStaleFromDB(full, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: 'notes', mentions: false });

      expect(await edges(incremental)).toEqual(['notes/plan -> notes/standup']);
      expect(await edges(full)).toEqual(await edges(incremental));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 120_000);
});
