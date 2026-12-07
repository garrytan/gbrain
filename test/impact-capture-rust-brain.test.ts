/**
 * Remediation impact capture (onboard/impact-capture.ts) on an engine that cannot serve one of its reads or writes.
 *
 * The capture is best effort: a failed read records an unknown metric and a failed write only logs. A refusal for a missing
 * engine capability is neither. A Rust brain keeps no impact log, and it refuses the write by name; the remediation run
 * (`closeImpactOrMark`) turns that refusal into `impact_log: not_recorded: engine_capability_missing` on the step. That
 * handler can only run if the writer lets the refusal through. The two raw metric reads also refuse before they start.
 *
 * Protects: raw metric capture and the log writer refuse before any raw query; a remediation step whose log write is
 * refused stays completed and says so. Fails when the writer swallows the refusal or any metric starts raw SQL.
 * Seams: the real Rust store; real remediation with inline jobs on PGLite whose `insertImpactLogRow` is made to refuse.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { openRustBrain, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { captureMetric, writeImpactLogRow } from '../src/core/onboard/impact-capture.ts';
import { runRemediation } from '../src/core/remediation/index.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let brain: RustBrainDir;
let pglite: PGLiteEngine;
let schemaVersion: string;

beforeAll(async () => {
  brain = await openRustBrain();
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
  schemaVersion = (await pglite.getConfig('version'))!;
});
afterAll(async () => {
  await brain.engine.disconnect();
  rmSync(brain.dir, { recursive: true, force: true });
  await pglite.disconnect();
});
beforeEach(async () => {
  await resetPgliteState(pglite);
  await pglite.setConfig('version', schemaVersion);
});

const attribution = { remediation_id: 'extract.stale', started_at: '2026-01-01T00:00:00.000Z' };

describe('impact capture on a Rust brain', () => {
  test('the raw metrics refuse before their queries begin', async () => {
    await expect(captureMetric(brain.engine, 'takes_count')).rejects.toThrow('onboard impact capture');
    await expect(captureMetric(brain.engine, 'entity_link_coverage')).rejects.toThrow('onboard impact capture');
    await expect(captureMetric(brain.engine, 'timeline_coverage')).rejects.toThrow('onboard impact capture');
  });

  test('the log write is refused by name, not swallowed', async () => {
    await expect(writeImpactLogRow(brain.engine, attribution, 'orphan_count', 3, 0)).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });
});

describe('a remediation step whose impact write is refused', () => {
  test('stays completed and is marked not recorded', async () => {
    await pglite.putPage('notes/kickoff-example', { type: 'note', title: 'Kickoff', compiled_truth: 'Met [[people/carol-example]] and [[companies/delta-example]].' });
    await pglite.putPage('people/carol-example', { type: 'person', title: 'Carol Example', compiled_truth: 'An engineer.' });
    await pglite.putPage('companies/delta-example', { type: 'company', title: 'Delta Example', compiled_truth: 'A company.' });
    const write = spyOn(pglite, 'insertImpactLogRow').mockRejectedValue(capabilityMissing('raw_sql', 'insertImpactLogRow'));
    try {
      const result = await runRemediation(pglite, { targetScore: 0, inlineJobs: true });
      const step = result.submitted.find((s) => s.id === 'extract.stale');
      expect(step?.status).toBe('completed');
      expect(step?.impact_log).toBe('not_recorded: engine_capability_missing');
    } finally {
      write.mockRestore();
    }
  });
});
