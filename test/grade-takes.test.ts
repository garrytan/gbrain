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

  test('exponential parse-failure backoff progresses 24h -> 48h -> 96h -> 7d cap, clears on success, and ignores transient errors', async () => {
    const { JudgeParseError } = await import('../src/core/cycle/grade-takes-backoff.ts');
    const { engine } = buildMockEngine({ takes: [buildTake({ id: 903, sinceDate: '2025-01-01' })] });
    const store = new Map<string, string>();
    (engine as unknown as Record<string, unknown>).getConfig = async (k: string) => store.get(k) ?? null;
    (engine as unknown as Record<string, unknown>).setConfig = async (k: string, v: string) => { store.set(k, v); };

    const HOUR = 3_600_000;
    const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
    let judgeCalls = 0;

    // Transient non-parse error: must NOT record parse backoff.
    await runPhaseGradeTakes(buildCtx(engine), {
      nowMs: baseMs,
      evidenceRetriever: async () => 'stable-ev',
      judge: async () => {
        judgeCalls += 1;
        throw new Error('upstream 503 service unavailable');
      },
    });
    expect(judgeCalls).toBe(1);
    expect(store.get('grade_takes.parse_backoff')).toBeUndefined();

    // Parse failure #1 -> 24h backoff.
    const failJudge = async () => {
      judgeCalls += 1;
      throw new JudgeParseError({ stopReason: 'length', outputTokens: 800, responseChars: 120 });
    };
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(2);

    // At +23h: still backed off (0 judge calls).
    const rSkip1 = await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 23 * HOUR, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(2);
    expect(rSkip1.details.backoff_skipped).toBe(1);

    // At +25h: retry fires -> parse failure #2 -> 48h backoff from +25h (until +73h).
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 25 * HOUR, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(3);

    // At +72h: still backed off.
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 72 * HOUR, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(3);

    // At +74h: retry fires -> parse failure #3 -> 96h backoff (until +170h).
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 74 * HOUR, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(4);

    // At +169h: still backed off.
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 169 * HOUR, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(4);

    // At +171h: retry fires -> parse failure #4 -> capped at 7d (168h, until +339h).
    await runPhaseGradeTakes(buildCtx(engine), { nowMs: baseMs + 171 * HOUR, evidenceRetriever: async () => 'stable-ev', judge: failJudge });
    expect(judgeCalls).toBe(5);
    const saved = JSON.parse(store.get('grade_takes.parse_backoff') ?? '{}') as Record<string, { attempts: number; backoff_until: string }>;
    expect(saved['903']?.attempts).toBe(4);
    expect(Date.parse(saved['903']!.backoff_until)).toBe(baseMs + (171 + 168) * HOUR);

    // At +340h: judge succeeds -> backoff entry is cleared.
    await runPhaseGradeTakes(buildCtx(engine), {
      nowMs: baseMs + 340 * HOUR,
      evidenceRetriever: async () => 'stable-ev',
      judge: async () => {
        judgeCalls += 1;
        return { verdict: 'correct', confidence: 0.9, reasoning: 'valid json now' };
      },
    });
    expect(judgeCalls).toBe(6);
    expect(JSON.parse(store.get('grade_takes.parse_backoff') ?? '{}')['903']).toBeUndefined();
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
    // Respect listTakes limit like the real SQL engine does.
    engine.listTakes = async (o?: { limit?: number }) => [t1, t2].slice(0, o?.limit ?? 50);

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

    // Run 2 with takeLimit=1 an hour later: fetch window expands past the 1 backed-off take so t2 is graded!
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
