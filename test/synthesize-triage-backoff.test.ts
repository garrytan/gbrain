/**
 * #6069: an unreliable significance verdict (truncated, refused, unparseable)
 * is not re-paid every cycle. runTriagePass writes a backoff marker into
 * dream_verdicts (score NULL, content_type triage_unreliable) and skips the
 * judge for that input until the backoff ends; force, a model change and a
 * content change re-judge at once. The stderr line names the stop reason,
 * response length and a digest, never the response text.
 *
 * Regression: before the fix the unreliable verdict wrote nothing, so the
 * second pass called the judge again (the reporter's ~280 paid calls).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  runTriagePass,
  isTriageCacheValid,
  TRIAGE_VERSION,
  type JudgeClient,
  type TriagePassCfg,
} from '../src/core/cycle/synthesize.ts';
import { triageBackoffMs } from '../src/core/cycle/triage-backoff.ts';
import type { DiscoveredTranscript } from '../src/core/cycle/transcript-discovery.ts';
import { AIConfigError, normalizeAIError } from '../src/core/ai/errors.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { withAIInvocationGuard, type AIInvocationGuard } from '../src/core/ai/invocation-guard.ts';

const MODEL = 'anthropic:claude-haiku-4-5-20251001';
const SECRET = 'sk-live-transcript-secret-4242';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

function transcript(name: string, content = `the user said ${SECRET} and more `.repeat(40)): DiscoveredTranscript {
  return {
    filePath: `/corpus/${name}.txt`,
    contentHash: createHash('sha256').update(content).digest('hex'),
    content,
    basename: name,
    inferredDate: null,
  };
}

function countingJudge(text: string, stopReason = 'end_turn'): JudgeClient & { calls: number } {
  const judge = {
    calls: 0,
    create: async () => {
      judge.calls++;
      return { content: [{ type: 'text', text }], stop_reason: stopReason } as never;
    },
  };
  return judge;
}

const UNPARSEABLE = `I cannot score this. The transcript mentions ${SECRET}.`;

function cfg(judge: JudgeClient, over: Partial<TriagePassCfg> = {}): TriagePassCfg {
  return { model: MODEL, maxChars: 24_000, maxTokens: 2048, threshold: 0.5, concurrency: 1, maxMs: 0, judge, ...over };
}

async function ageMarker(t: DiscoveredTranscript, hours: number): Promise<void> {
  await engine.executeRaw(
    `UPDATE dream_verdicts SET judged_at = now() - make_interval(hours => $3) WHERE file_path = $1 AND content_hash = $2`,
    [t.filePath, t.contentHash, hours],
  );
}

async function withStderr<T>(body: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => { chunks.push(String(c)); return true; };
  try {
    return { result: await body(), stderr: chunks.join('') };
  } finally {
    (process.stderr as unknown as { write: typeof original }).write = original;
  }
}

describe('triage unreliable-verdict backoff (#6069)', () => {
  test('an unparseable verdict writes a marker that no reader takes as a verdict', async () => {
    const t = transcript('marker');
    const r = await runTriagePass(engine, [t], cfg(countingJudge(UNPARSEABLE)));
    expect(r.unreliable).toBe(1);
    const row = await engine.getDreamVerdict(t.filePath, t.contentHash);
    expect(row).not.toBeNull();
    expect(row!.score).toBeNull();
    expect(row!.content_type).toBe('triage_unreliable');
    expect(row!.reasons).toEqual(['unreliable:unparseable', 'attempt:1']);
    expect(row!.model).toBe(MODEL);
    expect(row!.triage_version).toBe(TRIAGE_VERSION);
    expect(row!.worth_processing).toBe(false);
    expect(isTriageCacheValid(row!, MODEL)).toBe(false);
    expect(r.byPath.has(t.filePath)).toBe(false);
  });

  test('the next pass inside the backoff makes zero judge calls and reports the file deferred', async () => {
    const t = transcript('within');
    await runTriagePass(engine, [t], cfg(countingJudge(UNPARSEABLE)));
    const judge = countingJudge('{"score": 0.9, "reasons": ["x"]}');
    const r = await runTriagePass(engine, [t], cfg(judge));
    expect(judge.calls).toBe(0);
    expect(r.judged).toBe(0);
    expect(r.backoff).toBe(1);
    expect(r.deferred).toBe(0);
    expect(r.reports[0].deferred).toBe(true);
    expect(r.reports[0].code).toBe('triage_unreliable_backoff');
    expect(r.reports[0].worth).toBe(false);
    expect(r.reports[0].reasons[0]).toContain('triage_unreliable_backoff');
  });

  test('after the backoff it re-judges, and a repeat failure doubles the backoff', async () => {
    const t = transcript('after');
    await runTriagePass(engine, [t], cfg(countingJudge(UNPARSEABLE)));
    await ageMarker(t, 25);
    const again = countingJudge(UNPARSEABLE);
    await runTriagePass(engine, [t], cfg(again));
    expect(again.calls).toBe(1);
    expect((await engine.getDreamVerdict(t.filePath, t.contentHash))!.reasons).toEqual(['unreliable:unparseable', 'attempt:2']);

    await ageMarker(t, 25);
    const third = countingJudge('{"score": 0.8, "reasons": ["x"]}');
    const held = await runTriagePass(engine, [t], cfg(third));
    expect(third.calls).toBe(0);
    expect(held.backoff).toBe(1);

    await ageMarker(t, 49);
    const r = await runTriagePass(engine, [t], cfg(third));
    expect(third.calls).toBe(1);
    expect(r.reports[0].score).toBe(0.8);
    expect((await engine.getDreamVerdict(t.filePath, t.contentHash))!.score).toBe(0.8);
  });

  test('the backoff doubles from 24h and is capped at 7 days', () => {
    expect(triageBackoffMs(1)).toBe(24 * 3_600_000);
    expect(triageBackoffMs(2)).toBe(48 * 3_600_000);
    expect(triageBackoffMs(4)).toBe(7 * 24 * 3_600_000);
    expect(triageBackoffMs(30)).toBe(7 * 24 * 3_600_000);
  });

  test('force bypasses the backoff', async () => {
    const t = transcript('force');
    await runTriagePass(engine, [t], cfg(countingJudge(UNPARSEABLE)));
    const judge = countingJudge('{"score": 0.7, "reasons": ["x"]}');
    const r = await runTriagePass(engine, [t], cfg(judge, { force: true }));
    expect(judge.calls).toBe(1);
    expect(r.backoff).toBe(0);
    expect(r.reports[0].score).toBe(0.7);
  });

  test('a model change or a content change re-judges at once', async () => {
    const t = transcript('model');
    await runTriagePass(engine, [t], cfg(countingJudge(UNPARSEABLE)));
    const other = countingJudge('{"score": 0.6, "reasons": ["x"]}');
    await runTriagePass(engine, [t], cfg(other, { model: 'openai:gpt-5.5' }));
    expect(other.calls).toBe(1);

    const u = transcript('content');
    await runTriagePass(engine, [u], cfg(countingJudge(UNPARSEABLE)));
    const edited = { ...u, content: u.content + ' edited', contentHash: createHash('sha256').update(u.content + ' edited').digest('hex') };
    const judge = countingJudge('{"score": 0.6, "reasons": ["x"]}');
    await runTriagePass(engine, [edited], cfg(judge));
    expect(judge.calls).toBe(1);
  });

  test('a failed re-judge under force keeps the existing valid verdict', async () => {
    const t = transcript('keep');
    await runTriagePass(engine, [t], cfg(countingJudge('{"score": 0.9, "reasons": ["x"]}')));
    await runTriagePass(engine, [t], cfg(countingJudge(UNPARSEABLE), { force: true }));
    const row = await engine.getDreamVerdict(t.filePath, t.contentHash);
    expect(row!.score).toBe(0.9);
    expect(isTriageCacheValid(row!, MODEL)).toBe(true);
  });

  test('the log line names stop reason, length and digest, never the response text', async () => {
    const t = transcript('log');
    const truncatedEcho = `{"score": 0.4, "reasons": ["quotes ${SECRET}"], "segments": [{"quote": "${SECRET}`;
    const { stderr } = await withStderr(() => runTriagePass(engine, [t], cfg(countingJudge(truncatedEcho, 'max_tokens'))));
    const digest = createHash('sha256').update(truncatedEcho).digest('hex').slice(0, 12);
    expect(stderr).toContain('was truncated');
    expect(stderr).toContain('stop_reason=max_tokens');
    expect(stderr).toContain(`response_chars=${truncatedEcho.length}`);
    expect(stderr).toContain(`sha256=${digest}`);
    expect(stderr).not.toContain(SECRET);

    const u = transcript('log2');
    const parsedTruncated = `{"score": 0.4, "reasons": ["echo ${SECRET}"]}`;
    const second = await withStderr(() => runTriagePass(engine, [u], cfg(countingJudge(parsedTruncated, 'max_tokens'))));
    expect(second.stderr).toContain('was truncated');
    expect(second.stderr).not.toContain(SECRET);
  });

  for (const wrapped of [false, true]) {
    test(`thrown claude-cli usage-policy refusal (${wrapped ? 'wrapped' : 'raw'}) backs off one transcript and keeps triaging (#10819)`, async () => {
      const blocked = transcript('blocked');
      const accepted = transcript('accepted');
      const refusal = Object.assign(
        new Error(`claude-cli reported error: API Error: Claude can't help with this (${SECRET}). See https://www.anthropic.com/legal/aup`),
        { name: 'ClaudeCliProcessError' },
      );
      const judgeError = wrapped ? normalizeAIError(refusal, 'chat(claude-cli:claude-haiku-5-5)') : refusal;
      const judge: JudgeClient = {
        create: async ({ messages }) => {
          if (String(messages[0].content).startsWith('Transcript blocked:')) throw judgeError;
          return {
            content: [{ type: 'text', text: '{"score": 0.8}' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 10 },
          } as never;
        },
      };
      let ticks = 0;
      const { result, stderr } = await withStderr(() =>
        runTriagePass(engine, [blocked, accepted], cfg(judge, { shouldStop: () => { ticks++; return false; } })),
      );
      expect(ticks).toBe(2);
      expect(result.judged).toBe(2);
      expect(result.tokens).toEqual({ in: 100, out: 10 });
      expect(result.unreliable).toBe(1);
      expect(result.reports[0]).toMatchObject({
        filePath: blocked.filePath,
        worth: false,
        score: null,
        cached: false,
        unreliable: 'refusal',
        reasons: ['judge request refused or content-filtered (claude_cli_usage_policy)'],
      });
      expect(stderr).toContain('stop_reason=refusal, response_chars=0');
      expect(stderr).not.toContain(SECRET);
      expect(stderr).not.toContain(refusal.message);
      const marker = await engine.getDreamVerdict(blocked.filePath, blocked.contentHash);
      expect(marker).toMatchObject({
        score: null,
        content_type: 'triage_unreliable',
        reasons: ['unreliable:refusal', 'attempt:1'],
      });
      expect(isTriageCacheValid(marker!, MODEL)).toBe(false);
      expect(result.byPath.has(blocked.filePath)).toBe(false);
      expect(result.reports[1]).toMatchObject({ filePath: accepted.filePath, worth: true, score: 0.8 });
      expect((await engine.getDreamVerdict(accepted.filePath, accepted.contentHash))?.score).toBe(0.8);

      const next = countingJudge('{"score": 0.9}');
      const retry = await runTriagePass(engine, [blocked, accepted], cfg(next));
      expect(next.calls).toBe(0);
      expect(retry.backoff).toBe(1);
      expect(retry.reports[0].code).toBe('triage_unreliable_backoff');
      expect(retry.reports[1].cached).toBe(true);
    });
  }

  test('thrown Gemini promptFeedback.blockReason reports known code and sanitizes arbitrary text (#10819)', async () => {
    const known = transcript('gemini-known');
    const custom = transcript('gemini-custom');
    const judge: JudgeClient = {
      create: async ({ messages }) => {
        const isKnown = String(messages[0].content).startsWith('Transcript gemini-known:');
        const err = Object.assign(new Error('blocked'), {
          statusCode: 200,
          responseBody: JSON.stringify({
            promptFeedback: { blockReason: isKnown ? 'SAFETY' : `freeform echo ${SECRET}` },
          }),
        });
        throw err;
      },
    };
    const { result, stderr } = await withStderr(() => runTriagePass(engine, [known, custom], cfg(judge)));
    expect(result.unreliable).toBe(2);
    expect(result.reports[0].reasons).toEqual(['judge request refused or content-filtered (SAFETY)']);
    expect(result.reports[1].reasons).toEqual(['judge request refused or content-filtered (provider_content_block)']);
    expect(stderr).not.toContain(SECRET);
  });

  test('thrown OpenAI 400 content_policy_violation takes the refusal backoff path (#10819)', async () => {
    const t = transcript('openai-block');
    const judge: JudgeClient = {
      create: async () => {
        throw Object.assign(new Error('policy'), {
          statusCode: 400,
          responseBody: JSON.stringify({ error: { code: 'content_policy_violation', message: 'blocked' } }),
        });
      },
    };
    const r = await runTriagePass(engine, [t], cfg(judge));
    expect(r.unreliable).toBe(1);
    expect(r.reports[0].reasons).toEqual(['judge request refused or content-filtered (content_policy_violation)']);
  });

  test('non-refusal judge errors still rethrow and abort the pass (#10819)', async () => {
    const t = transcript('rethrow');
    const refusalCause = Object.assign(new Error('blocked'), {
      statusCode: 400,
      responseBody: JSON.stringify({ error: { code: 'content_policy_violation' } }),
    });
    // AIConfigError reaches runTriagePass's gateway-error handler instead of becoming a refusal backoff.
    const configErr = new AIConfigError('bad key', undefined, refusalCause);
    const configRes = await runTriagePass(engine, [t], cfg({ create: async () => { throw configErr; } }));
    expect(configRes.unreliable).toBe(0);
    expect(configRes.reports[0].reasons).toEqual(['gateway error: bad key']);
    expect(await engine.getDreamVerdict(t.filePath, t.contentHash)).toBeNull();

    const budgetErr = new BudgetExhausted('cap reached', { reason: 'cost', spent: 5, cap: 5 });
    await expect(runTriagePass(engine, [t], cfg({ create: async () => { throw budgetErr; } }))).rejects.toThrow('cap reached');

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError', cause: refusalCause });
    await expect(runTriagePass(engine, [t], cfg({ create: async () => { throw abortErr; } }))).rejects.toThrow('aborted');

    const ac = new AbortController();
    const signalJudge: JudgeClient = { create: async () => { ac.abort(); throw refusalCause; } };
    await expect(runTriagePass(engine, [t], cfg(signalJudge, { signal: ac.signal }))).rejects.toThrow();

    const transient = Object.assign(new Error('503 service unavailable'), { statusCode: 503 });
    await expect(runTriagePass(engine, [t], cfg({ create: async () => { throw transient; } }))).rejects.toThrow('503');

    // Invocation policy refusal (even wrapping a refusal-shaped cause) must still rethrow.
    const guard: AIInvocationGuard = async () => { throw Object.assign(new Error('policy denied'), { cause: refusalCause }); };
    await expect(withAIInvocationGuard(guard, async () => {
      const { invokeAI } = await import('../src/core/ai/invocation-guard.ts');
      return runTriagePass(engine, [t], cfg({
        create: async () => invokeAI(
          { operation: 'triage', model: MODEL, kind: 'chat' },
          async () => ({ content: [{ type: 'text', text: '{"score": 0.5}' }] } as never),
          () => null,
        ),
      }));
    })).rejects.toThrow('policy denied');
  });
});
