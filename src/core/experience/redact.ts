/**
 * Leaf-level redaction, hard exclusions, GBrain read-tool citation stubs,
 * and anti-poison-pill per-event quarantine for observable experience capture.
 *
 * Invariants:
 *   1. Hidden reasoning & internal prompts are dropped unconditionally.
 *   2. GBrain read-tool raw bodies are replaced with citation-only stubs;
 *      secret-reveal tool results are dropped unconditionally.
 *   3. 1 MiB pre-redaction byte cap is enforced BEFORE planRedaction.
 *   4. Raw string leaves (and object keys) are redacted BEFORE JSON serialization
 *      with direct span mapping for JSON-escaped quotes/slashes plus a two-pass
 *      session-scoped EchoDictionary.
 *   5. 256 KiB post-redaction output cap runs AFTER redaction so secrets
 *      straddling the 256 KiB boundary are scrubbed whole before slicing.
 *   6. Iterative stack walk enforces 128-depth and 25k-node caps with structural-only
 *      quarantine paths (zero user keys in gap_meta.json_path).
 *   7. Per-event redaction fault quarantines ONLY that event as a count-only
 *      gap_marker ('redaction_quarantined') with zero raw bytes written.
 */
import { createHash } from 'node:crypto';
import { applyRedaction, planRedaction, TRANSCRIPT_LANE_SCAN_OPTS, type EchoDictionary, type RedactionPlan } from '../secret-scan.ts';
import { isSensitiveTraceKey } from '../sensitive-keys.ts';
import { isValidSourceId } from '../source-id.ts';
import { holdsCredential } from '../storage-manifest/schema.ts';
import {
  inferToolSlugFromInput,
  inferToolSourceIdFromInput,
  isGbrainReadTool,
  isGbrainSecretRevealTool,
} from './brain-read-tools.ts';
import {
  canonicalizeExperienceTimestamp,
  EXPERIENCE_MISSING_MARKER_SET,
  EXPERIENCE_SCHEMA_VERSION,
  extractCitationStubsFromToolResult,
  GAP_MARKER_REASON_SET,
  RESERVED_EXPERIENCE_SOURCE_IDS,
  type ExperienceCitationStub,
  type ExperienceDroppedBlocks,
  type ExperienceHarness,
  type ExperienceUsage,
  type GapMarkerReason,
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

export { isHiddenReasoningBlock, isInternalPromptEntry } from './schema.ts';

// Bounded user {1,128} and password {1,256} with disjoint \/ vs non-backslash class; always gated on text.includes('@').
const URL_USERINFO_RE = /(https?:(?:\/\/|\\\/\\\/)|postgres(?:ql)?:(?:\/\/|\\\/\\\/)|redis(?:s)?:(?:\/\/|\\\/\\\/)|mysql:(?:\/\/|\\\/\\\/)|mongodb(?:\+srv)?:(?:\/\/|\\\/\\\/)|amqp:(?:\/\/|\\\/\\\/)|s3:(?:\/\/|\\\/\\\/)|sftp:(?:\/\/|\\\/\\\/))([^\s/@:'"\\,;{}()\[\]?#]{1,128}):((?:\\\/|[^\s/@'"\\,;?#{}\[\]()]){1,256}(?:@(?:\\\/|[^\s/@'"\\,;?#{}\[\]()]){1,64}){0,4})@(?=[^@\s/'"\\,;?#{}\[\]()]+(?::\d+)?(?:\/|\\\/|[?&#\s'"\\,;{}()\[\]]|$))/gi;
const PRESIGNED_PARAM_RE = /((?:[?&]|\\u0026)(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|Signature|sig|token|access_token|api_key|apikey|key)=)((?:\\\/|[^&#\s'"\\]){1,512})/gi;
const RECOVERY_KEY_RE = /(?:gbrain-rk-v\d+-[A-Za-z0-9_-]{16,128}|GBRAIN_RECOVERY_KEY=(?:\\\/|[A-Za-z0-9_+/=-]){16,256})(?![A-Za-z0-9_+/=-])/g;
const SAFE_STRUCTURAL_PATH_RE = /^[\$a-zA-Z0-9_.\[\]-]{1,128}$/;
const SAFE_LITERAL_STREAMS: ReadonlySet<string> = new Set(['main', 'subagent']);
const EVENT_MAX_PLANNED_INPUT_BYTES = 4 * 1024 * 1024;

function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

class PendingLeafRef {
  constructor(readonly resolve: () => string) {}
}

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



function sliceUtf8Bytes(text: string, maxBytes: number): { value: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= maxBytes) return { value: text, truncated: false, originalBytes };
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  let end = buf.length;
  while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end--;
  if (end > 0) {
    const lead = buf[end - 1]!;
    const expectedLen = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (buf.length - (end - 1) < expectedLen) end--;
  }
  let sliced = buf.subarray(0, Math.max(0, end)).toString('utf8');
  const openTag = sliced.lastIndexOf('<REDACTED:');
  if (openTag !== -1 && sliced.indexOf('>', openTag) === -1) {
    sliced = sliced.slice(0, openTag);
  }
  return { value: sliced, truncated: true, originalBytes };
}

function addEchoEntry(echoValues: EchoDictionary, pattern: string, candidate: string): void {
  if (candidate.length < 8 || candidate.length > 512) return;
  if (echoValues.size >= ECHO_DICTIONARY_MAX_ENTRIES) return;
  if (!echoValues.has(candidate)) echoValues.set(candidate, pattern);
}

function seedEchoValue(echoValues: EchoDictionary, pattern: string, value: string): void {
  addEchoEntry(echoValues, pattern, value);
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped !== value) addEchoEntry(echoValues, pattern, jsonEscaped);
  if (value.includes('/')) {
    addEchoEntry(echoValues, pattern, value.replaceAll('/', '\\/'));
    addEchoEntry(echoValues, pattern, jsonEscaped.replaceAll('/', '\\/'));
  }
  if (value.includes('\\/')) {
    addEchoEntry(echoValues, pattern, value.replaceAll('\\/', '/'));
  }
}

const EMBEDDED_VENDOR_KEY_RE = /(sk-ant-[A-Za-z0-9_-]{16,}|gbrain_(?:at_|rt_|cs_|code_|rl_|rs_)?[0-9a-f]{64}|gh[pousr]_[A-Za-z0-9]{20,})/g;

function scrubCustomPatterns(text: string, echoValues: EchoDictionary, rules: Set<string>): { text: string; count: number } {
  let count = 0;
  let out = text.includes('@')
    ? text.replace(URL_USERINFO_RE, (_m, proto: string, user: string, pass: string) => {
        count++;
        rules.add('url_userinfo');
        seedEchoValue(echoValues, 'url_userinfo', pass);
        return proto + user + ':<REDACTED:url_userinfo>@';
      })
    : text;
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
  out = out.replace(EMBEDDED_VENDOR_KEY_RE, (match: string) => {
    count++;
    rules.add('embedded_vendor_key');
    seedEchoValue(echoValues, 'embedded_vendor_key', match);
    return '<REDACTED:embedded_vendor_key>';
  });
  return { text: out, count };
}

type ClaimedSpan = { abs: number; end: number; pattern: string };

function unescapeJsonEscapesWithMap(text: string): { unescaped: string; origStart: number[]; origEnd: number[] } {
  const chars: string[] = [];
  const origStart: number[] = [];
  const origEnd: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]!;
      if (next === '"' || next === '/' || next === '\\') {
        chars.push(next);
        origStart.push(i);
        origEnd.push(i + 2);
        i++;
        continue;
      }
      if (next === 'n' || next === 'r' || next === 't') {
        chars.push(next === 'n' ? '\n' : next === 'r' ? '\r' : '\t');
        origStart.push(i);
        origEnd.push(i + 2);
        i++;
        continue;
      }
      if (next === 'u' && i + 5 < text.length) {
        const hex = text.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          chars.push(String.fromCharCode(parseInt(hex, 16)));
          origStart.push(i);
          origEnd.push(i + 6);
          i += 5;
          continue;
        }
      }
    }
    chars.push(ch);
    origStart.push(i);
    origEnd.push(i + 1);
  }
  return { unescaped: chars.join(''), origStart, origEnd };
}

function seedSecretsOnly(raw: string, echoValues: EchoDictionary, rules: Set<string>): void {
  if (!raw) return;
  const pre = sliceUtf8Bytes(raw, PRE_REDACTION_FIELD_CAP_BYTES);
  const custom = scrubCustomPatterns(pre.value, echoValues, rules);
  const plan = planRedaction(custom.text, { ...TRANSCRIPT_LANE_SCAN_OPTS, highEntropy: true, echoValues: new Map<string, string>() });
  for (const [val, pat] of plan.echoValues) seedEchoValue(echoValues, pat, val);
  if (custom.text.includes('\\')) {
    const { unescaped } = unescapeJsonEscapesWithMap(custom.text);
    scanCustomSpans(unescaped, echoValues, rules);
    const escPlan = planRedaction(unescaped, { ...TRANSCRIPT_LANE_SCAN_OPTS, highEntropy: true, echoValues: new Map<string, string>() });
    for (const [val, pat] of escPlan.echoValues) seedEchoValue(echoValues, pat, val);
  }
}

function seedRevealedSecretValues(rawStdout: unknown, rawStderr: unknown, echoValues: EchoDictionary, rules: Set<string>): void {
  for (const raw of [rawStdout, rawStderr]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    seedSecretsOnly(raw, echoValues, rules);
    const trimmed = raw.trim();
    if (trimmed.length >= 8 && trimmed.length <= 512 && !trimmed.includes('\n')) {
      seedEchoValue(echoValues, 'secret_reveal_redacted', trimmed);
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const field of ['value', 'secret', 'plaintext', 'token', 'password', 'api_key', 'key', 'credential']) {
            const v = parsed[field];
            if (typeof v === 'string' && v.trim().length >= 8) {
              seedEchoValue(echoValues, 'secret_reveal_redacted', v.trim());
              seedSecretsOnly(v, echoValues, rules);
            }
          }
        }
      } catch { /* ignore non-JSON stdout */ }
    }
  }
}

function scanCustomSpans(text: string, echoValues: EchoDictionary, rules: Set<string>): ClaimedSpan[] {
  const spans: ClaimedSpan[] = [];
  if (text.includes('@')) {
    for (const m of text.matchAll(URL_USERINFO_RE)) {
      const idx = m.index ?? 0;
      const proto = m[1]!;
      const user = m[2]!;
      const pass = m[3]!;
      const abs = idx + proto.length + user.length + 1;
      const end = abs + pass.length;
      spans.push({ abs, end, pattern: 'url_userinfo' });
      rules.add('url_userinfo');
      seedEchoValue(echoValues, 'url_userinfo', pass);
    }
  }
  for (const m of text.matchAll(PRESIGNED_PARAM_RE)) {
    const idx = m.index ?? 0;
    const prefix = m[1]!;
    const val = m[2]!;
    const abs = idx + prefix.length;
    const end = abs + val.length;
    spans.push({ abs, end, pattern: 'presigned_url' });
    rules.add('presigned_url');
    seedEchoValue(echoValues, 'presigned_url', val);
  }
  for (const m of text.matchAll(RECOVERY_KEY_RE)) {
    const idx = m.index ?? 0;
    const match = m[0]!;
    const eqIdx = match.indexOf('=');
    const abs = eqIdx > 0 ? idx + eqIdx + 1 : idx;
    const end = idx + match.length;
    spans.push({ abs, end, pattern: 'gbrain_recovery_key' });
    rules.add('gbrain_recovery_key');
    seedEchoValue(echoValues, 'gbrain_recovery_key', match);
    if (eqIdx > 0) seedEchoValue(echoValues, 'gbrain_recovery_key', match.slice(eqIdx + 1));
  }
  for (const m of text.matchAll(EMBEDDED_VENDOR_KEY_RE)) {
    const idx = m.index ?? 0;
    const match = m[0]!;
    spans.push({ abs: idx, end: idx + match.length, pattern: 'embedded_vendor_key' });
    rules.add('embedded_vendor_key');
    seedEchoValue(echoValues, 'embedded_vendor_key', match);
  }
  return spans;
}

function spanCoveredBy(span: ClaimedSpan, existing: readonly ClaimedSpan[]): boolean {
  return existing.some((e) => e.abs <= span.abs && e.end >= span.end);
}

function mergeClaimedSpans(spans: readonly ClaimedSpan[]): ClaimedSpan[] {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => (a.abs !== b.abs ? a.abs - b.abs : b.end - a.end));
  const merged: ClaimedSpan[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.abs < prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

interface PendingLeaf {
  jsonPath: string;
  apply: (redacted: string) => void;
  plan: RedactionPlan;
  postCapBytes?: number;
  onTruncated?: (originalBytes: number, reason: string) => void;
}

interface PendingKeyRewrite {
  target: Record<string, unknown>;
  rawKey: string;
  getKey: () => string;
}

interface WalkState {
  echoValues: EchoDictionary;
  rules: Set<string>;
  redactionCount: number;
  leaves: PendingLeaf[];
  keyRewrites: PendingKeyRewrite[];
  nodesVisited: number;
  plannedBytes: number;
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
  state.plannedBytes += Buffer.byteLength(pre.value, 'utf8');
  if (state.plannedBytes > EVENT_MAX_PLANNED_INPUT_BYTES) {
    throw new ExperienceRedactionFault('event_input_size_exceeded', jsonPath, 'Exceeded cumulative per-event planned input byte cap (' + EVENT_MAX_PLANNED_INPUT_BYTES + ')');
  }
  if (pre.truncated) {
    state.preRedactionTruncated = true;
    state.maxOriginalBytes = Math.max(state.maxOriginalBytes, pre.originalBytes);
    onTruncated?.(pre.originalBytes, 'pre_redaction_cap');
  }
  const custom = scrubCustomPatterns(pre.value, state.echoValues, state.rules);
  state.redactionCount += custom.count;
  const plan = planRedaction(custom.text, {
    ...TRANSCRIPT_LANE_SCAN_OPTS,
    highEntropy: true,
    echoValues: new Map<string, string>(),
  });
  for (const hit of plan.redactions) {
    state.rules.add(hit.pattern);
    state.redactionCount++;
  }
  for (const [val, pat] of plan.echoValues) {
    seedEchoValue(state.echoValues, pat, val);
  }

  // When JSON escape sequences appear (\", \/, \\, \n, \r, \t, \uXXXX), scan the unescaped
  // text and map matched spans directly back onto custom.text offsets so secrets splice cleanly.
  if (custom.text.includes('\\')) {
    const { unescaped, origStart, origEnd } = unescapeJsonEscapesWithMap(custom.text);
    const extraUnescapedSpans: ClaimedSpan[] = scanCustomSpans(unescaped, state.echoValues, state.rules);
    const escapedPlan = planRedaction(unescaped, {
      ...TRANSCRIPT_LANE_SCAN_OPTS,
      highEntropy: true,
      echoValues: new Map<string, string>(),
    });
    for (const hit of escapedPlan.redactions) state.rules.add(hit.pattern);
    for (const [val, pat] of escapedPlan.echoValues) seedEchoValue(state.echoValues, pat, val);
    extraUnescapedSpans.push(...escapedPlan.claimed);

    const mappedSpans: ClaimedSpan[] = [];
    for (const sp of extraUnescapedSpans) {
      if (sp.abs < 0 || sp.end <= sp.abs || sp.end > origEnd.length) continue;
      const origAbs = origStart[sp.abs]!;
      const origStop = origEnd[sp.end - 1]!;
      const mapped: ClaimedSpan = { abs: origAbs, end: origStop, pattern: sp.pattern };
      if (!spanCoveredBy(mapped, plan.claimed) && !spanCoveredBy(mapped, mappedSpans)) {
        mappedSpans.push(mapped);
        state.rules.add(sp.pattern);
        state.redactionCount++;
      }
    }
    if (mappedSpans.length > 0) {
      plan.claimed = mergeClaimedSpans([...plan.claimed, ...mappedSpans]);
    }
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
    const trimmed = root.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return walkAndPlanValue(parsed, rootPath, state, onTruncated);
        }
      } catch { /* fall through to leaf string */ }
    }
    let out = '';
    planLeafString(root, rootPath, state, (v) => { out = v; }, POST_REDACTION_OUTPUT_CAP_BYTES, onTruncated);
    return new PendingLeafRef(() => out);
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
        seedSecretsOnly(rawStr, state.echoValues, state.rules);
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
      // Structural-only path (index-based, never embedding raw user keys into quarantine metadata).
      const childPath = frame.path ? frame.path + '.k' + i : 'k' + i;
      if (k === 'thinking' || k === 'redacted_thinking' || k === 'thinkingSignature' || k === 'encrypted_content') {
        continue;
      }
      let redactedKey = k;
      planLeafString(k, childPath + '.key', state, (rk) => { redactedKey = rk; }, 256);
      state.keyRewrites.push({ target: obj, rawKey: k, getKey: () => redactedKey });
      const childSensitive = frame.inSensitiveKey || isSensitiveTraceKey(k) || holdsCredential(k, v);
      if (childSensitive && (typeof v === 'string' || typeof v === 'number')) {
        const rawStr = String(v);
        if (rawStr.trim() !== '') {
          state.rules.add('sensitive_key');
          state.redactionCount++;
          seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
          seedSecretsOnly(rawStr, state.echoValues, state.rules);
          setOwnProp(obj, k, '<REDACTED:sensitive_key>');
          continue;
        }
      }
      stack.push({
        src: v,
        depth: frame.depth + 1,
        path: childPath,
        inSensitiveKey: childSensitive,
        assign: (assigned) => { setOwnProp(obj, k, assigned); },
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
  hashOpaqueToken?: (domain: 'anchor' | 'stream', sessionIdHash: string, raw: string) => string;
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

function hashOpaqueField(
  input: RedactBatchInput,
  domain: 'anchor' | 'stream',
  sessionIdHash: string,
  raw: string,
): string {
  if (input.hashOpaqueToken) {
    return input.hashOpaqueToken(domain, sessionIdHash, raw).replace(/[^0-9a-f]/gi, '').slice(0, 24) || '0'.repeat(20);
  }
  return createHash('sha256')
    .update('experience:' + domain + ':' + sessionIdHash + ':' + raw)
    .digest('hex')
    .slice(0, 20);
}

function sanitizeStructuralPath(rawPath: string): string {
  if (SAFE_STRUCTURAL_PATH_RE.test(rawPath)) return rawPath;
  const bounded = rawPath.slice(0, 120).replace(/[^\$a-zA-Z0-9_.\[\]-]/g, '_');
  return bounded ? bounded + '[cap]' : '$';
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
  const jsonPath = err instanceof ExperienceRedactionFault ? sanitizeStructuralPath(err.jsonPath) : '$';
  const safeTs = canonicalizeExperienceTimestamp(meta.timestamp);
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
    timestamp: safeTs,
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

function sanitizeUsage(raw: unknown): ExperienceUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: ExperienceUsage = {};
  let hasAny = false;
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens'] as const) {
    const v = src[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[key] = Math.trunc(v);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function sanitizeDroppedBlocks(raw: unknown): ExperienceDroppedBlocks | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const hidden = typeof src.hidden_reasoning === 'number' && Number.isFinite(src.hidden_reasoning) && src.hidden_reasoning >= 0
    ? Math.trunc(src.hidden_reasoning)
    : 0;
  const internal = typeof src.internal_prompts === 'number' && Number.isFinite(src.internal_prompts) && src.internal_prompts >= 0
    ? Math.trunc(src.internal_prompts)
    : 0;
  if (hidden === 0 && internal === 0) return undefined;
  return { hidden_reasoning: hidden, internal_prompts: internal };
}

function sanitizeMissingMarkers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && EXPERIENCE_MISSING_MARKER_SET.has(item) && !out.includes(item)) {
      out.push(item);
      if (out.length >= 32) break;
    }
  }
  return out;
}

function sanitizeGapReason(raw: unknown): GapMarkerReason | undefined {
  return typeof raw === 'string' && GAP_MARKER_REASON_SET.has(raw) ? (raw as GapMarkerReason) : undefined;
}

function sanitizeStubSourceId(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed && isValidSourceId(trimmed) && !RESERVED_EXPERIENCE_SOURCE_IDS.has(trimmed)) {
      return trimmed;
    }
  }
  return isValidSourceId(fallback) && !RESERVED_EXPERIENCE_SOURCE_IDS.has(fallback) ? fallback : 'default';
}

function planRedactedCitationStubs(
  rawStubs: readonly ExperienceCitationStub[],
  fallbackSourceId: string,
  state: WalkState,
): ExperienceCitationStub[] {
  return rawStubs.slice(0, 64).map((s, idx) => {
    const stub: ExperienceCitationStub = {
      slug: '_unparsed_brain_reference',
      source_id: sanitizeStubSourceId(s.source_id, fallbackSourceId),
      content_hash: null,
      chunk_id: null,
      redacted_reason: 'brain_memory_reference_only',
    };
    const rawSlug = typeof s.slug === 'string' && s.slug.trim() ? s.slug.trim() : '_unparsed_brain_reference';
    planLeafString(rawSlug, 'citation_stubs[' + idx + '].slug', state, (v) => {
      stub.slug = (v.trim() || '_unparsed_brain_reference').slice(0, 180);
    }, 180);
    if (typeof s.content_hash === 'string' && s.content_hash.trim()) {
      planLeafString(s.content_hash.trim(), 'citation_stubs[' + idx + '].content_hash', state, (v) => {
        stub.content_hash = v.trim().slice(0, 128) || null;
      }, 128);
    }
    if (typeof s.chunk_id === 'string' && s.chunk_id.trim()) {
      planLeafString(s.chunk_id.trim(), 'citation_stubs[' + idx + '].chunk_id', state, (v) => {
        stub.chunk_id = v.trim().slice(0, 128) || null;
      }, 128);
    }
    return stub;
  });
}

function planGapMeta(
  rawMeta: unknown,
  state: WalkState,
): Record<string, string | number | boolean> | undefined {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return undefined;
  const gm: Record<string, string | number | boolean> = {};
  let idx = 0;
  let hasAny = false;
  for (const [gk, gv] of Object.entries(rawMeta as Record<string, unknown>)) {
    if (idx >= 32) break;
    idx++;
    const isPrimitive = typeof gv === 'string' || typeof gv === 'boolean' || (typeof gv === 'number' && Number.isFinite(gv));
    if (!isPrimitive) continue;
    let redactedKey = gk;
    planLeafString(gk, 'gap_meta.k' + idx + '.key', state, (rk) => { redactedKey = rk.slice(0, 64); }, 64);
    state.keyRewrites.push({ target: gm, rawKey: gk, getKey: () => redactedKey });
    const sensitive = isSensitiveTraceKey(gk) || holdsCredential(gk, gv);
    if (sensitive && (typeof gv === 'string' || typeof gv === 'number')) {
      const rawStr = String(gv);
      if (rawStr.trim() !== '') {
        state.rules.add('sensitive_key');
        state.redactionCount++;
        seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
        seedSecretsOnly(rawStr, state.echoValues, state.rules);
        setOwnProp(gm, gk, '<REDACTED:sensitive_key>');
        hasAny = true;
        continue;
      }
    }
    if (typeof gv === 'string') {
      planLeafString(gv, 'gap_meta.k' + idx, state, (v) => { setOwnProp(gm, gk, v); }, 512);
    } else {
      setOwnProp(gm, gk, gv);
    }
    hasAny = true;
  }
  return hasAny ? gm : undefined;
}

interface StagedRedactionEvent {
  event: ObservableExperienceEventV1;
  state: WalkState;
  rawRecord: RawObservableRecord;
  pendingInputRef?: PendingLeafRef;
}

type StagedRedactionItem =
  | StagedRedactionEvent
  | { quarantineEvent: ObservableExperienceEventV1; quarantine: QuarantineRecord };

function applyPass2StagedEvents(
  staged: readonly StagedRedactionItem[],
  harness: ExperienceHarness,
  echoValues: EchoDictionary,
): RedactBatchResult {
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
      for (const rw of state.keyRewrites) {
        const nextKey = rw.getKey();
        if (nextKey !== rw.rawKey && Object.hasOwn(rw.target, rw.rawKey)) {
          const val = rw.target[rw.rawKey];
          delete rw.target[rw.rawKey];
          setOwnProp(rw.target, nextKey, val);
        }
      }
      if (pendingInputRef) {
        event.sanitized_input = pendingInputRef.resolve();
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
        harness,
        sourceId: event.source_id,
        eventId: event.event_id,
        sessionIdHash: event.session_id_hash,
        parentHash: event.parent_session_id_hash,
        captainHash: event.captain_id_hash,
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

export function redactObservableBatch(input: RedactBatchInput): RedactBatchResult {
  const echoValues: EchoDictionary = input.echoValues ?? new Map<string, string>();
  const toolCallByCallId = new Map<string, { tool_name?: string; raw_input?: unknown }>();
  const startSeq = input.startSeq ?? 0;
  const seqBySession = new Map<string, number>();

  const staged: StagedRedactionItem[] = [];
  const allowPromptSummary = input.capturePromptSummary === true;

  // Pass 1: Plan leaf redactions across every event, populating the shared session EchoDictionary.
  for (let i = 0; i < input.records.length; i++) {
    const rec = input.records[i]!;
    if (rec.kind === 'user_message' && !allowPromptSummary) {
      if (typeof rec.text === 'string' && rec.text) {
        seedSecretsOnly(rec.text, echoValues, new Set<string>());
      }
      continue;
    }
    const sessionIdHash = input.hashSession(rec.raw_session_id || 'unknown');
    const seq = seqBySession.get(sessionIdHash) ?? startSeq;
    seqBySession.set(sessionIdHash, seq + 1);
    const parentHash = rec.raw_parent_session_id ? input.hashSession(rec.raw_parent_session_id) : undefined;
    const captainHash = rec.raw_captain_id ? input.hashSession(rec.raw_captain_id) : undefined;
    const rawStream = typeof rec.stream === 'string' && rec.stream ? rec.stream : 'main';
    const stream = SAFE_LITERAL_STREAMS.has(rawStream)
      ? rawStream
      : 's_' + hashOpaqueField(input, 'stream', sessionIdHash, rawStream);
    const rawAnchor = typeof rec.anchor === 'string' && rec.anchor ? rec.anchor : undefined;
    const anchorHash = rawAnchor ? ('a_' + hashOpaqueField(input, 'anchor', sessionIdHash, rawAnchor)) : undefined;
    const anchor = anchorHash ?? ('seq-' + seq);
    const stableSlot = anchorHash ? ('anchor-' + anchorHash) : String(seq);
    const rotGen = typeof rec.rotation_generation === 'number' && Number.isInteger(rec.rotation_generation) && rec.rotation_generation >= 0 ? rec.rotation_generation : 0;
    const dedupKey = input.harness + ':' + sessionIdHash + ':' + rotGen + ':' + stableSlot + ':' + rec.kind;
    const eventId = input.deriveEventId({ harness: input.harness, sessionIdHash, stream, anchor, dedupKey });
    const canonicalTs = canonicalizeExperienceTimestamp(rec.timestamp);

    const callKey = rec.tool_call_id ? sessionIdHash + '\0' + rec.tool_call_id : undefined;
    if (rec.kind === 'tool_call' && callKey) {
      toolCallByCallId.set(callKey, { tool_name: rec.tool_name, raw_input: rec.raw_input });
    }

    const state: WalkState = {
      echoValues,
      rules: new Set<string>(),
      redactionCount: 0,
      leaves: [],
      keyRewrites: [],
      nodesVisited: 0,
      plannedBytes: 0,
      preRedactionTruncated: false,
      maxOriginalBytes: 0,
      seq,
    };

    try {
      const safeUsage = sanitizeUsage(rec.usage);
      const safeDropped = sanitizeDroppedBlocks(rec.dropped_excluded_blocks);
      const event: ObservableExperienceEventV1 = {
        schema_version: EXPERIENCE_SCHEMA_VERSION,
        event_id: eventId,
        source_id: input.sourceId,
        harness: input.harness,
        session_id_hash: sessionIdHash,
        ...(parentHash ? { parent_session_id_hash: parentHash } : {}),
        ...(captainHash ? { captain_id_hash: captainHash } : {}),
        seq,
        timestamp: canonicalTs,
        rotation_generation: rotGen,
        dedup_key: dedupKey,
        kind: rec.kind,
        ...(safeUsage ? { usage: safeUsage } : {}),
        missing_markers: sanitizeMissingMarkers(rec.missing_markers),
        redaction: { version: EXPERIENCE_REDACTOR_VERSION, rules_applied: [], count: 0 },
        ...(safeDropped ? { dropped_excluded_blocks: safeDropped } : {}),
      };

      const markTruncated = (originalBytes: number, reason: string) => {
        event.truncated = true;
        event.truncation_reason = event.truncation_reason ?? reason;
        event.original_bytes = Math.max(event.original_bytes ?? 0, originalBytes);
      };
      if (typeof rec.harness_version === 'string' && rec.harness_version) planLeafString(rec.harness_version, 'harness_version', state, (v) => { event.harness_version = v; });
      if (typeof rec.subagent_path === 'string' && rec.subagent_path) planLeafString(rec.subagent_path, 'subagent_path', state, (v) => { event.subagent_path = v; });
      if (typeof rec.sender_relation === 'string' && rec.sender_relation) planLeafString(rec.sender_relation, 'sender_relation', state, (v) => { event.sender_relation = v; });
      if (typeof rec.run_id === 'string' && rec.run_id) planLeafString(rec.run_id, 'run_id', state, (v) => { event.run_id = v; });
      if (typeof rec.model === 'string' && rec.model) planLeafString(rec.model, 'model', state, (v) => { event.model = v; });
      if (typeof rec.tool_call_id === 'string' && rec.tool_call_id) planLeafString(rec.tool_call_id, 'tool_call_id', state, (v) => { event.tool_call_id = v; });

      const linkedCall = rec.kind === 'tool_result' && callKey ? toolCallByCallId.get(callKey) : undefined;
      const explicitToolName = typeof rec.tool_name === 'string' && rec.tool_name && rec.tool_name !== 'unknown_tool'
        ? rec.tool_name
        : undefined;
      const effectiveToolName = explicitToolName ?? linkedCall?.tool_name ?? (typeof rec.tool_name === 'string' && rec.tool_name ? rec.tool_name : undefined);
      if (effectiveToolName) {
        planLeafString(effectiveToolName, 'tool_name', state, (v) => { event.tool_name = v; });
      }
      const existingStubs = rec.kind === 'tool_result'
        ? [...(rec.citation_stub ? [rec.citation_stub] : []), ...(rec.citation_stubs ?? [])]
        : [];
      const isSecretReveal = rec.kind === 'tool_result' && isGbrainSecretRevealTool(effectiveToolName, linkedCall?.raw_input);
      const isBrainReadResult = rec.kind === 'tool_result' && (
        isSecretReveal ||
        isGbrainReadTool(effectiveToolName, linkedCall?.raw_input) ||
        existingStubs.length > 0
      );

      if (rec.truncated === true && !isBrainReadResult) {
        event.truncated = true;
        if (typeof rec.truncation_reason === 'string' && rec.truncation_reason) {
          planLeafString(rec.truncation_reason, 'truncation_reason', state, (v) => { event.truncation_reason = v; });
        }
        if (typeof rec.original_bytes === 'number' && Number.isFinite(rec.original_bytes) && rec.original_bytes >= 0) {
          event.original_bytes = Math.trunc(rec.original_bytes);
        }
      }

      // Never schedule text or raw_input on GBrain read/secret tool_result events (blocks smuggled body fields).
      if (rec.text !== undefined && !isBrainReadResult) {
        const textCap = rec.kind === 'user_message' ? PROMPT_SUMMARY_MAX_BYTES : POST_REDACTION_OUTPUT_CAP_BYTES;
        const textTruncReason = rec.kind === 'user_message' ? 'prompt_summary_cap' : 'post_redaction_cap';
        planLeafString(
          String(rec.text),
          'text',
          state,
          (v) => { event.text = v; },
          textCap,
          (origBytes) => markTruncated(origBytes, textTruncReason),
        );
      }

      let pendingInputRef: PendingLeafRef | undefined;
      if (rec.raw_input !== undefined && !isBrainReadResult) {
        const walked = walkAndPlanValue(rec.raw_input, 'sanitized_input', state, markTruncated);
        if (walked instanceof PendingLeafRef) {
          pendingInputRef = walked;
        } else {
          event.sanitized_input = walked;
        }
      }

      if (rec.kind === 'tool_result') {
        event.exit_status = typeof rec.exit_status === 'number' && Number.isFinite(rec.exit_status) ? Math.trunc(rec.exit_status) : null;
        event.ok = typeof rec.ok === 'boolean' ? rec.ok : null;
        if (isSecretReveal) {
          seedRevealedSecretValues(rec.raw_stdout, rec.raw_stderr, state.echoValues, state.rules);
          event.citation_stub = {
            slug: '_secret_redacted',
            source_id: sanitizeStubSourceId(inferToolSourceIdFromInput(linkedCall?.raw_input), input.sourceId),
            content_hash: null,
            chunk_id: null,
            redacted_reason: 'secret_reveal_redacted',
          };
          state.rules.add('secret_reveal_redacted');
          state.redactionCount++;
          event.text = undefined;
          event.sanitized_input = undefined;
          event.bounded_stdout = undefined;
          event.bounded_stderr = undefined;
        } else if (isBrainReadResult) {
          if (typeof rec.raw_stdout === 'string') seedSecretsOnly(rec.raw_stdout, state.echoValues, state.rules);
          if (typeof rec.raw_stderr === 'string') seedSecretsOnly(rec.raw_stderr, state.echoValues, state.rules);
          const targetSourceId = sanitizeStubSourceId(inferToolSourceIdFromInput(linkedCall?.raw_input), input.sourceId);
          const rawStubs = existingStubs.length > 0 && !rec.raw_stdout
            ? existingStubs
            : extractCitationStubsFromToolResult(
                rec.raw_stdout,
                targetSourceId,
                inferToolSlugFromInput(linkedCall?.raw_input),
              );
          const stubs = planRedactedCitationStubs(rawStubs, targetSourceId, state);
          event.citation_stub = stubs[0];
          if (stubs.length > 1) event.citation_stubs = stubs;
          state.rules.add('brain_memory_reference_only');
          event.text = undefined;
          event.sanitized_input = undefined;
          event.bounded_stdout = undefined;
          event.bounded_stderr = undefined;
        } else {
          if (rec.raw_stdout !== undefined) {
            planLeafString(String(rec.raw_stdout), 'bounded_stdout', state, (v) => { event.bounded_stdout = v; }, POST_REDACTION_OUTPUT_CAP_BYTES, markTruncated);
          }
          if (rec.raw_stderr !== undefined) {
            planLeafString(String(rec.raw_stderr), 'bounded_stderr', state, (v) => { event.bounded_stderr = v; }, POST_REDACTION_OUTPUT_CAP_BYTES, markTruncated);
          }
        }
      }

      if (!isBrainReadResult && rec.artifact_ref && typeof rec.artifact_ref === 'object') {
        const artBytes = typeof rec.artifact_ref.bytes === 'number' && Number.isFinite(rec.artifact_ref.bytes) && rec.artifact_ref.bytes >= 0
          ? Math.trunc(rec.artifact_ref.bytes)
          : 0;
        const art: NonNullable<ObservableExperienceEventV1['artifact_ref']> = {
          path_rel: '',
          sha256: '',
          bytes: artBytes,
        };
        planLeafString(String(rec.artifact_ref.path_rel ?? ''), 'artifact_ref.path_rel', state, (v) => { art.path_rel = v; });
        planLeafString(String(rec.artifact_ref.sha256 ?? ''), 'artifact_ref.sha256', state, (v) => { art.sha256 = v; });
        if (typeof rec.artifact_ref.commit_sha === 'string') {
          planLeafString(rec.artifact_ref.commit_sha, 'artifact_ref.commit_sha', state, (v) => { art.commit_sha = v; });
        }
        if (typeof rec.artifact_ref.pr_ref === 'string') {
          planLeafString(rec.artifact_ref.pr_ref, 'artifact_ref.pr_ref', state, (v) => { art.pr_ref = v; });
        }
        if (typeof rec.artifact_ref.check_verdict === 'string') {
          planLeafString(rec.artifact_ref.check_verdict, 'artifact_ref.check_verdict', state, (v) => { art.check_verdict = v; });
        }
        event.artifact_ref = art;
      }

      if (!isBrainReadResult) {
        const validGapReason = sanitizeGapReason(rec.gap_reason);
        if (validGapReason) {
          event.gap_reason = validGapReason;
          const gm = planGapMeta(rec.gap_meta, state);
          if (gm) event.gap_meta = gm;
        } else if (rec.kind === 'gap_marker' && rec.gap_meta !== undefined) {
          const gm = planGapMeta(rec.gap_meta, state);
          if (gm) event.gap_meta = gm;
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
        timestamp: canonicalTs,
        rotationGeneration: rotGen,
        dedupKey,
      }));
    }
  }

  // Pass 2: Apply all planned redactions using the fully populated session EchoDictionary,
  // apply object-key rewrites, THEN enforce post-redaction 256 KiB byte truncation.
  return applyPass2StagedEvents(staged, input.harness, echoValues);
}
