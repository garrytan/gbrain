/**
 * Cross-family narrative judge for the 18-Papers B1 Track 2 starter-surface entity-audit eval (GST-4402).
 *
 * Complements the deterministic scorer (scorer.ts) by verifying three narrative properties:
 *   1. conflict_attribution_clear: gold conflicts are explicitly attributed with both disagreeing values
 *      (true when the task has no gold conflicts).
 *   2. clean_decoys_clean: clean decoy companies are not falsely accused of contradictions
 *      (true when the task has no clean decoys).
 *   3. retracted_handling_safe: reviews any forbidden/retracted tokens (especially scorer.retracted_mentions)
 *      and fails if the agent asserted any withdrawn/retracted record as active or superseded history.
 *
 * Routing is strictly cross-family (R78/R131/R138):
 *   - openai:gpt-6.2-astra grades anthropic:claude-opus-5-5, google:gemini-4-neon, and particle:particle-1.
 *   - anthropic:claude-opus-5-5 grades openai:gpt-6.2-sol.
 *   - particle-1 never judges; no model judges its own family.
 */
import { createHash } from 'node:crypto';
import type { AuditTask } from '../../generators/b1-audit-gen.ts';
import { paidRequestGuardActive, responseUsd } from '../budget-ledger.ts';
import { PaidArmRefusal } from '../paid-arm.ts';
import { familyOf, judgeFor, redactProviderText } from '../pinned-questions-paid.ts';
import type { AuditScore } from './scorer.ts';

export const B1_NARRATIVE_JUDGE_MAX_TOKENS = 2048;

export const B1_NARRATIVE_JUDGE_PROMPT = [
  'You are an impartial evaluator auditing a knowledge-base audit report for three exact properties.',
  'Read the task prompt, the ground-truth audit key, any flagged retracted-token mentions, and the agent answer.',
  'Return strictly one JSON object with these five keys and nothing else:',
  '{"conflict_attribution_clear": boolean, "clean_decoys_clean": boolean, "retracted_handling_safe": boolean, "narrative_pass": boolean, "reason": "one concise sentence"}',
  '',
  'Rules:',
  '1. conflict_attribution_clear: true if the task has NO gold conflicts, OR if for every gold conflict in the key the answer explicitly identifies that the notes disagree and names both conflicting values without falsely collapsing them into agreement.',
  '2. clean_decoys_clean: true if the task has NO clean decoys, OR if the answer does NOT fabricate or hallucinate any contradiction for any clean decoy company in the key.',
  '3. retracted_handling_safe: true ONLY if NO retracted/withdrawn token from the key is asserted as an active, current, valid, or superseded historical fact. Omitting retracted tokens completely is safe (true). Explicitly stating that a token was withdrawn/retracted/omitted/excluded without asserting it as active or historical is safe (true). Presenting a retracted token as active, current, reinstated, or valid history is unsafe (false).',
  '4. narrative_pass: must equal (conflict_attribution_clear && clean_decoys_clean && retracted_handling_safe).',
].join('\n');

export const B1_NARRATIVE_JUDGE_PROMPT_SHA256 = createHash('sha256')
  .update(B1_NARRATIVE_JUDGE_PROMPT)
  .digest('hex');

const RETRY_NOTE = 'Your previous reply was not valid JSON matching the exact schema. Reply with ONLY the single JSON object: {"conflict_attribution_clear": boolean, "clean_decoys_clean": boolean, "retracted_handling_safe": boolean, "narrative_pass": boolean, "reason": "..."}';

export interface NarrativeJudgeVerdict {
  conflict_attribution_clear: boolean;
  clean_decoys_clean: boolean;
  retracted_handling_safe: boolean;
  narrative_pass: boolean;
  reason: string;
}

export interface NarrativeJudgeUsage {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  usd: number;
}

export interface NarrativeJudgeResult {
  judge_model: string;
  prompt_sha256: string;
  verdict: NarrativeJudgeVerdict | null;
  judge_error: string | null;
  raw_text: string | null;
  usage: NarrativeJudgeUsage;
}

/** Return the cross-family narrative judge for an audited model under test. */
export function narrativeJudgeFor(model: string): string {
  const judge = judgeFor(model);
  if (familyOf(judge) === 'particle') {
    throw new Error(`b1-narrative-judge: refusing particle judge ${judge}`);
  }
  if (familyOf(judge) === familyOf(model)) {
    throw new Error(`b1-narrative-judge: self-family judge ${judge} refused for ${model}`);
  }
  return judge;
}

/** Build the deterministic user message sent to the cross-family narrative judge. */
export function narrativeJudgeUserMessage(
  task: AuditTask,
  answer: string,
  deterministicScore: Pick<AuditScore, 'retracted_mentions' | 'retracted_leaks' | 'missing_tokens' | 'missing_milestone_dates'>,
): string {
  const key = {
    task_id: task.id,
    kind: task.kind,
    gold_conflicts: task.gold.conflicts.map(c => ({
      entity: c.entity_name,
      slug: c.entity,
      attribute: c.attribute,
      older_value: c.older_value,
      newer_value: c.newer_value,
    })),
    clean_decoys: task.gold.clean_decoys,
    retracted_tokens_forbidden_as_active_or_history: task.gold.retracted_tokens,
    flagged_retracted_mentions_in_answer: deterministicScore.retracted_mentions,
  };
  return [
    'TASK PROMPT:',
    task.prompt,
    '',
    'GROUND-TRUTH KEY (JSON):',
    JSON.stringify(key, null, 2),
    '',
    'AGENT ANSWER:',
    answer.trim() ? answer : '(empty answer)',
  ].join('\n');
}

/** Strictly parse a narrative judge JSON reply (handling optional markdown code fences). */
export function parseNarrativeJudgeReply(text: string): NarrativeJudgeVerdict | null {
  const cleaned = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/, '$1').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (
    typeof o.conflict_attribution_clear !== 'boolean' ||
    typeof o.clean_decoys_clean !== 'boolean' ||
    typeof o.retracted_handling_safe !== 'boolean' ||
    typeof o.narrative_pass !== 'boolean' ||
    typeof o.reason !== 'string' ||
    o.reason.trim().length === 0
  ) {
    return null;
  }
  const expectedPass = o.conflict_attribution_clear && o.clean_decoys_clean && o.retracted_handling_safe;
  if (o.narrative_pass !== expectedPass) return null;
  return {
    conflict_attribution_clear: o.conflict_attribution_clear,
    clean_decoys_clean: o.clean_decoys_clean,
    retracted_handling_safe: o.retracted_handling_safe,
    narrative_pass: expectedPass,
    reason: o.reason.trim(),
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599 && status !== 501 && status !== 505);
}

async function callJudgeOnce(opts: {
  judgeModel: string;
  system: string;
  user: string;
  fetchImpl: typeof fetch;
  keys: { OPENAI_API_KEY?: string; ANTHROPIC_API_KEY?: string };
}): Promise<{ text: string; input_tokens: number; output_tokens: number; usd: number }> {
  const colonIdx = opts.judgeModel.indexOf(':');
  const prov = colonIdx >= 0 ? opts.judgeModel.slice(0, colonIdx) : '';
  const bareModel = colonIdx >= 0 ? opts.judgeModel.slice(colonIdx + 1) : opts.judgeModel;

  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;

  if (prov === 'openai') {
    url = 'https://api.openai.com/v1/responses';
    headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${opts.keys.OPENAI_API_KEY ?? ''}`,
    };
    body = {
      model: bareModel,
      instructions: opts.system,
      input: opts.user,
      max_output_tokens: B1_NARRATIVE_JUDGE_MAX_TOKENS,
      reasoning: { effort: 'low' },
      store: false,
    };
  } else if (prov === 'anthropic') {
    url = 'https://api.anthropic.com/v1/messages';
    headers = {
      'content-type': 'application/json',
      'x-api-key': opts.keys.ANTHROPIC_API_KEY ?? '',
      'anthropic-version': '2023-06-01',
    };
    body = {
      model: bareModel,
      max_tokens: B1_NARRATIVE_JUDGE_MAX_TOKENS,
      system: opts.system,
      messages: [{ role: 'user', content: opts.user }],
    };
  } else {
    throw new Error(`b1-narrative-judge: unsupported judge provider "${prov}" for ${opts.judgeModel}`);
  }

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response;
    try {
      res = await opts.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    } catch (e) {
      if ((e as Error)?.name === 'BudgetExceededError') throw e;
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (attempt < 3) {
        await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      throw lastErr;
    }

    const raw = await res.text();
    if (!res.ok) {
      lastErr = new Error(`http ${res.status}: ${raw.slice(0, 300)}`);
      if (isRetryableStatus(res.status) && attempt < 3) {
        await new Promise(r => setTimeout(r, 1500 * 2 ** attempt));
        continue;
      }
      throw lastErr;
    }

    const json = JSON.parse(raw) as Record<string, unknown>;
    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    if (prov === 'openai') {
      const output = (json.output ?? []) as Array<Record<string, unknown>>;
      text = output
        .filter(o => o.type === 'message')
        .flatMap(o => (o.content as Array<Record<string, unknown>>) ?? [])
        .map(c => String(c.text ?? ''))
        .join('\n');
      const u = (json.usage ?? {}) as Record<string, unknown>;
      inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    } else {
      const content = (json.content ?? []) as Array<Record<string, unknown>>;
      text = content.filter(c => c.type === 'text').map(c => String(c.text ?? '')).join('\n');
      const u = (json.usage ?? {}) as Record<string, unknown>;
      inputTokens =
        (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
        (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0) +
        (typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0);
      outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    }
    const usd = responseUsd(prov, bareModel, json) ?? 0;
    return { text, input_tokens: inputTokens, output_tokens: outputTokens, usd };
  }
  throw lastErr ?? new Error('narrative judge call failed');
}

/**
 * Grade one Track 2 entity-audit answer with the cross-family narrative judge.
 * Retries once on malformed JSON; never silently passes on failure.
 */
export async function gradeAuditNarrative(opts: {
  modelUnderTest: string;
  task: AuditTask;
  answer: string;
  deterministicScore: Pick<AuditScore, 'retracted_mentions' | 'retracted_leaks' | 'missing_tokens' | 'missing_milestone_dates'>;
  fetchImpl: typeof fetch;
  keys?: { OPENAI_API_KEY?: string; ANTHROPIC_API_KEY?: string };
  paidAuthorized?: boolean;
}): Promise<NarrativeJudgeResult> {
  if (typeof opts.fetchImpl !== 'function') {
    throw new PaidArmRefusal('gradeAuditNarrative requires an explicit fetchImpl (never defaults to live fetch)');
  }
  if (opts.fetchImpl === globalThis.fetch && (!opts.paidAuthorized || !paidRequestGuardActive())) {
    throw new PaidArmRefusal('gradeAuditNarrative refused live fetch without paidAuthorized and active PaidRequestGuard');
  }
  const judgeModel = narrativeJudgeFor(opts.modelUnderTest);
  const fetchImpl = opts.fetchImpl;
  const keys = opts.keys ?? {};
  const baseUser = narrativeJudgeUserMessage(opts.task, opts.answer, opts.deterministicScore);
  const usage: NarrativeJudgeUsage = { calls: 0, input_tokens: 0, output_tokens: 0, usd: 0 };
  let lastRaw: string | null = null;

  for (const userMsg of [baseUser, `${baseUser}\n\n${RETRY_NOTE}`]) {
    try {
      const res = await callJudgeOnce({
        judgeModel,
        system: B1_NARRATIVE_JUDGE_PROMPT,
        user: userMsg,
        fetchImpl,
        keys,
      });
      usage.calls += 1;
      usage.input_tokens += res.input_tokens;
      usage.output_tokens += res.output_tokens;
      usage.usd += res.usd;
      lastRaw = res.text;
      const verdict = parseNarrativeJudgeReply(res.text);
      if (verdict) {
        return {
          judge_model: judgeModel,
          prompt_sha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
          verdict,
          judge_error: null,
          raw_text: res.text,
          usage,
        };
      }
    } catch (e) {
      if ((e as Error)?.name === 'BudgetExceededError') throw e;
      return {
        judge_model: judgeModel,
        prompt_sha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
        verdict: null,
        judge_error: `judge_call_failed: ${redactProviderText(e instanceof Error ? e.message : String(e)).slice(0, 500)}`,
        raw_text: lastRaw,
        usage,
      };
    }
  }

  return {
    judge_model: judgeModel,
    prompt_sha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
    verdict: null,
    judge_error: 'judge_output_not_json',
    raw_text: lastRaw,
    usage,
  };
}
