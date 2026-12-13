import { describe, expect, test } from 'bun:test';
import { runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import type { DoctorContext } from '../src/commands/doctor/types.ts';

describe('#11673 expired doctor budget does not double-count text_projection_readiness', () => {
  test('with an open engine and exhausted deadline, only one text_projection_readiness result is emitted', async () => {
    const fakeEngine = {
      kind: 'pglite',
      query: async () => [],
      execute: async () => {},
      close: async () => {},
    } as unknown as DoctorContext['engine'];

    const noopProgress = {
      start: () => {},
      step: () => {},
      finish: () => {},
    } as unknown as DoctorContext['progress'];

    const ctx: DoctorContext = {
      engine: fakeEngine,
      tier: 'standard',
      only: new Set(['text_projection_readiness']),
      progress: noopProgress,
      deadline: {
        budgetMs: 1,
        deadlineAt: Date.now() - 1000,
        explicit: true,
      },
    };

    const checks = await runDoctorRegistry(ctx);
    const projectionChecks = checks.filter((c) => c.name === 'text_projection_readiness');
    expect(projectionChecks).toHaveLength(1);
    expect(projectionChecks[0]?.status).toBe('warn');
  });

  test('with no open engine and exhausted deadline, the resident fallback still emits its budget warning', async () => {
    const noopProgress = {
      start: () => {},
      step: () => {},
      finish: () => {},
    } as unknown as DoctorContext['progress'];

    const ctx: DoctorContext = {
      tier: 'standard',
      only: new Set(['text_projection_readiness']),
      connectionFailed: true,
      progress: noopProgress,
      deadline: {
        budgetMs: 1,
        deadlineAt: Date.now() - 1000,
        explicit: true,
      },
    };

    const { projectionResidentEntry } = await import('../src/commands/doctor/checks/projection-readiness.ts');
    const checks = await runDoctorRegistry(ctx, [projectionResidentEntry]);
    const projectionChecks = checks.filter((c) => c.name === 'text_projection_readiness');
    expect(projectionChecks).toHaveLength(1);
    expect(projectionChecks[0]?.status).toBe('warn');
  });
});
