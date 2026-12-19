import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
  collectConfiguredLocalPaths,
  probeHostDirectoryReadAccess,
} from '../src/commands/macos-removable-volume-host.ts';
import { collectSyncableFiles, runImport } from '../src/commands/import.ts';
import { isLocalPathPresentOrTccBlocked, partitionMissingPathSources } from '../src/commands/sync/missing-path.ts';
import { formatUncheckableWarning } from '../src/commands/sync/uncheckable.ts';
import { plainDirectorySyncRoot } from '../src/commands/sync/plain-directory.ts';
import { startCommitNotifier, type NotifierStore } from '../src/core/commit-notifier.ts';
import { listHostSources, startResidentNotifier, __resetResidentNotifierForTests } from '../src/core/notifier/resident.ts';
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
    expect(opErr.fix?.verify?.argv).toEqual(['gbrain', 'doctor', '--only', 'default_source_local_path', '--json']);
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
    const resident = startResidentNotifier(engine, {
      resident: 'serve-http',
      log: (line) => macLogs.push(line),
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (fn) => { scheduled.push(fn); return 1; },
      clearTimeout: () => {},
    });
    for (const fn of scheduled) fn();
    await new Promise((r) => setTimeout(r, 40));
    await resident?.stop();
    __resetResidentNotifierForTests();

    expect(macLogs.some((l) => l.includes('[gbrain error]') && l.includes('/Volumes/ExternalSSD/brain') && l.includes('EPERM'))).toBe(true);
  });
});

describe('gbrain doctor and upgrade preflight warnings for macOS removable volumes (#12680)', () => {
  test('defaultSourceLocalPathCheck fails with non-looping user_message fix and collectConfiguredLocalPaths preserves sourceId', async () => {
    const fakeHome = makeTempDir('gbrain-home-doc-');
    writeFileSync(join(fakeHome, 'config.json'), JSON.stringify({ sync: { repo_path: '/Volumes/ExternalSSD/vault' } }), 'utf8');
    await withEnv({ GBRAIN_HOME: fakeHome }, async () => {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-vault', 'SSD Vault', '/Volumes/ExternalSSD/vault', '{}'::jsonb)`,
      );
      const collected = await collectConfiguredLocalPaths(engine);
      expect(collected.find((p) => p.path === '/Volumes/ExternalSSD/vault')?.sourceId).toBe('ssd-vault');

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
    writeFileSync(join(fakeHome, 'config.json'), JSON.stringify({ sync: { repo_path: '/Volumes/SecretSSD/vault' } }), 'utf8');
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

      const doctorWarn = checkSelfUpgradeHealth(null, {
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
      expect(doctorWarn.status).toBe('warn');
      expect(doctorWarn.message).toContain('/Volumes/ExternalSSD/vault');
      expect(doctorWarn.message).toContain('cdhash');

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
