import { expect, test } from 'bun:test';
import { deleteSourceRecord } from '../src/core/engine-sql/sources.ts';
import { sqlTopologyStore } from '../src/core/engine-sql/topology-store.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';

function capturedSourceExecutor() {
  const calls: string[] = [];
  const exec: SqlExecutor = {
    dialect: 'postgres',
    capabilities: {} as SqlExecutor['capabilities'],
    transaction: (fn: (tx: SqlExecutor) => Promise<unknown>) => fn(exec),
    async run(fragment: { strings: readonly string[] }, _opts?: unknown) {
      const text = fragment.strings.join('?');
      calls.push(text);
      return { rows: text.includes('SELECT id, 0 AS stranded FROM gone') ? [{ id: 'gone', stranded: 0 }] : [], affectedRows: 0 };
    },
    async executeRaw(sql: string) {
      calls.push(sql);
      if (sql.includes("has_table_privilege('engine_shadow_row_images'")) return [{ ok: true }];
      if (sql.includes('SELECT array_agg(DISTINCT substr(a')) return [{ slugs: ['notes/captured'] }];
      if (sql.includes('WITH ids AS MATERIALIZED')) return [{ n: 1 }];
      return [];
    },
  } as unknown as SqlExecutor;
  return { exec, calls };
}

test('deleteSourceRecord scrubs retained shadow page images after source removal', async () => {
  const { exec, calls } = capturedSourceExecutor();
  await expect(deleteSourceRecord(exec, 'gone')).resolves.toEqual({ deleted: true, stranded: 0 });
  expect(calls.some(sql => sql.includes('SELECT array_agg(DISTINCT substr(a'))).toBe(true);
  expect(calls.some(sql => sql.includes('WITH ids AS MATERIALIZED'))).toBe(true);
});

test('topology rescrub removes retained shadow page images after source removal', async () => {
  const { exec, calls } = capturedSourceExecutor();
  await expect(sqlTopologyStore(exec).rescrubRemovedSource('gone')).resolves.toBeUndefined();
  expect(calls.some(sql => sql.includes('SELECT array_agg(DISTINCT substr(a'))).toBe(true);
  expect(calls.some(sql => sql.includes('WITH ids AS MATERIALIZED'))).toBe(true);
});
