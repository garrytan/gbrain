/**
 * The typed source guard replaces the current-master raw caller in sources-not-readable.ts.
 * Keep its remote query unscoped, while proving its active-fact and remote page-policy
 * predicates remain semantically identical to the master-equivalent caller.
 */
import { describe, expect, test } from 'bun:test';
import { masterAssertUnscopedReadReachesPages } from './helpers/master-sources-not-readable-oracle.ts';
import { SQL_CASES, makeEngineWithFake, runCase, withPinnedSqlEnvironment } from './helpers/postgres-engine-sql-cases.ts';

type RawStatement = { sql: string; params: unknown[] | undefined };
type CatalogStatement = { kind: 'query'; lane: string; text: string; params: unknown[] };

function normalizeBoundSql(sql: string, params: readonly unknown[]): string {
  return sql
    .replace(/\$(\d+)/g, (_, index: string) => `:${JSON.stringify(params[Number(index) - 1])}`)
    .replace(/\s+/g, ' ')
    .trim();
}

async function masterCallerStatement(): Promise<RawStatement> {
  const calls: RawStatement[] = [];
  const engine = {
    async executeRaw(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      return [{ refuse: false }];
    },
    async getConfig() { return null; },
  };
  const ctx = {
    engine,
    remote: true,
    sourceId: 'floor',
    auth: { token: 'test-token', clientId: 'test-client', scopes: ['read'], hasSourceGrant: false },
  } as never;
  await masterAssertUnscopedReadReachesPages('query', {}, ctx);
  expect(calls).toHaveLength(1);
  return calls[0]!;
}

function queryStatements(trace: readonly unknown[]): CatalogStatement[] {
  return trace.filter((event): event is CatalogStatement =>
    typeof event === 'object' && event !== null && (event as { kind?: string }).kind === 'query',
  );
}

describe('readSourcesNotReadable RLS behavior', () => {
  test('keeps the master caller query, facts branch, and remote privacy floor unscoped', async () => {
    const master = await masterCallerStatement();
    const { engine, fake } = makeEngineWithFake();
    await engine.readSourcesNotReadable(['floor'], { facts: true, excludePrivate: true });
    const typed = queryStatements(fake.trace);

    expect(master.params).toEqual([['floor']]);
    expect(typed).toHaveLength(1);
    // The typed fragment binds the same readable list once per occurrence; it must not change the value.
    expect(typed[0]!.params).toEqual([['floor'], ['floor'], ['floor']]);
    expect(normalizeBoundSql(typed[0]!.text, typed[0]!.params)).toBe(normalizeBoundSql(master.sql, master.params ?? []));
    expect(typed[0]!.lane).toBe('pool');
    expect(typed[0]!.text).not.toContain("set_config('app.scopes'");
    for (const floor of ['FROM facts', 'quarantine', "frontmatter->>'visibility'", "config->>'owner_only'"]) {
      expect(typed[0]!.text).toContain(floor);
    }
  });

  test('catalog observes both unscoped branches with RLS binding enabled and disabled', async () => {
    const cases = SQL_CASES.filter((entry) => entry.method === 'readSourcesNotReadable');
    expect(cases.map((entry) => entry.variant)).toEqual(['default', 'factsFloor']);

    for (const rlsBinding of ['1', undefined] as const) {
      const captures = await withPinnedSqlEnvironment(rlsBinding, () => Promise.all(cases.map(runCase)));
      for (const capture of captures) {
        expect(capture.error).toBeUndefined();
        const statements = queryStatements(capture.trace);
        expect(statements).toHaveLength(1);
        expect(statements[0]!.lane).toBe('pool');
        expect(statements[0]!.text).toContain('AS refuse');
        expect(statements[0]!.text).not.toContain("set_config('app.scopes'");
        if (capture.variant === 'default') {
          expect(statements[0]!.text).not.toContain('FROM facts');
          expect(statements[0]!.text).not.toContain("frontmatter->>'visibility'");
        } else {
          for (const floor of ['FROM facts', "frontmatter->>'visibility'", "config->>'owner_only'"]) {
            expect(statements[0]!.text).toContain(floor);
          }
        }
      }
    }
  });
});
