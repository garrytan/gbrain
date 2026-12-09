import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';
import { listGitEffectsCarryingReason, readPurgeSourceLocalPath } from '../src/core/engine-sql/facts-purge.ts';

test('purge helpers refuse a non-SQL engine by exact member before issuing SQL', async () => {
  const noRawSql = { capabilities: new Set() } as unknown as Pick<BrainEngine, 'executeRaw' | 'capabilities'>;
  for (const [member, call] of [
    ['readPurgeSourceLocalPath', () => readPurgeSourceLocalPath(noRawSql, 'source-example')],
    ['listGitEffectsCarryingReason', () => listGitEffectsCarryingReason(noRawSql, 'source-example', 'needle', 'escaped', 'folded')],
  ] as const) {
    await expect(call()).rejects.toMatchObject({
      code: 'engine_capability_missing',
      detail: `member=${member} capability=raw_sql outcome=none written=nothing`,
    });
  }
});

test('purge helpers preserve raw callback SQL and parameter binding', async () => {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const raw: EngineRawRead = async <R>(sql: string, params?: unknown[]): Promise<R[]> => {
    calls.push({ sql, params });
    return (sql.startsWith('SELECT local_path') ? [{ local_path: null }] : []) as R[];
  };
  expect(await readPurgeSourceLocalPath(raw, 'source-example')).toBeNull();
  expect(await listGitEffectsCarryingReason(raw, 'source-example', 'needle', 'escaped', 'folded')).toEqual([]);
  expect(calls[0]).toEqual({ sql: 'SELECT local_path FROM sources WHERE id = $1', params: ['source-example'] });
  expect(calls[1].sql).toContain('ORDER BY e.id FOR UPDATE OF e');
  expect(calls[1].params).toEqual(['source-example', 'needle', 'escaped', 'folded']);
});
