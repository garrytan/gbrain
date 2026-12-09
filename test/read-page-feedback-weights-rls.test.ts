/**
 * The typed feedback facade replaces the current-master feedback stage's
 * executeRaw call. Preserve its unscoped pool behavior in both RLS modes;
 * page IDs are the caller's only bound visibility input.
 */
import { describe, expect, test } from 'bun:test';
import { EXTRA_READ_CASES, makeEngineWithFake, runCase, withPinnedSqlEnvironment } from './helpers/postgres-engine-sql-cases.ts';

type CatalogStatement = { kind: 'query'; lane: string; text: string; params: unknown[] };

function queryStatements(trace: readonly unknown[]): CatalogStatement[] {
  return trace.filter((event): event is CatalogStatement =>
    typeof event === 'object' && event !== null && (event as { kind?: string }).kind === 'query',
  );
}

describe('readPageFeedbackWeights RLS behavior', () => {
  test('retains the master executeRaw pool call and binds only requested page ids', async () => {
    const { engine, fake } = makeEngineWithFake();
    await engine.readPageFeedbackWeights([11, 29]);
    const statements = queryStatements(fake.trace);

    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({ lane: 'pool', params: [[11, 29]] });
    expect(statements[0]!.text).toContain('FROM pages p');
    expect(statements[0]!.text).toContain('LEFT JOIN retrieval_weights w');
    expect(statements[0]!.text).toContain('w.source_id = p.source_id');
    expect(statements[0]!.text).toContain('WHERE p.id = ANY($1::int[])');
    expect(statements[0]!.text).not.toContain("set_config('app.scopes'");
  });

  test('catalog keeps nonempty and empty feedback reads master-equivalent with RLS binding on and off', async () => {
    const cases = EXTRA_READ_CASES.filter((entry) => entry.method === 'readPageFeedbackWeights');
    expect(cases.map((entry) => entry.variant)).toEqual(['default', 'empty']);

    for (const rlsBinding of ['1', undefined] as const) {
      const captures = await withPinnedSqlEnvironment(rlsBinding, () => Promise.all(cases.map(runCase)));
      expect(captures.map((capture) => capture.error)).toEqual([undefined, undefined]);

      const [nonempty, empty] = captures.map((capture) => queryStatements(capture.trace));
      expect(nonempty).toHaveLength(1);
      expect(nonempty![0]).toMatchObject({ lane: 'pool', params: [[1, 2]] });
      expect(nonempty![0]!.text).not.toContain("set_config('app.scopes'");
      expect(empty).toEqual([]);
    }
  });
});
