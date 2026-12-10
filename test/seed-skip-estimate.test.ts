import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

test.each([false, true])('the first store open follows the estimate choice (skip=%s)', async skip => {
  const root = mkdtempSync(join(tmpdir(), 'seed-sizing-'));
  try {
    await withEnv({ GBRAIN_HOME: root }, async () => {
      const opened: string[] = [];
      await runEngineShadow(['seed', ...(skip ? ['--skip-disk-check'] : []), '--json'], {
        config: () => ({ engine: 'pglite', database_path: join(root, 'corpus') }),
        openPrimary: async () => ({ kind: 'pglite', capabilities: new Set(), disconnect: async () => {} }) as unknown as BrainEngine,
        loadAddon: async () => ({ ok: true, addon: {} as never }),
        openStore: async (_addon: unknown, path: string) => {
          opened.push(path);
          throw Object.assign(new Error('store busy'), { code: 'rust_store_locked' });
        },
        out: () => {}, err: () => {},
      } as never).catch(() => undefined);
      expect(opened).toHaveLength(1);
      expect(basename(dirname(opened[0]!)).startsWith('.seed-plan-')).toBe(!skip);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
