import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('repair-busy selects finite static statements', () => {
  const source = readFileSync(resolve(import.meta.dir, '../src/core/engine-sql/repair-busy.ts'), 'utf8');
  expect(source).not.toContain('${stateFilter}');
  expect(source).toContain('PENDING_REPAIR_BUSY_IGNORE_QUEUED_SQL');
});
