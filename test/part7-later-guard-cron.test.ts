import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('cron admission has a finite static SQL representation', () => {
  const source = readFileSync(resolve(import.meta.dir, '../src/core/engine-sql/facts-conversation.ts'), 'utf8');
  expect(source).not.toContain("${cronExcludedPageSql('p', '$6', '$7')}");
  expect(source).toContain('COUNT_CONVERSATION_PAGES_SQL');
});
