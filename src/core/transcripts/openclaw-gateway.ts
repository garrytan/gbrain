/**
 * openclaw-gateway.ts — the conversation archive's reader for current OpenClaw (GST-2768).
 *
 * Current OpenClaw keeps live session rows and transcripts in per-agent SQLite owned by its Gateway; gbrain never
 * opens that file. It reads through the Gateway's RPCs, called with the documented CLI
 * (openclaw gateway call <method> --json --params <json>), which also owns the Gateway credential and device
 * pairing. Verified against OpenClaw 2026.11.3 (test/fixtures/openclaw-gateway/README.md):
 *
 *   - sessions.list {limit, offset}: rows with key, sessionId, agentId, chatType (direct | group | room), createdAt,
 *     updatedAt (epoch ms); paged by hasMore / nextOffset. Archived sessions are not listed, and the call takes no
 *     parameter that lists them.
 *   - chat.history {sessionKey, limit, maxBytes, offset}: messages {role, content (string or [{type: text, text}]),
 *     timestamp (epoch ms), __openclaw {id, seq}}; pages walk backward from the newest (hasMore / nextOffset), each
 *     page oldest first. It still reads an archived session by key. A reset in place keeps the sessionId and drops
 *     the earlier messages from this read (openclaw-before-reset.ts gets them). A page holds at most limit messages (up to 1000) within maxBytes (default
 *     512 KiB; since 2026.11 up to a 6 MiB ceiling, before that never above 512 KiB); a Gateway from before 2026.10
 *     refuses maxBytes as an unexpected property. Every text is cut at 8,000 characters unless the call names maxChars
 *     (500,000 at most), and a message over 128 KiB is only named; both carry __openclaw.truncated (#13413).
 *   - chat.message.get {sessionKey, messageId, maxChars}: one message whole, up to 8,000,000 characters a text.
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
import { archiveMessageId } from './archive-message-id.ts';
import { mergeMessageVoiceMetadata, setFilteredMessages, utcTimestamp, type TranscriptMessage } from './types.ts';
import { CUT_MARK } from './saved-turns.ts';
import { extractExplicitVoiceIdentity } from '../voice-ref/identity.ts';
import type { ArchiveChannel } from './archive-day.ts';
import { extractOpenClawCronJobRaw } from './agent-noise-scrubber.ts';
import { conversationHash8 } from './archive-day.ts';
import { LibraryMarkTracker } from '../libraries/session-mark.ts';
import { isResetRow, readBeforeReset } from './openclaw-before-reset.ts';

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
  session: { meta: { harness: 'openclaw'; sessionId: string; startedAt?: string; raw: Record<string, unknown> }; messages: TranscriptMessage[]; filteredMessageIds?: string[] };
}

const LIST_PAGE = 100;
const HISTORY_PAGE = 1000;
const HISTORY_MAX_BYTES = 4 * 1024 * 1024;
const HISTORY_MAX_CHARS = 500_000;
const MESSAGE_MAX_CHARS = 8_000_000;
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

function messageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text' && typeof (b as Record<string, unknown>).text === 'string')
    .map(b => String(b.text))
    .filter(t => t.trim())
    .join('\n')
    .trim();
}

function messageTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return typeof value === 'string' ? utcTimestamp(value) : '';
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});

/** What this Gateway takes: one from before 2026.10 refuses maxBytes as an unexpected property. */
interface HistoryBudget { maxBytes?: number; maxChars?: number }

async function historyPage(transport: GatewayTransport, budget: HistoryBudget, sessionKey: string, from: { offset?: number; messageId?: string }): Promise<Record<string, unknown>> {
  for (;;) {
    const asked = { ...budget };
    try {
      return asRecord(await transport.call('chat.history', { sessionKey, limit: HISTORY_PAGE, ...from, ...asked }));
    } catch (err) {
      const e = err as { code?: string; message?: string };
      const properties = [...String(e.message).matchAll(/unexpected property '?(\w+)/g)].map(m => m[1]);
      const refused = (['maxBytes', 'maxChars'] as const).filter(name => asked[name] !== undefined && properties.includes(name));
      if (e.code !== 'archive_gateway_failed' || !refused.length) throw err;
      for (const name of refused) delete budget[name];
    }
  }
}

const CUT_CHARS = 8_000;
const OMITTED = '[chat.history omitted: message too large]';

/** The row with its whole text, or as it is (`left` true) when chat.history shortened it and this Gateway cannot return the message whole. */
async function wholeRow(transport: GatewayTransport, sessionKey: string, row: Record<string, unknown>): Promise<{ m: Record<string, unknown>; left?: true }> {
  const { id, truncated, truncatedField } = asRecord(row.__openclaw);
  // A tool payload shortened beside the text names its field.
  if (truncated !== true || truncatedField !== undefined) return { m: row };
  if (typeof id !== 'string') return { m: row, left: true };
  try {
    const answer = asRecord(await transport.call('chat.message.get', { sessionKey, messageId: id, maxChars: MESSAGE_MAX_CHARS }));
    const { content, __openclaw } = asRecord(answer.message);
    if (answer.ok !== true || !(typeof content === 'string' || Array.isArray(content))) return { m: row, left: true };
    const stillCut = asRecord(__openclaw).truncated === true && messageText(content).includes(CUT_MARK);
    return { m: { ...row, content }, ...(stillCut ? { left: true } : {}) };
  } catch (err) {
    if ((err as { code?: string }).code !== 'archive_gateway_failed') throw err;
    return { m: row, left: true };
  }
}

/** The texts an earlier release archived of this message, which the whole text replaces on the day's page. */
function cutTexts(content: unknown, omitted: boolean): string[] {
  const cut = (text: string) => (text.length <= CUT_CHARS ? text : text.slice(0, /[\uD800-\uDBFF]/.test(text[CUT_CHARS - 1]!) ? CUT_CHARS - 1 : CUT_CHARS) + CUT_MARK);
  const whole = messageText(content);
  const shown = messageText(typeof content === 'string' ? cut(content)
    : Array.isArray(content) && content.map(b => { const { text } = asRecord(b); return typeof text === 'string' ? { ...asRecord(b), text: cut(text) } : b; }));
  return [...(shown === whole ? [] : [shown]), ...(omitted ? [OMITTED] : [])];
}

async function readHistory(transport: GatewayTransport, budget: HistoryBudget, sessionKey: string, sinceMs?: number): Promise<{ sessionId?: string; messages: TranscriptMessage[]; cut: TranscriptMessage[]; left: boolean }> {
  const pages: Array<Record<string, unknown>> = [];
  let offset = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await historyPage(transport, budget, sessionKey, offset ? { offset } : {});
    pages.push(page);
    if (page.hasMore !== true || typeof page.nextOffset !== 'number' || page.nextOffset <= offset) break;
    offset = page.nextOffset;
  }
  const seen = new Map<string, number>();
  const messages: TranscriptMessage[] = [];
  const cut: TranscriptMessage[] = [];
  const rowsOf = (page: Record<string, unknown>) => (Array.isArray(page.messages) ? page.messages.map(asRecord) : []);
  const view = pages.reverse().map(rowsOf);
  const earlier = await readBeforeReset({
    call: (method, params) => transport.call(method, params), sessionKey, view: view.flat(), sinceMs,
    around: async messageId => rowsOf(await historyPage(transport, budget, sessionKey, { messageId })),
  });
  let someLeft = earlier.unread;
  let library = new LibraryMarkTracker();
  for (const rows of [earlier.rows, ...view]) {
    for (const row of rows) {
      if (isResetRow(row)) library = new LibraryMarkTracker();
      const { m, left } = row.role === 'user' || row.role === 'assistant' ? await wholeRow(transport, sessionKey, row) : { m: row };
      library.observe(m);
      const id = asRecord(m.__openclaw).id;
      if (m.role !== 'user' && m.role !== 'assistant') {
        if (typeof id === 'string' && !seen.has(id)) seen.set(id, -1);
        continue;
      }
      const text = messageText(m.content);
      const timestamp = messageTimestamp(m.timestamp);
      if (left) someLeft = true;
      if (timestamp && (!left || m !== row)) for (const shown of cutTexts(m.content, m !== row)) cut.push({ role: m.role, timestamp, text: shown });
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
      const nextMsg: TranscriptMessage = library.keep({ role: m.role, timestamp, text, ...voiceFields });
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
    }
  }
  const sessionId = pages.map(p => p.sessionId).find((v): v is string => typeof v === 'string');
  return { ...(sessionId ? { sessionId } : {}), messages, cut, left: someLeft };
}

export function openclawGatewayReader(opts: { transport?: GatewayTransport } = {}) {
  const transport = opts.transport ?? cliGatewayTransport();
  return {
    harness: 'openclaw' as const,
    name: 'openclaw-gateway',
    async list(listOpts: { sinceMs?: number; onUnread?: (kind: 'cut') => void } = {}): Promise<GatewayConversation[]> {
      const rows: Array<Record<string, unknown>> = [];
      let offset = 0;
      for (let i = 0; i < MAX_PAGES; i++) {
        const page = asRecord(await transport.call('sessions.list', { limit: LIST_PAGE, ...(offset ? { offset } : {}) }));
        for (const row of Array.isArray(page.sessions) ? page.sessions : []) rows.push(asRecord(row));
        if (page.hasMore !== true || typeof page.nextOffset !== 'number' || page.nextOffset <= offset) break;
        offset = page.nextOffset;
      }
      const wanted = rows.filter(row => {
        if (typeof row.key !== 'string' || !row.key) return false;
        const updated = typeof row.updatedAt === 'number' ? row.updatedAt : null;
        return listOpts.sinceMs === undefined || updated === null || updated >= listOpts.sinceMs;
      });
      const budget: HistoryBudget = { maxBytes: HISTORY_MAX_BYTES, maxChars: HISTORY_MAX_CHARS };
      const histories: Array<Awaited<ReturnType<typeof readHistory>>> = new Array(wanted.length);
      let next = 0;
      let failure: { error: unknown } | null = null;
      const worker = async () => {
        while (!failure && next < wanted.length) {
          const i = next++;
          try {
            histories[i] = await readHistory(transport, budget, String(wanted[i]!.key), listOpts.sinceMs);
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
        if (history.messages.length === 0) continue;
        if (history.left) listOpts.onUnread?.('cut');
        const sessionId = typeof row.sessionId === 'string' ? row.sessionId : history.sessionId ?? key;
        const conv: GatewayConversation = {
          harness: 'openclaw',
          conversationKey: sessionId,
          scopeKey: key,
          via: 'gateway',
          channel: gatewayChannel(row),
          session: {
            meta: {
              harness: 'openclaw',
              sessionId,
              startedAt: history.messages[0]!.timestamp,
              raw: { session_id: sessionId, conversation: conversationHash8('openclaw', key), agent_id: typeof row.agentId === 'string' ? row.agentId : null, chat_type: typeof row.chatType === 'string' ? row.chatType : null },
            },
            messages: history.messages,
            ...(history.cut.length ? { filteredMessageIds: history.cut.map(archiveMessageId) } : {}),
          },
        };
        setFilteredMessages(conv.session, history.cut);
        out.push(conv);
      }
      return out;
    },
  };
}
