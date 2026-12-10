import { expect, test } from 'bun:test';
import { v267 } from '../src/core/schema-migrations/v267-pages-title-search-index.ts';
import type { BrainEngine } from '../src/core/engine.ts';

test('an unfinished index build leaves the title index migration pending', async () => {
  const run = async (valid: boolean) => {
    const engine = { kind: 'postgres', executeRaw: async () => [{ valid, building: !valid }] } as unknown as BrainEngine;
    try { await v267.handler!(engine); return null; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  };
  expect(await run(true)).toBeNull();
  expect(await run(false) ?? '').toContain('being built by another session');
});
