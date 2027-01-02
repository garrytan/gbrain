/** `synthesize` on the opt-in Rust engine: it finds the pages and saved facts, and the model that the user has set up answers from them, with the prompt and the checks of the other engines. */
import { probeChatModel } from '../../core/ai/gateway.ts';
import { paidCallsAreOff } from '../../core/paid-calls-off.ts';
import { resolveModel } from '../../core/model-config.ts';
import { normalizeModelId } from '../../core/model-id.ts';
import { GATHER_DEGRADED_PREFIX } from '../../core/degraded-stamp.ts';
import { opError } from '../../core/ops/contract.ts';
import { resolveCitations } from '../../core/think/cite-render.ts';
import { pagesBlockExcerptLen, renderPagesBlockDetailed } from '../../core/think/gather.ts';
import { askThinkModel, composeExtractiveFallback, groundAnswer, inferIntent, stampCitationSources, tryBuildGatewayClient } from '../../core/think/index.ts';
import { buildThinkSystemPrompt, buildThinkUserMessage } from '../../core/think/prompt.ts';
import { filterPagesToWindow, resolveThinkWindow, TemporalWindowError, type ResolvedThinkWindow } from '../../core/think/temporal-window.ts';
import { affectsRecall, type SearchResult } from '../../core/types.ts';
import { refuseUnanswered, synthesisAnswer } from '../../core/verbs.ts';
import { ask, rustNextConfig } from './client.ts';
import type { Call } from './links.ts';
import { invalid, runRustNextQuery } from './query.ts';
import type { Fact } from './recall.ts';

const PAGES = 40;
const FACTS = 20;
const SEARCHED_MOST = 100;

/** What is saved about one page or name, as one text that can be cited by it. */
function asPages(facts: Fact[]): SearchResult[] {
  const by = new Map<string, Fact[]>();
  for (const f of facts) {
    const slug = f.page ?? f.entity_slug;
    if (slug) by.set(`${f.source_id}\n${slug}`, [...by.get(`${f.source_id}\n${slug}`) ?? [], f]);
  }
  const line = (f: Fact) => `- ${f.fact}${f.valid_from ? ` (since ${f.valid_from.slice(0, 10)}${f.valid_until ? ` until ${f.valid_until.slice(0, 10)}` : ''})` : ''}`;
  return [...by].map(([key, all]) => {
    const [source_id, slug] = key.split('\n') as [string, string];
    // What an agent said doesn't count for more because the owner said something beside it.
    const trust_tier = all.find(f => f.trust_tier !== 'operator_curated')?.trust_tier ?? 'operator_curated';
    return { slug, source_id, title: slug, type: 'fact', trust_tier, origin: 'unrecorded', chunk_text: `Saved facts:\n${all.map(line).join('\n')}` } as unknown as SearchResult;
  });
}

function windowOf(question: string, since: unknown, until: unknown): ResolvedThinkWindow | null {
  for (const [name, value] of Object.entries({ since, until })) if (value !== undefined && typeof value !== 'string') throw invalid(`synthesize: ${name} must be a date.`, `Pass ${name} like 2026-08-11.`);
  try { return resolveThinkWindow(question, since as string | undefined, until as string | undefined); } catch (e) {
    if (!(e instanceof TemporalWindowError)) throw e;
    throw invalid(`synthesize: ${e.message.replace(/^\w+: /, '')}.`, 'Pass since and until like 2026-08-11, since first.');
  }
}

export async function synthesize(c: Call): Promise<void> {
  const { params: p, out } = c;
  const question = typeof p.question === 'string' ? p.question.trim() : '';
  if (!question) throw invalid('question must be a non-empty string.', 'Pass the question to synthesize an answer for, e.g. question: "what is our payments strategy?".');
  const warnings: string[] = [];
  const model = await resolveModel(null, { configKey: 'models.think', tier: 'deep', fallback: 'opus' });
  const client = await tryBuildGatewayClient(model);
  if (!client) {
    const probe = probeChatModel(normalizeModelId(model));
    if (!probe.ok && probe.reason !== 'unavailable') throw opError('unavailable', `The model ${model} can't be used: ${probe.detail}`, probe.fix ?? 'Correct chat_model in the config file.');
    // Nobody has to wait for a search that no model reads.
    await refuseUnanswered({ warnings: [paidCallsAreOff() ? 'PAID_CALLS_OFF' : 'NO_ANTHROPIC_API_KEY'] });
    return;
  }

  const time = windowOf(question, p.since, p.until);
  if (time?.source === 'question') warnings.push('WINDOW_FROM_QUESTION');
  const shared = {};
  // A month is a window too, and a search takes days.
  const day = (name: 'since' | 'until', at: number | null) => (at === null ? {} : { [name]: new Date(at).toISOString().slice(0, 10) });
  const search = (more: object) => runRustNextQuery(c.config, c.caller, { query: question, ...more }, undefined, undefined, shared);
  const [within, all, recalled] = await Promise.all([
    time ? search({ limit: PAGES, ...day('since', time.window.startMs), ...day('until', time.window.endMs) }) : undefined,
    search({ limit: time ? SEARCHED_MOST : PAGES }),
    ask(rustNextConfig(c.config), { op: 'recall', caller: c.caller, ask: { question, limit: FACTS } }),
  ]);
  for (const d of (all.meta.degraded ?? []) as Array<{ stage: string; reason: string }>) if (affectsRecall(d)) warnings.push(`${GATHER_DEGRADED_PREFIX}${d.stage}`);
  const seen = new Set<string>();
  const found = [...within?.rows ?? [], ...all.rows].filter(r => { const key = `${r.source_id}\n${r.slug}\n${r.chunk_text}`; return !seen.has(key) && seen.add(key); }).map(r => ({ ...r, ...(r.effective_date ? { effective_date_source: r.effective_date_source ?? 'date' } : {}) })) as unknown as SearchResult[];
  // A page that nobody dated can belong to that time, as on the other engines.
  const fits = time ? filterPagesToWindow(found, time.window) : { kept: found, droppedOutOfWindow: 0 };
  if (fits.droppedOutOfWindow > 0) warnings.push(`WINDOW_EXCLUDED_${fits.droppedOutOfWindow}_PAGES`);
  const bounds = [time?.window.startMs ?? -Infinity, time?.window.endMs ?? Infinity] as const;
  const held = (f: Fact) => (!f.valid_from || Date.parse(f.valid_from) <= bounds[1]) && (!f.valid_until || Date.parse(f.valid_until) >= bounds[0]);
  const facts = (recalled.recalled as { facts: Fact[] }).facts.filter(held);
  const pages = [...fits.kept.slice(0, PAGES), ...asPages(facts)];

  const block = renderPagesBlockDetailed(pages, pagesBlockExcerptLen(pages.length), question);
  const system = buildThinkSystemPrompt({ currentDate: true, intent: inferIntent(question), ...(time?.since ? { since: time.since } : {}), ...(time?.until ? { until: time.until } : {}) });
  const today = new Date().toISOString().slice(0, 10);
  const user = buildThinkUserMessage({ question, pagesBlock: block.text, takesBlock: '', currentDate: `${today} (UTC)` });
  const { response, status: said, usage, fallback } = await askThinkModel(client, { model, system, user }, warnings);

  const { citations, warnings: more } = resolveCitations(response.citations, response.answer);
  warnings.push(...more);
  for (const slug of new Set(citations.map(cited => cited.page_slug))) if (!pages.some(page => page.slug === slug)) warnings.push(`CITATION_NOT_IN_GATHER:${slug}`);
  stampCitationSources(citations, pages);
  const status = said === 'ok' && !response.answer.trim() ? 'empty_answer' : said;
  if (status === 'empty_answer') warnings.push('SYNTHESIS_EMPTY_ANSWER');
  const checked = status === 'ok' ? await groundAnswer(response.answer, [question, block.text], warnings) : {};
  out.answer = await synthesisAnswer({
    answer: response.answer, ...checked, citations, gaps: response.gaps, usage, warnings, synthesis_status: status, modelUsed: fallback?.answered_by ?? model,
    pagesGathered: new Set(pages.map(page => `${page.source_id}\n${page.slug}`)).size, takesGathered: 0, evidence_truncated: block.truncated,
    ...(status === 'ok' ? {} : { extractive: composeExtractiveFallback(pages, question, c.ctx.remote !== false) ?? undefined }),
  });
}
