import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schemaPacksOperations } from '../src/core/ops/schema-packs.ts';
import { withEnv } from './helpers/with-env.ts';

test('schema_lint defaults to the active pack only when pack is omitted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pack-selection-'));
  try {
    await withEnv({ GBRAIN_HOME: root }, async () => {
      const lint = schemaPacksOperations.find(op => op.name === 'schema_lint')!;
      const ctx = { remote: false, engine: { getConfig: async () => null } } as never;
      const run = async (args: Record<string, string>) =>
        lint.handler(ctx, args).catch(() => null);
      expect(await run({})).toHaveProperty('ok');
      expect(await run({ pack: ' ' })).toEqual({ error: 'pack_not_found', pack: ' ' });
      expect(await run({ pack: '' })).toEqual({ error: 'pack_not_found', pack: '' });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
