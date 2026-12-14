/**
 * What the thin-client stdio bridge (remote-bridge.ts) says when it cannot
 * relay: transport failures on `tools/call` become one v1 `isError`
 * envelope, and on `tools/list` a JSON-RPC error whose `data` is the same
 * envelope. Host results never pass through here; they are relayed
 * byte-identical. Rules every builder keeps:
 *   - a per-reason fix (exhaustive over RemoteMcpErrorReason) that never names
 *     `gbrain remote doctor` (it needs admin scope) and never suggests adding
 *     a scope to this client;
 *   - a mutation keeps its write identity (`request_id`, `submission_status`)
 *     and gets the reconciliation it allows before any replay;
 *   - every string is stripped of URL userinfo, query and fragment.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { buildEnvelope, toolErrorResult, type Action, type RenderContext, type ToolResultShape } from '../core/agent-output.ts';
import type { OperationMeta } from '../core/ops/contract.ts';
import { isPersistenceIpcMutation } from '../core/persistence/ipc.ts';
import { pendingWriteHint } from '../core/persistence/health.ts';
import { pageBatchChildRequestIds } from '../core/persistence/page-batch-id.ts';
import { parseWriteRequestId } from '../core/persistence/preconditions.ts';
import { isTerminalWriteState, isWriteReceipt } from '../core/persistence/types.ts';
import { childRequestId, rememberBatchNext } from '../core/remember-batch.ts';
import type { RemoteMcpError } from '../core/remote-mcp-error.ts';
import { stripUrlSecrets, stripUrlSecretsDeep } from '../core/url-redact.ts';
import { VERSION } from '../version.ts';

export const BRIDGE_LOG_PREFIX = '[gbrain-bridge]';
const DOCS = 'docs/architecture/thin-client.md#stdio-bridge';
const DOCTOR: string[] = ['gbrain', 'doctor', '--json'];

/** Bounded retry for a read or an unsent call: at most this many tries, this far apart. */
export const BRIDGE_RETRY = { tries: 3, delay_s: 2 } as const;

/** An endpoint as a label: origin and path, never userinfo, query or fragment. */
export function endpointLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return stripUrlSecrets(url);
  }
}

interface ReasonFix { code: string; why: string; suggestion: string; fix?: Action; retryable: boolean; recovery: string }

const action = (a: Omit<Action, 'consent' | 'requires_exclusive'>): Action => ({ consent: [], requires_exclusive: false, ...a });

/** The per-reason row: what failed, what to do about it, and whether a retry may help. */
function reasonFix(e: RemoteMcpError, opts: { clientId?: string; timeoutMs: number; read: boolean }): ReasonFix {
  const doctor = (why: string) => action({ argv: DOCTOR, actor: 'user', why });
  const retry = `Retry up to ${BRIDGE_RETRY.tries} times, ${BRIDGE_RETRY.delay_s} s apart; if it still fails, run the fix.`;
  switch (e.reason) {
    case 'config':
      return { code: 'config_error', retryable: false, recovery: 'Nothing was sent. Fix the thin-client configuration, then start a new session.',
        why: 'This thin client has no usable remote credential (no remote_mcp config, or no client secret).',
        suggestion: 'Run gbrain init --mcp-only on this machine with the OAuth client the brain host issued, or set GBRAIN_REMOTE_CLIENT_SECRET in the env of this harness entry.',
        fix: action({ argv: ['gbrain', 'init', '--mcp-only'], actor: 'user', why: 'Writes the remote brain address and its OAuth client on this machine.' }) };
    case 'discovery':
    case 'token':
      return { code: 'unavailable', retryable: true, recovery: retry,
        why: `The brain host's OAuth ${e.reason === 'discovery' ? 'discovery' : '/token'} endpoint did not answer usefully.`,
        suggestion: 'Check that the brain host is up and its address is right; gbrain doctor --json on this machine probes it without needing admin scope.',
        fix: doctor('Read-only: probes the remote brain address, OAuth discovery and token mint from this machine.') };
    case 'rate_limited': {
      const wait = e.detail?.retry_after_s;
      return { code: 'rate_limited', retryable: true,
        recovery: `Wait ${wait !== undefined ? `${wait} s` : 'a few minutes'}, then retry the same call once.`,
        why: `The brain host's OAuth /token mint budget is spent (HTTP 429); it clears by itself${wait !== undefined ? ` in ${wait} s` : ''}.`,
        suggestion: 'Wait, then retry the same call. If this repeats, the host operator can raise GBRAIN_OAUTH_TOKEN_RATE_LIMIT_MAX.',
        fix: action({ argv: DOCTOR, actor: 'provider', why: 'After the wait, doctor confirms the token mint works again.', verify: { argv: DOCTOR } }) };
    }
    case 'auth':
    case 'auth_after_refresh': {
      if (e.detail?.code === 'access_member_disabled') {
        return { code: 'access_member_disabled', retryable: false, recovery: 'Retrying will not help until the host operator acts.',
          why: 'The brain host refused this client because the member its credential is bound to is disabled, removed or missing; the client itself is still valid.',
          suggestion: 'Ask the brain host\'s operator to enable the member, or to bind this client to an enabled member.',
          fix: action({ argv: ['gbrain', 'access', 'member', 'list', '--all'], actor: 'host_admin', why: 'Read-only, on the brain host: shows each member and whether it is disabled or removed.',
            user_message: 'The gbrain brain host refuses this client because the member it is bound to is disabled or removed. Can you ask the host\'s owner to enable that member, or bind this client to an enabled one?' }) };
      }
      const client = opts.clientId ? `OAuth client ${opts.clientId}` : "this thin client's OAuth client";
      return { code: 'invalid_client', retryable: false, recovery: 'Retrying will not help until the host owner acts.',
        why: `The brain host rejected ${client}: it was revoked, its secret changed, or it expired.`,
        suggestion: `Ask the brain host's owner to check ${client} and, if it was revoked, issue a replacement with the same scopes it had; then run gbrain init --mcp-only here with the new credential.`,
        fix: action({ argv: ['gbrain', 'auth', 'clients'], actor: 'host_admin', why: `Read-only, on the brain host: lists its OAuth clients, so the owner can see whether ${client} is still active.`,
          user_message: `The gbrain brain host no longer accepts ${client}. Can you ask the host's owner to check it and, if it was revoked, register a replacement with the same scopes, then run gbrain init --mcp-only on this machine with it?` }) };
    }
    case 'network': {
      if (e.detail?.kind === 'aborted') {
        return { code: 'cancelled', retryable: false, recovery: 'The caller cancelled this call; nothing to repair.', why: 'The call was cancelled before the host answered.', suggestion: 'Nothing to do; send the call again if it is still wanted.' };
      }
      if (e.detail?.kind === 'timeout') {
        const next = Math.ceil((opts.timeoutMs * 2) / 1000);
        return { code: 'timeout', retryable: opts.read,
          recovery: opts.read ? 'Retry once; a slow call can finish on a second try.' : 'Do not resend blindly: reconcile the write first (see fix).',
          why: `The brain host did not answer within the bridge's ${Math.round(opts.timeoutMs / 1000)} s call timeout.`,
          suggestion: `For slow calls such as think, raise the bridge timeout: add --timeout=${next}s to this harness entry's args (gbrain --timeout=${next}s serve).`,
          fix: action({ argv: ['gbrain', `--timeout=${next}s`, 'serve'], actor: 'user', why: 'The call timeout is a start flag of this bridge; change it in the harness entry and start a new session.' }) };
      }
      return { code: 'unavailable', retryable: true, recovery: retry,
        why: `The brain host could not be reached${e.detail?.status ? ` (HTTP ${e.detail.status})` : ''}.`,
        suggestion: 'Check that the brain host is up and reachable from this machine; gbrain doctor --json probes it without needing admin scope.',
        fix: doctor('Read-only: probes the remote brain address, OAuth discovery and token mint from this machine.') };
    }
    case 'parse':
    case 'tool_error':
      return { code: 'internal_error', retryable: false, recovery: 'Report it; retrying the same exchange gives the same answer.',
        why: 'The brain host answered with something this bridge could not read.', suggestion: 'Report it with the gbrain versions of this machine and the brain host.' };
    default: {
      const unreachable: never = e.reason;
      return unreachable;
    }
  }
}

/** What a lost acknowledgment allows before any replay, by what the operation is. */
export interface BridgeCallMeta {
  sentRequestId?: string;
  batchKind?: 'remember_items' | 'put_pages';
  batchSize?: number;
}

/** Single persistence mutations proven to normalize request_id via parseWriteRequestId() (excluding requireUuid-only skill ops and batch ops). */
const CANONICAL_SINGLE_WRITE_ID_OPS = new Set([
  'put_page', 'capture', 'delete_page', 'restore_page', 'revert_version', 'edit_page', 'append_page',
  'remember', 'forget', 'extract_facts',
  'add_tag', 'remove_tag', 'add_timeline_entry', 'add_link', 'remove_link',
  'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove', 'takes_rebuild',
]);

function tryCanonicalWriteUuid(raw: string): string | undefined {
  try { return parseWriteRequestId(raw); } catch { return undefined; }
}

function writeIdentity(e: RemoteMcpError, name: string, op: OperationMeta | undefined, render: RenderContext, call?: BridgeCallMeta): Partial<ReasonFix> & { extra: Record<string, unknown> } | null {
  const status = e.detail?.submission_status;
  const mutating = op ? op.mutating === true : true;
  if (!mutating || !status) return null;
  const rawRequestId = call?.sentRequestId ?? e.detail?.request_id;
  const redacted = rawRequestId !== undefined && stripUrlSecrets(rawRequestId) !== rawRequestId;
  const batchKind = call?.batchKind ?? (name === 'put_pages' ? 'put_pages' : undefined);
  const baseExtra: Record<string, unknown> = { submission_status: status };
  if (status === 'not_sent') {
    const safeNotSentId = !redacted ? rawRequestId : (batchKind !== 'remember_items' && rawRequestId && (batchKind === 'put_pages' || CANONICAL_SINGLE_WRITE_ID_OPS.has(name)) ? tryCanonicalWriteUuid(rawRequestId) : undefined);
    return { extra: { ...baseExtra, ...(safeNotSentId ? { request_id: safeNotSentId } : {}), side_effects: 'none' }, retryable: true, recovery: 'Nothing reached the brain host, so resending the same call is safe.' };
  }
  if (isPersistenceIpcMutation(name)) {
    const surfaceAllowsReceipts = render.surface !== 'verbs';
    const hostListKnown = render.isCallable(name);
    const canReadReceipt = surfaceAllowsReceipts && (render.isCallable('get_write_request') || !hostListKnown);
    const canList = surfaceAllowsReceipts && (render.isCallable('list_write_requests') || !hostListKnown);
    const canBatchPages = render.isCallable('put_pages') || (render.surface === 'full' && !hostListKnown);

    if (rawRequestId && batchKind === 'put_pages') {
      const canonicalBatchId = tryCanonicalWriteUuid(rawRequestId);
      const safeBatchId = !redacted ? rawRequestId : canonicalBatchId;
      const childIds = canonicalBatchId && call?.batchSize ? pageBatchChildRequestIds(canonicalBatchId, Math.min(call.batchSize, 50)) : [];
      if (safeBatchId) {
        const batchExtra = { ...baseExtra, detail: 'delivery_unknown', request_id: safeBatchId, ...(childIds.length ? { child_request_ids: childIds } : {}) };
        if (canBatchPages) {
          return { code: 'write_outcome_unknown', retryable: false, extra: batchExtra,
            why: 'put_pages reached the brain host, but its answer was lost, so whether the batch was accepted is unknown.',
            recovery: `Batch root IDs are not stored as a single write receipt. Check batch status first with put_pages using only request_id ${safeBatchId} (no pages), or replay the exact same put_pages call with request_id ${safeBatchId}; do not generate a new ID.`,
            fix: action({ mcp: { tool: 'put_pages', arguments: { request_id: safeBatchId } }, argv: childIds.length ? ['gbrain', 'write-request', '--', childIds[0]!] : ['gbrain', 'write-requests', '--json'], actor: 'agent',
              why: 'Read-only: put_pages with only request_id checks the batch\'s actual recorded child receipts without writing anything.' }) };
        }
        if (canReadReceipt && childIds.length) {
          return { code: 'write_outcome_unknown', retryable: false, extra: batchExtra,
            why: 'put_pages reached the brain host, but its answer was lost, so whether the batch was accepted is unknown.',
            recovery: `Batch root IDs are not stored as a single write receipt. Check the recorded child request_ids (${childIds.join(', ')}) with get_write_request first; do not generate a new ID.`,
            fix: action({ mcp: { tool: 'get_write_request', arguments: { request_id: childIds[0]! } }, argv: ['gbrain', 'write-request', '--', childIds[0]!], actor: 'agent',
              why: 'Read-only: checks an actual recorded child receipt for this batch before anything is resubmitted.' }) };
        }
      }
      if (!safeBatchId) {
        return { code: 'write_outcome_unknown', retryable: false, extra: { ...baseExtra, detail: 'delivery_unknown' },
          why: 'put_pages reached the brain host, but its answer was lost and its original request_id could not be echoed safely without redaction changing it, so whether the batch committed is unknown.',
          recovery: canList
            ? 'Outcome is unknown and the original request_id was omitted so redaction cannot alter it. Do not blindly resend under a redacted or new ID: check list_write_requests or reconcile your original put_pages request_id privately first.'
            : 'Outcome is unknown and the original request_id was omitted so redaction cannot alter it. Do not blindly resend under a redacted or new ID: reconcile your original put_pages request_id privately or ask the brain host owner to check gbrain write-requests first.',
          fix: canList
            ? action({ mcp: { tool: 'list_write_requests', arguments: {} }, argv: ['gbrain', 'write-requests', '--json'], actor: 'agent', why: 'Read-only: lists recent write receipts for this credential before anything is resubmitted.' })
            : action({ argv: DOCTOR, actor: 'host_admin', why: 'The brain host can tell whether the batch took effect; this client cannot echo the original request_id without altering it.', user_message: 'A put_pages call to the gbrain brain host lost its answer, so it is unknown whether it took effect. Can you check on the brain host before it is sent again?' }) };
      }
    }

    if (rawRequestId && batchKind === 'remember_items') {
      const childIds = call?.batchSize ? Array.from({ length: Math.min(call.batchSize, 20) }, (_, i) => childRequestId(rawRequestId, i)) : [];
      const batchExtra = { ...baseExtra, detail: 'delivery_unknown', ...(!redacted ? { request_id: rawRequestId } : {}), ...(childIds.length ? { child_request_ids: childIds } : {}) };
      const argv = childIds.length ? ['gbrain', 'write-request', '--', childIds[0]!] : ['gbrain', 'write-requests', '--json'];
      if (canReadReceipt && childIds.length) {
        return { code: 'write_outcome_unknown', retryable: false, extra: batchExtra,
          why: 'remember batch reached the brain host, but its answer was lost, so whether the items were accepted is unknown.',
          recovery: !redacted
            ? `Batch root IDs are not stored as a single receipt. Check the recorded child request_ids (${childIds.join(', ')}) with get_write_request first, or replay the exact same remember call with identical items and the exact original request_id (${rawRequestId}); do not generate a new ID.`
            : `Batch outcome is unknown and the original request_id was omitted so redaction cannot alter it. Check the recorded child request_ids (${childIds.join(', ')}) with get_write_request first, or replay the exact same remember call privately with identical items and your exact original unmodified request_id; never use a redacted or new ID.`,
          fix: action({ mcp: { tool: 'get_write_request', arguments: { request_id: childIds[0]! } }, argv, actor: 'agent',
            why: 'Read-only: checks an actual recorded child receipt for this remember batch (batch roots are not journaled).' }) };
      }
      return { code: 'write_outcome_unknown', retryable: false, extra: batchExtra,
        why: 'remember batch reached the brain host, but its answer was lost, so whether the items were accepted is unknown.',
        recovery: !redacted
          ? `This tool surface has no receipt-status tool: replay the exact same remember call with identical items and the exact original request_id ${rawRequestId} (never a new ID, never changed items), or ask the brain host to check the child request_ids${childIds.length ? ` (${childIds.join(', ')})` : ''} via gbrain write-request.`
          : `Batch outcome is unknown and the original request_id was omitted so redaction cannot alter it. Do not blindly resend under a redacted or new ID: replay the exact same remember call privately with identical items and your exact original unmodified request_id, or ask the brain host to check the child request_ids${childIds.length ? ` (${childIds.join(', ')})` : ''} via gbrain write-request.`,
        fix: action({ argv, actor: childIds.length ? 'agent' : 'host_admin',
          why: 'Read-only: checks the actual recorded child receipt(s) on the brain host; batch roots are not journaled.' }) };
    }

    if (rawRequestId && !batchKind) {
      const safeId = !redacted ? rawRequestId : (CANONICAL_SINGLE_WRITE_ID_OPS.has(name) ? tryCanonicalWriteUuid(rawRequestId) : undefined);
      if (safeId) {
        return { code: 'write_outcome_unknown', retryable: false, extra: { ...baseExtra, request_id: safeId, detail: 'delivery_unknown' },
          why: `${name} reached the brain host, but its answer was lost, so whether the write was accepted is unknown.`,
          recovery: canReadReceipt
            ? `Retry the same call with the same request_id (${safeId}), or check get_write_request first; do not generate a new ID.`
            : `This tool surface has no receipt-status tool: replay the exact same call with identical arguments and request_id ${safeId} (never a new ID, never changed arguments), or ask the brain host to run gbrain write-request -- ${safeId}.`,
          fix: action({ ...(canReadReceipt ? { mcp: { tool: 'get_write_request', arguments: { request_id: safeId } } } : {}), argv: ['gbrain', 'write-request', '--', safeId], actor: 'agent',
            why: 'Read-only: the receipt says whether the write committed; a resend with the same request_id returns that receipt instead of writing twice.' }) };
      }
      // Redaction would change rawRequestId and no proven canonical journal UUID exists for this operation: never emit the redacted key or advise a blind retry.
      return { code: 'write_outcome_unknown', retryable: false, extra: { ...baseExtra, detail: 'delivery_unknown' },
        why: `${name} reached the brain host, but its answer was lost and its original request_id could not be echoed safely without redaction changing it, so whether the write committed is unknown.`,
        recovery: canList
          ? 'Outcome is unknown and the original request_id was omitted so redaction cannot alter it. Do not blindly resend under a redacted or new ID: check list_write_requests or reconcile your original request privately first.'
          : 'Outcome is unknown and the original request_id was omitted so redaction cannot alter it. Do not blindly resend under a redacted or new ID: reconcile your original request privately or ask the brain host owner to check gbrain write-requests first.',
        fix: canList
          ? action({ mcp: { tool: 'list_write_requests', arguments: {} }, argv: ['gbrain', 'write-requests', '--json'], actor: 'agent', why: 'Read-only: lists recent write receipts for this credential before anything is resubmitted.' })
          : action({ argv: DOCTOR, actor: 'host_admin', why: 'The brain host can tell whether the call took effect; this client cannot echo the original request_id without altering it.', user_message: `A ${name} call to the gbrain brain host lost its answer, so it is unknown whether it took effect. Can you check on the brain host before it is sent again?` }) };
    }
    // Persistence mutations without a usable request_id are NOT safe to blindly resend (can duplicate appends/captures/facts).
    return { code: 'write_outcome_unknown', retryable: false, extra: { ...baseExtra, detail: 'delivery_unknown' },
      why: `${name} reached the brain host without a client request_id and its answer was lost, so whether the write committed is unknown.`,
      recovery: canList
        ? 'Do not blindly resend without a request_id: call list_write_requests to check whether the write landed first.'
        : 'Do not blindly resend without a request_id: ask the brain host owner to check gbrain write-requests before sending again.',
      fix: canList
        ? action({ mcp: { tool: 'list_write_requests', arguments: {} }, argv: ['gbrain', 'write-requests', '--json'], actor: 'agent', why: 'Read-only: lists recent write receipts for this credential before anything is resubmitted.' })
        : action({ argv: DOCTOR, actor: 'host_admin', why: 'The brain host can tell whether the call took effect; this client has no request_id or receipt list.', user_message: `A ${name} call to the gbrain brain host lost its answer without a request_id, so it is unknown whether it took effect. Can you check on the brain host before it is sent again?` }) };
  }
  const extra: Record<string, unknown> = { ...baseExtra, ...(!redacted && rawRequestId ? { request_id: rawRequestId } : {}) };
  if (op && op.idempotent !== false) {
    return { extra, retryable: true, recovery: `${name} is idempotent, so resending the same call once gives one effect.` };
  }
  if (name.startsWith('submit_')) {
    return { code: 'write_outcome_unknown', retryable: false, extra,
      why: `${name} reached the brain host, but its answer was lost, so whether the job was queued is unknown.`,
      recovery: 'Check list_jobs for the job before submitting it again; a resend can queue it twice.',
      fix: action({ mcp: { tool: 'list_jobs', arguments: {} }, argv: ['gbrain', 'jobs', 'list'], actor: 'agent', why: 'Read-only: shows whether the job was queued.' }) };
  }
  return { code: 'write_outcome_unknown', retryable: false, extra,
    why: `${name} reached the brain host, but its answer was lost${op ? '' : ' (this gbrain does not know that tool, so its effects are unknown)'}; whether it took effect is unknown.`,
    recovery: 'Do not resend: ask the brain host owner whether it took effect first.',
    fix: action({ argv: DOCTOR, actor: 'host_admin', why: 'The brain host can tell whether the call took effect; this client cannot.',
      user_message: `A ${name} call to the gbrain brain host lost its answer, so it is unknown whether it took effect. Can you check on the brain host before it is sent again?` }) };
}

export interface BridgeErrorContext { render: RenderContext; mcpUrl: string; clientId?: string; timeoutMs: number }

function envelope(e: RemoteMcpError, row: ReasonFix, extra: Record<string, unknown>, ctx: BridgeErrorContext, message: string): Record<string, unknown> {
  const env = buildEnvelope({ error: row.code, code: row.code, reason: e.reason, message, why: row.why, suggestion: row.suggestion, ...(row.fix ? { fix: row.fix } : {}),
    docs: DOCS, retryable: row.retryable }, ctx.render);
  return stripUrlSecretsDeep({ ...env, ...extra, recovery: row.recovery, mcp_url: endpointLabel(ctx.mcpUrl),
    ...(e.detail?.status ? { status: e.detail.status } : {}), ...(e.detail?.retry_after_s !== undefined ? { retry_after_s: e.detail.retry_after_s } : {}) });
}

/** A `tools/call` transport failure as the v1 `isError` result the agent reads. */
export function bridgeCallFailure(e: RemoteMcpError, name: string, op: OperationMeta | undefined, ctx: BridgeErrorContext, call?: BridgeCallMeta): ToolResultShape {
  const row = reasonFix(e, { clientId: ctx.clientId, timeoutMs: ctx.timeoutMs, read: op ? op.mutating !== true : false });
  const identity = writeIdentity(e, name, op, ctx.render, call);
  const merged: ReasonFix = identity ? { ...row, ...Object.fromEntries(Object.entries(identity).filter(([k]) => k !== 'extra')) } as ReasonFix : row;
  const message = `gbrain bridge could not relay ${name} to ${endpointLabel(ctx.mcpUrl)}: ${e.message}`;
  return toolErrorResult(envelope(e, merged, { stage: 'call', tool: name, ...(identity?.extra ?? {}) }, ctx, message) as never);
}

/**
 * Adjust a relayed host pending write result for bridge-level invariants:
 * - if the bridge auto-minted request_id because the caller omitted it, force retryable=false so resending the original unkeyed call cannot mint a second UUID and duplicate the write;
 * - if the bridge's session surface is narrower than the host, keep pending hints, fix.mcp, and deferred next truthful to this bridge's callable tools.
 */
export function rewriteBridgePendingResult<T extends { isError?: boolean; content: Array<{ type: string; text?: string; [k: string]: unknown }> }>(
  result: T,
  name: string,
  opts: { bridgeMintedId: boolean; narrowed: boolean; render: RenderContext; sentRequestId?: string },
): T {
  if (!isPersistenceIpcMutation(name) || (!opts.bridgeMintedId && !opts.narrowed)) return result;
  const first = result.content?.[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string' || !first.text.startsWith('{')) return result;
  let body: Record<string, unknown>;
  try { body = JSON.parse(first.text) as Record<string, unknown>; } catch { return result; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return result;
  const hostListKnown = opts.render.isCallable(name);
  const surfaceAllowsReceipts = opts.render.surface !== 'verbs';
  const canReadReceipt = surfaceAllowsReceipts && (opts.render.isCallable('get_write_request') || !hostListKnown);
  let changed = false;

  if (result.isError && isWriteReceipt(body.write_request) && !isTerminalWriteState(body.write_request.state)) {
    if (opts.bridgeMintedId && body.retryable !== false) { body.retryable = false; changed = true; }
    if (opts.narrowed) {
      const canReadApplied = canReadReceipt && opts.render.surface === 'full' && (opts.render.isCallable('get_write_request', { request_id: body.write_request.request_id, applied: true }) || !hostListKnown);
      const canBatchPages = opts.render.surface === 'full' && (opts.render.isCallable('put_pages') || !hostListKnown);
      const nextHint = pendingWriteHint(body.write_request, name, { transport: 'stdio', canReadReceipt, canReadApplied, canBatchPages });
      if (body.suggestion !== nextHint) { body.suggestion = nextHint; changed = true; }
      const fix = body.fix as Record<string, unknown> | undefined;
      const fixMcp = fix && typeof fix === 'object' ? (fix.mcp as { tool?: unknown; arguments?: Record<string, unknown> } | undefined) : undefined;
      if (fix && fixMcp?.tool === 'get_write_request' && (!canReadReceipt || (hostListKnown && !opts.render.isCallable('get_write_request', fixMcp.arguments)))) {
        const cleaned = { ...fix };
        const plainArgs = { request_id: body.write_request.request_id };
        if (canReadReceipt && (!hostListKnown || opts.render.isCallable('get_write_request', plainArgs))) {
          cleaned.mcp = { tool: 'get_write_request', arguments: plainArgs };
          body.fix = cleaned;
        } else {
          delete cleaned.mcp;
          if (cleaned.argv) { cleaned.next = 'tell_user_to_run'; body.fix = cleaned; } else delete body.fix;
        }
        changed = true;
      }
    }
  } else if (!result.isError && body.status === 'pending' && isWriteReceipt(body.receipt)) {
    const nextObj = body.next as Record<string, unknown> | undefined;
    if (!canReadReceipt && nextObj && typeof nextObj === 'object' && nextObj.tool === 'get_write_request') {
      body.next = {
        action: 'replay_same_request_id',
        request_id: body.receipt.request_id,
        cli: `gbrain write-request ${body.receipt.request_id}`,
        retry_after_ms: body.receipt.retry_after_ms ?? null,
      };
      changed = true;
    }
  } else if (name === 'remember' && Array.isArray(body.items) && typeof body.pending === 'number' && body.pending > 0 && opts.narrowed && !canReadReceipt) {
    const rawRoot = opts.sentRequestId ?? (typeof body.client_request_id === 'string' ? body.client_request_id : undefined) ?? (typeof body.request_id === 'string' ? body.request_id : undefined);
    const rewritten = rememberBatchNext({
      failed: typeof body.failed === 'number' ? body.failed : 0,
      pending: body.pending,
      canReadReceipt: false,
      rootId: rawRoot,
    });
    if (rewritten && body.next !== rewritten) { body.next = rewritten; changed = true; }
  }
  if (!changed) return result;
  return { ...result, content: [{ ...first, text: JSON.stringify(body) }, ...result.content.slice(1)] };
}

/** One secret-free stderr line when stdin EOF drain expires with an in-flight mutation: uses only journal-proven safe identity, never raw sensitive IDs or unjournaled batch roots. */
export function bridgeDrainExpiredLine(w: { tool: string; sentRequestId?: string; batchKind?: 'remember_items' | 'put_pages'; batchSize?: number }): string {
  const raw = w.sentRequestId;
  const redacted = raw !== undefined && stripUrlSecrets(raw) !== raw;
  const batchKind = w.batchKind ?? (w.tool === 'put_pages' ? 'put_pages' : undefined);
  const head = `${BRIDGE_LOG_PREFIX} code=write_outcome_unknown tool=${w.tool} submission_status=unknown`;
  if (isPersistenceIpcMutation(w.tool)) {
    if (raw && batchKind === 'put_pages') {
      const canonical = tryCanonicalWriteUuid(raw);
      const safeBatchId = !redacted ? raw : canonical;
      const firstChild = canonical && w.batchSize ? pageBatchChildRequestIds(canonical, 1)[0] : undefined;
      if (safeBatchId) {
        return stripUrlSecrets(`${head} request_id=${safeBatchId}${firstChild ? ` child_request_id=${firstChild}` : ''} fix="put_pages {request_id: '${safeBatchId}'}${firstChild ? ` or gbrain write-request -- ${firstChild}` : ''}"`);
      }
      return `${head} fix="reconcile your original put_pages request_id privately or ask the brain host owner to check gbrain write-requests before resending"`;
    }
    if (raw && batchKind === 'remember_items') {
      const firstChild = w.batchSize ? childRequestId(raw, 0) : undefined;
      return stripUrlSecrets(`${head}${!redacted ? ` request_id=${raw}` : ''}${firstChild ? ` child_request_id=${firstChild} fix="gbrain write-request -- ${firstChild}"` : ' fix="reconcile your original remember batch privately or ask the brain host owner to check gbrain write-requests before resending"'}`);
    }
    if (raw && !batchKind) {
      const safeId = !redacted ? raw : (CANONICAL_SINGLE_WRITE_ID_OPS.has(w.tool) ? tryCanonicalWriteUuid(raw) : undefined);
      if (safeId) return stripUrlSecrets(`${head} request_id=${safeId} fix="gbrain write-request -- ${safeId}"`);
      return `${head} fix="reconcile your original request privately or ask the brain host owner to check gbrain write-requests before resending"`;
    }
    return `${head} fix="ask the brain host owner to check gbrain write-requests before resending"`;
  }
  return stripUrlSecrets(`${head}${!redacted && raw ? ` request_id=${raw}` : ''} fix="ask the brain host owner whether it took effect before resending"`);
}

/** The stage a `tools/list` failure stopped at. */
function listStage(e: RemoteMcpError): string {
  switch (e.reason) {
    case 'config': return 'config';
    case 'discovery': return 'discovery';
    case 'token': case 'rate_limited': case 'auth': case 'auth_after_refresh': return 'token';
    case 'network': return 'connect';
    case 'parse': case 'tool_error': return 'list';
    default: { const unreachable: never = e.reason; return unreachable; }
  }
}

/** A `tools/list` failure: a JSON-RPC error whose `data` is the v1 envelope plus its stage and bounded recovery, and the same line for stderr. */
export function bridgeListFailure(e: RemoteMcpError, ctx: BridgeErrorContext): { error: McpError; line: string } {
  const row = reasonFix(e, { clientId: ctx.clientId, timeoutMs: ctx.timeoutMs, read: true });
  const stage = listStage(e);
  const recovery = row.retryable ? `Retry tools/list up to ${BRIDGE_RETRY.tries} times, ${BRIDGE_RETRY.delay_s} s apart, then run the fix.` : row.recovery;
  const data = envelope(e, { ...row, recovery }, { stage, side_effects: 'none' }, ctx, e.message);
  const fix = (data.fix as { command?: string } | undefined)?.command;
  const message = stripUrlSecrets(`gbrain bridge could not list tools from ${endpointLabel(ctx.mcpUrl)}: ${row.code} (${e.reason}); ${fix ? `fix: ${fix}` : row.suggestion}`);
  return { error: new McpError(ErrorCode.InternalError, message, data), line: `${BRIDGE_LOG_PREFIX} code=${row.code} reason=${e.reason} stage=${stage} ${message}` };
}

/** Write a redacted compact trace to a 0600 file under the gbrain home and return its id and path (null when it cannot be written). */
export function writeBridgeTrace(home: string, error: unknown, context: Record<string, unknown>): { id: string; path: string | null } {
  const id = randomUUID().slice(0, 8);
  const stack = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
  try {
    const dir = join(home, 'bridge-traces');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${id}.txt`);
    writeFileSync(path, stripUrlSecrets(`gbrain ${VERSION} bridge fault ${id}\n${JSON.stringify(context)}\n${stack.split('\n').slice(0, 20).join('\n')}\n`), { mode: 0o600 });
    chmodSync(path, 0o600);
    return { id, path };
  } catch {
    return { id, path: null };
  }
}

/** A throw inside one `tools/call` handler that is not a transport failure: an `internal_error` envelope with a diagnostic id; the bridge keeps serving. */
export function bridgeInternalFailure(name: string, stage: string, trace: { id: string; path: string | null }, render: RenderContext): ToolResultShape {
  const env = buildEnvelope({ error: 'internal_error', code: 'internal_error', message: `gbrain bridge failed inside its own ${stage} step for ${name} (diagnostic ${trace.id}).`,
    why: 'A fault in the bridge on this machine, not in the brain host; nothing was relayed after it.',
    suggestion: `Report it with diagnostic id ${trace.id} and gbrain ${VERSION}${trace.path ? `; the trace is in ${trace.path}` : ''}.`,
    docs: DOCS, retryable: false }, render);
  return toolErrorResult(stripUrlSecretsDeep({ ...env, stage, tool: name, version: VERSION, diagnostic_id: trace.id, ...(trace.path ? { trace_file: trace.path } : {}),
    recovery: 'Report it. A read can be retried; check a write with get_write_request or the host owner before sending it again.' }) as never);
}

/** A bridge-built refusal that never reached the host (surface, _meta shape, audience support). */
export function bridgeRefusal(parts: { code: string; message: string; why: string; suggestion: string; fix?: Action }, render: RenderContext, extra: Record<string, unknown> = {}): ToolResultShape {
  const env = buildEnvelope({ error: parts.code, code: parts.code, message: parts.message, why: parts.why, suggestion: parts.suggestion, ...(parts.fix ? { fix: parts.fix } : {}), docs: DOCS, retryable: false }, render);
  return toolErrorResult(stripUrlSecretsDeep({ ...env, ...extra, side_effects: 'none' }) as never);
}
