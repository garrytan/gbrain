/**
 * openclaw-gateway.ts — the conversation archive's reader for current OpenClaw (GST-2768).
 *
 * Current OpenClaw keeps live session rows and transcripts in per-agent SQLite owned by its Gateway; gbrain never
 * opens that file. It reads through the Gateway's RPCs, called with the documented CLI
 * (openclaw gateway call <method> --json --params <json>), which also owns the Gateway credential and device
 * pairing. Verified against OpenClaw 2026.11.3 (test/fixtures/openclaw-gateway/README.md):
 *
 *   - sessions.list {limit, offset}: rows with key, sessionId, agentId, chatType (direct | group | room), createdAt,
 *     updatedAt (epoch ms); paged by hasMore / nextOffset. Archived sessions are only listed with {archived: true}.
 *   - chat.history {sessionKey, limit, maxBytes, maxChars, offset}: messages {role, content (string or [{type: text, text}]),
 *     timestamp (epoch ms), __openclaw {id, seq}}; pages walk backward from the newest (hasMore / nextOffset), each
 *     page oldest first. It still reads an archived session by key. A reset in place keeps the sessionId and drops
 *     the earlier messages from this read. A page holds at most limit messages (up to 1000) within maxBytes (default
 *     512 KiB; since 2026.11 up to a 6 MiB ceiling, before that never above 512 KiB); a Gateway from before 2026.10
 *     refuses maxBytes as an unexpected property. What this read leaves out (the end of a long message, everything
 *     before a reset) comes from the calls in openclaw-full-text.ts.
 *
 * Every call is one openclaw process, and a process start costs far more than the Gateway's answer, so the reader
 * asks for the largest page the Gateway gives and reads up to HISTORY_CONCURRENCY sessions side by side. Pages of one
 * session stay in order, and the conversations come back in sessions.list order whichever read finished first.
 *   - Errors come back as a JSON envelope {ok: false, error: {type, code?, message, details?}}: a closed port is
 *     gateway_transport_error, a missing credential gateway_credentials_required, a wrong one gateway_request_error
 *     with details.code AUTH_*.
 *
 * Channel metadata: only the row's chatType counts, and only as one of the three documented values. The key's shape
 * and the derived kind / classification fields never do (a session created with a group-shaped key reads kind
 * group and chatType direct). Anything else is unknown, which the archive resolves owner-only.
 *
 * Failures throw archive_gateway_unreachable, archive_gateway_auth or archive_gateway_failed with the Gateway's
 * message redacted; the reader yields nothing before every read finished, and after a failure it starts no new read
 * and throws once the reads already running have ended, so a failed run changes no ledger row.
 */

import { execFileBounded } from '../bounded-child-exec.ts';
import { opError } from '../ops/contract.ts';
import { applyRedaction, planRedaction } from '../secret-scan.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { mergeMessageVoiceMetadata, utcTimestamp, type TranscriptMessage } from './types.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { extractExplicitVoiceIdentity } from '../voice-ref/identity.ts';
import type { ArchiveChannel } from './archive-day.ts';
import { extractOpenClawCronJobRaw } from './agent-noise-scrubber.ts';
import { conversationHash8 } from './archive-day.ts';
import { asRecord, cutCopies, HISTORY_MAX_CHARS, isReset, messageText, readEarlierStretches, rethrowConnection, wholeRow, type ArchiveGap, type CutCopy, type GatewayCall, type GatewayRow } from './openclaw-full-text.ts';
import { LibraryMarkTracker } from '../libraries/session-mark.ts';

export type GatewayErrorKind = 'unreachable' | 'auth' | 'failed' | 'audit_unavailable' | 'oversized' | 'invalid_response';

export class GatewayTransportError extends Error {
  readonly kind: GatewayErrorKind;
  readonly method: string;
  readonly gatewayVersion?: string;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  constructor(info: { kind: GatewayErrorKind; method: string; gatewayVersion?: string; exitCode?: number | null; timedOut?: boolean }) {
    super('openclaw gateway call ' + info.method + ' failed (' + info.kind + ')');
    this.name = 'GatewayTransportError';
    this.kind = info.kind;
    this.method = info.method;
    if (info.gatewayVersion) this.gatewayVersion = info.gatewayVersion;
    if (info.exitCode !== undefined) this.exitCode = info.exitCode;
    if (info.timedOut !== undefined) this.timedOut = info.timedOut;
  }
}

export interface GatewayCallOptions {
  timeoutMs?: number;
  hardDeadlineMs?: number;
  termGraceMs?: number;
  maxOutputBytes?: number;
}

export interface GatewayTransport {
  call(method: string, params: Record<string, unknown>, callOpts?: GatewayCallOptions): Promise<unknown>;
}

export interface GatewayConversation {
  harness: 'openclaw';
  /** The session id: one identity whether the Gateway or a session file read it. */
  conversationKey: string;
  /** The session key, for the group principal and label only. */
  scopeKey: string;
  via: 'gateway';
  channel: ArchiveChannel;
  /** Messages an earlier release archived cut, and the ids of those OpenClaw still returned cut. */
  shortened?: { copies: CutCopy[]; cut: string[] };
  session: { meta: { harness: 'openclaw'; sessionId: string; startedAt?: string; raw: Record<string, unknown> }; messages: TranscriptMessage[]; filteredMessageIds?: string[] };
}

const LIST_PAGE = 100;
const HISTORY_PAGE = 1000;
const HISTORY_MAX_BYTES = 4 * 1024 * 1024;
const HISTORY_CONCURRENCY = 4;
const MAX_PAGES = 10_000;

/** Redact and bound text that came from the Gateway before it reaches a message, a log or a receipt. */
export function redactGatewayText(text: string): string {
  const clean = applyRedaction(planRedaction(sanitizeForJsonb(text), { highEntropy: true, labeledCredentials: true }));
  return clean.length > 500 ? clean.slice(0, 500) + '...' : clean;
}

function gatewayError(kind: 'unreachable' | 'auth' | 'failed', detail: string): Error {
  const message = redactGatewayText(detail);
  if (kind === 'unreachable') {
    return opError('archive_gateway_unreachable', 'The OpenClaw Gateway did not answer, so no OpenClaw conversation was archived this run: ' + message,
      'Start the Gateway (openclaw gateway) or point gbrain at it (GBRAIN_OPENCLAW_GATEWAY_URL), then rerun gbrain transcripts archive run.',
      { retryable: true, fix: { argv: ['openclaw', 'health', '--json'], consent: [], actor: 'agent', why: 'Shows whether the local OpenClaw Gateway is running, read-only.', requires_exclusive: false } });
  }
  if (kind === 'auth') {
    return opError('archive_gateway_auth', 'The OpenClaw Gateway refused gbrain\'s credential, so no OpenClaw conversation was archived this run: ' + message,
      'Ask the user to give gbrain the Gateway token (GBRAIN_OPENCLAW_GATEWAY_TOKEN, or gateway.auth in the OpenClaw config on this machine), then rerun gbrain transcripts archive run.',
      { fix: { argv: ['openclaw', 'gateway', 'call', 'health', '--json'], consent: [], actor: 'user', why: 'Checks that the Gateway accepts the configured credential, read-only.', requires_exclusive: false } });
  }
  return opError('archive_gateway_failed', 'The OpenClaw Gateway returned an error, so no OpenClaw conversation was archived this run: ' + message,
    'Rerun gbrain transcripts archive run; if it repeats, run gbrain transcripts archive status --json and report the message.', { retryable: true });
}

/** One CLI result: the parsed document, or the stable archive error for its error envelope. */
export function parseGatewayCliOutput(stdout: string, exitCode: number | null): unknown {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout.trim());
  } catch {
    throw gatewayError('unreachable', 'openclaw gateway call exited ' + String(exitCode) + ' without a JSON result: ' + stdout.trim().slice(0, 300));
  }
  const rec = doc && typeof doc === 'object' ? doc as Record<string, unknown> : null;
  if ((!rec || rec.ok !== false) && (exitCode === 0 || exitCode === null)) return doc;
  if (!rec || rec.ok !== false) throw gatewayError('failed', 'openclaw gateway call exited ' + String(exitCode) + ': ' + stdout.trim().slice(0, 300));
  const err = (rec.error && typeof rec.error === 'object' ? rec.error : {}) as Record<string, unknown>;
  const type = String(err.type ?? '');
  const message = String(err.message ?? 'no detail');
  const details = (err.details && typeof err.details === 'object' ? err.details : {}) as Record<string, unknown>;
  if (type === 'gateway_transport_error') throw gatewayError('unreachable', message);
  if (type === 'gateway_credentials_required' || /^AUTH_/.test(String(details.code ?? '')) || /unauthori[sz]ed|forbidden/i.test(message)) throw gatewayError('auth', message);
  throw gatewayError('failed', message);
}

const SAFE_GATEWAY_VERSION_RE = /^[0-9]{1,4}\.[0-9]{1,3}\.[0-9]{1,3}(?:-[a-z0-9.]{1,24})?$/i;
const AUDIT_UNAVAILABLE_CODE_RE = /^(?:METHOD_NOT_FOUND|UNKNOWN_METHOD|NOT_IMPLEMENTED|UNSUPPORTED_METHOD|AUDIT_DISABLED|AUDIT_UNAVAILABLE|LEDGER_DISABLED|LEDGER_UNAVAILABLE|FEATURE_DISABLED)$/i;
const AUDIT_UNAVAILABLE_MSG_RE = /\b(?:unknown method|method not found|not implemented|unsupported method|logging\.audit|audit[^\n]{0,40}(?:disabled|unavailable)|ledger[^\n]{0,40}(?:disabled|unavailable))\b/i;
const AUTH_ERROR_CODE_RE = /^(?:AUTH_|UNAUTHORIZED|FORBIDDEN)/i;
const AUTH_ERROR_MSG_RE = /\b(?:unauthori[sz]ed|forbidden|missing scope|insufficient scope|operator\.read)\b/i;
const POST_KILL_SETTLE_RESERVE_MS = 1_000;

function extractSafeGatewayVersion(rec: Record<string, unknown> | null): string | undefined {
  const gw = rec?.gateway && typeof rec.gateway === 'object' ? rec.gateway as Record<string, unknown> : null;
  const v = typeof gw?.version === 'string' ? gw.version.trim() : '';
  return SAFE_GATEWAY_VERSION_RE.test(v) ? v : undefined;
}

export function parseGatewayCliOutputStructured(stdout: string, exitCode: number | null, method: string): unknown {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout.trim());
  } catch {
    if (exitCode === 0) throw new GatewayTransportError({ kind: 'invalid_response', method, exitCode });
    throw new GatewayTransportError({ kind: exitCode !== null && exitCode > 0 ? 'failed' : 'unreachable', method, exitCode });
  }
  const rec = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as Record<string, unknown> : null;
  const gatewayVersion = extractSafeGatewayVersion(rec);
  if (rec && rec.ok !== false && (exitCode === 0 || exitCode === null)) return doc;
  if (!rec) {
    throw new GatewayTransportError({ kind: exitCode === 0 ? 'invalid_response' : 'failed', method, exitCode });
  }
  if (rec.ok !== false) {
    throw new GatewayTransportError({ kind: 'failed', method, gatewayVersion, exitCode });
  }
  const err = (rec.error && typeof rec.error === 'object' ? rec.error : {}) as Record<string, unknown>;
  const type = String(err.type ?? '');
  const code = String(err.code ?? '');
  const message = String(err.message ?? '');
  const details = (err.details && typeof err.details === 'object' ? err.details : {}) as Record<string, unknown>;
  const detailsCode = String(details.code ?? '');
  if (type === 'gateway_transport_error') {
    throw new GatewayTransportError({ kind: 'unreachable', method, gatewayVersion, exitCode });
  }
  if (type === 'gateway_credentials_required' || AUTH_ERROR_CODE_RE.test(detailsCode) || AUTH_ERROR_CODE_RE.test(code) || AUTH_ERROR_MSG_RE.test(message)) {
    throw new GatewayTransportError({ kind: 'auth', method, gatewayVersion, exitCode });
  }
  if (type === 'method_not_found' || type === 'unsupported_method' || AUDIT_UNAVAILABLE_CODE_RE.test(code) || AUDIT_UNAVAILABLE_CODE_RE.test(detailsCode) || AUDIT_UNAVAILABLE_MSG_RE.test(message)) {
    throw new GatewayTransportError({ kind: 'audit_unavailable', method, gatewayVersion, exitCode });
  }
  throw new GatewayTransportError({ kind: 'failed', method, gatewayVersion, exitCode });
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** The parent variables the openclaw child gets: where binaries and the home folder are, and the locale. */
const CHILD_ENV_ALLOW = new Set(['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES']);

/** The default transport: the documented CLI on this machine. The token, when gbrain holds one, goes through the environment, never argv. */
export function cliGatewayTransport(opts: {
  bin?: string; url?: string; token?: string; timeoutMs?: number;
  /** Largest stdout the child may write before it is stopped (default 256 MiB). Internal: tests pass a small bound. */
  maxOutputBytes?: number;
  hardDeadlineMs?: number;
  termGraceMs?: number;
  structuredErrors?: boolean;
  /** Test seam: the child launcher (default execFileBounded: array arguments, no shell, SIGKILL after the TERM grace). */
  spawn?: typeof execFileBounded;
} = {}): GatewayTransport {
  const bin = opts.bin ?? 'openclaw';
  const defaultMaxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const launch = opts.spawn ?? execFileBounded;
  const structuredErrors = opts.structuredErrors === true;
  // OpenClaw's own OPENCLAW_GATEWAY_URL/_TOKEN count when gbrain's are unset: a working-folder .env cannot set them (env-trust).
  const { GBRAIN_OPENCLAW_GATEWAY_URL, GBRAIN_OPENCLAW_GATEWAY_TOKEN, OPENCLAW_GATEWAY_URL, OPENCLAW_GATEWAY_TOKEN } = process.env;
  const url = opts.url ?? GBRAIN_OPENCLAW_GATEWAY_URL ?? OPENCLAW_GATEWAY_URL;
  const urlVar = opts.url !== undefined || GBRAIN_OPENCLAW_GATEWAY_URL !== undefined ? 'GBRAIN_OPENCLAW_GATEWAY_URL' : 'OPENCLAW_GATEWAY_URL';
  const token = opts.token ?? GBRAIN_OPENCLAW_GATEWAY_TOKEN ?? OPENCLAW_GATEWAY_TOKEN;
  const defaultTimeoutMs = opts.timeoutMs ?? 60_000;
  return {
    call(method, params, callOpts) {
      if (url && !/^(wss?|https?):\/\/[^\s]+$/i.test(url)) {
        if (structuredErrors) return Promise.reject(new GatewayTransportError({ kind: 'failed', method }));
        return Promise.reject(gatewayError('failed', urlVar + ' must use the ws, wss, http or https scheme; nothing was run'));
      }
      const requestedTimeoutMs = Math.max(50, Math.floor(callOpts?.timeoutMs ?? defaultTimeoutMs));
      const maxOutputBytes = callOpts?.maxOutputBytes ?? defaultMaxOutputBytes;
      const hardDeadlineMs = callOpts?.hardDeadlineMs ?? opts.hardDeadlineMs;
      let rpcTimeoutMs = requestedTimeoutMs;
      let execTimeoutMs = requestedTimeoutMs + 10_000;
      let termGraceMs = callOpts?.termGraceMs ?? opts.termGraceMs;
      if (hardDeadlineMs !== undefined) {
        const cappedHard = Math.max(0, Math.floor(hardDeadlineMs));
        const effectiveGrace = termGraceMs ?? Math.min(2_000, Math.max(100, Math.floor(Math.max(0, cappedHard - POST_KILL_SETTLE_RESERVE_MS) / 4)));
        const availableExecMs = cappedHard - effectiveGrace - POST_KILL_SETTLE_RESERVE_MS;
        if (availableExecMs < 50) {
          if (structuredErrors) return Promise.reject(new GatewayTransportError({ kind: 'unreachable', method, timedOut: true }));
          return Promise.reject(gatewayError('unreachable', 'openclaw gateway call deadline exceeded before launch'));
        }
        termGraceMs = effectiveGrace;
        rpcTimeoutMs = Math.max(50, Math.min(requestedTimeoutMs, availableExecMs));
        execTimeoutMs = Math.min(availableExecMs, rpcTimeoutMs + 1_000);
      }
      const args = ['gateway', 'call', method, '--json', '--params', JSON.stringify(params), '--timeout', String(rpcTimeoutMs)];
      // The URL goes through OPENCLAW_GATEWAY_URL: OpenClaw refuses a --url override whose credential comes only from
      // the environment (gateway_credentials_required, 2026.10.9 and 2026.11.3), and accepts the environment pair.
      // Only the allow-listed parent variables pass, so no inherited OPENCLAW_* value (a cwd .env's included) redirects the child.
      const env: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && CHILD_ENV_ALLOW.has(k)) env[k] = v;
      if (url) env.OPENCLAW_GATEWAY_URL = url;
      if (token) env.OPENCLAW_GATEWAY_TOKEN = token;
      return launch(bin, args, {
        env,
        timeout: execTimeoutMs,
        maxBuffer: maxOutputBytes,
        killTree: true,
        ...(termGraceMs !== undefined ? { termGraceMs } : {}),
      }).then(({ error, stdout }) => {
        const code = error && typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code : null;
        if (structuredErrors) {
          if (code === 'ENOENT') throw new GatewayTransportError({ kind: 'unreachable', method });
          if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new GatewayTransportError({ kind: 'oversized', method });
          if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || Boolean((error as { killed?: boolean } | null)?.killed)) {
            throw new GatewayTransportError({ kind: 'unreachable', method, timedOut: true });
          }
          const outText = String(stdout);
          if (Buffer.byteLength(outText, 'utf8') > maxOutputBytes) {
            throw new GatewayTransportError({ kind: 'oversized', method });
          }
          return parseGatewayCliOutputStructured(outText, error ? (typeof error.code === 'number' ? error.code : 1) : 0, method);
        }
        if (code === 'ENOENT') throw gatewayError('unreachable', bin + ' is not on PATH');
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw gatewayError('failed', 'openclaw gateway call wrote more than ' + maxOutputBytes + ' bytes, so it was stopped and nothing it wrote was read');
        return parseGatewayCliOutput(String(stdout), error ? (typeof error.code === 'number' ? error.code : 1) : 0);
      });
    },
  };
}

/** The verified channel of one sessions.list row. */
export function gatewayChannel(row: Record<string, unknown>): ArchiveChannel {
  const key = String(row.key ?? '');
  const cronJob = extractOpenClawCronJobRaw(key);
  const chatType = row.chatType;
  if (chatType !== 'direct' && chatType !== 'group' && chatType !== 'room') {
    return { verified: false, ...(cronJob ? { cronJob } : {}) };
  }
  return { chatType, verified: true, ...(cronJob ? { cronJob } : {}) };
}

function messageTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return typeof value === 'string' ? utcTimestamp(value) : '';
}

/** Calls the Gateway without a parameter it refused before: one from before 2026.10 knows no maxBytes, and another may allow fewer characters. */
function tolerantCall(transport: GatewayTransport): GatewayCall {
  const refused = new Set<string>();
  const call: GatewayCall = async (method, params) => {
    const sent = Object.fromEntries(Object.entries(params).filter(([k]) => !refused.has(method + '.' + k)));
    try {
      return await transport.call(method, sent);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      const refusal = e.code === 'archive_gateway_failed' ? /\binvalid [a-z.]+ params\b.*\b(maxBytes|maxChars)\b/i.exec(String(e.message))?.[1] : undefined;
      if (!refusal || !(refusal in sent)) throw err;
      refused.add(method + '.' + refusal);
      return call(method, params);
    }
  };
  return call;
}

interface HistoryRead { sessionId?: string; messages: TranscriptMessage[]; copies: CutCopy[]; cut: string[]; gaps: Array<Omit<ArchiveGap, 'conversationKey'>> }

async function readHistory(call: GatewayCall, sessionKey: string, span: { sinceMs?: number; archivedUntilMs?: number }): Promise<HistoryRead> {
  const page = async (at: { offset?: number; messageId?: string }) =>
    asRecord(await call('chat.history', { sessionKey, limit: HISTORY_PAGE, ...at, maxBytes: HISTORY_MAX_BYTES, maxChars: HISTORY_MAX_CHARS }));
  const rowsOf = (p: Record<string, unknown>): GatewayRow[] => (Array.isArray(p.messages) ? p.messages.map(asRecord) : []);
  const pages: Array<Record<string, unknown>> = [];
  let offset = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    const next = await page(offset ? { offset } : {});
    pages.push(next);
    if (next.hasMore !== true || typeof next.nextOffset !== 'number' || next.nextOffset <= offset) break;
    offset = next.nextOffset;
  }
  const view = pages.reverse().flatMap(rowsOf);
  const earlier = await readEarlierStretches({ call, around: async messageId => { const p = await page({ messageId }); return { rows: rowsOf(p), older: typeof p.olderCursor === 'string' }; }, sessionKey, view, sinceMs: span.sinceMs, archivedUntilMs: span.archivedUntilMs });
  const gaps: HistoryRead['gaps'] = earlier.unread.map(u => ({ at: new Date(u.at).toISOString(), code: 'archive_messages_unread', message: u.why, ...(u.older ? { older: u.older } : {}), ...(u.retry ? { retry: u.retry } : {}) }));
  const copies: CutCopy[] = [];
  const cut: string[] = [];
  const seen = new Map<string, number>();
  const messages: TranscriptMessage[] = [];
  // The model starts over at a reset, so library text from before one is in no reply after it.
  let library = new LibraryMarkTracker();
  const rows = [...earlier.stretches, { rows: view, fromStart: true }].flatMap(s => s.rows.map((shown, i) => ({ shown, opens: i === 0, fromStart: s.fromStart })));
  for (const { shown, opens, fromStart } of rows) {
    const id = asRecord(shown.__openclaw).id;
    if (opens || isReset(shown)) library = new LibraryMarkTracker();
    library.observe(shown);
    if (shown.role !== 'user' && shown.role !== 'assistant') {
      if (typeof id === 'string' && !seen.has(id)) seen.set(id, -1);
      continue;
    }
    const { row: m, whole, retry } = typeof id === 'string' && seen.has(id) ? { row: shown, whole: true, retry: undefined } : await wholeRow(call, sessionKey, shown);
    if (m !== shown) library.observe(m);
    const text = messageText(m.content);
    const timestamp = messageTimestamp(m.timestamp);
    if (!text || !timestamp) {
      if (typeof id === 'string' && !seen.has(id)) seen.set(id, -1);
      continue;
    }
    const voice = extractExplicitVoiceIdentity(m);
    const voiceFields = voice.status === 'ok'
      ? { voiceRef: voice.value.voiceRef, ...(voice.value.originatingEvent ? { originatingEvent: voice.value.originatingEvent } : {}) }
      : voice.status === 'conflict'
        ? {
            voiceRefConflict: true as const,
            ...(voice.conflictedVoiceRefs?.length ? { voiceRefConflictRefs: voice.conflictedVoiceRefs } : {}),
          }
        : {};
    const said: TranscriptMessage = { role: shown.role, timestamp, text, ...voiceFields };
    const nextMsg = library.keep(said);
    if (!fromStart && said.role === 'assistant' && nextMsg === said && !(typeof id === 'string' && seen.has(id))) {
      gaps.push({ at: timestamp, code: 'archive_messages_unread', message: 'OpenClaw did not return the start of a conversation from before a reset, so its replies are left out: they may repeat text from a connected reference library', retry: true });
      continue;
    }
    if (typeof id === 'string') {
      const existingIdx = seen.get(id);
      if (existingIdx !== undefined) {
        if (existingIdx >= 0) {
          messages[existingIdx] = mergeMessageVoiceMetadata(messages[existingIdx]!, nextMsg);
        }
        continue;
      }
      seen.set(id, messages.length);
    }
    messages.push(nextMsg);
    if (nextMsg !== said) continue; // withheld: the archive keeps none of its text, whole or cut
    if (!whole) {
      cut.push(archiveMessageId(nextMsg));
      gaps.push({ at: timestamp, code: 'archive_message_cut', message: 'OpenClaw did not return the whole of a long message, so the archive holds only the part it returned', ...(retry ? { retry } : {}) });
    }
    copies.push(...cutCopies(shown.role, timestamp, m.content));
  }
  const sessionId = pages.map(p => p.sessionId).find((v): v is string => typeof v === 'string');
  return { ...(sessionId ? { sessionId } : {}), messages, copies, cut, gaps };
}

/** The gap of a Gateway that refuses to list the sessions put away in it (one from before it could). */
export const SESSIONS_UNLISTED = 'OpenClaw did not list the sessions archived in it, so what was said in them could not be checked';

export function openclawGatewayReader(opts: { transport?: GatewayTransport } = {}) {
  const transport = opts.transport ?? cliGatewayTransport();
  return {
    harness: 'openclaw' as const,
    name: 'openclaw-gateway',
    async list(listOpts: { sinceMs?: number; archivedUntilMs?: number; includeArchived?: boolean; onGap?: (gap: ArchiveGap) => void } = {}): Promise<GatewayConversation[]> {
      const call = tolerantCall(transport);
      const byKey = new Map<string, Record<string, unknown>>();
      for (const archived of listOpts.includeArchived ? [false, true] : [false]) {
        let offset = 0;
        for (let i = 0; i < MAX_PAGES; i++) {
          let page: Record<string, unknown>;
          try {
            page = asRecord(await call('sessions.list', { limit: LIST_PAGE, ...(archived ? { archived } : {}), ...(offset ? { offset } : {}) }));
          } catch (err) {
            rethrowConnection(err);
            if (!archived) throw err;
            listOpts.onGap?.({ conversationKey: '', at: new Date().toISOString(), code: 'archive_messages_unread', message: SESSIONS_UNLISTED, older: true, retry: true });
            break;
          }
          for (const row of (Array.isArray(page.sessions) ? page.sessions : []).map(asRecord)) if (!byKey.has(String(row.key))) byKey.set(String(row.key), row);
          if (page.hasMore !== true || typeof page.nextOffset !== 'number' || page.nextOffset <= offset) break;
          offset = page.nextOffset;
        }
      }
      const wanted = [...byKey.values()].filter(row => {
        if (typeof row.key !== 'string' || !row.key) return false;
        const updated = typeof row.updatedAt === 'number' ? row.updatedAt : null;
        return listOpts.sinceMs === undefined || updated === null || updated >= listOpts.sinceMs;
      });
      const histories: Array<Awaited<ReturnType<typeof readHistory>>> = new Array(wanted.length);
      let next = 0;
      let failure: { error: unknown } | null = null;
      const worker = async () => {
        while (!failure && next < wanted.length) {
          const i = next++;
          try {
            histories[i] = await readHistory(call, String(wanted[i]!.key), listOpts);
          } catch (error) {
            failure ??= { error };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(HISTORY_CONCURRENCY, wanted.length) }, worker));
      if (failure) throw (failure as { error: unknown }).error;
      const out: GatewayConversation[] = [];
      for (const [i, row] of wanted.entries()) {
        const key = String(row.key);
        const history = histories[i]!;
        const sessionId = typeof row.sessionId === 'string' ? row.sessionId : history.sessionId ?? key;
        for (const gap of history.gaps) listOpts.onGap?.({ conversationKey: sessionId, ...gap });
        if (history.messages.length === 0) continue;
        out.push({
          harness: 'openclaw',
          conversationKey: sessionId,
          scopeKey: key,
          via: 'gateway',
          ...(history.copies.length || history.cut.length ? { shortened: { copies: history.copies, cut: history.cut } } : {}),
          channel: gatewayChannel(row),
          session: {
            meta: {
              harness: 'openclaw',
              sessionId,
              startedAt: history.messages[0]!.timestamp,
              raw: { session_id: sessionId, conversation: conversationHash8('openclaw', key), agent_id: typeof row.agentId === 'string' ? row.agentId : null, chat_type: typeof row.chatType === 'string' ? row.chatType : null },
            },
            messages: history.messages,
            ...(history.copies.length ? { filteredMessageIds: history.copies.map(c => c.id) } : {}),
          },
        });
      }
      return out;
    },
  };
}
