/**
 * Part 7 recall guard repair: constant candidate chunks retain the legacy
 * out-of-order slots while poolWhere remains the live caller-policy fragment.
 */
import { describe, expect, test } from 'bun:test';
import { listCallOffCueFacts, listSlotRows } from '../src/core/engine-sql/facts-recall.ts';
import type { FactPoolScope } from '../src/core/engine-sql/facts-trust.ts';

interface Statement { text: string; params: unknown[] }

function recorder() {
  const statements: Statement[] = [];
  return {
    statements,
    raw: async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
      statements.push({ text, params });
      return [];
    },
  };
}

const local: FactPoolScope = { sourceId: 's1', worldOnly: false, excludePrivate: false };
const scoped: FactPoolScope = {
  sourceIds: ['s1', 's2'], worldOnly: true, excludePrivate: true, minTrust: 'user_confirmed', suppressFlagged: true,
};
const slots = [
  { source_id: 's1', entity_slug: 'people/alice-example', dimension: 'lead' },
  { source_id: 's2', entity_slug: 'people/bob-example', dimension: 'vendor:priority' },
];
const pairs = slots.map(({ source_id, entity_slug }) => ({ source_id, entity_slug }));

function poolPrefix(statement: Statement): void {
  expect(statement.params).toHaveLength(8);
  expect(statement.params.slice(0, 2)).toEqual([
    ['s1', 's2'],
    ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'],
  ]);
}

describe('part 7 recall guard repair', () => {
  test('slot ordinary and scoped shapes preserve candidate slots after live two-bind pool policy', async () => {
    const ordinary = recorder();
    await listSlotRows(ordinary.raw, local, slots);
    const ordinaryStatement = ordinary.statements[0]!;
    expect(ordinaryStatement.text).toContain('f.source_id = ANY($6::text[])');
    expect(ordinaryStatement.text).toContain('unnest($3::text[], $4::text[], $5::text[])');
    expect(ordinaryStatement.text).toContain('f.dimension = ANY($8::text[])');
    expect(ordinaryStatement.params.slice(0, 2)).toEqual([
      ['s1'],
      ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'],
    ]);
    expect(ordinaryStatement.params.slice(2)).toEqual([
      ['s1'], ['people/alice-example'], ['lead'],
      ['s1'], ['people/alice-example'], ['lead'],
    ]);

    const includeScoped = recorder();
    await listSlotRows(includeScoped.raw, scoped, slots, { includeScoped: true });
    const scopedStatement = includeScoped.statements[0]!;
    poolPrefix(scopedStatement);
    expect(scopedStatement.text).toContain('s.dimension = ANY($8::text[])');
    expect(scopedStatement.text).not.toContain('f.dimension = ANY($8::text[])');
    expect(scopedStatement.params.at(-1)).toEqual(['lead', 'vendor']);
  });

  test('call-off cue retains repeated and out-of-order candidate placeholders after live pool policy', async () => {
    const captured = recorder();
    await listCallOffCueFacts(captured.raw, scoped, pairs);
    const statement = captured.statements[0]!;
    poolPrefix(statement);
    expect(statement.text).toContain('f.source_id = ANY($6::text[])');
    expect(statement.text).toContain('unnest($4::text[], $5::text[])');
    expect(statement.text).toContain('f.fact ~* $3');
    expect(statement.text).toContain('f.call_off_rank <= $8');
    expect(statement.params.slice(2)).toEqual([
      expect.stringContaining('called off'), ['s1', 's2'], ['people/alice-example', 'people/bob-example'],
      ['s1', 's2'], ['people/alice-example', 'people/bob-example'], 50,
    ]);
  });
});
