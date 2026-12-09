/**
 * Strict validators for the relay MCP surface.
 *
 * Validation never coerces, defaults, or strips: a value either matches the
 * frozen contract (schema-contract.ts) exactly or is rejected. Error messages
 * carry schema-known paths only, never caller-supplied keys or values.
 */
import { ALL_INTENT_CONTRACTS, RUNTIME_TOOL_SCHEMAS, type RelaySchema } from './schema-contract.ts';
import type { RelayAnyIntentName, RelayToolName } from './types.ts';

export {
  RELAY_ALL_INTENT_SHAPES,
  RELAY_FROZEN_TOOL_DEFINITIONS,
  RELAY_INTENT_CONTRACTS,
  RELAY_INTENT_SHAPES,
  RELAY_TOOL_CONTRACTS,
  RELAY_V1_1_INTENT_CONTRACTS,
  type RelaySchema,
  type RelayToolDefinition,
} from './schema-contract.ts';

export type RelayValidation = { ok: true } | { ok: false; code: string; message: string };

// ---------------------------------------------------------------------------
// Strict validator (the keyword subset the contract uses)
// ---------------------------------------------------------------------------

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:[Zz]|[+-](\d{2}):(\d{2}))$/;

export function isRfc3339DateTime(value: string): boolean {
  if (value.length > 40) return false;
  const m = RFC3339_RE.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 60) return false;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= monthDays[month - 1]!;
}

const CONTRACT_PATTERNS: Readonly<Record<string, RegExp>> = {
  '^\\d{4}-\\d{2}-\\d{2}$': /^\d{4}-\d{2}-\d{2}$/u,
  '^UC[A-Za-z0-9_-]{22}$': /^UC[A-Za-z0-9_-]{22}$/u,
  '^[A-Za-z0-9_-]{11}$': /^[A-Za-z0-9_-]{11}$/u,
  '^https://': /^https:\/\//u,
  '^[a-f0-9]{64}$': /^[a-f0-9]{64}$/u,
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$':
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u,
  '^[A-Za-z0-9._:-]{1,128}$': /^[A-Za-z0-9._:-]{1,128}$/u,
  '^https://(?:i\\d*\\.ytimg\\.com|img\\.youtube\\.com)/[A-Za-z0-9_./-]+$':
    /^https:\/\/(?:i\d*\.ytimg\.com|img\.youtube\.com)\/[A-Za-z0-9_./-]+$/u,
};

function compiled(pattern: string): RegExp {
  const re = Object.prototype.hasOwnProperty.call(CONTRACT_PATTERNS, pattern)
    ? CONTRACT_PATTERNS[pattern]
    : undefined;
  if (!re) {
    throw new Error(`Unknown relay contract regex pattern: ${pattern}`);
  }
  return re;
}

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isSafeInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkString(schema: RelaySchema, value: string): string | null {
  const length = schema.minLength !== undefined || schema.maxLength !== undefined ? [...value].length : 0;
  if (typeof schema.minLength === 'number' && length < schema.minLength) return 'minLength';
  if (typeof schema.maxLength === 'number' && length > schema.maxLength) return 'maxLength';
  if (typeof schema.pattern === 'string' && !compiled(schema.pattern).test(value)) return 'pattern';
  if (schema.format === 'date-time' && !isRfc3339DateTime(value)) return 'format';
  return null;
}

function checkObject(schema: RelaySchema, value: Record<string, unknown>, path: string): string | null {
  const properties = (schema.properties ?? {}) as Record<string, RelaySchema>;
  for (const key of (schema.required ?? []) as string[]) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) return `${path}/${key}: required`;
  }
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) continue;
    if (Object.hasOwn(properties, key)) {
      const failure = check(properties[key]!, value[key], `${path}/${key}`);
      if (failure) return failure;
    } else if (schema.additionalProperties === false) {
      return `${path}: unexpected property`;
    }
  }
  return null;
}

/** Returns null when `value` matches `schema`, else a `path: keyword` string built from schema-known names only. */
function check(schema: RelaySchema, value: unknown, path: string): string | null {
  const actual = jsonType(value);
  const allowed = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  const typeOk = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
  if (!typeOk) return `${path}: type`;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return `${path}: const`;
  if (Array.isArray(schema.enum) && !(schema.enum as unknown[]).includes(value)) return `${path}: enum`;
  if (typeof value === 'string') {
    const failure = checkString(schema, value);
    return failure ? `${path}: ${failure}` : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `${path}: type`;
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path}: minimum`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path}: maximum`;
    return null;
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path}: maxItems`;
    if (!schema.items) return null;
    for (let i = 0; i < value.length; i++) {
      const failure = check(schema.items as RelaySchema, value[i], `${path}/${i}`);
      if (failure) return failure;
    }
    return null;
  }
  if (actual === 'object') {
    if (!isPlainObject(value)) return `${path}: type`;
    return checkObject(schema, value, path);
  }
  return null;
}

function verdict(failure: string | null, code: string): RelayValidation {
  if (!failure) return { ok: true };
  return { ok: false, code, message: `Value does not match the relay contract at ${failure.startsWith(':') ? `(root)${failure}` : failure}` };
}

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SEQ_RE = /^\d{1,15}$/;

/** Server-side constraints tighter than the published schema: opaque ids are a fixed, path-safe alphabet. */
const INPUT_OVERLAYS: Record<RelayToolName, Record<string, (value: unknown) => boolean>> = {
  relay_capabilities: {},
  relay_send: {
    thread_id: (v) => typeof v === 'string' && ID_RE.test(v),
    lane: (v) => typeof v === 'string' && ID_RE.test(v) && v.length <= 64,
    idempotency_key: (v) => typeof v === 'string' && ID_RE.test(v) && v.length >= 8,
    reply_to: (v) => typeof v === 'string' && ID_RE.test(v),
  },
  relay_poll: {
    cursor: (v) => typeof v === 'string' && SEQ_RE.test(v),
    thread_id: (v) => typeof v === 'string' && ID_RE.test(v),
    lane: (v) => typeof v === 'string' && ID_RE.test(v) && v.length <= 64,
  },
  relay_history: {
    thread_id: (v) => typeof v === 'string' && ID_RE.test(v),
    lane: (v) => typeof v === 'string' && ID_RE.test(v) && v.length <= 64,
    before: (v) => typeof v === 'string' && SEQ_RE.test(v),
  },
  relay_result: {
    result_ref: (v) => typeof v === 'string' && ID_RE.test(v),
    part: (v) => typeof v === 'number' && v <= 100000,
  },
  relay_cancel: { message_id: (v) => typeof v === 'string' && ID_RE.test(v) },
};

export function validateRelayToolInput(tool: RelayToolName, input: unknown): RelayValidation {
  if (!Object.hasOwn(RUNTIME_TOOL_SCHEMAS, tool)) return { ok: false, code: 'invalid_params', message: 'Unknown relay tool' };
  const base = verdict(check(RUNTIME_TOOL_SCHEMAS[tool].input, input, ''), 'invalid_params');
  if (!base.ok) return base;
  const record = input as Record<string, unknown>;
  for (const [key, accepts] of Object.entries(INPUT_OVERLAYS[tool])) {
    if (record[key] !== undefined && !accepts(record[key])) return verdict(`/${key}: pattern`, 'invalid_params');
  }
  return { ok: true };
}

export function validateRelayToolOutput(tool: RelayToolName, output: unknown): RelayValidation {
  if (!Object.hasOwn(RUNTIME_TOOL_SCHEMAS, tool)) return { ok: false, code: 'invalid_output', message: 'Unknown relay tool' };
  return verdict(check(RUNTIME_TOOL_SCHEMAS[tool].output, output, ''), 'invalid_output');
}

const DEVICE_CHECK_MAX_ITEMS = 50;
const DEVICE_CHECK_MAX_DEPTH = 4;
const DEVICE_CHECK_MAX_BYTES = 16384;

/** Depth of a JSON value (scalars 0, `{}` 1), walked iteratively; stops counting past `cap`. */
function jsonDepth(root: unknown, cap: number): number {
  let deepest = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (value === null || typeof value !== 'object') continue;
    const here = depth + 1;
    if (here > deepest) deepest = here;
    if (deepest > cap) return deepest;
    for (const child of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) stack.push({ value: child, depth: here });
  }
  return deepest;
}

function deviceCheckBounds(payload: Record<string, unknown>): string | null {
  const checks = payload.checks as unknown[];
  if (checks.length > DEVICE_CHECK_MAX_ITEMS) return '/checks: maxItems';
  for (let i = 0; i < checks.length; i++) {
    if (!isPlainObject(checks[i])) return `/checks/${i}: type`;
    if (jsonDepth(checks[i], DEVICE_CHECK_MAX_DEPTH) > DEVICE_CHECK_MAX_DEPTH) return `/checks/${i}: depth`;
  }
  if (Buffer.byteLength(JSON.stringify(checks), 'utf8') > DEVICE_CHECK_MAX_BYTES) return '/checks: maxBytes';
  return null;
}

const INTENT_CODE = 'invalid_intent_payload';

/**
 * Validate one side of a typed intent. Request/response intents check the
 * named side. A response-shaped flat intent (chore.list, games.allowlist)
 * takes an empty or omitted request and a typed response; a request-shaped
 * flat intent takes a typed request and no response body at all.
 */
const MEDIA_DATA_URI_RE = /data:(?:image|audio|video)\/[a-z0-9.+-]+;base64,/i;
const RAW_HTTP_URL_RE = /https?:\/\//i;

function containsMediaDataUri(root: unknown): boolean {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0 && ++visited <= 2000) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (MEDIA_DATA_URI_RE.test(node)) return true;
    } else if (node !== null && typeof node === 'object') {
      const children = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
      for (const child of children) stack.push(child);
    }
  }
  return false;
}

function validateV11Semantics(
  intent: RelayAnyIntentName,
  direction: 'request' | 'response',
  payload: Record<string, unknown>,
): string | null {
  if (containsMediaDataUri(payload)) return ': media_blob_forbidden';
  if (intent === 'bobochang.activity.detailed_digest.v1' && direction === 'request') {
    const startMs = Date.parse(payload.window_start_iso as string);
    const endMs = Date.parse(payload.window_end_iso as string);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      return '/window_end_iso: range';
    }
  }
  if (intent === 'bobochang.homework.sync.v1' && direction === 'response') {
    const assignments = payload.assignments as Array<{ course_name: string; title: string; url_redacted: boolean }>;
    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i]!;
      if (a.url_redacted !== true) return `/assignments/${i}/url_redacted: const`;
      if (RAW_HTTP_URL_RE.test(a.course_name) || RAW_HTTP_URL_RE.test(a.title)) {
        return `/assignments/${i}: url_not_redacted`;
      }
    }
  }
  return null;
}

export function validateIntentPayload(intent: RelayAnyIntentName, direction: 'request' | 'response', payload: unknown): RelayValidation {
  if (typeof intent !== 'string' || !Object.hasOwn(ALL_INTENT_CONTRACTS, intent)) return { ok: false, code: INTENT_CODE, message: 'Unknown relay intent' };
  const contract = ALL_INTENT_CONTRACTS[intent];
  if (contract.shape === 'request_response') {
    const base = verdict(check(direction === 'request' ? contract.request : contract.response, payload, ''), INTENT_CODE);
    if (!base.ok) return base;
    if (direction === 'request' && intent === 'bobochang.device_check.report.v1') {
      return verdict(deviceCheckBounds(payload as Record<string, unknown>), INTENT_CODE);
    }
    if (
      intent === 'bobochang.youtube.video_permission.v1' ||
      intent === 'bobochang.activity.detailed_digest.v1' ||
      intent === 'bobochang.homework.sync.v1' ||
      intent === 'bobochang.karma.sync.v1'
    ) {
      return verdict(validateV11Semantics(intent, direction, payload as Record<string, unknown>), INTENT_CODE);
    }
    return base;
  }
  const typedSide = contract.shape === 'request_flat' ? 'request' : 'response';
  if (direction === typedSide) return verdict(check(contract.flat, payload, ''), INTENT_CODE);
  if (payload === undefined) return { ok: true };
  if (direction === 'request') {
    return isPlainObject(payload) && Object.keys(payload).length === 0 ? { ok: true } : verdict(': unexpected property', INTENT_CODE);
  }
  return payload === null ? { ok: true } : verdict(': type', INTENT_CODE);
}

// ---------------------------------------------------------------------------
// Pre-parse body guard
// ---------------------------------------------------------------------------

export const RELAY_JSON_MAX_DEPTH = 8;
export const RELAY_JSON_MAX_NODES = 512;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type RelayPreScan = { ok: true; value: Record<string, unknown> } | { ok: false; code: string; message: string };

const reject = (code: string, message: string): RelayPreScan => ({ ok: false, code, message });
const PARSE_ERROR = reject('parse_error', 'Request body is not valid JSON');

/** Index just past the string that opens at `start`, or -1 when it never closes. */
function stringEnd(raw: string, start: number): number {
  for (let i = start + 1; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x5c) i++;
    else if (c === 0x22) return i + 1;
  }
  return -1;
}

function decodeKey(token: string): string | null {
  try {
    const key: unknown = JSON.parse(token);
    return typeof key === 'string' ? key : null;
  } catch {
    return null;
  }
}

/** Structural scan: depth, node count, and decoded object keys, without building the value. */
function scanStructure(raw: string): RelayPreScan | null {
  const stack: Array<Set<string> | null> = [];
  let expectKey = false;
  let nodes = 0;
  let i = 0;
  while (i < raw.length) {
    const c = raw.charCodeAt(i);
    if (c === 0x22) {
      const end = stringEnd(raw, i);
      if (end < 0) return PARSE_ERROR;
      const keys = stack[stack.length - 1];
      if (expectKey && keys) {
        const key = decodeKey(raw.slice(i, end));
        if (key === null) return PARSE_ERROR;
        if (FORBIDDEN_KEYS.has(key)) return reject('forbidden_key', 'Request body uses a reserved key');
        if (keys.has(key)) return reject('duplicate_key', 'Request body repeats a key');
        keys.add(key);
        expectKey = false;
      } else nodes++;
      i = end;
    } else if (c === 0x7b || c === 0x5b) {
      nodes++;
      stack.push(c === 0x7b ? new Set() : null);
      if (stack.length > RELAY_JSON_MAX_DEPTH) return reject('too_deep', 'Request body is nested too deeply');
      expectKey = c === 0x7b;
      i++;
    } else if (c === 0x7d || c === 0x5d) {
      if (stack.length === 0 || (stack[stack.length - 1] !== null) !== (c === 0x7d)) return PARSE_ERROR;
      stack.pop();
      expectKey = false;
      i++;
    } else if (c === 0x2c) {
      expectKey = stack.length > 0 && stack[stack.length - 1] !== null;
      i++;
    } else if (c === 0x3a || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      i++;
    } else {
      nodes++;
      while (i < raw.length && !',]} \t\n\r'.includes(raw[i]!)) i++;
    }
    if (nodes > RELAY_JSON_MAX_NODES) return reject('too_many_nodes', 'Request body has too many values');
  }
  return stack.length === 0 ? null : PARSE_ERROR;
}

/**
 * Guard a request body before `JSON.parse`: the top level must be one object
 * (a JSON-RPC batch array is refused), nesting stays within 8 levels and 512
 * values, and no object key is `__proto__`, `constructor`, or `prototype`, or
 * repeated. Parser failures map to a constant message; input is never echoed.
 */
export function preScanJsonBody(raw: string): RelayPreScan {
  try {
    if (typeof raw !== 'string') return PARSE_ERROR;
    const first = raw.trimStart()[0];
    if (first === undefined) return PARSE_ERROR;
    if (first === '[') return reject('invalid_request', 'Request body must be a single JSON object');
    if (first !== '{') return /["\-0-9tfn]/.test(first) ? reject('invalid_request', 'Request body must be a single JSON object') : PARSE_ERROR;
    const structural = scanStructure(raw);
    if (structural) return structural;
    const value: unknown = JSON.parse(raw);
    if (!isPlainObject(value)) return reject('invalid_request', 'Request body must be a single JSON object');
    return { ok: true, value };
  } catch {
    return PARSE_ERROR;
  }
}
