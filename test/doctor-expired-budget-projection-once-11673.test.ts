/**
 * #11673: with the overall deadline already spent, the registry wrote a budget
 * unknown for every name an entry declares before running it. The resident
 * projection entry has nothing to report while an engine is open (the database
 * entry reports text_projection_readiness), yet it added a second unknown for
 * the same check. Now one verdict comes from the database entry; with no
 * engine the resident entry keeps its own budget unknown.
 */
import { describe, expect, test } from 'bun:test';
import { runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { projectionResidentEntry } from '../src/commands/doctor/checks/projection-readiness.ts';
import { pgvectorEntry } from '../src/commands/doctor/checks/schema-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];
const engine = { kind: 'pglite', async executeRaw() { return []; }, async getConfig() { return null; } } as unknown as BrainEngine;

function spentCtx(withEngine: boolean): DoctorContext {
  const now = Date.now();
  return {
    engine: withEngine ? engine : null, args: ['--json'], jsonOutput: true, fastMode: false, doFix: false, dryRun: false, scope: 'brain',
    orphanRatioSourceId: undefined, progress: noProgress, skillsDirResolution: { dir: null, source: 'none' }, skillsDir: null,
    autoFixReport: null, schemaVersion: 0, connectionFailed: false, only: null, tier: 'standard',
    deadline: { startedAt: now - 5_000, budgetMs: 1_000, deadlineAt: now - 4_000, explicit: true },
  } as unknown as DoctorContext;
}
const named = (checks: { name: string }[]) => checks.filter(c => c.name === 'text_projection_readiness');

describe('an expired doctor budget reports text_projection_readiness once (#11673)', () => {
  test('with an open engine only the database entry reports it', async () => {
    const checks = await runDoctorRegistry(spentCtx(true), [projectionResidentEntry, pgvectorEntry]);
    expect(named(checks)).toHaveLength(1);
    expect(named(checks)[0]).toMatchObject({ status: 'warn' });
  });

  test('with no engine the resident entry keeps its own budget unknown', async () => {
    const checks = await runDoctorRegistry(spentCtx(false), [projectionResidentEntry]);
    expect(named(checks)).toHaveLength(1);
  });
});
