/**
 * #9906: the optional model check of people candidates, the `synthesize_people` cycle phase (off by default). For each
 * listed candidate without a label for its current evidence, one chat call reads the candidate's name and up to 8 of its
 * facts and answers a label (person, public figure, service contact, assistant, not a person) and up to 3 suggested
 * aliases. Labels are advisory: the list shows them, and a suggested alias is added only when the owner passes --alias.
 *
 * `gbrain config set cycle.synthesize_people.enabled true` is the only switch; it prints the provider, model and sources
 * once. The check then reads every live source with whatever model is configured, private facts included. Before each call
 * the switch and the source are read again (not archived, not a guest source by its config or its guest_sources row,
 * extraction on), and the prompt is built from the candidate's facts as they are then, sent only while their evidence
 * hash still matches. When the answer is accepted the source and evidence are checked again, and once more after the
 * label is stored: a label whose evidence changed meanwhile (a withdrawal or purge in between) is deleted.
 * Spend: a shared daily amount on the durable ledger (`cycle.synthesize_people.max_daily_cost_usd`, default 0.25),
 * reserved before each call, retries included, priced at the output cap the gateway sends (a model that keeps reasoning
 * with thinking off gets the reasoning headroom). `cycle.synthesize_people.route batch` asks for the batch lane, which this
 * build does not have, so the phase skips with `batch_unavailable` instead of calling.
 */
import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import { chat, isThinkingModel, THINKING_MODEL_MAX_OUTPUT_TOKENS } from '../ai/gateway.ts';
import { thinkingOffMaxOutputTokens } from '../ai/thinking-off.ts';
import { resolveModelDetailed } from '../model-config.ts';
import { normalizeModelId, splitProviderModelId } from '../model-id.ts';
import { stripReasoningBlocks } from '../llm-json.ts';
import { dailyLedger, estimateChatCallUsd, meteredCall, settleChatCallUsd, settleFailedChatCallUsd, type LedgerKey } from '../budget/daily-ledger.ts';
import { loadPricingOverrides } from '../budget/budget-tracker.ts';
import type { PricingOverrides } from '../budget/reservation-cost.ts';
import { isFactsExtractionEnabled } from '../facts/extract.ts';
import { evidenceHash, listCandidates, readCandidateFacts, type PeopleCandidate } from './candidates.ts';

export const PEOPLE_LABELS_ENABLED_KEY = 'cycle.synthesize_people.enabled';
export const PEOPLE_LABELS_MAX_USD_KEY = 'cycle.synthesize_people.max_daily_cost_usd';
export const PEOPLE_LABELS_MODEL_KEY = 'cycle.synthesize_people.model';
export const PEOPLE_LABELS_ROUTE_KEY = 'cycle.synthesize_people.route';
export const PEOPLE_LABELS_LEDGER: LedgerKey = Object.freeze({ scope: 'llm_labels', resolver: 'people' });
export const PEOPLE_LABELS = ['person', 'public_figure', 'service_contact', 'assistant', 'not_a_person'] as const;
const DEFAULT_MAX_USD = 0.25;
const MAX_FACTS = 8;
const MAX_ALIASES = 3;
const MAX_OUTPUT_TOKENS = 200;
/** Candidates one run labels per source. */
const PER_SOURCE = 50;


const SYSTEM = `You label a name that keeps coming up in one person's chat notes. Read the name and the notes about it and answer
one JSON object, nothing else: {"label": one of "person", "public_figure", "service_contact", "assistant", "not_a_person",
"aliases": up to 3 other names the notes use for the same one}. person: someone the writer knows. public_figure: a famous
person known only from the news or media. service_contact: a business or a person met only as a service (a mechanic, a
support agent). assistant: an AI assistant or chatbot. not_a_person: a place, product, pet, team or anything else.`;

export async function peopleLabelModel(engine: BrainEngine): Promise<{ model: string; provider: string }> {
  const resolved = await resolveModelDetailed(engine, { configKey: PEOPLE_LABELS_MODEL_KEY, tier: 'utility', fallback: 'anthropic:claude-haiku-5-5' });
  const model = normalizeModelId(resolved.model);
  return { model, provider: splitProviderModelId(model).provider ?? 'unknown' };
}

/** The sources the check reads: live, and not a guest source by its config or its guest_sources row. */
async function eligibleSources(engine: BrainEngine): Promise<string[]> {
  if (!(await isFactsExtractionEnabled(engine))) return [];
  return (await liveOwnSources(engine)).map(s => s.id);
}

async function liveOwnSources(engine: BrainEngine): Promise<Array<{ id: string }>> {
  return engine.executeRaw<{ id: string }>(`SELECT id FROM sources s WHERE archived IS NOT TRUE
    AND COALESCE(config->>'guest', '') <> 'true' AND NOT EXISTS (SELECT 1 FROM guest_sources g WHERE g.source_id = s.id) ORDER BY id`);
}

/** What turning the check on sends where; printed once by `config set` of the enabled key. */
export async function peopleLabelNotice(engine: BrainEngine): Promise<string> {
  const { model, provider } = await peopleLabelModel(engine);
  const sources = await liveOwnSources(engine);
  return `The people model check sends each candidate's name and up to ${MAX_FACTS} of its facts, private ones included, to ${provider} (model ${model}), `
    + `for sources: ${sources.map(s => s.id).join(', ') || 'none'}. Spend is capped at $${DEFAULT_MAX_USD.toFixed(2)} a day unless ${PEOPLE_LABELS_MAX_USD_KEY} is set. `
    + `It follows the model and the sources you configure later; gbrain config set ${PEOPLE_LABELS_ENABLED_KEY} false turns it off.`;
}

async function stillEnabled(engine: BrainEngine): Promise<boolean> {
  return (await engine.getConfig(PEOPLE_LABELS_ENABLED_KEY)) === 'true';
}

/** The label and aliases in a model answer, or null when it is not the asked-for JSON. */
export function parseLabelAnswer(text: string): { label: typeof PEOPLE_LABELS[number]; aliases: string[] } | null {
  const body = stripReasoningBlocks(text).trim();
  const json = body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1);
  try {
    const parsed = JSON.parse(json) as { label?: unknown; aliases?: unknown };
    if (!(PEOPLE_LABELS as readonly unknown[]).includes(parsed.label)) return null;
    const aliases = Array.isArray(parsed.aliases) ? parsed.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0 && a.length <= 80) : [];
    return { label: parsed.label as typeof PEOPLE_LABELS[number], aliases: [...new Set(aliases.map(a => a.trim()))].slice(0, MAX_ALIASES) };
  } catch { return null; }
}

const skipped = (summary: string, reason: string): PhaseResult => ({ phase: 'synthesize_people', status: 'skipped', duration_ms: 0, summary, details: { reason } });

export async function synthesizePeopleCyclePhase(engine: BrainEngine | null, dryRun: boolean): Promise<PhaseResult> {
  if (!engine) return skipped('no database connected', 'no_database');
  if (!(await stillEnabled(engine))) return skipped(`off (${PEOPLE_LABELS_ENABLED_KEY} is not true)`, 'disabled');
  const { model } = await peopleLabelModel(engine);
  if ((await engine.getConfig(PEOPLE_LABELS_ROUTE_KEY)) === 'batch') return skipped('the batch route needs the batch lane, which this build does not have', 'batch_unavailable');
  const capUsd = Number.parseFloat((await engine.getConfig(PEOPLE_LABELS_MAX_USD_KEY)) ?? '');
  const cap = Number.isFinite(capUsd) && capUsd >= 0 ? capUsd : DEFAULT_MAX_USD;
  const ledger = dailyLedger(engine, PEOPLE_LABELS_LEDGER);
  const overrides = dryRun ? undefined : await loadPricingOverrides(engine);
  const counts = { sources: 0, candidates: 0, labelled: 0, would_label: 0, discarded: 0, unparsed: 0, spent_usd: 0 };
  let stop: string | null = null;
  for (const sourceId of await eligibleSources(engine)) {
    counts.sources++;
    const labelled = new Map((await engine.executeRaw<{ candidate_id: string; evidence_hash: string }>(
      'SELECT candidate_id, evidence_hash FROM people_candidate_labels WHERE source_id = $1', [sourceId])).map(r => [r.candidate_id, r.evidence_hash]));
    const todo = (await listCandidates(engine, sourceId)).candidates.filter(c => labelled.get(c.candidate_id) !== c.evidence_hash).slice(0, PER_SOURCE);
    counts.candidates += todo.length;
    if (dryRun) { counts.would_label += todo.length; continue; }
    for (const c of todo) {
      if (!(await stillEnabled(engine))) { stop = 'turned_off'; break; }
      if (!(await eligibleSources(engine)).includes(sourceId)) break;
      const live = await readCandidateFacts(engine, sourceId, c.facts.map(f => f.id));
      if (evidenceHash(live) !== c.evidence_hash) { counts.discarded++; continue; }
      const outcome = await labelOne(ledger, { ...c, facts: live }, model, cap, overrides);
      if (outcome.kind === 'stop') { stop = outcome.reason; break; }
      counts.spent_usd += outcome.spent;
      if (outcome.kind === 'unparsed') { counts.unparsed++; continue; }
      if (!(await eligibleSources(engine)).includes(sourceId)
        || evidenceHash(await readCandidateFacts(engine, sourceId, c.facts.map(f => f.id))) !== c.evidence_hash) { counts.discarded++; continue; }
      await engine.executeRaw(`INSERT INTO people_candidate_labels (source_id, candidate_id, evidence_hash, label, model, suggested_aliases, fact_ids)
        VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7::bigint[])
        ON CONFLICT (source_id, candidate_id) DO UPDATE SET evidence_hash = EXCLUDED.evidence_hash, label = EXCLUDED.label, model = EXCLUDED.model,
          suggested_aliases = EXCLUDED.suggested_aliases, fact_ids = EXCLUDED.fact_ids, created_at = now()`,
        [sourceId, c.candidate_id, c.evidence_hash, outcome.label, model, JSON.stringify(outcome.aliases), c.facts.map(f => f.id)]);
      if (evidenceHash(await readCandidateFacts(engine, sourceId, c.facts.map(f => f.id))) !== c.evidence_hash) {
        await engine.executeRaw('DELETE FROM people_candidate_labels WHERE source_id = $1 AND candidate_id = $2 AND evidence_hash = $3', [sourceId, c.candidate_id, c.evidence_hash]);
        counts.discarded++;
        continue;
      }
      counts.labelled++;
    }
    if (stop) break;
  }
  const status: PhaseResult['status'] = stop === 'budget_exhausted' ? 'warn' : stop && stop !== 'turned_off' ? 'fail' : 'ok';
  return { phase: 'synthesize_people', status, duration_ms: 0,
    summary: dryRun ? `${counts.would_label} people candidate(s) would be labelled` : `${counts.labelled} people candidate(s) labelled${stop ? `; stopped: ${stop}` : ''}`,
    details: { ...counts, spent_usd: Number(counts.spent_usd.toFixed(4)), cap_usd: cap, model, ...(stop ? { stopped: stop } : {}) } };
}

type LabelOutcome = { kind: 'label'; label: string; aliases: string[]; spent: number } | { kind: 'unparsed'; spent: number } | { kind: 'stop'; reason: string };

async function labelOne(ledger: ReturnType<typeof dailyLedger>, c: PeopleCandidate, model: string, cap: number, overrides?: PricingOverrides): Promise<LabelOutcome> {
  const notes = c.facts.slice(-MAX_FACTS).map(f => `- ${f.fact}`).join('\n');
  const prompt = `Name: ${c.name || c.key}\nNotes:\n${notes}`;
  const budget = {
    inputTokens: Math.ceil((SYSTEM.length + prompt.length) / 3),
    maxOutputTokens: thinkingOffMaxOutputTokens(model, MAX_OUTPUT_TOKENS, isThinkingModel(model), THINKING_MODEL_MAX_OUTPUT_TOKENS),
  };
  const quote = estimateChatCallUsd({ model, ...budget, capSource: 'user', overrides });
  if (!quote.ok) return { kind: 'stop', reason: 'no_pricing' };
  const metered = await meteredCall(ledger, {
    estimateUsd: quote.quote.usd, capUsd: cap,
    onErrorUsd: (error, reservation) => settleFailedChatCallUsd(model, error, reservation.estimateUsd, overrides, budget),
  }, async () => {
    const result = await chat({ model, system: SYSTEM, messages: [{ role: 'user', content: prompt }], maxTokens: MAX_OUTPUT_TOKENS, allowFallback: false,
      thinking: 'off', purpose: 'people_labels', maxRetries: 0 });
    return { value: result, actualUsd: settleChatCallUsd(model, result.usage, quote.quote.usd, overrides, budget).usd };
  });
  if (!metered.ok) return { kind: 'stop', reason: metered.reason };
  const spent = metered.settle.settled ? metered.settle.actualUsd : quote.quote.usd;
  const parsed = parseLabelAnswer(metered.value.text);
  return parsed ? { kind: 'label', label: parsed.label, aliases: parsed.aliases, spent } : { kind: 'unparsed', spent };
}
