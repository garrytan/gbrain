import { expect, test } from 'bun:test';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';
import { listGitEffectsCarryingReason, readPurgeSourceLocalPath } from '../src/core/engine-sql/facts-purge.ts';

test('purge helpers dispatch engine inputs to the named typed members', async () => {
  const calls: unknown[][] = [];
  const effect = { id: '7', state: 'pending', request_id: 'request-example', data: {} };
  const engine = {
    async readPurgeSourceLocalPath(sourceId: string) { calls.push(['path', sourceId]); return '/checkout-example'; },
    async listGitEffectsCarryingReason(...args: [string, string, string, string]) { calls.push(['effects', ...args]); return [effect]; },
  };
  expect(await readPurgeSourceLocalPath(engine, 'source-example')).toBe('/checkout-example');
  expect(await listGitEffectsCarryingReason(engine, 'source-example', 'needle', 'escaped', 'folded')).toEqual([effect]);
  expect(calls).toEqual([
    ['path', 'source-example'],
    ['effects', 'source-example', 'needle', 'escaped', 'folded'],
  ]);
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
