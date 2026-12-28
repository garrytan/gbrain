/**
 * GST-6193 / #11387: migrate --resume writes the missing tombstone when the
 * manifest already reached graduated and clears doctor graduation_interrupted.
 *
 * Clean-room regression test: reproduces the post-rename / pre-tombstone crash
 * window where the PGLite directory is already at <dataDir>.graduated-<runId>,
 * the manifest and intent marker record state 'graduated', the target row is
 * 'authoritative', and no tombstone file sits at <dataDir>.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graduationStateCheck } from '../src/commands/doctor/checks/engine-graduation.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  graduationStatus,
  resumeGraduation,
  writeGraduationManifest,
  type GraduationDeps,
} from '../src/core/persistence/engine-graduation.ts';
import {
  GRADUATION_MANIFEST_VERSION,
  type GraduationManifest,
  type TargetIdentity,
} from '../src/core/persistence/engine-graduation.types.ts';
import {
  currentProcessIdentity,
  graduatedPath,
  inspectGraduationPath,
  readTombstone,
  writeIntentMarker,
} from '../src/core/persistence/graduation-custody.ts';
import { setTargetState, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';

let targetEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  targetEngine = new PGLiteEngine();
  await targetEngine.connect({});
  await targetEngine.initSchema();
}, 60_000);

afterAll(async () => {
  await targetEngine.disconnect();
});

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeGraduatedFixture(opts: { runId?: string; targetState?: 'authoritative' | 'copying' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-wave7-grad-'));
  tempDirs.push(home);
  const runId = opts.runId ?? randomUUID();
  const dataDir = join(home, 'brain.pglite');
  const movedDir = graduatedPath(dataDir, runId);
  mkdirSync(movedDir, { recursive: true });

  await targetEngine.executeRaw('DELETE FROM persistence_graduation');
  await withGraduationRun(targetEngine, runId, async (tx) => {
    await setTargetState(tx, runId, 'copying');
    if ((opts.targetState ?? 'authoritative') === 'authoritative') {
      await setTargetState(tx, runId, 'verifying');
      await setTargetState(tx, runId, 'verified');
      await setTargetState(tx, runId, 'authoritative', {
        tableReceipts: [],
        timings: { copy_ms: 120, verify_ms: 45 },
        doctor: { source: [], target: [], exempted: [] },
      });
    }
  });

  const target: TargetIdentity = {
    host: 'db.example.test',
    port: 5432,
    database: 'gbrain_example',
    user: 'app_user',
    id: 'db.example.test:5432/gbrain_example/app_user',
  };
  const graduatedAt = '2026-12-01T12:00:00.000Z';
  const manifestPath = join(home, 'graduation-manifest.json');
  const manifest: GraduationManifest = {
    version: GRADUATION_MANIFEST_VERSION,
    runId,
    state: 'graduated',
    startedAt: '2026-12-01T11:55:00.000Z',
    updatedAt: graduatedAt,
    graduatedAt,
    planHash: 'sha256:wave7-plan-hash',
    schemaVersion: 349,
    inventoryVersion: 1,
    source: { dataDir, brainId: 'brain-wave7-example', hostId: 'host-wave7-example' },
    target,
    routes: {
      main: 'postgres://app_user@db.example.test:5432/gbrain_example',
      ddl: 'postgres://app_user@db.example.test:5432/gbrain_example',
    },
    targetUrls: {
      main: 'postgres://app_user@db.example.test:5432/gbrain_example',
      ddl: 'postgres://app_user@db.example.test:5432/gbrain_example',
    },
    tables: [],
    triggerBypass: 'session_replication_role',
    timings: { copy_ms: 120, verify_ms: 45 },
  };
  writeGraduationManifest(manifest, manifestPath);
  writeIntentMarker(dataDir, {
    runId,
    state: 'graduated',
    ...currentProcessIdentity(),
    pid: 999_999,
    target,
    updatedAt: graduatedAt,
  });

  const deps: Partial<GraduationDeps> = {
    connectTargets: async () => ({
      main: targetEngine,
      ddl: targetEngine,
      close: async () => {},
    }),
  };

  return { home, runId, dataDir, movedDir, manifestPath, target, graduatedAt, deps };
}

describe('#11387 migrate --resume repairs missing tombstone on graduated manifest', () => {
  test('writes missing tombstone, clears doctor graduation_interrupted, and stays idempotent', async () => {
    const fx = await makeGraduatedFixture();

    const beforePath = inspectGraduationPath(fx.dataDir);
    expect(beforePath.state).toBe('interrupted');
    expect(beforePath.tombstone).toBeNull();
    expect(beforePath.movedTo).toBe(fx.movedDir);

    const beforeCheck = graduationStateCheck({
      manifest: {
        runId: fx.runId,
        state: 'graduated',
        dataDir: fx.dataDir,
        brainId: 'brain-wave7-example',
        target: { host: fx.target.host, port: fx.target.port, database: fx.target.database },
        updatedAt: fx.graduatedAt,
      },
      path: beforePath,
    });
    expect(beforeCheck?.name).toBe('graduation_interrupted');
    expect(beforeCheck?.status).toBe('fail');

    const beforeStatus = await graduationStatus({ manifestPath: fx.manifestPath, deps: fx.deps });
    expect(beforeStatus.state).toBe('graduated');
    expect(beforeStatus.sourcePath?.state).toBe('interrupted');
    expect(beforeStatus.nextArgv).toEqual(['gbrain', 'migrate', '--resume']);

    const receipt = await resumeGraduation({ manifestPath: fx.manifestPath, deps: fx.deps });
    expect(receipt.runId).toBe(fx.runId);
    expect(receipt.state).toBe('authoritative');

    const tombstone = readTombstone(fx.dataDir);
    expect(tombstone).not.toBeNull();
    expect(tombstone?.kind).toBe('gbrain-engine-graduated');
    expect(tombstone?.runId).toBe(fx.runId);
    expect(tombstone?.movedTo).toBe(fx.movedDir);
    expect(tombstone?.graduatedAt).toBe(fx.graduatedAt);

    const afterPath = inspectGraduationPath(fx.dataDir);
    expect(afterPath.state).toBe('graduated');
    expect(afterPath.tombstone?.runId).toBe(fx.runId);

    const afterStatus = await graduationStatus({ manifestPath: fx.manifestPath, deps: fx.deps });
    expect(afterStatus.sourcePath?.state).toBe('graduated');
    expect(afterStatus.sourcePath?.tombstone?.runId).toBe(fx.runId);
    expect(afterStatus.nextArgv).toBeNull();

    const afterCheck = graduationStateCheck({
      manifest: {
        runId: fx.runId,
        state: 'graduated',
        dataDir: fx.dataDir,
        brainId: 'brain-wave7-example',
        target: { host: fx.target.host, port: fx.target.port, database: fx.target.database },
        updatedAt: fx.graduatedAt,
      },
      path: afterPath,
    });
    expect(afterCheck).toBeNull();

    const rawBefore = readFileSync(fx.dataDir, 'utf8');
    const receiptAgain = await resumeGraduation({ manifestPath: fx.manifestPath, deps: fx.deps });
    expect(receiptAgain.runId).toBe(fx.runId);
    expect(readFileSync(fx.dataDir, 'utf8')).toBe(rawBefore);
  }, 60_000);

  test('refuses with graduation_split_brain instead of clobbering an unexpected file at dataDir', async () => {
    const fx = await makeGraduatedFixture();
    writeFileSync(fx.dataDir, 'not-a-tombstone', 'utf8');

    await expect(
      resumeGraduation({ manifestPath: fx.manifestPath, deps: fx.deps }),
    ).rejects.toMatchObject({ code: 'graduation_split_brain' });
    expect(readFileSync(fx.dataDir, 'utf8')).toBe('not-a-tombstone');
  }, 60_000);

  test('does not recreate dataDir when the retained .graduated directory was already removed', async () => {
    const fx = await makeGraduatedFixture();
    rmSync(fx.movedDir, { recursive: true, force: true });

    const receipt = await resumeGraduation({ manifestPath: fx.manifestPath, deps: fx.deps });
    expect(receipt.runId).toBe(fx.runId);
    expect(existsSync(fx.dataDir)).toBe(false);
  }, 60_000);

  test('refuses to write tombstone and omits --resume from status when target is not authoritative for the run', async () => {
    const fx = await makeGraduatedFixture({ targetState: 'copying' });

    const status = await graduationStatus({ manifestPath: fx.manifestPath, deps: fx.deps });
    expect(status.target?.row).toBe('copying');
    expect(status.nextArgv).toBeNull();

    await expect(
      resumeGraduation({ manifestPath: fx.manifestPath, deps: fx.deps }),
    ).rejects.toMatchObject({ code: 'graduation_interrupted' });
    expect(existsSync(fx.dataDir)).toBe(false);
  }, 60_000);
});
