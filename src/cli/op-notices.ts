/**
 * CLI notice channel for shared ops run by the local CLI (agent operator
 * contract v1, A6 + F8). Op handlers emit through `ctx.emitNotice`; the CLI
 * renders after the result: `--json` object results carry them under
 * `notices` (array results stay bare, notices go to stderr), human output
 * gets stderr lines on a TTY and an `[AGENT]` block otherwise (stdout is data).
 * One op per CLI process, so module state is safe.
 *
 * #7165: an escalating coverage notice, and the `projection_pending` part of
 * search/query's `Retrieval incomplete:` line, show once per
 * COVERAGE_NOTICE_WINDOW_MS across CLI calls under GBRAIN_HOME (per brain),
 * until the count worsens or a new source or kind appears.
 */
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import { cliRenderContext, inertText, MAX_USER_MESSAGE, relayMessage, renderAction, renderNotice, type Action, type Notice, type RenderedAction, type RenderedNotice } from '../core/agent-output.ts';
import { renderCliNotices } from '../core/agent-markers.ts';
import { isHumanStderr } from '../core/interaction.ts';
import { admitAcrossCliCalls, processNoticeLedger, mutedNoticeCodes, noticeMuted } from '../core/notice-ledger.ts';
import { takeChatFallbackHopNotices } from '../core/ai/fallback-hop-queue.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { loadConfig } from '../core/config.ts';
import { isPendingProjectionCappedZero, type RetrievalCoverage } from '../core/search/retrieval-coverage.ts';
import { degradedStampFor, degradedStampLine, type DegradedStamp } from '../core/degraded-stamp.ts';

let pending: Notice[] = [];

/** Test isolation: module-level pending notices outlive a test file otherwise. */
export function __resetCliOpNoticesForTests(): void {
  pending = [];
}

export function captureOpNotice(n: Notice): void {
  pending.push(n);
}

/** #6696 (A4) / #11380: a local write's output carries capacity notices (cross-process cached, skipped when `write_capacity_low` is muted); a failed read adds none. */
export async function captureCapacityNotices(engine: import('../core/engine.ts').BrainEngine): Promise<void> {
  const [{ capacityNotices, CAPACITY_READ_WAIT_MS }, { fileSharedCapacityCache }] = await Promise.all([
    import('../core/persistence/capacity-snapshot.ts'),
    import('./capacity-shared-cache.ts'),
  ]);
  for (const notice of await capacityNotices(engine, {
    throttle: true,
    deadlineAt: Date.now() + CAPACITY_READ_WAIT_MS,
    muted: mutedNoticeCodes(),
    sharedCache: fileSharedCapacityCache,
  }).catch(() => [])) pending.push(notice);
}

/**
 * #7171: a degraded search/query (a keyword or vector arm that failed or timed out) names itself on the CLI the way
 * MCP's dispatch already does, so a lost arm is never read as "no matches". Lazy: only search and query load it.
 */
export function captureRetrievalNotices(
  op: string, result: unknown, retrieval: Record<string, unknown> | null, params: Record<string, unknown>,
  config: import('../core/config.ts').GBrainConfig | null | undefined,
): void {
  if (op !== 'search' && op !== 'query') return;
  const { recallInteropNotices } = require('../core/interop-notices.ts') as typeof import('../core/interop-notices.ts');
  pending.push(...recallInteropNotices(op, result, { retrieval: retrieval ?? {} }, params, { config, transport: 'cli' }));
}

/**
 * #7192: `search|query --explain-target … --json` prints `{ results, explain_target }` so the diagnosis and its cause
 * reach stdout (a bare array has nowhere to put them); a local run's fix renders as a command (next + argv).
 * Without the flag, or when the run recorded no diagnosis, the rows stay a bare array.
 */
export function withExplainTargetJson(params: Record<string, unknown>, meta: Record<string, unknown> | null | undefined, doc: unknown): unknown {
  const diag = params.explain_target ? meta?.explain_target as (Record<string, unknown> & { fix?: Action }) | undefined : undefined;
  if (!diag || typeof diag !== 'object') return doc;
  const { fix, ...rest } = diag;
  const explain_target = fix && typeof fix === 'object' && 'why' in fix ? { ...rest, fix: renderAction(fix, cliRenderContext()) } : rest;
  return Array.isArray(doc) ? { results: doc, explain_target } : { ...(doc as Record<string, unknown>), explain_target };
}

/**
 * GBRA-200: the degraded stamp on CLI output: a `--json` object gets a `degraded` key, everything else (human
 * output, a bare `--json` array) the one-line `[gbrain degraded: …]` marker on stderr. A clean result is unchanged.
 */
export function withDegradedStamp(result: unknown, json: boolean, stamp: DegradedStamp | null | undefined): { result: unknown; stderr?: string } {
  if (!stamp?.reasons?.length) return { result };
  if (json && typeof result === 'object' && result !== null && !Array.isArray(result)) return { result: { ...(result as Record<string, unknown>), degraded: stamp } };
  return { result, stderr: degradedStampLine(stamp) + '\n' };
}

/** The routed (thin-client) path: the server's stamp, or (an older server) the one its result and retrieval meta imply. */
export function withRoutedDegradedStamp(op: string, result: unknown, meta: Record<string, unknown> | undefined, json: boolean): { result: unknown; stderr?: string } {
  return withDegradedStamp(result, json, (meta?.degraded as DegradedStamp | undefined) ?? degradedStampFor(op, result, meta, []));
}

/** G8, #12387: a call the live serve answered gets its degraded stamp and notices where a cold run puts them (applyCliOpNotices). */
export function withDelegatedMeta(op: string, result: unknown, meta: Record<string, unknown>, json: boolean): { result: unknown; stderr?: string } {
  return withRenderedNotices(withRoutedDegradedStamp(op, result, meta, json), meta.gbrain_notices, json);
}

/** A fix the serve rendered names its MCP tool, which this shell cannot call and which carries no source: keep the command, as a cold run prints it. */
function shellFix(fix: RenderedAction): RenderedAction {
  const { mcp, ...rest } = fix;
  const verify = rest.verify?.argv?.length ? { argv: rest.verify.argv } : rest.verify;
  const relay = mcp && !fix.argv?.length
    ? { mcp, user_message: fix.user_message ?? relayMessage(mcp), ...(fix.actor === 'agent' ? { actor: 'user' as const } : {}), ...(fix.next === 'run' ? { next: 'tell_user_to_run' as const } : {}) } : {};
  return { ...rest, ...relay, ...(verify ? { verify } : {}), ...(fix.then ? { then: shellFix(fix.then) } : {}) };
}

/** Adds notices the live serve already rendered to what this process renders: in a `--json` object's `notices`, else on stderr. */
export function withRenderedNotices(own: { result: unknown; stderr?: string }, notices: unknown, json: boolean): { result: unknown; stderr?: string } {
  const rendered = (Array.isArray(notices) ? notices as RenderedNotice[] : []).map(n => n.fix ? { ...n, fix: shellFix(n.fix) } : n);
  if (rendered.length === 0) return own;
  if (json && typeof own.result === 'object' && own.result !== null && !Array.isArray(own.result)) {
    const doc = own.result as Record<string, unknown>;
    return { ...own, result: { ...doc, notices: [...(Array.isArray(doc.notices) ? doc.notices : []), ...rendered] } };
  }
  const stderr = (own.stderr ?? '') + (renderCliNotices(rendered, { json: false, tty: isHumanStderr(), stdoutIsData: true }).stderr ?? '');
  return stderr ? { result: own.result, stderr } : { result: own.result };
}

/** What a command has not printed yet is bounded. */
const HOST_NOTICES_MAX = 100;
let hostNotices: RenderedNotice[] = [];
const seenHostNotices = new Set<string>();
let exitFlushArmed = false;

/** A notice another server rendered, for this shell; one this version cannot read keeps its code and reason, never failing the answer. */
function hostNotice(raw: Record<string, unknown>): RenderedNotice | null {
  if (typeof raw.code !== 'string') return null;
  const { fix, next, ...rest } = raw;
  // A host whose `_meta` was dropped sends text blocks, where the fix is one line of text.
  const why = [typeof raw.why === 'string' ? raw.why : '', typeof fix === 'string' ? `Fix${typeof next === 'string' ? ` (${next})` : ''}: ${fix}` : ''].filter(Boolean).join(' ');
  const plain = { code: inertText(raw.code, 80), kind: typeof raw.kind === 'string' ? raw.kind : 'info', why: inertText(why), contract_version: 1,
    ...(typeof raw.user_message === 'string' ? { user_message: inertText(raw.user_message, MAX_USER_MESSAGE) } : {}) } as RenderedNotice;
  try {
    const full = { ...rest, ...plain, ...(fix && typeof fix === 'object' ? { fix: shellFix(fix as RenderedAction) } : {}) } as RenderedNotice;
    for (const tty of [true, false]) renderCliNotices([full], { json: false, tty });
    return full;
  } catch {
    return plain;
  }
}

/**
 * #13245: keeps the notices a server sent with a result until the command prints them (`takeHostNotices`), else until the
 * process exits, when they go to stderr. The host already deduped them; this machine's mute list and exact repeats apply here.
 */
export function keepHostNotices(notices: unknown): void {
  if (!Array.isArray(notices) || notices.length === 0) return;
  const muted = mutedNoticeCodes();
  for (const raw of notices) {
    const notice = raw && typeof raw === 'object' ? hostNotice(raw as Record<string, unknown>) : null;
    if (!notice || noticeMuted(notice, muted) || hostNotices.length >= HOST_NOTICES_MAX) continue;
    const key = JSON.stringify(notice);
    if (seenHostNotices.has(key)) continue;
    seenHostNotices.add(key);
    hostNotices.push(notice);
  }
  if (exitFlushArmed) return;
  exitFlushArmed = true;
  process.on('exit', printHostNotices);
}

/** Prints the kept notices on stderr now: at exit, and after each turn of a command that keeps running (`recall --watch`). */
export function printHostNotices(): void {
  const { stderr } = withRenderedNotices({ result: null }, takeHostNotices(), false);
  try { if (stderr) writeSync(2, stderr); } catch { /* stderr is gone */ }
}

/** `emitNotice` for a command that runs the operation here and prints its own document: kept like a server's, so both routes say the same. */
export function keepOpNotice(n: Notice): void {
  keepHostNotices([renderNotice(n, cliRenderContext())]);
}

/** The notices `keepHostNotices` holds; the caller prints them. */
export function takeHostNotices(): RenderedNotice[] {
  const taken = hostNotices;
  hostNotices = [];
  return taken;
}

/** #13245: what a thin client prints for its host's answer: the degraded stamp, then every notice the host sent. */
export function withRoutedNotices(op: string, result: unknown, meta: Record<string, unknown> | undefined, json: boolean): { result: unknown; stderr?: string } {
  return withRenderedNotices(withRoutedDegradedStamp(op, result, meta, json), takeHostNotices(), json);
}

/**
 * #12387: a command that prints its own receipt (capture, append, takes, forget, call) puts the call's notices where the
 * shared op path does: from the live serve's answer (`meta`), else what `captureOpNotice` collected in this process and
 * what a thin client's host sent.
 */
export function withCommandNotices(op: string, doc: unknown, json: boolean, meta?: Record<string, unknown>): { result: unknown; stderr?: string } {
  return meta ? withDelegatedMeta(op, doc, meta, json) : withRenderedNotices(applyCliOpNotices(doc, json, { op, retrieval: null }), takeHostNotices(), json);
}

/**
 * Drain the captured notices into the result (`--json` objects) and/or a stderr string. With `call` (the op and its
 * retrieval meta), the degraded stamp is derived from the result and every captured notice, before dedupe.
 */
export function applyCliOpNotices(result: unknown, json: boolean, call?: { op: string; retrieval: Record<string, unknown> | null }): { result: unknown; stderr?: string } {
  const captured = [...pending, ...takeChatFallbackHopNotices()];
  pending = [];
  const stamped = withDegradedStamp(result, json, call ? degradedStampFor(call.op, result, { retrieval: call.retrieval }, captured) : null);
  const notices = applyAdmittedNotices(stamped.result, json, captured);
  const stderr = (stamped.stderr ?? '') + (notices.stderr ?? '');
  return stderr ? { result: notices.result, stderr } : { result: notices.result };
}

function applyAdmittedNotices(result: unknown, json: boolean, captured: Notice[]): { result: unknown; stderr?: string } {
  if (captured.length === 0) return { result };
  let admitted = captured;
  try { admitted = processNoticeLedger().admit(captured, { transport: 'cli' }, mutedNoticeCodes()); } catch { /* fail-open */ }
  admitted = admitted.filter(n => !n.escalation || admitAcrossCliCalls(`${cliBrainKey()}|${n.code}|${n.escalation.key}`, n.escalation.level));
  const rendered = admitted.map(n => renderNotice(n, cliRenderContext()));
  if (rendered.length === 0) return { result };
  const isObject = typeof result === 'object' && result !== null && !Array.isArray(result);
  if (json && isObject) return { result: { ...(result as Record<string, unknown>), notices: rendered } };
  const out = renderCliNotices(rendered, { json: false, tty: isHumanStderr(), stdoutIsData: true });
  return { result, stderr: out.stderr };
}

/** The brain this CLI call reads: its id plus a hash of its database location (never the location itself). */
function cliBrainKey(): string {
  let location = '';
  try { const cfg = loadConfig(); const raw = cfg?.database_url ?? cfg?.database_path; location = typeof raw === 'string' ? raw : ''; } catch { /* unreadable config: one key for the home */ }
  return `${getCliOptions().brain ?? process.env.GBRAIN_BRAIN_ID ?? 'host'}-${createHash('sha256').update(location).digest('hex').slice(0, 12)}`;
}

const INCOMPLETE_STAGES: ReadonlySet<string> = new Set(['vector_candidates_incomplete', 'projection_pending', 'projection_status_unknown']);

/**
 * search/query's `Retrieval incomplete:` line, '' when no stage applies. With the
 * call's `coverage`, `projection_pending` is left out when no pending page could
 * match the query or the same pending count already showed within the window, and
 * otherwise the line says how many could.
 */
export function retrievalIncompleteLine(meta: Record<string, unknown> | null | undefined): string {
  const coverage = meta?.coverage as RetrievalCoverage | undefined;
  const total = coverage?.pending_projection, could = coverage?.could_affect?.pending_projection;
  const counted = typeof total === 'number' && typeof could === 'number' && !isPendingProjectionCappedZero(coverage);
  const stages = (Array.isArray(meta?.degraded) ? [...new Set((meta.degraded as Array<{ stage?: string }>).map(d => d?.stage))] : [])
    .filter((s): s is string => typeof s === 'string' && INCOMPLETE_STAGES.has(s))
    .filter(s => s !== 'projection_pending' || !counted || (could > 0 && admitAcrossCliCalls(`${cliBrainKey()}|projection_pending`, total)));
  if (!stages.length) return '';
  const scoped = counted && stages.includes('projection_pending') ? ` ${could} of ${total}${coverage?.capped ? '+' : ''} pending page(s) could match this query.` : '';
  return `Retrieval incomplete: ${stages.join(', ')}.${scoped}\n`;
}
