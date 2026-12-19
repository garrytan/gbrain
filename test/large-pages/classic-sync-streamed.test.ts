/**
 * Classic (unmanaged) incremental sync of a Markdown file over the single-string ceiling (PAGE_MAX_BYTES, 24 MiB).
 *
 * With `pages.segmented_storage` on (the default), `gbrain import`, a full sync and a managed sync stream such a file
 * into a segmented page, up to `pages.max_bytes`. A classic incremental sync imported its adds, edits and renames
 * without the page-body policy, so `importFromFile` refused each of them as `file_too_large` and the sync held the
 * file: a page that grew past 24 MiB kept its old text, a new file got no page, an edit to a page the full sync had
 * stored in segments was not taken in, and a renamed one stayed at its old slug. The classic lanes now pass the
 * policy as the full import does, and their screens (the rename destination, the dry run) leave a file the import
 * streams to that import. A file over `pages.max_bytes` is still held (sync-legacy-holds.test.ts).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { performSync } from '../../src/commands/sync.ts';
import { runSources } from '../../src/commands/sources.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { PAGE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { readGitSourceHolds } from '../../src/core/persistence/sync-holds.ts';
import { conversationPage } from '../helpers/conversation-page.ts';
import { reconstructedPage } from '../helpers/segmented-page-checks.ts';

const SOURCE = 'notes';
const LARGE = PAGE_MAX_BYTES + 64 * 1024;
let engine: PGLiteEngine;
let repo: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
const write = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); }
};
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); };
const sync = (extra: Record<string, unknown> = {}) =>
  performSync(engine, { repoPath: repo, sourceId: SOURCE, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra }) as Promise<any>;
const heldPaths = async () => ((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).map(h => `${h.path}:${h.code}`);
const pageRow = async (slug: string) => (await engine.executeRaw<{ id: number; source_path: string }>(
  'SELECT id, source_path FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [SOURCE, slug]))[0];

/** The page holds the file's text, stored in segments, and its content hash is the one that text gives. */
async function expectStreamed(slug: string, path: string, content: string) {
  const parsed = parseMarkdown(content, path);
  const { page, body, hash } = await reconstructedPage(engine, slug, SOURCE);
  expect(page.body_storage).toBe('segmented');
  expect(page.title).toBe(parsed.title);
  expect(body.compiled_truth).toBe(parsed.compiled_truth);
  expect(page.content_hash).toBe(hash);
}

describe('classic incremental sync: a Markdown file over 24 MiB is stored in segments, as a full sync stores it', () => {
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  }, 60_000);

  beforeEach(async () => {
    await resetPgliteState(engine);
    await runSources(engine, ['add', SOURCE, '--no-federated']);
    repo = mkdtempSync(join(tmpdir(), 'gbrain-classic-streamed-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
  }, 120_000);

  afterEach(async () => {
    rmSync(repo, { recursive: true, force: true });
  });

  test('a page that grows past 24 MiB, and a new file over it', async () => {
    write({ 'notes/log.md': '---\ntitle: Log\n---\n\nShort for now.\n', 'notes/other.md': '# Other\n\nA small page.\n' });
    commit('small pages');
    await sync();
    const before = await pageRow('notes/log');

    const grown = conversationPage(LARGE, { seed: 11, title: 'Grown log' });
    const added = conversationPage(LARGE, { seed: 12, title: 'New log' });
    write({ 'notes/log.md': grown, 'notes/new.md': added });
    commit('two large files');

    const preview = await sync({ dryRun: true });
    expect(preview.would_hold ?? []).toEqual([]);
    const result = await sync();
    expect(result.status).toBe('synced');
    expect(await heldPaths()).toEqual([]);
    await expectStreamed('notes/log', 'notes/log.md', grown);
    await expectStreamed('notes/new', 'notes/new.md', added);
    expect((await pageRow('notes/log')).id).toBe(before.id);
  }, 300_000);

  test('an edit to a large page, and a large page renamed', async () => {
    const moved = conversationPage(LARGE, { seed: 22, title: 'Moved log' });
    write({ 'notes/log.md': conversationPage(LARGE, { seed: 21, title: 'First log' }), 'notes/old.md': moved });
    commit('large pages');
    await sync();
    const moving = await pageRow('notes/old');

    const edited = conversationPage(LARGE, { seed: 23, title: 'Edited log' });
    write({ 'notes/log.md': edited });
    git('mv', 'notes/old.md', 'notes/moved.md');
    commit('edit one, rename the other');

    const result = await sync();
    expect(result.status).toBe('synced');
    expect(await heldPaths()).toEqual([]);
    await expectStreamed('notes/log', 'notes/log.md', edited);
    expect(await pageRow('notes/old')).toBeUndefined();
    expect(await pageRow('notes/moved')).toEqual({ id: moving.id, source_path: 'notes/moved.md' });
    await expectStreamed('notes/moved', 'notes/moved.md', moved);
  }, 300_000);
});
