/**
 * #13277: the line edits behind an automatic write to a `## Facts` table that holds a person's own text
 * (facts/fence-in-place.ts). Each edit keeps every line it does not own byte for byte, reads back as the rows it had
 * plus its own change, and refuses a table with a row nobody can read or a repeated marker. Pure text, synthetic data.
 */
import { describe, expect, test } from 'bun:test';
import { FenceRewriteRefusal } from '../src/core/fence-shared.ts';
import { FACTS_FENCE_BEGIN as B, FACTS_FENCE_END as E, factsFenceEditor, parseFactsFenceFor, upsertFactRow, type NewFactRow, type ParsedFact } from '../src/core/facts-fence.ts';
import { addFactRow, endFactRow, factRowEditor, factsTableHoldsText } from '../src/core/facts/fence-in-place.ts';
import { planAcceptFence, planUndoFence, type PairFact } from '../src/core/facts/proposal-supersede.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END, upsertTakeRow } from '../src/core/takes-fence.ts';

const HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |';
const RULE = '|---|---|---|---|---|---|---|---|---|---|';
const ONE = '| 1 | Alice   likes tea | fact | 1 | world | low | 2026-01-05 |  | manual |  |';
const TWO = '| 2 | Alice runs the lab | fact | 0.90 | private | medium |  |  | manual | from Bob |';
const NOTE = '> Ask about Lisbon.';
const table = (...lines: string[]) => `# Alice\n\n## Facts\n\n${B}\n${lines.join('\n')}\n${E}\n\nAfter.\n`;
const row = (extra: Partial<NewFactRow> = {}): NewFactRow & { rowNum: number } => ({ rowNum: 7, claim: 'Alice moved | to\nParis', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'chat', ...extra });
const end = (fact: ParsedFact): ParsedFact => ({ ...fact, active: false, validUntil: '2026-02-01', context: 'retired: gone' });
const facts = (body: string, slug?: string) => {
  const parsed = parseFactsFenceFor(body, { slug });
  expect(parsed.warnings).toEqual([]);
  return parsed.facts;
};
const kept = (before: string, after: string, changed: string[] = []) => {
  const lines = after.split('\n');
  let from = 0;
  for (const line of before.split('\n').filter(l => !changed.includes(l))) {
    const at = lines.indexOf(line, from);
    expect({ line, kept: at !== -1 }).toEqual({ line, kept: true });
    from = at + 1;
  }
};

const LAYOUTS: Array<[string, string]> = [
  ['a note after the rows', table('', HEADER, RULE, ONE, TWO, '', NOTE)],
  ['a note before the header', table(NOTE, '', HEADER, RULE, ONE, TWO)],
  ['a note between the rows', table(HEADER, RULE, ONE, NOTE, TWO)],
  ['Windows line endings', table('', HEADER, RULE, ONE, TWO, '', NOTE).replace(/\n/g, '\r\n')],
  ['no line break before the end marker', table(HEADER, RULE, NOTE, ONE, TWO).replace(`\n${E}`, E)],
  ['reordered columns', table('| # | kind | claim | visibility | confidence | notability | source | context | valid_from | valid_until |', RULE,
    '| 1 | fact | Alice likes tea | world | 1 | low | manual |  |  |  |', '| 2 | fact | Alice runs the lab | private | 0.9 | medium | manual | from Bob |  |  |', NOTE)],
  ['a header with no optional column', table('| # | kind | claim | confidence | visibility | notability | valid_from | valid_until | source |', '|---|---|---|---|---|---|---|---|---|',
    '| 1 | fact | Alice likes tea | 1 | world | low |  |  | manual |', '| 2 | fact | Alice runs the lab | 1 | private | medium |  |  | manual |', NOTE)],
];

describe('one row of a facts table that holds other text', () => {
  for (const [name, body] of LAYOUTS) {
    test(`${name}: a row is added and every other line stays`, () => {
      const plain = addFactRow(body, row());
      expect(facts(plain)).toEqual([...facts(body), ...facts(upsertFactRow('', row()).body)]);
      kept(body.replace(`|${E}`, `|\n${E}`), plain);
      const widened = addFactRow(body, row({ context: 'from mail', attributedTo: 'user', claimMetric: 'mrr', claimValue: 5 }));
      expect(facts(widened).at(-1)).toMatchObject({ rowNum: 7, claim: 'Alice moved | to\nParis', context: 'from mail', attributedTo: 'user', claimMetric: 'mrr', claimValue: 5 });
      expect(facts(widened).slice(0, 2)).toEqual(facts(body));
      if (body.includes('\r\n')) expect(widened.replace(/\r\n/g, '')).not.toContain('\n');
    });

    test(`${name}: a row is ended and every other row stays`, () => {
      const ended = endFactRow(body, 2, end)!;
      const [first, second] = facts(body);
      expect(facts(ended)).toMatchObject([first!, { ...second!, active: false, validUntil: '2026-02-01', context: 'retired: gone' }]);
      expect(ended).toContain(NOTE);
      expect(endFactRow(body, 9, end)).toBeNull();
    });
  }

  test('a block that holds only text gets its table after the text', () => {
    const body = table(NOTE);
    const next = addFactRow(body, row());
    expect(facts(next)).toHaveLength(1);
    kept(body, next);
  });

  test("a holding page's entity column is read and written", () => {
    const slug = 'memory/unattributed';
    const body = upsertFactRow('', row({ rowNum: 1, entity: 'people/bob-example' }), { slug }).body.replace(E, `${NOTE}\n${E}`);
    const next = addFactRow(body, row({ rowNum: 2, entity: 'people/alice-example' }), { slug });
    expect(facts(next, slug).map(f => f.entity)).toEqual(['people/bob-example', 'people/alice-example']);
    expect(facts(endFactRow(next, 1, end, { slug })!, slug).map(f => [f.active, f.entity])).toEqual([[false, 'people/bob-example'], [true, 'people/alice-example']]);
  });

  test('a row nobody can read, or a repeated marker, still refuses', () => {
    const unreadable = table(HEADER, RULE, ONE, '| 2 | Alice runs the lab | fact |', NOTE);
    expect(() => addFactRow(unreadable, row())).toThrow(FenceRewriteRefusal);
    expect(endFactRow(unreadable, 1, end)).toBeNull();
    const twice = table(HEADER, RULE, ONE, NOTE) + table(HEADER, RULE, TWO);
    expect(() => addFactRow(twice, row())).toThrow(FenceRewriteRefusal);
    expect(endFactRow(twice, 1, end)).toBeNull();
    for (const compiled_truth of [unreadable, twice]) {
      expect(() => factRowEditor({ compiled_truth, timeline: table(HEADER, RULE, TWO, NOTE) }, 'compiled_truth').append(row())).toThrow(FenceRewriteRefusal);
    }
  });
});

describe('the edges of an edit beside text', () => {
  test('a row that no longer says what the ending fact says is left alone, with and without other text', () => {
    for (const body of [table(HEADER, RULE, ONE, TWO), table(HEADER, RULE, ONE, TWO, NOTE)]) {
      const fact = { fact: ' Alice runs the lab\r\n', source: facts(body)[1]!.source ?? null, entity_slug: null };
      expect(endFactRow(body, 2, end, { fact: { ...fact, fact: 'Alice adopted a cat' } })).toBeNull();
      expect(endFactRow(body, 2, end, { fact: { ...fact, source: 'example-connector' } })).toBeNull();
      expect(facts(endFactRow(body, 2, end, { fact })!)[1]!.active).toBe(false);
    }
  });

  test('a page file reads the tables of both its sections', () => {
    const split = (body: string, timeline: string) => `${body}\n<!-- timeline -->\n\n${timeline}`;
    const [clean, noted] = [table(HEADER, RULE, ONE), table(HEADER, RULE, TWO, NOTE)];
    const next = addFactRow(split(clean, noted), row());
    expect(next.endsWith(noted)).toBe(true);
    expect(facts(next).map(f => f.rowNum)).toEqual([1, 7]);
    const unreadable = table(HEADER, RULE, '| 3 | Alice likes tea | fact |');
    expect(factsTableHoldsText(split(noted, clean))).toBe(true);
    expect(factsTableHoldsText(split(noted, unreadable))).toBe(false);
  });

  test("only the rule right under the header is widened, never a person's own line of dashes", () => {
    const [header, rule] = ['| # | kind | claim | confidence | visibility | notability | valid_from | valid_until | source |', '|---|---|---|---|---|---|---|---|---|'];
    const [first, own] = ['| 1 | fact | Alice likes tea | 1 | world | low |  |  | manual |', '| --- | --- |'];
    const body = table(header, NOTE, first, own);
    for (const next of [addFactRow(body, row({ context: 'from mail' })), endFactRow(body, 1, end)!]) {
      expect(next).toContain(`\n${own}\n`);
      expect(facts(next).at(-1)!.context).toBeTruthy();
    }
    expect(endFactRow(table(header, NOTE, own, first), 1, end)).toContain(`\n${own}\n`);
    expect(addFactRow(table(header, rule, first, own, NOTE), row({ context: 'from mail' }))).toContain(`${rule} --- |\n`);
  });

  test('Windows line endings stay when the end marker shares a line with the table', () => {
    for (const body of [table(HEADER, RULE, NOTE, ONE).replace(`\n${E}`, E), `# Alice\n\n${B}${NOTE}${E}\n`].map(b => b.replace(/\n/g, '\r\n'))) {
      expect(addFactRow(body, row()).replace(/\r\n/g, '')).not.toContain('\n');
    }
  });
});

describe('the batch editor', () => {
  const edit = (editor: ReturnType<typeof factsFenceEditor>) => {
    editor.append(row());
    editor.append(row({ rowNum: 8, claim: 'Alice sold the lab' }));
    editor.strike(2, 8, '2026-02-01');
    editor.append(row({ rowNum: 9, claim: 'Alice plays chess' }));
    editor.strike(7, 9);
    return editor.page();
  };

  test('beside text it leaves the same rows a table without text gets', () => {
    const [clean, noted] = [table(HEADER, RULE, ONE, TWO), table(HEADER, RULE, ONE, TWO, NOTE)];
    const next = edit(factRowEditor({ compiled_truth: noted, timeline: '' }, 'compiled_truth'));
    expect(facts(next.compiled_truth)).toEqual(facts(edit(factsFenceEditor({ compiled_truth: clean, timeline: '' }, 'compiled_truth')).compiled_truth));
    expect(next.compiled_truth).toContain(`${ONE}\n`);
    expect(next.compiled_truth).toContain(NOTE);
  });

  test('a row in the other section is struck there', () => {
    const next = edit(factRowEditor({ compiled_truth: table(HEADER, RULE, ONE), timeline: table(HEADER, RULE, TWO, NOTE) }, 'compiled_truth'));
    expect(facts(next.timeline)).toMatchObject([{ rowNum: 2, active: false, supersededBy: 8 }]);
    expect(next.timeline).toContain(NOTE);
    expect(facts(next.compiled_truth).map(f => f.rowNum)).toEqual([1, 7, 8, 9]);
  });

  test('a table without other text is edited exactly as before', () => {
    const page = { compiled_truth: table(HEADER, RULE, ONE, TWO), timeline: '' };
    expect(edit(factRowEditor(page, 'compiled_truth'))).toEqual(edit(factsFenceEditor(page, 'compiled_truth')));
  });
});

describe('accepting a proposed newer fact', () => {
  const HOLDING = 'memory/unattributed';
  const pair = (extra: Partial<PairFact> = {}): PairFact => ({ id: 1, source_id: 'default', entity_slug: 'people/alice-example', visibility: 'world', fact: 'Alice likes tea',
    expired_at: null, valid_until: null, superseded_by: null, row_num: 1, source_markdown_slug: 'people/alice-example', source: 'manual', ...extra });

  test("the old fact's row on a holding page is ended there, and undo restores it", () => {
    const body = table(`${HEADER} claim_metric | claim_value | claim_unit | claim_period | attributed_to | entity |`, `${RULE}---|---|---|---|---|---|`,
      '| 1 | Alice likes tea | fact | 1.0 | world | low |  |  | manual |  |  |  |  |  |  | people/alice-example |');
    const plan = planAcceptFence(body, pair({ source_markdown_slug: HOLDING }), pair({ id: 2, row_num: 2, source_markdown_slug: HOLDING }), '2026-02-01')!;
    expect(facts(plan.body, HOLDING)).toMatchObject([{ claim: 'Alice likes tea', active: false, entity: 'people/alice-example' }]);
    const state = (row: ParsedFact) => ({ slug: HOLDING, row_num: 1, row, page_revision: null, file: false });
    const undone = planUndoFence(plan.body, state(plan.before), state(plan.after));
    expect(facts((undone as { body: string }).body, HOLDING)).toEqual(facts(body, HOLDING));
  });

  test("a row that took the old fact's number is not ended", () => {
    for (const taken of [ONE.replace('Alice   likes tea', 'Alice adopted a cat'), ONE.replace('| manual |', '| chat |')]) {
      expect(planAcceptFence(table(HEADER, RULE, taken), pair(), pair({ id: 2, row_num: 2 }), '2026-02-01')).toBeNull();
    }
  });
});

test("a person's text beside a removed take's number keeps the takes table from being rebuilt", () => {
  const takes = (line: string) => `# Alice\n\n${TAKES_FENCE_BEGIN}\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n${line}\n${TAKES_FENCE_END}\n`;
  const removed = '| 1 | ~~(removed)~~ | take | world | 0.0 |  | removed |';
  const add = (body: string) => upsertTakeRow(body, { claim: 'New take', kind: 'take', holder: 'world', weight: 0.5, active: true });
  expect(add(takes(removed)).rowNum).toBe(2);
  for (const line of [`${removed} keep this note |`, removed.replace('|  | removed', '| ask Bob | removed'),
    removed.replace('| world |', '| people/alice-example |'), removed.replace('| take |', '| bet |'), removed.replace('| 0.0 |', '| 0.7 |')]) {
    expect(parseTakesFence(takes(line)).reservedRowNums).toEqual([1]);
    expect(() => add(takes(line))).toThrow(FenceRewriteRefusal);
  }
});
