import { describe, test, expect } from 'bun:test';
import { crossModalEntry } from '../src/commands/doctor/checks/data-integrity.ts';

function engineFailing(error: Error & { code?: string }) {
  return {
    kind: 'pglite',
    getConfig: async () => 'true',
    executeRaw: async () => {
      throw error;
    },
  };
}

async function statuses(error: Error & { code?: string }) {
  const checks = await crossModalEntry.run({
    engine: engineFailing(error),
    args: [],
    progress: { heartbeat() {} },
  } as never);
  return Object.fromEntries(checks.map(c => [c.name, c.status]));
}

describe('cross-modal doctor checks when queries fail', () => {
  test('statement timeout is not reported as a healthy schema skip', async () => {
    const out = await statuses(
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    );
    expect(out.cross_modal_modality_backfill).not.toBe('ok');
    expect(out.unified_multimodal_coverage).not.toBe('ok');
  });

  test('control: missing column on older schema still skips cleanly', async () => {
    const out = await statuses(Object.assign(new Error('column "modality" does not exist'), { code: '42703' }));
    expect(out.cross_modal_modality_backfill).toBe('ok');
  });
});
