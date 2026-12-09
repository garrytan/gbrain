/**
 * Snapshot-timezone parity pin.
 *
 * dumpDataDir bakes the BUILD process's TimeZone into the snapshot tar's
 * cluster defaults. Un-pinned, a snapshot-restored engine ran sessions in the
 * build machine's zone while cold-init engines follow the runtime process
 * (bun test pins TZ=UTC) — so every naive-timestamp day-boundary comparison
 * shifted by the offset, and date-dependent tests failed only in the evening,
 * only under GBRAIN_PGLITE_SNAPSHOT. Two fixes hold the line: the build
 * script pins TZ=UTC before dumping, and the engine re-pins the session to
 * the runtime zone on snapshot restore.
 *
 * This test is the deterministic pin: at ANY wall-clock hour, a cold engine
 * and a snapshot engine created by the same process must report the same
 * session TimeZone. Serial file: it mutates GBRAIN_PGLITE_SNAPSHOT (R1).
 */
import { describe, test, expect } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readLocalWriter, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { withEnv } from './helpers/with-env.ts';

const SNAPSHOT = 'test/fixtures/pglite-snapshot.tar';

async function sessionUtcOffsetSeconds(env: Record<string, string | undefined>): Promise<number> {
  const prev = process.env.GBRAIN_PGLITE_SNAPSHOT;
  if (env.GBRAIN_PGLITE_SNAPSHOT === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT;
  else process.env.GBRAIN_PGLITE_SNAPSHOT = env.GBRAIN_PGLITE_SNAPSHOT;
  const engine = new PGLiteEngine();
  try {
    await engine.connect({} as never);
    await engine.initSchema();
    // Compare the effective UTC OFFSET, not the zone label: cold init spells
    // the runtime zone one way (Etc/GMT0), the restore re-pin another (UTC) —
    // the invariant is identical instant arithmetic, not identical strings.
    const rows = await engine.executeRaw<{ off: string }>(
      `SELECT extract(timezone FROM now())::text AS off`,
    );
    return Number(rows[0].off);
  } finally {
    await engine.disconnect?.();
    if (prev === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT;
    else process.env.GBRAIN_PGLITE_SNAPSHOT = prev;
  }
}

describe('PGLite snapshot timezone parity', () => {
  // Build the fixture in-test (idempotent hash short-circuit makes re-runs
  // cheap) so this pin cannot silently skip in lanes without a prebuilt tar.
  test('snapshot fixture builds', async () => {
    const proc = Bun.spawnSync(['bun', 'run', 'build:pglite-snapshot'], {
      cwd: `${import.meta.dir}/..`,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 300_000,
      killSignal: 'SIGKILL',
    });
    expect(proc.exitCode).toBe(0);
    expect(existsSync(`${import.meta.dir}/../${SNAPSHOT}`)).toBe(true);
  }, 320_000);

  test('snapshot-restored session UTC offset equals cold-init session UTC offset', async () => {
    const cold = await sessionUtcOffsetSeconds({ GBRAIN_PGLITE_SNAPSHOT: undefined });
    const snap = await sessionUtcOffsetSeconds({ GBRAIN_PGLITE_SNAPSHOT: SNAPSHOT });
    expect(snap).toBe(cold);
  }, 120_000);
});

describe('PGLite snapshot creation-time parity', () => {
  test('a snapshot-restored brain is created now, like a cold init (not when the snapshot was built)', async () => {
    const prev = process.env.GBRAIN_PGLITE_SNAPSHOT;
    process.env.GBRAIN_PGLITE_SNAPSHOT = SNAPSHOT;
    const engine = new PGLiteEngine();
    try {
      await Bun.sleep(1500);
      const t0 = Date.now();
      await engine.connect({} as never);
      await engine.initSchema();
      const rows = await engine.executeRaw<{ at: string | Date }>(`SELECT MIN(created_at) AS at FROM sources`);
      expect(new Date(rows[0].at).getTime()).toBeGreaterThanOrEqual(t0 - 500);
    } finally {
      await engine.disconnect?.();
      if (prev === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT;
      else process.env.GBRAIN_PGLITE_SNAPSHOT = prev;
    }
  }, 120_000);
});

describe('PGLite snapshot brain_id parity', () => {
  test('each snapshot-restored engine gets a fresh persistence_brain.brain_id and never collides on shared GBRAIN_HOME writer files', async () => {
    const prev = process.env.GBRAIN_PGLITE_SNAPSHOT;
    process.env.GBRAIN_PGLITE_SNAPSHOT = SNAPSHOT;
    const sharedHome = mkdtempSync(join(tmpdir(), 'gbrain-snapshot-brain-id-'));
    const first = new PGLiteEngine();
    const second = new PGLiteEngine();
    try {
      await withEnv({ GBRAIN_HOME: sharedHome }, async () => {
        await first.connect({} as never);
        await first.initSchema();
        expect((first as unknown as { _snapshotLoaded: boolean })._snapshotLoaded).toBe(true);
        const firstBrainId = await first.readPersistenceBrainId();
        expect(firstBrainId).toBeTruthy();
        await registerLocalWriter(first, 'stdio');

        await second.connect({} as never);
        await second.initSchema();
        expect((second as unknown as { _snapshotLoaded: boolean })._snapshotLoaded).toBe(true);
        const secondBrainId = await second.readPersistenceBrainId();
        expect(secondBrainId).toBeTruthy();
        expect(secondBrainId).not.toBe(firstBrainId);

        // Second restored DB must not see the first DB's .stdio.json credential file.
        let readError: { code?: string } | null = null;
        try { await readLocalWriter(second, 'stdio'); } catch (err) { readError = err as { code?: string }; }
        expect(readError?.code).toBe('writer_registration_required');

        // Registering the second DB writes its own distinct <brain_id>.stdio.json file.
        await registerLocalWriter(second, 'stdio');
        const files = readdirSync(join(sharedHome, '.gbrain', 'persistence')).filter(f => f.endsWith('.stdio.json')).sort();
        expect(files).toEqual([`${firstBrainId}.stdio.json`, `${secondBrainId}.stdio.json`].sort());
      });
    } finally {
      await first.disconnect?.().catch(() => {});
      await second.disconnect?.().catch(() => {});
      rmSync(sharedHome, { recursive: true, force: true });
      if (prev === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT;
      else process.env.GBRAIN_PGLITE_SNAPSHOT = prev;
    }
  }, 120_000);
});
