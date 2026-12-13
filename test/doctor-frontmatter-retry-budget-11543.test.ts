/**
 * #11543: when doctor's own entry deadline (not GBRAIN_DOCTOR_FM_TIMEOUT_MS) cut the frontmatter walk short, both
 * frontmatter checks told the agent only to raise GBRAIN_DOCTOR_FM_TIMEOUT_MS. A retry that keeps the entry deadline
 * stops at the same point; `doctor --only <check> --budget-ms 0` is what lifts it (registry: an explicit budget with
 * --only replaces the entry budget).
 *
 * 1. Protects: a partial frontmatter scan names the retry that lifts doctor's deadline, and keeps the walk-timeout hint.
 * 2. Fails when: the partial messages again suggest only the walk timeout.
 * 3. Real seam: the frontmatter doctor entry on PGLite, one source registered at an empty scratch folder, a one-minute
 *    walk allowance and an entry deadline already passed (a deterministic partial scan). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { frontmatterEntry } from '../src/commands/doctor/checks/content-quality.ts';
import { withEnv } from './helpers/with-env.ts';

const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];

describe('frontmatter checks stopped by the entry deadline', () => {
  let engine: PGLiteEngine;
  let folder: string;
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), 'fm-retry-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', ['notes-example', folder]);
  }, 120_000);
  afterAll(async () => {
    await engine.disconnect();
    rmSync(folder, { recursive: true, force: true });
  });

  const run = () => withEnv({ GBRAIN_DOCTOR_FM_TIMEOUT_MS: '60000' }, () => frontmatterEntry.run({
    engine, args: ['--json'], jsonOutput: true, fastMode: false, doFix: false, dryRun: false, scope: 'brain', orphanRatioSourceId: undefined,
    progress: noProgress, skillsDirResolution: { dir: null, source: 'none' }, skillsDir: null, autoFixReport: null, schemaVersion: 0,
    connectionFailed: false, only: null, tier: 'standard', entryDeadlineAt: Date.now() - 1,
  } as unknown as DoctorContext));

  test('both checks name doctor --only <check> --budget-ms 0 and keep the walk-timeout hint', async () => {
    const checks = await run() as Check[];
    for (const name of ['frontmatter_integrity', 'frontmatter_repairable']) {
      const check = checks.find(c => c.name === name);
      expect([name, check?.status]).toEqual([name, 'warn']);
      expect(check!.message).toContain(`gbrain doctor --only ${name} --budget-ms 0`);
      expect(check!.message).toContain('GBRAIN_DOCTOR_FM_TIMEOUT_MS');
    }
  });
});
