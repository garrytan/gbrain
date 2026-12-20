import { expect, test } from 'bun:test';
import { readSectionWithSpan } from '../src/core/ops/get-page-slice.ts';

async function* body() {
  yield Buffer.from('## # Plans\n\nLiteral title\n\n## Plans\n\nPlain title\n');
}

test('matches literal hashes in parsed heading text', async () => {
  const result = await readSectionWithSpan(
    { slug: 'fixture-plans', source_id: 'default' }, body(), 'Plans', 1000, text => text,
  );
  expect(result.hit.heading).toBe('Plans');
  expect(result.matchCount).toBe(1);
});

test('a literal-hash selector selects only the literal-hash heading', async () => {
  const result = await readSectionWithSpan(
    { slug: 'fixture-plans', source_id: 'default' }, body(), '# Plans', 1000, text => text,
  );
  expect(result.hit.heading).toBe('# Plans');
  expect(result.matchCount).toBe(1);
});
