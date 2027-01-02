/**
 * Regression tests for #12105: torn writes on ENOSPC / EFBIG must never leave
 * partial files behind that gbrain later trusts or uploads over the sole copy.
 *
 * Exercises real kernel EFBIG via `ulimit -f` (POSIX RLIMIT_FSIZE) across:
 *   1. `gbrain files restore` followed by `gbrain files mirror`
 *   2. `gbrain files upload-raw` re-banking over an existing banked attachment
 *   3. `acquirePageLock` + `lock.refresh()` in `src/core/page-lock.ts`
 *
 * Synthetic test fixtures only.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { atomicCopyFileSync } from '../src/core/atomic-write.ts';
import { join, resolve } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFiles } from '../src/commands/files.ts';
import { parse as parseYaml } from '../src/core/yaml-lite.ts';
import { acquirePageLock, _setPageLockFsForTests } from '../src/core/page-lock.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const isPosix = process.platform !== 'win32';
const testPosix = isPosix ? test : test.skip;
const testLinux = process.platform === 'linux' ? test : test.skip;

let workDir: string;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
}, 120_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
}, 60_000);

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-12105-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function runWithUlimitBlocks(blocks512: number, script: string, env: Record<string, string>) {
  return spawnSync('sh', ['-c', `ulimit -f ${blocks512} && exec "$0" -e "$1"`, process.execPath, script], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf-8',
  });
}

describe('#12105: files restore atomic write under EFBIG', () => {
  testPosix('failed restore leaves no partial file, names storage_path, and preserves sole cloud copy across mirror', async () => {
    const homeDir = join(workDir, 'home');
    const storageDir = join(workDir, 'storage');
    const mediaDir = join(workDir, 'media');
    mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
    mkdirSync(storageDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });

    // 400 KiB deterministic payload stored as the sole cloud copy.
    const payload = Buffer.alloc(400 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
    const expectedHash = sha256(payload);

    writeFileSync(
      join(homeDir, '.gbrain', 'config.json'),
      JSON.stringify({
        engine: 'pglite',
        storage: { backend: 'local', bucket: 'brain-files', localPath: storageDir },
      }),
    );

    const originalPath = join(mediaDir, 'diagram.png');
    writeFileSync(originalPath, payload);

    // Mirror + redirect using the real files command so storage object + v0.9 breadcrumb match production.
    const stubEngine = { executeRaw: async () => [] } as never;
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      await runFiles(stubEngine, ['mirror', mediaDir]);
      await runFiles(stubEngine, ['redirect', mediaDir]);
    });

    const redirectPath = `${originalPath}.redirect.yaml`;
    expect(existsSync(originalPath)).toBe(false);
    expect(existsSync(redirectPath)).toBe(true);
    const redirectMeta = parseYaml(readFileSync(redirectPath, 'utf-8'));
    expect(redirectMeta.storage_path).toMatch(/^media-[0-9a-f]{12}\/diagram\.png$/);
    const storedFile = join(storageDir, redirectMeta.storage_path);
    expect(existsSync(storedFile)).toBe(true);
    expect(sha256(readFileSync(storedFile))).toBe(expectedHash);

    // Run `files restore` under 128 KiB file-size limit (256 * 512B blocks) → real kernel EFBIG.
    const restoreScript = `
      import { runFiles } from './src/commands/files.ts';
      await runFiles({} as never, ['restore', ${JSON.stringify(mediaDir)}]);
    `;
    const res = runWithUlimitBlocks(256, restoreScript, { GBRAIN_HOME: homeDir });

    // Error log must name the storage path (never "undefined").
    expect(res.stderr).not.toContain('Failed to restore undefined');
    expect(res.stderr).toContain('diagram.png');

    // No truncated originalPath and no leftover temp sibling.
    expect(existsSync(originalPath)).toBe(false);
    expect(existsSync(redirectPath)).toBe(true);
    const entries = readdirSync(mediaDir);
    expect(entries.filter(e => e.includes('.tmp.'))).toEqual([]);

    // Running `files mirror` afterwards MUST NOT overwrite the sole stored copy.
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      await runFiles(stubEngine, ['mirror', mediaDir]);
    });
    const storedAfterMirror = readFileSync(storedFile);
    expect(storedAfterMirror.length).toBe(payload.length);
    expect(sha256(storedAfterMirror)).toBe(expectedHash);

    // Once disk space is back, `files restore` succeeds cleanly.
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      await runFiles(stubEngine, ['restore', mediaDir]);
    });
    expect(existsSync(originalPath)).toBe(true);
    expect(existsSync(redirectPath)).toBe(false);
    expect(sha256(readFileSync(originalPath))).toBe(expectedHash);
  }, 60_000);
});

describe('#12105: files upload-raw staged atomic copy under EFBIG', () => {
  testPosix('failed re-bank under EFBIG preserves existing v1 banked attachment and leaves no temp sibling', async () => {
    const homeDir = join(workDir, 'home');
    const brainRepo = join(workDir, 'brain');
    const stagingDir = join(workDir, 'incoming');
    mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
    mkdirSync(join(brainRepo, 'topics'), { recursive: true });
    mkdirSync(stagingDir, { recursive: true });

    writeFileSync(
      join(brainRepo, 'topics', 'acme-example.md'),
      '---\ntype: topic\ntitle: Acme Example\n---\n\nSynthetic topic page.\n',
    );
    writeFileSync(
      join(homeDir, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', sync: { repo_path: brainRepo } }),
    );

    // Bank v1 (100 KiB PDF — small enough for git-storage sidecar banking).
    const v1 = Buffer.alloc(100 * 1024, 0x41);
    const v1Hash = sha256(v1);
    const attachmentPath = join(stagingDir, 'report.pdf');
    writeFileSync(attachmentPath, v1);

    await engine.setConfig('sync.repo_path', brainRepo);
    await engine.putPage('topics/acme-example', {
      title: 'Acme Example',
      type: 'topic',
      compiled_truth: 'Synthetic topic page.',
      source_path: 'topics/acme-example.md',
    });

    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      await runFiles(engine, ['upload-raw', attachmentPath, '--page', 'topics/acme-example']);
    });

    const bankedDir = join(brainRepo, 'topics', '.raw', 'acme-example');
    const bankedFile = join(bankedDir, 'report.pdf');
    expect(existsSync(bankedFile)).toBe(true);
    expect(sha256(readFileSync(bankedFile))).toBe(v1Hash);

    // Prepare v2 (300 KiB PDF) and attempt re-bank under 200 KiB limit (400 * 512B blocks) → real EFBIG.
    const v2 = Buffer.alloc(300 * 1024, 0x42);
    const v2Path = join(stagingDir, 'v2-dir', 'report.pdf');
    mkdirSync(join(stagingDir, 'v2-dir'), { recursive: true });
    writeFileSync(v2Path, v2);

    const uploadScript = `
      import { runFiles } from './src/commands/files.ts';
      import { createEngine } from './src/core/engine-factory.ts';
      const eng = await createEngine({ engine: 'pglite' });
      await eng.connect({});
      await eng.initSchema();
      try {
        await eng.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await eng.setConfig('sync.repo_path', ${JSON.stringify(brainRepo)});
        await eng.putPage('topics/acme-example', {
          title: 'Acme Example',
          type: 'topic',
          compiled_truth: 'Synthetic topic page.',
          source_path: 'topics/acme-example.md',
        });
        await runFiles(eng, ['upload-raw', ${JSON.stringify(v2Path)}, '--page', 'topics/acme-example']);
      } finally {
        await eng.disconnect();
      }
    `;
    const res = runWithUlimitBlocks(400, uploadScript, { GBRAIN_HOME: homeDir });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('EFBIG');

    // v1 banked file must be completely intact with original bytes & hash; no .tmp. leftovers.
    const afterFailed = readFileSync(bankedFile);
    expect(afterFailed.length).toBe(v1.length);
    expect(sha256(afterFailed)).toBe(v1Hash);
    expect(readdirSync(bankedDir).filter(e => e.includes('.tmp.'))).toEqual([]);

    // Control: without file-size limit, re-banking v2 replaces v1 cleanly.
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      await runFiles(engine, ['upload-raw', v2Path, '--page', 'topics/acme-example']);
    });
    expect(sha256(readFileSync(bankedFile))).toBe(sha256(v2));
  }, 60_000);

  testPosix('atomicCopyFileSync strips setuid/setgid/sticky special bits from source file mode', () => {
    const src = join(workDir, 'special-bits.bin');
    const dst = join(workDir, 'special-bits-copy.bin');
    writeFileSync(src, Buffer.from('synthetic-payload'));
    chmodSync(src, 0o2755);
    atomicCopyFileSync(src, dst);
    expect(statSync(dst).mode & 0o7000).toBe(0);
    expect(readFileSync(dst, 'utf8')).toBe('synthetic-payload');
  });
});

describe('#12105: page-lock safe cleanup on EFBIG / ENOSPC', () => {
  testPosix('acquirePageLock removes 0-byte lockfile on EFBIG so writers are not blocked for 5 minutes', async () => {
    const lockRoot = join(workDir, 'locks');
    mkdirSync(lockRoot, { recursive: true });
    const slug = 'people/alice-example';

    // ulimit -f 0 lets open('wx') create a 0-byte file, then write() fails with kernel EFBIG.
    const acquireScript = `
      import { acquirePageLock } from './src/core/page-lock.ts';
      try {
        await acquirePageLock(${JSON.stringify(slug)}, { lockRoot: ${JSON.stringify(lockRoot)} });
        console.log('UNEXPECTED_ACQUIRED');
        process.exit(2);
      } catch (e: any) {
        console.log('CAUGHT:' + (e?.code ?? e?.message));
      }
    `;
    const res = runWithUlimitBlocks(0, acquireScript, {});
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('CAUGHT:EFBIG');

    // No 0-byte lockfile may remain, and acquiring immediately afterwards must succeed.
    expect(readdirSync(lockRoot)).toEqual([]);
    const handle = await acquirePageLock(slug, { lockRoot });
    expect(handle).not.toBeNull();
    await handle!.release();
  }, 30_000);

  testLinux('refresh() under EFBIG preserves existing lock content and token so release() still unlocks cleanly', async () => {
    const lockRoot = join(workDir, 'locks-refresh');
    mkdirSync(lockRoot, { recursive: true });
    const slug = 'people/bob-example';
    const sha = createHash('sha256').update(slug).digest('hex');
    const lockPath = join(lockRoot, `${sha}.lock`);

    const handle = await acquirePageLock(slug, { lockRoot });
    expect(handle).not.toBeNull();
    const beforeContent = readFileSync(lockPath, 'utf-8');
    expect(beforeContent.trim().split('\n')).toHaveLength(3);

    // Spawn a child that acquires normally, lowers its own RLIMIT_FSIZE to 0 via Linux prlimit,
    // calls refresh(), verifies lockPath is untouched, and verifies release() unlinks it cleanly.
    const refreshScript = `
      import { execFileSync } from 'node:child_process';
      import { existsSync, readFileSync } from 'node:fs';
      import { acquirePageLock } from './src/core/page-lock.ts';
      const handle = await acquirePageLock(${JSON.stringify(slug + '-child')}, { lockRoot: ${JSON.stringify(lockRoot)} });
      if (!handle) { console.log('NO_LOCK'); process.exit(2); }
      const lp = ${JSON.stringify(join(lockRoot, createHash('sha256').update(slug + '-child').digest('hex') + '.lock'))};
      const before = readFileSync(lp, 'utf-8');
      execFileSync('prlimit', ['--pid=' + process.pid, '--fsize=0:']);
      await handle.refresh();
      const afterRefresh = existsSync(lp) ? readFileSync(lp, 'utf-8') : '<MISSING>';
      await handle.release();
      const existsAfterRelease = existsSync(lp);
      console.log(JSON.stringify({ beforeLen: before.length, afterRefreshLen: afterRefresh.length, intact: afterRefresh === before, existsAfterRelease }));
    `;
    const res = spawnSync(process.execPath, ['-e', refreshScript], { cwd: REPO_ROOT, encoding: 'utf-8' });
    await handle!.release();
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.beforeLen).toBeGreaterThan(0);
    expect(out.intact).toBe(true);
    expect(out.existsAfterRelease).toBe(false);
    expect(readdirSync(lockRoot).filter(e => e.includes('.tmp.'))).toEqual([]);
  }, 30_000);

  for (const code of ['ENOSPC', 'EDQUOT', 'EIO'] as const) {
    test(`injected ${code} on acquire removes 0-byte file and allows immediate re-acquire; live holder untouched on EEXIST`, async () => {
      const lockRoot = join(workDir, `locks-${code}`);
      mkdirSync(lockRoot, { recursive: true });
      const slug = `people/alice-${code}`;

      _setPageLockFsForTests({
        writeSync: () => {
          throw Object.assign(new Error(`${code}: injected write failure`), { code, syscall: 'write' });
        },
      });
      try {
        await expect(acquirePageLock(slug, { lockRoot })).rejects.toMatchObject({ code });
        expect(readdirSync(lockRoot)).toEqual([]);
      } finally {
        _setPageLockFsForTests(null);
      }

      // Immediately acquirable once disk space returns.
      const held = await acquirePageLock(slug, { lockRoot });
      expect(held).not.toBeNull();
      const before = readdirSync(lockRoot);
      expect(before).toHaveLength(1);
      const lockFilePath = join(lockRoot, before[0]!);
      const originalContent = readFileSync(lockFilePath, 'utf-8');

      // Second acquirer hitting EEXIST returns null without removing live lock;
      // refresh() hitting injected ENOSPC leaves lock intact so release() still works.
      _setPageLockFsForTests({
        writeSync: () => {
          throw Object.assign(new Error(`${code}: injected write failure`), { code, syscall: 'write' });
        },
      });
      try {
        expect(await acquirePageLock(slug, { lockRoot })).toBeNull();
        await held!.refresh();
        expect(readFileSync(lockFilePath, 'utf-8')).toBe(originalContent);
        expect(readdirSync(lockRoot)).toEqual(before);
      } finally {
        _setPageLockFsForTests(null);
      }

      await held!.release();
      expect(readdirSync(lockRoot)).toEqual([]);
    });
  }
});
