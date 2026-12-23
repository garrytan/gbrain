/**
 * v0.36.1.0 (T4) — grade_takes phase unit tests.
 *
 * Pure structural tests against a mock BrainEngine + injected judge +
 * injected evidence retriever. No real LLM gateway, no PGLite.
 *
 * Tests cover:
 *  - happy path: judge produces verdict, lands in take_grade_cache
 *  - auto-resolve disabled by default (D17): even high-confidence verdicts
 *    DO NOT apply to canonical takes
 *  - auto-resolve enabled + confidence above threshold: engine.resolveTake fires
 *  - auto-resolve enabled + confidence below threshold: verdict cached, NOT applied
 *  - 'unresolvable' verdict NEVER auto-applies even at confidence=1.0
 *  - cache hit path: skip already-graded (take, prompt, judge, evidence_sig)
 *  - takes that are too recent are skipped
 *  - judge throw on a single take logs warning + phase continues
 *  - parse failure rejects instead of minting a cached 'unresolvable' (#3910)
 *  - parseJudgeOutput unit tests
 *  - takeIsOldEnough unit tests
 */

import { describe, test, expect } from 'bun:test';
import {
  runPhaseGradeTakes,
  defaultJudge,
  parseJudgeOutput,
  evidenceSignature,
  takeIsOldEnough,
  GRADE_TAKES_PROMPT_VERSION,
  type JudgeFn,
  type EvidenceRetrieverFn,
} from '../src/core/cycle/grade-takes.ts';
import type { OperationContext } from '../src/core/operations.ts';
import type { BrainEngine, Take, TakeResolution } from '../src/core/engine.ts';
import { BudgetMeter, type SubmitEstimate } from '../src/core/cycle/budget-meter.ts';

// ─── Mock engine ────────────────────────────────────────────────────

interface CapturedSql {
  sql: string;
  params: unknown[];
}
interface CapturedResolve {
  pageId: number;
  rowNum: number;
  resolution: TakeResolution;
}

function buildMockEngine(opts: {
  takes: Take[];
  cachedGrades?: Set<string>; // composite-key strings already in take_grade_cache
}): { engine: BrainEngine; captured: CapturedSql[]; resolves: CapturedResolve[] } {
  const captured: CapturedSql[] = [];
  const resolves: CapturedResolve[] = [];
  const cached = opts.cachedGrades ?? new Set<string>();

  const engine = {
    kind: 'pglite',
    async listTakes() {
      return opts.takes;
    },
    async executeRaw<T>(sql: string, params?: unknown[]): Promise<T[]> {
      captured.push({ sql, params: params ?? [] });
      if (sql.includes('FROM persistence_brain')) return [{ enabled: false } as unknown as T]; // #6482: the strict mode reader needs one well-formed unmanaged row.
      if (sql.includes('SELECT verdict, confidence, applied FROM take_grade_cache')) {
        const [takeId, pv, model, sig] = params ?? [];
        const key = `${takeId}|${pv}|${model}|${sig}`;
        if (cached.has(key)) return [{ verdict: 'correct', confidence: 0.99, applied: false } as unknown as T];
        return [];
      }
      return [];
    },
    // The strict mode reader is a typed method; it answers from the same fake rows as executeRaw.
    async readManagedModeRows() {
      return engine.executeRaw('SELECT enabled FROM persistence_brain WHERE singleton=1');
    },
    // The write-attribution settings are typed reads and writes; the fake has no settings to restore.
    async readTransactionSettings(names: readonly string[]) { return names.map(() => null); },
    async applyTransactionSettings() {},
    async resolveTake(pageId: number, rowNum: number, resolution: TakeResolution): Promise<void> {
      resolves.push({ pageId, rowNum, resolution });
    },
    // The resolution runs in a maintenance transaction; the mock is its own transaction engine.
    async transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
      return fn(engine);
    },
  } as unknown as BrainEngine;

  return { engine, captured, resolves };
}

function buildTake(opts: Partial<Take> & { id: number; sinceDate: string | null }): Take {
  return {
    id: opts.id,
    page_id: opts.page_id ?? 100 + opts.id,
    page_slug: opts.page_slug ?? `wiki/note-${opts.id}`,
    row_num: opts.row_num ?? 1,
    claim: opts.claim ?? `claim ${opts.id}`,
    kind: opts.kind ?? 'bet',
    holder: opts.holder ?? 'garry',
    weight: opts.weight ?? 0.7,
    since_date: opts.sinceDate,
    until_date: null,
    source: null,
    superseded_by: null,
    active: true,
    resolved_at: null,
    resolved_outcome: null,
    resolved_quality: null,
    resolved_value: null,
    resolved_unit: null,
    resolved_source: null,
    resolved_by: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
  } as Take;
}

function buildCtx(engine: BrainEngine): OperationContext {
  return {
    engine,
    config: {} as never,
    logger: { info() {}, warn() {}, error() {} } as never,
    dryRun: false,
    remote: false,
    sourceId: 'default',
  };
}

// ─── parseJudgeOutput ───────────────────────────────────────────────

describe('parseJudgeOutput', () => {
  test('parses clean JSON verdict', () => {
    const raw = '{"verdict":"correct","confidence":0.92,"reasoning":"PG essay timing held up"}';
    const out = parseJudgeOutput(raw);
    expect(out).not.toBeNull();
    expect(out!.verdict).toBe('correct');
    expect(out!.confidence).toBe(0.92);
    expect(out!.reasoning).toBe('PG essay timing held up');
  });

  test('strips markdown fence', () => {
    const raw = '```json\n{"verdict":"partial","confidence":0.6,"reasoning":"mixed"}\n```';
    expect(parseJudgeOutput(raw)?.verdict).toBe('partial');
  });

  test('clamps confidence to [0,1]', () => {
    expect(parseJudgeOutput('{"verdict":"correct","confidence":2,"reasoning":"x"}')?.confidence).toBe(1);
    expect(parseJudgeOutput('{"verdict":"correct","confidence":-1,"reasoning":"x"}')?.confidence).toBe(0);
  });

  test('returns null on invalid verdict label', () => {
    expect(parseJudgeOutput('{"verdict":"maybe","confidence":0.5,"reasoning":"x"}')).toBeNull();
  });

  test('returns null on missing fields', () => {
    expect(parseJudgeOutput('{"verdict":"correct"}')).toBeNull();
  });

  test('returns null on garbage input', () => {
    expect(parseJudgeOutput('not json at all')).toBeNull();
    expect(parseJudgeOutput('')).toBeNull();
  });

  // W6 dev round: Sonnet 5.5 answered twice in 9 of 118 calls (an object, then
  // "Correction: here is the output in the required format." and a second
  // object), and prose after the object also failed the parse, so the take was
  // re-graded and re-billed every cycle and never got a verdict.
  test('a corrected second answer that agrees parses, keeping the lower confidence', () => {
    const raw = '{"verdict":"correct","confidence":0.85,"reasoning":"first","note":null}\n\nCorrection: here is the output in the required format.\n\n{"verdict":"correct","confidence":0.9,"reasoning":"second {braces} in a string"}';
    expect(parseJudgeOutput(raw)).toEqual({ verdict: 'correct', confidence: 0.85, reasoning: 'second {braces} in a string' });
  });

  test('prose before and after the object parses', () => {
    const raw = 'The later document is the more direct evidence.\n\n{"verdict":"incorrect","confidence":0.7,"reasoning":"missed \\"the target\\""}\n\nDone.';
    expect(parseJudgeOutput(raw)).toEqual({ verdict: 'incorrect', confidence: 0.7, reasoning: 'missed "the target"' });
  });

  test('two answers that disagree are no verdict', () => {
    expect(parseJudgeOutput('{"verdict":"correct","confidence":0.9,"reasoning":"a"} {"verdict":"incorrect","confidence":0.9,"reasoning":"b"}')).toBeNull();
  });

  test('truncates reasoning longer than 400 chars', () => {
    const longReason = 'x'.repeat(600);
    const raw = `{"verdict":"correct","confidence":0.9,"reasoning":"${longReason}"}`;
    expect(parseJudgeOutput(raw)?.reasoning.length).toBe(400);
  });
});

// ─── evidenceSignature ──────────────────────────────────────────────

describe('evidenceSignature', () => {
  test('is deterministic over (evidence, judge_model_id) tuple', () => {
    expect(evidenceSignature('e1', 'm1')).toBe(evidenceSignature('e1', 'm1'));
  });

  test('different evidence → different sig', () => {
    expect(evidenceSignature('e1', 'm1')).not.toBe(evidenceSignature('e2', 'm1'));
  });

  test('different judge → different sig (judge swap invalidates cache)', () => {
    expect(evidenceSignature('e1', 'm1')).not.toBe(evidenceSignature('e1', 'm2'));
  });
});

// ─── takeIsOldEnough ────────────────────────────────────────────────

describe('takeIsOldEnough', () => {
  test('returns true when since_date is older than minAgeMonths', () => {
    const take = buildTake({ id: 1, sinceDate: '2023-01-01' });
    expect(takeIsOldEnough(take, 6, new Date('2024-01-01'))).toBe(true);
  });

  test('returns false when since_date is recent', () => {
    const take = buildTake({ id: 1, sinceDate: '2023-11-15' });
    expect(takeIsOldEnough(take, 6, new Date('2024-01-01'))).toBe(false);
  });

  test('returns false when since_date is null', () => {
    const take = buildTake({ id: 1, sinceDate: null });
    expect(takeIsOldEnough(take, 6, new Date('2024-01-01'))).toBe(false);
  });

  test('tolerates YYYY-MM format', () => {
    const take = buildTake({ id: 1, sinceDate: '2023-01' });
    expect(takeIsOldEnough(take, 6, new Date('2024-01-01'))).toBe(true);
  });

  test('returns false on unparseable since_date', () => {
    const take = buildTake({ id: 1, sinceDate: 'never' });
    expect(takeIsOldEnough(take, 6, new Date('2024-01-01'))).toBe(false);
  });
});

// ─── Phase integration ──────────────────────────────────────────────

describe('runPhaseGradeTakes — phase integration', () => {
  test('happy path: judge produces verdict, lands in take_grade_cache (applied=false default)', async () => {
    const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
    const { engine, captured, resolves } = buildMockEngine({ takes });
    const judge: JudgeFn = async () => ({ verdict: 'correct', confidence: 0.98, reasoning: 'evidence held' });
    const evidenceRetriever: EvidenceRetrieverFn = async () => 'mock evidence body';

    const result = await runPhaseGradeTakes(buildCtx(engine), { judge, evidenceRetriever });

    expect(result.status).toBe('ok');
    const details = result.details as Record<string, unknown>;
    expect(details.takes_scanned).toBe(1);
    expect(details.verdicts_written).toBe(1);
    expect(details.auto_applied).toBe(0); // D17 default: auto-resolve OFF

    const inserts = captured.filter(c => c.sql.includes('INSERT INTO take_grade_cache'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.params[4]).toBe('correct'); // verdict
    expect(inserts[0]!.params[5]).toBe(0.98); // confidence
    expect(inserts[0]!.params[6]).toBe(false); // applied=false (auto-resolve OFF)
    expect(resolves).toHaveLength(0); // no canonical mutation
  });

  test('D17: auto-resolve OFF by default — even high-confidence verdict does NOT mutate takes', async () => {
    const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
    const { engine, resolves } = buildMockEngine({ takes });
    const judge: JudgeFn = async () => ({ verdict: 'correct', confidence: 1.0, reasoning: 'certain' });
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge });
    const details = result.details as Record<string, unknown>;
    expect(details.auto_resolve).toBe(false);
    expect(details.auto_applied).toBe(0);
    expect(resolves).toHaveLength(0);
  });

  test('D12 conservative threshold: auto-resolve ON, confidence>=0.95 → applies', async () => {
    const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
    const { engine, resolves } = buildMockEngine({ takes });
    const judge: JudgeFn = async () => ({ verdict: 'incorrect', confidence: 0.96, reasoning: 'contradicted' });
    const result = await runPhaseGradeTakes(buildCtx(engine), {
      judge,
      autoResolve: true,
      autoResolveThreshold: 0.95,
    });
    const details = result.details as Record<string, unknown>;
    expect(details.auto_applied).toBe(1);
    expect(resolves).toHaveLength(1);
    expect(resolves[0]!.resolution.quality).toBe('incorrect');
    expect(resolves[0]!.resolution.resolvedBy).toBe('gbrain:grade_takes');
  });

  test('auto-resolve ON but confidence below threshold → cached only, NOT applied', async () => {
    const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
    const { engine, captured, resolves } = buildMockEngine({ takes });
    const judge: JudgeFn = async () => ({ verdict: 'correct', confidence: 0.85, reasoning: 'leaning yes' });
    const result = await runPhaseGradeTakes(buildCtx(engine), {
      judge,
      autoResolve: true,
      autoResolveThreshold: 0.95,
    });
    const details = result.details as Record<string, unknown>;
    expect(details.auto_applied).toBe(0);
    expect(resolves).toHaveLength(0);
    const insert = captured.find(c => c.sql.includes('INSERT INTO take_grade_cache'));
    expect(insert!.params[6]).toBe(false); // applied=false
  });

  test('unresolvable verdict NEVER auto-applies even at confidence=1.0', async () => {
    const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
    const { engine, resolves } = buildMockEngine({ takes });
    const judge: JudgeFn = async () => ({ verdict: 'unresolvable', confidence: 1.0, reasoning: 'no evidence yet' });
    await runPhaseGradeTakes(buildCtx(engine), { judge, autoResolve: true, autoResolveThreshold: 0.95 });
    expect(resolves).toHaveLength(0);
  });

  test('cache hit: (take, prompt, judge, evidence_sig) match → skip', async () => {
    const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
    const sig = evidenceSignature('mock evidence body', 'claude-sonnet-5-5');
    const cached = new Set([`1|${GRADE_TAKES_PROMPT_VERSION}|claude-sonnet-5-5|${sig}`]);
    const { engine } = buildMockEngine({ takes, cachedGrades: cached });
    let judgeCalls = 0;
    const judge: JudgeFn = async () => {
      judgeCalls++;
      return { verdict: 'correct', confidence: 0.9, reasoning: 'x' };
    };
    const evidenceRetriever: EvidenceRetrieverFn = async () => 'mock evidence body';
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge, evidenceRetriever });
    expect(judgeCalls).toBe(0);
    const details = result.details as Record<string, unknown>;
    expect(details.cache_hits).toBe(1);
  });

  test('too-recent takes are skipped (minAgeMonths gate)', async () => {
    const recentDate = new Date();
    recentDate.setMonth(recentDate.getMonth() - 2);
    const takes = [buildTake({ id: 1, sinceDate: recentDate.toISOString().slice(0, 10) })];
    const { engine } = buildMockEngine({ takes });
    let judgeCalls = 0;
    const judge: JudgeFn = async () => {
      judgeCalls++;
      return { verdict: 'correct', confidence: 1.0, reasoning: 'x' };
    };
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge, minAgeMonths: 6 });
    expect(judgeCalls).toBe(0);
    const details = result.details as Record<string, unknown>;
    expect(details.too_recent).toBe(1);
  });

  test('judge throw on a single take logs warning + phase continues', async () => {
    const takes = [
      buildTake({ id: 1, sinceDate: '2023-01-01' }),
      buildTake({ id: 2, sinceDate: '2023-01-01' }),
    ];
    const { engine } = buildMockEngine({ takes });
    let calls = 0;
    const judge: JudgeFn = async () => {
      calls++;
      if (calls === 1) throw new Error('judge timeout');
      return { verdict: 'correct', confidence: 0.9, reasoning: 'second succeeded' };
    };
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge });
    // #3044: swallowed per-take failures no longer read as a clean 'ok' —
    // the phase continues but reports 'warn' with a warning count.
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('(1 warning(s))');
    expect(result.summary).not.toContain('aborted on');
    const details = result.details as Record<string, unknown>;
    expect(details.verdicts_written).toBe(1);
    expect(details.aborted_global_error).toBeUndefined();
    expect((details.warnings as string[]).length).toBeGreaterThan(0);
    expect((details.warnings as string[])[0]).toContain('judge timeout');
  });

  test('#3044: global judge error (401) halts on the FIRST hit, status fail (zero successes)', async () => {
    const takes = [
      buildTake({ id: 1, sinceDate: '2023-01-01' }),
      buildTake({ id: 2, sinceDate: '2023-01-01' }),
      buildTake({ id: 3, sinceDate: '2023-01-01' }),
    ];
    const { engine } = buildMockEngine({ takes });
    let calls = 0;
    const judge: JudgeFn = async () => {
      calls++;
      throw Object.assign(new Error('invalid x-api-key'), { status: 401 });
    };
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge });

    // Auth is deterministic — the loop broke on the FIRST failure.
    expect(calls).toBe(1);
    const details = result.details as Record<string, unknown>;
    expect(details.takes_scanned).toBe(1);
    expect(details.aborted_global_error).toBe('auth');
    expect(details.verdicts_written).toBe(0);
    expect(details.judge_calls_succeeded).toBe(0);
    expect(details.judge_calls_failed).toBe(1);
    expect(details.halted).toBe(true);

    // Zero successful judge calls → 'fail', not 'warn'.
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('aborted on auth error after 1 take(s)');
    // Single combined warning line — no double counting.
    expect(result.summary).toContain('(1 warning(s))');
    expect((details.warnings as string[])).toHaveLength(1);
    expect((details.warnings as string[])[0]).toContain('whole-run condition');
    expect((details.warnings as string[])[0]).toContain('judge failed on take 1');
  });

  test('#3044: bare rate-limit errors halt only after 3 CONSECUTIVE takes', async () => {
    const takes = [
      buildTake({ id: 1, sinceDate: '2023-01-01' }),
      buildTake({ id: 2, sinceDate: '2023-01-01' }),
      buildTake({ id: 3, sinceDate: '2023-01-01' }),
      buildTake({ id: 4, sinceDate: '2023-01-01' }),
    ];
    const { engine } = buildMockEngine({ takes });
    let calls = 0;
    const judge: JudgeFn = async () => {
      calls++;
      throw new Error('{"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}');
    };
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge });

    // Takes 1-2 warn and continue; the 3rd consecutive hit halts; take 4
    // never calls the judge.
    expect(calls).toBe(3);
    const details = result.details as Record<string, unknown>;
    expect(details.takes_scanned).toBe(3);
    expect(details.aborted_global_error).toBe('rate_limit');
    expect(details.judge_calls_succeeded).toBe(0);
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('aborted on rate_limit error after 3 take(s)');
    expect((details.warnings as string[])[2]).toContain('3 consecutive rate_limit errors');
  });

  test('#3044: a successful judge call between rate limits resets the streak (no halt)', async () => {
    const takes = [
      buildTake({ id: 1, sinceDate: '2023-01-01' }),
      buildTake({ id: 2, sinceDate: '2023-01-01' }),
      buildTake({ id: 3, sinceDate: '2023-01-01' }),
      buildTake({ id: 4, sinceDate: '2023-01-01' }),
    ];
    const { engine } = buildMockEngine({ takes });
    let calls = 0;
    const judge: JudgeFn = async () => {
      calls++;
      // 429, 429, success, 429 — never 3 in a row.
      if (calls === 3) return { verdict: 'correct', confidence: 0.9, reasoning: 'ok' };
      throw Object.assign(new Error('rate limited'), { status: 429 });
    };
    const result = await runPhaseGradeTakes(buildCtx(engine), { judge });

    expect(calls).toBe(4);
    const details = result.details as Record<string, unknown>;
    expect(details.takes_scanned).toBe(4);
    expect(details.aborted_global_error).toBeUndefined();
    expect(details.judge_calls_succeeded).toBe(1);
    expect(details.verdicts_written).toBe(1);
    expect(result.status).toBe('warn'); // per-take warnings, but no halt
    expect(result.summary).not.toContain('aborted on');
  });
});

// ─── #3910: judge parse failure must not mint a durable verdict ─────

/** Hermetic gateway stand-in: returns fixed text through defaultJudge's chatFn seam. */
function stubChatFn(text: string): NonNullable<Parameters<typeof defaultJudge>[1]> {
  return async () => ({
    text,
    blocks: [],
    stopReason: 'end',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'test:stub-judge',
    providerId: 'stub',
  });
}

describe('defaultJudge parse failure (#3910)', () => {
  test('unparseable judge output rejects instead of resolving to a synthetic unresolvable verdict', async () => {
    const take = buildTake({ id: 7, sinceDate: '2023-01-01' });
    await expect(
      defaultJudge({ take, evidence: 'evidence body' }, stubChatFn('sorry, cannot answer in JSON')),
    ).rejects.toThrow(/parse/);
  });

  test('control: valid verdict JSON resolves to the parsed verdict', async () => {
    const take = buildTake({ id: 8, sinceDate: '2023-01-01' });
    const verdict = await defaultJudge(
      { take, evidence: 'evidence body' },
      stubChatFn('{"verdict":"correct","confidence":0.88,"reasoning":"evidence supports it"}'),
    );
    expect(verdict).toEqual({ verdict: 'correct', confidence: 0.88, reasoning: 'evidence supports it' });
  });

  test('phase: parse failure warns naming the take, writes NO cache row, and the take stays retryable', async () => {
    const takes = [buildTake({ id: 42, sinceDate: '2023-01-01' })];
    const { engine, captured, resolves } = buildMockEngine({ takes });
    const garbageChat = stubChatFn('sorry, cannot answer in JSON');
    const judge: JudgeFn = (input) => defaultJudge(input, garbageChat);

    const result = await runPhaseGradeTakes(buildCtx(engine), { judge });

    expect(result.status).toBe('warn'); // per-take warnings, but no halt
    const details = result.details as Record<string, unknown>;
    expect(details.verdicts_written).toBe(0);
    // Pre-fix: one INSERT landed a {verdict:'unresolvable', confidence:0} row
    // keyed on the deterministic placeholder evidence signature, so every
    // later cycle cache-hit it and the take was silently frozen forever.
    const inserts = captured.filter(c => c.sql.includes('INSERT INTO take_grade_cache'));
    expect(inserts).toHaveLength(0);
    const warnings = details.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('42');
    expect(warnings[0]).toContain('parse');
    expect(resolves).toHaveLength(0);
  });
});

// ─── judge model follows the gateway chat model ─────────────────────

describe('judge model follows the gateway chat model (label = actual)', () => {
  test('configured chat_model drives the judge hint (full string) and the stored judge_model_id (bare tail)', async () => {
    // Regression: the default judge call previously passed NO model hint
    // (riding the gateway's chat_model) while 'claude-sonnet-4-6' was
    // hardcoded into judge_model_id + the evidence signature — on brains
    // with a different chat_model, the cache and telemetry recorded a model
    // that never ran.
    const { configureGateway, resetGateway } = await import('../src/core/ai/gateway.ts');
    configureGateway({ chat_model: 'openai:gpt-5', env: { OPENAI_API_KEY: 'test-key' } });
    try {
      const takes = [buildTake({ id: 1, sinceDate: '2023-01-01' })];
      const { engine, captured } = buildMockEngine({ takes });
      const hints: Array<string | undefined> = [];
      const judge: JudgeFn = async ({ modelHint }) => {
        hints.push(modelHint);
        return { verdict: 'correct', confidence: 0.9, reasoning: 'held' };
      };
      const evidenceRetriever: EvidenceRetrieverFn = async () => 'evidence body';
      const result = await runPhaseGradeTakes(buildCtx(engine), { judge, evidenceRetriever });
      expect(result.status).toBe('ok');
      expect(hints).toEqual(['openai:gpt-5']); // the chat call gets the FULL string
      const inserts = captured.filter(c => c.sql.includes('INSERT INTO take_grade_cache'));
      expect(inserts).toHaveLength(1);
      expect(inserts[0]!.params[2]).toBe('gpt-5'); // stored judge_model_id is the bare tail
      // The evidence signature is keyed on the same bare tail, so a stock
      // install (default chat model tail == the old hardcoded value) sees
      // zero cache invalidation from this change.
      expect(inserts[0]!.params[3]).toBe(evidenceSignature('evidence body', 'gpt-5'));
    } finally {
      resetGateway();
    }
  });
});

// ─── #10938: thinking:'off', stopReason+outputTokens diagnostics, budget alignment ──

describe('grade_takes judge config, diagnostics, and budget alignment (#10938)', () => {
  test('defaultJudge passes thinking: "off" and checkBudget uses the exact maxOutputTokens sent to chatFn', async () => {
    const seenChatOpts: Array<{ maxTokens?: number; thinking?: string }> = [];
    const fakeChat: NonNullable<Parameters<typeof defaultJudge>[1]> = async (opts) => {
      seenChatOpts.push({ maxTokens: opts.maxTokens, thinking: opts.thinking });
      return {
        text: '{"verdict":"correct","confidence":0.9,"reasoning":"verified"}',
        blocks: [],
        stopReason: 'end',
        usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:claude-sonnet-5-5',
        providerId: 'anthropic',
      };
    };

    const seenEstimates: SubmitEstimate[] = [];
    const meter = new BudgetMeter({ budgetUsd: 10, phase: 'grade_takes' });
    const origCheck = meter.check.bind(meter);
    meter.check = (est: SubmitEstimate) => {
      seenEstimates.push(est);
      return origCheck(est);
    };

    const takes = [buildTake({ id: 10, sinceDate: '2023-01-01' })];
    const { engine } = buildMockEngine({ takes });
    const judge: JudgeFn = (input) => defaultJudge(input, fakeChat);

    const result = await runPhaseGradeTakes(buildCtx(engine), {
      judge,
      evidenceRetriever: async () => 'synthetic evidence body',
      model: 'anthropic:claude-sonnet-5-5',
      meter,
    });

    expect(result.status).toBe('ok');
    expect(seenChatOpts).toHaveLength(1);
    expect(seenChatOpts[0]!.thinking).toBe('off');
    expect(seenEstimates).toHaveLength(1);
    expect(seenEstimates[0]!.maxOutputTokens).toBe(seenChatOpts[0]!.maxTokens!);
  });

  test('defaultJudge parse failure includes stop_reason and output_tokens to distinguish truncation from malformed JSON', async () => {
    const take = buildTake({ id: 11, sinceDate: '2023-01-01' });
    const truncatedChat: NonNullable<Parameters<typeof defaultJudge>[1]> = async () => ({
      text: '',
      blocks: [],
      stopReason: 'length',
      usage: { input_tokens: 2185, output_tokens: 600, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 600 },
      model: 'anthropic:claude-sonnet-5-5',
      providerId: 'anthropic',
    });
    let errMsg = '';
    try {
      await defaultJudge({ take, evidence: 'evidence' }, truncatedChat);
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain('stop_reason=length');
    expect(errMsg).toContain('output_tokens=600');
  });

  test('checkBudget uses thinkingOffOutputCap on forced-thinking models so preflight matches gateway cap', async () => {
    const { thinkingOffOutputCap } = await import('../src/core/ai/gateway.ts');
    const { GRADE_TAKES_JUDGE_MAX_TOKENS } = await import('../src/core/cycle/grade-takes.ts');
    const take = buildTake({ id: 902, sinceDate: '2025-01-01' });
    const { engine } = buildMockEngine({ takes: [take] });
    const checked: Array<{ modelId: string; maxOutputTokens: number }> = [];
    const spyMeter = {
      check: (est: { modelId: string; estimatedInputTokens: number; maxOutputTokens: number }) => {
        checked.push({ modelId: est.modelId, maxOutputTokens: est.maxOutputTokens });
        return { allowed: true, estimatedCostUsd: 0.001, cumulativeCostUsd: 0.001, budgetUsd: 3 };
      },
    };
    const model = 'google:gemini-4-neon';
    const expectedCap = thinkingOffOutputCap(model, GRADE_TAKES_JUDGE_MAX_TOKENS);
    expect(expectedCap).toBeGreaterThan(GRADE_TAKES_JUDGE_MAX_TOKENS);

    await runPhaseGradeTakes(buildCtx(engine), {
      model,
      meter: spyMeter as never,
      evidenceRetriever: async () => 'evidence-forced-thinking',
      judge: async () => ({ verdict: 'correct', confidence: 0.9, reasoning: 'confirmed' }),
    });
    expect(checked).toHaveLength(1);
    expect(checked[0]).toEqual({ modelId: model, maxOutputTokens: expectedCap });
  });

  test('a parse failure whose backoff cannot be saved stops the phase before the next paid judge call', async () => {
    const { JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const { engine } = buildMockEngine({ takes: [buildTake({ id: 911, sinceDate: '2025-01-01' }), buildTake({ id: 912, sinceDate: '2025-01-01' })] });
    (engine as unknown as Record<string, unknown>).getConfig = async () => null;
    (engine as unknown as Record<string, unknown>).setConfig = async () => { throw new Error('cannot execute INSERT in a read-only transaction'); };
    let judgeCalls = 0;
    const result = await runPhaseGradeTakes(buildCtx(engine), {
      saveRetryDelaysMs: [0, 0],
      evidenceRetriever: async () => 'ev',
      judge: async () => { judgeCalls += 1; throw new JudgeParseError({ responseChars: 3 }); },
    });
    expect(judgeCalls).toBe(1);
    expect(result.status).toBe('warn');
    expect((result.details.warnings as string[]).join('\n')).toContain('could not be saved: cannot execute INSERT in a read-only transaction');
  });

  test('a backoff save that fails once is tried again, so no take is paid for twice', async () => {
    const { JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const { engine } = buildMockEngine({ takes: [buildTake({ id: 911, sinceDate: '2025-01-01' }), buildTake({ id: 912, sinceDate: '2025-01-01' })] });
    const store = new Map<string, string>();
    let saves = 0;
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { if (++saves === 1) throw new Error('could not serialize access'); store.set(k, v); };
    const judged: number[] = [];
    const run = (nowMs: number) => runPhaseGradeTakes(buildCtx(engine), { nowMs, saveRetryDelaysMs: [0, 0],
      evidenceRetriever: async () => 'ev', judge: async ({ take }) => { judged.push(take.id); throw new JudgeParseError({ responseChars: 3 }); } });
    const start = Date.parse('2026-06-01T00:00:00.000Z');
    await run(start);
    await run(start + 3_600_000);
    expect(judged.sort()).toEqual([911, 912]);
  });

  test('exponential parse-failure backoff progresses 24h -> 48h -> 96h -> parked at attempt 4, skips retrieval during cooldown/parking, and resets on model change', async () => {
    const { JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const { engine } = buildMockEngine({ takes: [buildTake({ id: 903, sinceDate: '2025-01-01' })] });
    const store = new Map<string, string>();
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { store.set(k, v); };

    const HOUR = 3_600_000;
    const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
    let judgeCalls = 0;
    let retrievalCalls = 0;
    const spyEv: EvidenceRetrieverFn = async () => { retrievalCalls += 1; return 'stable-ev'; };

    // Transient non-parse error: must NOT record parse backoff.
    await runPhaseGradeTakes(buildCtx(engine), {
      nowMs: baseMs,
      evidenceRetriever: spyEv,
      judge: async () => {
        judgeCalls += 1;
        throw new Error('upstream 503 service unavailable');
      },
    });
    expect(judgeCalls).toBe(1);
    expect(retrievalCalls).toBe(1);
    expect(store.get('grade_takes.parse_backoff')).toBeUndefined();

    // Parse failure #1 -> 24h backoff.
    const failJudge = async () => {
      judgeCalls += 1;
      throw new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 120 });
    };
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(2);
    expect(retrievalCalls).toBe(2);

    // At +23h: backed off BEFORE retrieval -> 0 retrieval calls, 0 judge calls.
    const rSkip1 = await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 23 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(2);
    expect(retrievalCalls).toBe(2);
    expect(rSkip1.details.backoff_skipped).toBe(1);

    // At +25h: retry fires -> parse failure #2 -> 48h backoff from +25h (until +73h).
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 25 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(3);
    expect(retrievalCalls).toBe(3);

    // At +72h: still backed off (0 retrieval, 0 judge).
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 72 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(3);
    expect(retrievalCalls).toBe(3);

    // At +74h: retry fires -> parse failure #3 -> 96h backoff (until +170h).
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 74 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(4);

    // At +169h: still backed off.
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 169 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(4);

    // At +171h: retry fires -> parse failure #4 -> parked permanently for unchanged tuple.
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 171 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(5);
    const saved = JSON.parse(store.get('grade_takes.parse_backoff') ?? '{}') as Record<string, { attempts: number; backoff_until: string | null; parked?: boolean }>;
    expect(saved['903']?.attempts).toBe(4);
    expect(saved['903']?.parked).toBe(true);
    expect(saved['903']?.backoff_until).toBeNull();

    // Even +30 days later: still parked -> 0 retrieval calls, 0 judge calls.
    const rParked = await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 900 * HOUR, evidenceRetriever: spyEv, judge: failJudge });
    expect(judgeCalls).toBe(5);
    expect(retrievalCalls).toBe(5);
    expect(rParked.details.backoff_skipped).toBe(1);

    // Changing judge model unparks immediately and clears the entry on success.
    await runPhaseGradeTakes(buildCtx(engine), {
      nowMs: baseMs + 900 * HOUR,
      model: 'openai:gpt-6.1-sol',
      evidenceRetriever: spyEv,
      judge: async () => {
        judgeCalls += 1;
        return { verdict: 'correct', confidence: 0.9, reasoning: 'valid json now' };
      },
    });
    expect(judgeCalls).toBe(6);
    expect(JSON.parse(store.get('grade_takes.parse_backoff') ?? '{}')['903']).toBeUndefined();
  });

  test('native anthropic claude-opus-5-5 and claude-fable-5* send adaptive thinking at effort low with a 4096 cap, never thinking:off, while sonnet keeps thinking:off', async () => {
    const { resolveGradeJudgeCallOptions, gradeJudgeCallOptsSig, GRADE_TAKES_JUDGE_MAX_TOKENS } = await import('../src/core/cycle/grade-takes.ts');
    const adaptive = {
      maxTokens: 4096,
      providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort: 'low' } },
      budgetedOutputTokens: 4096,
    } as const;
    const adaptiveOnly = ['anthropic:claude-opus-5-5', 'anthropic:claude-opus-5-5-20261015', 'anthropic:claude-opus-5-6', 'anthropic:claude-sonnet-5-6', 'anthropic:claude-fable-5', 'anthropic:claude-fable-5-1', 'anthropic:claude-fable-5-2'];
    for (const model of adaptiveOnly) {
      const callOpts = resolveGradeJudgeCallOptions(model);
      expect(callOpts).toEqual(adaptive);
      expect(callOpts.budgetedOutputTokens).toBe(callOpts.maxTokens);
      expect(gradeJudgeCallOptsSig(callOpts)).toBe('4096:-:low');
    }
    const sonnet = resolveGradeJudgeCallOptions('anthropic:claude-sonnet-5-5');
    expect(sonnet).toEqual({
      thinking: 'off',
      maxTokens: GRADE_TAKES_JUDGE_MAX_TOKENS,
      budgetedOutputTokens: GRADE_TAKES_JUDGE_MAX_TOKENS,
    });
    expect(gradeJudgeCallOptsSig(sonnet)).toBe(`${GRADE_TAKES_JUDGE_MAX_TOKENS}:off:-`);
    // A Claude 5 id on another route is not the native API: it keeps the thinking-off path.
    expect(resolveGradeJudgeCallOptions('openrouter:anthropic/claude-fable-5-2').thinking).toBe('off');

    for (const model of ['anthropic:claude-fable-5-2', 'anthropic:claude-opus-5-5', 'anthropic:claude-sonnet-5-5']) {
      const captured: Array<{ thinking?: string; maxTokens?: number; providerOptions?: unknown }> = [];
      const chat: NonNullable<Parameters<typeof defaultJudge>[1]> = async (req) => {
        captured.push({ thinking: req.thinking, maxTokens: req.maxTokens, providerOptions: req.providerOptions });
        return {
          text: JSON.stringify({ verdict: 'correct', confidence: 0.9, reasoning: 'ok' }),
          blocks: [],
          stopReason: 'end',
          usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model,
          providerId: 'anthropic',
        };
      };
      await defaultJudge({ take: buildTake({ id: 904, sinceDate: '2024-01-01' }), evidence: 'ev', modelHint: model }, chat);
      expect(captured).toEqual(model === 'anthropic:claude-sonnet-5-5'
        ? [{ thinking: 'off', maxTokens: GRADE_TAKES_JUDGE_MAX_TOKENS, providerOptions: undefined }]
        : [{ thinking: undefined, maxTokens: 4096, providerOptions: adaptive.providerOptions }]);
    }
  });

  test('the phase budgets claude-fable-5-2 at the exact 4096 cap the judge call sends', async () => {
    const { engine } = buildMockEngine({ takes: [buildTake({ id: 905, sinceDate: '2025-01-01' })] });
    const checked: number[] = [];
    const spyMeter = {
      check: (est: { maxOutputTokens: number }) => {
        checked.push(est.maxOutputTokens);
        return { allowed: true, estimatedCostUsd: 0.001, cumulativeCostUsd: 0.001, budgetUsd: 3 };
      },
    };
    await runPhaseGradeTakes(buildCtx(engine), {
      model: 'anthropic:claude-fable-5-2',
      meter: spyMeter as never,
      evidenceRetriever: async () => 'evidence-fable',
      judge: async () => ({ verdict: 'correct', confidence: 0.9, reasoning: 'confirmed' }),
    });
    expect(checked).toEqual([4096]);
  });

  test('paginates past >500 backed-off takes to grade fresh take #501', async () => {
    const allTakes: Take[] = Array.from({ length: 505 }, (_, i) =>
      buildTake({ id: 2000 + i, page_id: 2000 + i, page_slug: `p-${i}`, row_num: 1, sinceDate: '2024-01-01', claim: `Claim ${i}` }),
    );
    const { engine } = buildMockEngine({ takes: allTakes });
    const { takeClaimSig } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const futureIso = '2026-07-01T00:00:00.000Z';
    const backoffMap: Record<string, unknown> = {};
    for (let i = 0; i < 502; i++) {
      backoffMap[String(2000 + i)] = {
        evidence_sig: 'old-sig',
        judge_model_id: 'claude-sonnet-5-5',
        prompt_version: GRADE_TAKES_PROMPT_VERSION,
        claim_sig: takeClaimSig(allTakes[i]!),
        attempts: 1,
        last_failed_at: '2026-06-01T00:00:00.000Z',
        backoff_until: futureIso,
        stop_reason: 'length',
        output_tokens: 800,
      };
    }
    const store = new Map<string, string>([['grade_takes.parse_backoff', JSON.stringify(backoffMap)]]);
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { store.set(k, v); };
    engine.listTakes = async (o?: { limit?: number; offset?: number; page_id?: number }) => {
      if (o?.page_id !== undefined) return allTakes.filter((t) => t.page_id === o.page_id);
      const start = o?.offset ?? 0;
      return allTakes.slice(start, start + (o?.limit ?? 50));
    };

    const judged: number[] = [];
    let retrievalCalls = 0;
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      takeLimit: 2,
      nowMs: Date.parse('2026-06-02T00:00:00.000Z'),
      evidenceRetriever: async (t) => { retrievalCalls += 1; return `ev-${t.id}`; },
      judge: async ({ take }) => {
        judged.push(take.id);
        return { verdict: 'correct', confidence: 0.9, reasoning: 'ok' };
      },
    });
    expect(judged).toEqual([2502, 2503]);
    expect(retrievalCalls).toBe(2);
    expect(res.details.backoff_skipped).toBe(502);
    expect(res.details.verdicts_written).toBe(2);
  });

  test('zero-dollar phase budget makes zero evidence retrieval and zero judge calls', async () => {
    const t1 = buildTake({ id: 920, sinceDate: '2024-01-01', claim: 'Fresh claim under zero budget' });
    const { engine } = buildMockEngine({ takes: [t1] });
    const meter = new BudgetMeter({
      phase: 'grade_takes',
      budgetUsd: 0,
    });
    let retrievalCalls = 0;
    let judgeCalls = 0;
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      meter,
      model: 'anthropic:claude-sonnet-5-5',
      evidenceRetriever: async () => { retrievalCalls += 1; return 'should-never-run'; },
      judge: async () => { judgeCalls += 1; return { verdict: 'correct', confidence: 0.9, reasoning: 'nope' }; },
    });
    expect(retrievalCalls).toBe(0);
    expect(judgeCalls).toBe(0);
    expect(res.details.budget_exhausted).toBe(true);
    expect(res.status).toBe('warn');
  });

  test('mid-run take deletion/quarantine revalidates before retrieval and skips take #2 with zero retrieval or judge calls', async () => {
    const t1 = buildTake({ id: 930, page_id: 30, page_slug: 'page-30', row_num: 1, sinceDate: '2024-01-01', claim: 'First live take' });
    const t2 = buildTake({ id: 931, page_id: 31, page_slug: 'page-31', row_num: 1, sinceDate: '2024-01-02', claim: 'Deleted mid-run take' });
    let livePages = new Set([30, 31]);
    const { engine } = buildMockEngine({ takes: [t1, t2] });
    engine.listTakes = async (o?: { page_id?: number }) => {
      if (o?.page_id !== undefined) return [t1, t2].filter((t) => t.page_id === o.page_id && livePages.has(t.page_id));
      return [t1, t2];
    };

    const retrieved: number[] = [];
    const judged: number[] = [];
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      evidenceRetriever: async (t) => { retrieved.push(t.id); return `ev-${t.id}`; },
      judge: async ({ take }) => {
        judged.push(take.id);
        // Simulate page 31 being soft-deleted or quarantined while take 930 was being judged.
        if (take.id === 930) livePages.delete(31);
        return { verdict: 'correct', confidence: 0.9, reasoning: 'ok' };
      },
    });
    expect(retrieved).toEqual([930]);
    expect(judged).toEqual([930]);
    expect(res.details.verdicts_written).toBe(1);
  });

  test('backoff store preserves concurrent entries and refuses to clobber on transient config read failures', async () => {
    const { GradeParseBackoff, JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const shared = new Map<string, string>();
    let failReads = false;
    const fakeEngine = {
      async getConfig(k: string) {
        if (failReads) throw new Error('transient DB timeout');
        return shared.get(k) ?? null;
      },
      async setConfig(k: string, v: string) {
        shared.set(k, v);
      },
    } as unknown as BrainEngine;

    const nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const err = new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 100 });
    const storeA = await GradeParseBackoff.load(fakeEngine);
    const storeB = await GradeParseBackoff.load(fakeEngine);

    // Concurrent runs A and B each record a different take's failure and save.
    storeA.recordFailure({ takeId: 101, evidenceSig: 's1', judgeModelId: 'm1', promptVersion: 'v1', claimSig: 'c1' }, err, nowMs);
    await storeA.save(fakeEngine, nowMs);

    storeB.recordFailure({ takeId: 202, evidenceSig: 's2', judgeModelId: 'm1', promptVersion: 'v1', claimSig: 'c2' }, err, nowMs);
    await storeB.save(fakeEngine, nowMs);

    const merged = JSON.parse(shared.get('grade_takes.parse_backoff') ?? '{}') as Record<string, unknown>;
    expect(Object.keys(merged).sort()).toEqual(['101', '202']);

    // Simulate a transient DB read failure at load(): delta-merging save preserves 101 + 202 AND adds 303.
    failReads = true;
    const degraded = await GradeParseBackoff.load(fakeEngine);
    degraded.recordFailure({ takeId: 303, evidenceSig: 's3', judgeModelId: 'm1', promptVersion: 'v1', claimSig: 'c3' }, err, nowMs);
    failReads = false;
    await degraded.save(fakeEngine, nowMs);

    const afterRecover = JSON.parse(shared.get('grade_takes.parse_backoff') ?? '{}') as Record<string, unknown>;
    expect(Object.keys(afterRecover).sort()).toEqual(['101', '202', '303']);

    // If read fails DURING save(), setConfig must not overwrite the key.
    const storeC = await GradeParseBackoff.load(fakeEngine);
    storeC.recordFailure({ takeId: 404, evidenceSig: 's4', judgeModelId: 'm1', promptVersion: 'v1', claimSig: 'c4' }, err, nowMs);
    failReads = true;
    await storeC.save(fakeEngine, nowMs);
    failReads = false;
    const intact = JSON.parse(shared.get('grade_takes.parse_backoff') ?? '{}') as Record<string, unknown>;
    expect(Object.keys(intact).sort()).toEqual(['101', '202', '303']);
  });

  test('backed-off takes do not starve fresh takes in a small takeLimit window and corrupt backoff JSON degrades safely', async () => {
    const { JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const t1 = buildTake({ id: 910, row_num: 1, sinceDate: '2024-01-01', claim: 'Unparseable old take' });
    const t2 = buildTake({ id: 911, row_num: 2, sinceDate: '2024-02-01', claim: 'Fresh take behind it' });
    const { engine } = buildMockEngine({ takes: [t1, t2] });
    const store = new Map<string, string>();
    store.set('grade_takes.parse_backoff', '{not-valid-json');
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { store.set(k, v); };
    // Respect listTakes limit/offset like the real SQL engine does.
    engine.listTakes = async (o?: { limit?: number; offset?: number; page_id?: number }) => {
      if (o?.page_id !== undefined) return [t1, t2].filter((t) => t.page_id === o.page_id);
      const start = o?.offset ?? 0;
      return [t1, t2].slice(start, start + (o?.limit ?? 50));
    };

    const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
    const judged: number[] = [];

    // Run 1 with takeLimit=1: corrupt JSON is ignored; t1 fails parse and enters backoff.
    await runPhaseGradeTakes(buildCtx(engine), {
      takeLimit: 1,
      nowMs: baseMs,
      evidenceRetriever: async (t) => `ev-${t.id}`,
      judge: async ({ take }) => {
        judged.push(take.id);
        if (take.id === 910) throw new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 50 });
        return { verdict: 'correct', confidence: 0.9, reasoning: 'ok' };
      },
    });
    expect(judged).toEqual([910]);

    // Run 2 with takeLimit=1 an hour later: pagination skips the backed-off take so t2 is graded!
    const r2 = await runPhaseGradeTakes(buildCtx(engine), {
      takeLimit: 1,
      nowMs: baseMs + 3_600_000,
      evidenceRetriever: async (t) => `ev-${t.id}`,
      judge: async ({ take }) => {
        judged.push(take.id);
        return { verdict: 'correct', confidence: 0.9, reasoning: 'ok' };
      },
    });
    expect(judged).toEqual([910, 911]);
    expect(r2.details.backoff_skipped).toBe(1);
    expect(r2.details.verdicts_written).toBe(1);
  });
});

describe('grade_takes Pass-2 regressions (#10923, #10938)', () => {
  const withConfigStore = (engine: BrainEngine, initial?: Record<string, unknown>) => {
    const store = new Map<string, string>();
    if (initial) store.set('grade_takes.parse_backoff', JSON.stringify(initial));
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { store.set(k, v); };
    return store;
  };
  const savedBackoff = (store: Map<string, string>) =>
    JSON.parse(store.get('grade_takes.parse_backoff') ?? '{}') as Record<string, Record<string, unknown>>;
  const SONNET = 'anthropic:claude-sonnet-5-5';
  const parkedEntry = (over: Record<string, unknown> = {}) => ({
    evidence_sig: evidenceSignature('stable-ev', 'claude-sonnet-5-5'),
    judge_model_id: 'claude-sonnet-5-5',
    prompt_version: GRADE_TAKES_PROMPT_VERSION,
    attempts: 4,
    last_failed_at: '2026-05-01T00:00:00.000Z',
    backoff_until: null,
    parked: true,
    ...over,
  });

  test('servableEvidenceHits drops deleted, slug-replaced, quarantined and needs_rederive pages, fails closed per page, and rethrows capability refusals without unhandled rejections', async () => {
    const { servableEvidenceHits } = await import('../src/core/cycle/grade-takes.ts');
    const hit = (page_id: number, slug: string, chunk: number) => ({ page_id, slug, source_id: 'default', chunk_text: `chunk ${chunk}` });
    const hits = [
      hit(1, 'notes/live', 1),
      hit(2, 'notes/deleted', 2),
      hit(3, 'notes/quarantined', 3),
      hit(4, 'notes/rederive', 4),
      hit(5, 'notes/unreadable', 5),
      hit(6, 'notes/rederive-unreadable', 6),
      hit(1, 'notes/live', 7),
      hit(7, 'notes/live-two', 8),
      hit(8, 'notes/replaced', 9),
    ];
    const pageReads: string[] = [];
    const engine = {
      async getPage(slug: string, opts?: { sourceId?: string }) {
        pageReads.push(`${opts?.sourceId ?? 'default'}:${slug}`);
        if (slug === 'notes/deleted') return null;
        if (slug === 'notes/unreadable') throw new Error('statement timeout');
        if (slug === 'notes/quarantined') return { id: 3, slug, deleted_at: null, frontmatter: { quarantine: { reason: 'junk_pattern' } } };
        if (slug === 'notes/replaced') return { id: 888, slug, deleted_at: null, frontmatter: {} };
        const idMap: Record<string, number> = { 'notes/live': 1, 'notes/rederive': 4, 'notes/rederive-unreadable': 6, 'notes/live-two': 7 };
        return { id: idMap[slug] ?? 999, slug, deleted_at: null, frontmatter: {} };
      },
      async pageAwaitsRederive(pageId: number) {
        if (pageId === 6) throw new Error('connection reset');
        return pageId === 4;
      },
    };
    const kept = await servableEvidenceHits(engine as never, hits);
    expect(kept.map(h => h.chunk_text)).toEqual(['chunk 1', 'chunk 7', 'chunk 8']);
    expect(pageReads.filter(r => r === 'default:notes/live')).toHaveLength(1);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const refusing = {
        async getPage(slug: string) { return { id: slug === 'a' ? 1 : slug === 'b' ? 2 : 3, slug, deleted_at: null, frontmatter: {} }; },
        async pageAwaitsRederive() { throw Object.assign(new Error('not served by this engine'), { code: 'engine_capability_missing' }); },
      };
      await expect(servableEvidenceHits(refusing as never, [hit(1, 'a', 1), hit(2, 'b', 2), hit(3, 'c', 3)])).rejects.toThrow('not served by this engine');
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('paginates past >10,000 parked takes and revalidates takes beyond 10,000 rows on one page', async () => {
    const { takeClaimSig } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const totalParked = 10_050;
    const allTakes: Take[] = Array.from({ length: totalParked + 1 }, (_, i) =>
      buildTake({ id: 50_000 + i, page_id: 777, page_slug: 'mega-page', row_num: i + 1, sinceDate: '2024-01-01', claim: `Mega claim ${i}` }),
    );
    const { engine } = buildMockEngine({ takes: allTakes });
    const backoffMap: Record<string, unknown> = {};
    for (let i = 0; i < totalParked; i++) {
      backoffMap[String(50_000 + i)] = {
        evidence_sig: 'old-sig',
        judge_model_id: 'claude-sonnet-5-5',
        prompt_version: GRADE_TAKES_PROMPT_VERSION,
        claim_sig: takeClaimSig(allTakes[i]!),
        attempts: 4,
        last_failed_at: '2026-06-01T00:00:00.000Z',
        backoff_until: null,
        parked: true,
      };
    }
    const store = new Map<string, string>([['grade_takes.parse_backoff', JSON.stringify(backoffMap)]]);
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { store.set(k, v); };
    engine.listTakes = async (o?: { limit?: number; offset?: number; page_id?: number }) => {
      const start = o?.offset ?? 0;
      const list = o?.page_id !== undefined ? allTakes.filter((t) => t.page_id === o.page_id) : allTakes;
      return list.slice(start, start + (o?.limit ?? 50));
    };

    const judged: number[] = [];
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      takeLimit: 1,
      nowMs: Date.parse('2026-06-02T00:00:00.000Z'),
      evidenceRetriever: async (t) => `ev-${t.id}`,
      judge: async ({ take }) => {
        judged.push(take.id);
        return { verdict: 'correct', confidence: 0.9, reasoning: 'graded past 10k' };
      },
    });
    expect(judged).toEqual([50_000 + totalParked]);
    expect(res.details.backoff_skipped).toBe(totalParked);
    expect(res.details.verdicts_written).toBe(1);
  });

  test('a page deleted or quarantined while evidence is retrieved prevents the judge call and writes no cache row', async () => {
    const t1 = buildTake({ id: 940, page_id: 40, page_slug: 'page-40', sinceDate: '2024-01-01', claim: 'Hidden during retrieval' });
    const t2 = buildTake({ id: 941, page_id: 41, page_slug: 'page-41', sinceDate: '2024-01-02', claim: 'Still live' });
    const livePages = new Set([40, 41]);
    const { engine, captured } = buildMockEngine({ takes: [t1, t2] });
    engine.listTakes = async (o?: { page_id?: number }) => {
      if (o?.page_id !== undefined) return [t1, t2].filter((t) => t.page_id === o.page_id && livePages.has(t.page_id));
      return [t1, t2];
    };
    const judged: number[] = [];
    const checked: number[] = [];
    const spyMeter = {
      check: () => { checked.push(1); return { allowed: true, estimatedCostUsd: 0.001, cumulativeCostUsd: 0.001, budgetUsd: 3 }; },
    };
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      meter: spyMeter as never,
      evidenceRetriever: async (t) => { if (t.id === 940) livePages.delete(40); return `ev-${t.id}`; },
      judge: async ({ take }) => { judged.push(take.id); return { verdict: 'correct', confidence: 0.99, reasoning: 'ok' }; },
    });
    expect(judged).toEqual([941]);
    // The hidden take is never priced against the budget either.
    expect(checked).toHaveLength(1);
    const inserts = captured.filter(c => c.sql.includes('INSERT INTO take_grade_cache'));
    expect(inserts.map(c => c.params[0])).toEqual([941]);
    expect(res.details.verdicts_written).toBe(1);
  });

  test('a page deleted while the first judge runs prevents the ensemble dispatch and writes no cache row', async () => {
    const take = buildTake({ id: 942, page_id: 42, page_slug: 'page-42', sinceDate: '2024-01-01', claim: 'Hidden during the first judge call' });
    let live = true;
    const { engine, captured } = buildMockEngine({ takes: [take] });
    engine.listTakes = async (o?: { page_id?: number }) => (o?.page_id !== undefined && !live ? [] : [take]);
    let ensembleCalls = 0;
    const ensembleJudge: JudgeFn = async () => { ensembleCalls += 1; return { verdict: 'correct', confidence: 0.9, reasoning: 'ok' }; };
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      useEnsemble: true,
      ensembleJudges: ['model-a', 'model-b', 'model-c'].map(modelId => ({ modelId, fn: ensembleJudge })),
      evidenceRetriever: async () => 'ev-942',
      judge: async () => { live = false; return { verdict: 'correct', confidence: 0.8, reasoning: 'borderline' }; },
    });
    expect(ensembleCalls).toBe(0);
    expect(res.details.ensemble_invoked).toBe(0);
    expect(captured.filter(c => c.sql.includes('INSERT INTO take_grade_cache'))).toHaveLength(0);
    expect(res.details.verdicts_written).toBe(0);
  });

  test('editing a parked take\'s claim and failing once persists attempts 1, not the old parked entry', async () => {
    const { JudgeParseError, takeClaimSig } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const original = buildTake({ id: 950, sinceDate: '2024-01-01', claim: 'Original parked claim' });
    const edited = { ...original, claim: 'Edited claim after parking' };
    const { engine } = buildMockEngine({ takes: [edited] });
    const store = withConfigStore(engine, { '950': parkedEntry({ claim_sig: takeClaimSig(original), call_opts_sig: '800:off:-' }) });
    let judgeCalls = 0;
    await runPhaseGradeTakes(buildCtx(engine), {
      model: SONNET,
      nowMs: Date.parse('2026-06-01T00:00:00.000Z'),
      evidenceRetriever: async () => 'stable-ev',
      judge: async () => { judgeCalls += 1; throw new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 10 }); },
    });
    expect(judgeCalls).toBe(1);
    const entry = savedBackoff(store)['950']!;
    expect(entry.attempts).toBe(1);
    expect(entry.parked).toBeUndefined();
    expect(entry.claim_sig).toBe(takeClaimSig(edited));
    expect(entry.backoff_until).toBe('2026-06-02T00:00:00.000Z');
  });

  test('a changed judge call-options fingerprint unparks a parked entry, and an entry stored without one stays parked', async () => {
    const { takeClaimSig } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const changed = buildTake({ id: 951, sinceDate: '2024-01-01', claim: 'Parked under the old output cap' });
    const legacy = buildTake({ id: 952, sinceDate: '2024-01-02', claim: 'Parked before fingerprints existed' });
    const { engine } = buildMockEngine({ takes: [changed, legacy] });
    const store = withConfigStore(engine, {
      '951': parkedEntry({ claim_sig: takeClaimSig(changed), call_opts_sig: '600:off:-' }),
      '952': parkedEntry({ claim_sig: takeClaimSig(legacy) }),
    });
    const judged: number[] = [];
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      model: SONNET,
      evidenceRetriever: async () => 'stable-ev',
      judge: async ({ take }) => { judged.push(take.id); return { verdict: 'correct', confidence: 0.9, reasoning: 'parses now' }; },
    });
    expect(judged).toEqual([951]);
    expect(res.details.backoff_skipped).toBe(1);
    expect(Object.keys(savedBackoff(store))).toEqual(['952']);
  });

  test('a parse failure records the call-options fingerprint, and a later failure under new options starts at attempt 1', async () => {
    const { GradeParseBackoff, JudgeParseError, takeClaimSig } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const store = new Map<string, string>();
    const fakeEngine = {
      async getConfig(k: string) { return store.get(k) ?? null; },
      async setConfig(k: string, v: string) { store.set(k, v); },
    } as unknown as BrainEngine;
    const err = new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 10 });
    const take = { id: 953, claim: 'x', holder: 'world', since_date: '2024-01-01' };
    const key = { takeId: 953, evidenceSig: 's', judgeModelId: 'm', promptVersion: 'v', claimSig: takeClaimSig(take) };
    const nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const first = await GradeParseBackoff.load(fakeEngine);
    for (let i = 0; i < 4; i++) first.recordFailure({ ...key, callOptsSig: '800:off:-' }, err, nowMs + i);
    await first.save(fakeEngine, nowMs);
    expect(savedBackoff(store)['953']).toMatchObject({ attempts: 4, parked: true, call_opts_sig: '800:off:-' });

    const second = await GradeParseBackoff.load(fakeEngine);
    expect(second.skipReason(take, 'm', 'v', nowMs, '800:off:-')).toBe('parked');
    expect(second.skipReason(take, 'm', 'v', nowMs, '4096:-:low')).toBeNull();
    second.recordFailure({ ...key, callOptsSig: '4096:-:low' }, err, nowMs + 10);
    await second.save(fakeEngine, nowMs + 10);
    const entry = savedBackoff(store)['953']!;
    expect(entry.attempts).toBe(1);
    expect(entry.parked).toBeUndefined();
    expect(entry.call_opts_sig).toBe('4096:-:low');
  });

  test('skipping parked takes appends one warning and the run reports warn, not ok', async () => {
    const { takeClaimSig } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const takes = [960, 961].map(id => buildTake({ id, sinceDate: '2024-01-01', claim: `Parked claim ${id}` }));
    const { engine } = buildMockEngine({ takes });
    withConfigStore(engine, Object.fromEntries(takes.map(t => [String(t.id), parkedEntry({ claim_sig: takeClaimSig(t) })])));
    let calls = 0;
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      model: SONNET,
      evidenceRetriever: async () => { calls += 1; return 'stable-ev'; },
      judge: async () => { calls += 1; return { verdict: 'correct', confidence: 0.9, reasoning: 'never runs' }; },
    });
    expect(calls).toBe(0);
    expect(res.status).toBe('warn');
    const warnings = res.details.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('2 take(s) parked');
    expect(warnings[0]).toContain('grade_takes.parse_backoff');
  });

  test('saving failure 2,001 beside 2,000 parked entries evicts no parked entry and keeps the new cooldown', async () => {
    const { GradeParseBackoff, JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const parked: Record<string, unknown> = {};
    for (let id = 1; id <= 2000; id++) parked[String(id)] = parkedEntry({ last_failed_at: '2025-01-01T00:00:00.000Z' });
    const store = new Map<string, string>([['grade_takes.parse_backoff', JSON.stringify(parked)]]);
    const fakeEngine = {
      async getConfig(k: string) { return store.get(k) ?? null; },
      async setConfig(k: string, v: string) { store.set(k, v); },
    } as unknown as BrainEngine;
    const nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const backoff = await GradeParseBackoff.load(fakeEngine);
    backoff.recordFailure(
      { takeId: 2001, evidenceSig: 's', judgeModelId: 'claude-sonnet-5-5', promptVersion: GRADE_TAKES_PROMPT_VERSION, claimSig: 'c' },
      new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 10 }), nowMs);
    await backoff.save(fakeEngine, nowMs);
    const saved = savedBackoff(store);
    expect(Object.keys(saved)).toHaveLength(2001);
    expect(Object.values(saved).filter(e => e.parked === true)).toHaveLength(2000);
    expect(saved['2001']).toMatchObject({ attempts: 1, backoff_until: '2026-06-02T00:00:00.000Z' });
  });

  test('an unreadable parse backoff key stops the phase before any evidence retrieval or judge call, with a clear warning', async () => {
    const { engine, captured } = buildMockEngine({ takes: [buildTake({ id: 970, sinceDate: '2024-01-01' })] });
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => {
      if (k === 'grade_takes.parse_backoff') throw new Error('transient DB timeout');
      return null;
    };
    let retrievalCalls = 0;
    let judgeCalls = 0;
    const res = await runPhaseGradeTakes(buildCtx(engine), {
      evidenceRetriever: async () => { retrievalCalls += 1; return 'ev'; },
      judge: async () => { judgeCalls += 1; return { verdict: 'correct', confidence: 0.9, reasoning: 'never runs' }; },
    });
    expect(retrievalCalls).toBe(0);
    expect(judgeCalls).toBe(0);
    expect(res.status).toBe('warn');
    expect(res.details.takes_scanned).toBe(0);
    expect(res.details.warnings).toEqual(['phase skipped: parse backoff state (grade_takes.parse_backoff) could not be read: transient DB timeout']);
    expect(captured.filter(c => c.sql.includes('take_grade_cache'))).toHaveLength(0);
  });
});
