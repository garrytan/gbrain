import { expect, spyOn, test } from 'bun:test';
import { syncStatusOperations } from '../src/core/ops/sync-status.ts';
import { skillsCatalogOperations } from '../src/core/ops/skills-catalog.ts';
import * as sync from '../src/commands/sync.ts';
import * as catalog from '../src/core/skill-catalog.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

test('only omission selects the ambient source and catalog', async () => {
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
  try {
    await start({});
    await read({});
    expect(run.mock.calls[0]?.[1]?.sourceId).toBe('orchard');
    expect(lookup).toHaveBeenCalledTimes(1);
    const results = await Promise.all([start, read].map(call =>
      call({ source_id: '' }).then(() => 'accepted', (error: any) => error.code)));
    expect({
      results,
      syncSources: run.mock.calls.map(call => call[1]?.sourceId),
      hostLookups: lookup.mock.calls.length,
    }).toEqual({
      results: ['invalid_params', 'invalid_params'],
      syncSources: ['orchard'],
      hostLookups: 1,
    });
  } finally {
    lookup.mockRestore();
    publish.mockRestore();
    run.mockRestore();
  }
});
