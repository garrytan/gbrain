/** A page-backed fact date repair stays on typed page mutation paths for a Rust brain. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('fact-claim-dates does not require raw SQL before its typed page fence rewrite', () => {
  const source = readFileSync(join(import.meta.dir, '../src/core/repair/fact-claim-dates.ts'), 'utf8');
  expect(source).not.toContain("requireRawSql(ctx.engine, 'repair fact-claim-dates page write')");
});
