/**
 * Lane F notice producers (agent operator contract v1, F3/F8/F9): the
 * model-visible explanations for degraded recall, a source binding that
 * narrowed a read, keyless-by-design answers and the facts the CLI formatter
 * used to invent on its own. Everything here is pure: callers pass the
 * config and the call's result, and emit the returned notices through
 * `ctx.emitNotice` (ops) or dispatch's notice list (MCP). Notices interpolate
 * ids and closed-vocabulary stage names only, never page text.
 */
import { cliRenderContext, commandOnThisBrain, renderNotice, type Action, type Notice } from './agent-output.ts';
import { renderCliNotices } from './agent-markers.ts';
import { isHumanTerminal } from './interaction.ts';
import type { GBrainConfig } from './config.ts';
import type { ExplicitReadBinding } from './ops/contract.ts';
import { configReadiness } from './readiness.ts';
import { affectsRecall, type DegradedStage } from './types.ts';
import type { RerankFailedReason } from './search/rerank.ts';
import { isPendingProjectionCappedZero, type RetrievalCoverage } from './search/retrieval-coverage.ts';
import { localTranscriptsFix } from './transcripts.ts';

// ── degraded recall (F3) ───────────────────────────────────────────────────

type StageFix = 'embeddings' | 'doctor' | null;
interface StageGuidance { why: string; fix: StageFix }

/** Recall-affecting stages: every DEGRADED_STAGES member except the ranking-only ones, plus the verbs' own markers. */
export type RecallStage =
  | Exclude<DegradedStage, 'reranker_skipped'>
  | 'keyword_only_no_embedding_provider' | 'deadline' | 'server_budget'
  | 'no_query_terms' | 'facts_embedding_column_missing';

/**
 * The closed guidance map: what each recall-affecting stage means for the
 * answer, and which fix applies. Pinned exhaustive by its type and by
 * test/mcp-notice-channels.test.ts.
 */
export const DEGRADED_STAGE_GUIDANCE: Readonly<Record<RecallStage, StageGuidance>> = {
  embed_unavailable: { why: 'semantic (vector) search did not run, so matches phrased differently from the query can be missing', fix: 'embeddings' },
  keyword_only_no_embedding_provider: { why: 'semantic (vector) search did not run, so matches phrased differently from the query can be missing', fix: 'embeddings' },
  embed_timeout: { why: 'the embedding provider timed out, so this call fell back to keyword matching', fix: 'doctor' },
  expansion_failed: { why: 'query expansion failed, so synonym-phrased matches can be missing', fix: 'doctor' },
  expansion_partial: { why: 'some query-expansion variants could not be embedded', fix: 'doctor' },
  rescore_skipped: { why: 'the rescoring pass was skipped', fix: 'doctor' },
  vector_arm_failed: { why: 'the vector retrieval arm failed', fix: 'doctor' },
  keyword_arm_failed: { why: 'the keyword retrieval arm failed', fix: 'doctor' },
  supersede_check_failed: { why: 'the check for pages a newer page replaced failed, so results may include outdated pages that are neither flagged superseded nor ranked below their replacement; if currency matters, repeat the call', fix: 'doctor' },
  supersede_chain_truncated: { why: 'the supersession graph exceeded the bounded hop or visited-node limit, so multi-hop promotion stopped fail-closed and results may not include deeper replacement pages', fix: null },
  title_arm_failed: { why: 'the title retrieval arm failed', fix: 'doctor' },
  entity_lookup_failed: { why: 'the page lookup for this name failed, so "not found" cannot be told from a lookup that did not run; that is not evidence the entity is absent', fix: 'doctor' },
  budget_dropped_all: { why: 'the token budget dropped every result; raise the budget parameter to see them', fix: null },
  budget_truncated: { why: 'the token budget cut some results; raise the budget parameter to see more', fix: null },
  keyword_zero: { why: 'keyword matching found nothing for these terms', fix: null },
  cache_prestamp: { why: 'this answer came from a cache entry whose original degradation is unknown', fix: null },
  rerank_passthrough: { why: 'the reranker returned nothing usable, so results keep their fused order', fix: null },
  rerank_failed: { why: 'reranking failed, so results keep their fused order', fix: null },
  keyword_relaxed_carried: { why: 'keyword matching was relaxed to find anything at all', fix: null },
  safe_index_pending: { why: 'some pages in scope are still being safety-indexed for agent readers and are withheld until that finishes', fix: 'doctor' },
  vector_candidates_incomplete: { why: 'vector search hit its candidate limit or deadline, so some semantic matches can be missing', fix: null },
  keyword_candidates_incomplete: { why: 'keyword matching returned a bounded result on a large corpus (the CJK deadline or candidate cap, or common words ranked from a sample), or its identifier or slug-handle lookup failed (reason timeout or provider_error), so some keyword matches can be missing; add a rarer word or an exact phrase, narrow with source_id (the CLI source-id flag) or types, or for CJK text ask the user to raise search.cjk_keyword_deadline_ms (milliseconds, default 3000)', fix: null },
  projection_pending: { why: 'some pages in scope are not in the search index yet: recently written pages are being indexed, and image pages wait for an operator (doctor\'s text_projection_readiness check names which)', fix: 'doctor' },
  projection_by_design: { why: 'some image pages in scope hold protected OCR content and stay out of the search index by design; nothing is pending', fix: null },
  projection_status_unknown: { why: 'whether recent writes are in the search index could not be checked', fix: 'doctor' },
  keyword_count_unavailable: { why: 'the keyword match count did not finish, so how many pages match the query is unknown', fix: null },
  saved_facts_withheld: { why: 'saved facts could not be checked for third-party text to quote, so they were withheld; the page results are complete', fix: 'doctor' },
  fact_observed_date_unavailable: { why: 'when saved facts were said could not be read, so their date headers show observed unknown; that is not evidence the date is unknown', fix: 'doctor' },
  contested_unavailable: { why: 'whether saved facts are disputed by another saved fact could not be checked, so no fact row carries a contested label; that is not evidence none is disputed', fix: 'doctor' },
  facts_history_unavailable: { why: 'the saved values or dated facts a history question asks about for the named entity could not be read, so the facts block may be missing some; that is not evidence the brain has none', fix: 'doctor' },
  steps_failed: { why: 'following links, names and dates between notes failed, so these are plain search results and an answer spread over several notes can be missing', fix: null },
  steps_incomplete: { why: 'following links, names and dates between notes hit a limit, so part of an answer spread over several notes can be missing', fix: null },
  deadline: { why: 'the pack hit its time limit and is partial', fix: null },
  server_budget: { why: 'the server ran out of time budget for this pack', fix: null },
  no_query_terms: { why: 'the question has no searchable words and semantic search did not run, so no saved fact could be ranked against it', fix: 'embeddings' },
  facts_embedding_column_missing: { why: 'the facts table has no embedding column, so saved facts were ranked by word overlap alone', fix: 'doctor' },
};

/**
 * Stage/reason pairs that come from the brain's configuration, not from this
 * call: a keyless install (`--no-embedding`, or no embedding provider)
 * degrades every search the same way, so its notice shows once per session.
 * Every other recall stage is transient and rides each affected call.
 */
const CONFIGURATION_PERSISTENT_STAGES: ReadonlySet<string> = new Set([
  'embed_unavailable:embedding_disabled', 'embed_unavailable:no_provider', 'embed_unavailable:paid_calls_off', 'keyword_only_no_embedding_provider:',
]);

const NOT_ABSENCE = 'Treat a thin or empty result as "not found with a degraded search", never as "the brain has nothing on this".';

/** Why each `rerank_failed` reason happened (closed vocabulary: RerankFailedReason). */
const RERANK_REASON_WHY: Readonly<Record<RerankFailedReason, string>> = {
  timeout: 'the reranker did not answer within its timeout',
  budget: 'a spend cap stopped the reranker call',
  rate_limited: 'the reranker provider refused the call for its rate or concurrency limit (HTTP 429)',
  unreachable: 'the reranker endpoint could not be reached (connection refused, DNS or network error; a wrong reranker base URL looks like this)',
  auth: 'the reranker provider rejected its API key (HTTP 401/403)',
  provider_error: 'the reranker provider answered with an error',
};
/** Seconds to wait before repeating the call, for the transient reasons. */
const RERANK_RETRY_AFTER_S: Partial<Record<RerankFailedReason, number>> = { timeout: 5, rate_limited: 20 };
const RERANKER_HEALTH_VERIFY = { argv: ['gbrain', 'doctor', '--only', 'reranker_health', '--json'] };

function rerankReason(reason: string | undefined): RerankFailedReason {
  return reason !== undefined && reason in RERANK_REASON_WHY ? reason as RerankFailedReason : 'provider_error';
}

/**
 * The fix for a failed rerank, per reason: a transient one (timeout, rate
 * limit) repeats the same call after the stated delay (`next: wait`); the
 * rest point at doctor's `reranker_health`, which names the endpoint, key or
 * cap behind the failure. A rejected key is the user's to replace.
 */
function rerankFix(reason: RerankFailedReason, retry?: { op: string; args: Record<string, unknown> }): Action {
  const delay = RERANK_RETRY_AFTER_S[reason];
  if (delay !== undefined && retry) {
    return {
      mcp: { tool: retry.op, arguments: retry.args }, consent: [], actor: 'provider', requires_exclusive: false,
      why: `The results are complete but keep their fused order. If ranking matters, repeat this ${retry.op} call after about ${delay} seconds; if reranking keeps failing, \`gbrain doctor --only reranker_health --json\` on the brain host names the cause.`,
    };
  }
  if (reason === 'auth') {
    return {
      argv: RERANKER_HEALTH_VERIFY.argv, consent: ['credentials'], actor: 'user', requires_exclusive: false, verify: RERANKER_HEALTH_VERIFY,
      why: 'The reranker provider rejected its API key. The user replaces the key in the .env file in the gbrain home directory (never on a command line); doctor confirms the reranker afterwards.',
      user_message: 'Search results are not being reranked because the reranker rejected its API key. Can you check the reranker key (for example VOYAGE_API_KEY) on the brain host?',
    };
  }
  const why = reason === 'unreachable'
    ? "Doctor's reranker_health names the reranker endpoint that could not be reached; the fix is the provider's base URL (provider_base_urls) or the network on the brain host."
    : reason === 'budget'
      ? "Doctor's reranker_health names the spend cap or missing price that stopped reranking; raising a cap is the user's call."
      : "Doctor's reranker_health names the reranker failure and its fix.";
  return { ...doctorFix(why), verify: RERANKER_HEALTH_VERIFY };
}

/** #6495: `keyword_arm_failed` with reason `skipped_after_timeout` (postgres-engine/keyword-timeout-cache.ts). */
const KEYWORD_SKIPPED_WHY = 'the keyword arm was skipped: this exact keyword search hit the keyword statement timeout (search.keyword_statement_timeout_ms) within the last search.keyword_timeout_negative_cache_seconds (default 600 seconds), so the brain did not wait for the timeout again; a narrower query (source_id, types, since or until) runs keyword search, and the skip ends by itself when a background re-run in the serve of the statement answers or the entry expires';
const KEYWORD_PLAN_VERIFY = { argv: ['gbrain', 'doctor', '--only', 'keyword_plan', '--json'] };
function keywordPlanFix(): Action {
  return {
    argv: KEYWORD_PLAN_VERIFY.argv, consent: [], actor: 'agent', requires_exclusive: false, verify: KEYWORD_PLAN_VERIFY,
    why: "Read-only: doctor's keyword_plan reports the keyword statement bound, how many keyword timeouts and skips this brain recorded, and whether broad terms can be ranked inside the bound; raising the bound or the cache TTL is the user's call.",
  };
}

const PROJECTION_READINESS_VERIFY = { argv: ['gbrain', 'doctor', '--only', 'text_projection_readiness', '--json'] };
/** #7492: pending image pages wait for an operator, not for indexing; doctor's readiness check names the fix per class. */
function projectionReadinessFix(): Action {
  return {
    argv: PROJECTION_READINESS_VERIFY.argv, consent: [], actor: 'agent', requires_exclusive: false, verify: PROJECTION_READINESS_VERIFY,
    why: "Read-only: doctor's text_projection_readiness counts the pending pages by class and names each fix: `gbrain projections drain` (it asks first) seals sealable images, and a paid re-import (`gbrain embed --stale --images`) seals the rest. Running either is the user's call.",
  };
}

/**
 * #7492: the counted `projection_pending` why, worded by class. Text pages are being indexed and need no action;
 * image pages in the `sealable` or `reimport` class never index on their own.
 */
function projectionPendingWhy(coverage: RetrievalCoverage, could: number, total: number): string {
  const counted = `(${could} of ${total}${coverage.capped ? '+' : ''} pending page(s) could match this query)`;
  const images = coverage.could_affect.pending_images ?? 0;
  const rebuild = coverage.rebuild;
  const rate = rebuild?.pages_per_second ? `, at about ${rebuild.pages_per_second < 10 ? rebuild.pages_per_second.toFixed(1) : Math.round(rebuild.pages_per_second)} page(s) per second measured since it started` : '';
  const progress = rebuild ? `; the search index rebuild an upgrade started is ${rebuild.done} of ${rebuild.total} page(s) done${rate}, and \`gbrain doctor --only text_projection_readiness\` shows its progress` : '';
  if (images === 0) return `${rebuild ? 'pages wait for that rebuild' : 'recently written pages are being indexed'} and are not in the search index yet ${counted}${progress}`;
  const text = could - images;
  return `${images} image page(s) that could match are not in the search index and will not be indexed on their own: sealable images wait for \`gbrain projections drain\` and the rest for a paid re-import (\`gbrain embed --stale --images\`), and doctor's text_projection_readiness check counts them by class${text > 0 ? `; ${text} recently written page(s) are being indexed` : ''} ${counted}${progress}`;
}

/** Doctor on the brain host; `run_doctor` where callable (renderAction drops it otherwise). */
export function doctorFix(why: string): Action {
  return { argv: ['gbrain', 'doctor', '--json'], mcp: { tool: 'run_doctor', arguments: {} }, consent: [], actor: 'agent', why, requires_exclusive: false };
}

/**
 * The embeddings fix for a keyword-only call. A brain the user set up keyless
 * (`disabled_by_choice`) gets none: notices never coach on a choice; the why
 * says so and doctor still shows the enable command.
 */
function embeddingsFix(cfg: GBrainConfig | null | undefined, transport: 'stdio' | 'http' | 'cli'): { fix?: Action; byChoice: boolean } {
  if (!cfg) return { fix: doctorFix('Doctor reports why semantic search is unavailable.'), byChoice: false };
  const entry = configReadiness(cfg, { transport }).entries.find(e => e.capability === 'embeddings');
  if (entry?.state === 'disabled_by_choice') return { byChoice: true };
  return { fix: entry && entry.state !== 'ok' && entry.fix ? entry.fix : doctorFix('Embeddings are configured but did not answer; doctor reports the provider failure.'), byChoice: false };
}

/**
 * One `degraded_recall` notice for the recall-affecting stages of this call; null when none applies.
 * It rides every affected call, except when all its stage/reason pairs are configuration-persistent:
 * then it carries an unrendered `dedupe_key` (the sorted unique pairs) and shows once per session.
 * A `rerank_failed` stage names its reason, the fallback (fused order) and, when the caller counts them
 * (`rerankDegradedCalls`), this session's reranker-degraded calls; its fix follows the reason (`retry`
 * is the call to repeat after a transient failure) when no other stage needs a fix.
 * #7165: with the call's `coverage`, `projection_pending` is left out when no pending page could match the
 * query, names how many could otherwise, and a notice whose only stage it is escalates (the same pending
 * count shows once per session).
 */
export function degradedRecallNotice(
  stages: ReadonlyArray<{ stage?: string; reason?: string } | string>,
  opts: { config?: GBrainConfig | null; transport: 'stdio' | 'http' | 'cli'; optedOut?: boolean; rerankDegradedCalls?: number; retry?: { op: string; args: Record<string, unknown> }; coverage?: RetrievalCoverage },
): Notice | null {
  const entries = stages.map(s => (typeof s === 'string' ? { stage: s } : s));
  const pendingTotal = opts.coverage?.pending_projection, pendingCould = opts.coverage?.could_affect?.pending_projection;
  const pendingCappedZero = isPendingProjectionCappedZero(opts.coverage);
  const pendingCounted = typeof pendingTotal === 'number' && typeof pendingCould === 'number' && !pendingCappedZero;
  const names = [...new Set(entries
    .filter(s => affectsRecall(s) && (s.stage as string) in DEGRADED_STAGE_GUIDANCE && !(s.stage === 'projection_pending' && pendingCould === 0 && !pendingCappedZero))
    .map(s => s.stage as RecallStage))];
  if (names.length === 0) return null;
  const pairs = [...new Set(entries.filter(s => names.includes(s.stage as RecallStage)).map(s => `${s.stage}:${s.reason ?? ''}`))].sort();
  const persistent = pairs.every(p => CONFIGURATION_PERSISTENT_STAGES.has(p));
  const rerank = names.includes('rerank_failed') ? rerankReason(entries.find(s => s.stage === 'rerank_failed')?.reason) : undefined;
  const keywordSkipped = entries.some(s => s.stage === 'keyword_arm_failed' && s.reason === 'skipped_after_timeout');
  const labels = names.map(n => (n === 'rerank_failed' ? `rerank_failed: ${rerank}` : n === 'keyword_arm_failed' && keywordSkipped ? 'keyword_arm_failed: skipped_after_timeout' : n));
  const whys = names.map(n => (n === 'rerank_failed'
    ? `reranking failed because ${RERANK_REASON_WHY[rerank!]}, so results keep their fused order (fallback: fused_order${opts.rerankDegradedCalls ? `; reranker-degraded calls this session: ${opts.rerankDegradedCalls}` : ''})`
    : n === 'keyword_arm_failed' && keywordSkipped ? KEYWORD_SKIPPED_WHY
    : n === 'projection_pending' && pendingCounted ? projectionPendingWhy(opts.coverage!, pendingCould, pendingTotal)
    : DEGRADED_STAGE_GUIDANCE[n].why));
  const guidance = names.map(n => DEGRADED_STAGE_GUIDANCE[n]);
  const fixKind: StageFix = guidance.some(g => g.fix === 'embeddings') ? 'embeddings' : guidance.some(g => g.fix === 'doctor') ? 'doctor' : null;
  const byChoice = opts.optedOut || entries.some(s => s.reason === 'embedding_disabled');
  const emb = fixKind === 'embeddings' ? (byChoice ? { byChoice: true } as { fix?: Action; byChoice: boolean } : embeddingsFix(opts.config, opts.transport)) : undefined;
  const onlyKeywordNeedsDoctor = keywordSkipped && names.every(n => n === 'keyword_arm_failed' || DEGRADED_STAGE_GUIDANCE[n].fix !== 'doctor');
  const onlyImagesNeedDoctor = ((opts.coverage?.could_affect?.pending_images ?? 0) > 0 || opts.coverage?.rebuild !== undefined) && names.every(n => n === 'projection_pending' || DEGRADED_STAGE_GUIDANCE[n].fix !== 'doctor');
  const fix = emb ? emb.fix
    : fixKind === 'doctor' ? (onlyKeywordNeedsDoctor ? keywordPlanFix() : onlyImagesNeedDoctor ? projectionReadinessFix() : doctorFix('Doctor names the failing retrieval dependency and its fix.'))
    : rerank ? rerankFix(rerank, opts.retry) : undefined;
  const choice = emb?.byChoice ? ' This brain was set up keyword-only by the user\'s choice; mention it only if the user asks why something was not found. No query text was sent to an embedding provider. If the user wants semantic search, `gbrain doctor --json` names the enable command; turning it on needs their consent.' : '';
  return {
    code: 'degraded_recall',
    kind: 'degraded',
    why: `Recall was degraded (${labels.join(', ')}): ${whys.join('; ')}. ${NOT_ABSENCE}${choice}`,
    ...(fix ? { fix } : {}),
    ...(fix?.user_message ? { user_message: fix.user_message } : {}),
    ...(persistent ? { dedupe_key: pairs.join('|') } : {}),
    ...(pendingCounted && names.every(n => n === 'projection_pending') ? { escalation: { key: 'projection_pending', level: pendingTotal } } : {}),
  };
}

// ── source binding narrowed (F3, TODOS #5250) ──────────────────────────────

const BINDING_READ_OPS: ReadonlySet<string> = new Set(['search', 'query', 'recall', 'list_pages']);

export function emptyRead(op: string, result: unknown): boolean {
  if (Array.isArray(result)) return result.length === 0;
  if (op !== 'recall' || !result || typeof result !== 'object') return false;
  const r = result as { facts?: unknown[]; results?: unknown[] };
  return (r.facts?.length ?? 0) === 0 && (r.results?.length ?? 0) === 0;
}

/**
 * A stdio connection bound by GBRAIN_SOURCE / `.gbrain-source` whose
 * unqualified read came back empty while other sources are readable: say the
 * binding narrowed it and name the explicit read that widens it.
 */
export function sourceBindingNarrowedNotice(
  op: string, params: Record<string, unknown>, result: unknown, binding: ExplicitReadBinding | undefined,
): Notice | null {
  if (!binding || !BINDING_READ_OPS.has(op) || params.source_id !== undefined || !emptyRead(op, result)) return null;
  const others = binding.sourceIds.filter(id => id !== binding.sourceId);
  const optedOut = binding.optedOut.filter(id => id !== binding.sourceId && !others.includes(id));
  if (others.length === 0 && optedOut.length === 0) return null;
  const { _meta: _ignored, ...args } = params;
  const parts = [
    `This connection is bound to source '${binding.sourceId}' by ${binding.via}, so this unqualified ${op} read only that source and found nothing there.`,
    others.length ? `Also readable with an explicit source_id: ${others.join(', ')}.` : '',
    optedOut.length ? `Not readable from this connection (opted out of federated reads): ${optedOut.join(', ')}.` : '',
  ].filter(Boolean);
  return {
    code: 'source_binding_narrowed',
    kind: 'info',
    why: parts.join(' '),
    ...(others.length ? {
      fix: {
        mcp: { tool: op, arguments: { ...args, source_id: others[0] } },
        consent: [], actor: 'agent' as const, requires_exclusive: false,
        why: `Repeats the read in '${others[0]}'${others.length > 1 ? `; repeat for ${others.slice(1).join(', ')}` : ''}.`,
      },
    } : {}),
  };
}

// ── keyless chat answers (F8/F9) ───────────────────────────────────────────

/**
 * The chat-key fix for synthesize/think on a keyless brain: a key enables
 * paid calls, so the agent asks; both providers are named; the user stores
 * the key themselves (never on a command line); the free fallback is named.
 */
export function chatKeyFix(): Action {
  return {
    argv: ['gbrain', 'providers', 'list'],
    consent: ['credentials', 'paid'],
    actor: 'user',
    why: 'Synthesis needs a chat-model API key, and every synthesized answer is a paid call. Either provider works: Anthropic (ANTHROPIC_API_KEY) or OpenAI (OPENAI_API_KEY). The user adds `NAME=<key>` to the .env file in the gbrain home directory (or exports it for every gbrain process); a key is never passed on a command line. `gbrain providers list` shows what each provider needs. Free fallback meanwhile: recall, search and get_page work without a key, so answer from their results.',
    user_message: 'Synthesized answers need a chat-model API key (Anthropic or OpenAI), and each answer costs a little. Want to add one? Until then I can still answer from your notes directly.',
    verify: { argv: ['gbrain', 'doctor', '--only', 'facts_extraction_health', '--json'] },
    requires_exclusive: false,
  };
}

/** think on a keyless brain: retrieval-only output is by design, not a failure. */
export function keylessThinkNotice(): Notice {
  return {
    code: 'synthesis_keyless',
    kind: 'info',
    why: 'No chat-model key is configured, so think returned the gathered evidence without a synthesized answer (by design on a keyless brain). Answer from the gathered pages yourself (read them with get_page), or ask the user about adding a key.',
    fix: chatKeyFix(),
  };
}

/** GBRA-437: a remote think's `model` was not used; the host's think model answered instead. */
export function modelOverrideIgnoredNotice(reason: 'not_allowed' | 'unusable'): Notice {
  return {
    code: 'model_override_ignored',
    kind: 'info',
    dedupe_key: reason,
    why: reason === 'not_allowed'
      ? 'This brain runs think on its own configured model for remote callers, so the requested model was not used; think ran on the host think model instead (modelUsed names it). Omit model, or ask the brain owner to allow it on the brain host.'
      : 'The requested model is allowed for remote callers on this brain but cannot run there right now, so it was not used; think ran on the host think model instead (modelUsed names it).',
    ...(reason === 'not_allowed' ? {
      fix: {
        argv: ['gbrain', 'config', 'set', 'think.remote_models', '<models>'],
        consent: ['paid'],
        actor: 'host_admin',
        why: 'think.remote_models is a comma-separated list of models remote callers may pick for think; every think answer is a paid call on the host\'s key.',
        user_message: 'This brain answers remote think calls with its own configured model. The owner can allow another model on the brain host with gbrain config set think.remote_models <models>.',
        inputs: [{ name: 'models', how: 'The current think.remote_models value plus the requested model, comma-separated.' }],
        verify: { argv: ['gbrain', 'config', 'get', 'think.remote_models'] },
        requires_exclusive: false,
      },
    } : {}),
  };
}

/** think with save/take over MCP: persistence is local-CLI only, so `saved_slug` is null. */
export function thinkNotSavedNotice(): Notice {
  return {
    code: 'think_not_saved',
    kind: 'info',
    why: 'save/take persist only for the local CLI caller, so this answer was not saved (saved_slug: null). To keep it, save the key facts with remember, or ask the user to run `gbrain think --save` with this question on the brain host.',
  };
}

/** remember without an embedding provider: duplicate detection is exact-match only. */
export function degradedDedupNotice(cfg?: GBrainConfig | null): Notice {
  const fix = cfg ? embeddingsFix(cfg, 'stdio').fix : undefined;
  return {
    code: 'degraded_dedup',
    kind: 'info',
    why: 'No embedding provider is configured, so remember detects only exact duplicates; a near-duplicate phrasing of an existing fact inserts a second fact. Recall first when unsure whether a fact is already saved.',
    ...(fix?.consent.length ? { fix } : {}),
  };
}

/**
 * #11411: remember saved a fact while an active matching or near-identical claim
 * already exists on another entity in the same source. Non-blocking info notice;
 * interpolates fact ids and entity slugs only, never raw fact text.
 */
export function crossEntityDuplicateNotice(opts: {
  sourceId: string;
  savedId: string | number;
  savedEntity: string | null;
  matches: ReadonlyArray<{ id: number; entitySlug: string | null; match: 'exact' | 'near_duplicate'; withdrawalCoversSurvivor?: boolean }>;
}): Notice {
  const first = opts.matches[0]!;
  const formatMatch = (m: { id: number; entitySlug: string | null }) =>
    `fact #${m.id} (${m.entitySlug ?? 'no entity'})`;
  const list = opts.matches.slice(0, 3).map(formatMatch).join(', ');
  const extra = opts.matches.length > 3 ? ` (+${opts.matches.length - 3} more)` : '';
  const savedLabel = opts.savedEntity ?? 'no entity';
  const kindLabel = opts.matches.every(m => m.match === 'exact') ? 'matching' : 'near-identical';
  const unsafeForget = opts.matches.some(m => m.withdrawalCoversSurvivor === true || (m.match === 'exact' && (!m.entitySlug || !opts.savedEntity)));
  const actionHint = unsafeForget
    ? 'Keep both if they belong to separate subjects; do not run forget(id) on this exact match because its withdrawal subject also covers the other copy and would expire both.'
    : 'Keep both if they belong to separate subjects, or retire a duplicate with forget(id) (replaces applies only within the same entity).';
  const dedupeKey = [opts.sourceId, String(opts.savedId), String(first.id)].join('\0');
  return {
    code: 'cross_entity_duplicate',
    kind: 'info',
    dedupe_key: dedupeKey,
    why: `Fact #${opts.savedId} was saved on ${savedLabel}, and an active ${kindLabel} claim already exists on another entity: ${list}${extra}. ${actionHint}`,
  };
}

/**
 * remember saved a fact private by default: its source has no page for the subject, and the caller's own private page
 * about it is in another source. Emitted only for a caller who reads that page itself.
 */
export function privatePageElsewhereNotice(sourceId: string, entitySlug: string, page: { source: string; slug: string }): Notice {
  return {
    code: 'private_page_elsewhere',
    kind: 'info',
    dedupe_key: [sourceId, entitySlug].join('\0'),
    why: `This fact was saved private: ${sourceId} has no page for ${entitySlug}, and the page about it, ${page.slug} in source ${page.source}, is private or limited to some people. `
      + `To keep such facts with that page, call remember with source_id "${page.source}". If the user wants everyone who reads ${sourceId} to see this fact, call remember with visibility "world".`,
  };
}

/** Local CLI remember with visibility private: recall-only, never pushed into agent sessions (#6606). */
export function privateFactNotice(factId?: string | number): Notice {
  const forget = factId !== undefined ? ` (then \`${commandOnThisBrain('forget', String(factId))}\` drops the private copy; replaces cannot change visibility)` : '';
  return {
    code: 'private_fact_not_pushed',
    kind: 'info',
    why: `This fact is private: only local CLI recall reads it. Session hooks push world-visible facts only, so it will not reach a new agent session, and MCP agents cannot recall it. If the user wants their agents to know it without looking it up, ask them before saving it again with visibility world${forget}.`,
  };
}

/**
 * Lane 3 P1: on a brain with no person members an unbound remote credential speaks for the owner, so its profile
 * writes land on the owner's profile, but it reads world facts only. A private profile fact (allergies by default) is
 * then saved and never read back: remember says so once per session (no count), and context_pack {profile: true}
 * names how many of the owner's private profile rows it left out. Private facts stay private; the fix binds the
 * credential to the owner.
 */
export function profilePrivateHiddenNotice(hidden?: number): Notice {
  const what = hidden === undefined
    ? 'This private profile fact is saved on the owner\'s profile, but this credential cannot read it back'
    : `${hidden} private profile fact${hidden === 1 ? ' is' : 's are'} on the owner's profile and left out of this read`;
  return {
    code: 'profile_private_hidden',
    kind: 'info',
    ...(hidden === undefined ? { dedupe_key: 'remember' } : {}),
    why: `${what}: the credential is not bound to the brain owner, so it reads world-visible facts only (allergy facts are private by default). A missing allergy or constraint in its profile does not mean there is none. Tell the user; the owner lets this credential read them by naming an owner member and binding the credential to it.`,
    fix: {
      argv: ['gbrain', 'access', 'owner', 'set', '<member>'],
      inputs: [{ name: 'member', how: 'The brain owner\'s enabled member id; on a brain with no members, add one first with gbrain access member add <id>. Then bind this credential: gbrain auth rescope --token <name> --member <member>.' }],
      consent: [], actor: 'host_admin', requires_exclusive: false, docs: 'docs/guides/profile.md#who-a-profile-belongs-to',
      why: 'Names the brain owner; a credential bound to that member then reads the owner\'s private profile facts.',
    },
  };
}

/**
 * GST-2446: remember saved a fact for an entity that has no page, on a source whose pages are in Git. Once per entity
 * per session. GST-2492: a fact held in Git (on memory/unattributed) needs nothing, so the notice only says where it is
 * and when it moves; a fact in the database alone needs the user's word, so the step asks before creating the page.
 */
export function entityPageMissingNotice(sourceId: string, entitySlug: string, held?: { slug: string; committed: boolean }, formerly?: string | null): Notice {
  const base = { code: 'entity_page_missing', kind: 'info' as const, dedupe_key: `${sourceId}\0${entitySlug}` };
  if (held) return { ...base,
    why: `${held.committed ? 'Saved and committed to Git' : 'Saved in the database only, as its folder keeps its pages out of Git'}; held on ${held.slug} until ${entitySlug} has a page. Say that when you report the save. Nothing needs to run: once the page exists, the next maintenance cycle (gbrain dream) moves the fact into the page's Facts table${held.committed ? ', in its file' : ''}.${formerly ? ` ${formerly} had this name before it was renamed: ask the user whether the fact is about that page, and if so save it again with entity ${formerly}; this copy can stay.` : ''}` };
  if (formerly) return { ...base,
    why: `No page in source ${sourceId} is named ${entitySlug} now, so the fact is stored in the database only: recall returns it under ${entitySlug}, but it is on no page and in no file in Git. ${formerly} had this name before it was renamed. gbrain does not decide whether the fact is about that page; say that when you report the save, and ask the user.`,
    user_message: `The fact is saved, but it is not filed on a page: no page is named ${entitySlug} now. ${formerly} had that name before it was renamed. Is the fact about ${formerly}?`,
    fix: {
      ask_user: true,
      argv: ['gbrain', 'remember', '<fact>', '--entity', formerly],
      mcp: { tool: 'remember', arguments: { fact: '<fact>', entity: formerly } },
      inputs: [{ name: 'fact', how: 'The same fact text you just saved.' }],
      consent: [], actor: 'agent', requires_exclusive: false,
      why: `Saves the fact on ${formerly}. Run it only after the user says the fact is about that page. The first copy can stay: it is in no file.`,
      verify: { argv: ['gbrain', 'get', formerly], mcp: { tool: 'get_page', arguments: { slug: formerly } } },
    } };
  const userMessage = `The fact is saved in the database only: ${entitySlug} has no page, so it is in no file in Git. Should I create a page for ${entitySlug}?`;
  return { ...base,
    why: `Entity ${entitySlug} has no page in source ${sourceId}, so a fact saved for it is stored in the database only: recall returns it, but it is on no page and in no file in Git. Say that when you report the save, and ask the user whether to create the page; once it exists, gbrain doctor lists the facts saved for ${entitySlug} that are not on it, and gbrain repair facts-rehome moves them there after the user agrees.`,
    user_message: userMessage,
    fix: {
      ask_user: true,
      argv: ['gbrain', 'put', entitySlug],
      mcp: { tool: 'put_page', arguments: { slug: entitySlug, content: '<content>' } },
      inputs: [{ name: 'content', how: `The page as Markdown: frontmatter with type and title, then what is known about ${entitySlug}. On the CLI, pass it on stdin.` }],
      consent: [], actor: 'agent', requires_exclusive: false,
      why: `Creates the page ${entitySlug}, so its facts have a file. Run it only after the user agrees.`,
      verify: { argv: ['gbrain', 'get', entitySlug], mcp: { tool: 'get_page', arguments: { slug: entitySlug } } },
    },
  };
}

// ── dispatch producer ──────────────────────────────────────────────────────

/** think's warning when the brain opted out of embedding and the question was never embedded. */
export const QUESTION_EMBED_OPTED_OUT = 'QUESTION_EMBED_SKIPPED_EMBEDDING_DISABLED';
/** recall's `search_degraded` when the brain opted out of embedding. */
export const RECALL_KEYWORD_ONLY_OPTED_OUT = 'keyword_only_embedding_disabled';
const VECTOR_FALLBACK_WARNINGS: ReadonlySet<string> = new Set(['QUESTION_EMBED_FAILED', QUESTION_EMBED_OPTED_OUT]);

/** recall's `facts_degraded.reason` (question ranking without the cosine arm), when present. */
function factsDegradedReason(r: Record<string, unknown>): string | undefined {
  const reason = (r.facts_degraded as { reason?: unknown } | undefined)?.reason;
  return typeof reason === 'string' ? reason : undefined;
}

/** Did this call run keyword-only because the brain opted out of embedding (not a missing or failing provider)? */
export function embeddingOptedOutFor(op: string, result: unknown, meta: Record<string, unknown>): boolean {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  if (op === 'search' || op === 'query' || op === 'find_experts') {
    const retrieval = meta.retrieval as { degraded?: Array<{ stage?: string; reason?: string }> } | undefined;
    return (retrieval?.degraded ?? []).some(d => d.reason === 'embedding_disabled');
  }
  if (op === 'recall') return r.search_degraded === RECALL_KEYWORD_ONLY_OPTED_OUT || factsDegradedReason(r) === RECALL_KEYWORD_ONLY_OPTED_OUT;
  if (op === 'think') return Array.isArray(r.warnings) && r.warnings.includes(QUESTION_EMBED_OPTED_OUT);
  return false;
}

/** Recall-affecting stages of one successful call, from its result and the handler-emitted `retrieval` meta. */
export function recallStagesFor(op: string, result: unknown, meta: Record<string, unknown>, cfg?: GBrainConfig | null): string[] {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const retrievalStages = ((meta.retrieval as { degraded?: Array<{ stage?: string; reason?: string }> } | undefined)?.degraded ?? [])
    .filter(affectsRecall).map(d => d.stage as string);
  if (op === 'search' || op === 'query' || op === 'find_experts') return retrievalStages;
  if (op === 'recall') {
    const facts = factsDegradedReason(r);
    return [...new Set([
      ...(typeof r.search_degraded === 'string' ? ['keyword_only_no_embedding_provider'] : []),
      ...(facts ? [facts === RECALL_KEYWORD_ONLY_OPTED_OUT ? 'keyword_only_no_embedding_provider' : facts] : []),
      // GBRA-200: the page arm's own stages (an embed timeout, a failed arm, the keyword rank bound).
      ...retrievalStages.filter(s => typeof r.search_degraded !== 'string' || s !== 'embed_unavailable'),
    ])];
  }
  if (op === 'context_pack') return typeof r.degraded_reason === 'string' ? [r.degraded_reason] : [];
  if (op === 'think') {
    const warned = Array.isArray(r.warnings) && r.warnings.some(w => VECTOR_FALLBACK_WARNINGS.has(String(w)));
    const keyless = !!cfg && configReadiness(cfg, { transport: 'stdio' }).entries.some(e => e.capability === 'embeddings' && e.state !== 'ok' && e.state !== 'not_applicable');
    return warned || keyless ? ['embed_unavailable'] : [];
  }
  return [];
}

/**
 * Ops whose keyword-only run on a brain that turned embeddings off on purpose is not degraded (degraded-stamp.ts
 * stamps nothing for it either): their notice leaves out the keyword-only stage and the keyword arm finding nothing
 * (`keyword_zero`, a true negative there), so a call with no other stage gets no `degraded_recall`. `_meta.retrieval`
 * and recall's `search_degraded` still record that the search was keyword-only.
 */
const KEYWORD_ONLY_BY_CHOICE_OPS: ReadonlySet<string> = new Set(['search', 'query', 'find_experts', 'recall']);
const KEYWORD_ONLY_STAGES: ReadonlySet<string> = new Set(['embed_unavailable', 'keyword_only_no_embedding_provider', 'keyword_zero']);

/**
 * The MCP dispatch producer (one call per successful tool call): the
 * `degraded_recall` notice on search/query/recall/think/context_pack and
 * `source_binding_narrowed` on an empty bound stdio read. Never throws.
 */
export function recallInteropNotices(
  op: string, result: unknown, meta: Record<string, unknown>, params: Record<string, unknown>,
  opts: { config?: GBrainConfig | null; transport: 'stdio' | 'http' | 'cli'; binding?: ExplicitReadBinding; rerankDegradedCalls?: number },
): Notice[] {
  try {
    const out: Notice[] = [];
    const entries = (meta.retrieval as { degraded?: Array<{ stage?: string; reason?: string }> } | undefined)?.degraded ?? [];
    const optedOut = embeddingOptedOutFor(op, result, meta);
    const keywordOnlyByChoice = optedOut && KEYWORD_ONLY_BY_CHOICE_OPS.has(op);
    const stages = recallStagesFor(op, result, meta, opts.config)
      .filter(stage => !(keywordOnlyByChoice && KEYWORD_ONLY_STAGES.has(stage)))
      .map(stage => entries.find(d => d.stage === stage) ?? stage);
    const { _meta: _ignored, ...args } = params;
    const coverage = (meta.retrieval as { coverage?: RetrievalCoverage } | undefined)?.coverage;
    const degraded = degradedRecallNotice(stages, { ...opts, optedOut, retry: { op, args }, coverage });
    if (degraded) out.push(degraded);
    const narrowed = opts.transport === 'stdio' ? sourceBindingNarrowedNotice(op, params, result, opts.binding) : null;
    if (narrowed) out.push(narrowed);
    return out;
  } catch {
    return [];
  }
}

// ── local transcripts behind a CLI-only reader (F5 follow-up) ─────────────

/** Read ops whose answers can wrongly read as "no transcripts" when the transcript reader is not callable here. */
const TRANSCRIPT_HINT_OPS: ReadonlySet<string> = new Set(['search', 'query', 'recall', 'context_pack', 'list_pages']);

/** A request about the user's own recent activity (sessions, conversations, promises, this week...). */
const PERSONAL_ACTIVITY_RE = /\b(transcripts?|sessions?|conversations?|chats?|promis\w*|said|told|discuss\w*|talked|coding|this week|last week|yesterday|today|recent(ly)?|worked on)\b/i;

/**
 * Whether a successful read on a connection that cannot call
 * `get_recent_transcripts` should be told that local transcripts exist:
 * list_pages when it came back empty; search/query/recall/context_pack when
 * the request is about the user's own activity or came back empty.
 */
export function wantsTranscriptHint(op: string, params: Record<string, unknown>, result: unknown): boolean {
  if (!TRANSCRIPT_HINT_OPS.has(op)) return false;
  const empty = emptyRead(op === 'context_pack' ? 'recall' : op, result);
  if (op === 'list_pages') return empty;
  const text = ['query', 'question', 'topic', 'task', 'q'].map(k => params[k]).filter(v => typeof v === 'string').join(' ');
  return empty || PERSONAL_ACTIVITY_RE.test(text);
}

/**
 * `local_transcripts`: the brain host keeps raw session transcripts that
 * pages and search do not cover, and this connection cannot call their
 * reader. Names where they are (stdio only: the owner's own pipe; HTTP never
 * learns host paths) and the CLI read, so "no transcripts" is never the answer.
 * Read-only pointer: no trust is widened (the tool stays uncallable here).
 */
export function localTranscriptsNotice(presence: { dirs: string[]; count: number }): Notice | null {
  if (presence.count === 0) return null;
  const where = presence.dirs.length ? ` in ${presence.dirs.join(', ')}` : '';
  return {
    code: 'local_transcripts',
    kind: 'info',
    why: `This brain host keeps ${presence.count} recent session transcript file(s)${where} (from the last 7 days). They are raw host files, not pages, so search, query, recall and list_pages never return them, and get_recent_transcripts is not callable on this connection. `
      + 'Read them with the command in fix (from a shell on this machine; otherwise ask the user to run it), or read those .txt files directly if you have a shell here. Never answer "no transcripts" or "no notes" from a page search alone.',
    fix: localTranscriptsFix(),
    user_message: 'Your recent session transcripts are on this machine but not in the searchable pages. I can read them with `gbrain transcripts recent --json`; want me to, or can you run it and share the output?',
  };
}

// ── content a hidden tool serves (D2) ─────────────────────────────────────

/**
 * `hidden_tool_content`: this result left out takes (page reads, search and
 * query never show the takes table to an agent-facing reader) that a tool
 * outside this connection's tool list serves. The fix is the hidden-tool
 * route's next step (`hiddenToolNext`); a connection with none gets the
 * reason alone. Counts and the result's own slugs only, never take text.
 */
export function hiddenTakesNotice(hidden: { pages: string[]; count: number }, route: 'callable' | 'widen' | 'host', fix: Action | null): Notice {
  const n = hidden.count >= 100 ? '100+' : String(hidden.count);
  const pages = hidden.pages.length === 1 ? hidden.pages[0] : `${hidden.pages.slice(0, -1).join(', ')} and ${hidden.pages[hidden.pages.length - 1]}`;
  const reach = route === 'callable' ? 'takes_list lists them: call it as fix shows.'
    : route === 'widen' ? 'One request_tools call makes takes_list available here, as fix shows.'
      : fix ? 'This connection cannot list them; fix says who can change that.' : 'This connection cannot list them, and only the brain owner can change that.';
  return {
    code: 'hidden_tool_content',
    kind: 'info',
    why: `This result leaves out ${n} take${n === '1' ? '' : 's'} (attributed claims such as forecasts, estimates and bets) on ${pages}: page reads and search never include the takes table, so their absence here does not mean the brain has none. ${reach}`,
    ...(fix ? { fix } : {}),
  };
}

// ── CLI emission for commands without a result document (F7) ──────────────

/**
 * Write notices from a CLI command's human path: a terminal gets readable
 * stderr lines, a non-interactive caller (an agent) gets `[AGENT]` blocks on
 * stdout, and a `--json` invocation keeps stdout for its document (stderr).
 * Never throws.
 */
export function writeCliNotices(notices: readonly Notice[], opts: { tty?: boolean } = {}): void {
  try {
    if (notices.length === 0) return;
    const rendered = notices.map(n => renderNotice(n, cliRenderContext()));
    const args = process.argv.slice(2);
    const end = args.indexOf('--');
    const json = (end < 0 ? args : args.slice(0, end)).some(a => a === '--json' || a === '--json=true');
    const tty = opts.tty ?? isHumanTerminal({ streamIsTTY: (json ? process.stderr.isTTY : process.stdout.isTTY) === true });
    const out = renderCliNotices(rendered, { json: false, tty, stdoutIsData: json });
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
  } catch { /* coaching never breaks a command */ }
}
