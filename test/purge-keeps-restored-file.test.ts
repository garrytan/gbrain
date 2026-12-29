/**
 * The 72-hour purge of a deleted page leaves a file the user put back from Git and has not committed yet (#13019).
 *
 * 1. Protects: on a brain that manages its checkout, an agent's `delete_page` and the dream cycle's phantom redirect remove the page's
 *    file at the delete, and a sync deletes the page whose file the user removed. A file back at that path is the user's, so the purge removes the page's rows only. Once it is committed, sync
 *    asks, and the page comes back with the user's yes, a private one as private. A page whose file stays gone stays deleted, and `gbrain delete --purge` still
 *    removes the file.
 * 2. Fails when: the purge deletes or changes the file that was put back, a deleted page is readable again without its file, or a
 *    remote caller can read the private page.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runExtractFacts } from './helpers/extract-facts-with-redirect.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { purgeDeletedPagesCoordinated, purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitAll = (root: string, message: string) => { git(root, 'add', '-A'); if (git(root, 'status', '--porcelain')) git(root, 'commit', '-qm', message); };
const sync = (engine: BrainEngine) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
const page = (title: string, type: string, body: string, extra = '') => `---\ntitle: ${title}\ntype: ${type}\n${extra}---\n# ${title}\n${body}`;
const PLAN = { rel: 'notes/offsite-plan.md', bytes: page('Offsite plan', 'note', '\nVenue and agenda for the Acme Example offsite.\n') };
const PRIVATE = { rel: 'notes/offsite-plan.md', bytes: page('Offsite plan', 'note', '\nVenue and agenda for the Acme Example offsite.\n', 'visibility: private\n') };
const STUB = { rel: 'alice.md', bytes: page('Alice', 'person', '') };
const ALICE = page('Alice Example', 'person', '\nRuns procurement at Acme Example.\n', 'id: alice-example-1\n');
const slugOf = (rel: string) => rel.replace(/\.md$/, '');
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>, remote = false) => operationsByName[name]!.handler({ ...ctx, remote } as OperationContext, params) as Promise<Record<string, any>>;
const rows = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ live: boolean }>('SELECT deleted_at IS NULL AS live FROM pages WHERE slug=$1', [slug])).map(r => r.live);

for (const backend of testBackends()) {
  const brain = (name: string, file: { rel: string; bytes: string }, run: (b: { engine: BrainEngine; ctx: OperationContext; root: string; path: string; slug: string; putBack: () => void }) => Promise<void>, removed: 'by order' | 'in Git' = 'by order') =>
    test(`${backend}: ${name}`, () => managedBrain(async ({ engine, ctx, root }) => {
      const path = join(root, file.rel), slug = slugOf(file.rel);
      for (const [rel, bytes] of [['people/alice-example.md', ALICE], [file.rel, file.bytes]] as const) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), bytes);
      }
      commitAll(root, 'pages');
      await sync(engine);
      if (removed === 'in Git') git(root, 'rm', '-q', '--', file.rel);
      else if (file === STUB) await withEnv({ GBRAIN_AUDIT_DIR: join(root, '..', 'audit') }, () => runExtractFacts(engine, { sourceId: 'default', brainDir: root }));
      else await call(ctx, 'delete_page', { slug, request_id: randomUUID(), expected_revision: (await call(ctx, 'get_page', { slug })).revision, wait_ms: 30_000 });
      await settleManagedGitEffects(engine);
      commitAll(root, 'page gone');
      await sync(engine);
      expect({ file: existsSync(path), rows: await rows(engine, slug) }).toEqual({ file: false, rows: [false] });
      const deleting = git(root, 'rev-list', '-n', '1', 'HEAD', '--', file.rel);
      await run({ engine, ctx, root, path, slug, putBack: () => { git(root, 'checkout', `${deleting}^`, '--', file.rel); } });
    }, { ...(backend === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {}), setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 240_000);

  for (const [how, file] of [['an agent deleted its page', PLAN], ['the dream cycle retired its page', STUB]] as const) {
    brain(`a file put back after ${how} stays, not committed yet`, file, async ({ engine, path, slug, putBack }) => {
      putBack();
      await purgeDeletedPagesForCycle(engine, 0);
      expect({ file: existsSync(path) && readFileSync(path, 'utf8'), rows: await rows(engine, slug) }).toEqual({ file: file.bytes, rows: [] });
    });
  }

  brain('a file put back after the user removed it in Git stays, and its page is back once it is committed', PLAN, async ({ engine, root, path, slug, putBack }) => {
    putBack();
    await purgeDeletedPagesCoordinated(engine, 0);
    expect({ file: existsSync(path) && readFileSync(path, 'utf8'), rows: await rows(engine, slug) }).toEqual({ file: PLAN.bytes, rows: [] });
    commitAll(root, 'plan is back');
    await sync(engine);
    expect({ file: readFileSync(path, 'utf8'), rows: await rows(engine, slug) }).toEqual({ file: PLAN.bytes, rows: [true] });
  }, 'in Git');

  brain('a page the user removed in Git stays deleted while its file stays gone', PLAN, async ({ engine, path, slug }) => {
    await purgeDeletedPagesCoordinated(engine, 0);
    await sync(engine);
    expect({ file: existsSync(path), rows: await rows(engine, slug) }).toEqual({ file: false, rows: [] });
  }, 'in Git');

  brain('a file put back stays after a save under the retired name went to the page that has its text', STUB, async ({ engine, ctx, path, slug, putBack }) => {
    const saved = await call(ctx, 'put_page', { slug, content: ALICE, request_id: randomUUID(), wait_ms: 30_000,
      expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision }).catch(error => ({ status: `refused: ${error.code} ${error.message}` }));
    expect({ status: saved.status, rows: await rows(engine, slug) }).toEqual({ status: 'duplicate', rows: [false] });
    putBack();
    await purgeDeletedPagesForCycle(engine, 0);
    expect({ file: existsSync(path) && readFileSync(path, 'utf8'), rows: await rows(engine, slug) }).toEqual({ file: STUB.bytes, rows: [] });
  });

  for (const committed of [false, true]) brain(`a file put back after the agent repeated its delete stays, ${committed ? 'committed' : 'not committed yet'}`, PLAN, async ({ engine, ctx, root, path, slug, putBack }) => {
    const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
    expect(await call(ctx, 'delete_page', { slug, request_id: randomUUID(), expected_revision: revision, wait_ms: 30_000 })).toMatchObject({ noop: true });
    putBack();
    if (committed) commitAll(root, 'plan is back');
    await purgeDeletedPagesForCycle(engine, 0);
    expect({ file: existsSync(path) && readFileSync(path, 'utf8'), rows: await rows(engine, slug) }).toEqual({ file: PLAN.bytes, rows: [] });
  });

  brain('a private page put back stays private when the user lets it in again', PRIVATE, async ({ engine, ctx, root, path, slug, putBack }) => {
    putBack();
    await purgeDeletedPagesForCycle(engine, 0);
    expect(existsSync(path)).toBe(true);
    commitAll(root, 'plan is back');
    await sync(engine);
    expect(await rows(engine, slug)).toEqual([]);
    const fileDrift = async (expected?: string) => (await repairRunner(engine, { apply: expected !== undefined, logger: ctx.logger })).run('file-drift', await resolveRepairScope(engine, 'default'),
      { explicit: true, sourceFlag: 'default', held: true, side: 'deleted', state: 'purged_differs', prefer: 'file', ...(expected ? { expect: expected } : {}) });
    await fileDrift((await fileDrift()).preview_hash!);
    expect(await rows(engine, slug)).toEqual([true]);
    expect(JSON.stringify(await call(ctx, 'get_page', { slug }))).toContain('Venue');
    const remote = [await call(ctx, 'get_page', { slug }, true).catch(error => ({ refused: error.code })), await call(ctx, 'search', { query: 'Venue' }, true), await call(ctx, 'list_pages', {}, true)];
    expect(JSON.stringify(remote)).not.toMatch(/Venue|offsite-plan/);
  });

  brain('a page whose file stays gone stays deleted', PLAN, async ({ engine, path, slug }) => {
    await purgeDeletedPagesForCycle(engine, 0);
    await sync(engine);
    expect({ file: existsSync(path), rows: await rows(engine, slug) }).toEqual({ file: false, rows: [] });
  });

  brain('gbrain delete --purge still removes the file that was put back', PLAN, async ({ engine, ctx, path, slug, putBack }) => {
    putBack();
    const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
    await call(ctx, 'delete_page', { slug, purge: true, request_id: randomUUID(), expected_revision: revision, wait_ms: 30_000 });
    expect({ file: existsSync(path), rows: await rows(engine, slug) }).toEqual({ file: false, rows: [] });
  });
}
