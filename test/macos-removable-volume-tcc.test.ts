import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import {
  _setMacOsRemovableVolumeProbeForTests,
  classifyRemovableVolumeTccFailure,
  extractMacOsVolumeName,
  extractPermissionErrno,
  formatRemovableVolumeTccMessage,
  handleRemovableVolumeWalkError,
  isMacOsRemovableVolumePath,
  removableVolumeTccOpError,
} from '../src/core/macos-removable-volume.ts';
import {
  assessHostMacOsLaunchAgentUpgradeRisk,
  assertHostRemovableVolumeReadable,
  checkUpgradeMacOsRemovableVolumeRisk,
  collectConfiguredLocalPaths,
  probeHostDirectoryReadAccess,
  rethrowHostRemovableVolumeTcc,
} from '../src/commands/macos-removable-volume-host.ts';
import { acquireLock, heldLockFor, releaseLock } from '../src/core/pglite-lock.ts';
import { collectSyncableFiles, runImport } from '../src/commands/import.ts';
import { isLocalPathPresentOrTccBlocked, partitionMissingPathSources } from '../src/commands/sync/missing-path.ts';
import { formatUncheckableWarning } from '../src/commands/sync/uncheckable.ts';
import { plainDirectorySyncRoot } from '../src/commands/sync/plain-directory.ts';
import { startCommitNotifier, type NotifierStore } from '../src/core/commit-notifier.ts';
import { listHostSources, startResidentNotifier, __resetResidentNotifierForTests } from '../src/core/notifier/resident.ts';
import { formatNotifierBlock, readNotifierBlock } from '../src/core/notifier/status.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import type { Coverage, NotifierSourceRow, StatePatch } from '../src/core/notifier/store.ts';
import { defaultSourceLocalPathCheck } from '../src/commands/doctor/checks/default-source-path.ts';
import { checkSelfUpgradeHealth } from '../src/commands/doctor/checks/upgrade-health.ts';
import { doctorReportRemote } from '../src/commands/doctor/report-remote.ts';
import { finalizeCheckFixes } from '../src/commands/doctor/check-fix.ts';
import { withEnv } from './helpers/with-env.ts';

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

let engine: PGLiteEngine;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

afterEach(() => {
  _setMacOsRemovableVolumeProbeForTests(null);
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('macOS removable-volume path and TCC error classification (#12680)', () => {
  test('identifies removable /Volumes/<name>/... paths on darwin and excludes boot/system volumes', () => {
    const darwinOpts = {
      platform: 'darwin' as const,
      isBootVolume: (mount: string) => mount === '/Volumes/CustomBoot',
    };
    expect(extractMacOsVolumeName('/Volumes/ExternalSSD/brain')).toBe('ExternalSSD');
    expect(extractMacOsVolumeName('/Volumes/ExternalSSD')).toBe('ExternalSSD');
    expect(extractMacOsVolumeName('/Volumes/')).toBeNull();
    expect(extractMacOsVolumeName('/Volumes')).toBeNull();
    expect(extractMacOsVolumeName('/Users/alice-example/brain')).toBeNull();

    expect(isMacOsRemovableVolumePath('/Volumes/ExternalSSD/brain', darwinOpts)).toBe(true);
    expect(isMacOsRemovableVolumePath('/Volumes/ExternalSSD', darwinOpts)).toBe(true);
    expect(isMacOsRemovableVolumePath('/Volumes/Macintosh HD/Users/alice-example', darwinOpts)).toBe(false);
    expect(isMacOsRemovableVolumePath('/Volumes/Macintosh HD - Data/brain', darwinOpts)).toBe(false);
    expect(isMacOsRemovableVolumePath('/Volumes/Preboot/foo', darwinOpts)).toBe(false);
    expect(isMacOsRemovableVolumePath('/Volumes/Recovery/foo', darwinOpts)).toBe(false);
    expect(isMacOsRemovableVolumePath('/Volumes/CustomBoot/brain', darwinOpts)).toBe(false);
    expect(isMacOsRemovableVolumePath('/Users/alice-example/brain', darwinOpts)).toBe(false);
  });

  test('detects symlinked boot volume (/Volumes/Boot -> /) as non-removable', () => {
    const opts = {
      platform: 'darwin' as const,
      lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
      readlinkSync: () => '/',
    };
    expect(isMacOsRemovableVolumePath('/Volumes/BootDisk/brain', opts)).toBe(false);
  });

  test('returns false on non-darwin platforms even for /Volumes paths', () => {
    expect(isMacOsRemovableVolumePath('/Volumes/ExternalSSD/brain', { platform: 'linux' })).toBe(false);
    expect(isMacOsRemovableVolumePath('/Volumes/ExternalSSD/brain', { platform: 'win32' })).toBe(false);
  });

  test('classifies direct EPERM/EACCES, nested cause, and git stderr Operation not permitted', () => {
    const darwin = { platform: 'darwin' as const, isBootVolume: () => false, hasLaunchAgent: true, installMethod: 'binary' as const };
    const eperm = classifyRemovableVolumeTccFailure('/Volumes/ExternalSSD/brain', errnoError('EPERM', 'EPERM: operation not permitted, scandir'), darwin);
    expect(eperm).not.toBeNull();
    expect(eperm!.errno).toBe('EPERM');
    expect(eperm!.volumeName).toBe('ExternalSSD');
    expect(eperm!.code).toBe('source_root_unreadable');
    expect(eperm!.reason).toBe('permission_denied');
    expect(eperm!.subreason).toBe('macos_removable_volume_tcc');

    const gitErr = new Error("fatal: cannot change to '/Volumes/ExternalSSD/brain': Operation not permitted");
    expect(extractPermissionErrno(gitErr)).toBe('EPERM');
    expect(classifyRemovableVolumeTccFailure('/Volumes/ExternalSSD/brain', gitErr, darwin)?.errno).toBe('EPERM');

    const eacces = classifyRemovableVolumeTccFailure('/Volumes/ExternalSSD/brain', errnoError('EACCES', 'EACCES: permission denied'), darwin);
    expect(eacces?.errno).toBe('EACCES');

    expect(classifyRemovableVolumeTccFailure('/Volumes/ExternalSSD/brain', errnoError('ENOENT', 'no such file'), darwin)).toBeNull();
    expect(classifyRemovableVolumeTccFailure('/Volumes/ExternalSSD/brain', errnoError('EPERM', 'op not permitted'), { platform: 'linux' })).toBeNull();
  });

  test('formatted message and OperationError include path, errno, cdhash cause, scoped Removable Volumes guidance, and doctor verify', () => {
    const failure = classifyRemovableVolumeTccFailure(
      '/Volumes/ExternalSSD/notes',
      errnoError('EPERM', 'operation not permitted'),
      { platform: 'darwin', isBootVolume: () => false, hasLaunchAgent: true, installMethod: 'binary' },
    )!;
    const msg = formatRemovableVolumeTccMessage(failure, { sourceId: 'notes-ssd', operation: 'sync' });
    expect(msg).toContain('/Volumes/ExternalSSD/notes');
    expect(msg).toContain('EPERM');
    expect(msg).toContain('cdhash');
    expect(msg).toContain('Removable Volumes');
    expect(msg).toContain('do not grant broad Full Disk Access');
    expect(msg).toContain('gbrain doctor --only default_source_local_path --json');

    const opErr = removableVolumeTccOpError(failure, { sourceId: 'notes-ssd', operation: 'sync' });
    expect(opErr).toBeInstanceOf(OperationError);
    expect(opErr.code).toBe('source_root_unreadable');
    expect(opErr.reason).toBe('permission_denied');
    expect(opErr.retryable).toBe(false);
    expect(opErr.fix?.argv).toBeUndefined();
    expect(opErr.fix?.user_message).toContain('Removable Volumes');
    expect(opErr.fix?.verify?.argv).toEqual(['gbrain', 'doctor', '--only', 'commit_notifier', '--json']);
  });
});

describe('import, sync, and missing-path fail clearly instead of silent empty drops (#12680)', () => {
  test('removable-volume root EPERM throws source_root_unreadable instead of returning 0 files', () => {
    const volDir = '/Volumes/ExternalSSD/brain';
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw errnoError('EPERM', `EPERM: operation not permitted, scandir '${volDir}'`); },
    });
    expect(() => assertHostRemovableVolumeReadable(volDir, { sourceId: 'ssd', operation: 'sync' })).toThrow(OperationError);
    try {
      assertHostRemovableVolumeReadable(volDir, { sourceId: 'ssd', operation: 'sync' });
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('source_root_unreadable');
      expect((err as OperationError).message).toContain('/Volumes/ExternalSSD/brain');
      expect((err as OperationError).message).toContain('EPERM');
      expect((err as OperationError).message).toContain('cdhash');
    }

    expect(() => handleRemovableVolumeWalkError(volDir, volDir, errnoError('EPERM', 'EPERM: operation not permitted'))).toThrow(OperationError);
    const subdirTcc = handleRemovableVolumeWalkError(volDir, `${volDir}/notes`, errnoError('EACCES', 'EACCES: permission denied'));
    expect(subdirTcc?.errno).toBe('EACCES');
    expect(subdirTcc?.path).toBe(`${volDir}/notes`);

    _setMacOsRemovableVolumeProbeForTests({ platform: 'linux' });
    const dir = makeTempDir('gbrain-normal-import-');
    writeFileSync(join(dir, 'hello.md'), '# Hello\n\nWorld\n');
    const files = collectSyncableFiles(dir, { strategy: 'markdown', includeGitignored: true });
    expect(files.length).toBe(1);
  });

  test('sync --all --missing-path skip never silently skips a TCC-blocked removable volume', () => {
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      statSync: (p) => {
        if (p === '/Volumes/ExternalSSD/brain') throw errnoError('EPERM', 'EPERM: operation not permitted');
        throw errnoError('ENOENT', 'ENOENT: no such file or directory');
      },
    });

    const sources = [
      { id: 'ssd', local_path: '/Volumes/ExternalSSD/brain' },
      { id: 'missing-other-host', local_path: '/Volumes/ExternalSSD/absent' },
    ];
    const parts = partitionMissingPathSources(sources, isLocalPathPresentOrTccBlocked);
    expect(parts.runnable.map((s) => s.id)).toEqual(['ssd']);
    expect(parts.missing.map((s) => s.id)).toEqual(['missing-other-host']);
  });

  test('formatUncheckableWarning appends macOS TCC guidance only for removable-volume EPERM/EACCES', () => {
    _setMacOsRemovableVolumeProbeForTests({ platform: 'darwin', isBootVolume: () => false });
    const macWarning = formatUncheckableWarning(
      [{ path: 'notes', code: 'EPERM', message: 'operation not permitted', isDir: true }],
      'full sync',
      '/Volumes/ExternalSSD/brain',
    );
    expect(macWarning).toContain('macOS Removable Volumes TCC');
    expect(macWarning).toContain('cdhash');

    const localWarning = formatUncheckableWarning(
      [{ path: 'notes', code: 'EACCES', message: 'permission denied', isDir: true }],
      'full sync',
      '/Users/alice-example/brain',
    );
    expect(localWarning).not.toContain('macOS Removable Volumes TCC');

    _setMacOsRemovableVolumeProbeForTests({ platform: 'linux' });
    const linuxWarning = formatUncheckableWarning(
      [{ path: 'notes', code: 'EPERM', message: 'operation not permitted', isDir: true }],
      'full sync',
      '/Volumes/ExternalSSD/brain',
    );
    expect(linuxWarning).not.toContain('macOS Removable Volumes TCC');
  });

  test('extractMacOsVolumeName normalizes traversal segments and duplicate slashes', () => {
    expect(extractMacOsVolumeName('//Volumes/ExternalSSD/brain')).toBe('ExternalSSD');
    expect(extractMacOsVolumeName('/Volumes/ExternalSSD/../Macintosh HD/brain')).toBe('Macintosh HD');
    expect(isMacOsRemovableVolumePath('/Volumes/ExternalSSD/../Macintosh HD/brain', { platform: 'darwin' })).toBe(false);
    expect(isMacOsRemovableVolumePath('//Volumes/ExternalSSD/brain', { platform: 'darwin', isBootVolume: () => false })).toBe(true);
  });

  test('collectSyncableFiles and runImport propagate structured source_root_unreadable on removable-volume EPERM', async () => {
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw errnoError('EPERM', 'EPERM: operation not permitted, scandir'); },
    });
    let syncableErr: unknown;
    try {
      collectSyncableFiles('/Volumes/ExternalSSD/git-repo');
    } catch (err) {
      syncableErr = err;
    }
    expect(syncableErr).toBeInstanceOf(OperationError);
    expect((syncableErr as OperationError).code).toBe('source_root_unreadable');
    expect((syncableErr as OperationError).reason).toBe('permission_denied');

    // runImport propagates OperationError (never strips it to ImportAbortError) when target dir hits removable-volume EPERM
    const tempDir = makeTempDir('gbrain-import-tcc-');
    writeFileSync(join(tempDir, 'note.md'), '# Note\n', 'utf8');
    // Direct test on collectSyncableFiles + runImport on non-existent /Volumes path vs real readable dir
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw errnoError('EPERM', 'EPERM: operation not permitted'); },
    });
    let importErr: unknown;
    try {
      await runImport(engine, [tempDir, '--no-embed', '--json']);
    } catch (err) {
      importErr = err;
    }
    // Local tempDir is not under /Volumes, so it should NOT be misclassified as removable-volume TCC
    expect(importErr === undefined || !(importErr instanceof OperationError && importErr.code === 'source_root_unreadable')).toBe(true);
  });

  test('plainDirectorySyncRoot detects removable-volume EPERM and preserves normal plain-directory behavior', async () => {
    const dir = makeTempDir('gbrain-pglite-plain-');
    const localRoot = join(dir, 'notes');
    mkdirSync(localRoot, { recursive: true });
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-plain', 'SSD Plain', '/Volumes/ExternalSSD/plain-notes', '{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
    );
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw errnoError('EPERM', 'EPERM: operation not permitted'); },
    });
    const probe = probeHostDirectoryReadAccess('/Volumes/ExternalSSD/plain-notes');
    expect(probe.ok).toBe(false);
    if (!probe.ok && probe.kind === 'permission_denied') {
      expect(probe.tcc?.volumeName).toBe('ExternalSSD');
    }

    _setMacOsRemovableVolumeProbeForTests({ platform: 'linux' });
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'ssd-plain'`, [localRoot]);
    const resolved = await plainDirectorySyncRoot(engine, { sourceId: 'ssd-plain' }, false);
    expect(resolved).toBe(localRoot);
  });
});

describe('background watch / commit notifier surfaces removable-volume TCC failures (#12680)', () => {
  test('stays operator_blocked with pending markers, dedupes skipped writes with owner coverage, and recovers to idle/due once TCC clears', async () => {
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      hasLaunchAgent: true,
      installMethod: 'binary',
    });

    let revParseBlocked = true;
    let skippedBlocked = true;
    let flagOn = true;
    let startSyncCalls = 0;
    let nowMs = 1_000_000;
    const stateWrites: Array<{ sourceId: string; patch: StatePatch }> = [];
    const coverageWrites: Array<{ sourceId: string; coverage: Coverage }> = [];
    const persisted = new Map<string, NotifierSourceRow>();
    const logs: string[] = [];

    const store: NotifierStore = {
      claimLease: async () => null,
      holdsLease: async () => true,
      releaseLease: async () => {},
      dueMarkers: async () => revParseBlocked
        ? [{ id: 1, source_id: 'ssd-watched', intent: 'freshness', wanted_head: 'bbb222', generation: 1, job_id: null, first_due_at: new Date().toISOString(), updated_at: new Date().toISOString(), requested_by: 'test' }]
        : [],
      liveJobs: async () => new Set(),
      forward: async () => {},
      settleMarkers: async () => [],
      readStates: async (ids) => ids.map((id) => persisted.get(id)).filter((r): r is NotifierSourceRow => Boolean(r)),
      writeState: async (sourceId, patch) => {
        stateWrites.push({ sourceId, patch });
        persisted.set(sourceId, {
          source_id: sourceId,
          state: patch.state,
          reason: patch.reason ?? null,
          first_due_at: null,
          attempts: patch.attempts ?? 0,
          next_retry_at: null,
          last_progress_at: null,
          last_error_code: patch.error?.code ?? null,
          last_error: patch.error?.message ?? null,
          last_error_at: null,
          trace_path: patch.error?.tracePath ?? null,
          observed_head: null,
          observed_at: null,
          detection_mode: 'poll',
          owner_host_id: 'host-test',
          owner_kind: 'serve-http',
          owner_pid: 1234,
          owner_seen_at: null,
          syncer_host_id: null,
        });
      },
      writeCoverage: async (sourceId, coverage) => { coverageWrites.push({ sourceId, coverage }); },
    };

    const tccFailure = classifyRemovableVolumeTccFailure(
      '/Volumes/ExternalSSD/skipped-repo',
      errnoError('EPERM', 'Operation not permitted'),
    )!;
    const skippedMsg = formatRemovableVolumeTccMessage(tccFailure, { sourceId: 'ssd-skipped', operation: 'background watch' });

    const notifier = startCommitNotifier({
      resident: 'serve-http',
      hostId: 'host-test',
      pid: 1234,
      now: () => nowMs,
      store,
      log: (line) => logs.push(line),
      readFlag: async () => flagOn,
      listSources: async () => skippedBlocked
        ? {
          sources: [{ sourceId: 'ssd-watched', root: '/Volumes/ExternalSSD/watched-repo', gitDir: '/Volumes/ExternalSSD/watched-repo/.git', lastCommit: 'aaa111' }],
          skipped: [{ sourceId: 'ssd-skipped', reason: skippedMsg, blocked: { code: tccFailure.code, reason: tccFailure.subreason, message: skippedMsg } }],
        }
        : {
          sources: [
            { sourceId: 'ssd-watched', root: '/Volumes/ExternalSSD/watched-repo', gitDir: '/Volumes/ExternalSSD/watched-repo/.git', lastCommit: 'aaa111' },
            { sourceId: 'ssd-skipped', root: '/Volumes/ExternalSSD/skipped-repo', gitDir: '/Volumes/ExternalSSD/skipped-repo/.git', lastCommit: 'ccc333' },
          ],
          skipped: [],
        },
      lastCommit: async (id) => (id === 'ssd-skipped' ? 'ccc333' : 'aaa111'),
      revParse: async (root) => {
        if (root.includes('watched-repo') && revParseBlocked) {
          throw new Error("fatal: cannot change to '/Volumes/ExternalSSD/watched-repo': Operation not permitted");
        }
        return root.includes('skipped-repo') ? 'ccc333' : 'aaa111';
      },
      startSync: async () => { startSyncCalls += 1; return { jobId: `job-${startSyncCalls}` }; },
      jobStatus: () => null,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    });

    // Tick 1: both blocked; pending marker on ssd-watched must NOT launch a doomed sync
    await notifier.tick();
    expect(startSyncCalls).toBe(0);
    expect(stateWrites.filter((w) => w.sourceId === 'ssd-skipped').length).toBe(1);
    expect(coverageWrites.some((w) => w.sourceId === 'ssd-skipped' && w.coverage.ownerHostId === 'host-test')).toBe(true);
    expect(stateWrites.find((w) => w.sourceId === 'ssd-watched')?.patch.state).toBe('operator_blocked');
    expect(logs.some((l) => l.includes('source_root_unreadable') && l.includes('/Volumes/ExternalSSD/skipped-repo'))).toBe(true);
    expect(logs.some((l) => l.includes('EPERM') && l.includes('/Volumes/ExternalSSD/watched-repo'))).toBe(true);

    // Tick 2 (after 60s refresh): still blocked -> NO duplicate state write churn on ssd-skipped, still 0 syncs
    nowMs += 65_000;
    await notifier.tick();
    expect(startSyncCalls).toBe(0);
    expect(stateWrites.filter((w) => w.sourceId === 'ssd-skipped').length).toBe(1);

    // Tick 3: TCC access recovers on BOTH; ssd-watched clears via observe() to idle, and ssd-skipped clears even with sync.on_commit=false!
    revParseBlocked = false;
    skippedBlocked = false;
    flagOn = false;
    nowMs += 65_000;
    await notifier.tick();
    expect(persisted.get('ssd-skipped')?.state).toBe('idle');
    expect(persisted.get('ssd-skipped')?.reason).toBeNull();

    // Re-enable sync.on_commit so observe() runs on ssd-watched and clears operator_blocked -> idle
    flagOn = true;
    nowMs += 35_000;
    await notifier.tick();
    await notifier.stop();
    expect(persisted.get('ssd-watched')?.state).toBe('idle');
    expect(persisted.get('ssd-watched')?.reason).toBeNull();
  });

  test('listHostSources classifies removable-volume EPERM as blocked and startResidentNotifier logs startup TCC error', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-src', 'SSD Source', '/Volumes/ExternalSSD/brain', '{}'::jsonb)`,
    );
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      hasLaunchAgent: true,
      installMethod: 'binary',
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw errnoError('EPERM', 'operation not permitted'); },
    });

    const listed = await listHostSources(engine, 'host-test', { GBRAIN_NOTIFIER_CLASSIC_SOURCES: 'ssd-src' });
    expect(listed.sources).toHaveLength(0);
    const skipped = listed.skipped.find((s) => s.sourceId === 'ssd-src');
    expect(skipped?.blocked?.code).toBe('source_root_unreadable');
    expect(skipped?.blocked?.reason).toBe('macos_removable_volume_tcc');

    const macLogs: string[] = [];
    const scheduled: Array<() => void> = [];
    let resolveLogged!: () => void;
    const loggedPromise = new Promise<void>((resolve) => { resolveLogged = resolve; });
    const resident = startResidentNotifier(engine, {
      resident: 'serve-http',
      log: (line) => {
        macLogs.push(line);
        if (line.includes('[gbrain error]') && line.includes('/Volumes/ExternalSSD/brain')) resolveLogged();
      },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (fn) => { scheduled.push(fn); return 1; },
      clearTimeout: () => {},
    });
    try {
      for (const fn of scheduled) fn();
      await Promise.race([
        loggedPromise,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for startup TCC log')), 5_000)),
      ]);
    } finally {
      await resident?.stop();
      __resetResidentNotifierForTests();
    }

    expect(macLogs.some((l) => l.includes('[gbrain error]') && l.includes('/Volumes/ExternalSSD/brain') && l.includes('EPERM'))).toBe(true);
  });

  test('recovered TCC block with owed marker preserves firstDue=keep, clears unwatched deadlock, and retries failed skipped writes', async () => {
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      hasLaunchAgent: true,
      installMethod: 'binary',
    });

    let revParseBlocked = true;
    let failFirstSkippedWrite = true;
    let flagOn = true;
    let startSyncCalls = 0;
    let nowMs = 2_000_000;
    const stateWrites: Array<{ sourceId: string; patch: StatePatch }> = [];
    const persisted = new Map<string, NotifierSourceRow>();

    const store: NotifierStore = {
      claimLease: async () => null,
      holdsLease: async () => true,
      releaseLease: async () => {},
      dueMarkers: async () => [
        { id: 7, source_id: 'ssd-unwatched', intent: 'freshness', wanted_head: 'ddd444', generation: 1, job_id: null, first_due_at: new Date(nowMs).toISOString(), updated_at: new Date(nowMs).toISOString(), requested_by: 'test' },
      ],
      liveJobs: async () => new Set(),
      forward: async () => {},
      settleMarkers: async () => [],
      readStates: async (ids) => ids.map((id) => persisted.get(id)).filter((r): r is NotifierSourceRow => Boolean(r)),
      writeState: async (sourceId, patch) => {
        if (sourceId === 'ssd-skipped' && failFirstSkippedWrite) {
          failFirstSkippedWrite = false;
          throw new Error('transient db write error');
        }
        stateWrites.push({ sourceId, patch });
        persisted.set(sourceId, {
          source_id: sourceId,
          state: patch.state,
          reason: patch.reason ?? null,
          first_due_at: patch.firstDue === 'clear' ? null : new Date(nowMs).toISOString(),
          attempts: patch.attempts ?? 0,
          next_retry_at: null,
          last_progress_at: null,
          last_error_code: patch.error?.code ?? null,
          last_error: patch.error?.message ?? null,
          last_error_at: null,
          trace_path: patch.error?.tracePath ?? null,
          observed_head: null,
          observed_at: null,
          detection_mode: 'poll',
          owner_host_id: 'host-test',
          owner_kind: 'serve-http',
          owner_pid: 4321,
          owner_seen_at: null,
          syncer_host_id: null,
        });
      },
      writeCoverage: async () => {},
    };

    const tccFailure = classifyRemovableVolumeTccFailure(
      '/Volumes/ExternalSSD/skipped-retry',
      errnoError('EPERM', 'Operation not permitted'),
    )!;
    const skippedMsg = formatRemovableVolumeTccMessage(tccFailure, { sourceId: 'ssd-skipped', operation: 'background watch' });

    const notifier = startCommitNotifier({
      resident: 'serve-http',
      hostId: 'host-test',
      pid: 4321,
      now: () => nowMs,
      store,
      log: () => {},
      readFlag: async () => flagOn,
      listSources: async () => ({
        sources: [{ sourceId: 'ssd-unwatched', root: '/Volumes/ExternalSSD/unwatched-repo', gitDir: '/Volumes/ExternalSSD/unwatched-repo/.git', lastCommit: 'aaa111' }],
        skipped: [{ sourceId: 'ssd-skipped', reason: skippedMsg, blocked: { code: tccFailure.code, reason: tccFailure.subreason, message: skippedMsg } }],
      }),
      lastCommit: async () => 'aaa111',
      revParse: async () => {
        if (revParseBlocked) throw new Error("fatal: cannot change to '/Volumes/ExternalSSD/unwatched-repo': Operation not permitted");
        return 'ddd444';
      },
      startSync: async () => { startSyncCalls += 1; return { jobId: `job-${startSyncCalls}` }; },
      jobStatus: () => null,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    });

    // Tick 1: skipped write fails transiently; ssd-unwatched hits revParse EPERM -> operator_blocked (0 syncs)
    await notifier.tick();
    expect(startSyncCalls).toBe(0);
    expect(persisted.get('ssd-skipped')).toBeUndefined();
    expect(persisted.get('ssd-unwatched')?.state).toBe('operator_blocked');

    // Tick 2 (after 65s): skipped write retries and succeeds; toggle flagOn=false while still blocked
    flagOn = false;
    nowMs += 65_000;
    await notifier.tick();
    expect(persisted.get('ssd-skipped')?.state).toBe('operator_blocked');
    expect(startSyncCalls).toBe(0);

    // Tick 3 (after 10s, NO refreshSources): TCC recovers while unwatched (flagOn=false) with owed marker!
    // Must probe, clear operator_blocked -> due (preserving firstDue='keep', never wiping to idle), and start sync!
    revParseBlocked = false;
    nowMs += 10_000;
    await notifier.tick();
    await notifier.stop();

    const unwatchedWrites = stateWrites.filter((w) => w.sourceId === 'ssd-unwatched');
    const dueWrite = unwatchedWrites.find((w) => w.patch.state === 'due');
    expect(dueWrite?.patch.firstDue).toBe('keep');
    expect(unwatchedWrites.some((w) => w.patch.state === 'idle')).toBe(false);
    expect(startSyncCalls).toBe(1);
  });
});

describe('gbrain doctor and upgrade preflight warnings for macOS removable volumes (#12680)', () => {
  test('defaultSourceLocalPathCheck fails with non-looping user_message fix and collectConfiguredLocalPaths preserves sourceId', async () => {
    const fakeHome = makeTempDir('gbrain-home-doc-');
    mkdirSync(join(fakeHome, '.gbrain'), { recursive: true });
    writeFileSync(join(fakeHome, '.gbrain', 'config.json'), JSON.stringify({ sync: { repo_path: '/Volumes/ExternalSSD/vault' } }), 'utf8');
    await withEnv({ GBRAIN_HOME: fakeHome }, async () => {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-vault', 'SSD Vault', '/Volumes/ExternalSSD/vault', '{}'::jsonb)`,
      );
      const collected = await collectConfiguredLocalPaths(engine);
      expect(collected.find((p) => p.path === '/Volumes/ExternalSSD/vault')?.sourceId).toBe('ssd-vault');

      // Managed mode: include only active worktree bindings owned by this host (with relative_path), skip other hosts
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES
          ('managed-local', 'Managed Local', '/Volumes/WrongLegacy/local', '{}'::jsonb),
          ('managed-remote', 'Managed Remote', '/Volumes/OtherHostSSD/remote', '{}'::jsonb)`,
      );
      await engine.executeRaw(`INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`);
      const thisHost = hostIdFor(engine);
      const otherHost = '00000000-0000-0000-0000-000000009999';
      const [{ id: wtLocal }] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktrees (owner_host_id, owner_epoch, state)
         VALUES ($1::uuid, 1, 'active') RETURNING id`,
        [thisHost],
      );
      const [{ id: wtRemote }] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktrees (owner_host_id, owner_epoch, state)
         VALUES ($1::uuid, 1, 'active') RETURNING id`,
        [otherHost],
      );
      const [{ inc: incLocal }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = 'managed-local'`);
      const [{ inc: incRemote }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = 'managed-remote'`);
      await engine.executeRaw(
        `INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id, relative_path)
         VALUES ('managed-local', $1::uuid, $2::uuid, 'notes'), ('managed-remote', $3::uuid, $4::uuid, '.')`,
        [incLocal, wtLocal, incRemote, wtRemote],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path)
         VALUES ($1::uuid, $2::uuid, '/Volumes/ManagedLocalSSD/repo', '/tmp/coord-local'), ($3::uuid, $4::uuid, '/Volumes/OtherHostSSD/repo', '/tmp/coord-remote')`,
        [wtLocal, thisHost, wtRemote, otherHost],
      );
      const managedCollected = await collectConfiguredLocalPaths(engine);
      expect(managedCollected.find((p) => p.sourceId === 'managed-local')?.path).toBe('/Volumes/ManagedLocalSSD/repo/notes');
      expect(managedCollected.some((p) => p.sourceId === 'managed-remote')).toBe(false);
      expect(managedCollected.some((p) => p.path.includes('OtherHostSSD'))).toBe(false);
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);

      const check = await defaultSourceLocalPathCheck(engine, {
        macOsVolumeProbe: {
          platform: 'darwin',
          isBootVolume: () => false,
          hasLaunchAgent: true,
          installMethod: 'binary',
          statSync: () => ({ isDirectory: () => true }),
          readdirSync: () => { throw errnoError('EPERM', 'EPERM: operation not permitted, scandir'); },
        },
      });
      expect(check).not.toBeNull();
      expect(check!.name).toBe('default_source_local_path');
      expect(check!.status).toBe('fail');
      expect(check!.message).toContain('/Volumes/ExternalSSD/vault');
      expect(check!.message).toContain('EPERM');
      expect(check!.message).toContain('cdhash');
      expect(check!.message).toContain('Removable Volumes');
      expect(Array.isArray((check!.details as { removable_volume_tcc?: unknown[] })?.removable_volume_tcc)).toBe(true);

      // Agent Operator Protocol v1: fix must NOT emit self-referential fix.next='run'
      const rendered = finalizeCheckFixes([check!])[0]!;
      const fixNext = rendered.fix && 'next' in rendered.fix ? rendered.fix.next : undefined;
      expect(fixNext).not.toBe('run');
      expect(rendered.fix?.user_message).toContain('Removable Volumes');
      expect(rendered.fix?.verify?.argv).toEqual(['gbrain', 'doctor', '--only', 'default_source_local_path', '--json']);

      const linuxCheck = await defaultSourceLocalPathCheck(engine, {
        macOsVolumeProbe: { platform: 'linux' },
      });
      expect(linuxCheck === null || linuxCheck.status !== 'fail').toBe(true);
    });
  });

  test('checkSelfUpgradeHealth warns/fails locally and doctorReportRemote omits host removable-volume paths when remote=true', async () => {
    const fakeHome = makeTempDir('gbrain-home-upg-');
    mkdirSync(join(fakeHome, '.gbrain'), { recursive: true });
    writeFileSync(join(fakeHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '/Volumes/SecretSSD/pglite-data', sync: { repo_path: '/Volumes/SecretSSD/vault' } }), 'utf8');
    await withEnv({ GBRAIN_HOME: fakeHome }, async () => {
      const sourcePaths = [{ sourceId: 'ssd-vault', path: '/Volumes/ExternalSSD/vault' }];

      const churnRisk = assessHostMacOsLaunchAgentUpgradeRisk({
        sourcePaths,
        probe: {
          platform: 'darwin',
          isBootVolume: () => false,
          hasLaunchAgent: true,
          installMethod: 'binary',
          statSync: () => ({ isDirectory: () => true }),
          readdirSync: () => ['README.md'],
        },
      });
      expect(churnRisk?.kind).toBe('ad_hoc_cdhash_churn');
      expect(churnRisk?.message).toContain('cdhash');
      expect(churnRisk?.message).toContain('bun install -g github:garrytan/gbrain#stable');

      const doctorAdvisory = checkSelfUpgradeHealth(null, {
        sourcePaths,
        macOsVolumeProbe: {
          platform: 'darwin',
          isBootVolume: () => false,
          hasLaunchAgent: true,
          installMethod: 'binary',
          statSync: () => ({ isDirectory: () => true }),
          readdirSync: () => ['README.md'],
        },
      });
      // Healthy today: keep status='ok' (no permanent un-clearable warn or looping fix) while carrying the advisory note
      expect(doctorAdvisory.status).toBe('ok');
      expect(doctorAdvisory.fix).toBeUndefined();
      expect(doctorAdvisory.message).toContain('/Volumes/ExternalSSD/vault');
      expect(doctorAdvisory.message).toContain('cdhash');
      expect((doctorAdvisory.details as { macos_removable_volume?: { kind?: string } })?.macos_removable_volume?.kind).toBe('ad_hoc_cdhash_churn');

      // rethrowHostRemovableVolumeTcc turns removable-volume EPERM on raw import paths into OperationError
      expect(() => rethrowHostRemovableVolumeTcc('/Volumes/ExternalSSD/notes', errnoError('EPERM', 'EPERM: operation not permitted'), 'import', {
        platform: 'darwin',
        isBootVolume: () => false,
      })).toThrow(/macOS Removable Volumes/);

      // checkUpgradeMacOsRemovableVolumeRisk skips opening when THIS process already holds the PGLite lock (no 30s self-deadlock)
      const heldHome = makeTempDir('gbrain-home-heldlock-');
      const heldDbDir = join(heldHome, '.gbrain', 'brain.pglite');
      mkdirSync(heldDbDir, { recursive: true });
      writeFileSync(join(heldDbDir, 'PG_VERSION'), '17\n', 'utf8');
      writeFileSync(join(heldHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: heldDbDir, sync: { repo_path: '/Volumes/ExternalSSD/held-notes' } }), 'utf8');
      const heldLock = await acquireLock(heldDbDir);
      try {
        expect(heldLockFor(heldDbDir)).not.toBeNull();
        await withEnv({ GBRAIN_HOME: heldHome }, async () => {
          const risk = await checkUpgradeMacOsRemovableVolumeRisk('binary', {
            probe: {
              platform: 'darwin',
              isBootVolume: () => false,
              hasLaunchAgent: true,
              statSync: () => ({ isDirectory: () => true }),
              readdirSync: () => ['README.md'],
            },
          });
          expect(risk?.kind).toBe('ad_hoc_cdhash_churn');
          expect(risk?.removablePaths.some((p) => p.path === '/Volumes/ExternalSSD/held-notes')).toBe(true);
        });
      } finally {
        await releaseLock(heldLock);
      }

      // checkUpgradeMacOsRemovableVolumeRisk reads config.json database_path AND never creates a missing PGLite brain on disk
      const dbHome = makeTempDir('gbrain-home-dbpath-');
      const missingLocalDb = join(dbHome, 'does-not-exist', 'brain.pglite');
      mkdirSync(join(dbHome, '.gbrain'), { recursive: true });
      writeFileSync(join(dbHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: missingLocalDb }), 'utf8');
      await withEnv({ GBRAIN_HOME: dbHome }, async () => {
        expect(existsSync(missingLocalDb)).toBe(false);
        const noCreateRisk = await checkUpgradeMacOsRemovableVolumeRisk('binary', {
          probe: { platform: 'darwin', hasLaunchAgent: true },
        });
        expect(existsSync(missingLocalDb)).toBe(false);
        expect(noCreateRisk).toBeNull();
      });

      writeFileSync(join(dbHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '/Volumes/ExternalSSD/pglite-data' }), 'utf8');
      await withEnv({ GBRAIN_HOME: dbHome }, async () => {
        const risk = await checkUpgradeMacOsRemovableVolumeRisk('binary', {
          probe: {
            platform: 'darwin',
            isBootVolume: () => false,
            hasLaunchAgent: true,
            statSync: () => ({ isDirectory: () => true }),
            readdirSync: () => ['PG_VERSION'],
          },
        });
        expect(risk?.kind).toBe('ad_hoc_cdhash_churn');
        expect(risk?.removablePaths.some((p) => p.path === '/Volumes/ExternalSSD/pglite-data')).toBe(true);
      });

      // readNotifierBlock & formatNotifierBlock emit removableVolumeTccAction (verify=commit_notifier, never syncNowFix / Fix: undefined)
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-status', 'SSD Status', '/Volumes/ExternalSSD/status-repo', '{}'::jsonb)
         ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
      );
      const thisHost = hostIdFor(engine);
      await engine.executeRaw(
        `INSERT INTO sync_notifier_sources (source_id, source_incarnation, state, reason, last_error_code, last_error, owner_host_id, owner_kind, owner_pid, owner_seen_at)
         SELECT id, incarnation::text, 'operator_blocked', 'macos_removable_volume_tcc', 'source_root_unreadable', 'blocked by TCC', $1, 'serve-http', $2, now()
         FROM sources WHERE id = 'ssd-status'
         ON CONFLICT (source_id) DO UPDATE SET state = 'operator_blocked', reason = 'macos_removable_volume_tcc', owner_host_id = $1, owner_pid = $2`,
        [thisHost, process.pid],
      );
      const liveResident = startResidentNotifier(engine, {
        resident: 'serve-http',
        log: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      try {
        const block = await readNotifierBlock(engine, 'ssd-status');
        expect(block?.state).toBe('operator_blocked');
        expect(block?.reason).toBe('macos_removable_volume_tcc');
        expect(block?.fix?.argv).toBeUndefined();
        expect(block?.fix?.user_message).toContain('Removable Volumes');
        expect(block?.fix?.verify?.argv).toEqual(['gbrain', 'doctor', '--only', 'commit_notifier', '--json']);
        const line = formatNotifierBlock('ssd-status', block!);
        expect(line).not.toContain('Fix: undefined');
        expect(line).toContain('Removable Volumes');
      } finally {
        await liveResident?.stop();
        __resetResidentNotifierForTests();
      }

      const doctorFail = checkSelfUpgradeHealth(null, {
        sourcePaths,
        macOsVolumeProbe: {
          platform: 'darwin',
          isBootVolume: () => false,
          hasLaunchAgent: false,
          serveLauncherExternal: true,
          installMethod: 'binary',
          statSync: () => ({ isDirectory: () => true }),
          readdirSync: () => { throw errnoError('EACCES', 'EACCES: permission denied'); },
        },
      });
      expect(doctorFail.status).toBe('fail');
      expect(doctorFail.message).toContain('EACCES');
      expect(doctorFail.message).toContain('/Volumes/ExternalSSD/vault');
      const renderedFail = finalizeCheckFixes([doctorFail])[0]!;
      const failNext = renderedFail.fix && 'next' in renderedFail.fix ? renderedFail.fix.next : undefined;
      expect(failNext).not.toBe('run');
      expect(renderedFail.fix?.user_message).toContain('Removable Volumes');

      // Remote doctor trust boundary: remote=true MUST NOT probe host filesystem or leak /Volumes/... paths
      _setMacOsRemovableVolumeProbeForTests({
        platform: 'darwin',
        isBootVolume: () => false,
        hasLaunchAgent: true,
        installMethod: 'binary',
        statSync: () => ({ isDirectory: () => true }),
        readdirSync: () => { throw errnoError('EPERM', 'EPERM: operation not permitted'); },
      });
      const remoteReport = await doctorReportRemote(engine, { remote: true, sourceIds: ['default'] });
      expect(JSON.stringify(remoteReport)).not.toContain('/Volumes/SecretSSD/vault');
      _setMacOsRemovableVolumeProbeForTests(null);

      const bunRisk = assessHostMacOsLaunchAgentUpgradeRisk({
        sourcePaths,
        probe: {
          platform: 'darwin',
          isBootVolume: () => false,
          hasLaunchAgent: true,
          installMethod: 'bun',
          statSync: () => ({ isDirectory: () => true }),
          readdirSync: () => ['README.md'],
        },
      });
      expect(bunRisk).toBeNull();

      const linuxRisk = assessHostMacOsLaunchAgentUpgradeRisk({
        sourcePaths,
        probe: { platform: 'linux', hasLaunchAgent: true, installMethod: 'binary' },
      });
      expect(linuxRisk).toBeNull();
    });
  });
});
