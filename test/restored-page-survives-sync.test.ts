/**
 * On a managed brain, a page whose file is written again after the page was deleted (`restore_page`, or a put over its slug)
 * survives the next sync while that file is not committed yet: the page's import record still names the Git blob of the file
 * that was deleted, and sync took the new file for a lingering copy of it (#5459) and deleted the page again.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ManagedBrain } from './helpers/managed-brain.ts';
import { submitPageBatch } from '../src/core/persistence/page-batch.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SLUG = 'notes/ivy-example', FILE = `${SLUG}.md`;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const note = (body: string) => `---\ntype: concept\ntitle: Ivy Example\n---\n\n${body}\n`;
const setup = ({ root }: { root: string }) => {
  mkdirSync(join(root, 'notes'), { recursive: true }); git(root, 'init', '-q');
  writeFileSync(join(root, FILE), note('The first text.')); writeFileSync(join(root, 'notes/jon-example.md'), note('Another page.'));
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
};
const sync = ({ engine }: ManagedBrain, full = false) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full });
const read = ({ engine }: ManagedBrain) => engine.readPageSnapshot(SLUG, { sourceId: 'default', includeDeleted: true });
const state = async (brain: ManagedBrain) => (await read(brain))?.page.deleted_at ? 'deleted' : 'live';
async function write(brain: ManagedBrain, operation: 'delete_page' | 'restore_page' | 'put_page', params: Record<string, unknown> = {}) {
  const outcome = await submitPageMutation(brain.ctx, { operation, waitMs: 30_000,
    params: { slug: SLUG, request_id: randomUUID(), expected_revision: (await read(brain))!.revision, ...params } });
  expect(outcome.state).toBe('committed');
}
const deletedInGit = async (brain: ManagedBrain) => { git(brain.root, 'rm', '-q', FILE); git(brain.root, 'commit', '-qm', 'remove'); await sync(brain); };
const deletedByAgent = async (brain: ManagedBrain) => { await write(brain, 'delete_page'); git(brain.root, 'add', '-A'); git(brain.root, 'commit', '-qm', 'remove'); };

for (const backend of testBackends()) describe(`[${backend}] a deleted page whose file is written again`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (run: (brain: ManagedBrain) => Promise<void>) => () => managedBrain(run, { databaseUrl, setup });

  for (const [name, remove, back] of [
    ['deleted in Git, then restore_page', deletedInGit, (b: ManagedBrain) => write(b, 'restore_page')],
    ['deleted by an agent, then restore_page', deletedByAgent, (b: ManagedBrain) => write(b, 'restore_page')],
    ['deleted in Git, then put_page over its slug', deletedInGit, (b: ManagedBrain) => write(b, 'put_page', { content: note('A new text.') })],
  ] as const) test(`${name}: the next syncs keep it, before and after the file is committed`, brain(async b => {
    await sync(b);
    await remove(b);
    expect([await state(b), existsSync(join(b.root, FILE))]).toEqual(['deleted', false]);
    await back(b);
    expect([await state(b), git(b.root, 'status', '--porcelain')]).toEqual(['live', `?? ${FILE}`]);

    await sync(b);
    expect([await state(b), existsSync(join(b.root, FILE))]).toEqual(['live', true]);
    await sync(b, true);
    expect(await state(b)).toBe('live');

    git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'back');
    await sync(b);
    expect(await state(b)).toBe('live');
    await deletedInGit(b);
    expect(await state(b)).toBe('deleted');
  }), 240_000);

  test('two pages deleted in Git, then written again by one put_pages: the next sync keeps both', brain(async b => {
    const slugs = [SLUG, 'notes/jon-example'], live = async () => (await Promise.all(slugs.map(slug => b.engine.getPage(slug, { sourceId: 'default' })))).filter(Boolean).length;
    await sync(b);
    git(b.root, 'rm', '-q', '-r', 'notes'); git(b.root, 'commit', '-qm', 'remove');
    await sync(b);
    expect(await live()).toBe(0);
    const pages = await Promise.all(slugs.map(async slug => ({ slug, content: note(`A new text of ${slug}.`),
      expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision })));
    expect(await submitPageBatch(b.ctx, { source_id: 'default', request_id: randomUUID(), wait_ms: 30_000, pages })).toMatchObject({ state: 'committed' });
    expect(await live()).toBe(2);
    await sync(b);
    expect(await live()).toBe(2);
  }), 240_000);

  test('a copy that lingers after its file left Git still does not keep the page (#5459)', brain(async b => {
    await sync(b);
    git(b.root, 'rm', '-q', '--cached', FILE); git(b.root, 'commit', '-qm', 'untrack');
    await sync(b);
    expect([await state(b), existsSync(join(b.root, FILE))]).toEqual(['deleted', true]);
  }), 240_000);
});
