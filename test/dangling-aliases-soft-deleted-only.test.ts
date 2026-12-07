import { expect, test } from 'bun:test';
import { checkDanglingAliases } from '../src/core/onboard/checks.ts';
import { ORPHANED_ALIAS_COUNTS_SQL } from '../src/core/repair/aliases.ts';
import type { BrainEngine } from '../src/core/engine.ts';

// Only soft-deleted pages' aliases remain: nothing to repair, so doctor must not warn.
test('dangling_aliases is ok/info when every alias row belongs to a soft-deleted page', async () => {
  const engine = {
    executeRaw: async (sql: string) =>
      sql === ORPHANED_ALIAS_COUNTS_SQL ? [] : [{ slug_redirects: 0, page_aliases: 3 }],
  } as unknown as BrainEngine;
  const { check } = await checkDanglingAliases(engine);
  expect(check.details).toMatchObject({ orphaned: [], soft_deleted: { page_aliases: 3 } });
  expect(check.status).toBe('ok');
  expect(check.severity).toBe('info');
  expect(check.fix).toBeUndefined();
});
