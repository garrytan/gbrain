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
import { applyRedaction, planRedaction, TRANSCRIPT_LANE_SCAN_OPTS, type EchoDictionary, type RedactionPlan } from '../secret-scan.ts';
import { labeledEchoEligible } from '../secret-scan-labeled.ts';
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
  isInternalPromptEntry,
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
const PRESIGNED_PARAM_RE = /((?:[?&]|\\u0026)(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|Signature|sig|token|access_token|api_key|apikey|key)=)((?:\\\/|[^&#\s'"\\)>}\],;]){1,512})/gi;
const RECOVERY_KEY_RE = /(?:gbrain-rk-v\d+-[A-Za-z0-9_-]{16,128}|GBRAIN_RECOVERY_KEY=(?:\\\/|[A-Za-z0-9_+/=-]){16,256})(?![A-Za-z0-9_+/=-])/g;
const REDACTED_MARKER_RE = /^<REDACTED:[a-z0-9_:-]+>$/i;
const SENSITIVE_KEY_ECHO_STOPLIST = new Set([
  'redacted', 'placeholder', 'changeme', 'example', 'none', 'null', 'undefined',
  'true', 'false', 'unknown', 'default', 'password', 'secret', 'token', 'apikey',
  'api_key', 'bearer', 'basic', 'oauth', 'oauth2', 'jwt', 'empty', 'disabled',
  'enabled', 'required', 'optional', 'invalid', 'missing', 'anonymous', 'localhost',
]);
const NON_CREDENTIAL_KEY_SUFFIX_RE = /(?:^|_)(?:type|mode|path|file|name|id|format|version|header|field|label|kind|url|uri|host|dir|status|state|scope|provider|source|strategy|scheme|method|algorithm|alg|hint|env|var)$/i;
const BARE_AMBIGUOUS_KEYS = new Set(['key', 'keys', 'auth']);
const HIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  'thinking', 'redacted_thinking', 'reasoning', 'reasoning_content', 'internal_thought',
  'thinkingSignature', 'encrypted_content', 'systemPromptAddition', 'prependContext',
]);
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
    else end = buf.length;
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
  if (REDACTED_MARKER_RE.test(candidate) || candidate.includes('<REDACTED:')) return;
  if (echoValues.size >= ECHO_DICTIONARY_MAX_ENTRIES) return;
  if (!echoValues.has(candidate)) echoValues.set(candidate, pattern);
}

function isSensitiveKeyEchoEligible(key: string, value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 8 || trimmed.length > 512) return false;
  if (REDACTED_MARKER_RE.test(trimmed) || trimmed.includes('<REDACTED:')) return false;
  if (SENSITIVE_KEY_ECHO_STOPLIST.has(trimmed.toLowerCase())) return false;
  const normKey = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[-.]/g, '_');
  if (BARE_AMBIGUOUS_KEYS.has(normKey) || NON_CREDENTIAL_KEY_SUFFIX_RE.test(normKey)) return false;
  return labeledEchoEligible(trimmed);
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

function seedCustomPatternsOnly(text: string, echoValues: EchoDictionary, rules: Set<string>): void {
  scanCustomSpans(text, echoValues, rules);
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

const REVEALED_SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  'value', 'secret', 'secret_value', 'plaintext', 'token', 'access_token',
  'refresh_token', 'password', 'api_key', 'apikey', 'key', 'credential',
  'credentials', 'private_key', 'recovery_key',
]);
const REVEALED_WRAPPER_FIELD_NAMES: ReadonlySet<string> = new Set([
  'text', 'body', 'content', 'data', 'result', 'output', 'payload', 'message', 'structuredContent',
]);

function seedSecretsOnly(raw: string, echoValues: EchoDictionary, rules: Set<string>): void {
  if (!raw) return;
  const pre = sliceUtf8Bytes(raw, PRE_REDACTION_FIELD_CAP_BYTES);
  seedCustomPatternsOnly(pre.value, echoValues, rules);
  const plan = planRedaction(pre.value, { ...TRANSCRIPT_LANE_SCAN_OPTS, highEntropy: true, echoValues: new Map<string, string>() });
  for (const [val, pat] of plan.echoValues) seedEchoValue(echoValues, pat, val);
  if (pre.value.includes('\\')) {
    const { unescaped } = unescapeJsonEscapesWithMap(pre.value);
    scanCustomSpans(unescaped, echoValues, rules);
    const escPlan = planRedaction(unescaped, { ...TRANSCRIPT_LANE_SCAN_OPTS, highEntropy: true, echoValues: new Map<string, string>() });
    for (const [val, pat] of escPlan.echoValues) seedEchoValue(echoValues, pat, val);
  }
}

function walkRevealedSecretJson(
  node: unknown,
  echoValues: EchoDictionary,
  rules: Set<string>,
  depth = 0,
  budget = { nodes: 0 },
): void {
  if (depth > 8 || node === null || node === undefined || budget.nodes >= 256) return;
  budget.nodes++;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (budget.nodes >= 256) break;
      walkRevealedSecretJson(item, echoValues, rules, depth + 1, budget);
    }
    return;
  }
  if (typeof node !== 'object') return;
  const rec = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (budget.nodes >= 256) break;
    const low = k.toLowerCase();
    if (REVEALED_SECRET_FIELD_NAMES.has(low)) {
      if (typeof v === 'string' && v.trim().length >= 8) {
        seedEchoValue(echoValues, 'secret_reveal_redacted', v.trim());
        seedSecretsOnly(v, echoValues, rules);
      } else if (v && typeof v === 'object') {
        walkRevealedSecretJson(v, echoValues, rules, depth + 1, budget);
      }
      continue;
    }
    if (REVEALED_WRAPPER_FIELD_NAMES.has(low) || k === 'structuredContent') {
      if (typeof v === 'string' && v.trim()) {
        const inner = v.trim();
        seedSecretsOnly(inner, echoValues, rules);
        if (
          (inner.startsWith('{') || inner.startsWith('[')) &&
          Buffer.byteLength(inner, 'utf8') <= PRE_REDACTION_FIELD_CAP_BYTES
        ) {
          try {
            walkRevealedSecretJson(JSON.parse(inner), echoValues, rules, depth + 1, budget);
            continue;
          } catch { /* fall through to plain text */ }
        }
        if (inner.length >= 8 && inner.length <= 512 && !inner.includes('\n')) {
          seedEchoValue(echoValues, 'secret_reveal_redacted', inner);
        }
      } else if (v && typeof v === 'object') {
        walkRevealedSecretJson(v, echoValues, rules, depth + 1, budget);
      }
      continue;
    }
    if (v && typeof v === 'object') {
      walkRevealedSecretJson(v, echoValues, rules, depth + 1, budget);
    }
  }
}

function seedRevealedSecretValues(
  payloads: readonly unknown[],
  echoValues: EchoDictionary,
  rules: Set<string>,
): void {
  for (const raw of payloads) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const bounded = sliceUtf8Bytes(raw, PRE_REDACTION_FIELD_CAP_BYTES).value;
    seedSecretsOnly(bounded, echoValues, rules);
    const trimmed = bounded.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        walkRevealedSecretJson(JSON.parse(trimmed), echoValues, rules);
        continue;
      } catch { /* fall through to plain text secret seeding */ }
    }
    if (trimmed.length >= 8 && trimmed.length <= 512 && !trimmed.includes('\n')) {
      seedEchoValue(echoValues, 'secret_reveal_redacted', trimmed);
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
      if (REDACTED_MARKER_RE.test(pass)) continue;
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
    if (REDACTED_MARKER_RE.test(val)) continue;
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
  skipSensitiveKeyEcho?: boolean;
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
  skipSensitiveKeyEcho?: boolean,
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
  const customSpans = scanCustomSpans(pre.value, state.echoValues, state.rules);
  const plan = planRedaction(pre.value, {
    ...TRANSCRIPT_LANE_SCAN_OPTS,
    highEntropy: true,
    echoValues: new Map<string, string>(),
  });
  for (const [val, pat] of plan.echoValues) {
    seedEchoValue(state.echoValues, pat, val);
  }
  const allSpans: ClaimedSpan[] = [...plan.claimed, ...customSpans];

  // When JSON escape sequences appear (\", \/, \\, \n, \r, \t, \uXXXX), scan the unescaped
  // text and map matched spans directly back onto pre.value offsets so secrets splice cleanly
  // without ever injecting <REDACTED:...> markers prior to Pass 2 echo sweeps.
  if (pre.value.includes('\\')) {
    const { unescaped, origStart, origEnd } = unescapeJsonEscapesWithMap(pre.value);
    const extraUnescapedSpans: ClaimedSpan[] = scanCustomSpans(unescaped, state.echoValues, state.rules);
    const escapedPlan = planRedaction(unescaped, {
      ...TRANSCRIPT_LANE_SCAN_OPTS,
      highEntropy: true,
      echoValues: new Map<string, string>(),
    });
    for (const [val, pat] of escapedPlan.echoValues) seedEchoValue(state.echoValues, pat, val);
    extraUnescapedSpans.push(...escapedPlan.claimed);

    for (const sp of extraUnescapedSpans) {
      if (sp.abs < 0 || sp.end <= sp.abs || sp.end > origEnd.length) continue;
      allSpans.push({ abs: origStart[sp.abs]!, end: origEnd[sp.end - 1]!, pattern: sp.pattern });
    }
  }
  plan.claimed = mergeClaimedSpans(allSpans);
  for (const sp of plan.claimed) {
    state.rules.add(sp.pattern);
  }
  state.redactionCount += plan.claimed.length;
  state.leaves.push({ jsonPath, apply, plan, postCapBytes, onTruncated, skipSensitiveKeyEcho });
}

function walkAndPlanValue(
  root: unknown,
  rootPath: string,
  state: WalkState,
  onTruncated?: (originalBytes: number, reason: string) => void,
): unknown {
  if (typeof root === 'string') {
    const trimmed = root.trim();
    if (
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) &&
      Buffer.byteLength(trimmed, 'utf8') <= PRE_REDACTION_FIELD_CAP_BYTES
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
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
    sensitiveKeyName: string | null;
    assign: (val: unknown) => void;
  };
  let result: unknown;
  const stack: Frame[] = [{ src: root, depth: 0, path: rootPath, sensitiveKeyName: null, assign: (v) => { result = v; } }];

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
    if (frame.sensitiveKeyName !== null && (typeof val === 'string' || typeof val === 'number')) {
      const rawStr = String(val);
      if (rawStr.trim() !== '') {
        state.rules.add('sensitive_key');
        state.redactionCount++;
        if (isSensitiveKeyEchoEligible(frame.sensitiveKeyName, rawStr)) {
          seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
        }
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
          sensitiveKeyName: frame.sensitiveKeyName,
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
      if (HIDDEN_OBJECT_KEYS.has(k)) {
        continue;
      }
      let redactedKey = k;
      planLeafString(k, childPath + '.key', state, (rk) => { redactedKey = rk; }, 256);
      state.keyRewrites.push({ target: obj, rawKey: k, getKey: () => redactedKey });
      const childSensitiveKey = frame.sensitiveKeyName ?? ((isSensitiveTraceKey(k) || holdsCredential(k, v)) ? k : null);
      if (childSensitiveKey !== null && (typeof v === 'string' || typeof v === 'number')) {
        const rawStr = String(v);
        if (rawStr.trim() !== '') {
          state.rules.add('sensitive_key');
          state.redactionCount++;
          if (isSensitiveKeyEchoEligible(childSensitiveKey, rawStr)) {
            seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
          }
          seedSecretsOnly(rawStr, state.echoValues, state.rules);
          setOwnProp(obj, k, '<REDACTED:sensitive_key>');
          continue;
        }
      }
      stack.push({
        src: v,
        depth: frame.depth + 1,
        path: childPath,
        sensitiveKeyName: childSensitiveKey,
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

export interface PendingToolCallInfo {
  tool_name?: string;
  raw_input?: unknown;
  is_brain_read?: boolean;
  is_secret_reveal?: boolean;
  target_source_id?: string;
  target_slug?: string;
}

export interface RedactBatchInput {
  harness: ExperienceHarness;
  sourceId: string;
  records: readonly RawObservableRecord[];
  hashSession: (rawSessionId: string) => string;
  deriveEventId: (opts: { harness: ExperienceHarness; sessionIdHash: string; stream: string; anchor: string; dedupKey: string }) => string;
  /** Keyed-HMAC tokenizer for opaque anchor and non-literal stream identifiers (required; never falls back to unkeyed hash). */
  hashOpaqueToken: (domain: 'anchor' | 'stream', sessionIdHash: string, raw: string) => string;
  echoValues?: EchoDictionary;
  /** Optional caller-owned map preserving tool_call -> tool_result classification across incremental capture batches. */
  pendingToolCalls?: Map<string, PendingToolCallInfo>;
  startSeq?: number;
  /** Default false: user_message records are dropped unless explicitly enabled; when true, bounded to 512 bytes after redaction. */
  capturePromptSummary?: boolean;
}

export interface RedactBatchResult {
  events: ObservableExperienceEventV1[];
  quarantined: QuarantineRecord[];
  totalRedactions: number;
}

const PENDING_TOOL_CALLS_MAX_ENTRIES = 4096;

function hashOpaqueField(
  input: RedactBatchInput,
  domain: 'anchor' | 'stream',
  sessionIdHash: string,
  raw: string,
): string {
  const hex = input.hashOpaqueToken(domain, sessionIdHash, raw).replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 24);
  if (hex.length < 16) {
    throw new ExperienceRedactionFault('invalid_opaque_token_hash', '$', 'hashOpaqueToken must return at least 16 hex characters');
  }
  return hex;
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
    }, 180, undefined, true);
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
        if (isSensitiveKeyEchoEligible(gk, rawStr)) {
          seedEchoValue(state.echoValues, 'sensitive_key', rawStr);
        }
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

interface PresortedEchoTable {
  values: string[];
  tokens: string[];
  minLen: number;
}

function buildPresortedEchoTable(echoValues: EchoDictionary, skipSensitiveKey: boolean): PresortedEchoTable {
  const entries: Array<[string, string]> = [];
  for (const [val, pat] of echoValues) {
    if (skipSensitiveKey && pat === 'sensitive_key') continue;
    entries.push([val, pat]);
  }
  entries.sort((a, b) => b[0].length - a[0].length);
  const values = entries.map((e) => e[0]);
  const tokens = entries.map((e) => '<REDACTED:' + e[1] + '>');
  const minLen = values.length > 0 ? values[values.length - 1]!.length : Infinity;
  return { values, tokens, minLen };
}

function applyPlanPresorted(plan: RedactionPlan, table: PresortedEchoTable): string {
  const { text, claimed } = plan;
  if (claimed.length === 0 && (table.values.length === 0 || text.length < table.minLen)) {
    return text;
  }
  if (table.values.length === 0 || text.length < table.minLen) {
    return applyRedaction({ ...plan, echoValues: new Map() });
  }
  const { values, tokens } = table;
  const next = new Int32Array(values.length);
  let anyHit = false;
  for (let k = 0; k < values.length; k++) {
    const pos = text.indexOf(values[k]!);
    next[k] = pos;
    if (pos !== -1) anyHit = true;
  }
  if (!anyHit) {
    return claimed.length === 0 ? text : applyRedaction({ ...plan, echoValues: new Map() });
  }
  const parts: string[] = [];
  const emitGap = (from: number, to: number): void => {
    let at = from;
    while (at < to) {
      let best = -1;
      let bestPos = to;
      for (let k = 0; k < values.length; k++) {
        let p = next[k]!;
        if (p === -1) continue;
        if (p < at) {
          p = text.indexOf(values[k]!, at);
          next[k] = p;
          if (p === -1) continue;
        }
        if (p >= bestPos || p + values[k]!.length > to) continue;
        best = k;
        bestPos = p;
      }
      if (best === -1) break;
      if (bestPos > at) parts.push(text.slice(at, bestPos));
      parts.push(tokens[best]!);
      at = bestPos + values[best]!.length;
    }
    if (at < to) parts.push(text.slice(at, to));
  };
  let cur = 0;
  for (const c of claimed) {
    if (c.end <= cur) continue;
    if (c.abs > cur) emitGap(cur, c.abs);
    parts.push('<REDACTED:' + c.pattern + '>');
    cur = c.end;
  }
  emitGap(cur, text.length);
  return parts.join('');
}

function applyPass2StagedEvents(
  staged: readonly StagedRedactionItem[],
  harness: ExperienceHarness,
  echoValues: EchoDictionary,
): RedactBatchResult {
  const events: ObservableExperienceEventV1[] = [];
  const quarantined: QuarantineRecord[] = [];
  let totalRedactions = 0;
  const fullEchoTable = buildPresortedEchoTable(echoValues, false);
  const nonSensitiveEchoTable = buildPresortedEchoTable(echoValues, true);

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
        const table = leaf.skipSensitiveKeyEcho ? nonSensitiveEchoTable : fullEchoTable;
        const applied = applyPlanPresorted(leaf.plan, table);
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
  const toolCallByCallId: Map<string, PendingToolCallInfo> = input.pendingToolCalls ?? new Map<string, PendingToolCallInfo>();
  const startSeq = input.startSeq ?? 0;
  const seqBySession = new Map<string, number>();

  const staged: StagedRedactionItem[] = [];
  const allowPromptSummary = input.capturePromptSummary === true;

  // Pre-index all tool_call records before Pass 1 so out-of-order [tool_result, tool_call] pairs
  // and cross-batch streaming ticks resolve brain-read and secret-reveal classifications fail-closed.
  for (let i = 0; i < input.records.length; i++) {
    const rec = input.records[i]!;
    if (rec.kind !== 'tool_call' || !rec.tool_call_id) continue;
    if (isInternalPromptEntry(rec, rec.text)) continue;
    const sessionIdHash = input.hashSession(rec.raw_session_id || 'unknown');
    const callKey = sessionIdHash + '\0' + rec.tool_call_id;
    const isSecret = isGbrainSecretRevealTool(rec.tool_name, rec.raw_input);
    const isRead = isSecret || isGbrainReadTool(rec.tool_name, rec.raw_input);
    if (toolCallByCallId.size >= PENDING_TOOL_CALLS_MAX_ENTRIES && !toolCallByCallId.has(callKey)) {
      const oldest = toolCallByCallId.keys().next().value;
      if (oldest !== undefined) toolCallByCallId.delete(oldest);
    }
    toolCallByCallId.set(callKey, {
      tool_name: rec.tool_name,
      raw_input: rec.raw_input,
      is_brain_read: isRead,
      is_secret_reveal: isSecret,
      target_source_id: inferToolSourceIdFromInput(rec.raw_input),
      target_slug: inferToolSlugFromInput(rec.raw_input),
    });
  }

  // Pass 1: Plan leaf redactions across every event, populating the shared session EchoDictionary.
  for (let i = 0; i < input.records.length; i++) {
    const rec = input.records[i]!;
    if (isInternalPromptEntry(rec, rec.text)) {
      continue;
    }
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
      const isSecretReveal = rec.kind === 'tool_result' && (
        linkedCall?.is_secret_reveal === true ||
        isGbrainSecretRevealTool(effectiveToolName, linkedCall?.raw_input) ||
        isGbrainSecretRevealTool(effectiveToolName, rec.raw_input) ||
        isGbrainSecretRevealTool(linkedCall?.tool_name, linkedCall?.raw_input) ||
        isGbrainSecretRevealTool(linkedCall?.tool_name, rec.raw_input)
      );
      const isBrainReadResult = rec.kind === 'tool_result' && (
        isSecretReveal ||
        linkedCall?.is_brain_read === true ||
        isGbrainReadTool(effectiveToolName, linkedCall?.raw_input) ||
        isGbrainReadTool(effectiveToolName, rec.raw_input) ||
        isGbrainReadTool(linkedCall?.tool_name, linkedCall?.raw_input) ||
        isGbrainReadTool(linkedCall?.tool_name, rec.raw_input) ||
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
          seedRevealedSecretValues([rec.raw_stdout, rec.raw_stderr, rec.text], state.echoValues, state.rules);
          const secretSource = linkedCall?.target_source_id ?? inferToolSourceIdFromInput(linkedCall?.raw_input) ?? inferToolSourceIdFromInput(rec.raw_input);
          event.citation_stub = {
            slug: '_secret_redacted',
            source_id: sanitizeStubSourceId(secretSource, input.sourceId),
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
          if (typeof rec.text === 'string') seedSecretsOnly(rec.text, state.echoValues, state.rules);
          const inferredSource = linkedCall?.target_source_id ?? inferToolSourceIdFromInput(linkedCall?.raw_input) ?? inferToolSourceIdFromInput(rec.raw_input);
          const targetSourceId = sanitizeStubSourceId(inferredSource, input.sourceId);
          const fallbackSlug = linkedCall?.target_slug ?? inferToolSlugFromInput(linkedCall?.raw_input) ?? inferToolSlugFromInput(rec.raw_input);
          const primaryPayload = typeof rec.raw_stdout === 'string' && rec.raw_stdout.trim()
            ? rec.raw_stdout
            : typeof rec.text === 'string' && rec.text.trim()
              ? rec.text
              : undefined;
          let rawStubs = existingStubs.length > 0 && !primaryPayload
            ? existingStubs
            : extractCitationStubsFromToolResult(primaryPayload, targetSourceId, fallbackSlug);
          if (
            typeof rec.raw_stdout === 'string' && rec.raw_stdout.trim() &&
            typeof rec.text === 'string' && rec.text.trim() &&
            rawStubs.length === 1 && rawStubs[0]!.slug === '_unparsed_brain_reference'
          ) {
            const textStubs = extractCitationStubsFromToolResult(rec.text, targetSourceId, fallbackSlug);
            if (textStubs.some((s) => s.slug !== '_unparsed_brain_reference')) rawStubs = textStubs;
          }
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
