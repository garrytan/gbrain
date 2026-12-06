import { describe, expect, test } from 'bun:test';
import { syncConfigKeysEntry } from '../src/commands/doctor/checks/sync-config-keys.ts';

describe('doctor sync_config_keys read failures', () => {
  test('warns with unknown health when configuration reads fail', async () => {
    const ctx = {
      engine: {
        getConfig: async () => {
          throw new Error('database connection lost');
        },
      },
      progress: { heartbeat: () => {} },
    } as never;

    const checks = await syncConfigKeysEntry.run(ctx);
    expect(Array.isArray(checks)).toBe(true);
    const [check] = checks as Array<{ name: string; status: string; message: string; details?: Record<string, unknown> }>;
    expect(check?.name).toBe('sync_config_keys');
    expect(check?.status).toBe('warn');
    expect(check?.details?.health).toBe('unknown');
    expect(check?.message).toContain('database connection lost');
  });

  test('stays ok when engine reads succeed with no stored keys', async () => {
    const ctx = {
      engine: {
        getConfig: async () => null,
      },
      progress: { heartbeat: () => {} },
    } as never;

    const checks = await syncConfigKeysEntry.run(ctx);
    expect(checks).toMatchObject([{ name: 'sync_config_keys', status: 'ok' }]);
  });

  test('still reports retired keys when only some reads fail', async () => {
    const ctx = {
      engine: {
        getConfig: async (key: string) => {
          if (key === 'sync.hold_cap') return '200';
          throw new Error('transient read error');
        },
      },
      progress: { heartbeat: () => {} },
    } as never;

    const checks = await syncConfigKeysEntry.run(ctx);
    expect(checks).toMatchObject([{ name: 'sync_config_keys', status: 'warn' }]);
    expect((checks as Array<{ message: string }>)[0]?.message).toContain('sync.hold_cap=200');
  });
});
