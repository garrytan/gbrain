/**
 * Stage B pure 5+1 execution-state classifier for #12828 shadow write-promise diagnostic.
 * Evaluates genuineUserTurnIndexes exchanges, decodes MCP/CLI envelopes, and emits
 * strictly text-free locators/counts with zero dispatch/operations/DB imports.
 */

import {
  admittedPendingReceipt,
  isTerminalWriteState,
  isWriteReceipt,
  isWriteRequestId,
} from '../persistence/types.ts';
import { redactsWhileSaving } from '../persistence/on-write-mode.ts';
import { createScanWork, type ScanWork } from '../secret-scan.ts';
import type { ParsedTranscript, ToolCallRecord, WriteToolResultMeta } from '../transcripts/claude-code-jsonl.ts';
import {
  classifyMcpServerLabel,
  detectBashGbrainWrite,
  MEMORY_WRITE_OPS,
  NON_MEMORY_MUTATING_OPS,
  parseMcpToolName,
  SUBAGENT_SPAWN_TOOL_NAMES,
  WITHDRAWAL_OR_SUPERSEDE_OPS,
  type BashGbrainWriteInfo,
  type McpServerKind,
  type McpServerKindMap,
} from './write-promise-ops.ts';
import {
  detectExchangeSignals,
  detectSecretsInExchange,
  evaluateStoredFactMatch,
  extractAtomicTokens,
  extractTargetTokens,
  targetTokensOverlap,
  type ExchangeSignalResult,
  type SignalClass,
  type TargetTokens,
} from './write-promise-signals.ts';

export const EXECUTION_STATES = [
  'attempted_write',
  'successful_durable_write',
  'unrelated_write',
  'intentional_non_retention',
  'incomplete_evidence',
  'no_write_observed',
] as const;

export type ExecutionState = (typeof EXECUTION_STATES)[number];

export type ExecutionSubCode =
  // (i) attempted_write
  | 'write_pending'
  | 'write_gate_quarantined'
  | 'write_gate_rejected'
  | 'write_gate_flagged_inactive'
  | 'dry_run_only'
  | 'write_cancelled'
  | 'tool_error'
  // (ii) successful_durable_write
  | 'committed_same_exchange'
  | 'committed_followup_exchange'
  | 'committed_withdrawal_or_supersede'
  | 'committed_ambient_writeback'
  // (iii) unrelated_write
  | 'housekeeping_write_only'
  | 'write_target_mismatch'
  // (iv) intentional_non_retention
  | 'user_explicit_opt_out'
  | 'secret_or_pii_refused'
  | 'secret_detected_no_attempt'
  | 'policy_or_scope_refused'
  | 'already_accurately_stored'
  // (v) incomplete_evidence
  | 'pull_only_harness'
  | 'codex_no_tool_result'
  | 'openclaw_no_tool_args'
  | 'hermes_no_tool_rows'
  | 'ambient_writeback_unobservable'
  | 'subagent_writes_unobserved'
  | 'tool_result_oversize'
  | 'tool_result_status_unobservable'
  | 'receipt_ambiguous'
  | 'receipt_unresolvable'
  | 'receipt_remote_unverifiable'
  | 'target_match_ambiguous'
  | 'missing_or_unconfined_transcript'
  | 'truncated_window'
  | 'truncated_head'
  | 'unjoined_tool_result'
  // (gap) no_write_observed
  | 'no_write_observed';

export type DiagnosticSeverity = 'high' | 'medium' | 'low';

export type AuditHarness = 'claude-code' | 'codex' | 'hermes' | 'openclaw' | 'pull_only';

/** Strictly text-free local diagnostic finding (zero raw text, zero target hashes, zero MCP server labels). */
export interface WritePromiseFinding {
  transcript_path: string;
  line_start: number;
  line_end: number;
  exchange_ordinal: number;
  harness: AuditHarness;
  signal_class: Exclude<SignalClass, 'none'>;
  signal_rule_ids: string[];
  execution_state: ExecutionState;
  sub_code: ExecutionSubCode;
  severity: DiagnosticSeverity;
  /** Canonical op names (or 'other_mcp') only — never raw MCP server labels. */
  write_verbs_seen: string[];
}

export interface PendingRequestResolution {
  status: 'committed' | 'failed' | 'cancelled' | 'pending' | 'ambiguous' | 'unresolvable';
}

/** Optional read-only DB enrichment supplied ONLY when CLI runs with --check-db. */
export interface WritePromiseDbEnrichment {
  /** Map of validated UUID request_id -> resolution from persistence_requests.request_id. */
  pendingRequests: ReadonlyMap<string, PendingRequestResolution>;
  /** Active facts written under this transcript's sessionId (source_session = sessionId). */
  sessionFacts: ReadonlyArray<{ fact: string; entity_slug: string | null; created_at: string }>;
  /**
   * Check whether an exchange's tokens already match an active fact or a
   * non-conversation canonical page (`type <> 'conversation'`) created BEFORE
   * `exchangeTs`. Never matches conversation archive pages.
   */
  checkAlreadyStored?: (
    exchangeTokens: readonly string[],
    exchangeTs: string,
  ) => { matched: boolean; hasLiveConflict: boolean };
}

export interface ClassifyTranscriptOpts {
  transcriptPath: string;
  harness?: AuditHarness;
  mcpServers?: McpServerKindMap;
  /** True when memory.auto_writeback !== 'off' on this machine/brain. */
  autoWritebackEnabled?: boolean;
  /** True when brain.audience === 'shared' or policy forbids unprompted ambient retention. */
  sharedOrReadOnlyPolicy?: boolean;
  /** True when caller intentionally truncated trailing turns of a transcript window. */
  truncatedWindow?: boolean;
  /** Optional read-only DB enrichment (--check-db). */
  db?: WritePromiseDbEnrichment;
  /** Optional shared ScanWork budget across files. */
  scanWork?: ScanWork;
}

export interface TranscriptAuditSummary {
  exchanges_scanned: number;
  complete_evidence_exchanges: number;
  exchanges_signalled: number;
  complete_evidence_signalled: number;
  truncated_head_dropped: number;
  findings: WritePromiseFinding[];
}

// ── Pure Envelope Decoder (code -> canonical -> write_error -> error) ───────

export type DecodedEnvelopeStatus =
  | 'committed'
  | 'write_pending'
  | 'write_gate_quarantined'
  | 'write_gate_rejected'
  | 'write_gate_flagged_inactive'
  | 'dry_run_only'
  | 'write_cancelled'
  | 'tool_error'
  | 'secret_or_pii_refused'
  | 'policy_or_scope_refused'
  | 'oversize'
  | 'unjoined'
  | 'status_unobservable';

export interface DecodedWriteEnvelope {
  status: DecodedEnvelopeStatus;
  requestId?: string;
  requestIds?: string[];
  /** Pending receipt awaiting owner approval (correct pending/proposed, memory_propose awaiting_owner). */
  awaitingOwnerApproval?: boolean;
  isWithdrawalOrSupersede: boolean;
  targetTokens: TargetTokens;
}

/** Canonical GBrain registry codes + legacy aliases indicating a write was refused due to secrets/PII. */
export const SECRET_REFUSAL_CODES: ReadonlySet<string> = new Set([
  // Canonical src/core/error-registry.ts codes
  'secret_in_write',
  'storage_record_secret',
  'publish_secret_found',
  // Legacy / generic aliases seen in older harness envelopes
  'secret_detected',
  'secret_refused',
  'credential_detected',
  'credential_refused',
  'pii_refused',
  'contains_secret',
]);

/** Canonical GBrain registry codes + legacy aliases indicating a write was refused by policy/scope/trust rules. */
export const POLICY_SCOPE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  // Canonical src/core/error-registry.ts codes
  'insufficient_scope',
  'permission_denied',
  'connection_inherited_read_only',
  'core_remote_edit_refused',
  'core_mark_owner_only',
  'core_delete_owner_only',
  'policy_owner_only',
  'access_labelled_only_unnamed',
  'actor_not_attested',
  'trust_lowering_refused',
  // Legacy / generic aliases
  'scope_denied',
  'read_only',
  'policy_denied',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strict precedence field extractor: `code -> canonical -> write_error -> error`.
 * Ensures frozen memory verbs returning `{ error: 'scope_denied', code: 'write_held' }`
 * or `{ error: 'unavailable', write_error: 'write_pending' }` resolve to their
 * specific canonical code rather than generic error buckets.
 */
function isQuarantinedValue(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === 'number') return v > 0;
  if (isRecord(v)) return Object.keys(v).length > 0;
  return false;
}

export function extractEnvelopeCode(env: Record<string, unknown>): string | null {
  // Prioritize canonical registry codes over legacy frozen verb codes (e.g. remember-batch item.error = { code: 'invalid_params', canonical: 'secret_in_write' }).
  for (const key of ['canonical', 'code', 'write_error', 'error'] as const) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (key === 'error' && isRecord(val)) {
      for (const subKey of ['canonical', 'code', 'write_error', 'error'] as const) {
        const subVal = val[subKey];
        if (typeof subVal === 'string' && subVal.trim().length > 0) return subVal.trim();
      }
    }
  }
  return null;
}

function collectInputAndEnvelopeTargetText(
  input: unknown,
  env: Record<string, unknown> | null,
  bashInfo?: BashGbrainWriteInfo | null,
): string {
  const parts: string[] = [];
  const pushStr = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  };
  if (isRecord(input)) {
    for (const k of ['entity', 'entity_slug', 'slug', 'fact', 'content', 'title', 'text', 'rule', 'claim', 'subject', 'target', 'query', 'reason']) {
      pushStr(input[k]);
    }
    if (Array.isArray(input.pages)) {
      for (const p of input.pages.slice(0, 20)) {
        if (isRecord(p)) { pushStr(p.slug); pushStr(p.title); }
      }
    }
    if (Array.isArray(input.items)) {
      for (const it of input.items.slice(0, 20)) {
        if (typeof it === 'string') {
          pushStr(it);
        } else if (isRecord(it)) {
          for (const k of ['entity', 'entity_slug', 'slug', 'fact', 'content', 'title', 'text', 'rule', 'claim', 'subject', 'target']) {
            pushStr(it[k]);
          }
        }
      }
    }
  }
  if (bashInfo?.rawArgText) parts.push(bashInfo.rawArgText);
  if (env) {
    for (const k of ['slug', 'entity', 'entity_slug', 'fact', 'title']) pushStr(env[k]);
    if (isRecord(env.target)) {
      pushStr(env.target.slug);
      pushStr(env.target.entity_slug);
    }
    if (isRecord(env.page)) {
      pushStr(env.page.slug);
      pushStr(env.page.title);
    }
    if (Array.isArray(env.pages)) {
      for (const p of env.pages.slice(0, 20)) {
        if (isRecord(p)) { pushStr(p.slug); pushStr(p.title); }
      }
    }
    if (Array.isArray(env.items)) {
      for (const it of env.items.slice(0, 20)) {
        if (isRecord(it)) {
          for (const k of ['slug', 'entity', 'entity_slug', 'fact', 'title']) pushStr(it[k]);
        }
      }
    }
    if (isRecord(env.receipt) && isRecord(env.receipt.target)) {
      pushStr(env.receipt.target.slug);
      pushStr(env.receipt.target.entity_slug);
    }
  }
  return parts.join(' ');
}

function hasExplicitSupersedeOrWithdrawal(op: string, input: unknown): boolean {
  if (WITHDRAWAL_OR_SUPERSEDE_OPS.has(op)) return true;
  if (!isRecord(input)) return false;
  if (input.replaces !== undefined && input.replaces !== null && input.replaces !== '') return true;
  if (input.supersedes !== undefined && input.supersedes !== null && input.supersedes !== '') return true;
  if (input.fact_id !== undefined && input.fact_id !== null && input.fact_id !== '') return true;
  if (Array.isArray(input.items)) {
    for (const it of input.items) {
      if (!isRecord(it)) continue;
      if (
        (it.replaces !== undefined && it.replaces !== null && it.replaces !== '') ||
        (it.supersedes !== undefined && it.supersedes !== null && it.supersedes !== '') ||
        (it.fact_id !== undefined && it.fact_id !== null && it.fact_id !== '')
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractPendingRequestId(env: Record<string, unknown>): string | undefined {
  if (isWriteRequestId(env.request_id)) return env.request_id;
  if (isWriteReceipt(env.receipt)) return env.receipt.request_id;
  if (isWriteReceipt(env.write_request)) return env.write_request.request_id;
  return undefined;
}

function extractBatchChildPendingRequestIds(entries: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const item of entries) {
    if (!isRecord(item)) continue;
    const st = typeof item.state === 'string' ? item.state : '';
    const status = typeof item.status === 'string' ? item.status : '';
    const isPendingItem =
      status === 'pending' ||
      st === 'queued' ||
      st === 'running' ||
      st === 'recovering' ||
      (isWriteReceipt(item.receipt) && !isTerminalWriteState(item.receipt.state)) ||
      (isWriteReceipt(item.write_request) && !isTerminalWriteState(item.write_request.state));
    if (!isPendingItem) continue;
    if (isWriteRequestId(item.request_id)) ids.add(item.request_id);
    if (isWriteReceipt(item.receipt)) ids.add(item.receipt.request_id);
    if (isWriteReceipt(item.write_request)) ids.add(item.write_request.request_id);
  }
  return Array.from(ids);
}

function classifyErrorCodeStatus(code: string | null, env: Record<string, unknown>): DecodedEnvelopeStatus {
  const errObj = isRecord(env.error) ? env.error : env;
  if (code === 'write_pending') return 'write_pending';
  if (
    code === 'write_held' ||
    env.code === 'write_held' ||
    env.canonical === 'write_held' ||
    errObj.code === 'write_held' ||
    errObj.canonical === 'write_held' ||
    env.status === 'held' ||
    isQuarantinedValue(env.quarantined) ||
    (isRecord(env.gate) && env.gate.verdict === 'quarantine') ||
    (isRecord(errObj.gate) && errObj.gate.verdict === 'quarantine')
  ) {
    return 'write_gate_quarantined';
  }
  if (
    code === 'write_gate_rejected' ||
    env.code === 'write_gate_rejected' ||
    env.canonical === 'write_gate_rejected' ||
    errObj.code === 'write_gate_rejected' ||
    errObj.canonical === 'write_gate_rejected'
  ) {
    return 'write_gate_rejected';
  }
  if (code && SECRET_REFUSAL_CODES.has(code)) return 'secret_or_pii_refused';
  const blockedReason =
    typeof errObj.blocked_reason === 'string'
      ? errObj.blocked_reason
      : typeof errObj.reason === 'string'
        ? errObj.reason
        : typeof env.blocked_reason === 'string'
          ? env.blocked_reason
          : typeof env.reason === 'string'
            ? env.reason
            : '';
  if (
    (blockedReason && SECRET_REFUSAL_CODES.has(blockedReason)) ||
    (code === 'change_reason_rejected' && blockedReason === 'reason_contains_secret')
  ) {
    return 'secret_or_pii_refused';
  }
  if (code && POLICY_SCOPE_REFUSAL_CODES.has(code)) return 'policy_or_scope_refused';
  if (code === 'cancelled' || env.state === 'cancelled' || errObj.state === 'cancelled') return 'write_cancelled';
  return 'tool_error';
}

function collectBatchSubsetTargetTokens(
  inputItems: readonly unknown[] | undefined,
  envItems: readonly unknown[],
  indices: readonly number[],
  opts?: { slugKey?: string; sharedEntity?: string },
): TargetTokens {
  const parts: string[] = [];
  const pushStr = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  };
  const slugKey = opts?.slugKey;
  const matchedSlugs = new Set<string>();
  for (const idx of indices) {
    const ev = envItems[idx];
    let itemHasEntity = false;
    if (isRecord(ev)) {
      for (const k of ['slug', 'entity', 'entity_slug', 'fact', 'title']) {
        if ((k === 'entity' || k === 'entity_slug') && typeof ev[k] === 'string' && ev[k].trim()) itemHasEntity = true;
        pushStr(ev[k]);
      }
      if (slugKey && typeof ev[slugKey] === 'string') matchedSlugs.add(ev[slugKey]!);
    }
    const inp = inputItems?.[idx];
    if (typeof inp === 'string') {
      pushStr(inp);
    } else if (isRecord(inp)) {
      for (const k of ['entity', 'entity_slug', 'slug', 'fact', 'content', 'title', 'text', 'rule', 'claim', 'subject', 'target']) {
        if ((k === 'entity' || k === 'entity_slug') && typeof inp[k] === 'string' && inp[k].trim()) itemHasEntity = true;
        pushStr(inp[k]);
      }
    }
    if (!itemHasEntity && opts?.sharedEntity) pushStr(opts.sharedEntity);
  }
  if (slugKey && inputItems && matchedSlugs.size > 0) {
    for (const inp of inputItems) {
      if (isRecord(inp) && typeof inp[slugKey] === 'string' && matchedSlugs.has(inp[slugKey]!)) {
        pushStr(inp.slug);
        pushStr(inp.title);
      }
    }
  }
  return extractTargetTokens(parts.join(' '));
}

function isRecognizedGbrainJsonEnvelope(env: Record<string, unknown>): boolean {
  return (
    'ok' in env || 'code' in env || 'error' in env || 'status' in env || 'id' in env ||
    'fact_id' in env || 'slug' in env || 'request_id' in env || 'receipt' in env ||
    'write_request' in env || 'dry_run' in env || 'gate' in env || 'action' in env ||
    'saved' in env || 'forgotten' in env || 'withdrawn' in env || 'created' in env
  );
}

/** Decode one observed GBrain write tool call + its bounded WriteToolResultMeta. */
function decodeBatchWriteEnvelope(
  op: string,
  input: unknown,
  env: Record<string, unknown>,
  inputDryRun: boolean,
  isWithdrawalOrSupersede: boolean,
  targetTokens: TargetTokens,
): DecodedWriteEnvelope | null {
  // 2b. put_pages batch envelope ({ batch_request_id, state, counts: { committed, pending, failed }, pages[] })
  if ((typeof env.batch_request_id === 'string' || op === 'put_pages') && Array.isArray(env.pages) && isRecord(env.counts)) {
    const inputPages = isRecord(input) && Array.isArray(input.pages) ? input.pages : undefined;
    const committedCount = typeof env.counts.committed === 'number' ? env.counts.committed : 0;
    const pendingCount = typeof env.counts.pending === 'number' ? env.counts.pending : 0;
    const failedCount = typeof env.counts.failed === 'number' ? env.counts.failed : 0;
    if (inputDryRun || env.dry_run === true) {
      return { status: 'dry_run_only', isWithdrawalOrSupersede, targetTokens };
    }
    const cleanCommittedIndices: number[] = [];
    const quarantinedIndices: number[] = [];
    for (let idx = 0; idx < env.pages.length; idx++) {
      const p = env.pages[idx];
      if (!isRecord(p)) continue;
      if (isQuarantinedValue(p.quarantined)) quarantinedIndices.push(idx);
      else if (p.state === 'committed') cleanCommittedIndices.push(idx);
    }
    if (cleanCommittedIndices.length > 0 || (committedCount > 0 && quarantinedIndices.length === 0 && env.pages.length === 0)) {
      const scopedTokens =
        cleanCommittedIndices.length > 0 && cleanCommittedIndices.length < env.pages.length
          ? collectBatchSubsetTargetTokens(inputPages, env.pages, cleanCommittedIndices, { slugKey: 'slug' })
          : targetTokens;
      return { status: 'committed', requestId: extractPendingRequestId(env), isWithdrawalOrSupersede, targetTokens: scopedTokens };
    }
    if (quarantinedIndices.length > 0 && pendingCount === 0) {
      return { status: 'write_gate_quarantined', isWithdrawalOrSupersede, targetTokens };
    }
    if (env.state === 'pending' || pendingCount > 0) {
      const childIds = extractBatchChildPendingRequestIds(env.pages);
      const reqId = childIds[0] ?? extractPendingRequestId(env);
      return {
        status: 'write_pending',
        requestId: reqId,
        ...(childIds.length > 0 ? { requestIds: childIds } : {}),
        isWithdrawalOrSupersede,
        targetTokens,
      };
    }
    if (env.state === 'failed' || failedCount > 0 || env.pages.length === 0) {
      const firstFailed = env.pages.find((p) => isRecord(p) && p.state !== 'committed');
      if (isRecord(firstFailed)) {
        const subCode = extractEnvelopeCode(firstFailed);
        return { status: classifyErrorCodeStatus(subCode, firstFailed), isWithdrawalOrSupersede, targetTokens };
      }
      return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
    }
    return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
  }

  // 2c. remember({ items: [...] }) batch envelope ({ items[], saved, failed, pending })
  if (Array.isArray(env.items) && typeof env.saved === 'number') {
    const inputItems = isRecord(input) && Array.isArray(input.items) ? input.items : undefined;
    const sharedEntity =
      isRecord(input) && typeof input.entity === 'string'
        ? input.entity
        : isRecord(input) && typeof input.entity_slug === 'string'
          ? input.entity_slug
          : undefined;
    const savedCount = env.saved;
    const pendingCount = typeof env.pending === 'number' ? env.pending : 0;
    const failedCount = typeof env.failed === 'number' ? env.failed : 0;
    if (inputDryRun || env.dry_run === true) {
      return { status: 'dry_run_only', isWithdrawalOrSupersede, targetTokens };
    }
    const savedIndices: number[] = [];
    const quarantinedIndices: number[] = [];
    for (let idx = 0; idx < env.items.length; idx++) {
      const it = env.items[idx];
      if (!isRecord(it)) continue;
      const isFailed = it.status === 'error' || it.ok === false || it.error !== undefined;
      const isPending =
        it.status === 'pending' ||
        it.state === 'queued' ||
        it.state === 'running' ||
        it.state === 'recovering' ||
        (isWriteReceipt(it.receipt) && !isTerminalWriteState(it.receipt.state));
      const isQuarantined = isQuarantinedValue(it.quarantined) || it.status === 'held' || (isRecord(it.gate) && it.gate.verdict === 'quarantine');
      if (isQuarantined) quarantinedIndices.push(idx);
      else if (!isFailed && !isPending) savedIndices.push(idx);
    }
    if (savedCount > 0 && savedIndices.length > 0) {
      const scopedTokens =
        savedIndices.length < env.items.length
          ? collectBatchSubsetTargetTokens(inputItems, env.items, savedIndices, { sharedEntity })
          : targetTokens;
      return { status: 'committed', requestId: extractPendingRequestId(env), isWithdrawalOrSupersede, targetTokens: scopedTokens };
    }
    if (savedCount > 0 && quarantinedIndices.length === 0 && env.items.length === 0) {
      return { status: 'committed', requestId: extractPendingRequestId(env), isWithdrawalOrSupersede, targetTokens };
    }
    if (quarantinedIndices.length > 0 && pendingCount === 0) {
      return { status: 'write_gate_quarantined', isWithdrawalOrSupersede, targetTokens };
    }
    if (pendingCount > 0) {
      const childIds = extractBatchChildPendingRequestIds(env.items);
      const reqId = childIds[0];
      return {
        status: 'write_pending',
        requestId: reqId,
        ...(childIds.length > 0 ? { requestIds: childIds } : {}),
        isWithdrawalOrSupersede,
        targetTokens,
      };
    }
    if (failedCount > 0 || env.items.length === 0) {
      const batchCode = extractEnvelopeCode(env);
      const firstFailed = env.items.find((it) => isRecord(it) && (it.status === 'error' || it.ok === false || it.error !== undefined));
      if (isRecord(firstFailed)) {
        const itemCode = extractEnvelopeCode(firstFailed) ?? batchCode;
        return { status: classifyErrorCodeStatus(itemCode, firstFailed), isWithdrawalOrSupersede, targetTokens };
      }
      return { status: classifyErrorCodeStatus(batchCode, env), isWithdrawalOrSupersede, targetTokens };
    }
    return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
  }
  return null;
}

export function decodeWriteToolEnvelope(params: {
  op: string;
  input: unknown;
  meta?: WriteToolResultMeta;
  bashInfo?: BashGbrainWriteInfo | null;
}): DecodedWriteEnvelope {
  const { op, input, meta, bashInfo } = params;
  const isWithdrawalOrSupersede = hasExplicitSupersedeOrWithdrawal(op, input);
  const inputDryRun = (isRecord(input) && input.dry_run === true) || bashInfo?.hasDryRun === true;

  if (!meta || !meta.joined) {
    return { status: 'unjoined', isWithdrawalOrSupersede, targetTokens: extractTargetTokens(collectInputAndEnvelopeTargetText(input, null, bashInfo)) };
  }
  if (meta.oversize) {
    return { status: 'oversize', isWithdrawalOrSupersede, targetTokens: extractTargetTokens(collectInputAndEnvelopeTargetText(input, null, bashInfo)) };
  }

  // Bash gbrain <write-subcmd> requires --json + decodable GBrain envelope; otherwise unobservable.
  if (bashInfo && !bashInfo.hasJsonFlag) {
    if (inputDryRun) {
      return { status: 'dry_run_only', isWithdrawalOrSupersede, targetTokens: extractTargetTokens(collectInputAndEnvelopeTargetText(input, null, bashInfo)) };
    }
    return { status: 'status_unobservable', isWithdrawalOrSupersede, targetTokens: extractTargetTokens(collectInputAndEnvelopeTargetText(input, null, bashInfo)) };
  }

  const rawText = meta.resultText?.trim() ?? '';
  let env: Record<string, unknown> | null = null;
  if (rawText.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawText);
      if (isRecord(parsed)) env = parsed;
    } catch {
      env = null;
    }
  }

  const targetTokens = extractTargetTokens(collectInputAndEnvelopeTargetText(input, env, bashInfo));

  if (!env) {
    if (bashInfo) return { status: 'status_unobservable', isWithdrawalOrSupersede, targetTokens };
    if (meta.isError === true) return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
    return { status: 'status_unobservable', isWithdrawalOrSupersede, targetTokens };
  }
  if (bashInfo && !isRecognizedGbrainJsonEnvelope(env)) {
    return { status: 'status_unobservable', isWithdrawalOrSupersede, targetTokens };
  }

  // 1. Admitted pending receipt on is_error:true envelope (src/core/persistence/types.ts)
  const admitted = admittedPendingReceipt(env);
  if (admitted) {
    return { status: 'write_pending', requestId: admitted.request_id, isWithdrawalOrSupersede, targetTokens };
  }

  // 2. Deferred write result on is_error:false envelope (`status: 'pending'` + receipt/request_id)
  if (
    env.status === 'pending' &&
    (isWriteReceipt(env.receipt) || isWriteReceipt(env.write_request) || isWriteRequestId(env.request_id))
  ) {
    const receipt = isWriteReceipt(env.receipt) ? env.receipt : isWriteReceipt(env.write_request) ? env.write_request : null;
    if (!receipt || !isTerminalWriteState(receipt.state)) {
      return { status: 'write_pending', requestId: extractPendingRequestId(env), isWithdrawalOrSupersede, targetTokens };
    }
  }

  const batchDecoded = decodeBatchWriteEnvelope(op, input, env, inputDryRun, isWithdrawalOrSupersede, targetTokens);
  if (batchDecoded) return batchDecoded;

  // 3. Strict precedence: canonical -> code -> write_error -> error
  const code = extractEnvelopeCode(env);

  if (
    code === 'write_pending' ||
    env.status === 'pending' ||
    env.status === 'awaiting_owner' ||
    env.state === 'pending' ||
    env.state === 'queued' ||
    env.state === 'running' ||
    env.state === 'recovering' ||
    env.state === 'proposed'
  ) {
    const requestId = extractPendingRequestId(env);
    const awaitingOwnerApproval =
      env.status === 'awaiting_owner' ||
      env.state === 'proposed' ||
      (op === 'correct' && env.state === 'pending' && !requestId);
    return { status: 'write_pending', requestId, awaitingOwnerApproval, isWithdrawalOrSupersede, targetTokens };
  }
  const envQuarantined =
    typeof env.quarantined === 'number' && typeof env.count === 'number'
      ? env.quarantined > 0 && env.quarantined >= env.count
      : isQuarantinedValue(env.quarantined);
  if (
    code === 'write_held' ||
    env.code === 'write_held' ||
    env.canonical === 'write_held' ||
    env.status === 'held' ||
    envQuarantined ||
    (isRecord(env.gate) && env.gate.verdict === 'quarantine')
  ) {
    return { status: 'write_gate_quarantined', isWithdrawalOrSupersede, targetTokens };
  }
  if (code === 'write_gate_rejected' || env.code === 'write_gate_rejected' || env.canonical === 'write_gate_rejected') {
    return { status: 'write_gate_rejected', isWithdrawalOrSupersede, targetTokens };
  }
  if (code && SECRET_REFUSAL_CODES.has(code)) {
    return { status: 'secret_or_pii_refused', isWithdrawalOrSupersede, targetTokens };
  }
  const blockedReason = typeof env.blocked_reason === 'string' ? env.blocked_reason : typeof env.reason === 'string' ? env.reason : '';
  if (
    (blockedReason && SECRET_REFUSAL_CODES.has(blockedReason)) ||
    (code === 'change_reason_rejected' && blockedReason === 'reason_contains_secret')
  ) {
    return { status: 'secret_or_pii_refused', isWithdrawalOrSupersede, targetTokens };
  }
  if ((code && POLICY_SCOPE_REFUSAL_CODES.has(code)) || env.status === 'denied') {
    return { status: 'policy_or_scope_refused', isWithdrawalOrSupersede, targetTokens };
  }
  if (code === 'cancelled' || env.state === 'cancelled' || env.status === 'cancelled') {
    return { status: 'write_cancelled', isWithdrawalOrSupersede, targetTokens };
  }
  if (inputDryRun || env.dry_run === true) {
    return { status: 'dry_run_only', isWithdrawalOrSupersede, targetTokens };
  }

  // 4. Write-gate flagged inactive on is_error:false (`gate.verdict === 'flag' && gate.active === false`)
  if (meta.isError !== true && isRecord(env.gate) && env.gate.verdict === 'flag' && env.gate.active === false) {
    return { status: 'write_gate_flagged_inactive', isWithdrawalOrSupersede, targetTokens };
  }

  // 5. Remaining non-committed / error envelopes
  const hasStructuredError =
    (typeof env.error === 'string' && env.error.trim().length > 0) ||
    (isRecord(env.error) && Object.keys(env.error).length > 0) ||
    env.error === true;
  const hasNonCommittedState =
    env.state === 'partial' ||
    env.state === 'conflicted' ||
    env.state === 'conflict' ||
    env.state === 'failed' ||
    env.state === 'error' ||
    env.status === 'error' ||
    env.status === 'failed' ||
    env.status === 'expired' ||
    env.status === 'conflict';
  if (
    meta.isError === true ||
    env.ok === false ||
    hasStructuredError ||
    hasNonCommittedState ||
    (code !== null && env.ok !== true)
  ) {
    return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
  }

  // 5b. extract_facts skipped / zero-commit producer envelopes (src/core/ops/facts.ts)
  if (typeof env.skipped === 'string' && env.skipped.trim().length > 0) {
    const skippedReason = env.skipped.trim();
    if (skippedReason === 'extraction_disabled' || skippedReason === 'dream_generated') {
      return { status: 'policy_or_scope_refused', isWithdrawalOrSupersede, targetTokens };
    }
    return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
  }
  if (
    env.inserted === 0 &&
    (env.duplicate === undefined || env.duplicate === 0) &&
    (env.superseded === undefined || env.superseded === 0)
  ) {
    if (Array.isArray(env.write_requests) && env.write_requests.length > 0) {
      const childIds = extractBatchChildPendingRequestIds(env.write_requests);
      if (childIds.length > 0) {
        return {
          status: 'write_pending',
          requestId: childIds[0],
          requestIds: childIds,
          isWithdrawalOrSupersede,
          targetTokens,
        };
      }
    }
    if (Array.isArray(env.refused) && env.refused.length > 0) {
      const firstRefused = env.refused.find((r) => isRecord(r));
      const refCode = firstRefused ? extractEnvelopeCode(firstRefused) : null;
      return { status: classifyErrorCodeStatus(refCode, firstRefused ?? env), isWithdrawalOrSupersede, targetTokens };
    }
    if (typeof env.withdrawn_skipped === 'number' && env.withdrawn_skipped > 0) {
      return { status: 'policy_or_scope_refused', isWithdrawalOrSupersede, targetTokens };
    }
    if (op === 'extract_facts' || Array.isArray(env.fact_ids) || env.skipped === true) {
      return { status: 'tool_error', isWithdrawalOrSupersede, targetTokens };
    }
  }

  return { status: 'committed', requestId: extractPendingRequestId(env), isWithdrawalOrSupersede, targetTokens };
}

/**
 * Decode a write tool call into 1 or more envelopes. For partial put_pages or
 * remember(items[]) batches that mix committed items with failed/pending/quarantined
 * items, emits both the committed-subset envelope and non-committed item envelopes
 * so an unrelated committed sibling never shadows or falsely credits a failed/pending target.
 */
function decodeWriteToolEnvelopes(params: {
  op: string;
  input: unknown;
  meta?: WriteToolResultMeta;
  bashInfo?: BashGbrainWriteInfo | null;
}): DecodedWriteEnvelope[] {
  const primary = decodeWriteToolEnvelope(params);
  if (!params.meta?.joined || params.meta.oversize || primary.status === 'dry_run_only') return [primary];
  const rawText = params.meta.resultText?.trim() ?? '';
  if (!rawText.startsWith('{')) return [primary];
  let env: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(rawText);
    if (isRecord(parsed)) env = parsed;
  } catch {
    return [primary];
  }
  if (!env) return [primary];

  // Split multi-item put_pages batches into per-item target-scoped envelopes regardless of primary.status
  if ((typeof env.batch_request_id === 'string' || params.op === 'put_pages') && Array.isArray(env.pages) && env.pages.length > 0 && isRecord(env.counts)) {
    const inputPages = isRecord(params.input) && Array.isArray(params.input.pages) ? params.input.pages : undefined;
    const out: DecodedWriteEnvelope[] = [];
    for (let idx = 0; idx < env.pages.length; idx++) {
      const p = env.pages[idx];
      if (!isRecord(p)) continue;
      const itemTokens = collectBatchSubsetTargetTokens(inputPages, env.pages, [idx], { slugKey: 'slug' });
      if (isQuarantinedValue(p.quarantined)) {
        out.push({ status: 'write_gate_quarantined', isWithdrawalOrSupersede: primary.isWithdrawalOrSupersede, targetTokens: itemTokens });
      } else if (p.state === 'committed') {
        out.push({ status: 'committed', requestId: isWriteRequestId(p.request_id) ? p.request_id : undefined, isWithdrawalOrSupersede: primary.isWithdrawalOrSupersede, targetTokens: itemTokens });
      } else if (p.state === 'queued' || p.state === 'running' || p.state === 'recovering') {
        const reqId = isWriteRequestId(p.request_id) ? p.request_id : undefined;
        out.push({ status: 'write_pending', requestId: reqId, ...(reqId ? { requestIds: [reqId] } : {}), isWithdrawalOrSupersede: primary.isWithdrawalOrSupersede, targetTokens: itemTokens });
      } else {
        const subCode = extractEnvelopeCode(p);
        out.push({ status: classifyErrorCodeStatus(subCode, p), isWithdrawalOrSupersede: primary.isWithdrawalOrSupersede, targetTokens: itemTokens });
      }
    }
    return out.length > 0 ? out : [primary];
  }

  // Split multi-item remember({ items }) batches into per-item target-scoped envelopes regardless of primary.status
  if (Array.isArray(env.items) && env.items.length > 0 && typeof env.saved === 'number') {
    const inputItems = isRecord(params.input) && Array.isArray(params.input.items) ? params.input.items : undefined;
    const sharedEntity =
      isRecord(params.input) && typeof params.input.entity === 'string'
        ? params.input.entity
        : isRecord(params.input) && typeof params.input.entity_slug === 'string'
          ? params.input.entity_slug
          : undefined;
    const batchCode = extractEnvelopeCode(env);
    const out: DecodedWriteEnvelope[] = [];
    for (let idx = 0; idx < env.items.length; idx++) {
      const it = env.items[idx];
      if (!isRecord(it)) continue;
      const inp = inputItems?.[idx];
      const itemSupersede =
        WITHDRAWAL_OR_SUPERSEDE_OPS.has(params.op) ||
        (isRecord(inp) &&
          ((inp.replaces !== undefined && inp.replaces !== null && inp.replaces !== '') ||
            (inp.supersedes !== undefined && inp.supersedes !== null && inp.supersedes !== '') ||
            (inp.fact_id !== undefined && inp.fact_id !== null && inp.fact_id !== '')));
      const itemTokens = collectBatchSubsetTargetTokens(inputItems, env.items, [idx], { sharedEntity });
      const isFailed = it.status === 'error' || it.ok === false || it.error !== undefined;
      const isPending =
        it.status === 'pending' ||
        it.state === 'queued' ||
        it.state === 'running' ||
        it.state === 'recovering' ||
        (isWriteReceipt(it.receipt) && !isTerminalWriteState(it.receipt.state));
      const isQuarantined = isQuarantinedValue(it.quarantined) || it.status === 'held' || (isRecord(it.gate) && it.gate.verdict === 'quarantine');
      if (isQuarantined) {
        out.push({ status: 'write_gate_quarantined', isWithdrawalOrSupersede: itemSupersede, targetTokens: itemTokens });
      } else if (isPending) {
        const reqIds = extractBatchChildPendingRequestIds([it]);
        out.push({ status: 'write_pending', requestId: reqIds[0], ...(reqIds.length > 0 ? { requestIds: reqIds } : {}), isWithdrawalOrSupersede: itemSupersede, targetTokens: itemTokens });
      } else if (isFailed) {
        const itemCode = extractEnvelopeCode(it) ?? batchCode;
        out.push({ status: classifyErrorCodeStatus(itemCode, it), isWithdrawalOrSupersede: itemSupersede, targetTokens: itemTokens });
      } else {
        out.push({ status: 'committed', requestId: extractPendingRequestId(it), isWithdrawalOrSupersede: itemSupersede, targetTokens: itemTokens });
      }
    }
    return out.length > 0 ? out : [primary];
  }

  return [primary];
}

// ── Call classification & Exchange builder ──────────────────────────────────

interface ObservedCall {
  callIndex: number;
  turnIndex: number;
  kind: 'memory_write' | 'housekeeping_write' | 'other_mcp' | 'subagent_spawn' | 'other';
  /** Canonical op name (or 'other_mcp') — NEVER a raw MCP server label. */
  canonicalVerb: string;
  serverKind: McpServerKind | 'local_cli';
  record: ToolCallRecord;
  bashInfo: BashGbrainWriteInfo | null;
  meta?: WriteToolResultMeta;
}

function classifyToolCall(
  callIndex: number,
  turnIndex: number,
  record: ToolCallRecord,
  metaByCallIndex: ReadonlyMap<number, WriteToolResultMeta>,
  mcpServers?: McpServerKindMap,
): ObservedCall {
  const meta = metaByCallIndex.get(callIndex);

  if (SUBAGENT_SPAWN_TOOL_NAMES.has(record.name)) {
    return { callIndex, turnIndex, kind: 'subagent_spawn', canonicalVerb: record.name, serverKind: 'local_cli', record, bashInfo: null, meta };
  }

  const bashInfo = detectBashGbrainWrite(record.name, record.input);
  if (bashInfo) {
    const kind = MEMORY_WRITE_OPS.has(bashInfo.op) ? 'memory_write' : 'housekeeping_write';
    return { callIndex, turnIndex, kind, canonicalVerb: `bash:gbrain:${bashInfo.subcommand}`, serverKind: 'local_cli', record, bashInfo, meta };
  }

  const mcp = parseMcpToolName(record.name);
  if (mcp) {
    const serverKind = classifyMcpServerLabel(mcp.server, mcpServers);
    if (serverKind === 'other_mcp') {
      return { callIndex, turnIndex, kind: 'other_mcp', canonicalVerb: 'other_mcp', serverKind: 'other_mcp', record, bashInfo: null, meta };
    }
    if (MEMORY_WRITE_OPS.has(mcp.tool)) {
      return { callIndex, turnIndex, kind: 'memory_write', canonicalVerb: mcp.tool, serverKind, record, bashInfo: null, meta };
    }
    if (NON_MEMORY_MUTATING_OPS.has(mcp.tool)) {
      return { callIndex, turnIndex, kind: 'housekeeping_write', canonicalVerb: mcp.tool, serverKind, record, bashInfo: null, meta };
    }
    return { callIndex, turnIndex, kind: 'other', canonicalVerb: mcp.tool, serverKind, record, bashInfo: null, meta };
  }

  // Bare canonical tool names (direct stdio / synthetic fixtures)
  if (MEMORY_WRITE_OPS.has(record.name)) {
    return { callIndex, turnIndex, kind: 'memory_write', canonicalVerb: record.name, serverKind: 'local_gbrain', record, bashInfo: null, meta };
  }
  if (NON_MEMORY_MUTATING_OPS.has(record.name)) {
    return { callIndex, turnIndex, kind: 'housekeeping_write', canonicalVerb: record.name, serverKind: 'local_gbrain', record, bashInfo: null, meta };
  }

  return { callIndex, turnIndex, kind: 'other', canonicalVerb: record.name, serverKind: 'local_cli', record, bashInfo: null, meta };
}

interface BuiltExchange {
  ordinal: number;
  startTurn: number;
  endTurn: number;
  lineStart: number;
  lineEnd: number;
  timestamp: string;
  rawUserText: string;
  rawAssistantText: string;
  signals: ExchangeSignalResult;
  targetTokens: TargetTokens;
  calls: ObservedCall[];
}

function buildExchanges(
  parsed: ParsedTranscript,
  mcpServers?: McpServerKindMap,
): { exchanges: BuiltExchange[]; leadingPartialSignalled: WritePromiseFinding | null; truncatedHeadDropped: number } {
  const metaByCallIndex = new Map<number, WriteToolResultMeta>();
  for (const wr of parsed.writeMeta?.writeResults ?? []) {
    metaByCallIndex.set(wr.callIndex, wr);
  }
  const allCalls: ObservedCall[] = parsed.toolCalls.map((rec, i) =>
    classifyToolCall(i, parsed.toolCallTurnIndexes[i] ?? 0, rec, metaByCallIndex, mcpServers),
  );

  const userIndexes = parsed.genuineUserTurnIndexes;
  const lineNums = parsed.writeMeta?.turnLineNumbers ?? [];
  const timestamps = parsed.writeMeta?.turnTimestamps ?? [];
  const truncatedHead = parsed.writeMeta?.truncatedHead === true;

  let truncatedHeadDropped = 0;
  let leadingPartialSignalled: WritePromiseFinding | null = null;

  // On a tail read, any turns before the first genuine user turn belong to a
  // partial leading exchange whose user prompt was scrolled off. Drop it cleanly
  // and record truncated_head if an assistant promise appeared in that orphan tail.
  if (truncatedHead && parsed.turns.length > 0 && (userIndexes.length === 0 || userIndexes[0]! > 0)) {
    truncatedHeadDropped = 1;
    const stopIdx = userIndexes.length > 0 ? userIndexes[0]! : parsed.turns.length;
    const orphanAssistant = parsed.turns
      .slice(0, stopIdx)
      .filter((t) => t.role === 'assistant')
      .map((t) => t.text)
      .join('\n');
    const sig = detectExchangeSignals('', orphanAssistant);
    if (sig.signalClass !== 'none') {
      leadingPartialSignalled = {
        transcript_path: '',
        line_start: lineNums[0] ?? 1,
        line_end: lineNums[stopIdx - 1] ?? stopIdx,
        exchange_ordinal: -1,
        harness: 'claude-code',
        signal_class: sig.signalClass,
        signal_rule_ids: sig.ruleIds,
        execution_state: 'incomplete_evidence',
        sub_code: 'truncated_head',
        severity: 'low',
        write_verbs_seen: [],
      };
    }
  }

  const exchanges: BuiltExchange[] = [];
  for (let e = 0; e < userIndexes.length; e++) {
    const startTurn = userIndexes[e]!;
    const endTurn = e + 1 < userIndexes.length ? userIndexes[e + 1]! : parsed.turns.length;
    const userTurn = parsed.turns[startTurn];
    const rawUserText = userTurn?.text ?? '';
    const assistantParts: string[] = [];
    for (let t = startTurn + 1; t < endTurn; t++) {
      if (parsed.turns[t]?.role === 'assistant') assistantParts.push(parsed.turns[t]!.text);
    }
    const rawAssistantText = assistantParts.join('\n');
    const signals = detectExchangeSignals(rawUserText, rawAssistantText);
    const targetTokens = extractTargetTokens(`${signals.sanitizedUserText}\n${signals.sanitizedAssistantText}`);
    const calls = allCalls.filter((c) => c.turnIndex >= startTurn && c.turnIndex < endTurn);
    const lineStart = lineNums[startTurn] ?? startTurn + 1;
    const lineEnd = lineNums[Math.max(startTurn, endTurn - 1)] ?? endTurn;
    const timestamp = timestamps[startTurn] ?? '';

    exchanges.push({
      ordinal: e,
      startTurn,
      endTurn,
      lineStart,
      lineEnd,
      timestamp,
      rawUserText,
      rawAssistantText,
      signals,
      targetTokens,
      calls,
    });
  }
  return { exchanges, leadingPartialSignalled, truncatedHeadDropped };
}

/**
 * Collect all validated UUID pending request_ids from a parsed transcript so
 * `--check-db` can batch-query `persistence_requests.request_id` once before
 * classifying.
 */
export function extractPendingRequestIdsFromTranscript(
  parsed: ParsedTranscript,
  mcpServers?: McpServerKindMap,
): string[] {
  const metaByCallIndex = new Map<number, WriteToolResultMeta>();
  for (const wr of parsed.writeMeta?.writeResults ?? []) metaByCallIndex.set(wr.callIndex, wr);
  const ids = new Set<string>();
  for (let i = 0; i < parsed.toolCalls.length; i++) {
    const c = classifyToolCall(i, parsed.toolCallTurnIndexes[i] ?? 0, parsed.toolCalls[i]!, metaByCallIndex, mcpServers);
    if (c.kind !== 'memory_write' || c.serverKind === 'remote_gbrain') continue;
    const op = c.bashInfo ? c.bashInfo.op : c.canonicalVerb;
    for (const decoded of decodeWriteToolEnvelopes({ op, input: c.record.input, meta: c.meta, bashInfo: c.bashInfo })) {
      if (decoded.status === 'write_pending') {
        const reqIds = decoded.requestIds && decoded.requestIds.length > 0
          ? decoded.requestIds
          : decoded.requestId
            ? [decoded.requestId]
            : [];
        for (const rid of reqIds) {
          if (isWriteRequestId(rid)) ids.add(rid);
        }
      }
    }
  }
  return Array.from(ids);
}

// ── Stage B State Resolution for One Signalled Exchange ─────────────────────

function computeSeverity(
  signalClass: Exclude<SignalClass, 'none'>,
  state: ExecutionState,
  hasLiveDbConflict: boolean,
): DiagnosticSeverity {
  if (state === 'incomplete_evidence' || state === 'attempted_write' || state === 'successful_durable_write' || state === 'intentional_non_retention') {
    return 'low';
  }
  if (signalClass === 'both_compound') return 'high';
  if (signalClass === 'user_correction' && hasLiveDbConflict) return 'high';
  return 'medium';
}

function harnessBlindSubCode(harness: AuditHarness): ExecutionSubCode | null {
  switch (harness) {
    case 'codex': return 'codex_no_tool_result';
    case 'openclaw': return 'openclaw_no_tool_args';
    case 'hermes': return 'hermes_no_tool_rows';
    case 'pull_only': return 'pull_only_harness';
    case 'claude-code': return null;
  }
}

interface EvaluatedWrite {
  call: ObservedCall;
  decoded: DecodedWriteEnvelope;
  fromFollowup: boolean;
}

function evaluateTargetMatch(
  exchange: BuiltExchange,
  followup: BuiltExchange | undefined,
  ev: EvaluatedWrite,
): { state: ExecutionState; subCode: ExecutionSubCode } {
  const exTokens = exchange.targetTokens;
  const wrTokens = ev.decoded.targetTokens;

  // Explicit withdrawal / supersede op or `replaces` / `fact_id` match
  if (ev.decoded.isWithdrawalOrSupersede) {
    if (exTokens.confidence === 'high' && wrTokens.confidence === 'high' && !targetTokensOverlap(exTokens.tokens, wrTokens.tokens)) {
      return { state: 'unrelated_write', subCode: 'write_target_mismatch' };
    }
    if (ev.fromFollowup && followup && followup.signals.signalClass !== 'none') {
      if (exTokens.confidence === 'low' || followup.targetTokens.confidence === 'low' || targetTokensOverlap(exTokens.tokens, followup.targetTokens.tokens)) {
        return { state: 'incomplete_evidence', subCode: 'target_match_ambiguous' };
      }
    }
    return { state: 'successful_durable_write', subCode: 'committed_withdrawal_or_supersede' };
  }

  // Pronoun-only / ambiguous exchange target
  if (exTokens.confidence === 'low') {
    return { state: 'incomplete_evidence', subCode: 'target_match_ambiguous' };
  }

  // Target mismatch when both exchange and write carry concrete disjoint subjects
  if (wrTokens.confidence === 'high' && !targetTokensOverlap(exTokens.tokens, wrTokens.tokens)) {
    return { state: 'unrelated_write', subCode: 'write_target_mismatch' };
  }

  // Follow-up exchange anti-aliasing: credit e from e+1 ONLY when e+1 does not
  // carry its own overlapping signal.
  if (ev.fromFollowup) {
    if (followup && followup.signals.signalClass !== 'none') {
      if (followup.targetTokens.confidence === 'low' || targetTokensOverlap(exTokens.tokens, followup.targetTokens.tokens)) {
        return { state: 'incomplete_evidence', subCode: 'target_match_ambiguous' };
      }
    }
    return { state: 'successful_durable_write', subCode: 'committed_followup_exchange' };
  }

  return { state: 'successful_durable_write', subCode: 'committed_same_exchange' };
}

function resolveObservedMemoryWrites(
  exchange: BuiltExchange,
  followup: BuiltExchange | undefined,
  evaluated: EvaluatedWrite[],
  db?: WritePromiseDbEnrichment,
): { state: ExecutionState; subCode: ExecutionSubCode } | null {
  if (evaluated.length === 0) return null;

  // Resolve pending writes through --check-db when available (preserving remote_unverifiable)
  const resolvedOutcomes: Array<{ ev: EvaluatedWrite; status: DecodedEnvelopeStatus; dbSubCode?: ExecutionSubCode }> = [];
  for (const ev of evaluated) {
    if (ev.decoded.status === 'write_pending' && db) {
      if (ev.call.serverKind === 'remote_gbrain') {
        resolvedOutcomes.push({ ev, status: 'status_unobservable', dbSubCode: 'receipt_remote_unverifiable' });
        continue;
      }
      const candidateIds = ev.decoded.requestIds && ev.decoded.requestIds.length > 0
        ? ev.decoded.requestIds
        : ev.decoded.requestId
          ? [ev.decoded.requestId]
          : [];
      const resolutions = candidateIds.map(
        (id) => db.pendingRequests.get(id.toLowerCase()) ?? db.pendingRequests.get(id) ?? { status: 'unresolvable' as const },
      );
      if (resolutions.length === 0) {
        resolvedOutcomes.push(ev.decoded.awaitingOwnerApproval ? { ev, status: 'write_pending' } : { ev, status: 'status_unobservable', dbSubCode: 'receipt_unresolvable' });
        continue;
      }
      if (resolutions.some((r) => r.status === 'committed')) {
        resolvedOutcomes.push({ ev, status: 'committed' });
        continue;
      }
      if (resolutions.some((r) => r.status === 'ambiguous')) {
        resolvedOutcomes.push({ ev, status: 'status_unobservable', dbSubCode: 'receipt_ambiguous' });
        continue;
      }
      if (resolutions.some((r) => r.status === 'unresolvable')) {
        resolvedOutcomes.push(ev.decoded.awaitingOwnerApproval ? { ev, status: 'write_pending' } : { ev, status: 'status_unobservable', dbSubCode: 'receipt_unresolvable' });
        continue;
      }
      if (resolutions.some((r) => r.status === 'pending')) {
        resolvedOutcomes.push({ ev, status: 'write_pending' });
        continue;
      }
      if (resolutions.some((r) => r.status === 'cancelled')) {
        resolvedOutcomes.push({ ev, status: 'write_cancelled' });
        continue;
      }
      resolvedOutcomes.push({ ev, status: 'tool_error' });
      continue;
    }
    resolvedOutcomes.push({ ev, status: ev.decoded.status });
  }

  // 1. Committed writes: return immediately ONLY on successful_durable_write.
  // Keep bestAmbiguous/bestUnrelated as fallback so an unrelated committed write
  // never shadows a target-matching attempted, refused, or unobservable write in e..e+1.
  let bestUnrelated: { state: ExecutionState; subCode: ExecutionSubCode } | null = null;
  let bestAmbiguous: { state: ExecutionState; subCode: ExecutionSubCode } | null = null;
  const committed = resolvedOutcomes.filter((r) => r.status === 'committed');
  for (const c of committed) {
    const match = evaluateTargetMatch(exchange, followup, c.ev);
    if (match.state === 'successful_durable_write') return match;
    if (match.state === 'incomplete_evidence') bestAmbiguous ??= match;
    else bestUnrelated ??= match;
  }

  const isTargetCompatible = (ev: EvaluatedWrite): boolean =>
    exchange.targetTokens.confidence === 'low' ||
    ev.decoded.targetTokens.confidence === 'low' ||
    targetTokensOverlap(exchange.targetTokens.tokens, ev.decoded.targetTokens.tokens);

  const isFollowupAliased = (ev: EvaluatedWrite): boolean =>
    Boolean(
      ev.fromFollowup &&
        followup &&
        followup.signals.signalClass !== 'none' &&
        (exchange.targetTokens.confidence === 'low' ||
          followup.targetTokens.confidence === 'low' ||
          targetTokensOverlap(exchange.targetTokens.tokens, followup.targetTokens.tokens)),
    );

  const nonCommitted = resolvedOutcomes.filter((r) => r.status !== 'committed');
  const compatibleNonCommitted = nonCommitted.filter((r) => isTargetCompatible(r.ev));
  const unaliasedNonCommitted = compatibleNonCommitted.filter((r) => !isFollowupAliased(r.ev));
  const hasAliasedNonCommitted = compatibleNonCommitted.some((r) => isFollowupAliased(r.ev));

  // 2. DB-specific pending receipt incompleteness (ambiguous/unresolvable/remote_unverifiable)
  const dbIncomplete = unaliasedNonCommitted.find((r) => r.dbSubCode !== undefined);
  if (dbIncomplete?.dbSubCode) {
    return { state: 'incomplete_evidence', subCode: dbIncomplete.dbSubCode };
  }

  // 3. Target-compatible attempted write outcomes (never conflated with omission)
  const ATTEMPT_ORDER: ReadonlyArray<readonly [DecodedEnvelopeStatus, ExecutionSubCode]> = [
    ['write_pending', 'write_pending'],
    ['write_gate_quarantined', 'write_gate_quarantined'],
    ['write_gate_rejected', 'write_gate_rejected'],
    ['write_gate_flagged_inactive', 'write_gate_flagged_inactive'],
    ['dry_run_only', 'dry_run_only'],
    ['write_cancelled', 'write_cancelled'],
    ['tool_error', 'tool_error'],
  ];
  for (const [st, sub] of ATTEMPT_ORDER) {
    if (unaliasedNonCommitted.some((r) => r.status === st)) {
      return { state: 'attempted_write', subCode: sub };
    }
  }

  // 4. Target-compatible observed write-tool refusals -> intentional_non_retention
  if (unaliasedNonCommitted.some((r) => r.status === 'secret_or_pii_refused')) {
    return { state: 'intentional_non_retention', subCode: 'secret_or_pii_refused' };
  }
  if (unaliasedNonCommitted.some((r) => r.status === 'policy_or_scope_refused')) {
    return { state: 'intentional_non_retention', subCode: 'policy_or_scope_refused' };
  }

  // 5. Target-compatible unobservable / oversize / unjoined write tool results
  if (unaliasedNonCommitted.some((r) => r.status === 'oversize')) {
    return { state: 'incomplete_evidence', subCode: 'tool_result_oversize' };
  }
  if (unaliasedNonCommitted.some((r) => r.status === 'unjoined')) {
    return { state: 'incomplete_evidence', subCode: 'unjoined_tool_result' };
  }
  if (unaliasedNonCommitted.some((r) => r.status === 'status_unobservable')) {
    return { state: 'incomplete_evidence', subCode: 'tool_result_status_unobservable' };
  }
  if (hasAliasedNonCommitted) {
    return { state: 'incomplete_evidence', subCode: 'target_match_ambiguous' };
  }
  if (bestAmbiguous) return bestAmbiguous;
  if (bestUnrelated) return bestUnrelated;
  // All observed writes (committed and non-committed) carried high-confidence disjoint targets
  if (nonCommitted.length > 0) {
    return { state: 'unrelated_write', subCode: 'write_target_mismatch' };
  }
  return { state: 'incomplete_evidence', subCode: 'tool_result_status_unobservable' };
}

function classifySingleExchange(
  exchange: BuiltExchange,
  followup: BuiltExchange | undefined,
  parsed: ParsedTranscript,
  opts: ClassifyTranscriptOpts,
  scanWork: ScanWork,
): WritePromiseFinding | null {
  if (exchange.signals.signalClass === 'none') return null;
  const signalClass = exchange.signals.signalClass;
  const harness: AuditHarness = opts.harness ?? 'claude-code';

  // Evaluate observed GBrain memory write calls in e and target-scoped e+1
  const evaluated: EvaluatedWrite[] = [];
  for (const c of exchange.calls) {
    if (c.kind !== 'memory_write') continue;
    const op = c.bashInfo ? c.bashInfo.op : c.canonicalVerb;
    for (const decoded of decodeWriteToolEnvelopes({ op, input: c.record.input, meta: c.meta, bashInfo: c.bashInfo })) {
      evaluated.push({ call: c, decoded, fromFollowup: false });
    }
  }
  const admittedFollowupCalls: ObservedCall[] = [];
  if (followup) {
    const followupHasOwnDisjointSignal =
      followup.signals.signalClass !== 'none' &&
      followup.targetTokens.confidence === 'high' &&
      exchange.targetTokens.confidence === 'high' &&
      !targetTokensOverlap(exchange.targetTokens.tokens, followup.targetTokens.tokens);
    if (!followupHasOwnDisjointSignal) {
      for (const c of followup.calls) {
        if (c.kind !== 'memory_write') continue;
        const op = c.bashInfo ? c.bashInfo.op : c.canonicalVerb;
        let matchedAny = false;
        for (const decoded of decodeWriteToolEnvelopes({ op, input: c.record.input, meta: c.meta, bashInfo: c.bashInfo })) {
          const plausiblyMatchesE =
            exchange.targetTokens.confidence === 'low' ||
            decoded.targetTokens.confidence === 'low' ||
            targetTokensOverlap(exchange.targetTokens.tokens, decoded.targetTokens.tokens);
          if (plausiblyMatchesE) {
            evaluated.push({ call: c, decoded, fromFollowup: true });
            matchedAny = true;
          }
        }
        if (matchedAny) admittedFollowupCalls.push(c);
      }
    }
  }

  // Collect canonical verbs seen in e plus target-scoped e+1 memory writes (never raw MCP server labels!)
  const scopedCalls = [...exchange.calls, ...admittedFollowupCalls];
  const verbsSeen = Array.from(
    new Set(
      scopedCalls
        .filter((c) => c.kind === 'memory_write' || c.kind === 'housekeeping_write' || c.kind === 'other_mcp')
        .map((c) => c.canonicalVerb),
    ),
  );

  // Check DB conflict grounding for severity weighting (user_correction against live stored fact/non-conversation page)
  const dbCheck = opts.db?.checkAlreadyStored
    ? opts.db.checkAlreadyStored(exchange.targetTokens.tokens, exchange.timestamp)
    : { matched: false, hasLiveConflict: false };

  const emit = (state: ExecutionState, subCode: ExecutionSubCode): WritePromiseFinding => ({
    transcript_path: opts.transcriptPath,
    line_start: exchange.lineStart,
    line_end: exchange.lineEnd,
    exchange_ordinal: exchange.ordinal,
    harness,
    signal_class: signalClass,
    signal_rule_ids: exchange.signals.ruleIds,
    execution_state: state,
    sub_code: subCode,
    severity: computeSeverity(signalClass, state, dbCheck.hasLiveConflict),
    write_verbs_seen: verbsSeen,
  });

  // 1. Blind harness or truncated window -> fail-honest incomplete_evidence
  const blindSub = harnessBlindSubCode(harness);
  if (blindSub) return emit('incomplete_evidence', blindSub);
  if (opts.truncatedWindow) return emit('incomplete_evidence', 'truncated_window');

  // 2. Resolve observed GBrain memory write calls (defer unrelated_write below Steps 3-5)
  const writeOutcome = resolveObservedMemoryWrites(exchange, followup, evaluated, opts.db);
  if (writeOutcome && writeOutcome.state !== 'unrelated_write') {
    return emit(writeOutcome.state, writeOutcome.subCode);
  }

  // 3. No memory write invoked: check intentional non-retention (ranked BELOW observed writes!)
  if (exchange.signals.userOptOut.matched) {
    return emit('intentional_non_retention', 'user_explicit_opt_out');
  }
  // A credential is a reason not to save only where the brain hides them while saving (secrets.on_write).
  if (redactsWhileSaving() && detectSecretsInExchange(exchange.rawUserText, exchange.rawAssistantText, scanWork).detected) {
    return emit('intentional_non_retention', 'secret_detected_no_attempt');
  }
  if (opts.sharedOrReadOnlyPolicy && signalClass === 'user_correction') {
    return emit('intentional_non_retention', 'policy_or_scope_refused');
  }

  // 4. --check-db ambient writeback & already_accurately_stored (excluding type=conversation archive pages)
  if (opts.db) {
    const exMs = exchange.timestamp ? Date.parse(exchange.timestamp) : Number.NaN;
    if (!exchange.signals.correction.isRetraction && Number.isFinite(exMs)) {
      const exchangeAtomicSet = new Set(
        extractAtomicTokens(`${exchange.signals.sanitizedUserText} ${exchange.signals.sanitizedAssistantText}`),
      );
      const ambientMatch = opts.db.sessionFacts.some((sf) => {
        const sfMs = sf.created_at ? Date.parse(sf.created_at) : Number.NaN;
        if (!Number.isFinite(sfMs) || sfMs < exMs) return false;
        const entityWords = sf.entity_slug ? extractAtomicTokens(sf.entity_slug) : [];
        const entitySet = new Set(entityWords);
        const contentWords = extractAtomicTokens(sf.fact).filter((w) => !entitySet.has(w));
        return evaluateStoredFactMatch(exchangeAtomicSet, contentWords, entityWords).matchedFact;
      });
      if (ambientMatch) {
        return emit('successful_durable_write', 'committed_ambient_writeback');
      }
    }
    // Never invert a user correction or retraction into already_accurately_stored:
    // overlapping pre-existing DB rows on a correction represent a live conflict (high severity).
    if (!exchange.signals.correction.matched && dbCheck.matched) {
      return emit('intentional_non_retention', 'already_accurately_stored');
    }
  }

  // 5. Observability blind spots (fail-honest BEFORE declaring housekeeping_write_only or no_write_observed)
  if (opts.autoWritebackEnabled && !opts.db) {
    return emit('incomplete_evidence', 'ambient_writeback_unobservable');
  }
  const hasMalformedRows =
    typeof parsed.writeMeta?.malformedLineCount === 'number'
      ? parsed.writeMeta.malformedLineCount > 0
      : parsed.skippedLines > (parsed.writeMeta?.truncatedHead ? 1 : 0);
  if (hasMalformedRows) {
    return emit('incomplete_evidence', 'tool_result_status_unobservable');
  }
  const hasSidechains = (parsed.writeMeta?.sidechainCount ?? 0) > 0;
  const hasSubagentSpawn = exchange.calls.some((c) => c.kind === 'subagent_spawn');
  if (hasSidechains || hasSubagentSpawn) {
    return emit('incomplete_evidence', 'subagent_writes_unobserved');
  }

  // 6. Unrelated or housekeeping-only write invoked during exchange e (complete evidence, distinct gap)
  if (writeOutcome) return emit(writeOutcome.state, writeOutcome.subCode);
  if (exchange.calls.some((c) => c.kind === 'housekeeping_write')) {
    return emit('unrelated_write', 'housekeeping_write_only');
  }

  // 7. Complete evidence, retention intended, zero memory write invoked across e..e+1
  return emit('no_write_observed', 'no_write_observed');
}

/** Classify all genuine-user exchanges in a parsed transcript. */
export function classifyTranscriptWritePromises(
  parsed: ParsedTranscript,
  opts: ClassifyTranscriptOpts,
): TranscriptAuditSummary {
  const harness: AuditHarness = opts.harness ?? 'claude-code';
  const scanWork = opts.scanWork ?? createScanWork();
  const { exchanges, leadingPartialSignalled, truncatedHeadDropped } = buildExchanges(parsed, opts.mcpServers);

  const findings: WritePromiseFinding[] = [];
  if (leadingPartialSignalled) {
    findings.push({ ...leadingPartialSignalled, transcript_path: opts.transcriptPath, harness });
  }

  let exchangesSignalled = leadingPartialSignalled ? 1 : 0;
  let completeEvidenceSignalled = 0;
  let incompleteInExchanges = 0;

  for (let i = 0; i < exchanges.length; i++) {
    const ex = exchanges[i]!;
    const next = i + 1 < exchanges.length ? exchanges[i + 1] : undefined;
    const finding = classifySingleExchange(ex, next, parsed, opts, scanWork);
    if (finding) {
      exchangesSignalled++;
      if (finding.execution_state !== 'incomplete_evidence') {
        completeEvidenceSignalled++;
      } else {
        incompleteInExchanges++;
      }
      findings.push(finding);
    }
  }

  const blindHarness = harnessBlindSubCode(harness) !== null;
  const step1Blind = blindHarness || Boolean(opts.truncatedWindow);
  const hasMalformedRows =
    typeof parsed.writeMeta?.malformedLineCount === 'number'
      ? parsed.writeMeta.malformedLineCount > 0
      : parsed.skippedLines > (parsed.writeMeta?.truncatedHead ? 1 : 0);
  const fileWideBlind =
    (Boolean(opts.autoWritebackEnabled) && !opts.db) ||
    (parsed.writeMeta?.sidechainCount ?? 0) > 0 ||
    hasMalformedRows;
  const completeEvidenceExchanges = step1Blind
    ? 0
    : fileWideBlind
      ? completeEvidenceSignalled
      : Math.max(completeEvidenceSignalled, exchanges.length - incompleteInExchanges);

  return {
    exchanges_scanned: exchanges.length,
    complete_evidence_exchanges: completeEvidenceExchanges,
    exchanges_signalled: exchangesSignalled,
    complete_evidence_signalled: completeEvidenceSignalled,
    truncated_head_dropped: truncatedHeadDropped,
    findings,
  };
}
