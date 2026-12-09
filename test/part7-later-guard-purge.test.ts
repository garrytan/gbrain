import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = (file: string) => readFileSync(resolve(import.meta.dir, `../src/core/engine-sql/${file}`), 'utf8');
test('purge planner uses finite static predicates', () => {
  const text = source('facts-purge.ts');
  expect(text).not.toContain("${unbackedEntitySql('facts')}");
  expect(text).not.toContain("${outcomeMarkerSql('facts')}");
  expect(text).toContain('PLAN_FACT_PURGE_IDS_SQL');
});
test('purge verifier uses finite static hold residue predicate', () => {
  const text = source('purge-verify.ts');
  expect(text).not.toContain("${trustedSql(holdResidueOfDeletedPageSql('h', 'd.pid', 'd.slug'))}");
  expect(text).toContain('HOLD_RESIDUE_OF_DELETED_PAGE_SQL');
});
