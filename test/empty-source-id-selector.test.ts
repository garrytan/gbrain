import { expect, spyOn, test } from 'bun:test';
import { syncStatusOperations } from '../src/core/ops/sync-status.ts';
import { skillsCatalogOperations } from '../src/core/ops/skills-catalog.ts';
import * as sync from '../src/commands/sync.ts';
import * as catalog from '../src/core/skill-catalog.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

test('empty or whitespace-only source_id is rejected in sync_brain and get_skill (#12905)', async () => {
  const ctx = {
    sourceId: 'orchard',
    remote: false,
    engine: { executeRaw: async () => [], getConfig: async () => null },
  } as unknown as OperationContext;
  const run = spyOn(sync, 'performSync').mockResolvedValue({} as never);
  const publish = spyOn(catalog, 'readMcpPublishSkills').mockResolvedValue(true);
  const lookup = spyOn(catalog, 'getSkillDetail').mockReturnValue({} as never);
  const start = (params: Record<string, unknown>) =>
    syncStatusOperations[0]!.handler(ctx, { dry_run: true, ...params });
  const read = (params: Record<string, unknown>) =>
    skillsCatalogOperations.find(op => op.name === 'get_skill')!
      .handler(ctx, { name: 'pruning', ...params });
  const list = (params: Record<string, unknown>) =>
    skillsCatalogOperations.find(op => op.name === 'list_skills')!
      .handler(ctx, { schema_version: 2, ...params });
  try {
    await start({});
    await read({});
    expect(run.mock.calls[0]?.[1]?.sourceId).toBe('orchard');
    expect(lookup).toHaveBeenCalledTimes(1);
    const results: string[] = [];
    for (const bad of ['', '   ', '\t']) {
      for (const call of [start, read, list]) {
        results.push(await call({ source_id: bad }).then(() => 'accepted', (error: any) => error.code));
      }
    }
    expect({
      results,
      syncSources: run.mock.calls.map(call => call[1]?.sourceId),
      hostLookups: lookup.mock.calls.length,
    }).toEqual({
      results: Array(9).fill('invalid_params'),
      syncSources: ['orchard'],
      hostLookups: 1,
    });
  } finally {
    lookup.mockRestore();
    publish.mockRestore();
    run.mockRestore();
  }
});
