/**
 * Removing or purging a source deletes the stored objects of its attachments, as a page purge deletes its page's.
 * A source delete takes the source's files rows with it (files -> sources cascade), so an object it leaves is named by
 * no row: `gbrain files list`, `files verify` and `file_url` never reach it again. Objects of another source stay, and
 * so does the object under the path of a git-lane, image or unstamped legacy row (that key can hold the file's
 * `gbrain files mirror` copy). `--keep-storage` keeps them all.
 *
 * Classic (unmanaged) PGLite brain with attachments uploaded by the real `file_upload` operation, and a managed brain
 * with backend-lane rows written directly; the local storage backend in a temp directory, named by the config file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { purgeExpiredSources } from '../src/core/destructive-guard.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { runSources } from '../src/commands/sources.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { withEnv } from './helpers/with-env.ts';

/** Every object key under the local store. */
function storedObjects(store: string, dir = store): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? storedObjects(store, path) : [path.slice(store.length + 1)];
  }).sort();
}

/** Writes the config file loadConfig() reads under GBRAIN_HOME, naming the local store. */
function writeStorageConfig(home: string, store: string): void {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', localPath: store } }));
}

/** A files row the way a lane other than the storage backend records it, with an object under the same key in the store. */
async function nonBackendRow(engine: BrainEngine, store: string, sourceId: string, path: string, metadata: Record<string, unknown>): Promise<void> {
  mkdirSync(join(store, path, '..'), { recursive: true });
  writeFileSync(join(store, path), `mirror copy of ${path}\n`);
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, filename, storage_path, content_hash, metadata) VALUES ($1, NULL, 'x', $2, 'sha256:0', $3::jsonb)`,
    [sourceId, path, JSON.stringify(metadata)]);
}

describe('classic brain', () => {
  let engine: PGLiteEngine;
  let root: string;
  let store: string;
  let env: Record<string, string>;

  /** A registered source with two pages, each with an attachment uploaded through file_upload. */
  async function sourceWithAttachments(id: string, archive: 'active' | 'archived' | 'expired' = 'active'): Promise<void> {
    const window = archive === 'active' ? 'false, NULL, NULL'
      : archive === 'archived' ? "true, now(), now() + interval '72 hours'"
      : "true, now() - interval '73 hours', now() - interval '1 hour'";
    const checkout = join(root, 'checkouts', id);
    mkdirSync(checkout, { recursive: true });
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, archived, archived_at, archive_expires_at) VALUES ($1, $1, $2, ${window})`, [id, checkout]);
    const ctx = { engine, config: { engine: 'pglite', storage: { backend: 'local', localPath: store } }, remote: false, dryRun: false,
      sourceId: id, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    for (const [slug, name] of [[`${id}/one`, 'scan.pdf'], [`${id}/two`, 'photo.png']]) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Page ${slug}.`, timeline: '' }, { sourceId: id });
      const file = join(root, 'uploads', slug, name);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, `attachment ${name} of ${slug}\n`);
      expect(await operationsByName.file_upload!.handler(ctx, { path: file, page_slug: slug })).toMatchObject({ status: 'uploaded' });
    }
  }

  const objectsOf = (id: string) => storedObjects(store).filter(path => path.startsWith(`${id}/`));
  const rowsOf = async (id: string) =>
    (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM files WHERE source_id = $1', [id]))[0]!.n;

  /** runSources ends a refused command with process.exit; turn that into a throw so a refusal fails the test. */
  async function sources(args: string[]): Promise<void> {
    const exit = process.exit;
    process.exit = ((code?: number) => { throw new Error(`gbrain sources ${args.join(' ')} exited ${code}`); }) as typeof process.exit;
    try { await withEnv(env, () => runSources(engine, args)); } finally { process.exit = exit; }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-source-objects-'));
    store = join(root, 'store');
    mkdirSync(store);
    writeStorageConfig(root, store);
    // `sources remove` also tears down `sources harden` scaffolding; a crontab stand-in keeps it off the real table.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'crontab'), '#!/bin/sh\ncase "$1" in\n  -l) [ -f "$CRONTAB_FILE" ] && cat "$CRONTAB_FILE" || exit 1 ;;\n  -) cat > "$CRONTAB_FILE" ;;\n  *) exit 2 ;;\nesac\n', { mode: 0o755 });
    env = { GBRAIN_HOME: root, PATH: `${bin}:${process.env.PATH ?? ''}`, CRONTAB_FILE: join(root, 'crontab.txt') };
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await sourceWithAttachments('keepme');
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  test('gbrain sources remove deletes the removed source\'s stored attachments and keeps other sources\' and other lanes\'', async () => {
    await sourceWithAttachments('viaremove');
    await nonBackendRow(engine, store, 'viaremove', 'viaremove/mirrored/repo-image.png', {});
    await nonBackendRow(engine, store, 'viaremove', 'viaremove/mirrored/raw.pdf', { storage: 'git' });
    expect(objectsOf('viaremove')).toEqual(['viaremove/mirrored/raw.pdf', 'viaremove/mirrored/repo-image.png', 'viaremove/one/scan.pdf', 'viaremove/two/photo.png']);
    await sources(['remove', 'viaremove', '--confirm-destructive']);
    expect(await rowsOf('viaremove')).toBe(0);
    expect(objectsOf('viaremove')).toEqual(['viaremove/mirrored/raw.pdf', 'viaremove/mirrored/repo-image.png']);
    expect(objectsOf('keepme')).toEqual(['keepme/one/scan.pdf', 'keepme/two/photo.png']);
  });

  test('gbrain sources purge <id> deletes an archived source\'s stored attachments', async () => {
    await sourceWithAttachments('viapurge', 'archived');
    await sources(['purge', 'viapurge', '--confirm-destructive']);
    expect(await rowsOf('viapurge')).toBe(0);
    expect(objectsOf('viapurge')).toEqual([]);
  });

  test('the expired-archive purge deletes the purged source\'s stored attachments', async () => {
    await sourceWithAttachments('viasweep', 'expired');
    const result = await withEnv(env, () => purgeExpiredSources(engine));
    expect(result.purged).toEqual(['viasweep']);
    expect(objectsOf('viasweep')).toEqual([]);
  });

  test('the sources_remove operation deletes the removed source\'s stored attachments', async () => {
    await sourceWithAttachments('viaop');
    await withEnv(env, () => removeSource(engine, { id: 'viaop', confirmDestructive: true }));
    expect(await rowsOf('viaop')).toBe(0);
    expect(objectsOf('viaop')).toEqual([]);
  });

  test('--keep-storage keeps them, and so does a refused remove', async () => {
    await sourceWithAttachments('kept');
    await expect(sources(['remove', 'kept'])).rejects.toThrow('exited 5');
    expect(objectsOf('kept')).toEqual(['kept/one/scan.pdf', 'kept/two/photo.png']);
    await sources(['remove', 'kept', '--confirm-destructive', '--keep-storage']);
    expect(await rowsOf('kept')).toBe(0);
    expect(objectsOf('kept')).toEqual(['kept/one/scan.pdf', 'kept/two/photo.png']);
    expect(objectsOf('keepme')).toEqual(['keepme/one/scan.pdf', 'keepme/two/photo.png']);
  });
});

describe('managed brain', () => {
  /** Backend-lane rows of `sourceId`, written the way file_upload records them, with their objects in the store. */
  async function backendRows(engine: BrainEngine, store: string, sourceId: string): Promise<void> {
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([sourceId])]);
      for (const name of ['scan.pdf', 'photo.png']) {
        const path = `${sourceId}/page/${name}`;
        mkdirSync(join(store, sourceId, 'page'), { recursive: true });
        writeFileSync(join(store, path), `attachment ${name}\n`);
        await tx.executeRaw(
          `INSERT INTO files (source_id, page_slug, filename, storage_path, content_hash, metadata) VALUES ($1, $2, $3, $4, 'sha256:0', '{"storage":"local"}'::jsonb)`,
          [sourceId, `${sourceId}/page`, name, path]);
      }
    });
  }

  test('the source lifecycle remove (gbrain sources remove), the sources_remove operation and the expired-archive purge delete the stored attachments', async () => {
    await managedBrain(async ({ engine, root }) => {
      const store = join(root, '..', 'store');
      mkdirSync(store);
      writeStorageConfig(process.env.GBRAIN_HOME!, store);
      for (const id of ['viacli', 'viaop', 'viasweep', 'keptcli', 'keepme']) {
        const checkout = join(root, '..', id);
        mkdirSync(checkout);
        expect(await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: id, path: checkout })).toMatchObject({ state: 'committed' });
        await backendRows(engine, store, id);
      }
      expect(await runPersistenceAdministration(engine, 'source_lifecycle', { action: 'remove', source_id: 'viacli', confirm_destructive: true }))
        .toMatchObject({ state: 'committed' });
      await removeSource(engine, { id: 'viaop', confirmDestructive: true });
      expect(await runManagedSourceLifecycle(engine, { operation: 'archive', sourceId: 'viasweep' })).toMatchObject({ state: 'committed' });
      await engine.executeRaw("UPDATE sources SET archive_expires_at = now() - interval '1 hour' WHERE id = 'viasweep'");
      expect((await purgeExpiredSources(engine)).purged).toEqual(['viasweep']);
      // gbrain sources remove keptcli --confirm-destructive --keep-storage
      const { params } = parseSourceLifecycleArgs(['remove', 'keptcli', '--confirm-destructive', '--keep-storage']);
      expect(params).toMatchObject({ action: 'remove', source_id: 'keptcli', confirm_destructive: true, keep_storage: true });
      expect(await runPersistenceAdministration(engine, 'source_lifecycle', params)).toMatchObject({ state: 'committed' });
      expect(storedObjects(store)).toEqual(['keepme/page/photo.png', 'keepme/page/scan.pdf', 'keptcli/page/photo.png', 'keptcli/page/scan.pdf']);
    });
  }, 120_000);
});
