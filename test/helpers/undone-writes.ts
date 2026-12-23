/**
 * Shared by the test/git-undone-writes*-13712.test.ts files: a managed brain on a git-canonical source with two committed notes, and
 * what the tests do to it. `closing` first closes the page with an agent's edit. Synthetic content only.
 */
import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { operations } from '../../src/core/operations.ts';
import { gitHoldFix, readGitHoldListing } from '../../src/core/persistence/sync-holds.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { previewReindex } from '../../src/commands/sources-reindex.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './managed-brain.ts';
import { requirePostgresTestDatabase, type testBackends } from './test-backends.ts';

type Backend = ReturnType<typeof testBackends>[number];
export const note = (body: string) => `---\ntype: concept\ntitle: Shed\n---\n\n${body}\n`;
export const OLD = 'The shed is green.', AGENT = 'The shed is red.', NEXT = 'The shed is blue.';
export const PAGE = 'notes/shed', FILE = `${PAGE}.md`;
const putPage = operations.find(op => op.name === 'put_page')!, getPage = operations.find(op => op.name === 'get_page')!;

function steps({ engine, ctx, root }: ManagedBrain) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = async (content: string, slug = PAGE) => {
    const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const done = await (putPage.handler(ctx, { slug, content, request_id: randomUUID(), wait_ms: 30_000, expected_revision: revision }) as Promise<{ state: string }>)
      .then(({ state }) => state, (error: { code?: string }) => String(error.code));
    await settleManagedGitEffects(engine);
    return done;
  };
  const text = async (slug = PAGE) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth.trim();
  return { git, text, put,
    sync: async (full = false) => (await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full })).status as string,
    write: (body: string, slug?: string) => put(note(body), slug),
    /** The page follows the file in HEAD, a later sync has nothing to do, and the page takes the next write. */
    followsGit: async (sync: () => Promise<string>) => {
      expect(readFileSync(join(root, FILE), 'utf8')).toContain(OLD);
      const { overwrites, imports } = await previewReindex(engine, 'default');
      expect({ replaces: overwrites.length + imports, first: await sync(), text: await text() }).toEqual({ replaces: 1, first: 'synced', text: OLD });
      expect({ again: await sync(), write: await steps({ engine, ctx, root }).write(NEXT), text: await text() }).toMatchObject({ write: 'committed', text: NEXT });
      await sync();
      expect(await text()).toBe(NEXT);
    } };
}

type Brain = ManagedBrain & ReturnType<typeof steps>;

export const brain = (backend: Backend, run: (at: Brain) => Promise<void>, canonical = true) => managedBrain(async at => {
  const does = steps(at);
  expect(await does.sync()).toBe('first_sync');
  if (canonical) await at.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
  await run({ ...at, ...does });
}, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: ({ root }) => {
  const { git } = steps({ root } as ManagedBrain);
  mkdirSync(join(root, 'notes')); git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Example'); git('config', 'user.email', 'example@example.invalid');
  writeFileSync(join(root, '.gitignore'), '\n');
  writeFileSync(join(root, FILE), note(OLD)); writeFileSync(join(root, 'notes/other.md'), note(OLD));
  git('add', '-A'); git('commit', '-qm', 'notes');
} });

export const LABELS = { 'visibility: private': 'visibility', 'access: private': 'access', 'readable_by: [member:alice-example]': 'readable_by' } as const;
export type Label = keyof typeof LABELS;
export const closed = (label: Label, body = AGENT) => note(body).replace('---\n\n', `${label}\n---\n\n`);
/** The brain with the page closed by an agent's edit, and `stays`: the page still has the label, and a remote caller gets nothing of it. */
export const closing = (backend: Backend, label: Label, run: (at: Brain & { close: () => Promise<string>; stays: (body?: string) => Promise<void>; holds: () => Promise<unknown[]>; heldUntilRemoved: (path?: string) => Promise<void> }) => Promise<void>, canonical = true) =>
  brain(backend, async at => {
    const remote = () => (getPage.handler({ ...at.ctx, remote: true }, { slug: PAGE }) as Promise<unknown>).then(page => JSON.stringify(page), (error: { code?: string }) => String(error.code));
    const stays = async (body = AGENT) => {
      const page = (await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page;
      expect({ labelled: LABELS[label] in page.frontmatter, text: page.compiled_truth.trim() }).toEqual({ labelled: true, text: body });
      expect(await remote()).not.toMatch(/The shed is/);
    };
    expect(await remote()).toContain(OLD);
    const holds = async () => (await readGitHoldListing(at.engine, ['default'], 10)).flatMap(source => source.holds).map(hold => ({ path: hold.path, code: hold.code, asks: gitHoldFix(hold).user_message }));
    /** The file is held beside the closed page, the hold asks for its removal, and after that the page takes writes again. */
    const heldUntilRemoved = async (path = FILE) => {
      expect(await holds()).toEqual([{ path, code: 'file_drift', asks: expect.stringContaining('Then remove the file and commit') }]);
      rmSync(join(at.root, path), { force: true }); at.git('rm', '-q', '--cached', path); at.git('commit', '-qm', 'remove the file');
      await at.sync();
      expect(await holds()).toEqual([]);
      expect(await at.put(closed(label, NEXT))).toBe('committed');
      await stays(NEXT);
    };
    await run({ ...at, stays, holds, heldUntilRemoved, close: () => at.put(closed(label)) });
  }, canonical);
export const other = (root: string, git: (...args: string[]) => string, text: string) => { writeFileSync(join(root, 'notes/other.md'), note(text)); git('commit', '-qm', text, '--', 'notes/other.md'); };
