/**
 * CJK keyword fallback: one executor path for both engines (refactor wave 1,
 * W1-core C14). `websearch_to_tsquery` with an ASCII-stemming FTS config can't
 * tokenize CJK, so both engines route CJK queries here (#3986, PGLite since
 * v0.32.7). The SQL builds once in `src/core/search/cjk-keyword-sql.ts`
 * (identical text + params on both engines) and runs through master's direct
 * `unsafe` path.
 *
 * The read was RLS-scoped on master (EO4 inventory): it takes a `ScopedRead`,
 * supplied by the engine's `scoped` hook only AFTER the SQL built, so an
 * unbuildable query opens no transaction. Postgres's hook runs inside
 * `withScopedReadTransaction` with `SET LOCAL statement_timeout`; PGLite (no
 * RLS layer) brands its own executor.
 *
 * OR fallback (#6043): with `opts.orFallback` (hybrid's keyword arm) and more
 * than one term, a strict AND that returns fewer than the requested rows is
 * re-run matching any term, ranked by matched-term count then term frequency,
 * the same semantics as the ASCII path. Direct callers keep strict AND.
 *
 * Bounded arm (#5989), only when the caller passes `opts.cjkKeyword` (hybrid
 * does, with `search.cjk_keyword_deadline_ms`): on Postgres one absolute
 * deadline, started before the pool wait, covers both attempts. Today's full
 * scoring runs first under 2/3 of it; when its statement times out, that
 * transaction rolls back and one capped retry runs in the remaining third, in
 * a fresh scoped read transaction with the same source scope: up to
 * `CJK_CANDIDATE_CAP` chunk ids by an unordered LIKE scan, all-term matches
 * first and partial matches only when the all-term rows fall short, scored
 * over those ids alone. A capped stage that hit the cap reports
 * `keyword_candidates_incomplete`; a retry that also times out returns no
 * keyword rows with the same reason, and the vector arm still serves. PGLite
 * is in-process WASM and cannot be preempted, so it is bounded by work: past
 * `PGLITE_CJK_CAPPED_CHUNKS` chunks (planner estimate) it always uses the
 * capped stage.
 *
 * Note: the fallback is an ILIKE scan over content_chunks — correct but not
 * index-accelerated. Deployments with heavy CJK corpora should install a
 * CJK-aware FTS extension (pgroonga / zhparser); see
 * docs/guides/multi-language-fts.md.
 */
import type { SearchResult } from '../types.ts';
import { rowToSearchResult } from '../utils.ts';
import { chineseQuestionWords, cjkMatchTerms } from '../cjk.ts';
import { buildCJKCandidateSql, buildCJKKeywordSql, markKeywordTier, type CjkKeywordCtx, type CjkKeywordVariant } from '../search/cjk-keyword-sql.ts';
import { scopedRead, type ScopedRead } from './brands.ts';
import type { SqlExecutor } from './executor.ts';

/**
 * Runs `read` on the engine's scoped read executor. `settings` (setting name
 * to transaction-local value) are applied before `read` in the same scoped
 * transaction: Postgres folds them into its one settings statement
 * (postgres-engine/search-settings.ts); PGLite's dialects never ask for any.
 */
export type ScopedReadRunner = <T>(read: (exec: ScopedRead) => Promise<T>, settings?: Readonly<Record<string, string>>) => Promise<T>;

export const CJK_CANDIDATE_CAP = 2000;
export const PGLITE_CJK_CAPPED_CHUNKS = 50_000;
const MIN_ATTEMPT_MS = 50;
/** Held back from each attempt's statement timeout for the cancel round trip and rollback, so the arm ends inside its deadline. */
const ROLLBACK_MARGIN_MS = 40;
/** Headroom reserved on single-term queries to PK-score candidate IDs if full scoring times out. */
const SINGLE_TERM_SCORE_RESERVE_MS = 250;

/** What the bounded arm did; hybrid turns `incomplete` into the degraded stage. */
export interface CjkKeywordMeta {
  incomplete: boolean;
  reason?: 'timeout' | 'candidate_budget';
  /** The capped candidate stage served the rows. */
  capped: boolean;
  /** Keyword-arm wall time for this call, pool wait included. */
  arm_ms: number;
}

export interface CjkKeywordRun {
  deadlineMs: number;
  onMeta?: (meta: CjkKeywordMeta) => void;
  /** Test and bench seams; production uses CJK_CANDIDATE_CAP and PGLITE_CJK_CAPPED_CHUNKS. */
  candidateCap?: number;
  pgliteCappedChunks?: number;
  /** Full-scoring share of the deadline in ms (default 2/3 of it). */
  fullBudgetMs?: number;
  /** Test seam: each Postgres statement's timeout and the arm time it was computed at, in ms. */
  onStatementBudget?: (budget: { timeoutMs: number; armMs: number }) => void;
}

type Exec = ScopedRead;

async function rows(exec: Exec, query: string, ctx: CjkKeywordCtx, variant?: CjkKeywordVariant): Promise<Record<string, unknown>[]> {
  const built = buildCJKKeywordSql(query, ctx, variant);
  return built ? (await exec.unsafe(built.sql, built.params)).rows as Record<string, unknown>[] : [];
}

/** Strict AND, then the OR fallback when it falls short of the requested rows. */
async function fullScoring(exec: Exec, query: string, ctx: CjkKeywordCtx, orFallback: boolean): Promise<Record<string, unknown>[]> {
  const strict = await rows(exec, query, ctx);
  return orFallback && strict.length < ctx.limit ? rows(exec, query, ctx, { match: 'any' }) : strict;
}

async function candidates(exec: Exec, query: string, ctx: CjkKeywordCtx, stage: Parameters<typeof buildCJKCandidateSql>[2]): Promise<number[]> {
  const built = buildCJKCandidateSql(query, ctx, stage);
  return built ? (await exec.unsafe(built.sql, built.params)).rows.map(r => Number((r as { chunk_id: unknown }).chunk_id)) : [];
}

/** The capped stage: all-term ids first (probing cap + 1 so exact cap-sized matches stay complete), partial ids only when strict rows fall short. */
async function cappedScoring(exec: Exec, query: string, ctx: CjkKeywordCtx, orFallback: boolean, cap: number): Promise<{ rows: Record<string, unknown>[]; capHit: boolean }> {
  const probe = await candidates(exec, query, ctx, { match: 'all', cap: cap + 1 });
  const allHit = probe.length > cap;
  const all = allHit ? probe.slice(0, cap) : probe;
  const strict = all.length > 0 ? await rows(exec, query, ctx, { candidateIds: all }) : [];
  if (allHit || !orFallback || strict.length >= ctx.limit) return { rows: strict, capHit: allHit };
  const room = cap - all.length;
  if (room <= 0) {
    const extra = await candidates(exec, query, ctx, { match: 'any', cap: 1, excludeIds: all });
    return { rows: strict, capHit: extra.length > 0 };
  }
  const partialProbe = await candidates(exec, query, ctx, { match: 'any', cap: room + 1, excludeIds: all });
  const partialHit = partialProbe.length > room;
  const partial = partialHit ? partialProbe.slice(0, room) : partialProbe;
  if (partial.length === 0) return { rows: strict, capHit: false };
  return { rows: await rows(exec, query, ctx, { match: 'any', candidateIds: [...all, ...partial] }), capHit: partialHit };
}

function isStatementTimeout(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  return err?.code === '57014' || err?.cause?.code === '57014';
}

/**
 * Run `fn` in its own scoped read transaction under a statement timeout. A
 * fired timeout aborts that transaction (the driver rolls it back), so it
 * returns null and the next attempt opens a fresh one with the same source
 * scope.
 */
async function bounded<T>(scoped: ScopedReadRunner, ms: number, fn: (exec: Exec) => Promise<T>, observe?: (timeoutMs: number, at: number) => void): Promise<T | null> {
  ms -= ROLLBACK_MARGIN_MS;
  if (ms < MIN_ATTEMPT_MS) return null;
  const end = performance.now() + ms;
  try {
    return await scoped(async exec => {
      // statement_timeout is per statement and an attempt runs several, so
      // each one gets what is left of the attempt's budget.
      const timed = scopedRead({
        ...exec,
        unsafe: async (sql: string, params: readonly unknown[]) => {
          const now = performance.now();
          const left = Math.floor(end - now);
          if (left < 1) throw Object.assign(new Error('cjk keyword attempt budget spent'), { code: '57014' });
          observe?.(left, now);
          await exec.unsafe(`SELECT set_config('statement_timeout', $1, true)`, [String(left)]);
          return exec.unsafe(sql, params);
        },
      } as SqlExecutor);
      return fn(timed);
    });
  } catch (e) {
    if (isStatementTimeout(e)) return null;
    throw e;
  }
}

/**
 * Exact, ANALYZE-independent chunk threshold check without reading pg_class.reltuples
 * or pg_stats (#10613). Returns true when content_chunks holds strictly more than `threshold` rows.
 */
async function chunksExceed(exec: Exec, threshold: number): Promise<boolean> {
  if (threshold < 0) return true;
  // chunk-visibility-ok: O(1) PK-span upper bound on content_chunks_pkey; reads no chunk text or page rows
  const [spanRow] = (await exec.unsafe('SELECT COALESCE(MAX(id) - MIN(id) + 1, 0) AS span FROM content_chunks', [])).rows as Array<{ span: unknown }>;
  const span = Number(spanRow?.span ?? 0);
  if (Number.isFinite(span) && span <= threshold) return false;
  // chunk-visibility-ok: exact existence threshold probe only when PK span exceeds threshold; reads no chunk text or page rows
  const [row] = (await exec.unsafe('SELECT EXISTS (SELECT 1 FROM content_chunks OFFSET $1 LIMIT 1) AS over_cap', [threshold])).rows as Array<{ over_cap: unknown }>;
  return row?.over_cap === true || row?.over_cap === 't' || row?.over_cap === 1;
}

export async function searchKeywordCJK(
  scoped: ScopedReadRunner,
  query: string,
  ctx: CjkKeywordCtx,
  engine: 'postgres' | 'pglite' = 'postgres',
): Promise<SearchResult[]> {
  if (!buildCJKKeywordSql(query, ctx)) return [];
  const started = performance.now();
  const words = ctx.opts?.orFallback ? chineseQuestionWords(query) : [];
  if (words.length) ctx = { ...ctx, questionWords: words };
  const orFallback = ctx.opts?.orFallback === true && (words.length > 0 || cjkMatchTerms(query).length > 1);
  const toResult = (row: Record<string, unknown>): SearchResult => {
    const result = markKeywordTier(rowToSearchResult(row), row.match_tier);
    // The retry reserves its highest tier for verbatim questions. A strict-only pass has no tier.
    const tier = Number(row.match_tier);
    if (tier > 0 && tier <= words.length) result.keyword_relaxed = true;
    return result;
  };
  const run = ctx.opts?.cjkKeyword;
  if (!run) return (await scoped(exec => fullScoring(exec, query, ctx, orFallback))).map(toResult);
  const cap = run.candidateCap ?? CJK_CANDIDATE_CAP;
  const report = (meta: Omit<CjkKeywordMeta, 'arm_ms'>) => run.onMeta?.({ ...meta, arm_ms: Math.round(performance.now() - started) });
  const observe = run.onStatementBudget && ((timeoutMs: number, at: number) => run.onStatementBudget!({ timeoutMs, armMs: at - started }));
  if (engine === 'pglite') {
    const out = await scoped(async exec => {
      if (!(await chunksExceed(exec, run.pgliteCappedChunks ?? PGLITE_CJK_CAPPED_CHUNKS))) {
        const full = await fullScoring(exec, query, ctx, orFallback);
        report({ incomplete: false, capped: false });
        return full;
      }
      const capped = await cappedScoring(exec, query, ctx, orFallback, cap);
      report(capped.capHit ? { incomplete: true, reason: 'candidate_budget', capped: true } : { incomplete: false, capped: true });
      return capped.rows;
    });
    return out.map(toResult);
  }

  // #10613: candidate-first deferred scoring on Postgres.
  // Phase 1 runs an ID-only LIKE/ILIKE scan (LIMIT cap + 1, no TF math or sort during the scan):
  //   - <= cap matches: exact complete set -> PK-score those IDs only, preserving strict rows
  //     outside any subsequent OR-fallback transaction so an OR timeout never rolls back strict hits.
  //   - > cap matches (broad term): save the first `cap` IDs as strictSeed, try exact full scoring
  //     inside the remaining Phase 1 budget, and on timeout score strictSeed by PK with ZERO rescan.
  //   - strict probe timeout: on multi-term orFallback queries, jump straight to an OR candidate scan
  //     in Phase 2 instead of repeating the timed-out strict AND scan.
  const attempt1BudgetMs = run.fullBudgetMs ?? (
    orFallback
      ? (run.deadlineMs * 2) / 3
      : (run.deadlineMs > SINGLE_TERM_SCORE_RESERVE_MS + MIN_ATTEMPT_MS + ROLLBACK_MARGIN_MS
        ? run.deadlineMs - SINGLE_TERM_SCORE_RESERVE_MS
        : run.deadlineMs)
  );
  let strictSeed: number[] | null = null;
  let strictSeedExact = false;
  type Phase1Result =
    | { kind: 'exact'; all: number[]; rows: Record<string, unknown>[] }
    | { kind: 'full'; rows: Record<string, unknown>[] };

  const phase1 = await bounded<Phase1Result>(
    scoped,
    started + attempt1BudgetMs - performance.now(),
    async (exec) => {
      const probe = await candidates(exec, query, ctx, { match: 'all', cap: cap + 1 });
      if (probe.length <= cap) {
        strictSeed = probe;
        strictSeedExact = true;
        const strict = probe.length > 0 ? await rows(exec, query, ctx, { candidateIds: probe }) : [];
        return { kind: 'exact', all: probe, rows: strict };
      }
      strictSeed = probe.slice(0, cap);
      strictSeedExact = false;
      const fullStrict = await rows(exec, query, ctx);
      if (orFallback && fullStrict.length < ctx.limit) {
        return { kind: 'exact', all: strictSeed, rows: fullStrict };
      }
      return { kind: 'full', rows: fullStrict };
    },
    observe,
  );

  if (phase1?.kind === 'full') {
    report({ incomplete: false, capped: false });
    return phase1.rows.map(toResult);
  }

  if (phase1?.kind === 'exact') {
    if (!orFallback || phase1.rows.length >= ctx.limit) {
      report({ incomplete: false, capped: false });
      return phase1.rows.map(toResult);
    }
    const room = cap - phase1.all.length;
    const orRem = started + run.deadlineMs - performance.now();
    const orFullBudget = orRem > SINGLE_TERM_SCORE_RESERVE_MS + MIN_ATTEMPT_MS + ROLLBACK_MARGIN_MS
      ? orRem - SINGLE_TERM_SCORE_RESERVE_MS
      : orRem;
    let partialSeed: number[] | null = null;
    const orPhase = await bounded<{ rows: Record<string, unknown>[] }>(
      scoped,
      orFullBudget,
      async (exec) => {
        if (room <= 0) {
          return { rows: await rows(exec, query, ctx, { match: 'any' }) };
        }
        const partialProbe = await candidates(exec, query, ctx, { match: 'any', cap: room + 1, excludeIds: phase1.all });
        if (partialProbe.length === 0) return { rows: phase1.rows };
        if (partialProbe.length <= room) {
          return { rows: await rows(exec, query, ctx, { match: 'any', candidateIds: [...phase1.all, ...partialProbe] }) };
        }
        partialSeed = partialProbe.slice(0, room);
        return { rows: await rows(exec, query, ctx, { match: 'any' }) };
      },
      observe,
    );
    if (orPhase) {
      report({ incomplete: false, capped: false });
      return orPhase.rows.map(toResult);
    }
    if (partialSeed !== null) {
      const seedIds = [...phase1.all, ...partialSeed];
      const salvaged = await bounded(
        scoped,
        started + run.deadlineMs - performance.now(),
        (exec) => rows(exec, query, ctx, { match: 'any', candidateIds: seedIds }),
        observe,
      );
      if (salvaged) {
        report({ incomplete: true, reason: 'candidate_budget', capped: true });
        return salvaged.map(toResult);
      }
    }
    report({ incomplete: true, reason: 'timeout', capped: true });
    return phase1.rows.map(toResult);
  }

  if (strictSeed !== null) {
    const seed = strictSeed;
    const scored = await bounded(
      scoped,
      started + run.deadlineMs - performance.now(),
      (exec) => rows(exec, query, ctx, { candidateIds: seed }),
      observe,
    );
    if (!scored) {
      report({ incomplete: true, reason: 'timeout', capped: true });
      return [];
    }
    const completeExact = strictSeedExact && (!orFallback || scored.length >= ctx.limit);
    report(completeExact ? { incomplete: false, capped: false } : { incomplete: true, reason: 'candidate_budget', capped: true });
    return scored.map(toResult);
  }

  if (orFallback) {
    const salvaged = await bounded<{ rows: Record<string, unknown>[]; capHit: boolean }>(
      scoped,
      started + run.deadlineMs - performance.now(),
      async (exec) => {
        const anyProbe = await candidates(exec, query, ctx, { match: 'any', cap: cap + 1 });
        const capHit = anyProbe.length > cap;
        const anyIds = capHit ? anyProbe.slice(0, cap) : anyProbe;
        if (anyIds.length === 0) return { rows: [], capHit: false };
        return { rows: await rows(exec, query, ctx, { match: 'any', candidateIds: anyIds }), capHit };
      },
      observe,
    );
    report(!salvaged ? { incomplete: true, reason: 'timeout', capped: true } : { incomplete: true, reason: salvaged.capHit ? 'candidate_budget' : 'timeout', capped: true });
    return (salvaged?.rows ?? []).map(toResult);
  }

  report({ incomplete: true, reason: 'timeout', capped: true });
  return [];
}
