/**
 * #12648: a `.redirect.yaml` pointer stands for a file already in storage.
 * `files mirror`, `redirect` and `sync` must not treat it as a file of its
 * own, and `files restore` follows a pointer to a pointer (older versions left
 * them) to the original instead of reporting the inner pointer as restored.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectFiles, runFiles } from '../src/commands/files.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { withEnv } from './helpers/with-env.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const pointerTo = (storagePath: string, content: string) => `storage_path: ${storagePath}\nhash: sha256:${sha256(content)}\n`;

function suite(name: string, databaseUrl?: string): void {
  describe(`files commands and redirect pointers (${name})`, () => {
    let engine: BrainEngine;
    let root: string;
    let dir: string;
    let store: string;

    beforeAll(async () => {
      engine = databaseUrl ? new PostgresEngine() : new PGLiteEngine();
      await engine.connect(databaseUrl ? { database_url: databaseUrl } : {});
      await engine.initSchema();
    }, 120_000);
    afterAll(async () => { await engine.disconnect(); });
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'files-pointers-12648-'));
      dir = join(root, 'media');
      store = join(root, 'store');
      for (const d of [dir, store, join(root, '.gbrain')]) mkdirSync(d);
      writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: store } }));
    });
    afterEach(async () => {
      await engine.executeRaw(`DELETE FROM files WHERE filename LIKE 'p12648-%'`);
      rmSync(root, { recursive: true, force: true });
    });

    async function files(...args: string[]): Promise<{ out: string; code: number }> {
      const lines: string[] = [];
      const collect = (...a: unknown[]) => { lines.push(a.join(' ')); };
      const spies = [spyOn(console, 'log').mockImplementation(collect), spyOn(console, 'error').mockImplementation(collect),
        spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT:${code ?? 0}`); }) as never)];
      let code = 0;
      try {
        await withEnv({ GBRAIN_HOME: root }, () => runFiles(engine, args));
      } catch (e) {
        const exit = /^EXIT:(\d+)$/.exec((e as Error).message);
        if (!exit) throw e;
        code = Number(exit[1]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      return { out: lines.join('\n'), code };
    }
    const listed = () => readdirSync(dir).filter(f => !f.startsWith('.')).sort();

    test('sync, mirror and redirect of a redirected folder leave its pointers alone', async () => {
      writeFileSync(join(dir, 'p12648-a.png'), 'a bytes');
      await files('mirror', dir);
      await files('redirect', dir);
      writeFileSync(join(dir, 'p12648-b.png'), 'b bytes');
      writeFileSync(join(dir, 'p12648-c.png.redirect'), 'path: legacy/c.png\n');

      expect((await files('sync', dir, '--dry-run')).out).toContain('1 file(s) would be synced');
      expect((await files('sync', dir)).out).toContain('1 uploaded');
      const rows = await engine.executeRaw<{ filename: string }>(`SELECT filename FROM files WHERE filename LIKE 'p12648-%'`);
      expect(rows.map(r => r.filename)).toEqual(['p12648-b.png']);
      expect(readdirSync(store, { recursive: true }).filter(f => String(f).includes('.redirect'))).toEqual([]);

      expect((await files('mirror', dir)).out).toContain('Mirrored 1 files.');
      expect((await files('redirect', dir)).out).toContain('Redirected 1 files.');
      expect(listed()).toEqual(['p12648-a.png.redirect.yaml', 'p12648-b.png.redirect.yaml', 'p12648-c.png.redirect']);
    });

    test('a name that only contains "redirect" is still a file', () => {
      for (const f of ['redirect-map.png', 'a.redirect.png', 'redirect.yaml', 'notes.md']) writeFileSync(join(dir, f), 'x');
      expect(collectFiles(dir).map(f => f.slice(dir.length + 1))).toEqual(['a.redirect.png', 'redirect-map.png', 'redirect.yaml']);
    });

    test('restore follows a pointer to a pointer to the original, and counts originals', async () => {
      const inner = pointerTo('a.png', 'a bytes');
      const middle = pointerTo('a.png.redirect.yaml', inner);
      writeFileSync(join(store, 'a.png'), 'a bytes');
      writeFileSync(join(store, 'a.png.redirect.yaml'), inner);
      writeFileSync(join(store, 'a.png.redirect.yaml.redirect.yaml'), middle);
      const outer = join(dir, 'a.png.redirect.yaml.redirect.yaml');

      writeFileSync(`${outer}.redirect.yaml`, pointerTo('a.png.redirect.yaml.redirect.yaml', middle));
      expect(await files('restore', dir)).toEqual({ out: 'Restored 1 files.', code: 0 });
      expect(listed()).toEqual(['a.png']);
      expect(readFileSync(join(dir, 'a.png'), 'utf-8')).toBe('a bytes');

      rmSync(join(dir, 'a.png'));
      writeFileSync(join(dir, 'a.png.redirect.yaml'), inner);
      writeFileSync(outer, middle);
      expect(await files('restore', dir)).toEqual({ out: 'Restored 1 files.', code: 0 });
      expect(listed()).toEqual(['a.png']);
    });

    test('two pointers to one pointer restore it once and leave no other file behind', async () => {
      for (const f of ['a', 'b']) {
        writeFileSync(join(store, `${f}.png`), `${f} bytes`);
        writeFileSync(join(store, `${f}.png.redirect.yaml`), pointerTo(`${f}.png`, `${f} bytes`));
        writeFileSync(join(dir, `${f}.png.redirect.yaml.redirect.yaml`), `storage_path: ${f}.png.redirect.yaml\n`);
      }
      writeFileSync(join(dir, 'a.png.redirect.yaml.redirect'), 'storage_path: a.png.redirect.yaml\n');
      expect(await files('restore', dir)).toEqual({ out: 'Restored 2 files.', code: 0 });
      expect(listed()).toEqual(['a.png', 'b.png']);
    });

    test('a restored pointer that names no file is a failure, not a restored file', async () => {
      writeFileSync(join(store, 'a.png.redirect.yaml'), 'bucket: brain-files\n');
      writeFileSync(join(dir, 'a.png.redirect.yaml.redirect.yaml'), 'storage_path: a.png.redirect.yaml\n');
      const { out, code } = await files('restore', dir);
      expect(code).toBe(1);
      expect(out).toContain('Restored 0 files. 1 failed.');
    });

    test('restore fails, and keeps the pointer, when the end of the chain is not in storage', async () => {
      const inner = pointerTo('gone.png', 'gone');
      writeFileSync(join(store, 'gone.png.redirect.yaml'), inner);
      writeFileSync(join(dir, 'gone.png.redirect.yaml.redirect.yaml'), pointerTo('gone.png.redirect.yaml', inner));
      const { out, code } = await files('restore', dir);
      expect(code).toBe(1);
      expect(out).toContain('Restored 0 files. 1 failed.');
      expect(existsSync(join(dir, 'gone.png'))).toBe(false);
      expect(readFileSync(join(dir, 'gone.png.redirect.yaml'), 'utf-8')).toBe(inner);

      writeFileSync(join(dir, 'gone.png.redirect.yaml.redirect.yaml'), pointerTo('gone.png.redirect.yaml', inner));
      expect((await files('restore', dir)).out).toContain('Restored 0 files. 1 failed.');
    });
  });
}

suite('PGLite');

if (process.env.DATABASE_URL) {
  assertSafeE2eDatabaseUrl(process.env.DATABASE_URL);
  suite('Postgres', process.env.DATABASE_URL);
}
