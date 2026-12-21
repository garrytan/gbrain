import { expect, test } from 'bun:test';
import { readSectionWithSpan } from '../src/core/ops/get-page-slice.ts';
import { applyPageSectionEdit } from '../src/core/persistence/page-edit.ts';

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

test('replace on ## # Plans preserves leading ## Plans body line and strips echoed ## # Plans (#12887)', () => {
  const page = { slug: 'fixture-plans', title: 'Plans', type: 'note', compiled_truth: '## # Plans\n\nOld\n', timeline: '' } as any;
  const kept = applyPageSectionEdit(page, [], false, { mode: 'replace', heading: '# Plans', content: '## Plans\nNew' });
  expect(kept.after).toContain('## Plans\nNew');
  const stripped = applyPageSectionEdit(page, [], false, { mode: 'replace', heading: '# Plans', content: '## # Plans\n\nFresh' });
  expect(stripped.after.match(/## # Plans/g)?.length).toBe(1);
  expect(stripped.after).toContain('Fresh');
});

test('stripped-ATX fallback skips blank lines so >2 MiB whitespace never exhausts buffer or fabricates dot (#12887)', async () => {
  async function* spacePaddedSection() {
    yield Buffer.from('## Plans\n');
    const spaceLine = Buffer.from(' '.repeat(65535) + '\n');
    for (let i = 0; i < 36; i++) yield spaceLine;
    yield Buffer.from('Real text after whitespace\n');
  }
  const spaceRes = await readSectionWithSpan(
    { slug: 'fixture-padded', source_id: 'default' }, spacePaddedSection(), '## Plans', 1000, text => text,
  );
  const spaceSec = spaceRes.fields.section as { text: string; truncated?: boolean };
  expect(spaceSec.text).toContain('Real text after whitespace');
  expect(spaceSec.text).not.toEndWith('\n.');
  expect(Boolean(spaceSec.truncated)).toBe(false);

  async function* manyBlankLinesSection() {
    yield Buffer.from('## Plans\n');
    const blankChunk = Buffer.from('\n'.repeat(50_000));
    for (let i = 0; i < 4; i++) yield blankChunk;
    yield Buffer.from('Tail\n');
  }
  const blankRes = await readSectionWithSpan(
    { slug: 'fixture-blanks', source_id: 'default' }, manyBlankLinesSection(), '## Plans', 1000, text => text,
  );
  const blankSec = blankRes.fields.section as { text: string; truncated?: boolean };
  expect(blankSec.text).not.toEndWith('\n.');
});
