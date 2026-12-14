/**
 * Leaf-level redaction, hard exclusions, GBrain read-tool citation stubs,
 * and anti-poison-pill per-event quarantine for observable experience capture.
 *
 * Invariants:
 *   1. Hidden reasoning & internal prompts are dropped unconditionally.
 *   2. GBrain read-tool raw bodies are replaced with citation-only stubs.
 *   3. 1 MiB pre-redaction byte cap is enforced BEFORE planRedaction.
 *   4. Raw string leaves are redacted BEFORE JSON serialization using a
 *      two-pass session-scoped EchoDictionary (stopping JSON-escaped and
 *      cross-event echo leaks).
 *   5. 256 KiB post-redaction output cap runs AFTER redaction so secrets
 *      straddling the 256 KiB boundary are scrubbed whole before slicing.
 *   6. Iterative stack walk enforces 128-depth and 25k-node caps.
 *   7. Per-event redaction fault quarantines ONLY that event as a count-only
 *      gap_marker ('redaction_quarantined') with zero raw bytes written.
 */
import { applyRedaction, planRedaction, TRANSCRIPT_LANE_SCAN_OPTS, type EchoDictionary, type RedactionPlan } from '../secret-scan.ts';
import { isSensitiveTraceKey } from '../sensitive-keys.ts';
import { holdsCredential } from '../storage-manifest/schema.ts';
import {
  EXPERIENCE_SCHEMA_VERSION,
  extractCitationStubsFromToolResult,
  extractGbrainCliReadSlug,
  isGbrainReadTool,
  type ExperienceHarness,
  type ObservableExperienceEventV1,
  type RawObservableRecord,
} from './schema.ts';

export const EXPERIENCE_REDACTOR_VERSION = 'v1';
export const PRE_REDACTION_FIELD_CAP_BYTES = 1024 * 1024; // 1 MiB
export const POST_REDACTION_OUTPUT_CAP_BYTES = 256 * 1024; // 256 KiB
export const EVENT_MAX_SERIALIZED_BYTES = 1024 * 1024; // 1 MiB cumulative per-event cap
export const PROMPT_SUMMARY_MAX_BYTES = 512;
export const REDACT_MAX_DEPTH = 128;
export const REDACT_MAX_NODES = 25_000;
const ECHO_DICTIONARY_MAX_ENTRIES = 1024;

const HERMES_INTERNAL_REASONING_RE = /^\[System: Your previous response contained only internal reasoning\b/;
const HIDDEN_REASONING_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning', 'reasoning_content', 'internal_thought']);
const INTERNAL_PROMPT_TYPES = new Set(['hook_additional_context', 'hook_success', 'system_prompt_addition', 'prepend_context']);

const URL_USERINFO_RE = /(https?:\/\/|postgres(?:ql)?:\/\/|redis:\/\/|s3:\/\/|sftp:\/\/)([^\s/@:'"]+):([^\s/@'"]+)@/gi;
const PRESIGNED_PARAM_RE = /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|Signature|sig|token|access_token|api_key|apikey|key)=)([^&#\s'"]+)/gi;
const RECOVERY_KEY_RE = /(?:gbrain-rk-v\d+-[A-Za-z0-9_-]{16,}|GBRAIN_RECOVERY_KEY=[A-Za-z0-9_+\/=-]{16,})(?![A-Za-z0-9_+\/=-])/g;

export class ExperienceRedactionFault extends Error {
  readonly ruleId: string;
  readonly jsonPath: string;
  constructor(ruleId: string, jsonPath: string, message: string) {
    super(message);
    this.name = 'ExperienceRedactionFault';
    this.ruleId = ruleId;
    this.jsonPath = jsonPath;
  }
}

export function isHiddenReasoningBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
  const b = block as Record<string, unknown>;
  if (typeof b.type === 'string' && HIDDEN_REASONING_TYPES.has(b.type)) return true;
  if (b.thought === true) return true;
  if ('thinkingSignature' in b || 'encrypted_content' in b) return true;
  return false;
}

export function isInternalPromptEntry(entry: unknown, text?: string): boolean {
  if (typeof text === 'string' && HERMES_INTERNAL_REASONING_RE.test(text.trim())) return true;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  if (e.role === 'system' || e.role === 'developer') return true;
  if (e.isMeta === true || e.isCompactSummary === true) return true;
  if (typeof e.type === 'string' && INTERNAL_PROMPT_TYPES.has(e.type)) return true;
  if ('systemPromptAddition' in e || 'prependContext' in e) return true;
  const attachment = e.attachment as Record<string, unknown> | undefined;
  if (attachment && typeof attachment.type === 'string' && INTERNAL_PROMPT_TYPES.has(attachment.type)) return true;
  return false;
}

function sliceUtf8Bytes(text: string, maxBytes: number): { value: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= maxBytes) return { value: text, truncated: false, originalBytes };
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  let end = buf.length;
  // Avoid splitting a multi-byte UTF-8 character at the boundary.
  while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end--;
  if (end > 0) {
    const lead = buf[end - 1]!;
    const expectedLen = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (buf.length - (end - 1) < expectedLen) end--;
  }
  let sliced = buf.subarray(0, Math.max(0, end)).toString('utf8');
  // Never leave a torn <REDACTED:...> token at the truncation boundary.
  const openTag = sliced.lastIndexOf('<REDACTED:');
  if (openTag !== -1 && sliced.indexOf('>', openTag) === -1) {
    sliced = sliced.slice(0, openTag);
  }
  return { value: sliced, truncated: true, originalBytes };
}

function seedEchoValue(echoValues: EchoDictionary, pattern: string, value: string): void {
  if (value.length < 8 || value.length > 512) return;
  if (echoValues.size >= ECHO_DICTIONARY_MAX_ENTRIES) return;
  if (!echoValues.has(value)) echoValues.set(value, pattern);
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped !== value && jsonEscaped.length <= 512 && echoValues.size < ECHO_DICTIONARY_MAX_ENTRIES && !echoValues.has(jsonEscaped)) {
    echoValues.set(jsonEscaped, pattern);
  }
}

function scrubCustomPatterns(text: string, echoValues: EchoDictionary, rules: Set<string>): { text: string; count: number } {
  let count = 0;
  let out = text.replace(URL_USERINFO_RE, (_m, proto: string, user: string, pass: string) => {
    count++;
    rules.add('url_userinfo');
    seedEchoValue(echoValues, 'url_userinfo', pass);
    return proto + user + ':<REDACTED:url_userinfo>@';
  });
  out = out.replace(PRESIGNED_PARAM_RE, (_m, prefix: string, val: string) => {
    count++;
    rules.add('presigned_url');
    seedEchoValue(echoValues, 'presigned_url', val);
    return prefix + '<REDACTED:presigned_url>';
  });
  out = out.replace(RECOVERY_KEY_RE, (match: string) => {
    count++;
    rules.add('gbrain_recovery_key');
    seedEchoValue(echoValues, 'gbrain_recovery_key', match);
    const eqIdx = match.indexOf('=');
    if (eqIdx > 0) {
      seedEchoValue(echoValues, 'gbrain_recovery_key', match.slice(eqIdx + 1));
      return match.slice(0, eqIdx + 1) + '<REDACTED:gbrain_recovery_key>';
    }
    return '<REDACTED:gbrain_recovery_key>';
  });
  return { text: out, count };
}

interface PendingLeaf {
  jsonPath: string;
  apply: (redacted: string) => void;
  plan: RedactionPlan;
  postCapBytes?: number;
  onTruncated?: (originalBytes: number, reason: string) => void;
}

interface WalkState {
  echoValues: EchoDictionary;
  rules: Set<string>;
  redactionCount: number;
  leaves: PendingLeaf[];
  nodesVisited: number;
  preRedactionTruncated: boolean;
  maxOriginalBytes: number;
  seq: number;
}

function planLeafString(
  raw: string,
  jsonPath: string,
  state: WalkState,
  apply: (value: string) => void,
  postCapBytes?: number,
  onTruncated?: (originalBytes: number, reason: string) => void,
): void {
  const pre = sliceUtf8Bytes(raw, PRE_REDACTION_FIELD_CAP_BYTES);
  if (pre.truncated) {
    state.preRedactionTruncated = true;
    state.maxOriginalBytes = Math.max(state.maxOriginalBytes, pre.originalBytes);
    onTruncated?.(pre.originalBytes, 'pre_redaction_cap');
  }
  const custom = scrubCustomPatterns(pre.value, state.echoValues, state.rules);
  state.redactionCount += custom.count;
  // Scan raw string leaves directly with full transcript-lane rules (cookies, .netrc, labeled creds),
  // plus unescaped JSON string forms when escaped quotes or slashes appear.
  const scanOpts = {
    ...TRANSCRIPT_LANE_SCAN_OPTS,
    highEntropy: true,
    echoValues: state.echoValues,
  };
  const plan = planRedaction(custom.text, scanOpts);
  if (custom.text.includes('\\"') || custom.text.includes('\\/')) {
    const unescaped = custom.text.replaceAll('\\"', '"').replaceAll('\\/', '/');
    const escapedCustom = scrubCustomPatterns(unescaped, state.echoValues, state.rules);
    if (escapedCustom.count > 0) state.redactionCount += escapedCustom.count;
    const escapedPlan = planRedaction(escapedCustom.text, scanOpts);
    for (const hit of escapedPlan.redactions) {
      state.rules.add(hit.pattern);
    }
    for (const [val, pat] of escapedPlan.echoValues) {
      seedEchoValue(state.echoValues, pat, val);
    }
  }
  for (const hit of plan.redactions) {
    state.rules.add(hit.pattern);
    state.redactionCount++;
  }
  for (const [val, pat] of plan.echoValues) {
    seedEchoValue(state.echoValues, pat, val);
  }
  state.leaves.push({ jsonPath, apply, plan, postCapBytes, onTruncated });
}

function walkAndPlanValue(
  root: unknown,
  rootPath: string,
  state: WalkState,
  onTruncated?: (originalBytes: number, reason: string) => void,
): unknown {
  if (typeof root === 'string') {
    let out = '';
    planLeafString(root, rootPath, state, (v) => { out = v; }, POST_REDACTION_OUTPUT_CAP_BYTES, onTruncated);
    return { __pendingRef: () => out };
  }
  if (root === null || typeof root !== 'object') return root;

  type Frame = {
    src: unknown;
    depth: number;
    path: string;
    inSensitiveKey: boolean;
    assign: (val: unknown) => void;
  };
  let result: unknown;
  const stack: Frame[] = [{ src: root, depth: 0, path: rootPath, inSensitiveKey: false, assign: (v) => { result = v; } }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    state.nodesVisited++;
    if (state.nodesVisited > REDACT_MAX_NODES) {
      throw new ExperienceRedactionFault('node_limit_exceeded', frame.path, 'Exceeded iterative redaction node cap (' + REDACT_MAX_NODES + ')');
    }
    if (frame.depth > REDACT_MAX_DEPTH) {
      throw new ExperienceRedactionFault('depth_limit_exceeded', frame.path, 'Exceeded iterative redaction depth cap (' + REDACT_MAX_DEPTH + ')');
    }
    const val = frame.src;
    if (frame.inSensitiveKey && (typeof val === 'string' || typeof val === 'number')) {
      const rawStr = String(val);
      if (rawStr.trim() !== '') {
        state.rules.add('sensitive_key');
        state.redactionCount++;
        seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
        frame.assign('<REDACTED:sensitive_key>');
        continue;
      }
      frame.assign(val);
      continue;
    }
    if (typeof val === 'string') {
      planLeafString(val, frame.path, state, frame.assign, POST_REDACTION_OUTPUT_CAP_BYTES, onTruncated);
      continue;
    }
    if (val === null || typeof val !== 'object') {
      frame.assign(val);
      continue;
    }
    if (Array.isArray(val)) {
      const arr = new Array<unknown>(val.length);
      frame.assign(arr);
      for (let i = val.length - 1; i >= 0; i--) {
        const idx = i;
        stack.push({
          src: val[idx],
          depth: frame.depth + 1,
          path: frame.path + '[' + idx + ']',
          inSensitiveKey: frame.inSensitiveKey,
          assign: (v) => { arr[idx] = v; },
        });
      }
      continue;
    }
    const obj: Record<string, unknown> = {};
    frame.assign(obj);
    const entries = Object.entries(val as Record<string, unknown>);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [k, v] = entries[i]!;
      const childPath = frame.path ? frame.path + '.' + k : k;
      if (k === 'thinking' || k === 'redacted_thinking' || k === 'thinkingSignature' || k === 'encrypted_content') {
        continue;
      }
      const childSensitive = frame.inSensitiveKey || isSensitiveTraceKey(k) || holdsCredential(k, v);
      if (childSensitive && (typeof v === 'string' || typeof v === 'number')) {
        const rawStr = String(v);
        if (rawStr.trim() !== '') {
          state.rules.add('sensitive_key');
          state.redactionCount++;
          seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
          obj[k] = '<REDACTED:sensitive_key>';
          continue;
        }
      }
      stack.push({
        src: v,
        depth: frame.depth + 1,
        path: childPath,
        inSensitiveKey: childSensitive,
        assign: (assigned) => { obj[k] = assigned; },
      });
    }
  }
  return result;
}

export interface QuarantineRecord {
  harness: ExperienceHarness;
  session_id_hash: string;
  seq: number;
  rule_id: string;
  json_path: string;
  redactor_version: string;
}

export interface RedactBatchInput {
  harness: ExperienceHarness;
  sourceId: string;
  records: readonly RawObservableRecord[];
  hashSession: (rawSessionId: string) => string;
  deriveEventId: (opts: { harness: ExperienceHarness; sessionIdHash: string; stream: string; anchor: string; dedupKey: string }) => string;
  echoValues?: EchoDictionary;
  startSeq?: number;
  /** Default false: user_message records are dropped unless explicitly enabled; when true, bounded to 512 bytes after redaction. */
  capturePromptSummary?: boolean;
}

export interface RedactBatchResult {
  events: ObservableExperienceEventV1[];
  quarantined: QuarantineRecord[];
  totalRedactions: number;
}

function inferToolSlugFromInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string') return extractGbrainCliReadSlug(rawInput);
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    if (typeof rec.slug === 'string' && rec.slug.trim()) return rec.slug.trim();
    if (typeof rec.page === 'string' && rec.page.trim()) return rec.page.trim();
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string') {
        const slug = extractGbrainCliReadSlug(val);
        if (slug) return slug;
      } else if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        const slug = extractGbrainCliReadSlug((val as string[]).join(' '));
        if (slug) return slug;
      }
    }
  }
  return undefined;
}

function makeQuarantineOutput(
  err: unknown,
  defaultRule: string,
  meta: {
    harness: ExperienceHarness;
    sourceId: string;
    eventId: string;
    sessionIdHash: string;
    parentHash?: string;
    captainHash?: string;
    seq: number;
    timestamp: string;
    rotationGeneration: number;
    dedupKey: string;
  },
): { quarantineEvent: ObservableExperienceEventV1; quarantine: QuarantineRecord } {
  const ruleId = err instanceof ExperienceRedactionFault ? err.ruleId : defaultRule;
  const jsonPath = err instanceof ExperienceRedactionFault ? err.jsonPath : '$';
  const quarantine: QuarantineRecord = {
    harness: meta.harness,
    session_id_hash: meta.sessionIdHash,
    seq: meta.seq,
    rule_id: ruleId,
    json_path: jsonPath,
    redactor_version: EXPERIENCE_REDACTOR_VERSION,
  };
  const quarantineEvent: ObservableExperienceEventV1 = {
    schema_version: EXPERIENCE_SCHEMA_VERSION,
    event_id: meta.eventId,
    source_id: meta.sourceId,
    harness: meta.harness,
    session_id_hash: meta.sessionIdHash,
    ...(meta.parentHash ? { parent_session_id_hash: meta.parentHash } : {}),
    ...(meta.captainHash ? { captain_id_hash: meta.captainHash } : {}),
    seq: meta.seq,
    timestamp: meta.timestamp,
    rotation_generation: meta.rotationGeneration,
    dedup_key: meta.dedupKey,
    kind: 'gap_marker',
    gap_reason: 'redaction_quarantined',
    gap_meta: {
      harness: quarantine.harness,
      session_id_hash: quarantine.session_id_hash,
      seq: quarantine.seq,
      rule_id: quarantine.rule_id,
      json_path: quarantine.json_path,
      redactor_version: quarantine.redactor_version,
    },
    missing_markers: ['redaction_quarantined'],
    redaction: { version: EXPERIENCE_REDACTOR_VERSION, rules_applied: [ruleId], count: 1 },
  };
  return { quarantineEvent, quarantine };
}

export function redactObservableBatch(input: RedactBatchInput): RedactBatchResult {
  const echoValues: EchoDictionary = input.echoValues ?? new Map<string, string>();
  const toolCallByCallId = new Map<string, { tool_name?: string; raw_input?: unknown }>();
  const startSeq = input.startSeq ?? 0;
  const seqBySession = new Map<string, number>();

  type StagedEvent = {
    event: ObservableExperienceEventV1;
    state: WalkState;
    rawRecord: RawObservableRecord;
    pendingInputRef?: { __pendingRef: () => string };
  };

  const staged: Array<StagedEvent | { quarantineEvent: ObservableExperienceEventV1; quarantine: QuarantineRecord }> = [];

  const allowPromptSummary = input.capturePromptSummary === true;

  // Pass 1: Plan leaf redactions across every event, populating the shared session EchoDictionary.
  for (let i = 0; i < input.records.length; i++) {
    const rec = input.records[i]!;
    if (rec.kind === 'user_message' && !allowPromptSummary) continue;
    const sessionIdHash = input.hashSession(rec.raw_session_id || 'unknown');
    const seq = seqBySession.get(sessionIdHash) ?? startSeq;
    seqBySession.set(sessionIdHash, seq + 1);
    const parentHash = rec.raw_parent_session_id ? input.hashSession(rec.raw_parent_session_id) : undefined;
    const captainHash = rec.raw_captain_id ? input.hashSession(rec.raw_captain_id) : undefined;
    const stream = rec.stream ?? 'main';
    const anchor = rec.anchor ?? ('seq-' + seq);
    const stableSlot = rec.anchor ? ('anchor-' + rec.anchor) : String(seq);
    const dedupKey = input.harness + ':' + sessionIdHash + ':' + (rec.rotation_generation ?? 0) + ':' + stableSlot + ':' + rec.kind;
    const eventId = input.deriveEventId({
      harness: input.harness,
      sessionIdHash,
      stream,
      anchor,
      dedupKey,
    });

    if (rec.kind === 'tool_call' && rec.tool_call_id) {
      toolCallByCallId.set(rec.tool_call_id, { tool_name: rec.tool_name, raw_input: rec.raw_input });
    }

    const state: WalkState = {
      echoValues,
      rules: new Set<string>(),
      redactionCount: 0,
      leaves: [],
      nodesVisited: 0,
      preRedactionTruncated: false,
      maxOriginalBytes: 0,
      seq,
    };

    try {
      const event: ObservableExperienceEventV1 = {
        schema_version: EXPERIENCE_SCHEMA_VERSION,
        event_id: eventId,
        source_id: input.sourceId,
        harness: input.harness,
        session_id_hash: sessionIdHash,
        ...(parentHash ? { parent_session_id_hash: parentHash } : {}),
        ...(captainHash ? { captain_id_hash: captainHash } : {}),
        seq,
        timestamp: rec.timestamp || new Date(0).toISOString(),
        rotation_generation: rec.rotation_generation ?? 0,
        dedup_key: dedupKey,
        kind: rec.kind,
        ...(rec.usage ? { usage: rec.usage } : {}),
        missing_markers: [...(rec.missing_markers ?? [])],
        redaction: { version: EXPERIENCE_REDACTOR_VERSION, rules_applied: [], count: 0 },
        ...(rec.dropped_excluded_blocks ? { dropped_excluded_blocks: rec.dropped_excluded_blocks } : {}),
      };

      const markTruncated = (originalBytes: number, reason: string) => {
        event.truncated = true;
        event.truncation_reason = event.truncation_reason ?? reason;
        event.original_bytes = Math.max(event.original_bytes ?? 0, originalBytes);
      };
      if (rec.truncated) {
        event.truncated = true;
        if (rec.truncation_reason) {
          planLeafString(rec.truncation_reason, 'truncation_reason', state, (v) => { event.truncation_reason = v; });
        }
        if (rec.original_bytes !== undefined) event.original_bytes = rec.original_bytes;
      }

      // Route ALL persisted free-form metadata strings through shared leaf redaction + EchoDictionary.
      if (rec.harness_version) planLeafString(rec.harness_version, 'harness_version', state, (v) => { event.harness_version = v; });
      if (rec.subagent_path) planLeafString(rec.subagent_path, 'subagent_path', state, (v) => { event.subagent_path = v; });
      if (rec.sender_relation) planLeafString(rec.sender_relation, 'sender_relation', state, (v) => { event.sender_relation = v; });
      if (rec.run_id) planLeafString(rec.run_id, 'run_id', state, (v) => { event.run_id = v; });
      if (rec.model) planLeafString(rec.model, 'model', state, (v) => { event.model = v; });
      if (rec.tool_call_id) planLeafString(rec.tool_call_id, 'tool_call_id', state, (v) => { event.tool_call_id = v; });
      if (rec.tool_name) planLeafString(rec.tool_name, 'tool_name', state, (v) => { event.tool_name = v; });

      if (rec.text !== undefined) {
        const textCap = rec.kind === 'user_message' ? PROMPT_SUMMARY_MAX_BYTES : POST_REDACTION_OUTPUT_CAP_BYTES;
        const textTruncReason = rec.kind === 'user_message' ? 'prompt_summary_cap' : 'post_redaction_cap';
        planLeafString(
          rec.text,
          'text',
          state,
          (v) => { event.text = v; },
          textCap,
          (origBytes) => markTruncated(origBytes, textTruncReason),
        );
      }

      let pendingInputRef: { __pendingRef: () => string } | undefined;
      if (rec.raw_input !== undefined) {
        const walked = walkAndPlanValue(rec.raw_input, 'sanitized_input', state, markTruncated);
        if (walked && typeof walked === 'object' && '__pendingRef' in walked) {
          pendingInputRef = walked as { __pendingRef: () => string };
        } else {
          event.sanitized_input = walked;
        }
      }

      if (rec.kind === 'tool_result') {
        const linkedCall = rec.tool_call_id ? toolCallByCallId.get(rec.tool_call_id) : undefined;
        const effectiveToolName = rec.tool_name ?? linkedCall?.tool_name;
        if (effectiveToolName && !event.tool_name) event.tool_name = effectiveToolName;
        event.exit_status = rec.exit_status ?? null;
        event.ok = rec.ok ?? null;
        const existingStubs = [
          ...(rec.citation_stub ? [rec.citation_stub] : []),
          ...(rec.citation_stubs ?? []),
        ];
        if (isGbrainReadTool(effectiveToolName, linkedCall?.raw_input) || existingStubs.length > 0) {
          const stubs = existingStubs.length > 0 && !rec.raw_stdout
            ? existingStubs.map((s) => ({
                slug: String(s.slug || '_unparsed_brain_reference').slice(0, 180),
                source_id: String(s.source_id || input.sourceId).slice(0, 128),
                content_hash: s.content_hash ? String(s.content_hash).slice(0, 128) : null,
                chunk_id: s.chunk_id ? String(s.chunk_id).slice(0, 128) : null,
                redacted_reason: 'brain_memory_reference_only' as const,
              }))
            : extractCitationStubsFromToolResult(
                rec.raw_stdout,
                input.sourceId,
                inferToolSlugFromInput(linkedCall?.raw_input),
              );
          event.citation_stub = stubs[0];
          if (stubs.length > 1) event.citation_stubs = stubs;
          state.rules.add('brain_memory_reference_only');
          // Never persist raw GBrain read-tool bodies.
          event.bounded_stdout = undefined;
          event.bounded_stderr = undefined;
        } else {
          if (rec.raw_stdout !== undefined) {
            planLeafString(rec.raw_stdout, 'bounded_stdout', state, (v) => { event.bounded_stdout = v; }, POST_REDACTION_OUTPUT_CAP_BYTES, markTruncated);
          }
          if (rec.raw_stderr !== undefined) {
            planLeafString(rec.raw_stderr, 'bounded_stderr', state, (v) => { event.bounded_stderr = v; }, POST_REDACTION_OUTPUT_CAP_BYTES, markTruncated);
          }
        }
      }

      if (rec.artifact_ref) {
        const art: NonNullable<ObservableExperienceEventV1['artifact_ref']> = {
          path_rel: '',
          sha256: '',
          bytes: rec.artifact_ref.bytes,
        };
        planLeafString(rec.artifact_ref.path_rel, 'artifact_ref.path_rel', state, (v) => { art.path_rel = v; });
        planLeafString(rec.artifact_ref.sha256, 'artifact_ref.sha256', state, (v) => { art.sha256 = v; });
        if (rec.artifact_ref.commit_sha !== undefined) {
          planLeafString(rec.artifact_ref.commit_sha, 'artifact_ref.commit_sha', state, (v) => { art.commit_sha = v; });
        }
        if (rec.artifact_ref.pr_ref !== undefined) {
          planLeafString(rec.artifact_ref.pr_ref, 'artifact_ref.pr_ref', state, (v) => { art.pr_ref = v; });
        }
        if (rec.artifact_ref.check_verdict !== undefined) {
          planLeafString(rec.artifact_ref.check_verdict, 'artifact_ref.check_verdict', state, (v) => { art.check_verdict = v; });
        }
        event.artifact_ref = art;
      }
      if (rec.gap_reason) {
        event.gap_reason = rec.gap_reason;
        if (rec.gap_meta) {
          const gm: Record<string, string | number | boolean> = {};
          for (const [gk, gv] of Object.entries(rec.gap_meta)) {
            if (typeof gv === 'string') {
              planLeafString(gv, 'gap_meta.' + gk, state, (v) => { gm[gk] = v; });
            } else {
              gm[gk] = gv;
            }
          }
          event.gap_meta = gm;
        }
      }

      staged.push({ event, state, rawRecord: rec, pendingInputRef });
    } catch (err) {
      staged.push(makeQuarantineOutput(err, 'redactor_exception', {
        harness: input.harness,
        sourceId: input.sourceId,
        eventId,
        sessionIdHash,
        parentHash,
        captainHash,
        seq,
        timestamp: rec.timestamp || new Date(0).toISOString(),
        rotationGeneration: rec.rotation_generation ?? 0,
        dedupKey,
      }));
    }
  }

  // Pass 2: Apply all planned redactions using the fully populated session EchoDictionary,
  // THEN apply post-redaction 256 KiB byte truncation.
  const events: ObservableExperienceEventV1[] = [];
  const quarantined: QuarantineRecord[] = [];
  let totalRedactions = 0;

  for (const item of staged) {
    if ('quarantineEvent' in item) {
      events.push(item.quarantineEvent);
      quarantined.push(item.quarantine);
      continue;
    }
    const { event, state, pendingInputRef } = item;
    try {
      for (const leaf of state.leaves) {
        const before = leaf.plan.text;
        const applied = applyRedaction({ ...leaf.plan, echoValues });
        if (applied !== before && leaf.plan.claimed.length === 0) {
          state.rules.add('echo_dictionary');
          state.redactionCount++;
        }
        let finalVal = applied;
        if (leaf.postCapBytes !== undefined) {
          const capped = sliceUtf8Bytes(finalVal, leaf.postCapBytes);
          if (capped.truncated) {
            finalVal = capped.value;
            leaf.onTruncated?.(Math.max(capped.originalBytes, state.maxOriginalBytes), 'post_redaction_cap');
          }
        }
        leaf.apply(finalVal);
      }
      if (pendingInputRef) {
        event.sanitized_input = pendingInputRef.__pendingRef();
      }
      event.redaction = {
        version: EXPERIENCE_REDACTOR_VERSION,
        rules_applied: [...state.rules].sort(),
        count: state.redactionCount,
      };
      const serializedBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (serializedBytes > EVENT_MAX_SERIALIZED_BYTES) {
        throw new ExperienceRedactionFault(
          'event_size_exceeded',
          '$',
          'Redacted event exceeded cumulative per-event byte cap (' + EVENT_MAX_SERIALIZED_BYTES + ')',
        );
      }
      totalRedactions += state.redactionCount;
      events.push(event);
    } catch (err) {
      const q = makeQuarantineOutput(err, 'redactor_apply_exception', {
        harness: input.harness,
        sourceId: event.source_id,
        eventId: event.event_id,
        sessionIdHash: event.session_id_hash,
        seq: event.seq,
        timestamp: event.timestamp,
        rotationGeneration: event.rotation_generation,
        dedupKey: event.dedup_key,
      });
      quarantined.push(q.quarantine);
      events.push(q.quarantineEvent);
    }
  }

  return { events, quarantined, totalRedactions };
}
