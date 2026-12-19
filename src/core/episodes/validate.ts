import { createHash } from 'node:crypto';
import { isVoiceRef } from '../voice-ref/identity.ts';
import type { EpisodeInput, EpisodeObservation, EpisodePolicy, EpisodeRead, EpisodeScope } from './types.ts';

/** An episode error by registry code; `detail` names the specific limit or input behind it (the envelope's detail and why). */
export function failure(code: string, detail?: string): Error & { code: string; detail?: string } {
  return Object.assign(new Error(code), { code }, detail === undefined ? {} : { detail });
}

export function requireValid(value: unknown): asserts value {
  if (!value) throw failure('episodes_invalid');
}

export function digest(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function token(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z0-9][a-z0-9_.-]{0,62}$/.test(v) &&
    !['__proto__', 'constructor', 'prototype'].includes(v);
}

export function scopeOf(s: EpisodeScope): EpisodeScope {
  return { source_id: s.source_id, tenant: s.tenant, project: s.project, room: s.room };
}

export const defaultTerms = [
  'bash', 'edit', 'read', 'write', 'apply_patch', 'test', 'junit', 'test_failed', 'test_error', 'not_ok', 'capy', 'agentrun', 'openclaw',
  'tool_failed', 'tool_blocked', 'tool_timed_out', 'tool_cancelled', 'tool_unknown', 'run_failed', 'run_cancelled',
  'run_timed_out', 'run_blocked', 'run_unknown', 'ms', 's', 'percent', 'bytes', 'count', 'pi', 'codex', 'workflow', 'reverted',
  'claude-agent', 'claude-agent-sdk', 'codex-sdk', 'eve', 'external', 'claude-code-cli', 'codex-cli', 'claude-code',
  'timeout', 'timed_out', 'cancelled', 'canceled', 'blocked', 'rate_limited', 'permission_denied', 'not_found',
  'invalid_input', 'invalid_request', 'invalid_argument', 'tool_error', 'execution_failed', 'internal_error',
  'auth_failed', 'network_error', 'context_exceeded', 'aborted', 'crashed', 'unauthorized', 'forbidden', 'stream_unavailable', 'internal',
];
const origins = ['portable', 'junit', 'openclaw-file', 'openclaw-gateway', 'capy', 'agentrun'];
const kinds = new Set('run delegation handoff tool_call tool_result experiment_attempt verification correction regression_link skill_event restart recurrence artifact test compaction'.split(' '));
const statuses = new Set('unknown running pending waiting blocked ok error timeout cancelled crashed failed discarded passed completed abandoned reverted'.split(' '));
const handles = 'parent_event_id parent_run_id session_id turn_id task_id worker_id call_id retry_of step_id target_id verifier_id experiment_id artifact_ref counterexample'.split(' ');
const terms = 'tool skill_id error_code model runtime test_id variant objective hypothesis alternative setup control variable unit reason applicability domain subject'.split(' ');
const numerical = ['duration_ms', 'attempt', 'measurement', 'pr_number'];
const hashes = ['revision', 'artifact_hash', 'before_commit', 'after_commit'];
const optional = [...handles, ...terms, ...numerical, ...hashes, 'tool_exit_ok', 'task_verified_ok', 'args', 'result', 'stage', 'verdict', 'valid_until', 'voice_ref'];
const known = new Set([...optional, ...'schema_version source_id tenant project room event_id producer_stream seq occurred_at kind status provenance run_id cited_event_ids unknown_fields'.split(' ')]);

export function parsePolicy(value: unknown): EpisodePolicy {
  requireValid(record(value));
  const p = value as unknown as EpisodePolicy;
  requireValid(Object.values(scopeOf(p)).every(token) && /^[a-z0-9][a-z0-9-]{0,31}$/.test(p.source_id));
  requireValid(Array.isArray(p.inputs) && p.inputs.length > 0 && p.inputs.length <= 64);
  requireValid(Array.isArray(p.dictionary) && p.dictionary.length <= 512 && p.dictionary.every(token));
  requireValid(Array.isArray(p.readers) && p.readers.length <= 32 && p.readers.every(r => typeof r === 'string' && /^(?:oauth_client|legacy_token):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(r)));
  const ids = new Set<string>();
  for (const input of p.inputs) {
    requireValid(record(input) && origins.includes(input.origin) && [input.id, input.principal, input.producer].every(token));
    requireValid(!ids.has(input.id) && (input.verifier === undefined || typeof input.verifier === 'boolean'));
    ids.add(input.id);
    for (const id of [input.session_id, input.worker_id, input.run_id]) requireValid(id === undefined || token(id));
    requireValid(input.project_id === undefined || typeof input.project_id === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(input.project_id));
    requireValid(input.format === undefined || typeof input.format === 'string' && /^[a-z0-9+-]{1,32}$/.test(input.format));
    if (input.origin === 'openclaw-gateway') {
      requireValid(typeof input.session_key === 'string' && input.session_key.length > 0 && input.session_key.length <= 512);
    } else {
      requireValid(typeof input.path === 'string' && input.path.startsWith('/') && input.path.length <= 2048);
    }
  }
  for (const [key, max] of [['retention_days', 365], ['daily_events', 100000], ['daily_bytes', 268435456], ['retained_bytes', 1073741824], ['retained_events', 250000]] as const) {
    const limit = p[key];
    requireValid(limit === undefined || (Number.isSafeInteger(limit) && limit > 0 && limit <= max));
  }
  return {
    ...scopeOf(p), inputs: p.inputs.map(i => ({
      id: i.id, origin: i.origin, producer: i.producer, principal: i.principal, verifier: i.verifier,
      path: i.path, session_key: i.session_key, session_id: i.session_id, worker_id: i.worker_id,
      run_id: i.run_id, project_id: i.project_id, format: i.format,
    })), dictionary: p.dictionary, readers: p.readers, retention_days: p.retention_days,
    daily_events: p.daily_events, daily_bytes: p.daily_bytes, retained_bytes: p.retained_bytes, retained_events: p.retained_events,
  };
}

function safeMap(value: unknown, junit: boolean): boolean {
  return record(value) && Object.entries(value).every(([k, v]) =>
    junit && k === 'certified_serial' && v === true ||
    ['count', 'limit', 'offset', 'exit_code', 'bytes', 'passed', 'failed', 'skipped', 'ok', 'timeout_ms', 'content_blocks',
      'release_order', 'assertions', 'todo', 'threshold_value', 'threshold_passed', 'parallel', 'retries', 'exit-code', 'failed-count'].includes(k)
    && (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e9)));
}

function validHandle(id: unknown, input: EpisodeInput, dict: Set<string>): id is string {
  return token(id) && (/^(?:id-[a-f0-9]{32}|[a-z]{1,5}[0-9]{1,12})$/.test(id) ||
    [input.id, input.principal, input.worker_id, input.run_id, input.session_id].includes(id) || dict.has(id));
}

export function sanitizeEvent(value: unknown, req: EpisodeRead): Omit<EpisodeObservation, 'first_available_at'> | null {
  if (!record(value) || value.schema_version !== 'engineering-event/v1') return null;
  const { input, scope } = req;
  if ('visibility' in value || 'visibility_acl' in value || 'classification' in value) return null;
  if (!Object.entries(scopeOf(scope)).every(([key, v]) => value[key] === v)) return null;
  const dict = new Set([...defaultTerms, ...req.dictionary]);
  const id = (v: unknown) => validHandle(v, input, dict);
  if (!id(value.event_id) || value.producer_stream !== input.id || !token(value.kind) || !kinds.has(value.kind)
    || !token(value.status) || !statuses.has(value.status) || !['observed', 'agent_reported', 'derived'].includes(value.provenance as string)
    || !(value.run_id === null || id(value.run_id)) || !(value.occurred_at === null || timestamp(value.occurred_at))
    || !(value.seq === null || (Number.isSafeInteger(value.seq) && Number(value.seq) >= 0))) return null;
  if (!Array.isArray(value.cited_event_ids) || value.cited_event_ids.length > 32 || !value.cited_event_ids.every(id)
    || (value.provenance === 'derived' && value.cited_event_ids.length === 0)) return null;
  const row: Record<string, unknown> = {
    ...scopeOf(scope), schema_version: value.schema_version, event_id: value.event_id, producer_stream: input.id,
    seq: value.seq, occurred_at: value.occurred_at, kind: value.kind, status: value.status, run_id: value.run_id,
    provenance: value.provenance, cited_event_ids: value.cited_event_ids,
    origin: input.origin, producer: input.producer, input_id: input.id, principal: input.principal, verifier: input.verifier === true,
  };
  const missing = new Set<string>();
  let redacted = Object.keys(value).some(key => !known.has(key));
  if (Array.isArray(value.unknown_fields)) {
    for (const f of value.unknown_fields) {
      if (known.has(f)) missing.add(f);
      else redacted = true;
    }
  }
  for (const k of optional) {
    const v = value[k];
    if (v === undefined || v === null) continue;
    let safe: boolean;
    if (handles.includes(k)) safe = id(v);
    else if (terms.includes(k)) safe = token(v) && dict.has(v);
    else if (hashes.includes(k)) safe = typeof v === 'string' && (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v) || (k === 'revision' && dict.has(v)));
    else if (numerical.includes(k)) safe = typeof v === 'number' && Number.isFinite(v) && (k === 'measurement' || (Number.isSafeInteger(v) && v >= 0));
    else if (k === 'result' && (input.origin === 'capy' || input.origin === 'agentrun')) {
      safe = record(v) && Object.entries(v).every(([key, n]) =>
        ['provisional', 'has_pending'].includes(key) ? n === true :
          ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'].includes(key)
            && Number.isSafeInteger(n) && Number(n) >= 0);
    } else if (k === 'result' && value.kind === 'compaction') {
      safe = record(v) && Object.entries(v).every(([key, n]) =>
        key === 'tokens_before' && typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e9);
    } else if (k === 'args' || k === 'result') safe = safeMap(v, input.origin === 'junit') && (input.origin === 'junit' || typeof value.tool === 'string' && dict.has(value.tool));
    else if (k === 'stage') safe = ['suggested', 'read', 'applied'].includes(v as string) && (v !== 'applied' || !!(row.revision && row.step_id && row.skill_id));
    else if (k === 'verdict') safe = ['supports', 'contradicts', 'unknown'].includes(v as string);
    else if (k === 'valid_until') safe = timestamp(v);
    else if (k === 'voice_ref') safe = isVoiceRef(v);
    else safe = typeof v === 'boolean';
    if (safe) row[k] = v;
    else {
      missing.add(k);
      redacted = true;
    }
  }
  row.unknown_fields = [...missing].sort();
  row.redacted = redacted;
  if (Buffer.byteLength(JSON.stringify(row)) > 4096) {
    for (const k of optional) delete row[k];
    row.redacted = true;
    if (Buffer.byteLength(JSON.stringify(row)) > 4096) return null;
  }
  return row as unknown as Omit<EpisodeObservation, 'first_available_at'>;
}
