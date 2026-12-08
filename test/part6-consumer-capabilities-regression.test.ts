import { expect, test } from 'bun:test';
import { CONSUMER_CAPABILITIES, RENEW_CONSUMER_SQL, renewConsumerRow } from '../src/core/engine-sql/persistence-claims.ts';

test('consumer renewal retains every current capability in its SQL writer', async () => {
  const statements: string[] = [];
  const executor = {
    executeRaw: async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
      statements.push(sql);
      return [];
    },
  };
  await renewConsumerRow(executor, {
    hostId: '00000000-0000-4000-8000-000000000061', pid: 61, nonce: 'consumer-example',
    pidNs: null, kind: 'serve', mode: 'full', restartRequired: false, rootBarrierAgeMs: null,
    pool: null, hostJsonPath: '/example/host.json', persistenceHome: '/example',
    mintedUnder: null, version: '0.0.0.0', purgeMs: 60_000, bootId: null, processStart: null,
  });
  expect(CONSUMER_CAPABILITIES).toContain('fast_import_head_1');
  expect(CONSUMER_CAPABILITIES).toContain('head_pin_1');
  expect(statements).toEqual([RENEW_CONSUMER_SQL]);
  expect(statements[0]).toContain(`ARRAY['${CONSUMER_CAPABILITIES.join("','")}']::text[]`);
});
