/**
 * #10613 (reported by @HirotakeMachiyama): CJK LIKE/ILIKE timeout rebuild.
 * Red-first regression suite covering:
 *  1. Zero pg_class.reltuples / pg_stats reads inside CJK search SQL (accurate before ANALYZE).
 *  2. Candidate-first deferred scoring: scan chunk IDs first (no LENGTH/REPLACE/POSITION during scan),
 *     score only matched IDs via PK lookup.
 *  3. Zero-rescan capped fallback: when candidate probe hits cap+1 and full scoring times out,
 *     Attempt 2 scores the already-collected candidate IDs without rescanning content_chunks.
 *  4. Zero-discard strict preservation: when strict AND finds rows (< limit) and OR fallback times out,
 *     the strict rows are returned instead of rolling back to [].
 *  5. No doomed strict rescan: when strict AND times out with orFallback=true, Attempt 2 runs
 *     match:'any' directly instead of repeating the timed-out strict AND scan.
 *  6. Single-term full-budget scan: single-term CJK queries don't waste 1/3 of the deadline on a
 *     redundant retry split.
 *  7. Longest-term-first AND ordering in buildCJKCandidateSql for mixed short + long CJK terms.
 *  8. Real PGLite parity + bounded performance guard.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { prepareMarkdownChunks } from '../src/core/markdown-chunks.ts';
import { buildCJKCandidateSql, type CjkKeywordCtx } from '../src/core/search/cjk-keyword-sql.ts';
import { searchKeywordCJK, type CjkKeywordMeta, type ScopedReadRunner } from '../src/core/engine-sql/cjk-search.ts';
import { scopedRead } from '../src/core/engine-sql/brands.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';

function ctx(overrides: Partial<CjkKeywordCtx> = {}): CjkKeywordCtx {
  return {
    limit: 10,
    offset: 0,
    sourceFactorCase: '1.0',
    hardExcludeClause: '',
    visibilityClause: '',
    detailFilter: '',
    opts: undefined,
    dedup: true,
    ...overrides,
  };
}

function fakeRow(id: number, slug: string, score = 1.5, matchTier = 1): Record<string, unknown> {
  return {
    slug,
    page_id: id,
    title: slug,
    type: 'note',
    source_id: 'default',
    effective_date: null,
    effective_date_source: null,
    message_id: null,
    thread_id: null,
    source_subject: null,
    chunk_id: id * 10,
    chunk_index: 0,
    chunk_text: '予算 見直し プロジェクト',
    chunk_source: 'compiled_truth',
    score,
    match_tier: matchTier,
    stale: false,
  };
}

function timeoutErr() {
  return Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
}

describe('#10613: CJK candidate SQL & bounded executor fast-path', () => {
  test('buildCJKCandidateSql orders longer, more selective CJK terms first inside AND predicates', () => {
    const built = buildCJKCandidateSql('予算 プロジェクト計画 見直し', ctx(), { match: 'all', cap: 100 });
    expect(built).not.toBeNull();
    // Longest term ('プロジェクト計画', 8 chars) appears first in WHERE, then '見直し' (3), then '予算' (2).
    const sql = built!.sql;
    const pLong = built!.params.indexOf('%プロジェクト計画%') + 1;
    const pMid = built!.params.indexOf('%見直し%') + 1;
    const pShort = built!.params.indexOf('%予算%') + 1;
    expect(sql.indexOf(`$${pLong}`)).toBeLessThan(sql.indexOf(`$${pMid}`));
    expect(sql.indexOf(`$${pMid}`)).toBeLessThan(sql.indexOf(`$${pShort}`));
  });

  test('bounded Postgres path runs candidate narrowing FIRST (no TF math during scan) and scores matched IDs by PK', async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string, params: readonly unknown[]) => {
          if (!sql.includes('set_config')) executed.push({ sql, params: [...params] });
          if (sql.includes('SELECT cc.id AS chunk_id')) return { rows: [{ chunk_id: 10 }, { chunk_id: 20 }], affectedRows: 0 };
          return { rows: [fakeRow(1, 'notes/a'), fakeRow(2, 'notes/b')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      opts: { cjkKeyword: { deadlineMs: 3000, candidateCap: 50, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(rows.map((r) => r.slug)).toEqual(['notes/a', 'notes/b']);
    expect(metas[0]).toMatchObject({ incomplete: false, capped: false });
    expect(executed).toHaveLength(2);
    // Statement 1: pure candidate narrowing without LENGTH/REPLACE/POSITION
    expect(executed[0]!.sql).toContain('SELECT cc.id AS chunk_id');
    expect(executed[0]!.sql).not.toContain('REPLACE(');
    expect(executed[0]!.params.at(-1)).toBe(51); // cap + 1 exactness probe
    // Statement 2: deferred scoring via PK unnest over only the 2 matched chunk IDs
    expect(executed[1]!.sql).toContain('unnest(');
    expect(executed[1]!.params).toContainEqual([10, 20]);
  });

  test('when strict probe hits cap+1 and full scoring times out, Attempt 2 scores the cached candidate IDs without rescanning content_chunks', async () => {
    const executed: string[] = [];
    let candidateScans = 0;
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string, params: readonly unknown[]) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          executed.push(sql);
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            candidateScans++;
            // Return cap + 1 = 6 rows (hitting the cap)
            return { rows: [1, 2, 3, 4, 5, 6].map((id) => ({ chunk_id: id })), affectedRows: 0 };
          }
          if (!sql.includes('unnest(')) {
            // Full scoring over the unindexed table times out
            throw timeoutErr();
          }
          // PK scoring of cached seed succeeds immediately
          const ids = params.find((p) => Array.isArray(p) && typeof p[0] === 'number') as number[];
          expect(ids).toEqual([1, 2, 3, 4, 5]);
          return { rows: [fakeRow(1, 'notes/cached-seed')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      opts: { orFallback: true, cjkKeyword: { deadlineMs: 3000, candidateCap: 5, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(candidateScans).toBe(1);
    expect(rows.map((r) => r.slug)).toEqual(['notes/cached-seed']);
    expect(metas[0]).toMatchObject({ incomplete: true, reason: 'candidate_budget', capped: true });
  });

  test('preserves strict matches when OR fallback times out instead of rolling back to empty', async () => {
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          if (sql.includes('SELECT cc.id AS chunk_id') && sql.includes('!= ALL(')) {
            // OR fallback scan times out
            throw timeoutErr();
          }
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            return { rows: [{ chunk_id: 10 }], affectedRows: 0 };
          }
          return { rows: [fakeRow(1, 'notes/strict-kept')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      limit: 10,
      opts: { orFallback: true, cjkKeyword: { deadlineMs: 3000, candidateCap: 50, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(rows.map((r) => r.slug)).toEqual(['notes/strict-kept']);
    expect(metas[0]).toMatchObject({ incomplete: true, reason: 'timeout', capped: true });
  });

  test('when strict scan times out with orFallback=true, Attempt 2 jumps directly to OR candidate scan instead of repeating strict AND', async () => {
    const candidateSqls: string[] = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            candidateSqls.push(sql);
            if (candidateSqls.length === 1) throw timeoutErr();
            return { rows: [{ chunk_id: 42 }], affectedRows: 0 };
          }
          return { rows: [fakeRow(4, 'notes/or-salvaged')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      opts: { orFallback: true, cjkKeyword: { deadlineMs: 3000, candidateCap: 50, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(candidateSqls).toHaveLength(2);
    expect(candidateSqls[0]).toContain('AND');
    expect(candidateSqls[1]).toContain('OR');
    expect(rows.map((r) => r.slug)).toEqual(['notes/or-salvaged']);
    expect(metas[0]).toMatchObject({ incomplete: true, capped: true });
  });

  test('single-term CJK query gives Attempt 1 more than 2/3 of deadlineMs (no wasted split)', async () => {
    const budgets: Array<{ timeoutMs: number; armMs: number }> = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          if (sql.includes('SELECT cc.id AS chunk_id')) return { rows: [], affectedRows: 0 };
          return { rows: [], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    await searchKeywordCJK(scoped, '予算見直し計画', ctx({
      opts: {
        orFallback: true,
        cjkKeyword: { deadlineMs: 3000, onStatementBudget: (b) => budgets.push(b) },
      },
    }), 'postgres');

    expect(budgets.length).toBeGreaterThan(0);
    expect(budgets[0]!.timeoutMs).toBeGreaterThan(2200);
  });

  test('when strict < limit and OR matches exceed cap on a fast brain, returns complete uncapped ranked partial rows with no degraded meta', async () => {
    const sqls: string[] = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          sqls.push(sql);
          if (sql.includes('SELECT cc.id AS chunk_id') && sql.includes('!= ALL(')) {
            // room = cap(3) - 1 = 2; return room + 1 = 3 partial IDs to exceed cap
            return { rows: [{ chunk_id: 201 }, { chunk_id: 202 }, { chunk_id: 203 }], affectedRows: 0 };
          }
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            return { rows: [{ chunk_id: 10 }], affectedRows: 0 };
          }
          if (sql.includes('unnest(')) {
            return { rows: [fakeRow(1, 'notes/strict-one')], affectedRows: 0 };
          }
          // Uncapped full OR scoring returns complete ranked result
          return {
            rows: [
              fakeRow(1, 'notes/strict-one'),
              fakeRow(2, 'notes/best-partial-ranked'),
            ],
            affectedRows: 0,
          };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      limit: 10,
      opts: { orFallback: true, cjkKeyword: { deadlineMs: 3000, candidateCap: 3, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(rows.map((r) => r.slug)).toEqual(['notes/strict-one', 'notes/best-partial-ranked']);
    expect(metas[0]).toMatchObject({ incomplete: false, capped: false });
    // Proves uncapped full OR scoring ran without unnest() (matches OR-joined LIKE predicate, not ORDER BY)
    expect(sqls.some((s) => !s.includes('SELECT cc.id AS chunk_id') && !s.includes('unnest(') && s.includes(' OR '))).toBe(true);
  });

  test('when strict probe hits cap+1 but dedup collapses strict pages below limit, runs OR fallback instead of returning short', async () => {
    const sqls: string[] = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          sqls.push(sql);
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            return { rows: [{ chunk_id: 1 }, { chunk_id: 2 }, { chunk_id: 3 }], affectedRows: 0 };
          }
          if (sql.includes(' OR ')) {
            return { rows: [fakeRow(1, 'notes/strict-page'), fakeRow(2, 'notes/partial-page')], affectedRows: 0 };
          }
          return { rows: [fakeRow(1, 'notes/strict-page')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      limit: 2,
      opts: { orFallback: true, cjkKeyword: { deadlineMs: 3000, candidateCap: 2, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(rows.map((r) => r.slug)).toEqual(['notes/strict-page', 'notes/partial-page']);
    expect(metas[0]).toMatchObject({ incomplete: false, capped: false });
    expect(sqls.some((s) => s.includes(' OR '))).toBe(true);
  });

  test('exact strict probe caches strictSeed before scoring so a scoring timeout retries by PK instead of returning empty', async () => {
    let scoreCalls = 0;
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            return { rows: [{ chunk_id: 77 }], affectedRows: 0 };
          }
          scoreCalls++;
          if (scoreCalls === 1) throw timeoutErr();
          return { rows: [fakeRow(7, 'notes/retry-recovered')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算', ctx({
      opts: { cjkKeyword: { deadlineMs: 3000, candidateCap: 10, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(scoreCalls).toBe(2);
    expect(rows.map((r) => r.slug)).toEqual(['notes/retry-recovered']);
    expect(metas[0]).toMatchObject({ incomplete: false, capped: false });
  });

  test('when strict < limit and uncapped OR full scoring times out, PK-scores cached strict+partial seed with zero content_chunks rescan', async () => {
    let orCandidateScans = 0;
    const scoredCandParamLists: unknown[] = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string, params: unknown[] = []) => {
          if (sql.includes('set_config')) return { rows: [], affectedRows: 0 };
          if (sql.includes('SELECT cc.id AS chunk_id') && sql.includes('!= ALL(')) {
            orCandidateScans++;
            return { rows: [{ chunk_id: 201 }, { chunk_id: 202 }, { chunk_id: 203 }], affectedRows: 0 };
          }
          if (sql.includes('SELECT cc.id AS chunk_id')) {
            return { rows: [{ chunk_id: 10 }], affectedRows: 0 };
          }
          if (!sql.includes('unnest(') && sql.includes('OR')) {
            throw timeoutErr();
          }
          if (sql.includes('unnest(')) {
            const arr = params.find((p) => Array.isArray(p));
            if (arr) scoredCandParamLists.push(arr);
            return { rows: [fakeRow(1, 'notes/strict-one'), fakeRow(2, 'notes/partial-seed')], affectedRows: 0 };
          }
          return { rows: [], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    const metas: CjkKeywordMeta[] = [];
    const rows = await searchKeywordCJK(scoped, '予算 見直し', ctx({
      limit: 10,
      opts: { orFallback: true, cjkKeyword: { deadlineMs: 3000, candidateCap: 3, onMeta: (m) => metas.push(m) } },
    }), 'postgres');

    expect(orCandidateScans).toBe(1);
    expect(scoredCandParamLists[scoredCandParamLists.length - 1]).toEqual([10, 201, 202]);
    expect(rows.map((r) => r.slug)).toEqual(['notes/strict-one', 'notes/partial-seed']);
    expect(metas[0]).toMatchObject({ incomplete: true, reason: 'candidate_budget', capped: true });
  });

  test('PGLite bounded check never queries pg_class.reltuples or pg_stats and skips OFFSET scan when PK span <= threshold', async () => {
    const sqls: string[] = [];
    const scoped: ScopedReadRunner = async (read) => {
      const exec = {
        unsafe: async (sql: string) => {
          sqls.push(sql);
          if (sql.includes('MAX(id) - MIN(id)')) return { rows: [{ span: 8 }], affectedRows: 0 };
          if (sql.includes('EXISTS')) return { rows: [{ over_cap: false }], affectedRows: 0 };
          return { rows: [fakeRow(1, 'notes/pglite')], affectedRows: 0 };
        },
      } as unknown as SqlExecutor;
      return read(scopedRead(exec));
    };

    await searchKeywordCJK(scoped, '予算', ctx({
      opts: { cjkKeyword: { deadlineMs: 3000, pgliteCappedChunks: 10 } },
    }), 'pglite');

    expect(sqls.some((s) => s.includes('MAX(id) - MIN(id)'))).toBe(true);
    expect(sqls.some((s) => s.includes('EXISTS (SELECT 1 FROM content_chunks OFFSET'))).toBe(false);
    for (const s of sqls) {
      expect(s.toLowerCase()).not.toContain('pg_class');
      expect(s.toLowerCase()).not.toContain('reltuples');
      expect(s.toLowerCase()).not.toContain('pg_stats');
    }
  });
});

describe('#10613: PGLite parity without ANALYZE & bounded performance guard', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); });

  async function addPage(slug: string, body: string) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body });
    await installFixtureChunks(engine, slug, await prepareMarkdownChunks({ compiled_truth: body, timeline: '' }));
  }

  test('switches to capped mode accurately WITHOUT running ANALYZE content_chunks first', async () => {
    for (let i = 0; i < 6; i++) await addPage(`notes/jp-${i}`, `予算 見直し 会議 議事録 ${i}`);
    // Deliberately DO NOT run ANALYZE content_chunks!
    const metas: CjkKeywordMeta[] = [];
    const rows = await engine.searchKeyword('予算 見直し', {
      limit: 10,
      orFallback: true,
      cjkKeyword: { deadlineMs: 3000, candidateCap: 3, pgliteCappedChunks: 2, onMeta: (m) => metas.push(m) },
    });
    expect(rows).toHaveLength(3);
    expect(metas[0]).toMatchObject({ incomplete: true, reason: 'candidate_budget', capped: true });
  }, 60_000);

  test('exact match count equal to candidateCap is complete when no partial rows exist, and reports candidate_budget when partial matches exist', async () => {
    for (let i = 0; i < 3; i++) await addPage(`notes/exact-${i}`, `予算 見直し ${i}`);
    const metas1: CjkKeywordMeta[] = [];
    const rows1 = await engine.searchKeyword('予算 見直し', {
      limit: 10,
      orFallback: true,
      cjkKeyword: { deadlineMs: 3000, candidateCap: 3, pgliteCappedChunks: 0, onMeta: (m) => metas1.push(m) },
    });
    expect(rows1).toHaveLength(3);
    expect(metas1[0]).toMatchObject({ incomplete: false, capped: true });

    // Adding a partial-only match means room=0 missed partial candidates -> must report candidate_budget!
    await addPage('notes/partial-only', '予算 のみのメモ');
    const metas2: CjkKeywordMeta[] = [];
    const rows2 = await engine.searchKeyword('予算 見直し', {
      limit: 10,
      orFallback: true,
      cjkKeyword: { deadlineMs: 3000, candidateCap: 3, pgliteCappedChunks: 0, onMeta: (m) => metas2.push(m) },
    });
    expect(rows2).toHaveLength(3);
    expect(metas2[0]).toMatchObject({ incomplete: true, reason: 'candidate_budget', capped: true });
  }, 60_000);

  test('optional pg_trgm GIN index on content_chunks.chunk_text accelerates buildCJKCandidateSql on 3+ char and mixed CJK AND queries', async () => {
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'notes/bulk-' || i, 'default', 'note', 'ノート ' || i, 'x', '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4 FROM generate_series(1, 500) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0, repeat('一般的な日本語のテキストデータ ', 8) || p.id, 'compiled_truth' FROM pages p`);
    await addPage('notes/target-jp', '来期の予算とプロジェクト計画の見直しについて合意した。');
    await engine.executeRaw('CREATE INDEX idx_test_chunks_trgm ON content_chunks USING gin (chunk_text gin_trgm_ops)');
    await engine.executeRaw('ANALYZE content_chunks');
    await engine.executeRaw('ANALYZE pages');

    const built = buildCJKCandidateSql('予算 プロジェクト計画', ctx({ limit: 10 }), { match: 'all', cap: 50 })!;
    const started = performance.now();
    const explain = await engine.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN ${built.sql}`, built.params);
    const planText = explain.map((r) => r['QUERY PLAN']).join('\n');
    expect(planText).toContain('idx_test_chunks_trgm');

    const rows = await engine.searchKeyword('予算 プロジェクト計画', {
      limit: 10,
      orFallback: true,
      cjkKeyword: { deadlineMs: 3000, candidateCap: 50, pgliteCappedChunks: 0 },
    });
    expect(rows.map((r) => r.slug)).toEqual(['notes/target-jp']);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 60_000);
});
