/** `recall` on the opt-in Rust engine: the saved facts that the engine finds, and for a question the pages that `query` finds. */
import type { GBrainConfig } from '../../core/config.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import { helpFlagRequested } from '../subcommands.ts';
import { opError } from '../../core/ops/contract.ts';
import { parseSinceParam } from '../../core/facts/since-parse.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { estimateTokens, packToBudget } from '../../core/search/token-budget.ts';
import { configureGateway } from '../../core/ai/gateway.ts';
import { buildGatewayConfig } from '../../core/ai/build-gateway-config.ts';
import { ask, rustNextConfig } from './client.ts';
import { embedLater, lacksEmbeddings } from './embed.ts';
import { checkKnown, invalid, keptTo, noticesOf, pinnedSource, runRustNextQuery, type Caller, type QueryAnswer, type QueryRow } from './query.ts';

const DEFAULT_LIMIT = 50;
const LIMIT_MOST = 100;
const PARAMS = ['entity', 'question', 'query', 'since', 'until', 'include_undated', 'include_expired', 'grep', 'limit', 'budget_tokens', 'budget_policy', 'max_chars', 'source_id', 'source_ids', 'include_meta'];

/** A fact as the engine tells it. What it says about where it is from is there only for whoever may read all that it was made from. */
export interface Fact {
  fact_id: string; fact: string; kind: string; source_id: string; entity_slug: string | null; page: string | null; visibility: string; confidence: number; trust_tier: string;
  valid_from: string | null; valid_until: string | null; expired_at: string | null; created_at: string | null; superseded_by: string | null;
  said: { source?: string; context?: string; notability?: string; attributed_to?: string } | null; relevance?: number;
}
interface Recalled { facts: Fact[]; could_be?: Array<{ source_id: string; entity_slug: string }>; no_words?: boolean }

export interface RecallAnswer { answer: Record<string, unknown> & { facts: ReturnType<typeof shown>[] }; notices: string[]; /** The pages in it, as `query` gives them. */ pages?: QueryAnswer; meta?: Record<string, unknown> }

/** A day or a moment without a zone is in UTC, as the engine reads it. */
export function iso(text: string | null): string | null {
  if (!text) return null;
  const at = new Date(/T.*(Z|[+-]\d\d:?\d\d)$/i.test(text) || !text.includes('T') ? text : `${text}Z`);
  return Number.isNaN(at.getTime()) ? text : at.toISOString();
}

function shown({ said, valid_from, valid_until, expired_at, created_at, ...f }: Fact) {
  const source = said?.source ?? null;
  return {
    id: f.fact_id, ...f, notability: said?.notability ?? null, valid_from: iso(valid_from), valid_until: iso(valid_until), expired_at: iso(expired_at), created_at: iso(created_at),
    source, context: said?.context ?? null, provenance: source, ...(said?.attributed_to ? { attributed_to: said.attributed_to } : {}),
  };
}

function checked(params: Record<string, unknown>) {
  const given = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
  const unknown = Object.keys(given).filter(k => !PARAMS.includes(k));
  if (unknown.length > 0) throw invalid(`The rust-next engine doesn't support ${unknown.join(', ')} in recall yet.`, `Leave it out. Supported: ${PARAMS.join(', ')}.`);
  const text = (name: string) => {
    if (given[name] !== undefined && typeof given[name] !== 'string') throw invalid(`${name} must be text.`, `Correct ${name}.`);
    return (given[name] as string | undefined)?.trim() || undefined;
  };
  const flag = (name: string) => {
    if (given[name] !== undefined && typeof given[name] !== 'boolean') throw invalid(`${name} must be true or false.`, `Correct ${name}.`);
    return given[name] === true;
  };
  const count = (name: string) => {
    const v = given[name] ?? 0;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw invalid(`${name} must be a whole number.`, `Correct ${name}.`);
    return v || undefined;
  };
  const since = given.since === undefined || given.since === '' ? null : parseSinceParam(given.since);
  if (given.since && !since) throw invalid(`since is no date or time that can be used: ${String(given.since).slice(0, 60)}`, 'Use 2026-03-01, 2026-03-01T10:30:00Z, "8 hours ago" or "last month".');
  const policy = text('budget_policy') ?? 'facts_first';
  if (policy !== 'facts_first' && policy !== 'query_first') throw invalid('budget_policy must be facts_first or query_first.', 'Correct budget_policy.');
  return {
    entity: text('entity'), query: text('query'), grep: text('grep'), since, until: text('until'), policy, undated: flag('include_undated'), expired: flag('include_expired'),
    limit: Math.min(count('limit') ?? DEFAULT_LIMIT, LIMIT_MOST), budget: count('budget_tokens'),
  };
}

export async function runRustNextRecall(config: GBrainConfig, given: Caller, params: Record<string, unknown>, pinned?: string): Promise<RecallAnswer> {
  const engine = rustNextConfig(config);
  const p = checked(params);
  const { parseQuestionParam, recallPeriod, requirePagesForUntil } = await import('../../core/facts/question-recall.ts');
  const asked = parseQuestionParam(params) ?? undefined;
  const { since, pageDates } = recallPeriod(p.since, p.until);
  const caller = keptTo(given, params, pinned);
  // As on the other engines: a query on its own ranks the facts too, and a question on its own looks for pages too.
  const question = asked ?? (p.entity || since ? undefined : p.query);
  const pagesFor = p.query ?? (p.entity || since || p.grep ? undefined : asked);
  requirePagesForUntil(params, pagesFor !== undefined);

  const shared = {};
  const pages = async (dates: object): Promise<QueryAnswer> => runRustNextQuery(config, caller, { query: pagesFor, limit: p.limit, ...dates }, undefined, undefined, shared);
  const [reply, inPeriod, all] = await Promise.all([
    ask(engine, { op: 'recall', caller, ask: {
      limit: p.limit, include_undated: p.undated, include_expired: p.expired, ...(p.entity ? { entity: p.entity } : {}), ...(question ? { question } : {}),
      ...(p.grep ? { grep: p.grep } : {}), ...(since ? { since: Math.ceil(since.getTime() / 1000) } : {}),
    } }),
    pagesFor !== undefined && pageDates.beforeDate ? pages({ ...(p.since ? { since: p.since.toISOString() } : {}), until: p.until }) : undefined,
    pagesFor !== undefined ? pages({}) : undefined,
  ]);
  checkKnown(caller, reply);
  const recalled = reply.recalled as Recalled;

  // Pages of the period come first, and then the others that answer.
  const key = (r: QueryRow) => `${r.source_id}\n${r.slug}`;
  const first = new Set(inPeriod?.rows.map(key));
  const rows = [...(inPeriod?.rows ?? []), ...(all?.rows ?? []).filter(r => !first.has(key(r)))].slice(0, p.limit);
  let facts = recalled.facts;
  let left = rows;
  let budget: object = {};
  if (p.budget !== undefined) {
    let [room, used] = [p.budget, 0];
    const pack = <T>(items: T[], cost: (item: T) => number): T[] => {
      if (room <= 0) return [];
      const { items: kept, meta } = packToBudget(items, cost, room);
      [room, used] = [room - meta.used, used + meta.used];
      return kept;
    };
    const packFacts = () => { facts = pack(facts, f => estimateTokens(f.fact)); };
    if (p.policy === 'facts_first') packFacts();
    left = pack(rows, r => estimateTokens(r.title) + estimateTokens(r.chunk_text));
    if (p.policy === 'query_first') packFacts();
    budget = { budget_tokens: p.budget, budget_used: used, dropped_count: recalled.facts.length + rows.length - facts.length - left.length };
  }
  const answer = {
    facts: facts.map(shown), total: facts.length, facts_order: question ? 'relevance' : 'newest', protocol_version: 1,
    // Facts have no embeddings here.
    ...(question ? { facts_degraded: { reason: recalled.no_words ? 'no_query_terms' : 'keyword_only' } } : {}),
    ...(recalled.could_be ? { ambiguous_entity: { candidates: recalled.could_be, suggestion: 'Several people or things are called that. Ask again with the entity_slug of the one you mean as entity, and its source_id.' } } : {}),
    ...(all ? { results: left.map(r => ({
      slug: r.slug, title: r.title, chunk: r.chunk_text, provenance: r.slug, source_id: r.source_id, citation: r.citation,
      ...(r.effective_date && r.effective_date_source !== 'fallback' ? { effective_date: r.effective_date } : {}), ...(r.matched_alias ? { matched_alias: r.matched_alias } : {}),
    })) } : {}),
    ...budget,
  };
  const { boundRecallChars, parseMaxChars } = await import('../../core/ops/qm-memory.ts');
  const kept = params.max_chars === undefined || params.max_chars === null ? answer : boundRecallChars(answer, parseMaxChars(params.max_chars));
  // Only what is about a page that is still there.
  const there = new Set(left.map(key));
  const facts_of = (all?.meta.saved_facts as Array<{ source_id: string; slug: string }> | undefined)?.filter(f => there.has(`${f.source_id}\n${f.slug}`));
  const found = all && { ...all, rows: left, meta: { ...all.meta, saved_facts: facts_of, saved_facts_more: undefined } };
  return { answer: kept, notices: found ? noticesOf(found) : [], ...(found ? { pages: found } : {}), ...(all ? { meta: all.meta } : {}) };
}

/** `gbrain recall`, with the flags that this engine can answer. The others are refused by name. */
export async function runRustNextRecallCommand(config: GBrainConfig, args: string[]): Promise<void> {
  const { keepTodayRow, parseFlags, RECALL_HELP, recallTodayDate, renderRecallVerbResult } = await import('../../commands/recall.ts');
  if (helpFlagRequested(args)) { process.stdout.write(RECALL_HELP); return; }
  const flags = parseFlags(args);
  const { as, room } = getCliOptions();
  const lacks = Object.entries({
    '--session-id': flags.sessionId !== null, '--supersessions': flags.supersessions, '--pending': flags.pending, '--since-last-run': flags.sinceLastRun, '--rollup': flags.rollup,
    '--watch': flags.watchSeconds !== null, '--as-context': flags.asContext, '--as': as !== undefined, '--room': room !== undefined, 'GBRAIN_ENFORCED_MEMBER': !!process.env.GBRAIN_ENFORCED_MEMBER,
  }).filter(([, is]) => is).map(([name]) => name);
  if (lacks.length > 0) throw rustNextRefusal(`\`gbrain recall\` with ${lacks.join(', ')}`);
  if (flags.sourceExplicit && !flags.source) throw opError('invalid_params', '--source names no source.', 'Pass the id of one source, or leave it out.');
  configureGateway(buildGatewayConfig(config));
  const day = recallTodayDate(flags, flags.since);
  const since = day ?? flags.since;
  const params = {
    ...(flags.query ? { query: flags.query } : {}), ...(flags.question !== null ? { question: flags.question } : {}), ...(flags.grep ? { grep: flags.grep } : {}),
    ...(since ? { since: since.toISOString() } : {}), ...(flags.today ? { include_undated: true } : {}), ...(flags.until !== undefined ? { until: flags.until } : {}),
    ...(flags.budgetTokens ? { budget_tokens: flags.budgetTokens } : {}), ...(flags.budgetPolicy !== null ? { budget_policy: flags.budgetPolicy } : {}),
    ...(flags.sourceExplicit ? { source_id: flags.source } : {}), include_expired: flags.includeExpired, limit: day ? LIMIT_MOST : flags.limit,
  };
  const recall = async (more: object) => {
    const got = await runRustNextRecall(config, { local: true }, { ...params, ...more }, pinnedSource());
    if (day) {
      got.answer.facts = got.answer.facts.filter(f => keepTodayRow(f, day, flags.since!)).slice(0, flags.limit);
      got.answer.total = got.answer.facts.length;
    }
    return got;
  };
  let got = await recall(flags.entity ? { entity: flags.entity } : {});
  const isEmpty = () => got.answer.facts.length === 0 && !got.answer.results && !got.answer.ambiguous_entity;
  // Words after the command are a name first. If nobody has it, they are looked for in the facts.
  if (flags.entity && !flags.entityExplicit && !flags.grep && flags.question === null && isEmpty()) {
    got = await recall({ grep: flags.entity });
    if (isEmpty() && /\s/.test(flags.entity.trim())) got = await recall({ question: flags.entity });
    if (!isEmpty()) process.stderr.write(`[recall] nobody and nothing here is called '${flags.entity}'. These facts have its words.\n`);
  }
  if (got.meta && lacksEmbeddings(got.meta)) embedLater(config);
  for (const notice of got.notices) process.stderr.write(`${notice}\n`);
  const names = (got.answer.ambiguous_entity as { candidates: Array<{ source_id: string; entity_slug: string }> } | undefined)?.candidates;
  if (names && !flags.json) process.stderr.write(`[recall] several are called '${flags.entity}': ${names.map(n => `${n.entity_slug} (${n.source_id})`).join(', ')}. Ask again with --entity and --source.\n`);
  await renderRecallVerbResult(flags, got.answer as never);
}
