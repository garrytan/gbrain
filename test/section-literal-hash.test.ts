import { expect, test } from 'bun:test';
import { readSectionWithSpan } from '../src/core/ops/get-page-slice.ts';

async function* bodyLiteralFirst() {
  yield Buffer.from('## # Plans\n\nLiteral title\n\n## Plans\n\nPlain title\n');
}

async function* bodyPlainFirst() {
  yield Buffer.from('## Plans\n\nPlain title\n\n## # Plans\n\nLiteral title\n');
}

test('plain selector matches only plain heading when a literal-hash heading also exists (#12887)', async () => {
  const result = await readSectionWithSpan(
    { slug: 'fixture-plans', source_id: 'default' }, bodyLiteralFirst(), 'Plans', 1000, text => text,
  );
  expect(result.hit.heading).toBe('Plans');
  expect(result.matchCount).toBe(1);
});

test('literal-hash selector selects only the literal-hash heading regardless of order (#12887)', async () => {
  const a = await readSectionWithSpan(
    { slug: 'fixture-plans', source_id: 'default' }, bodyLiteralFirst(), '# Plans', 1000, text => text,
  );
  expect(a.hit.heading).toBe('# Plans');
  expect(a.matchCount).toBe(1);
  expect((a.fields.section as { text: string }).text).toContain('Literal title');

  const b = await readSectionWithSpan(
    { slug: 'fixture-plans', source_id: 'default' }, bodyPlainFirst(), '# Plans', 1000, text => text,
  );
  expect(b.hit.heading).toBe('# Plans');
  expect(b.matchCount).toBe(1);
  expect((b.fields.section as { text: string }).text).toContain('Literal title');
});

test('leading ATX hashes in selector still fall back when no literal-hash heading exists', async () => {
  async function* plainOnly() {
    yield Buffer.from('## Next Steps\n\nShip it.\n');
  }
  const result = await readSectionWithSpan(
    { slug: 'fixture-next', source_id: 'default' }, plainOnly(), '## next steps', 1000, text => text,
  );
  expect(result.hit.heading).toBe('Next Steps');
  expect(result.matchCount).toBe(1);
});
