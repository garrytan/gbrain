import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { managedSourceAddInput } from '../src/core/persistence/managed-sources.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Example User', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', '-C', root, ...args], { stdio: 'pipe' });
}

for (const backend of testBackends()) describe(`#9871 managed sources add --dry-run manifest preview (${backend})`, () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-add-preview-')));
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await withEnv({ GBRAIN_HOME: dir }, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');
    });
  }, 120_000);

  afterAll(async () => {
    await withEnv({ GBRAIN_HOME: dir }, () => disposePersistenceConsumer(engine));
    if (close) await close();
    else await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('dry-run reports enclosing worktree_path, manifest_scope, and nested warning; refuses unsafe checkout manifest outside subfolder without side effects', async () => {
    const home = join(dir, `home-${randomUUID().slice(0, 8)}`);
    mkdirSync(home, { recursive: true });
    const repo = join(dir, `repo-${randomUUID().slice(0, 8)}`);
    const nested = join(repo, 'notes');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'welcome.md'), '# Welcome\n');
    writeFileSync(join(repo, 'outside.txt'), 'tracked regular file\n');
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'initial');

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host' }, async () => {
      await registerLocalWriter(engine, 'cli');
      const sourceId = `nested-${randomUUID().slice(0, 8)}`;
      const dryInput = { ...managedSourceAddInput({ id: sourceId, localPath: nested, force: true, federated: false }), dryRun: true };
      const preview = await runManagedSourceLifecycle(engine, dryInput) as Record<string, unknown>;
      expect(preview.dry_run).toBe(true);
      expect(preview.worktree_path).toBe(repo);
      expect(preview.manifest_scope).toBe('git');
      expect(String(preview.warning ?? '')).toContain(repo);
      expect(String(preview.warning ?? '')).toContain('--force does not detach');
      expect(existsSync(join(repo, '.gbrain-worktree-root'))).toBe(false);

      // Replace a tracked regular file outside notes/ with a symlink -> manifest must refuse in BOTH dry-run and apply.
      unlinkSync(join(repo, 'outside.txt'));
      symlinkSync('notes/welcome.md', join(repo, 'outside.txt'));

      for (const dryRun of [true, false]) {
        const input = { ...managedSourceAddInput({ id: sourceId, localPath: nested, force: true, federated: false }), dryRun };
        const err = await runManagedSourceLifecycle(engine, input).then(() => null, e => e as { code?: string; message?: string; suggestion?: string });
        expect(err?.code).toBe('writer_manifest_unsafe');
        expect(err?.message).toContain(repo);
        expect(err?.suggestion).toContain('--force does not detach');
        expect(existsSync(join(repo, '.gbrain-worktree-root'))).toBe(false);
        expect(await engine.executeRaw('SELECT id FROM sources WHERE id=$1', [sourceId])).toEqual([]);
      }
    });
  }, 120_000);

  test('checks an already-bound enclosing worktree and keeps plain/createDirectory previews side-effect-free', async () => {
    const home = join(dir, `home-${randomUUID().slice(0, 8)}`);
    mkdirSync(home, { recursive: true });
    const outer = join(dir, `outer-${randomUUID().slice(0, 8)}`);
    const first = join(outer, 'first');
    const inner = join(outer, 'inner');
    mkdirSync(first, { recursive: true });
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(first, 'a.md'), '# First\n');
    writeFileSync(join(outer, 'shared.txt'), 'regular\n');
    git(outer, 'init', '-q');
    git(outer, 'add', '.');
    git(outer, 'commit', '-qm', 'outer');

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host' }, async () => {
      await registerLocalWriter(engine, 'cli');
      const oldId = `outer-${randomUUID().slice(0, 8)}`;
      await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: oldId, path: first });
      expect((await getWorktreeBinding(engine, oldId))?.local_path).toBe(outer);

      writeFileSync(join(inner, 'b.md'), '# Inner\n');
      git(inner, 'init', '-q');
      git(inner, 'add', '.');
      git(inner, 'commit', '-qm', 'inner');

      const newId = `inner-${randomUUID().slice(0, 8)}`;
      const okPreview = await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: newId, path: inner, dryRun: true }) as Record<string, unknown>;
      expect(okPreview.worktree_path).toBe(outer);
      expect(okPreview.manifest_scope).toBe('git');
      expect(String(okPreview.warning ?? '')).toContain(outer);

      // Unsafe symlink in the enclosing worktree refuses the nested add preview too.
      unlinkSync(join(outer, 'shared.txt'));
      symlinkSync('first/a.md', join(outer, 'shared.txt'));
      const err = await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: newId, path: inner, dryRun: true })
        .then(() => null, e => e as { code?: string; message?: string });
      expect(err?.code).toBe('writer_manifest_unsafe');
      expect(err?.message).toContain(outer);

      // Plain directory reports tree scope; createDirectory missing path does not create the folder on dry-run.
      const plain = join(dir, `plain-${randomUUID().slice(0, 8)}`);
      mkdirSync(plain, { recursive: true });
      writeFileSync(join(plain, 'note.md'), '# Note\n');
      expect(await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: `plain-${randomUUID().slice(0, 8)}`, path: plain, dryRun: true }))
        .toMatchObject({ dry_run: true, worktree_path: plain, manifest_scope: 'tree' });

      const missing = join(dir, `missing-${randomUUID().slice(0, 8)}`);
      expect(await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: `miss-${randomUUID().slice(0, 8)}`, path: missing, createDirectory: true, dryRun: true }))
        .toMatchObject({ dry_run: true, worktree_path: missing });
      expect(existsSync(missing)).toBe(false);
    });
  }, 120_000);
});
