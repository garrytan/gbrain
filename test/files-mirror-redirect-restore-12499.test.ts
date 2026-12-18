/**
 * Regression tests for #12499: prevent silent remote overwrite on basename
 * collisions in `gbrain files mirror`, require SHA-256 verification before
 * unlinking originals in `gbrain files redirect` or replacing/deleting
 * breadcrumbs in `gbrain files restore`, keep legacy breadcrumbs 100%
 * backward-compatible, use the configured backend scheme in redirect targets,
 * and enforce managed-worktree write guards before mutating disk or storage.
 *
 * Synthetic test fixtures only.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { resolveFile } from '../src/core/file-resolver.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { refreshManagedFilesystemRoots } from '../src/core/persistence/filesystem-guard.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { parse as parseYaml, stringify as stringifyYaml } from '../src/core/yaml-lite.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const stubEngine = {} as BrainEngine;

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeBytes(seed: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  for (let i = 0; i < len; i++) buf[i] = (i * 37 + seed * 13 + 5) & 0xff;
  return buf;
}

class ExitError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

async function runFilesCaptured(homeDir: string, args: string[], engine: BrainEngine = stubEngine): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as never);
  let exitCode = 0;
  try {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      await runFiles(engine, args);
    });
  } catch (err) {
    if (err instanceof ExitError) {
      exitCode = err.code;
    } else {
      throw err;
    }
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { exitCode, stdout: logs.join('\n'), stderr: errs.join('\n') };
}

function writeLocalStorageConfig(homeDir: string, storageDir: string, bucket = 'brain-files'): void {
  mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
  writeFileSync(
    join(homeDir, '.gbrain', 'config.json'),
    JSON.stringify({
      engine: 'pglite',
      storage: { backend: 'local', bucket, localPath: storageDir },
    }),
  );
}

describe('#12499: files mirror/redirect/restore collision isolation & SHA-256 verification', () => {
  let workDir: string;
  let homeDir: string;
  let storageDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'gbrain-12499-'));
    homeDir = join(workDir, 'home');
    storageDir = join(workDir, 'store');
    mkdirSync(storageDir, { recursive: true });
    writeLocalStorageConfig(homeDir, storageDir);
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  test('ordering 1 (mirror A -> mirror B -> redirect A -> restore A): isolates folders, uses real backend target scheme, and preserves both files', async () => {
    const dirA = join(workDir, 'attachments', '2023');
    const dirB = join(workDir, 'attachments', '2024');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const bytesA = makeBytes(1, 4096);
    const bytesB = makeBytes(2, 5120);
    const hashA = sha256(bytesA);
    const hashB = sha256(bytesB);

    writeFileSync(join(dirA, 'scan.pdf'), bytesA);
    writeFileSync(join(dirB, 'scan.pdf'), bytesB);

    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['mirror', dirB])).exitCode).toBe(0);

    const markerA = parseYaml(readFileSync(join(dirA, '.supabase'), 'utf-8'));
    const markerB = parseYaml(readFileSync(join(dirB, '.supabase'), 'utf-8'));
    expect(markerA.prefix).toBeTruthy();
    expect(markerB.prefix).toBeTruthy();
    expect(markerA.prefix).not.toBe(markerB.prefix);
    expect(existsSync(join(storageDir, `${markerA.prefix}scan.pdf`))).toBe(true);
    expect(existsSync(join(storageDir, `${markerB.prefix}scan.pdf`))).toBe(true);
    expect(sha256(readFileSync(join(storageDir, `${markerA.prefix}scan.pdf`)))).toBe(hashA);
    expect(sha256(readFileSync(join(storageDir, `${markerB.prefix}scan.pdf`)))).toBe(hashB);

    // Redirect A: original removed, breadcrumb carries real local:// scheme and scoped storage_path.
    const redirA = await runFilesCaptured(homeDir, ['redirect', dirA]);
    expect(redirA.exitCode).toBe(0);
    expect(existsSync(join(dirA, 'scan.pdf'))).toBe(false);
    const ptrAPath = join(dirA, 'scan.pdf.redirect.yaml');
    expect(existsSync(ptrAPath)).toBe(true);
    const ptrA = parseYaml(readFileSync(ptrAPath, 'utf-8'));
    expect(ptrA.storage_path).toBe(`${markerA.prefix}scan.pdf`);
    expect(ptrA.target).toBe(`local://brain-files/${markerA.prefix}scan.pdf`);
    expect(ptrA.hash).toBe(`sha256:${hashA}`);

    // resolveFile can still read redirected A and mirrored B.
    const localStorage = new LocalStorage(storageDir);
    const resolvedA = await resolveFile('attachments/2023/scan.pdf', workDir, localStorage);
    expect(resolvedA.source).toBe('redirect');
    expect(sha256(resolvedA.data)).toBe(hashA);

    // Restore A: exact bytes of A come back, breadcrumb deleted, B untouched.
    const restA = await runFilesCaptured(homeDir, ['restore', dirA]);
    expect(restA.exitCode).toBe(0);
    expect(existsSync(join(dirA, 'scan.pdf'))).toBe(true);
    expect(existsSync(ptrAPath)).toBe(false);
    expect(sha256(readFileSync(join(dirA, 'scan.pdf')))).toBe(hashA);
    expect(sha256(readFileSync(join(storageDir, `${markerB.prefix}scan.pdf`)))).toBe(hashB);
  });

  test('ordering 2 (mirror A -> redirect A -> mirror B -> restore A): second mirror never overwrites sole remote copy of A', async () => {
    const dirA = join(workDir, 'attachments', '2023');
    const dirB = join(workDir, 'attachments', '2024');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const bytesA = makeBytes(3, 6000);
    const bytesB = makeBytes(4, 7000);
    const hashA = sha256(bytesA);
    const hashB = sha256(bytesB);

    writeFileSync(join(dirA, 'scan.pdf'), bytesA);
    writeFileSync(join(dirB, 'scan.pdf'), bytesB);

    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['redirect', dirA])).exitCode).toBe(0);
    expect(existsSync(join(dirA, 'scan.pdf'))).toBe(false);

    // Now mirror B while A has only its remote copy + breadcrumb.
    expect((await runFilesCaptured(homeDir, ['mirror', dirB])).exitCode).toBe(0);

    // Restore A must return A's exact bytes (never B's).
    const restA = await runFilesCaptured(homeDir, ['restore', dirA]);
    expect(restA.exitCode).toBe(0);
    expect(existsSync(join(dirA, 'scan.pdf'))).toBe(true);
    expect(existsSync(join(dirA, 'scan.pdf.redirect.yaml'))).toBe(false);
    expect(sha256(readFileSync(join(dirA, 'scan.pdf')))).toBe(hashA);

    // B's redirect + restore also preserves B's exact bytes.
    expect((await runFilesCaptured(homeDir, ['redirect', dirB])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['restore', dirB])).exitCode).toBe(0);
    expect(sha256(readFileSync(join(dirB, 'scan.pdf')))).toBe(hashB);
  });

  test('same folder basename in different parent paths (client-a/photos vs client-b/photos) never collides in either ordering', async () => {
    const dirA = join(workDir, 'client-a', 'photos');
    const dirB = join(workDir, 'client-b', 'photos');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const bytesA = makeBytes(11, 2048);
    const bytesB = makeBytes(12, 3072);
    const hashA = sha256(bytesA);
    const hashB = sha256(bytesB);

    writeFileSync(join(dirA, 'IMG_0001.jpg'), bytesA);
    writeFileSync(join(dirB, 'IMG_0001.jpg'), bytesB);

    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['redirect', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['mirror', dirB])).exitCode).toBe(0);

    const markerA = parseYaml(readFileSync(join(dirA, '.supabase'), 'utf-8'));
    const markerB = parseYaml(readFileSync(join(dirB, '.supabase'), 'utf-8'));
    expect(markerA.prefix).not.toBe(markerB.prefix);

    expect((await runFilesCaptured(homeDir, ['restore', dirA])).exitCode).toBe(0);
    expect(sha256(readFileSync(join(dirA, 'IMG_0001.jpg')))).toBe(hashA);
    expect(sha256(readFileSync(join(storageDir, `${markerB.prefix}IMG_0001.jpg`)))).toBe(hashB);
  });

  test('mirror refuses to overwrite a live remote object with a different SHA-256 even if two folders share a copied .supabase prefix', async () => {
    const dirA = join(workDir, 'dir-a');
    const dirB = join(workDir, 'dir-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const bytesA = makeBytes(21, 1500);
    const bytesB = makeBytes(22, 1600);
    const hashA = sha256(bytesA);

    writeFileSync(join(dirA, 'scan.pdf'), bytesA);
    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['redirect', dirA])).exitCode).toBe(0);

    // Simulate user copying dirA/.supabase into dirB (same prefix!).
    copyFileSync(join(dirA, '.supabase'), join(dirB, '.supabase'));
    writeFileSync(join(dirB, 'scan.pdf'), bytesB);

    const resB = await runFilesCaptured(homeDir, ['mirror', dirB]);
    expect(resB.exitCode).toBe(1);
    expect(resB.stderr).toMatch(/CONFLICT|refusing to overwrite/i);

    // A's sole remote copy is untouched and restores cleanly.
    const restA = await runFilesCaptured(homeDir, ['restore', dirA]);
    expect(restA.exitCode).toBe(0);
    expect(sha256(readFileSync(join(dirA, 'scan.pdf')))).toBe(hashA);
  });

  test('redirect verifies remote SHA-256 before unlinking: refuses unlink and exits non-zero on remote hash mismatch', async () => {
    const dirA = join(workDir, 'verify-redirect');
    mkdirSync(dirA, { recursive: true });
    const bytesA = makeBytes(31, 2500);
    const hashA = sha256(bytesA);
    const fileA = join(dirA, 'contract.pdf');
    writeFileSync(fileA, bytesA);

    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    const markerA = parseYaml(readFileSync(join(dirA, '.supabase'), 'utf-8'));

    // Tamper with remote object out-of-band.
    writeFileSync(join(storageDir, `${markerA.prefix}contract.pdf`), makeBytes(99, 2500));

    const res = await runFilesCaptured(homeDir, ['redirect', dirA]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/mismatch/i);

    // Local original MUST survive intact and no breadcrumb may be created.
    expect(existsSync(fileA)).toBe(true);
    expect(sha256(readFileSync(fileA))).toBe(hashA);
    expect(existsSync(`${fileA}.redirect.yaml`)).toBe(false);
  });

  test('restore verifies SHA-256 before writing or deleting breadcrumb: refuses wrong bytes and exits non-zero on mismatch', async () => {
    const dirA = join(workDir, 'verify-restore');
    mkdirSync(dirA, { recursive: true });
    const bytesA = makeBytes(41, 3200);
    const fileA = join(dirA, 'receipt.pdf');
    writeFileSync(fileA, bytesA);

    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['redirect', dirA])).exitCode).toBe(0);

    const ptrPath = `${fileA}.redirect.yaml`;
    const ptr = parseYaml(readFileSync(ptrPath, 'utf-8'));

    // Corrupt/overwrite remote object out-of-band.
    writeFileSync(join(storageDir, ptr.storage_path), makeBytes(88, 3200));

    const res = await runFilesCaptured(homeDir, ['restore', dirA]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/SHA-256 mismatch/i);

    // Wrong bytes must NOT be written and breadcrumb must remain intact.
    expect(existsSync(fileA)).toBe(false);
    expect(existsSync(ptrPath)).toBe(true);
  });

  test('restore does not clobber an existing local file when remote bytes fail SHA-256 verification', async () => {
    const dirA = join(workDir, 'verify-restore-existing');
    mkdirSync(dirA, { recursive: true });
    const expectedBytes = makeBytes(42, 1024);
    const existingLocal = makeBytes(43, 1024);
    const wrongRemote = makeBytes(44, 1024);
    const fileA = join(dirA, 'report.pdf');
    const ptrPath = `${fileA}.redirect.yaml`;

    mkdirSync(join(storageDir, 'legacy'), { recursive: true });
    writeFileSync(join(storageDir, 'legacy/report.pdf'), wrongRemote);
    writeFileSync(fileA, existingLocal);
    writeFileSync(
      ptrPath,
      stringifyYaml({
        target: 'local://brain-files/legacy/report.pdf',
        bucket: 'brain-files',
        storage_path: 'legacy/report.pdf',
        size: expectedBytes.length,
        size_human: '1 KB',
        hash: `sha256:${sha256(expectedBytes)}`,
        mime: 'application/pdf',
        uploaded: '2026-12-01T00:00:00.000Z',
      }),
    );

    const res = await runFilesCaptured(homeDir, ['restore', dirA]);
    expect(res.exitCode).toBe(1);
    expect(sha256(readFileSync(fileA))).toBe(sha256(existingLocal));
    expect(existsSync(ptrPath)).toBe(true);
  });

  test('restore fails closed on malformed recorded hash in .redirect.yaml', async () => {
    const dirA = join(workDir, 'malformed-hash');
    mkdirSync(dirA, { recursive: true });
    const fileA = join(dirA, 'doc.pdf');
    const ptrPath = `${fileA}.redirect.yaml`;
    writeFileSync(join(storageDir, 'doc.pdf'), makeBytes(45, 512));
    writeFileSync(
      ptrPath,
      stringifyYaml({
        target: 'local://brain-files/doc.pdf',
        bucket: 'brain-files',
        storage_path: 'doc.pdf',
        hash: 'sha256:not-a-valid-digest',
      }),
    );

    const res = await runFilesCaptured(homeDir, ['restore', dirA]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/invalid recorded hash/i);
    expect(existsSync(fileA)).toBe(false);
    expect(existsSync(ptrPath)).toBe(true);
  });

  test('backward compatibility: legacy flat .redirect.yaml, legacy v0.8 .redirect, hashless pointers, and legacy pre-fix .supabase markers', async () => {
    // 1) Legacy flat .redirect.yaml with valid SHA-256
    const legacyYamlDir = join(workDir, 'legacy-yaml');
    mkdirSync(legacyYamlDir, { recursive: true });
    const flatBytes = makeBytes(51, 900);
    const flatHash = sha256(flatBytes);
    writeFileSync(join(storageDir, 'flat-scan.pdf'), flatBytes);
    writeFileSync(
      join(legacyYamlDir, 'flat-scan.pdf.redirect.yaml'),
      stringifyYaml({
        target: 'supabase://brain-files/flat-scan.pdf',
        bucket: 'brain-files',
        storage_path: 'flat-scan.pdf',
        size: flatBytes.length,
        size_human: '900 B',
        hash: `sha256:${flatHash}`,
        mime: 'application/pdf',
        uploaded: '2026-04-09T00:00:00.000Z',
      }),
    );
    expect((await runFilesCaptured(homeDir, ['restore', legacyYamlDir])).exitCode).toBe(0);
    expect(sha256(readFileSync(join(legacyYamlDir, 'flat-scan.pdf')))).toBe(flatHash);
    expect(existsSync(join(legacyYamlDir, 'flat-scan.pdf.redirect.yaml'))).toBe(false);

    // 2) Legacy v0.8 .redirect with original_hash (mismatch rejected, match accepted)
    const legacyV8Dir = join(workDir, 'legacy-v8');
    mkdirSync(legacyV8Dir, { recursive: true });
    const v8Bytes = makeBytes(52, 800);
    const v8Hash = sha256(v8Bytes);
    mkdirSync(join(storageDir, 'raw'), { recursive: true });
    writeFileSync(join(storageDir, 'raw', 'old.jpg'), makeBytes(99, 800));
    const v8Ptr = join(legacyV8Dir, 'old.jpg.redirect');
    writeFileSync(
      v8Ptr,
      stringifyYaml({
        moved_to: 'supabase',
        bucket: 'brain-files',
        path: 'raw/old.jpg',
        moved_at: '2026-04-09',
        original_hash: `sha256:${v8Hash}`,
      }),
    );
    expect((await runFilesCaptured(homeDir, ['restore', legacyV8Dir])).exitCode).toBe(1);
    expect(existsSync(join(legacyV8Dir, 'old.jpg'))).toBe(false);
    expect(existsSync(v8Ptr)).toBe(true);

    writeFileSync(join(storageDir, 'raw', 'old.jpg'), v8Bytes);
    expect((await runFilesCaptured(homeDir, ['restore', legacyV8Dir])).exitCode).toBe(0);
    expect(sha256(readFileSync(join(legacyV8Dir, 'old.jpg')))).toBe(v8Hash);
    expect(existsSync(v8Ptr)).toBe(false);

    // 3) Hashless legacy .redirect.yaml restores as before
    const hashlessDir = join(workDir, 'legacy-hashless');
    mkdirSync(hashlessDir, { recursive: true });
    const hlBytes = makeBytes(53, 700);
    writeFileSync(join(storageDir, 'no-hash.bin'), hlBytes);
    writeFileSync(
      join(hashlessDir, 'no-hash.bin.redirect.yaml'),
      stringifyYaml({
        target: 'supabase://brain-files/no-hash.bin',
        bucket: 'brain-files',
        storage_path: 'no-hash.bin',
      }),
    );
    expect((await runFilesCaptured(homeDir, ['restore', hashlessDir])).exitCode).toBe(0);
    expect(sha256(readFileSync(join(hashlessDir, 'no-hash.bin')))).toBe(sha256(hlBytes));

    // 4) Legacy pre-fix .supabase marker (no key_version) with flat object in storage:
    //    redirect verifies flat SHA-256 — refuses if overwritten by another folder, succeeds if matching.
    const preFixDir = join(workDir, 'pre-fix-folder');
    mkdirSync(preFixDir, { recursive: true });
    const preFixBytes = makeBytes(54, 1100);
    writeFileSync(join(preFixDir, 'legacy-item.pdf'), preFixBytes);
    writeFileSync(
      join(preFixDir, '.supabase'),
      stringifyYaml({
        synced_at: '2026-04-09T00:00:00.000Z',
        bucket: 'brain-files',
        prefix: 'pre-fix-folder/',
        file_count: 1,
      }),
    );
    // Flat key holds WRONG bytes -> redirect refuses and preserves local original.
    writeFileSync(join(storageDir, 'legacy-item.pdf'), makeBytes(55, 1100));
    expect((await runFilesCaptured(homeDir, ['redirect', preFixDir])).exitCode).toBe(1);
    expect(existsSync(join(preFixDir, 'legacy-item.pdf'))).toBe(true);
    expect(existsSync(join(preFixDir, 'legacy-item.pdf.redirect.yaml'))).toBe(false);

    // Flat key holds MATCHING bytes -> redirect succeeds with storage_path: legacy-item.pdf.
    writeFileSync(join(storageDir, 'legacy-item.pdf'), preFixBytes);
    expect((await runFilesCaptured(homeDir, ['redirect', preFixDir])).exitCode).toBe(0);
    expect(existsSync(join(preFixDir, 'legacy-item.pdf'))).toBe(false);
    const preFixPtr = parseYaml(readFileSync(join(preFixDir, 'legacy-item.pdf.redirect.yaml'), 'utf-8'));
    expect(preFixPtr.storage_path).toBe('legacy-item.pdf');
    expect(preFixPtr.hash).toBe(`sha256:${sha256(preFixBytes)}`);
  });

  test('nested subdirectories, dry-run zero-mutation, and idempotent re-mirror skipping breadcrumbs', async () => {
    const dirA = join(workDir, 'nested-root');
    mkdirSync(join(dirA, 'sub', 'deep'), { recursive: true });
    const bytes = makeBytes(61, 1400);
    const hash = sha256(bytes);
    const nestedFile = join(dirA, 'sub', 'deep', 'chart.png');
    writeFileSync(nestedFile, bytes);

    // mirror --dry-run writes nothing to storage or disk.
    const dryMirror = await runFilesCaptured(homeDir, ['mirror', dirA, '--dry-run']);
    expect(dryMirror.exitCode).toBe(0);
    expect(readdirSync(storageDir)).toEqual([]);
    expect(existsSync(join(dirA, '.supabase'))).toBe(false);

    // Real mirror + idempotent re-mirror.
    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);

    // redirect --dry-run unlinks nothing and writes no breadcrumb.
    const dryRedirect = await runFilesCaptured(homeDir, ['redirect', dirA, '--dry-run']);
    expect(dryRedirect.exitCode).toBe(0);
    expect(existsSync(nestedFile)).toBe(true);
    expect(existsSync(`${nestedFile}.redirect.yaml`)).toBe(false);

    // Real redirect + re-mirror (must skip .redirect.yaml breadcrumb, not upload it!) + restore.
    expect((await runFilesCaptured(homeDir, ['redirect', dirA])).exitCode).toBe(0);
    expect(existsSync(nestedFile)).toBe(false);
    expect((await runFilesCaptured(homeDir, ['mirror', dirA])).exitCode).toBe(0);
    const marker = parseYaml(readFileSync(join(dirA, '.supabase'), 'utf-8'));
    expect(existsSync(join(storageDir, `${marker.prefix}sub/deep/chart.png`))).toBe(true);
    expect(existsSync(join(storageDir, `${marker.prefix}sub/deep/chart.png.redirect.yaml`))).toBe(false);
    expect(existsSync(join(storageDir, 'sub/deep/chart.png.redirect.yaml'))).toBe(false);

    expect((await runFilesCaptured(homeDir, ['restore', dirA])).exitCode).toBe(0);
    expect(existsSync(nestedFile)).toBe(true);
    expect(sha256(readFileSync(nestedFile))).toBe(hash);
  });

  test('end-to-end CLI subprocess reproduces #12499 flow cleanly with exit 0 and intact bytes', () => {
    const cliHome = join(workDir, 'cli-home');
    const cliStore = join(workDir, 'cli-store');
    const dir2023 = join(workDir, 'cli-2023');
    const dir2024 = join(workDir, 'cli-2024');
    mkdirSync(cliStore, { recursive: true });
    mkdirSync(dir2023, { recursive: true });
    mkdirSync(dir2024, { recursive: true });

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ['src/cli.ts', ...args], {
        cwd: REPO_ROOT,
        env: { ...process.env, GBRAIN_HOME: cliHome },
        encoding: 'utf-8',
      });

    expect(runCli(['init', '--pglite', '--no-embedding']).status).toBe(0);
    const cfgPath = join(cliHome, '.gbrain', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    cfg.storage = { backend: 'local', bucket: 'brain-files', localPath: cliStore };
    writeFileSync(cfgPath, JSON.stringify(cfg));

    const bytes2023 = makeBytes(71, 40_000);
    const bytes2024 = makeBytes(72, 50_000);
    const hash2023 = sha256(bytes2023);
    writeFileSync(join(dir2023, 'scan.pdf'), bytes2023);
    writeFileSync(join(dir2024, 'scan.pdf'), bytes2024);

    expect(runCli(['files', 'mirror', dir2023]).status).toBe(0);
    expect(runCli(['files', 'mirror', dir2024]).status).toBe(0);
    expect(runCli(['files', 'redirect', dir2023]).status).toBe(0);
    expect(existsSync(join(dir2023, 'scan.pdf'))).toBe(false);
    expect(runCli(['files', 'restore', dir2023]).status).toBe(0);
    expect(sha256(readFileSync(join(dir2023, 'scan.pdf')))).toBe(hash2023);
  }, 60_000);

  async function assertManagedGuardsOnEngine(engine: BrainEngine): Promise<void> {
    const tag = randomUUID().slice(0, 8);
    const mirrorSourceId = `managed-mirror-${tag}`;
    const redirectSourceId = `managed-redirect-${tag}`;
    const restoreSourceId = `managed-restore-${tag}`;

    const mirrorRoot = join(workDir, mirrorSourceId);
    const redirectRoot = join(workDir, redirectSourceId);
    const restoreRoot = join(workDir, restoreSourceId);
    const mirrorDir = join(mirrorRoot, 'attachments');
    const redirectDir = join(redirectRoot, 'attachments');
    const restoreDir = join(restoreRoot, 'attachments');
    mkdirSync(mirrorDir, { recursive: true });
    mkdirSync(redirectDir, { recursive: true });
    mkdirSync(restoreDir, { recursive: true });

    const mirrorFile = join(mirrorDir, 'scan.pdf');
    const redirectFile = join(redirectDir, 'scan.pdf');
    const restoreFile = join(restoreDir, 'scan.pdf');
    writeFileSync(mirrorFile, makeBytes(81, 1024));
    writeFileSync(redirectFile, makeBytes(82, 1024));
    writeFileSync(restoreFile, makeBytes(83, 1024));

    // Seed redirectDir (mirrored) and restoreDir (mirrored + redirected) BEFORE claiming worktrees.
    const mirrorStore = join(workDir, `store-mirror-${tag}`);
    const sharedStore = join(workDir, `store-shared-${tag}`);
    mkdirSync(mirrorStore, { recursive: true });
    mkdirSync(sharedStore, { recursive: true });
    const mirrorHome = join(workDir, `home-mirror-${tag}`);
    const sharedHome = join(workDir, `home-shared-${tag}`);
    writeLocalStorageConfig(mirrorHome, mirrorStore);
    writeLocalStorageConfig(sharedHome, sharedStore);

    expect((await runFilesCaptured(sharedHome, ['mirror', redirectDir], engine)).exitCode).toBe(0);
    expect((await runFilesCaptured(sharedHome, ['mirror', restoreDir], engine)).exitCode).toBe(0);
    expect((await runFilesCaptured(sharedHome, ['redirect', restoreDir], engine)).exitCode).toBe(0);

    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    for (const [sid, root] of [
      [mirrorSourceId, mirrorRoot],
      [redirectSourceId, redirectRoot],
      [restoreSourceId, restoreRoot],
    ] as const) {
      await engine.executeRaw(
        'INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)',
        [sid, root],
      );
      await claimWorktree(engine, sid, root);
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    await refreshManagedFilesystemRoots(engine);

    try {
      // 1) mirror on a managed root refuses BEFORE uploading anything or writing .supabase.
      let mirrorErr: unknown;
      try {
        await runFilesCaptured(mirrorHome, ['mirror', mirrorDir], engine);
      } catch (e) {
        mirrorErr = e;
      }
      expect(mirrorErr).toBeInstanceOf(OperationError);
      expect((mirrorErr as OperationError).code).toBe('writer_coordinator_required');
      expect(readdirSync(mirrorStore)).toEqual([]);
      expect(existsSync(join(mirrorDir, '.supabase'))).toBe(false);

      // 2) redirect on a managed root refuses BEFORE creating pointer or unlinking original.
      let redirectErr: unknown;
      try {
        await runFilesCaptured(sharedHome, ['redirect', redirectDir], engine);
      } catch (e) {
        redirectErr = e;
      }
      expect(redirectErr).toBeInstanceOf(OperationError);
      expect((redirectErr as OperationError).code).toBe('writer_coordinator_required');
      expect(existsSync(redirectFile)).toBe(true);
      expect(existsSync(`${redirectFile}.redirect.yaml`)).toBe(false);

      // 3) restore on a managed root refuses BEFORE writing original or unlinking breadcrumb.
      let restoreErr: unknown;
      try {
        await runFilesCaptured(sharedHome, ['restore', restoreDir], engine);
      } catch (e) {
        restoreErr = e;
      }
      expect(restoreErr).toBeInstanceOf(OperationError);
      expect((restoreErr as OperationError).code).toBe('writer_coordinator_required');
      expect(existsSync(restoreFile)).toBe(false);
      expect(existsSync(`${restoreFile}.redirect.yaml`)).toBe(true);
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await refreshManagedFilesystemRoots(engine);
      await disposePersistenceConsumer(engine);
    }
  }

  describe('managed canonical worktree guards (PGLite)', () => {
    let pgliteEngine: PGLiteEngine;

    beforeAll(async () => {
      pgliteEngine = new PGLiteEngine();
      await pgliteEngine.connect({});
      await pgliteEngine.initSchema();
    }, 60_000);

    afterAll(async () => {
      await pgliteEngine.disconnect();
    }, 30_000);

    test('managed canonical worktree guards mirror/redirect/restore before mutating storage or disk (PGLite)', async () => {
      await assertManagedGuardsOnEngine(pgliteEngine);
    }, 60_000);
  });

  const pgTest = process.env.DATABASE_URL ? test : test.skip;
  pgTest('managed canonical worktree guards mirror/redirect/restore before mutating storage or disk (Postgres)', async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    const engine = new PostgresEngine();
    await engine.connect({ database_url: process.env.DATABASE_URL! });
    await engine.initSchema();
    try {
      await assertManagedGuardsOnEngine(engine);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);
});
