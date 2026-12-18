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
  logStartupRemovableVolumeIssues,
  probeHostDirectoryReadAccess,
} from '../src/commands/macos-removable-volume-host.ts';
import { collectSyncableFiles } from '../src/commands/import.ts';
import { isLocalPathPresentOrTccBlocked, partitionMissingPathSources } from '../src/commands/sync/missing-path.ts';
import { formatUncheckableWarning } from '../src/commands/sync/uncheckable.ts';
import { plainDirectorySyncRoot } from '../src/commands/sync/plain-directory.ts';
import { startCommitNotifier, type NotifierStore } from '../src/core/commit-notifier.ts';
import type { StatePatch } from '../src/core/notifier/store.ts';
import { defaultSourceLocalPathCheck } from '../src/commands/doctor/checks/default-source-path.ts';
import { checkSelfUpgradeHealth } from '../src/commands/doctor/checks/upgrade-health.ts';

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
    expect(opErr.fix?.argv).toEqual(['gbrain', 'doctor', '--only', 'default_source_local_path', '--json']);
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
  test('persists operator_blocked and logs actionable error when listSources or revParse hits removable-volume EPERM', async () => {
    _setMacOsRemovableVolumeProbeForTests({
      platform: 'darwin',
      isBootVolume: () => false,
      hasLaunchAgent: true,
      installMethod: 'binary',
    });

    const stateWrites: Array<{ sourceId: string; patch: StatePatch }> = [];
    const logs: string[] = [];
    const store: NotifierStore = {
      claimLease: async () => null,
      holdsLease: async () => true,
      releaseLease: async () => {},
      dueMarkers: async () => [],
      liveJobs: async () => new Set(),
      forward: async () => {},
      settleMarkers: async () => [],
      readStates: async () => [],
      writeState: async (sourceId, patch) => { stateWrites.push({ sourceId, patch }); },
      writeCoverage: async () => {},
    };

    const tccFailure = classifyRemovableVolumeTccFailure(
      '/Volumes/ExternalSSD/skipped-repo',
      errnoError('EPERM', 'Operation not permitted'),
    )!;
    const skippedMsg = formatRemovableVolumeTccMessage(tccFailure, { sourceId: 'ssd-skipped', operation: 'background watch' });

    const notifier = startCommitNotifier({
      resident: 'serve-http',
      hostId: 'host-test',
      store,
      log: (line) => logs.push(line),
      readFlag: async () => true,
      listSources: async () => ({
        sources: [{ sourceId: 'ssd-watched', root: '/Volumes/ExternalSSD/watched-repo', gitDir: '/Volumes/ExternalSSD/watched-repo/.git', lastCommit: 'aaa111' }],
        skipped: [{ sourceId: 'ssd-skipped', reason: skippedMsg, blocked: { code: tccFailure.code, reason: tccFailure.subreason, message: skippedMsg } }],
      }),
      lastCommit: async () => 'aaa111',
      revParse: async () => { throw new Error("fatal: cannot change to '/Volumes/ExternalSSD/watched-repo': Operation not permitted"); },
      startSync: async () => ({ jobId: 'job-1' }),
      jobStatus: () => null,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    });

    await notifier.tick();
    await notifier.stop();

    const skippedWrite = stateWrites.find((w) => w.sourceId === 'ssd-skipped');
    expect(skippedWrite).toBeDefined();
    expect(skippedWrite!.patch.state).toBe('operator_blocked');
    expect(skippedWrite!.patch.reason).toBe('macos_removable_volume_tcc');
    expect(skippedWrite!.patch.error?.code).toBe('source_root_unreadable');

    const watchedWrite = stateWrites.find((w) => w.sourceId === 'ssd-watched');
    expect(watchedWrite).toBeDefined();
    expect(watchedWrite!.patch.state).toBe('operator_blocked');
    expect(watchedWrite!.patch.reason).toBe('macos_removable_volume_tcc');
    expect(watchedWrite!.patch.error?.code).toBe('source_root_unreadable');
    expect(watchedWrite!.patch.error?.message).toContain('/Volumes/ExternalSSD/watched-repo');
    expect(watchedWrite!.patch.error?.message).toContain('cdhash');

    expect(logs.some((l) => l.includes('source_root_unreadable') && l.includes('/Volumes/ExternalSSD/skipped-repo'))).toBe(true);
    expect(logs.some((l) => l.includes('EPERM') && l.includes('/Volumes/ExternalSSD/watched-repo'))).toBe(true);
  });

  test('logStartupRemovableVolumeIssues emits startup error on macOS LaunchAgent and stays silent on linux', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-src', 'SSD Source', '/Volumes/ExternalSSD/brain', '{}'::jsonb)`,
    );
    const macLogs: string[] = [];
    const macFailures = await logStartupRemovableVolumeIssues(engine, (line) => macLogs.push(line), {
      platform: 'darwin',
      isBootVolume: () => false,
      hasLaunchAgent: true,
      installMethod: 'binary',
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw errnoError('EPERM', 'operation not permitted'); },
    });
    expect(macFailures.length).toBe(1);
    expect(macLogs.length).toBe(1);
    expect(macLogs[0]).toContain('[gbrain error]');
    expect(macLogs[0]).toContain('/Volumes/ExternalSSD/brain');
    expect(macLogs[0]).toContain('EPERM');

    const linuxLogs: string[] = [];
    const linuxFailures = await logStartupRemovableVolumeIssues(engine, (line) => linuxLogs.push(line), {
      platform: 'linux',
    });
    expect(linuxFailures.length).toBe(0);
    expect(linuxLogs.length).toBe(0);
  });
});

describe('gbrain doctor and upgrade preflight warnings for macOS removable volumes (#12680)', () => {
  test('defaultSourceLocalPathCheck fails with actionable TCC fix when removable volume returns EPERM', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('ssd-vault', 'SSD Vault', '/Volumes/ExternalSSD/vault', '{}'::jsonb)`,
    );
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
    expect(check!.fix?.argv).toEqual(['gbrain', 'doctor', '--only', 'default_source_local_path', '--json']);
    expect(Array.isArray((check!.details as { removable_volume_tcc?: unknown[] })?.removable_volume_tcc)).toBe(true);

    const linuxCheck = await defaultSourceLocalPathCheck(engine, {
      macOsVolumeProbe: { platform: 'linux' },
    });
    expect(linuxCheck === null || linuxCheck.status !== 'fail').toBe(true);
  });

  test('checkSelfUpgradeHealth and assessHostMacOsLaunchAgentUpgradeRisk warn on standalone binary + LaunchAgent + /Volumes and fail when blocked', () => {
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
