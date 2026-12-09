import { expect, test } from 'bun:test';
import { unscopedExecutor, type LegacyUnscopedRead } from '../src/core/engine-sql/brands.ts';
import { PGLITE_CAPABILITIES } from '../src/core/engine-sql/dialect-pglite.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { listLifetimeClaimEvents, readBeliefEventValue } from '../src/core/engine-sql/belief-purge-ledger.ts';

const otherEvent = { value: { fact: 'other source claim' }, value_hash: 'other-hash', redacted_fields: null };
const otherLifetimeClaim = { id: 41, claim: 'other source claim', claim_fp: 'other-fp' };

/**
 * A minimal two-source belief_events table: the recorder only returns the other-source row when the production query
 * omits its source predicate. This keeps the regression discriminating without importing either engine facade.
 */
function twoSourceEvents(): LegacyUnscopedRead {
  const exec: SqlExecutor = {
    dialect: 'pglite', capabilities: PGLITE_CAPABILITIES,
    async query() { throw new Error('unexpected query'); },
    async run() { throw new Error('unexpected run'); },
    async unsafe() { throw new Error('unexpected unsafe'); },
    async transaction(fn) { return fn(exec); },
    async executeRaw<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const sourceScoped = /WHERE source_id = \$1/.test(sql) && params[0] === 'default';
      if (sql.includes('SELECT value, value_hash, redacted_fields')) {
        return (sourceScoped ? [] : [otherEvent]) as T[];
      }
      if (sql.includes("COALESCE(value->>'fact'")) {
        return (sourceScoped ? [] : [otherLifetimeClaim]) as T[];
      }
      throw new Error(`unexpected belief source-scope query: ${sql}`);
    },
  };
  return unscopedExecutor(exec, 'fixture of the source boundary on an existing unscoped belief read');
}

test('belief event-value read does not expose another source event', async () => {
  const exec = twoSourceEvents();
  expect(await readBeliefEventValue(exec, 'default', 41)).toBeNull();
});

test('belief lifetime-claim read does not expose another source claim', async () => {
  const exec = twoSourceEvents();
  expect(await listLifetimeClaimEvents(exec, 'default', ['e0000000-0000-4000-8000-000000000001'], 0)).toEqual([]);
});
