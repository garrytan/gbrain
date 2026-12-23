/**
 * #12630: Fail-closed PGLite leftover deletion guard.
 *
 * Proves that `pglite_leftovers` NEVER offers `rm -rf` for a bare ungraduated
 * `brain.pglite` (after `gbrain config set database_url`, `gbrain init --url`,
 * or hand-editing `config.json`), and ONLY offers `rm -rf` on positive proof of
 * migration: a graduation retained copy backed by a matching tombstone, or a
 * valid, non-symlink, non-stale legacy migration receipt.
 *
 * Dual-engine: filesystem/unit tests always run; end-to-end Postgres CLI tests
 * run whenever `DATABASE_URL` is set (registered in `test/postgres-unit-arms.txt`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assessPgliteLeftovers,
  clearLegacyMigrationReceipt,
  GRADUATED_COPY_RE,
  hasValidGraduationTombstone,
  LEGACY_MIGRATION_RECEIPT_NAME,
  maybeWriteLegacyMigrationReceipt,
  readLegacyMigrationReceipt,
  stampLegacyMigrationReceiptAfterClose,
  writeLegacyMigrationReceipt,
} from '../src/core/pglite-leftovers-check.ts';
import { verifyTarget } from '../src/commands/migrate-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

describe('#12630 positive-proof migration gate (filesystem unit)', () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-12630-unit-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const makeStore = (dirName: string, fileSize = 2048): { home: string; store: string } => {
    const home = join(root, dirName);
    const store = join(home, 'brain.pglite');
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, 'PG_VERSION'), Buffer.alloc(fileSize, 65));
    return { home, store };
  };

  test('bare brain.pglite without proof fails closed (migration_proven=false, no rm -rf)', () => {
    const { home, store } = makeStore('bare-store');
    const a = assessPgliteLeftovers('postgres', home);
    expect(a.status).toBe('warn');
    expect(a.migration_proven).toBe(false);
    expect(a.leftovers).toHaveLength(1);
    expect(a.leftovers[0]?.path).toBe(store);
    expect(a.message).not.toContain('rm -rf');
    expect(a.message).not.toContain('safe to delete by hand');
    expect(a.message).toContain('no graduation tombstone or legacy migration receipt');
    expect(a.message).toContain(`du -sh ${store}`);
  });

  test('valid fresh legacy migration receipt proves migration (migration_proven=true)', () => {
    const { home, store } = makeStore('legacy-proven');
    expect(writeLegacyMigrationReceipt(store)).toBe(true);
    expect(readLegacyMigrationReceipt(store)?.receipt.kind).toBe('legacy_pglite_to_postgres');
    const a = assessPgliteLeftovers('postgres', home);
    expect(a.status).toBe('warn');
    expect(a.migration_proven).toBe(true);
    expect(a.message).toContain(`rm -rf ${store}`);
  });

  test("the printed rm -rf removes the store and nothing else, with a space or an apostrophe in the path (#13611)", () => {
    for (const name of ['Brain backup', "Alice's brain"]) {
      const { home, store } = makeStore(join(name, '.gbrain'));
      // What an unquoted path would remove: the folder named by the first word.
      const bystander = join(root, name.split(' ')[0]!.replace("'", ''));
      mkdirSync(bystander, { recursive: true });
      expect(writeLegacyMigrationReceipt(store)).toBe(true);
      const message = assessPgliteLeftovers('postgres', home).message;
      const run = (command: string) => spawnSync('sh', ['-c', command], { cwd: root, encoding: 'utf8' });
      const preview = run(/Preview: (du -sh .+?); then,/.exec(message)![1]!);
      const removal = run(/user agrees: (rm -rf .+)\.$/.exec(message)![1]!);
      expect({ previewed: preview.stdout.trimEnd().split('\t')[1], removal: removal.status, store: existsSync(store), bystander: existsSync(bystander) })
        .toEqual({ previewed: store, removal: 0, store: false, bystander: true });
    }
  });

  test('the printed config set and du name a path with a space as one word (#13611)', () => {
    const { home, store } = makeStore(join('Bare backup', '.gbrain'));
    const { message } = assessPgliteLeftovers('postgres', home);
    const words = (command: string) => spawnSync('sh', ['-c', `for w in ${command}; do echo "$w"; done`], { encoding: 'utf8' }).stdout.trimEnd().split('\n');
    expect(words(/\((gbrain config set database_path .+?)\), check/.exec(message)![1]!)).toEqual(['gbrain', 'config', 'set', 'database_path', store]);
    expect(words(/Preview: (du -sh .+)\.$/.exec(message)![1]!)).toEqual(['du', '-sh', store]);
  });

  test('corrupt, symlinked, wrong-path, or stale legacy migration receipts fail closed', () => {
    // 1. Corrupt JSON receipt
    const { home: hCorrupt, store: sCorrupt } = makeStore('corrupt-receipt');
    writeFileSync(join(sCorrupt, LEGACY_MIGRATION_RECEIPT_NAME), '{not-valid-json');
    expect(assessPgliteLeftovers('postgres', hCorrupt).migration_proven).toBe(false);

    // 2. Symlinked receipt
    const { home: hSym, store: sSym } = makeStore('symlink-receipt');
    const outsideReceipt = join(root, 'outside-receipt.json');
    writeFileSync(outsideReceipt, JSON.stringify({ version: 1, kind: 'legacy_pglite_to_postgres', migrated_at: new Date().toISOString(), source_path: sSym }));
    symlinkSync(outsideReceipt, join(sSym, LEGACY_MIGRATION_RECEIPT_NAME));
    expect(assessPgliteLeftovers('postgres', hSym).migration_proven).toBe(false);

    // 3. Receipt copied from another store path
    const { home: hCopied, store: sCopied } = makeStore('copied-receipt');
    writeFileSync(join(sCopied, LEGACY_MIGRATION_RECEIPT_NAME), JSON.stringify({
      version: 1,
      kind: 'legacy_pglite_to_postgres',
      migrated_at: new Date().toISOString(),
      source_path: '/tmp/some-other-brain/brain.pglite',
    }));
    expect(assessPgliteLeftovers('postgres', hCopied).migration_proven).toBe(false);

    // 4. Stale receipt: store was reopened and modified after receipt timestamp
    const { home: hStale, store: sStale } = makeStore('stale-receipt');
    const oldDate = new Date(Date.now() - 60_000);
    expect(writeLegacyMigrationReceipt(sStale, oldDate)).toBe(true);
    utimesSync(join(sStale, LEGACY_MIGRATION_RECEIPT_NAME), oldDate, oldDate);
    // Touch a store file "now" (> 5s after the receipt)
    const nowDate = new Date();
    writeFileSync(join(sStale, 'new-page-wal'), 'updated-data');
    utimesSync(join(sStale, 'new-page-wal'), nowDate, nowDate);
    const aStale = assessPgliteLeftovers('postgres', hStale);
    expect(aStale.status).toBe('warn');
    expect(aStale.migration_proven).toBe(false);
    expect(aStale.message).not.toContain('rm -rf');
  });

  test('graduation retained copy requires a valid matching regular-file tombstone', () => {
    // 1. Valid tombstone + retained dir -> proven
    const homeOk = join(root, 'grad-proven');
    mkdirSync(homeOk, { recursive: true });
    const dataDirOk = join(homeOk, 'brain.pglite');
    const retainedOk = `${dataDirOk}.graduated-run-42`;
    mkdirSync(retainedOk, { recursive: true });
    writeFileSync(join(retainedOk, 'PG_VERSION'), '17');
    writeFileSync(dataDirOk, JSON.stringify({ kind: 'gbrain-engine-graduated', runId: 'run-42', movedTo: retainedOk }));
    expect(hasValidGraduationTombstone(retainedOk)).toBe(true);
    const aOk = assessPgliteLeftovers('postgres', homeOk);
    expect(aOk.status).toBe('warn');
    expect(aOk.migration_proven).toBe(true);
    expect(aOk.retained?.map((r) => r.path)).toEqual([retainedOk]);

    // 2. Orphan .graduated-* WITHOUT tombstone -> NOT claimed as proven retained copy
    const homeOrphan = join(root, 'grad-orphan');
    mkdirSync(homeOrphan, { recursive: true });
    const retainedOrphan = join(homeOrphan, 'brain.pglite.graduated-run-99');
    mkdirSync(retainedOrphan, { recursive: true });
    writeFileSync(join(retainedOrphan, 'PG_VERSION'), '17');
    expect(hasValidGraduationTombstone(retainedOrphan)).toBe(false);
    const aOrphan = assessPgliteLeftovers('postgres', homeOrphan);
    expect(aOrphan.retained ?? []).toHaveLength(0);
    expect(aOrphan.status).toBe('ok');

    // 3. Mismatched runId in tombstone -> NOT proven
    const homeMismatch = join(root, 'grad-mismatch');
    mkdirSync(homeMismatch, { recursive: true });
    const dataDirMis = join(homeMismatch, 'brain.pglite');
    const retainedMis = `${dataDirMis}.graduated-run-2`;
    mkdirSync(retainedMis, { recursive: true });
    writeFileSync(dataDirMis, JSON.stringify({ kind: 'gbrain-engine-graduated', runId: 'run-1', movedTo: retainedMis }));
    expect(hasValidGraduationTombstone(retainedMis)).toBe(false);
    expect(assessPgliteLeftovers('postgres', homeMismatch).retained ?? []).toHaveLength(0);

    // 4. Symlinked tombstone -> NOT proven
    const homeSym = join(root, 'grad-symlink-tombstone');
    mkdirSync(homeSym, { recursive: true });
    const dataDirSym = join(homeSym, 'brain.pglite');
    const retainedSym = `${dataDirSym}.graduated-run-3`;
    mkdirSync(retainedSym, { recursive: true });
    const externalTomb = join(root, 'external-valid-tombstone.json');
    writeFileSync(externalTomb, JSON.stringify({ kind: 'gbrain-engine-graduated', runId: 'run-3', movedTo: retainedSym }));
    symlinkSync(externalTomb, dataDirSym);
    expect(hasValidGraduationTombstone(retainedSym)).toBe(false);

    // 5. movedTo pointing at a different directory -> NOT proven
    const homeMoved = join(root, 'grad-moved-mismatch');
    mkdirSync(homeMoved, { recursive: true });
    const dataDirMov = join(homeMoved, 'brain.pglite');
    const retainedMov = `${dataDirMov}.graduated-run-4`;
    const otherDir = join(homeMoved, 'other.graduated-run-4');
    mkdirSync(retainedMov, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(dataDirMov, JSON.stringify({ kind: 'gbrain-engine-graduated', runId: 'run-4', movedTo: otherDir }));
    expect(hasValidGraduationTombstone(retainedMov)).toBe(false);

    // 6. GRADUATED_COPY_RE requires a literal dot before graduated-
    expect(GRADUATED_COPY_RE.test('brain.pglite.graduated-run-1')).toBe(true);
    expect(GRADUATED_COPY_RE.test('brain-graduated-run-1')).toBe(false);
    expect(GRADUATED_COPY_RE.test('brain_graduated-run-1')).toBe(false);
  });

  test('receipt whose file mtime is newer than migrated_at + 5s (e.g. copy/restore without -p) fails closed', () => {
    const { home, store } = makeStore('copied-receipt-mtime');
    const oldDate = new Date(Date.now() - 86_400_000 * 30);
    expect(writeLegacyMigrationReceipt(store, oldDate)).toBe(true);
    // Simulate cp -r / tar without -p setting every file's mtime (including the receipt) to now.
    const nowDate = new Date();
    utimesSync(join(store, 'PG_VERSION'), nowDate, nowDate);
    utimesSync(join(store, LEGACY_MIGRATION_RECEIPT_NAME), nowDate, nowDate);

    const res = assessPgliteLeftovers('postgres', home);
    expect(res.status).toBe('warn');
    expect(res.migration_proven).toBe(false);
    expect(res.message).not.toContain('rm -rf');
  });

  test('valid legacy receipt fails closed when bounded size walk is incomplete', () => {
    const { home, store } = makeStore('incomplete-walk');
    writeFileSync(join(store, 'extra-a'), 'a');
    writeFileSync(join(store, 'extra-b'), 'b');
    expect(writeLegacyMigrationReceipt(store)).toBe(true);

    const res = assessPgliteLeftovers('postgres', home, 1);
    expect(res.status).toBe('warn');
    expect(res.leftovers[0]?.size_incomplete).toBe(true);
    expect(res.migration_proven).toBe(false);
    expect(res.message).not.toContain('rm -rf');
  });

  test('maybeWriteLegacyMigrationReceipt writes only for pglite->postgres, and clearLegacyMigrationReceipt removes regular receipts only', () => {
    const { store: s1 } = makeStore('matrix-pglite-pg');
    maybeWriteLegacyMigrationReceipt('pglite', 'postgres', s1);
    expect(readLegacyMigrationReceipt(s1)).not.toBeNull();
    expect(clearLegacyMigrationReceipt(s1)).toBe(true);
    expect(readLegacyMigrationReceipt(s1)).toBeNull();

    const { store: s2 } = makeStore('matrix-pg-pglite');
    maybeWriteLegacyMigrationReceipt('postgres', 'pglite', s2);
    expect(readLegacyMigrationReceipt(s2)).toBeNull();

    const { store: s3 } = makeStore('matrix-pglite-pglite');
    maybeWriteLegacyMigrationReceipt('pglite', 'pglite', s3);
    expect(readLegacyMigrationReceipt(s3)).toBeNull();

    // Symlink receipt must not be unlinked by clearLegacyMigrationReceipt.
    const { store: s4 } = makeStore('matrix-symlink');
    const outside = join(root, 'outside-clear-target.json');
    writeFileSync(outside, '{}');
    symlinkSync(outside, join(s4, LEGACY_MIGRATION_RECEIPT_NAME));
    expect(clearLegacyMigrationReceipt(s4)).toBe(false);

    // Symlinked storeDir (including trailing slash on POSIX) must not write or unlink inside the symlink target.
    const { store: realTarget } = makeStore('matrix-symlink-dir-real');
    const linkDir = join(root, 'matrix-symlink-dir-link');
    symlinkSync(realTarget, linkDir);
    expect(writeLegacyMigrationReceipt(linkDir)).toBe(false);
    expect(writeLegacyMigrationReceipt(`${linkDir}/`)).toBe(false);
    expect(readLegacyMigrationReceipt(realTarget)).toBeNull();
    expect(writeLegacyMigrationReceipt(realTarget)).toBe(true);
    expect(readLegacyMigrationReceipt(linkDir)).toBeNull();
    expect(readLegacyMigrationReceipt(`${linkDir}/`)).toBeNull();
    expect(clearLegacyMigrationReceipt(linkDir)).toBe(false);
    expect(clearLegacyMigrationReceipt(`${linkDir}/`)).toBe(false);
    expect(readLegacyMigrationReceipt(realTarget)).not.toBeNull();

    // Empty/whitespace paths must fail closed without touching process.cwd().
    expect(writeLegacyMigrationReceipt('')).toBe(false);
    expect(writeLegacyMigrationReceipt('   ')).toBe(false);
    expect(readLegacyMigrationReceipt('')).toBeNull();
    expect(clearLegacyMigrationReceipt('')).toBe(false);
  });

  test('verifyTarget returns false on page/timeline parity mismatch and stampLegacyMigrationReceiptAfterClose holds lock across write', async () => {
    const fakeEngine = (pageCount: number, timelineCount: number | Error) =>
      ({
        getStats: async () => ({ page_count: pageCount, chunk_count: pageCount, embedded_chunks: pageCount }),
        getHealth: async () => ({ embedding_coverage_pct: 100, unembedded_chunks: 0 }),
        executeRaw: async (sql: string) => {
          if (sql.includes('timeline')) {
            if (timelineCount instanceof Error) throw timelineCount;
            return [{ count: String(timelineCount) }];
          }
          return [{ version: '355' }];
        },
        getConfig: async () => '355',
      }) as unknown as Parameters<typeof verifyTarget>[0];

    expect(await verifyTarget(fakeEngine(5, 2), 5, 2)).toBe(true);
    expect(await verifyTarget(fakeEngine(4, 2), 5, 2)).toBe(false);
    expect(await verifyTarget(fakeEngine(5, 1), 5, 2)).toBe(false);
    expect(await verifyTarget(fakeEngine(5, new Error('count failed')), 5, 2)).toBe(false);

    const store = join(root, 'lock-retained-stamp');
    mkdirSync(store, { recursive: true });
    let closedWithLock = false;
    let disconnectCalled = false;
    let receiptExistedBeforeRelease = false;
    const fakeHandle = {
      acquired: true,
      nativeLock: {
        release: async () => {
          receiptExistedBeforeRelease = readLegacyMigrationReceipt(store) !== null;
        },
      },
    } as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof stampLegacyMigrationReceiptAfterClose>[0]['closeRetainingLock']>>>;
    await stampLegacyMigrationReceiptAfterClose(
      {
        disconnect: async () => { disconnectCalled = true; },
        closeRetainingLock: async () => { closedWithLock = true; return fakeHandle; },
      },
      'pglite',
      'postgres',
      store,
    );
    expect(closedWithLock).toBe(true);
    expect(disconnectCalled).toBe(false);
    expect(receiptExistedBeforeRelease).toBe(true);
    expect(readLegacyMigrationReceipt(store)).not.toBeNull();

    // Unlocked/in-memory engine whose closeRetainingLock throws falls back to disconnect() and still stamps receipt
    const fallbackStore = join(root, 'lock-fallback-stamp');
    mkdirSync(fallbackStore, { recursive: true });
    let fallbackDisconnect = false;
    await stampLegacyMigrationReceiptAfterClose(
      {
        disconnect: async () => { fallbackDisconnect = true; },
        closeRetainingLock: async () => { throw new Error('no persistent lock'); },
      },
      'pglite',
      'postgres',
      fallbackStore,
    );
    expect(fallbackDisconnect).toBe(true);
    expect(readLegacyMigrationReceipt(fallbackStore)).not.toBeNull();
  });

  test('reopening a PGLite store via CLI clears any stale legacy migration receipt', () => {
    const home = join(root, 'reopen-clears-receipt');
    mkdirSync(home, { recursive: true });
    const env: Record<string, string> = { ...(process.env as Record<string, string>), GBRAIN_HOME: home, GBRAIN_NO_UPDATE_CHECK: '1' };
    delete env.DATABASE_URL;
    delete env.GBRAIN_DATABASE_URL;
    const initRun = Bun.spawnSync(['bun', CLI, 'init', '--pglite', '--no-embedding', '--non-interactive'], { env, stdout: 'pipe', stderr: 'pipe' });
    expect(initRun.exitCode, initRun.stderr.toString()).toBe(0);
    const storeDir = join(home, '.gbrain', 'brain.pglite');
    expect(writeLegacyMigrationReceipt(storeDir)).toBe(true);
    expect(readLegacyMigrationReceipt(storeDir)).not.toBeNull();

    const statsRun = Bun.spawnSync(['bun', CLI, 'stats', '--json'], { env, stdout: 'pipe', stderr: 'pipe' });
    expect(statsRun.exitCode, statsRun.stderr.toString()).toBe(0);
    expect(readLegacyMigrationReceipt(storeDir)).toBeNull();
  }, 30_000);
});

if (process.env.DATABASE_URL) {
  describe('#12630 end-to-end CLI reproduction on Postgres', () => {
    const work = mkdtempSync(join(tmpdir(), 'gbrain-12630-pg-'));
    const databases: string[] = [];
    let admin: ReturnType<typeof postgres>;

    const dbUrlFor = (name: string): string => {
      const u = new URL(process.env.DATABASE_URL!);
      u.pathname = `/${name}`;
      return u.toString();
    };

    const createScratchDb = async (): Promise<string> => {
      const name = `gbrain_test_12630_${randomUUID().replace(/-/g, '')}`;
      await admin.unsafe(`CREATE DATABASE ${name}`);
      databases.push(name);
      const url = dbUrlFor(name);
      const sql = postgres(url, { max: 1, prepare: false });
      try {
        await sql.unsafe('CREATE EXTENSION IF NOT EXISTS vector');
      } finally {
        await sql.end();
      }
      return url;
    };

    const runCli = (home: string, args: string[], stdin?: string) => {
      const env: Record<string, string> = { ...(process.env as Record<string, string>), GBRAIN_HOME: home, GBRAIN_NO_UPDATE_CHECK: '1' };
      delete env.DATABASE_URL;
      delete env.GBRAIN_DATABASE_URL;
      const r = Bun.spawnSync(['bun', CLI, ...args], {
        env,
        stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : undefined,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };

    beforeAll(() => {
      assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    });

    afterAll(async () => {
      for (const name of databases.reverse()) {
        await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      }
      await admin?.end();
      rmSync(work, { recursive: true, force: true });
    });

    test('gbrain config set database_url over a PGLite brain with pages emits NO rm -rf and keeps pages intact', async () => {
      const home = join(work, 'home-config-set');
      mkdirSync(home, { recursive: true });
      const pgUrl = await createScratchDb();

      expect(runCli(home, ['init', '--pglite', '--no-embedding', '--non-interactive']).code).toBe(0);
      expect(runCli(home, ['put', 'notes/only-copy', '--content-origin', 'user_said'], '---\ntitle: Only Copy\n---\nStored only in PGLite.\n').code).toBe(0);
      expect(runCli(home, ['config', 'set', 'database_url', pgUrl]).code).toBe(0);

      const docRun = runCli(home, ['doctor', '--only', 'pglite_leftovers', '--json']);
      const report = JSON.parse(docRun.stdout) as { checks: Array<{ name: string; status: string; message: string; fix?: unknown; fix_unavailable_reason?: string; details?: Record<string, unknown> }> };
      const check = report.checks.find((c) => c.name === 'pglite_leftovers')!;
      expect(check.status).toBe('warn');
      expect(check.fix).toBeUndefined();
      expect(check.fix_unavailable_reason).toBe('operator_judgement');
      expect(check.details?.migration_proven).toBe(false);
      expect(check.message).not.toContain('rm -rf');

      // Point back at the local PGLite store and verify the only copy is intact.
      const storePath = join(home, '.gbrain', 'brain.pglite');
      expect(runCli(home, ['config', 'set', 'database_path', storePath]).code).toBe(0);
      const statsRun = runCli(home, ['stats', '--json']);
      expect(statsRun.code).toBe(0);
      expect(JSON.parse(statsRun.stdout).page_count).toBe(1);
    }, 120_000);

    test('doctor uses graduation-manifest.json retainedPath only when state is graduated (never rolled_back)', async () => {
      const home = join(work, 'home-rolled-back');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      const pgUrl = await createScratchDb();
      const extDir = join(work, 'external-grad-dir');
      mkdirSync(extDir, { recursive: true });
      const dataDir = join(extDir, 'custom.pglite');
      const retained = `${dataDir}.graduated-run99`;
      mkdirSync(retained, { recursive: true });
      writeFileSync(join(retained, 'PG_VERSION'), '16');
      writeFileSync(dataDir, JSON.stringify({ kind: 'gbrain-engine-graduated', runId: 'run99', movedTo: retained }));
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: pgUrl }));

      // 1. Real GraduationManifest with state: 'graduated' -> detects external retainedPath with fix
      writeFileSync(join(home, '.gbrain', 'graduation-manifest.json'), JSON.stringify({
        runId: 'run99',
        state: 'graduated',
        source: { dataDir, brainId: 'brain-99' },
        target: { host: '127.0.0.1', port: 5432, database: 'gbrain_test' },
        updatedAt: new Date().toISOString(),
      }));
      const gradRun = runCli(home, ['doctor', '--only', 'pglite_leftovers', '--json']);
      const gradReport = JSON.parse(gradRun.stdout) as { checks: Array<{ name: string; status: string; message: string; fix?: unknown; details?: Record<string, unknown> }> };
      const gradCheck = gradReport.checks.find((c) => c.name === 'pglite_leftovers')!;
      expect(gradCheck.status).toBe('warn');
      expect(Array.isArray(gradCheck.details?.retained)).toBe(true);
      expect((gradCheck.details?.retained as Array<{ path: string }>)[0]?.path).toBe(retained);
      expect(gradCheck.fix).toBeDefined();

      // 2. Flipping state to 'rolled_back' -> doctor ignores external retainedPath (status ok, no fix)
      writeFileSync(join(home, '.gbrain', 'graduation-manifest.json'), JSON.stringify({
        runId: 'run99',
        state: 'rolled_back',
        source: { dataDir, brainId: 'brain-99' },
        target: { host: '127.0.0.1', port: 5432, database: 'gbrain_test' },
        updatedAt: new Date().toISOString(),
      }));
      const rbRun = runCli(home, ['doctor', '--only', 'pglite_leftovers', '--json']);
      const rbReport = JSON.parse(rbRun.stdout) as { checks: Array<{ name: string; status: string; message: string; fix?: unknown }> };
      const rbCheck = rbReport.checks.find((c) => c.name === 'pglite_leftovers')!;
      expect(rbCheck.status).toBe('ok');
      expect(rbCheck.fix).toBeUndefined();
      expect(rbCheck.message).not.toContain('rm -rf');
    }, 120_000);

    test('gbrain init --url over a PGLite brain with pages emits NO rm -rf and sets operator_judgement', async () => {
      const home = join(work, 'home-init-url');
      mkdirSync(home, { recursive: true });
      const pgUrl = await createScratchDb();

      expect(runCli(home, ['init', '--pglite', '--no-embedding', '--non-interactive']).code).toBe(0);
      expect(runCli(home, ['put', 'notes/init-copy', '--content-origin', 'user_said'], '---\ntitle: Init Copy\n---\nStored only in PGLite.\n').code).toBe(0);
      expect(runCli(home, ['init', '--url', pgUrl, '--no-embedding', '--non-interactive']).code).toBe(0);

      const docRun = runCli(home, ['doctor', '--only', 'pglite_leftovers', '--json']);
      const report = JSON.parse(docRun.stdout) as { checks: Array<{ name: string; status: string; message: string; fix?: unknown; fix_unavailable_reason?: string; details?: Record<string, unknown> }> };
      const check = report.checks.find((c) => c.name === 'pglite_leftovers')!;
      expect(check.status).toBe('warn');
      expect(check.fix).toBeUndefined();
      expect(check.fix_unavailable_reason).toBe('operator_judgement');
      expect(check.details?.migration_proven).toBe(false);
      expect(check.message).not.toContain('rm -rf');
    }, 120_000);

  });
}
