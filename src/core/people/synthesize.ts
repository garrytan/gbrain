/**
 * #9906: the optional model check of people candidates, the `synthesize_people` cycle phase (off by default). For each
 * listed candidate without a label for its current evidence, one chat call reads the candidate's name and up to 8 of its
 * facts and answers a label (person, public figure, service contact, assistant, not a person) and up to 3 suggested
 * aliases. Labels are advisory: the list shows them, and a suggested alias is added only when the owner passes --alias.
 *
 * Consent: `gbrain config set cycle.synthesize_people.enabled true` prints the provider and model that will receive
 * private facts and the sources included, and records consent bound to them and to each source's incarnation
 * (`cycle.synthesize_people.consent`). A different provider or model, a new source or a recreated source sends nothing
 * until the owner enables the check again. Before each call the switch and the consent are read again and the source
 * re-checked (still consented, same incarnation, not archived, not a guest source by its config or its guest_sources row,
 * extraction on), and the prompt is built from the candidate's facts as they are then, sent only while their evidence
 * hash still matches. When the answer is accepted the source and evidence are checked again, and once more after the
 * label is stored: a label whose evidence changed meanwhile (a withdrawal or purge in between) is deleted.
 * Spend: a shared daily amount on the durable ledger (`cycle.synthesize_people.max_daily_cost_usd`, default 0.25),
 * reserved before each call, retries included, priced at the output cap the gateway sends (a model that keeps reasoning
 * with thinking off gets the reasoning headroom). An answer that cannot be read is bought at most UNREADABLE_LIMIT times for
 * the same evidence and consent (#12154); the candidate is then held, and the phase warns, until its notes change or the
 * owner enables the check again (which a model change needs too). `cycle.synthesize_people.route batch` asks for the batch lane, which this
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
import { loadOpCheckpoint, recordCompleted } from '../op-checkpoint.ts';
import { estimateTokens } from '../search/token-budget.ts';
import type { PricingOverrides } from '../budget/reservation-cost.ts';
import { isFactsExtractionEnabled } from '../facts/extract.ts';
import { evidenceHash, listCandidates, readCandidateFacts, type PeopleCandidate } from './candidates.ts';

export const PEOPLE_LABELS_ENABLED_KEY = 'cycle.synthesize_people.enabled';
export const PEOPLE_LABELS_MAX_USD_KEY = 'cycle.synthesize_people.max_daily_cost_usd';
export const PEOPLE_LABELS_MODEL_KEY = 'cycle.synthesize_people.model';
export const PEOPLE_LABELS_ROUTE_KEY = 'cycle.synthesize_people.route';
export const PEOPLE_LABELS_CONSENT_KEY = 'cycle.synthesize_people.consent';
export const PEOPLE_LABELS_LEDGER: LedgerKey = Object.freeze({ scope: 'llm_labels', resolver: 'people' });
export const PEOPLE_LABELS = ['person', 'public_figure', 'service_contact', 'assistant', 'not_a_person'] as const;
const DEFAULT_MAX_USD = 0.25;
const MAX_FACTS = 8;
const MAX_ALIASES = 3;
const MAX_OUTPUT_TOKENS = 200;
/** Candidates one run labels per source. */
const PER_SOURCE = 50;
/** Unreadable answers bought for one candidate's evidence before it is held. */
const UNREADABLE_LIMIT = 3;

export interface PeopleLabelConsent { provider: string; model: string; sources: Array<{ id: string; incarnation: string }>; at: string }
interface SourceRow { id: string; incarnation: string; archived: boolean | null; guest: boolean }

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

async function sourceRows(engine: BrainEngine): Promise<SourceRow[]> {
  return engine.executeRaw<SourceRow>(`SELECT id, incarnation::text AS incarnation, archived,
    COALESCE(config->>'guest', '') = 'true' OR EXISTS (SELECT 1 FROM guest_sources g WHERE g.source_id = s.id) AS guest FROM sources s ORDER BY id`);
}

/** What enabling the check sends where, and the consent it records: every live, non-guest source as it is now. */
export async function peopleLabelDisclosure(engine: BrainEngine): Promise<{ consent: PeopleLabelConsent; text: string }> {
  const { model, provider } = await peopleLabelModel(engine);
  const sources = (await sourceRows(engine)).filter(s => !s.archived && !s.guest).map(s => ({ id: s.id, incarnation: s.incarnation }));
  const consent = { provider, model, sources, at: new Date().toISOString() };
  return { consent, text: `The people model check sends each candidate's name and up to ${MAX_FACTS} of its facts, private ones included, to ${provider} (model ${model}), `
    + `for sources: ${sources.map(s => s.id).join(', ') || 'none'}. Spend is capped at $${DEFAULT_MAX_USD.toFixed(2)} a day unless ${PEOPLE_LABELS_MAX_USD_KEY} is set. `
    + `A different model, a new source or a recreated source sends nothing until you enable the check again; gbrain config set ${PEOPLE_LABELS_ENABLED_KEY} false turns it off.` };
}

/** Records consent for what peopleLabelDisclosure printed (config set of the enabled key to true). */
export async function recordPeopleLabelConsent(engine: BrainEngine): Promise<string> {
  const { consent, text } = await peopleLabelDisclosure(engine);
  await engine.setConfig(PEOPLE_LABELS_CONSENT_KEY, JSON.stringify(consent));
  return text;
}

function parseConsent(raw: string | null): PeopleLabelConsent | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as PeopleLabelConsent;
    return typeof c?.provider === 'string' && typeof c.model === 'string' && Array.isArray(c.sources) ? c : null;
  } catch { return null; }
}

/** Whether the switch is still on and the recorded consent and model are still the ones this run started with. */
async function stillConsented(engine: BrainEngine, consent: PeopleLabelConsent, model: string): Promise<boolean> {
  if ((await engine.getConfig(PEOPLE_LABELS_ENABLED_KEY)) !== 'true') return false;
  const now = parseConsent(await engine.getConfig(PEOPLE_LABELS_CONSENT_KEY));
  return !!now && now.at === consent.at && now.model === consent.model && now.provider === consent.provider
    && (await peopleLabelModel(engine)).model === model;
}

/** The consented sources still eligible now: present, same incarnation, not archived, not a guest source. */
async function eligibleSources(engine: BrainEngine, consent: PeopleLabelConsent): Promise<string[]> {
  if (!(await isFactsExtractionEnabled(engine))) return [];
  const live = new Map((await sourceRows(engine)).map(s => [s.id, s]));
  return consent.sources.filter(c => { const s = live.get(c.id); return !!s && !s.archived && !s.guest && s.incarnation === c.incarnation; }).map(c => c.id);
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

/**
 * The unreadable answers bought so far for one source: one `<consent time>|<candidate>:<evidence hash>:<n>` key per
 * answer, in a checkpoint the 7-day purge keeps while the source exists. A key is dropped when the consent or the
 * candidate's evidence changed, not when a bounded listing leaves the candidate out. A failed read throws, so the
 * phase fails before it pays for a held candidate.
 */
async function unreadableAnswers(engine: BrainEngine, sourceId: string, consent: PeopleLabelConsent) {
  const checkpoint = { op: 'people-labels-unreadable', fingerprint: sourceId };
  const prefix = (c: PeopleCandidate) => `${consent.at}|${c.candidate_id}:`;
  let keys = (await loadOpCheckpoint(engine, checkpoint, { failClosed: true })).filter(k => k.startsWith(`${consent.at}|`));
  const count = (c: PeopleCandidate) => keys.filter(k => k.startsWith(`${prefix(c)}${c.evidence_hash}:`)).length;
  return {
    held: (c: PeopleCandidate) => count(c) >= UNREADABLE_LIMIT,
    /** Counts the answer before it is bought. Returns false when the count was not saved, so the run stops instead of paying for it. */
    reserve: (c: PeopleCandidate) => {
      const next = `${prefix(c)}${c.evidence_hash}:${count(c) + 1}`;
      keys = keys.filter(k => !k.startsWith(prefix(c)) || k.startsWith(`${prefix(c)}${c.evidence_hash}:`)).concat(next);
      return recordCompleted(engine, checkpoint, keys);
    },
    /** Takes the count back when no answer was bought or the answer was readable. Returns false when that was not saved, so the phase fails visibly. */
    release: (c: PeopleCandidate) => {
      const last = `${prefix(c)}${c.evidence_hash}:${count(c)}`;
      keys = keys.filter(k => k !== last);
      return recordCompleted(engine, checkpoint, keys);
    },
  };
}

const skipped = (summary: string, reason: string): PhaseResult => ({ phase: 'synthesize_people', status: 'skipped', duration_ms: 0, summary, details: { reason } });

export async function synthesizePeopleCyclePhase(engine: BrainEngine | null, dryRun: boolean): Promise<PhaseResult> {
  if (!engine) return skipped('no database connected', 'no_database');
  if ((await engine.getConfig(PEOPLE_LABELS_ENABLED_KEY)) !== 'true') return skipped(`off (${PEOPLE_LABELS_ENABLED_KEY} is not true)`, 'disabled');
  const consent = parseConsent(await engine.getConfig(PEOPLE_LABELS_CONSENT_KEY));
  if (!consent) return skipped(`no consent recorded; run gbrain config set ${PEOPLE_LABELS_ENABLED_KEY} true`, 'consent_missing');
  const { model, provider } = await peopleLabelModel(engine);
  if (model !== consent.model || provider !== consent.provider) {
    return skipped(`the model changed since consent (${consent.model} to ${model}); run gbrain config set ${PEOPLE_LABELS_ENABLED_KEY} true again`, 'consent_stale');
  }
  if ((await engine.getConfig(PEOPLE_LABELS_ROUTE_KEY)) === 'batch') return skipped('the batch route needs the batch lane, which this build does not have', 'batch_unavailable');
  const capUsd = Number.parseFloat((await engine.getConfig(PEOPLE_LABELS_MAX_USD_KEY)) ?? '');
  const cap = Number.isFinite(capUsd) && capUsd >= 0 ? capUsd : DEFAULT_MAX_USD;
  const ledger = dailyLedger(engine, PEOPLE_LABELS_LEDGER);
  const overrides = dryRun ? undefined : await loadPricingOverrides(engine);
  const counts = { sources: 0, candidates: 0, labelled: 0, would_label: 0, discarded: 0, unparsed: 0, held: 0, spent_usd: 0 };
  let stop: string | null = null;
  for (const sourceId of await eligibleSources(engine, consent)) {
    counts.sources++;
    const labelled = new Map((await engine.executeRaw<{ candidate_id: string; evidence_hash: string }>(
      'SELECT candidate_id, evidence_hash FROM people_candidate_labels WHERE source_id = $1', [sourceId])).map(r => [r.candidate_id, r.evidence_hash]));
    const unlabelled = (await listCandidates(engine, sourceId)).candidates.filter(c => labelled.get(c.candidate_id) !== c.evidence_hash);
    const unreadable = await unreadableAnswers(engine, sourceId, consent);
    const todo = unlabelled.filter(c => !unreadable.held(c)).slice(0, PER_SOURCE);
    counts.held += unlabelled.filter(unreadable.held).length;
    counts.candidates += todo.length;
    if (dryRun) { counts.would_label += todo.length; continue; }
    for (const c of todo) {
      if (stop) break;
      // This write can wait on retries, so the consent, source and note checks come after it, right before the notes are sent.
      if (!(await unreadable.reserve(c))) { stop = 'unreadable_count_not_saved'; break; }
      let unread = false;
      try {
        if (!(await stillConsented(engine, consent, model))) { stop = 'consent_changed'; break; }
        if (!(await eligibleSources(engine, consent)).includes(sourceId)) break;
        const live = await readCandidateFacts(engine, sourceId, c.facts.map(f => f.id));
        if (evidenceHash(live) !== c.evidence_hash) { counts.discarded++; continue; }
        const outcome = await labelOne(ledger, { ...c, facts: live }, model, cap, overrides);
        if (outcome.kind === 'stop') { stop = outcome.reason; break; }
        counts.spent_usd += outcome.spent;
        if (outcome.kind === 'unparsed') {
          unread = true;
          counts.unparsed++;
          if (unreadable.held(c)) counts.held++;
          continue;
        }
        if (!(await eligibleSources(engine, consent)).includes(sourceId)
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
      } finally {
        if (!unread && !(await unreadable.release(c))) stop = 'unreadable_count_not_saved';
      }
    }
    if (stop) break;
  }
  const status: PhaseResult['status'] = stop && stop !== 'consent_changed' && stop !== 'budget_exhausted' ? 'fail'
    : stop === 'budget_exhausted' || counts.unparsed + counts.held > 0 ? 'warn' : 'ok';
  const unread = (counts.unparsed ? `; ${counts.unparsed} unreadable answer(s)` : '')
    + (counts.held ? `; ${counts.held} held after ${UNREADABLE_LIMIT} unreadable answers, asked again when their notes change or after gbrain config set ${PEOPLE_LABELS_ENABLED_KEY} true` : '');
  return { phase: 'synthesize_people', status, duration_ms: 0,
    summary: dryRun ? `${counts.would_label} people candidate(s) would be labelled${unread}` : `${counts.labelled} people candidate(s) labelled${unread}${stop ? `; stopped: ${stop}` : ''}`,
    details: { ...counts, spent_usd: Number(counts.spent_usd.toFixed(4)), cap_usd: cap, model, ...(stop ? { stopped: stop } : {}) } };
}

type LabelOutcome = { kind: 'label'; label: string; aliases: string[]; spent: number } | { kind: 'unparsed'; spent: number } | { kind: 'stop'; reason: string };

async function labelOne(ledger: ReturnType<typeof dailyLedger>, c: PeopleCandidate, model: string, cap: number, overrides?: PricingOverrides): Promise<LabelOutcome> {
  const notes = c.facts.slice(-MAX_FACTS).map(f => `- ${f.fact}`).join('\n');
  const prompt = `Name: ${c.name || c.key}\nNotes:\n${notes}`;
  const budget = {
    inputTokens: Math.max(Math.ceil((SYSTEM.length + prompt.length) / 3), estimateTokens(SYSTEM + prompt)),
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
