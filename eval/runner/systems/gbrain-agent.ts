/**
 * The gbrain agent (SOTA loop decision D2a & BEAM-10M A1): gbrain's own retrieval tools — query, search, get_page
 * and recall — in the file agent's Cat 40 loop. The two agents share one answer path (file-agent.ts answerWithArm):
 * the turn cap (40), the effort, the output limits, prose `submit_answer`, whole tool results, receipts, outcomes and
 * the opened-source evidence. They differ only in their tools and the system prompt that names them; AGENT_ARM_PARITY
 * states the shared settings and test/eval/gbrain-agent.test.ts checks them against both systems' requests.
 *
 *   tools    gbrain's own MCP tool list and dispatch, in process, through the neutral adapter (mcp-tools.ts):
 *            tools/list is `buildToolDefs` over the build's OPERATION_MANIFEST, the mapper `gbrain serve` lists its
 *            tools with, for the four tools; tools/call is `dispatchToolCall` with the options serve's stdio transport
 *            passes for a brain with one source (remote and untrusted, interactive admission, the stdio frame cap, takes
 *            holders `world`), its allow-set the four tools, so gbrain refuses any other name before resolving it.
 *            When `f6` is enabled, `query` calls that omit `token_budget` default to `defaultQueryTokenBudget`
 *            (5,500) so gbrain's `search.query_facts_block` activates while still honoring any explicit `token_budget`
 *            the model passes.
 *   proxy    when `providerProxy` is set, every provider call — the Cat 40 reader loop and gbrain's own embeddings,
 *            reranker, query expansion and F6 conversation fact extraction — routes through the active metering-proxy
 *            slot with sanitized dummy credentials and fails closed if any URL would escape the proxy origin/prefix.
 *            Without a proxy, in-process calls pass through this process's paid-request guard (budget-ledger.ts).
 *   ingest   the gbrain-shootout recipe (systems/gbrain.ts): one conversation page per session (slug `chat/<id>`,
 *            dated with the ISO event time), imported with gbrain's importFromContent, which writes the page, its
 *            chunks and their vectors before it returns. When `f6` is enabled (`GBRAIN_F6=1`), the brain sets
 *            `facts.default_visibility = 'world'` and `finishIngest` runs gbrain's `runExtractConversationFactsCore`
 *            (under `extractCapUsd`) and `safe-chunks` repair so saved conversation facts are queryable through
 *            both `query`'s facts block and `recall`. One on-disk PGLite brain per namespace under the work
 *            directory, one open at a time.
 *   defaults the build's own: its default embedding model and dimensions, its default search mode and reranker, and no
 *            harness search pins (HELD_GBRAIN_DEFAULTS are not applied). At the pinned build `query` expands in no
 *            search mode unless the caller passes `expand`, and that argument stays the model's to set, as it is for
 *            any MCP client (AGENT_ARM_PARITY.query_expansion).
 *   keyless  `embed: 'hash'`: hash vectors in place of the embedding provider and the reranker off, so gbrain reaches
 *            no embedding/rerank provider; for tests and smokes only.
 *   evidence `opened_source_ids`: the sessions whose page the agent read with a successful get_page, mapped back
 *            evaluator-side. Pages seen only in query, search or recall results are not counted, as the file agent
 *            counts read_file and not grep.
 *
 * gbrain loads from the build under test (gbrain-under-test.ts: `--gbrain` or GBRAIN_UNDER_TEST, else the pinned
 * dependency).
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { AgentRun, Arm, ScriptedModel, ToolCallEvent, ToolSpec } from '../cat40/loop.ts';
import { gbrainSpecFrom, importGbrain, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { renderSessionPage } from '../memory-qa/corpus.ts';
import { hashEmbed } from '../memory-qa/run-systems.ts';
import { FRONTIER_READERS } from './baselines.ts';
import { AttemptReceipts, answerWithArm, FILE_AGENT_EFFORT, FILE_AGENT_MAX_TURNS, PROSE_ANSWER_TOOL, proxiedFetch, type AgentAnswer, type AnswerOptions, type AnsweringSystem, type BlmSubmission, type DeliveryEvent } from './file-agent.ts';
import { slugOf } from './gbrain.ts';
import { mcpToolArm, type McpTool, type McpToolResult } from './mcp-tools.ts';
import { SystemError, type CapabilityRecord, type DeleteResult, type FinishResult, type IngestResult, type PublicQuestion, type RetrieveResult, type SessionInput } from './types.ts';

export const GBRAIN_AGENT_TOOLS = ['query', 'search', 'get_page'] as const;
export const GBRAIN_AGENT_F6_TOOLS = ['query', 'search', 'get_page', 'recall'] as const;

/** Default `token_budget` supplied to `query` on F6 brains when the model omits it so `search.query_facts_block` activates. */
export const GBRAIN_DEFAULT_QUERY_TOKEN_BUDGET = 5500;

export const GBRAIN_AGENT_SYSTEM = 'You answer a question about your past conversations with a user. Every past conversation session is a page in a gbrain knowledge base, with a slug of the form chat/<id>. Each page has frontmatter holding the session\'s date and time, followed by the turns, one per paragraph, as "**speaker:** text". Use query, search and get_page to find and read the sessions that answer the question, then call submit_answer with your answer. You cannot change the pages.';

export const GBRAIN_AGENT_F6_SYSTEM = 'You answer a question about your past conversations with a user. Every past conversation session is a page in a gbrain knowledge base, with a slug of the form chat/<id>. Each page has frontmatter holding the session\'s date and time, followed by the turns, one per paragraph, as "**Speaker** (YYYY-MM-DD h:mm AM): text". Use query, search, recall and get_page to find and read the sessions and facts that answer the question, then call submit_answer with your answer. You cannot change the pages.';

/**
 * What the gbrain agent shares with the file agent, and what differs. Output limits are the Cat 40 loop's defaults,
 * which neither agent overrides; the readers are the SOTA loop's frontier set plus particle-1.
 */
export const AGENT_ARM_PARITY = {
  loop: 'eval/runner/cat40/loop.ts runAgent, through file-agent.ts answerWithArm',
  max_turns: FILE_AGENT_MAX_TURNS,
  effort: FILE_AGENT_EFFORT,
  max_tool_chars: null,
  output_tokens: { anthropic: 8192, openai: 16_000, gemini: 16_000, particle: 16_000 },
  submit_tool: PROSE_ANSWER_TOOL.name,
  user_turn: 'Current Date: <query time>\nQuestion: <question>',
  readers: [...FRONTIER_READERS, 'particle:particle-1'],
  receipts: { 'baseline-file-agent': 'q1-file-agent', 'gbrain-defaults': 'q1-gbrain-agent' },
  evidence: { 'baseline-file-agent': 'read_file', 'gbrain-defaults': 'get_page' },
  tools: { 'baseline-file-agent': ['list_dir', 'grep', 'read_file'], 'gbrain-defaults': [...GBRAIN_AGENT_TOOLS] },
  query_expansion: 'gbrain\'s default: query expands in no search mode unless the call passes expand, which the model may do; search never expands',
} as const;

/** Keyless mode only: no reranker, since hash vectors stand in for the provider (the keyless convention of budgeted-delivery/c8k-product.ts). */
const KEYLESS_SETTINGS: Readonly<Record<string, string>> = Object.freeze({ 'search.reranker.enabled': 'false' });
export const F6_POSTURE: Readonly<Record<string, string>> = Object.freeze({ 'facts.default_visibility': 'world' });
/** Explicit F6 posture pinning the conversation fact extractor model for reproducible Track B runs. */
export const BLM_F6_POSTURE: Readonly<Record<string, string>> = Object.freeze({
  'facts.default_visibility': 'world',
  'facts.extraction_model': 'anthropic:claude-haiku-5-5',
});
const TRANSCRIPT_ANCHOR_RE = /^\*\*.+?\*\*\s*\(/;
const TRANSCRIPT_DATE_HEADING_RE = /^#{1,3}\s+\d{4}-\d{2}-\d{2}/;

function formatAnchorUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const h24 = d.getUTCHours();
  const h12 = h24 % 12 || 12;
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${mo}-${da} ${h12}:${mi} ${h24 >= 12 ? 'PM' : 'AM'}`;
}

/**
 * Renders a session in gbrain's native `imessage-slack` transcript format (`**Speaker** (YYYY-MM-DD h:mm AM): text`),
 * matching `eval/systems/gbrain-defaults/shim.py`. Inline-dated anchors enable `score_continuations_as_body` in
 * gbrain's conversation parser so long multi-line assistant turns never fall below `bold-name-no-time`'s 5% floor.
 */
export function renderConversationTranscript(s: SessionInput, eventTime: string | null): string {
  const parsed = eventTime ? new Date(eventTime) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) {
    return renderSessionPage({ id: s.source_id, date: eventTime ?? undefined, turns: s.turns.map(t => ({ speaker: t.speaker, content: t.content })) }, { as: 'conversation' });
  }
  const stamp = formatAnchorUtc(parsed);
  const isoDate = parsed.toISOString().slice(0, 10);
  const blocks = s.turns.map(t => {
    const cleanSpeaker = String(t.speaker ?? '').replace(/[*():\n]/g, ' ').trim() || (t.role === 'user' ? 'User' : 'Assistant');
    const escaped = String(t.content).split('\n').map(ln => (TRANSCRIPT_ANCHOR_RE.test(ln) || TRANSCRIPT_DATE_HEADING_RE.test(ln)) ? `\\${ln}` : ln);
    const [head = '', ...rest] = escaped;
    return [`**${cleanSpeaker}** (${stamp}): ${head}`, ...rest].join('\n');
  });
  return ['---', 'type: conversation', `title: Conversation ${stamp}`, `date: ${isoDate}`, '---', '', blocks.join('\n\n') + '\n'].join('\n');
}
const F6_DEFAULT_EXTRACT_PASSES = 3;
const SAFETY_FILTER_REASONS = new Set(['content_filter', 'refusal']);
const FAILED_PAGE_REASON = /extraction failed \(([a-z_]+)\)/;
const DECLINED_EVERY_WINDOW = /declined every window:([^;]*)/;
const BUDGET_FAILURE_RE = /\bBudgetExceeded(?:Error)?\b|\blease exhausted\b|\bover its \$[\d.]+ budget\b|\bHTTP\s*402\b|\bstatus\s*402\b|\bbudget(?:_| )?(?:cap|exceeded|exhausted|refused|not_run)\b/i;
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'proxy-authorization'];
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };

interface ExtractPassResult {
  status?: string;
  budget_exhausted?: boolean;
  spent_usd?: number;
  pages_processed?: number;
  segments_processed?: number;
  facts_extracted?: number;
  facts_inserted?: number;
  pages_failed?: number;
  pages_pending?: number;
  pages_blocked?: number;
  pages_detection_ambiguous?: number;
  pages_skipped_too_large?: number;
  pages_skipped_unparsed?: number;
  pages_lock_skipped?: number;
  budget_reason?: string;
  budget_model?: string;
  no_pricing_models?: string[];
  failed_pages?: Array<{ slug?: string; error?: string }>;
  declined_windows?: Array<{ slug?: string; start?: number; end?: number; reason?: string }>;
  unparsed_pages?: Array<{ slug?: string; cause?: string }>;
}

interface RepairRunResult {
  affected?: number;
  applied?: number;
  failed?: unknown[];
  complete?: boolean;
  stopped?: unknown;
}

interface GbrainAgentModules {
  PGLiteEngine: new () => any;
  configureGateway: (c: Record<string, unknown>) => void;
  setEmbedTransport: (fn: unknown) => void;
  importFromContent: (e: unknown, slug: string, content: string, o?: Record<string, unknown>) => Promise<{ embedding_deferred?: boolean }>;
  dispatchToolCall: (e: unknown, name: string, params: Record<string, unknown>, opts: Record<string, unknown>) => Promise<McpToolResult>;
  runExtractConversationFactsCore: (e: unknown, opts: Record<string, unknown>) => Promise<ExtractPassResult>;
  extractRunStatus: (r: ExtractPassResult) => string;
  resolveRepairScope: (e: unknown, source?: string) => Promise<unknown>;
  runRepair: (ctx: unknown, handler: unknown, scope: unknown, opts: Record<string, unknown>) => Promise<RepairRunResult>;
  safeChunksRepair: unknown;
  tools: McpTool[];
  frameBytes: number;
  embedding: { model: string; dimensions: number };
  gut: GbrainUnderTest;
}

/** Verifies `candidate` resolves strictly inside `proxy` (same origin and path prefix, no credentials); throws fail-closed without echoing raw URLs or /_t/<token> paths. */
export function assertUnderProxy(candidate: string, proxy: string, label = 'URL'): string {
  let target: URL, root: URL;
  try { target = new URL(candidate); } catch { throw new SystemError('invalid_request', `${label} is not a valid URL under the metering proxy`); }
  try { root = new URL(proxy); } catch { throw new SystemError('invalid_request', 'metering proxy URL is invalid'); }
  if (target.username || target.password) {
    throw new SystemError('invalid_request', `${label} must not carry URL credentials under the metering proxy`);
  }
  const rootPath = root.pathname.replace(/\/+$/, '');
  const pathOk = rootPath === '' ? target.pathname.startsWith('/') : (target.pathname === rootPath || target.pathname.startsWith(`${rootPath}/`));
  if (target.origin !== root.origin) {
    throw new SystemError('invalid_request', `${label} origin does not match the metering proxy`);
  }
  if (!pathOk) {
    throw new SystemError('invalid_request', `${label} path escapes the metering proxy prefix`);
  }
  return candidate.replace(/\/+$/, '');
}

/**
 * Proxy-contained fetch for the Cat 40 reader loop: routes provider URLs to the active metering-proxy slot, refuses any
 * request that would leave `proxy`, and scrubs credential headers to the proxy token so real keys never leave the slot.
 */
export function containedProxiedFetch(proxy: string, env: Record<string, string | undefined> = process.env, base?: typeof fetch): typeof fetch {
  const cleanProxy = proxy.replace(/\/+$/, '');
  const token = env.SHOOTOUT_CELL_TOKEN || 'dummy-key-the-proxy-replaces';
  const resolveSlotUrl = (key: string, suffix: string) => {
    const cur = env[key]?.trim();
    return cur ? assertUnderProxy(cur, cleanProxy, key) : `${cleanProxy}/agent/${suffix}`;
  };
  const slotEnv: Record<string, string | undefined> = {
    OPENAI_BASE_URL: resolveSlotUrl('OPENAI_BASE_URL', 'openai/v1'),
    ANTHROPIC_BASE_URL: resolveSlotUrl('ANTHROPIC_BASE_URL', 'anthropic'),
    VOYAGE_BASE_URL: resolveSlotUrl('VOYAGE_BASE_URL', 'voyage/v1'),
    PARTICLE_BASE_URL: resolveSlotUrl('PARTICLE_BASE_URL', 'particle/v1'),
    GEMINI_OPENAI_BASE_URL: resolveSlotUrl('GEMINI_OPENAI_BASE_URL', 'gemini/v1beta/openai'),
  };
  return proxiedFetch(slotEnv, ((input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = String(input instanceof Request ? input.url : input);
    assertUnderProxy(rawUrl, cleanProxy, 'provider request');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const hadAnthropicKey = headers.has('x-api-key');
    const hadAuth = headers.has('authorization');
    const hadGoogKey = headers.has('x-goog-api-key');
    for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    if (hadAnthropicKey) headers.set('x-api-key', token);
    if (hadAuth) headers.set('authorization', `Bearer ${token}`);
    if (hadGoogKey) headers.set('x-goog-api-key', token);
    return (base ?? globalThis.fetch)(rawUrl, { ...init, headers });
  }) as typeof fetch);
}

function extractionProblems(run: ExtractPassResult): string[] {
  const out: string[] = [];
  if (run.budget_exhausted) out.push(`extraction stopped on its cap (${run.spent_usd ?? 0} spent)`);
  if (run.status !== 'ok') out.push(`extraction status ${JSON.stringify(run.status)}`);
  const countKeys = ['pages_failed', 'pages_pending', 'pages_blocked', 'pages_detection_ambiguous', 'pages_skipped_too_large', 'pages_skipped_unparsed', 'pages_lock_skipped'] as const;
  for (const key of countKeys) {
    const n = Number(run[key] ?? 0);
    if (n) out.push(`${key}=${n}`);
  }
  if (run.no_pricing_models?.length) out.push(`unpriced extraction models ${JSON.stringify(run.no_pricing_models)}`);
  if (run.budget_reason === 'no_pricing') out.push(`unpriced extraction model ${run.budget_model ?? 'unknown'}`);
  for (const p of run.failed_pages ?? []) out.push(`failed ${p.slug}: ${p.error}`);
  for (const w of run.declined_windows ?? []) out.push(`declined ${w.slug} ${w.start}..${w.end} (${w.reason})`);
  for (const p of run.unparsed_pages ?? []) out.push(`unparsed ${p.slug}: ${p.cause}`);
  return out;
}

/**
 * The reason a failed F6 page names: `extraction failed (<reason>)`, or, since GST-3251, a page whose every window the
 * model declined (`declined every window: <start>..<end> (refusal), ...`), which counts as a safety stop only when every
 * declined span was a refusal or a content filter.
 */
export function failedPageReason(error: string): string {
  const m = FAILED_PAGE_REASON.exec(error);
  if (m) return m[1]!;
  const declined = DECLINED_EVERY_WINDOW.exec(error);
  if (!declined) return 'other';
  const spans = [...declined[1]!.matchAll(/\(([a-z_]+)\)/g)].map(s => s[1]!);
  if (spans.length === 0 || !spans.every(s => SAFETY_FILTER_REASONS.has(s))) return 'other';
  return spans.includes('refusal') ? 'refusal' : 'content_filter';
}

function failedPageReasons(run: ExtractPassResult): Record<string, number> {
  const out: Record<string, number> = {};
  for (const page of run.failed_pages ?? []) {
    const reason = failedPageReason(String(page.error ?? ''));
    out[reason] = (out[reason] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function recordableProblems(run: ExtractPassResult, retry: boolean): string[] {
  const out: string[] = [];
  const unparsed = Number(run.pages_skipped_unparsed ?? 0);
  if (unparsed) {
    out.push(`pages_skipped_unparsed=${unparsed}`);
    for (const p of run.unparsed_pages ?? []) out.push(`unparsed ${p.slug}: ${p.cause}`);
  }
  const failed = Number(run.pages_failed ?? 0);
  const reasons = Object.keys(failedPageReasons(run));
  if (failed && (run.failed_pages?.length ?? 0) === failed && reasons.length > 0 && reasons.every(r => SAFETY_FILTER_REASONS.has(r))) {
    out.push(`pages_failed=${failed}`);
    for (const p of run.failed_pages ?? []) out.push(`failed ${p.slug}: ${p.error}`);
    if (run.status === 'partial' || (run.status === 'failed' && retry)) out.push(`extraction status ${JSON.stringify(run.status)}`);
  }
  for (const w of run.declined_windows ?? []) {
    if (SAFETY_FILTER_REASONS.has(String(w.reason))) out.push(`declined ${w.slug} ${w.start}..${w.end} (${w.reason})`);
  }
  return out;
}

export interface GbrainAgentOptions {
  /** Where namespace brains are written; default a fresh directory under the OS temp dir. */
  workDir?: string;
  /** `hash`: keyless vectors and no reranker; default the build's own embedding provider. */
  embed?: 'hash' | 'real';
  /** The gbrain build; default the one `--gbrain` or GBRAIN_UNDER_TEST names, else the pinned dependency. */
  gbrain?: GbrainUnderTest;
  maxTurns?: number;
  fetchImpl?: typeof fetch;
  /** Keyless mode: a scripted model per question replaces the provider. */
  scripted?: (q: PublicQuestion) => ScriptedModel;
  /** Reasoning effort on every loop call (default FILE_AGENT_EFFORT). */
  effort?: string;
  /** Metering proxy origin (`http://127.0.0.1:<port>`); routes every loop and gbrain provider call through the proxy and fails closed otherwise. */
  providerProxy?: string | null;
  /** Enable GBRAIN_F6=1 conversation fact extraction and `facts.default_visibility = 'world'`. */
  f6?: boolean;
  /** Runaway dollar cap for F6 conversation fact extraction (`GBRAIN_F6_EXTRACT_CAP_USD`). */
  extractCapUsd?: number;
  /** Default `token_budget` supplied to `query` calls that omit it (defaults to 5500 when `f6` is on, null otherwise). */
  defaultQueryTokenBudget?: number | null;
  /** Maximum resumable passes for F6 extraction when a pass ends `partial` (default 3). */
  extractPasses?: number;
  /** Record safety-filter stops and unparsed pages instead of failing the F6 build (`GBRAIN_F6_BUILD_PROBLEMS=record`). */
  recordF6Problems?: boolean;
  /** Optional deterministic per-segment fact extractor for keyless tests (passed to `runExtractConversationFactsCore`). */
  extractor?: (input: unknown) => Promise<unknown[]>;
  /** Environment source for proxy slot URLs and dummy tokens (default `process.env`). */
  env?: Record<string, string | undefined>;
  /** Opt-in tool allowlist override (defaults to GBRAIN_AGENT_F6_TOOLS when f6=true, else GBRAIN_AGENT_TOOLS). */
  tools?: readonly string[];
  /** Opt-in system prompt override. */
  systemPrompt?: string;
  /** Opt-in F6 posture settings merged onto F6_POSTURE when f6=true (for example BLM_F6_POSTURE). */
  f6Posture?: Readonly<Record<string, string>>;
  /** Opt-in custom conversation page renderer (defaults to renderConversationTranscript / renderSessionPage). */
  renderPage?: (s: SessionInput, eventTime: string | null) => string;
  /** Opt-in submit_answer tool override forwarded to answerWithArm. */
  submitTool?: ToolSpec;
  /** Opt-in structured submission extractor forwarded to answerWithArm. */
  structuredResult?: (run: AgentRun) => BlmSubmission | undefined;
  /** Opt-in wrapper around the MCP tool arm (for example normalized evidence metering and entity-views logging). */
  wrapArm?: (arm: Arm, slugs: ReadonlyMap<string, string>, q: PublicQuestion) => { arm: Arm; deliveryTrace?: (run: AgentRun) => DeliveryEvent[]; onToolEvent?: (ev: ToolCallEvent) => void };
  /** Opt-in output token limit override forwarded to answerWithArm. */
  maxOutputTokens?: number;
  /** Opt-in shared prefix string for cross-question prompt caching. */
  promptCachePrefix?: string;
  /** Opt-in symmetric wrap-up turn after maxTurns. */
  wrapUpTurn?: boolean;
  /** Opt-in custom user message builder. */
  userText?: (q: PublicQuestion) => string;
}

export class GbrainAgentSystem implements AnsweringSystem {
  readonly name = 'gbrain-agent';
  /** Every provider attempt's receipt, one per line. */
  readonly receiptsPath: string;
  private workDir: string;
  private receipts: AttemptReceipts;
  private mods: Promise<GbrainAgentModules> | null = null;
  /** Per namespace: page slug to the ingested source id. */
  private sources = new Map<string, Map<string, string>>();
  private open: { ns: string; engine: Promise<any> } | null = null;
  private gatewaySig: string | null = null;
  private f6Builds = new Map<string, { pages_sha256: string; record: Record<string, unknown> }>();
  /** Namespaces materialized from a verified read-only brain snapshot; mutating ops fail closed. */
  private readOnlySnapshots = new Set<string>();

  constructor(private opts: GbrainAgentOptions = {}) {
    this.workDir = opts.workDir ?? mkdtempSync(join(tmpdir(), 'gbrain-agent-'));
    this.receiptsPath = join(this.workDir, 'receipts.ndjson');
    this.receipts = new AttemptReceipts(this.receiptsPath, 'q1-gbrain-agent');
  }

  private get f6(): boolean { return this.opts.f6 === true; }
  private get activeTools(): readonly string[] { return this.opts.tools ?? (this.f6 ? GBRAIN_AGENT_F6_TOOLS : GBRAIN_AGENT_TOOLS); }
  private get activeSystemPrompt(): string { return this.opts.systemPrompt ?? (this.f6 ? GBRAIN_AGENT_F6_SYSTEM : GBRAIN_AGENT_SYSTEM); }
  private get activeF6Posture(): Record<string, string> { return { ...F6_POSTURE, ...(this.opts.f6Posture ?? {}) }; }
  private get providerProxy(): string | null { return this.opts.providerProxy ? this.opts.providerProxy.replace(/\/+$/, '') : null; }
  private get defaultQueryTokenBudget(): number | null {
    if (this.opts.defaultQueryTokenBudget !== undefined) return this.opts.defaultQueryTokenBudget;
    return this.f6 ? GBRAIN_DEFAULT_QUERY_TOKEN_BUDGET : null;
  }
  private envSource(): Record<string, string | undefined> { return this.opts.env ?? process.env; }

  private modules(): Promise<GbrainAgentModules> {
    return this.mods ??= (async () => {
      const gut = this.opts.gbrain ?? resolveGbrainUnderTest(gbrainSpecFrom(process.argv));
      const load = <T>(rel: string) => importGbrain<T>(gut, rel);
      const [defaults, gateway, pg, imp, disp, extractMod, repairCore, safeChunks, defs, manifest, srv] = await Promise.all([
        load<{ DEFAULT_EMBEDDING_MODEL: string; DEFAULT_EMBEDDING_DIMENSIONS: number }>('src/core/ai/defaults.ts'),
        load<{ configureGateway: (c: Record<string, unknown>) => void; __setEmbedTransportForTests: (fn: unknown) => void }>('src/core/ai/gateway.ts'),
        load<{ PGLiteEngine: GbrainAgentModules['PGLiteEngine'] }>('src/core/pglite-engine.ts'),
        load<{ importFromContent: GbrainAgentModules['importFromContent'] }>('src/core/import-file.ts'),
        load<{ dispatchToolCall: GbrainAgentModules['dispatchToolCall'] }>('src/mcp/dispatch.ts'),
        load<{ runExtractConversationFactsCore: GbrainAgentModules['runExtractConversationFactsCore']; extractRunStatus: GbrainAgentModules['extractRunStatus'] }>('src/commands/extract-conversation-facts.ts'),
        load<{ resolveRepairScope: GbrainAgentModules['resolveRepairScope']; runRepair: GbrainAgentModules['runRepair'] }>('src/core/repair/core.ts'),
        load<{ safeChunksRepair: unknown }>('src/core/repair/safe-chunks.ts'),
        load<{ buildToolDefs: (ops: unknown[], o?: { strictParams?: boolean }) => McpTool[] }>('src/mcp/tool-defs.ts'),
        load<{ OPERATION_MANIFEST: Array<{ name: string }> }>('src/core/operation-manifest.generated.ts'),
        load<{ MCP_STDIO_MAX_MESSAGE_BYTES: number }>('src/mcp/server.ts'),
      ]);
      const embedding = { model: defaults.DEFAULT_EMBEDDING_MODEL, dimensions: defaults.DEFAULT_EMBEDDING_DIMENSIONS };
      const hash = this.opts.embed === 'hash';
      gateway.__setEmbedTransportForTests(hash
        ? async (p: { values: string[] }) => ({ embeddings: p.values.map(v => hashEmbed(v, embedding.dimensions)), values: p.values, warnings: [], usage: { tokens: 0 } })
        : null);
      const tools = defs.buildToolDefs(manifest.OPERATION_MANIFEST.filter(o => this.activeTools.includes(o.name)), { strictParams: false });
      const mod: GbrainAgentModules = {
        PGLiteEngine: pg.PGLiteEngine,
        configureGateway: gateway.configureGateway,
        setEmbedTransport: gateway.__setEmbedTransportForTests,
        importFromContent: imp.importFromContent,
        dispatchToolCall: disp.dispatchToolCall,
        runExtractConversationFactsCore: extractMod.runExtractConversationFactsCore,
        extractRunStatus: extractMod.extractRunStatus,
        resolveRepairScope: repairCore.resolveRepairScope,
        runRepair: repairCore.runRepair,
        safeChunksRepair: safeChunks.safeChunksRepair,
        tools,
        frameBytes: srv.MCP_STDIO_MAX_MESSAGE_BYTES,
        embedding,
        gut,
      };
      this.syncGateway(mod, 'gbrain-defaults');
      return mod;
    })();
  }

  /**
   * Synchronizes gbrain's in-process AI gateway with the active metering-proxy slot (or direct env when no proxy is
   * set). Under `providerProxy`, every provider base URL is checked to stay strictly inside the proxy and every
   * provider key is replaced with the proxy token so real keys never enter gbrain's gateway snapshot.
   */
  private syncGateway(m: GbrainAgentModules, slotHint: string): void {
    const srcEnv = this.envSource();
    const hash = this.opts.embed === 'hash';
    const proxy = this.providerProxy;
    if (proxy) {
      const token = srcEnv.SHOOTOUT_CELL_TOKEN || 'dummy-key-the-proxy-replaces';
      const pick = (key: string, suffix: string) => {
        const cur = srcEnv[key]?.trim();
        return cur ? assertUnderProxy(cur, proxy, key) : `${proxy}/${slotHint}/${suffix}`;
      };
      const openaiUrl = pick('OPENAI_BASE_URL', 'openai/v1');
      const anthropicUrl = pick('ANTHROPIC_BASE_URL', 'anthropic');
      const voyageUrl = pick('VOYAGE_BASE_URL', 'voyage/v1');
      const particleUrl = pick('PARTICLE_BASE_URL', 'particle/v1');
      const geminiOpenAiUrl = pick('GEMINI_OPENAI_BASE_URL', 'gemini/v1beta/openai');
      const googleNativeUrl = srcEnv.GOOGLE_GENERATIVE_AI_BASE_URL?.trim()
        ? assertUnderProxy(srcEnv.GOOGLE_GENERATIVE_AI_BASE_URL.trim(), proxy, 'GOOGLE_GENERATIVE_AI_BASE_URL')
        : `${proxy}/${slotHint}/gemini/v1beta`;
      const sig = `proxy|${hash}|${token}|${openaiUrl}|${anthropicUrl}|${voyageUrl}|${particleUrl}|${geminiOpenAiUrl}|${googleNativeUrl}`;
      if (this.gatewaySig === sig) return;
      const gwEnv: Record<string, string | undefined> = {
        OPENAI_API_KEY: token,
        ANTHROPIC_API_KEY: token,
        VOYAGE_API_KEY: token,
        PARTICLE_API_KEY: token,
        GEMINI_API_KEY: token,
        GOOGLE_GENERATIVE_AI_API_KEY: token,
        OPENAI_BASE_URL: openaiUrl,
        ANTHROPIC_BASE_URL: anthropicUrl,
        VOYAGE_BASE_URL: voyageUrl,
        PARTICLE_BASE_URL: particleUrl,
        GEMINI_OPENAI_BASE_URL: geminiOpenAiUrl,
        GOOGLE_GENERATIVE_AI_BASE_URL: googleNativeUrl,
      };
      m.configureGateway({
        embedding_model: m.embedding.model,
        embedding_dimensions: m.embedding.dimensions,
        env: gwEnv,
        base_urls: { voyage: voyageUrl, openai: openaiUrl, anthropic: anthropicUrl },
      });
      this.gatewaySig = sig;
      return;
    }
    const keyEnv = `${m.embedding.model.split(':')[0].toUpperCase()}_API_KEY`;
    const voyageUrl = srcEnv.VOYAGE_BASE_URL?.trim()?.replace(/\/+$/, '');
    const sig = `direct|${hash}|${srcEnv.OPENAI_BASE_URL ?? ''}|${srcEnv.ANTHROPIC_BASE_URL ?? ''}|${voyageUrl ?? ''}`;
    if (this.gatewaySig === sig) return;
    m.configureGateway({
      embedding_model: m.embedding.model,
      embedding_dimensions: m.embedding.dimensions,
      env: hash ? { ...srcEnv, [keyEnv]: 'hash-embed-transport-no-provider-call' } : srcEnv,
      ...(voyageUrl ? { base_urls: { voyage: voyageUrl } } : {}),
    });
    this.gatewaySig = sig;
  }

  private settings(): Record<string, string> {
    return {
      ...(this.opts.embed === 'hash' ? KEYLESS_SETTINGS : {}),
      ...(this.f6 ? this.activeF6Posture : {}),
    };
  }

  private databasePath(ns: string) { return join(this.workDir, ns, 'brain.pglite'); }

  /** The namespace's brain, opened (and created when `fresh`, after the old one is deleted); the brain open before is closed. */
  private brain(ns: string, fresh = false): Promise<any> {
    if (!fresh && this.open?.ns === ns) return this.open.engine;
    const before = this.open?.engine;
    const engine = (async () => {
      if (before) await before.then(e => e.disconnect()).catch(() => {});
      const m = await this.modules();
      if (fresh) rmSync(join(this.workDir, ns), { recursive: true, force: true });
      mkdirSync(join(this.workDir, ns), { recursive: true });
      const e = new m.PGLiteEngine();
      await e.connect({ database_path: this.databasePath(ns) });
      await e.initSchema();
      if (fresh) for (const [k, v] of Object.entries(this.settings())) await e.setConfig(k, v);
      return e;
    })();
    this.open = { ns, engine };
    return engine;
  }

  private slugs(ns: string): Map<string, string> {
    const s = this.sources.get(ns);
    if (!s) throw new SystemError('invalid_request', `namespace ${ns} has no brain: reset(ns) first`);
    return s;
  }

  async capabilities(): Promise<CapabilityRecord> {
    const m = await this.modules();
    const identity = productIdentityFor(m.gut);
    const extractCap = this.f6 ? (this.opts.extractCapUsd ?? Number(this.envSource().GBRAIN_F6_EXTRACT_CAP_USD)) : null;
    return {
      system: this.name, protocol: 1,
      versions: { package: identity.version, commit: identity.loaded_git_head ?? identity.declared_sha, package_sha256: identity.package_sha256, image: null, lock_sha256: null, vendor_benchmark_code: null },
      configs: { common: { model_roles: { agent: 'the reader of the cell', embedder: `${m.embedding.model}@${m.embedding.dimensions}` }, notes: `Cat 40 loop over gbrain's own ${this.activeTools.join(', ')} (in-process MCP dispatch); turn cap ${this.opts.maxTurns ?? FILE_AGENT_MAX_TURNS}${this.f6 ? '; GBRAIN_F6=1 conversation fact extraction' : ''}` } },
      time: 'native', provenance: { status: 'exact', mechanism: 'one page per ingested session; pages the agent read with get_page map back to their sessions evaluator-side' },
      delete: 'native', readiness: this.f6 ? 'synchronous import plus F6 conversation fact extraction and safe-chunks repair in finishIngest' : 'synchronous: import returns after the page, its chunks and their vectors are written',
      namespace: 'one on-disk PGLite brain per namespace, one open at a time', parallel_namespaces: false,
      retrieval_policies: { 'vendor-default': { supported: false }, 'fixed-evidence': { supported: false } },
      streaming: 'disabled', telemetry_off: [], agent_surface: { kind: 'native-agent' },
      deviations_from_vendor_code: [
        ...(this.f6 ? [] : ['pages imported in bulk with importFromContent, so no fact extraction runs']),
        ...(this.opts.embed === 'hash' ? ['keyless: hash vectors and the reranker off'] : []),
      ],
      tools: [...this.activeTools], brain_settings: this.settings(), max_turns: this.opts.maxTurns ?? FILE_AGENT_MAX_TURNS, effort: this.opts.effort ?? FILE_AGENT_EFFORT,
      ...(this.f6 ? { f6: { enabled: true, extract_cap_usd: Number.isFinite(extractCap) && (extractCap ?? 0) > 0 ? extractCap : null, default_query_token_budget: this.defaultQueryTokenBudget, record_problems: this.opts.recordF6Problems === true } } : {}),
    };
  }

  private buildIdentity(m: GbrainAgentModules): GbrainAgentSnapshotBuild {
    const identity = productIdentityFor(m.gut);
    const version = identity.version ?? '';
    const commit = identity.loaded_git_head ?? identity.declared_sha ?? '';
    const package_sha256 = identity.package_sha256 ?? '';
    if (!version || !commit || !package_sha256) {
      throw new SystemError('invalid_request', `cannot identify gbrain build for brain snapshot (version=${version || 'missing'}, commit=${commit || 'missing'}, package_sha256=${package_sha256 || 'missing'})`, 400);
    }
    return { version, commit, package_sha256 };
  }

  /**
   * Flushes PGLite and writes an immutable, SHA-256-verified snapshot bundle (`snapshot.json` + `brain.pglite/`)
   * for a cleanly ingested namespace before Phase-2 answers touch the database.
   */
  async exportBrainSnapshot(ns: string, opts: {
    outDir: string;
    conversationId: string;
    sessionsSha256: string;
    sourceCellId: string;
    upstreamKeyless: boolean;
  }): Promise<GbrainAgentSnapshotManifest> {
    const slugs = this.slugs(ns);
    if (!slugs.size) throw new SystemError('invalid_request', `namespace ${ns} has no ingested pages to snapshot`, 400);
    const f6Entry = this.f6 ? this.f6Builds.get(ns) : undefined;
    if (this.f6) {
      const factsInserted = Number((f6Entry?.record.totals as { facts_inserted?: unknown } | undefined)?.facts_inserted ?? 0);
      if (!f6Entry || f6Entry.record.ok !== true || !(Number.isFinite(factsInserted) && factsInserted > 0)) {
        throw new SystemError('invalid_request', `refusing to export brain snapshot for ${opts.conversationId}: F6 build is missing or not ok with facts_inserted > 0`, 400);
      }
    }
    if (this.open?.ns === ns) {
      const engine = this.open.engine;
      this.open = null;
      await engine.then(e => e.disconnect());
    }
    const dbPath = this.databasePath(ns);
    if (!existsSync(dbPath)) throw new SystemError('invalid_request', `brain database missing at ${dbPath}`, 400);
    const m = await this.modules();
    const build = this.buildIdentity(m);
    const sourceMap = canonicalStringMap(Object.fromEntries(slugs.entries()));
    const pagesSha = sha256Hex(JSON.stringify(Object.keys(sourceMap).sort()));
    const targetDir = resolve(opts.outDir);
    mkdirSync(dirname(targetDir), { recursive: true });
    const stageDir = join(dirname(targetDir), `.${basename(targetDir)}.tmp-${randomBytes(6).toString('hex')}`);
    try {
      mkdirSync(stageDir, { recursive: true });
      const stageDb = join(stageDir, 'brain.pglite');
      cpSync(dbPath, stageDb, { recursive: true, verbatimSymlinks: true });
      const { files, files_sha256 } = hashSnapshotTree(stageDb);
      const embed: 'hash' | 'real' = this.opts.embed === 'hash' ? 'hash' : 'real';
      const brainSettings = canonicalStringMap(this.settings());
      const baseManifest: Omit<GbrainAgentSnapshotManifest, 'snapshot_sha256'> = {
        schema: GBRAIN_AGENT_SNAPSHOT_SCHEMA,
        conversation_id: opts.conversationId,
        sessions_sha256: opts.sessionsSha256,
        source_cell_id: opts.sourceCellId,
        gbrain_build: build,
        f6: this.f6,
        embed,
        upstream_keyless: opts.upstreamKeyless,
        brain_settings: brainSettings,
        pages_sha256: pagesSha,
        source_map: sourceMap,
        f6_build: f6Entry ? structuredClone(f6Entry.record) : null,
        files,
        files_sha256,
        created_at: new Date().toISOString(),
      };
      const manifest: GbrainAgentSnapshotManifest = {
        ...baseManifest,
        snapshot_sha256: computeSnapshotSha256(baseManifest),
      };
      writeFileSync(join(stageDir, 'snapshot.json'), JSON.stringify(manifest, null, 2) + '\n');
      if (existsSync(targetDir)) {
        const existing = verifyBrainSnapshot(targetDir, {
          conversationId: opts.conversationId,
          sessionsSha256: opts.sessionsSha256,
          gbrainBuild: build,
          f6: this.f6,
          embed,
          upstreamKeyless: opts.upstreamKeyless,
          brainSettings,
          expectedSourceCellId: opts.sourceCellId,
          expectedSnapshotSha256: manifest.snapshot_sha256,
          expectedSourceIds: Object.values(sourceMap),
        });
        rmSync(stageDir, { recursive: true, force: true });
        return existing;
      }
      renameSync(stageDir, targetDir);
      return manifest;
    } catch (e) {
      rmSync(stageDir, { recursive: true, force: true });
      throw e;
    }
  }

  /**
   * Verifies every SHA-256 and build/conversation invariant of an immutable brain snapshot in place (strictly read-only),
   * then clones `brain.pglite/` into this system's disposable working directory so queries never mutate the source snapshot.
   */
  async loadVerifiedBrainSnapshot(ns: string, opts: {
    snapshotDir: string;
    conversationId: string;
    sessionsSha256: string;
    upstreamKeyless: boolean;
    expectedSourceCellId?: string | null;
    expectedSnapshotSha256?: string | null;
    expectedSourceIds?: readonly string[];
  }): Promise<GbrainAgentSnapshotManifest> {
    const m = await this.modules();
    const build = this.buildIdentity(m);
    const embed: 'hash' | 'real' = this.opts.embed === 'hash' ? 'hash' : 'real';
    const manifest = verifyBrainSnapshot(opts.snapshotDir, {
      conversationId: opts.conversationId,
      sessionsSha256: opts.sessionsSha256,
      gbrainBuild: build,
      f6: this.f6,
      embed,
      upstreamKeyless: opts.upstreamKeyless,
      brainSettings: this.settings(),
      expectedSourceCellId: opts.expectedSourceCellId,
      expectedSnapshotSha256: opts.expectedSnapshotSha256,
      expectedSourceIds: opts.expectedSourceIds,
    });
    if (this.open) {
      const prev = this.open.engine;
      this.open = null;
      await prev.then(e => e.disconnect()).catch(() => {});
    }
    const nsDir = join(this.workDir, ns);
    rmSync(nsDir, { recursive: true, force: true });
    mkdirSync(nsDir, { recursive: true });
    const cloneDb = this.databasePath(ns);
    cpSync(join(resolve(opts.snapshotDir), 'brain.pglite'), cloneDb, { recursive: true, verbatimSymlinks: true });
    makeTreeWritable(cloneDb);
    const copiedTree = hashSnapshotTree(cloneDb);
    if (copiedTree.files_sha256 !== manifest.files_sha256) {
      rmSync(nsDir, { recursive: true, force: true });
      throw new SystemError('invalid_request', `cloned brain snapshot integrity mismatch after copy (${copiedTree.files_sha256.slice(0, 12)} != ${manifest.files_sha256.slice(0, 12)})`, 400);
    }
    this.sources.set(ns, new Map(Object.entries(manifest.source_map)));
    this.readOnlySnapshots.add(ns);
    if (this.f6 && manifest.f6_build) {
      this.f6Builds.set(ns, {
        pages_sha256: manifest.pages_sha256,
        record: { ...manifest.f6_build, reused_snapshot: true, snapshot_sha256: manifest.snapshot_sha256, source_cell_id: manifest.source_cell_id },
      });
    } else {
      this.f6Builds.delete(ns);
    }
    await this.brain(ns, false);
    return manifest;
  }

  async reset(ns: string) {
    this.readOnlySnapshots.delete(ns);
    await this.brain(ns, true);
    this.sources.set(ns, new Map());
    this.f6Builds.delete(ns);
  }

  async ingestSession(ns: string, s: SessionInput, event_time: string | null): Promise<IngestResult> {
    if (this.readOnlySnapshots.has(ns)) {
      throw new SystemError('invalid_request', `namespace ${ns} is backed by a read-only brain snapshot; ingestSession is forbidden`, 400);
    }
    const slugs = this.slugs(ns);
    const engine = await this.brain(ns);
    const m = await this.modules();
    this.syncGateway(m, 'gbrain-defaults');
    const slug = slugOf(s.source_id);
    const page = this.opts.renderPage
      ? this.opts.renderPage(s, event_time)
      : this.f6
        ? renderConversationTranscript(s, event_time)
        : renderSessionPage({ id: s.source_id, date: event_time ?? undefined, turns: s.turns.map(t => ({ speaker: t.speaker, content: t.content })) }, { as: 'conversation' });
    const res = await m.importFromContent(engine, slug, page, {});
    slugs.set(slug, s.source_id);
    return res?.embedding_deferred
      ? { items_created: 1, warnings: ['embedding_deferred'], errors: [], completeness: 'degraded' }
      : { items_created: 1, warnings: [], errors: [], completeness: 'known' };
  }

  async finishIngest(ns: string): Promise<FinishResult> {
    const slugs = this.slugs(ns);
    if (!this.f6) return { ready: true, waited_ms: 0, completeness: 'known' };
    const t0 = performance.now();
    const sortedSlugs = [...slugs.keys()].sort();
    const pagesSha = createHash('sha256').update(JSON.stringify(sortedSlugs)).digest('hex');
    const prior = this.f6Builds.get(ns);
    if (prior && prior.pages_sha256 === pagesSha) {
      return { ready: true, waited_ms: 0, completeness: 'known', raw: { f6_build: { ...prior.record, reused: true } } };
    }
    const rawCap = this.opts.extractCapUsd ?? Number(this.envSource().GBRAIN_F6_EXTRACT_CAP_USD);
    if (!(Number.isFinite(rawCap) && rawCap > 0)) {
      throw new SystemError('invalid_request', 'GBRAIN_F6_EXTRACT_CAP_USD (or extractCapUsd) must be a positive dollar cap when GBRAIN_F6=1', 400);
    }
    const engine = await this.brain(ns);
    const m = await this.modules();
    this.syncGateway(m, 'gbrain-defaults');
    const maxPasses = Math.max(1, this.opts.extractPasses ?? F6_DEFAULT_EXTRACT_PASSES);
    const passes: ExtractPassResult[] = [];
    let spent = 0;
    let problems: string[] = [];
    let hitBudget = false;
    for (let pass = 0; pass < maxPasses; pass++) {
      const left = Math.max(0, rawCap - spent);
      let run: ExtractPassResult;
      try {
        run = await m.runExtractConversationFactsCore(engine, {
          sourceId: 'default',
          maxCostUsd: left,
          sleepMs: 0,
          workers: 1,
          ...(this.opts.extractor ? { extractor: this.opts.extractor } : {}),
        });
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (BUDGET_FAILURE_RE.test(msg)) throw new SystemError('budget', `F6 extraction stopped on budget: ${msg}`, 402);
        throw new SystemError('product_error', `F6 extraction failed: ${msg}`);
      }
      const withStatus: ExtractPassResult = { ...run, status: run.status ?? m.extractRunStatus(run) };
      passes.push(withStatus);
      spent += Number(withStatus.spent_usd ?? 0);
      problems = extractionProblems(withStatus);
      if (withStatus.budget_exhausted || (withStatus.failed_pages ?? []).some(p => BUDGET_FAILURE_RE.test(String(p.error ?? '')))) {
        hitBudget = true;
        break;
      }
      if (!problems.length || withStatus.status !== 'partial') break;
    }
    const last = passes[passes.length - 1] ?? {};
    const totals = {
      pages_processed: passes.reduce((s, p) => s + Number(p.pages_processed ?? 0), 0),
      segments_processed: passes.reduce((s, p) => s + Number(p.segments_processed ?? 0), 0),
      facts_extracted: passes.reduce((s, p) => s + Number(p.facts_extracted ?? 0), 0),
      facts_inserted: passes.reduce((s, p) => s + Number(p.facts_inserted ?? 0), 0),
      pages_failed: passes.reduce((s, p) => s + Number(p.pages_failed ?? 0), 0),
    };
    const repairStart = performance.now();
    let safeChunksSummary: Record<string, unknown> = { previewed: 0, applied: 0, failed: 0, complete: true, ms: 0 };
    if (!hitBudget) {
      const scope = await m.resolveRepairScope(engine, 'default');
      const repairCtx = { engine, config: { engine: 'pglite', database_path: this.databasePath(ns) }, logger: SILENT };
      const preview = await m.runRepair(repairCtx, m.safeChunksRepair, scope, { apply: false, embed: false });
      const applied = preview.affected ? await m.runRepair(repairCtx, m.safeChunksRepair, scope, { apply: true, embed: true }) : null;
      for (const r of [preview, applied].filter((x): x is RepairRunResult => x !== null)) {
        if (r.stopped) problems.push(`safe-chunks stopped: ${JSON.stringify(r.stopped).slice(0, 200)}`);
      }
      if (applied && ((applied.failed?.length ?? 0) > 0 || applied.complete === false)) {
        problems.push(`safe-chunks apply incomplete: ${applied.failed?.length ?? 0} failed`);
      }
      safeChunksSummary = {
        previewed: preview.affected ?? 0,
        applied: applied?.applied ?? 0,
        failed: applied?.failed?.length ?? 0,
        complete: applied?.complete ?? true,
        ms: Math.round(performance.now() - repairStart),
      };
    }
    const recordable = this.opts.recordF6Problems ? recordableProblems(last, passes.length > 1) : [];
    const failing = problems.filter(p => !recordable.includes(p));
    const waitedMs = Math.round(performance.now() - t0);
    const record: Record<string, unknown> = {
      ok: problems.length === 0,
      problems,
      pages_sha256: pagesSha,
      pages: sortedSlugs.length,
      cap_usd: rawCap,
      spent_usd: Math.round(spent * 1e6) / 1e6,
      passes: passes.length,
      totals,
      posture: this.activeF6Posture,
      safe_chunks: safeChunksSummary,
      ...(this.opts.recordF6Problems ? {
        recorded: problems.length > 0 && failing.length === 0,
        last_pass: {
          status: last.status ?? null,
          pages_failed: Number(last.pages_failed ?? 0),
          pages_skipped_unparsed: Number(last.pages_skipped_unparsed ?? 0),
          failed_reasons: failedPageReasons(last),
        },
      } : {}),
    };
    if (hitBudget) {
      throw new SystemError('budget', `the F6 build hit budget: ${problems.join('; ').slice(0, 400)}`, 402);
    }
    if (failing.length) {
      throw new SystemError('product_error', `the F6 build did not finish: ${failing.join('; ').slice(0, 600)}`);
    }
    this.f6Builds.set(ns, { pages_sha256: pagesSha, record });
    return { ready: true, waited_ms: waitedMs, completeness: 'known', raw: { f6_build: record } };
  }

  async retrieve(): Promise<RetrieveResult> { throw new SystemError('unsupported', 'the gbrain agent answers whole questions; it has no passive retrieval', 501); }

  async deleteSource(ns: string, src: string): Promise<DeleteResult> {
    if (this.readOnlySnapshots.has(ns)) {
      throw new SystemError('invalid_request', `namespace ${ns} is backed by a read-only brain snapshot; deleteSource is forbidden`, 400);
    }
    const slugs = this.slugs(ns);
    const engine = await this.brain(ns);
    await engine.deletePage(slugOf(src));
    slugs.delete(slugOf(src));
    return { status: 'deleted', receipt: { page: 'deleted through BrainEngine.deletePage' } };
  }

  async answer(ns: string, q: PublicQuestion, opts: AnswerOptions): Promise<AgentAnswer> {
    const slugs = this.slugs(ns);
    const engine = await this.brain(ns);
    const m = await this.modules();
    this.syncGateway(m, 'agent');
    const activeTools = this.activeTools;
    const dispatch = { remote: true, admissionOrigin: 'interactive', transport: 'stdio', inboundFrameBytes: m.frameBytes, takesHoldersAllowList: ['world'], sourceId: 'default', surface: 'full',
      allowedOps: new Set<string>(activeTools), config: { engine: 'pglite', database_path: this.databasePath(ns) }, logger: SILENT };
    const defaultBudget = this.defaultQueryTokenBudget;
    const baseArm = await mcpToolArm('gbrain', {
      listTools: async () => m.tools,
      callTool: (name, args) => {
        this.syncGateway(m, 'agent');
        const effective = name === 'query' && defaultBudget !== null && args.token_budget === undefined
          ? { ...args, token_budget: defaultBudget }
          : args;
        return m.dispatchToolCall(engine, name, effective, dispatch);
      },
    }, activeTools);
    const wrapped = this.opts.wrapArm?.(baseArm, slugs, q);
    const arm = wrapped?.arm ?? baseArm;
    const fetchImpl = this.providerProxy
      ? containedProxiedFetch(this.providerProxy, this.envSource(), this.opts.fetchImpl)
      : (this.opts.fetchImpl ?? proxiedFetch(this.envSource()));
    return answerWithArm(ns, q, opts, {
      arm, system: this.activeSystemPrompt, maxTurns: this.opts.maxTurns ?? FILE_AGENT_MAX_TURNS, effort: this.opts.effort ?? FILE_AGENT_EFFORT,
      fetchImpl, scripted: this.opts.scripted?.(q), receipts: this.receipts,
      ...(this.opts.submitTool ? { submitTool: this.opts.submitTool } : {}),
      ...(this.opts.structuredResult ? { structuredResult: this.opts.structuredResult } : {}),
      ...(wrapped?.deliveryTrace ? { deliveryTrace: wrapped.deliveryTrace } : {}),
      ...(wrapped?.onToolEvent ? { onToolEvent: wrapped.onToolEvent } : {}),
      ...(this.opts.maxOutputTokens !== undefined ? { maxOutputTokens: this.opts.maxOutputTokens } : {}),
      ...(this.opts.promptCachePrefix !== undefined ? { promptCachePrefix: this.opts.promptCachePrefix } : {}),
      ...(this.opts.wrapUpTurn !== undefined ? { wrapUpTurn: this.opts.wrapUpTurn } : {}),
      ...(this.opts.userText ? { userText: this.opts.userText(q) } : {}),
      opened: run => {
        const opened: string[] = [];
        for (const t of run.tools) {
          if (t.name !== 'get_page' || t.error) continue;
          const src = slugs.get(/"slug":"([^"]+)"/.exec(t.result)?.[1] ?? String(t.args.slug ?? ''));
          if (src && !opened.includes(src)) opened.push(src);
        }
        return opened;
      },
    });
  }

  async close() {
    const engine = this.open?.engine;
    this.open = null;
    this.gatewaySig = null;
    this.readOnlySnapshots.clear();
    if (engine) await engine.then(e => e.disconnect()).catch(() => {});
    if (!this.opts.workDir) rmSync(this.workDir, { recursive: true, force: true });
  }
}

// ─── Verified read-only brain snapshots ──────────────────────────────

export const GBRAIN_AGENT_SNAPSHOT_SCHEMA = 'gbrain-evals/gbrain-agent-snapshot/v1' as const;

export interface GbrainAgentSnapshotFile { path: string; size: number; sha256: string }
export interface GbrainAgentSnapshotBuild { version: string; commit: string; package_sha256: string }

export interface GbrainAgentSnapshotManifest {
  schema: typeof GBRAIN_AGENT_SNAPSHOT_SCHEMA;
  conversation_id: string;
  sessions_sha256: string;
  source_cell_id: string;
  gbrain_build: GbrainAgentSnapshotBuild;
  f6: boolean;
  embed: 'hash' | 'real';
  upstream_keyless: boolean;
  brain_settings: Record<string, string>;
  pages_sha256: string;
  source_map: Record<string, string>;
  f6_build: Record<string, unknown> | null;
  files: GbrainAgentSnapshotFile[];
  files_sha256: string;
  snapshot_sha256: string;
  created_at: string;
}

export interface VerifyBrainSnapshotExpect {
  conversationId: string;
  sessionsSha256: string;
  gbrainBuild: GbrainAgentSnapshotBuild;
  f6: boolean;
  embed: 'hash' | 'real';
  upstreamKeyless: boolean;
  brainSettings: Record<string, string>;
  expectedSourceCellId?: string | null;
  expectedSnapshotSha256?: string | null;
  expectedSourceIds?: readonly string[];
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalStringMap(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function canonicalJsonValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalJsonValue);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, val]) => val !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, val]) => [k, canonicalJsonValue(val)]),
    );
  }
  return v;
}

/** Cryptographic digest over ordered conversation sessions (source ids, event times, and turns). */
export function sessionsDigest(
  sessions: ReadonlyArray<{ source_id: string; event_time: string | null; turns: ReadonlyArray<{ speaker: string; content: string }> }>,
): string {
  const payload = sessions.map(s => ({
    source_id: s.source_id,
    event_time: s.event_time,
    turns: s.turns.map(t => [t.speaker, t.content]),
  }));
  return sha256Hex(JSON.stringify(payload));
}

function computeSnapshotSha256(m: Omit<GbrainAgentSnapshotManifest, 'snapshot_sha256'>): string {
  return sha256Hex(JSON.stringify({
    schema: m.schema,
    conversation_id: m.conversation_id,
    sessions_sha256: m.sessions_sha256,
    source_cell_id: m.source_cell_id,
    gbrain_build: {
      version: m.gbrain_build.version,
      commit: m.gbrain_build.commit,
      package_sha256: m.gbrain_build.package_sha256,
    },
    f6: m.f6,
    embed: m.embed,
    upstream_keyless: m.upstream_keyless,
    brain_settings: canonicalStringMap(m.brain_settings),
    pages_sha256: m.pages_sha256,
    source_map: canonicalStringMap(m.source_map),
    f6_build: canonicalJsonValue(m.f6_build),
    files_sha256: m.files_sha256,
  }));
}

function isSafeRelPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  return parts.every(seg => seg !== '' && seg !== '.' && seg !== '..');
}

function hashSnapshotTree(rootDir: string): { files: GbrainAgentSnapshotFile[]; files_sha256: string } {
  if (!existsSync(rootDir)) throw new SystemError('invalid_request', `brain snapshot directory missing: ${rootDir}`, 400);
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SystemError('invalid_request', `brain snapshot database path must be a real directory, not a symlink or file: ${rootDir}`, 400);
  }
  const files: GbrainAgentSnapshotFile[] = [];
  const walk = (dir: string, relPrefix: string) => {
    const names = readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (!isSafeRelPath(name)) throw new SystemError('invalid_request', `unsafe path segment in brain snapshot: ${JSON.stringify(name)}`, 400);
      const abs = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new SystemError('invalid_request', `brain snapshot must not contain symlinks: ${rel}`, 400);
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        const bytes = readFileSync(abs);
        files.push({ path: rel, size: bytes.length, sha256: sha256Hex(bytes) });
      } else {
        throw new SystemError('invalid_request', `brain snapshot contains unsupported non-file entry: ${rel}`, 400);
      }
    }
  };
  walk(rootDir, '');
  if (!files.length) throw new SystemError('invalid_request', `brain snapshot database directory is empty: ${rootDir}`, 400);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, files_sha256: sha256Hex(JSON.stringify(files)) };
}

function makeTreeWritable(rootDir: string): void {
  chmodSync(rootDir, 0o700);
  for (const name of readdirSync(rootDir).sort()) {
    const abs = join(rootDir, name);
    const st = lstatSync(abs);
    if (st.isDirectory()) makeTreeWritable(abs);
    else if (st.isFile()) chmodSync(abs, 0o600);
  }
}

/**
 * Verifies a brain snapshot directory strictly read-only against every build, conversation, F6, mode, and
 * file-level SHA-256 invariant before cloning it into a consumer's disposable working directory.
 */
export function verifyBrainSnapshot(snapshotDir: string, expect: VerifyBrainSnapshotExpect): GbrainAgentSnapshotManifest {
  const dir = resolve(snapshotDir);
  if (!existsSync(dir)) throw new SystemError('invalid_request', `brain snapshot directory does not exist: ${dir}`, 400);
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new SystemError('invalid_request', `brain snapshot path must be a real directory: ${dir}`, 400);
  }
  const manifestPath = join(dir, 'snapshot.json');
  if (!existsSync(manifestPath)) throw new SystemError('invalid_request', `brain snapshot manifest missing: ${manifestPath}`, 400);
  const mStat = lstatSync(manifestPath);
  if (mStat.isSymbolicLink() || !mStat.isFile()) {
    throw new SystemError('invalid_request', `brain snapshot manifest must be a regular file: ${manifestPath}`, 400);
  }
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(manifestPath, 'utf8')); }
  catch (e) { throw new SystemError('invalid_request', `brain snapshot manifest is unreadable JSON: ${(e as Error).message}`, 400); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SystemError('invalid_request', 'brain snapshot manifest must be a JSON object', 400);
  }
  const m = raw as GbrainAgentSnapshotManifest;
  const fail = (reason: string): never => {
    throw new SystemError('invalid_request', `brain snapshot verification failed (${dir}): ${reason}`, 400);
  };
  if (m.schema !== GBRAIN_AGENT_SNAPSHOT_SCHEMA) fail(`unexpected schema ${JSON.stringify(m.schema)}`);
  if (m.conversation_id !== expect.conversationId) fail(`conversation_id ${JSON.stringify(m.conversation_id)} != expected ${JSON.stringify(expect.conversationId)}`);
  if (m.sessions_sha256 !== expect.sessionsSha256) fail(`sessions_sha256 mismatch (${String(m.sessions_sha256).slice(0, 12)} != ${expect.sessionsSha256.slice(0, 12)})`);
  if (expect.expectedSourceCellId && m.source_cell_id !== expect.expectedSourceCellId) {
    fail(`source_cell_id ${JSON.stringify(m.source_cell_id)} != expected ${JSON.stringify(expect.expectedSourceCellId)}`);
  }
  if (!m.gbrain_build || typeof m.gbrain_build !== 'object') fail('missing gbrain_build metadata');
  if (m.gbrain_build.version !== expect.gbrainBuild.version) fail(`gbrain version ${JSON.stringify(m.gbrain_build.version)} != expected ${JSON.stringify(expect.gbrainBuild.version)}`);
  if (m.gbrain_build.commit !== expect.gbrainBuild.commit) fail(`gbrain commit ${String(m.gbrain_build.commit).slice(0, 12)} != expected ${expect.gbrainBuild.commit.slice(0, 12)}`);
  if (m.gbrain_build.package_sha256 !== expect.gbrainBuild.package_sha256) fail(`gbrain package_sha256 mismatch (${String(m.gbrain_build.package_sha256).slice(0, 12)} != ${expect.gbrainBuild.package_sha256.slice(0, 12)})`);
  if (m.f6 !== expect.f6) fail(`f6=${String(m.f6)} != expected ${String(expect.f6)}`);
  if (m.embed !== expect.embed) fail(`embed=${JSON.stringify(m.embed)} != expected ${JSON.stringify(expect.embed)}`);
  if (m.upstream_keyless !== expect.upstreamKeyless) fail(`upstream_keyless=${String(m.upstream_keyless)} != expected ${String(expect.upstreamKeyless)} (paid runs never reuse keyless snapshots)`);
  if (!m.brain_settings || typeof m.brain_settings !== 'object' || Array.isArray(m.brain_settings)) fail('missing brain_settings');
  if (JSON.stringify(canonicalStringMap(m.brain_settings)) !== JSON.stringify(canonicalStringMap(expect.brainSettings))) {
    fail('brain_settings mismatch');
  }
  if (!m.source_map || typeof m.source_map !== 'object' || Array.isArray(m.source_map)) fail('missing source_map');
  for (const [k, v] of Object.entries(m.source_map)) {
    if (typeof k !== 'string' || !k || typeof v !== 'string' || !v) fail('invalid source_map entry');
  }
  const recomputedPagesSha = sha256Hex(JSON.stringify(Object.keys(m.source_map).sort()));
  if (m.pages_sha256 !== recomputedPagesSha) fail('pages_sha256 does not match source_map keys');
  if (expect.expectedSourceIds) {
    const expectedMap = canonicalStringMap(Object.fromEntries(expect.expectedSourceIds.map(id => [slugOf(id), id])));
    if (JSON.stringify(canonicalStringMap(m.source_map)) !== JSON.stringify(expectedMap)) {
      fail('source_map does not match expected conversation sessions');
    }
  }
  if (expect.f6) {
    const f6Build = m.f6_build;
    const factsInserted = Number((f6Build?.totals as { facts_inserted?: unknown } | undefined)?.facts_inserted ?? 0);
    if (!f6Build || f6Build.ok !== true || !(Number.isFinite(factsInserted) && factsInserted > 0)) {
      return fail(`f6_build must have ok=true and facts_inserted > 0 (got ok=${String(f6Build?.ok)}, facts_inserted=${factsInserted})`);
    }
    if (f6Build.pages_sha256 !== m.pages_sha256) return fail('f6_build.pages_sha256 does not match snapshot pages_sha256');
  }
  if (!Array.isArray(m.files) || !m.files.length) fail('manifest files list is missing or empty');
  const declaredPaths = new Set<string>();
  for (const f of m.files) {
    if (!f || typeof f.path !== 'string' || !isSafeRelPath(f.path) || typeof f.size !== 'number' || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) {
      fail(`invalid file entry in manifest: ${JSON.stringify(f)}`);
    }
    if (declaredPaths.has(f.path)) fail(`duplicate file entry in manifest: ${f.path}`);
    declaredPaths.add(f.path);
  }
  const actual = hashSnapshotTree(join(dir, 'brain.pglite'));
  if (actual.files.length !== m.files.length) {
    fail(`brain.pglite file count mismatch (found ${actual.files.length}, manifest lists ${m.files.length})`);
  }
  const declaredSorted = [...m.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (let i = 0; i < actual.files.length; i++) {
    const a = actual.files[i]!;
    const d = declaredSorted[i]!;
    if (a.path !== d.path || a.size !== d.size || a.sha256 !== d.sha256) {
      fail(`file integrity mismatch at ${a.path} (expected ${d.path} ${d.size}B ${d.sha256.slice(0, 12)}, got ${a.size}B ${a.sha256.slice(0, 12)})`);
    }
  }
  if (actual.files_sha256 !== m.files_sha256) fail(`files_sha256 mismatch (${actual.files_sha256.slice(0, 12)} != ${String(m.files_sha256).slice(0, 12)})`);
  const recomputedSnapSha = computeSnapshotSha256(m);
  if (recomputedSnapSha !== m.snapshot_sha256) fail(`snapshot_sha256 mismatch (${recomputedSnapSha.slice(0, 12)} != ${String(m.snapshot_sha256).slice(0, 12)})`);
  if (expect.expectedSnapshotSha256 && m.snapshot_sha256 !== expect.expectedSnapshotSha256) {
    fail(`snapshot_sha256 ${m.snapshot_sha256.slice(0, 12)} != pinned ${expect.expectedSnapshotSha256.slice(0, 12)}`);
  }
  return m;
}
