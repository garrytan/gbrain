import { describe, expect, test } from 'bun:test';
import { buildSearchTitlesStatement } from '../../src/core/search/title-statement.ts';
import { searchTitles } from '../../src/core/engine-sql/titles.ts';

const dialect = { relaxedPrefersIndex: false, staleProbe: false, chunkManifest: true, relaxed: true } as const;

describe('title statement rank parameter', () => {
  test('rankParam matches on $1 and ranks on its own last parameter', () => {
    const st = buildSearchTitlesStatement('quokka certificate renewal', undefined, { ...dialect, rankParam: true });
    const last = st.params.length;
    expect(st.sql).toContain(`ts_rank_cd(ts_filter(p.search_vector, '{a}'), websearch_to_tsquery('english', gbrain_fts_input($${last})))`);
    expect(st.sql).toContain(`@@ websearch_to_tsquery('english', gbrain_fts_input($1))`);
    expect(st.sql).not.toContain('__RANK_TSQ__');
  });

  test('without rankParam the statement is unchanged: one text matches and ranks', () => {
    const st = buildSearchTitlesStatement('quokka certificate renewal', undefined, dialect);
    expect(st.sql).not.toMatch(/ts_rank_cd\([^)]*\), websearch_to_tsquery\('english', gbrain_fts_input\(\$[5-9]/);
    expect(st.params.length).toBe(4);
  });
});

describe('narrowed OR retry', () => {
  test('matches the narrowed words but ranks with the full any-word query', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const shares = ['quokka', 'certificate', 'renewal'].map((token, i) => ({ token, lexemes: 1, share: [null, 0.3, 0.0001][i], rows: 1_000_000, analyzed: true }));
    const exec = {
      unsafe: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('pg_stats')) return { rows: shares };
        return { rows: [] };
      },
    };
    const scoped = (async (read: (e: unknown) => Promise<unknown>) => read(exec)) as never;
    await searchTitles(scoped, 'quokka certificate renewal', undefined, { relaxedPrefersIndex: false, staleProbe: false, chunkManifest: async () => true });
    const retry = calls.filter(c => c.sql.includes('ts_rank_cd') && String(c.params[0]).includes(' OR ')).at(-1)!;
    expect(retry.params[0]).toBe('quokka OR renewal'); // certificate (30% of rows) is dropped from the match
    expect(retry.params.at(-1)).toBe('quokka OR certificate OR renewal'); // but still scores the title
  });
});
