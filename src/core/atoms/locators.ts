import {
  ATOM_MEDIUM_SET,
  CAPTION_PROVENANCE_SET,
  EVIDENCE_CHANNEL_SET,
  VERIFICATION_STATE_SET,
  invalidAtomFrontmatter,
  isPlainObject,
  type AtomMedium,
  type CaptionProvenance,
  type EvidenceChannel,
  type ImageRegionV2,
  type SourceLocatorV2,
  type VerificationState,
} from './schema.ts';

/** Patterns forbidden in durable locators: OS absolute/UNC paths, file/SSH/SFTP/SCP URIs, URL userinfo, and signed/credential params. */
const UNSAFE_LOCATOR_PATTERNS: ReadonlyArray<RegExp> = [
  /^\//,
  /^[A-Za-z]:[\\/]/,
  /^\\\\/,
  /^(?:file|ssh|sftp|scp):/i,
  /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i,
  /[?&#](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|Signature|AWSAccessKeyId|GoogleAccessId|sig|se|sp|sv|st|sr|api[_-]?key|access[_-]?token|auth[_-]?token|X-Emby-Token|playback_token|token)=/i,
];

const SCOPE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const ADAPTER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const HEX_FULL_OR_16_RE = /^[0-9a-f]{16,128}$/i;
const DECIMAL_INT_RE = /^-?\d+$/;
const DECIMAL_NONNEG_NUM_RE = /^\d+(?:\.\d+)?$/;
const EXTRA_KEY_RE = /^[a-z0-9_]+$/;

/**
 * Matches a well-formed inline `cit:v1:` URI bounded by token delimiters (allowing trailing sentence punctuation).
 */
export const CIT_V1_INLINE_RE = /\bcit:v1:[a-z0-9][a-z0-9_-]{0,127}:[0-9a-f]{16}:[a-z0-9][a-z0-9-]{0,63}:[^\s#\]\)>"']+#(?:t=\d+-\d+|raw_bytes=\d+-\d+;slice=[0-9a-f]{16}|rev=[^\s;\]\)>"']+(?:;(?:lines=\d+-\d+|chars=\d+-\d+|region=[^\s;\]\)>"']+))?)(?:;[a-z0-9_]+=[^\s;\]\)>"']+)*(?=$|[\s\]\)>"']|[.,;:!?](?=$|[\s\]\)>"']))/;

/** Extracts candidate `cit:v1:` tokens in prose for whole-token strict `parseCitationId` validation. */
export const CIT_V1_CANDIDATE_RE = /(?:^|[\s([<"'])(cit:v1:[^\s\]\)>"']+)/g;

export function asTimestampString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return null;
}

export function assertSafeLocatorString(field: string, value: string): void {
  const trimmed = value.trim();
  if (trimmed === '') {
    invalidAtomFrontmatter('invalid_locator', 'Locator field "' + field + '" must not be empty.');
  }
  for (const pattern of UNSAFE_LOCATOR_PATTERNS) {
    if (pattern.test(trimmed)) {
      invalidAtomFrontmatter(
        'unsafe_locator_uri',
        'Locator field "' + field + '" must be a durable reference, not an OS path, SSH/file URI, userinfo URL, or signed/credentialed URL.',
      );
    }
  }
}

function validateIntTuple(
  field: string,
  raw: unknown,
  opts: { minStart: number; allowEqual?: boolean },
): [number, number] {
  if (!Array.isArray(raw) || raw.length !== 2) {
    invalidAtomFrontmatter('invalid_range', 'Locator "' + field + '" must be a 2-element integer tuple.');
  }
  const [start, end] = raw;
  if (
    typeof start !== 'number'
    || typeof end !== 'number'
    || !Number.isInteger(start)
    || !Number.isInteger(end)
  ) {
    invalidAtomFrontmatter('invalid_range', 'Locator "' + field + '" bounds must be finite integers.');
  }
  if (start < opts.minStart) {
    invalidAtomFrontmatter('invalid_range', 'Locator "' + field + '" start (' + start + ') must be >= ' + opts.minStart + '.');
  }
  if (opts.allowEqual ? end < start : end <= start) {
    invalidAtomFrontmatter(
      'invalid_range',
      'Locator "' + field + '" end (' + end + ') must be ' + (opts.allowEqual ? '>=' : '>') + ' start (' + start + ').',
    );
  }
  return [start, end];
}

function validateImageRegion(raw: unknown): ImageRegionV2 {
  if (!isPlainObject(raw)) {
    invalidAtomFrontmatter('invalid_range', 'Locator "region" must be an object with numeric x, y, w, h.');
  }
  const { x, y, w, h, unit } = raw;
  if (
    typeof x !== 'number' || !Number.isFinite(x) || x < 0
    || typeof y !== 'number' || !Number.isFinite(y) || y < 0
    || typeof w !== 'number' || !Number.isFinite(w) || w <= 0
    || typeof h !== 'number' || !Number.isFinite(h) || h <= 0
  ) {
    invalidAtomFrontmatter('invalid_range', 'Locator "region" requires finite x >= 0, y >= 0, w > 0, h > 0.');
  }
  if (unit !== undefined && unit !== 'px' && unit !== 'norm') {
    invalidAtomFrontmatter('invalid_range', 'Invalid image region unit "' + String(unit) + '"; expected "px" or "norm".');
  }
  if (unit === 'norm' && (x + w > 1.000001 || y + h > 1.000001)) {
    invalidAtomFrontmatter('invalid_range', 'Normalized image region must stay within [0, 1] on both axes.');
  }
  return unit === undefined ? { x, y, w, h } : { x, y, w, h, unit };
}

/** Validates and normalizes one SourceLocatorV2 entry, throwing invalid_atom_frontmatter on any contract breach. */
export function validateSourceLocator(raw: unknown): SourceLocatorV2 {
  if (!isPlainObject(raw)) {
    invalidAtomFrontmatter('invalid_locator', 'Each entry in sources[] must be an object.');
  }

  const medium = raw.medium;
  if (typeof medium !== 'string' || !ATOM_MEDIUM_SET.has(medium)) {
    invalidAtomFrontmatter('invalid_medium', 'Invalid source locator medium "' + String(medium) + '".');
  }

  const out: SourceLocatorV2 = { medium: medium as AtomMedium };

  for (const key of ['asset_page_slug', 'source_id', 'edition_id', 'fingerprint', 'document_revision', 'keyframe_ref'] as const) {
    const val = raw[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string') {
      invalidAtomFrontmatter('invalid_locator', 'Locator field "' + key + '" must be a string.');
    }
    assertSafeLocatorString(key, val);
    out[key] = val;
  }

  if (raw.duration_ms !== undefined && raw.duration_ms !== null) {
    if (typeof raw.duration_ms !== 'number' || !Number.isInteger(raw.duration_ms) || raw.duration_ms <= 0) {
      invalidAtomFrontmatter('invalid_range', 'Locator "duration_ms" must be a positive integer.');
    }
    out.duration_ms = raw.duration_ms;
  }

  if (raw.range_ms !== undefined && raw.range_ms !== null) {
    const range = validateIntTuple('range_ms', raw.range_ms, { minStart: 0 });
    if (out.duration_ms !== undefined && range[1] > out.duration_ms) {
      invalidAtomFrontmatter(
        'invalid_range',
        'Locator range_ms end (' + range[1] + ') exceeds edition duration_ms (' + out.duration_ms + ').',
      );
    }
    out.range_ms = range;
  }

  if (raw.timebase !== undefined && raw.timebase !== null) {
    if (typeof raw.timebase !== 'string' || raw.timebase.trim() === '') {
      invalidAtomFrontmatter('invalid_locator', 'Locator "timebase" must be a non-empty string.');
    }
    out.timebase = raw.timebase;
  }

  if (raw.reel_offset_ms !== undefined && raw.reel_offset_ms !== null) {
    if (typeof raw.reel_offset_ms !== 'number' || !Number.isInteger(raw.reel_offset_ms)) {
      invalidAtomFrontmatter('invalid_range', 'Locator "reel_offset_ms" must be an integer.');
    }
    out.reel_offset_ms = raw.reel_offset_ms;
  }

  if (raw.line_range !== undefined && raw.line_range !== null) {
    out.line_range = validateIntTuple('line_range', raw.line_range, { minStart: 1, allowEqual: true });
  }
  if (raw.char_range !== undefined && raw.char_range !== null) {
    out.char_range = validateIntTuple('char_range', raw.char_range, { minStart: 0 });
  }
  if (raw.byte_range !== undefined && raw.byte_range !== null) {
    out.byte_range = validateIntTuple('byte_range', raw.byte_range, { minStart: 0 });
  }
  if (raw.slice_sha256_16 !== undefined && raw.slice_sha256_16 !== null) {
    if (typeof raw.slice_sha256_16 !== 'string' || !HEX16_RE.test(raw.slice_sha256_16)) {
      invalidAtomFrontmatter('invalid_locator', 'Locator "slice_sha256_16" must be 16 lowercase hex characters.');
    }
    out.slice_sha256_16 = raw.slice_sha256_16;
  }
  if (raw.region !== undefined && raw.region !== null) {
    out.region = validateImageRegion(raw.region);
  }
  if (raw.citation_id !== undefined && raw.citation_id !== null) {
    if (typeof raw.citation_id !== 'string' || !isValidCitationId(raw.citation_id.trim())) {
      invalidAtomFrontmatter('invalid_locator', 'Locator "citation_id" must be a valid canonical cit:v1: URI.');
    }
    out.citation_id = raw.citation_id.trim();
  }

  if (raw.channel !== undefined && raw.channel !== null) {
    if (typeof raw.channel !== 'string' || !EVIDENCE_CHANNEL_SET.has(raw.channel)) {
      invalidAtomFrontmatter('invalid_locator', 'Invalid locator channel "' + String(raw.channel) + '".');
    }
    out.channel = raw.channel as EvidenceChannel;
  }

  if (raw.caption_provenance !== undefined && raw.caption_provenance !== null) {
    if (typeof raw.caption_provenance !== 'string' || !CAPTION_PROVENANCE_SET.has(raw.caption_provenance)) {
      invalidAtomFrontmatter('invalid_locator', 'Invalid locator caption_provenance "' + String(raw.caption_provenance) + '".');
    }
    out.caption_provenance = raw.caption_provenance as CaptionProvenance;
  }

  if (raw.verification !== undefined && raw.verification !== null) {
    if (typeof raw.verification !== 'string' || !VERIFICATION_STATE_SET.has(raw.verification)) {
      invalidAtomFrontmatter('invalid_locator', 'Invalid locator verification "' + String(raw.verification) + '".');
    }
    out.verification = raw.verification as VerificationState;
  }

  if (raw.confidence !== undefined && raw.confidence !== null) {
    if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1) {
      invalidAtomFrontmatter('invalid_locator', 'Locator "confidence" must be a finite number in [0, 1].');
    }
    out.confidence = raw.confidence;
  }

  if (raw.timing_uncertainty_ms !== undefined && raw.timing_uncertainty_ms !== null) {
    if (typeof raw.timing_uncertainty_ms !== 'number' || !Number.isInteger(raw.timing_uncertainty_ms) || raw.timing_uncertainty_ms < 0) {
      invalidAtomFrontmatter('invalid_range', 'Locator "timing_uncertainty_ms" must be a non-negative integer.');
    }
    out.timing_uncertainty_ms = raw.timing_uncertainty_ms;
  }

  for (const key of ['archival_origin', 'speaker', 'verbatim_quote', 'machine_description', 'extractor_name', 'extractor_version', 'language', 'reviewer', 'reviewed_at'] as const) {
    const val = raw[key];
    if (val === undefined || val === null) continue;
    if (key === 'reviewed_at') {
      const ts = asTimestampString(val);
      if (ts === null) {
        invalidAtomFrontmatter('invalid_locator', 'Locator field "reviewed_at" must be a string or valid YAML timestamp.');
      }
      out.reviewed_at = ts;
      continue;
    }
    if (typeof val !== 'string') {
      invalidAtomFrontmatter('invalid_locator', 'Locator field "' + key + '" must be a string.');
    }
    out[key] = val;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Canonical escaped cit:v1: URI contract (compatible with media + library citations)
// ---------------------------------------------------------------------------

export type CitationFragment =
  | {
    kind: 'time';
    startMs: number;
    endMs: number;
    editionId?: string;
    channel?: EvidenceChannel;
    timebase?: string;
    reelOffsetMs?: number;
  }
  | {
    kind: 'raw_bytes';
    startByte: number;
    endByte: number;
    sliceSha256_16: string;
    extras?: Record<string, string>;
  }
  | {
    kind: 'lines';
    rev: string;
    startLine: number;
    endLine: number;
  }
  | {
    kind: 'chars';
    rev: string;
    startChar: number;
    endChar: number;
  }
  | {
    kind: 'region';
    rev: string;
    region?: ImageRegionV2;
  };

export interface CitationIdParts {
  scopeSlug: string;
  fp16: string;
  adapterId: string;
  docKey: string;
  fragment: CitationFragment;
}

/** Percent-encodes citation delimiters (%, :, #, ;, =, brackets, quotes, and any Unicode whitespace) as valid UTF-8 while keeping / readable. */
export function encodeCitationToken(raw: string): string {
  return raw.replace(/[%:#;=\s()[\]<>'"]/g, ch => (
    ch === '(' ? '%28' : ch === ')' ? '%29' : ch === "'" ? '%27' : ch === '"' ? '%22' : encodeURIComponent(ch)
  ));
}

function formatDecimalCoord(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const s = String(n);
  if (!/[eE]/.test(s)) return s;
  return n.toFixed(12).replace(/\.?0+$/, '');
}

export function decodeCitationToken(encoded: string): string {
  return decodeURIComponent(encoded);
}

export function formatTimecodeMs(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0) {
    invalidAtomFrontmatter('invalid_range', 'Timecode milliseconds must be a non-negative integer, got ' + ms + '.');
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0') + '.' + String(millis).padStart(3, '0');
}

export function formatCitationId(parts: CitationIdParts): string {
  if (!SCOPE_SLUG_RE.test(parts.scopeSlug)) {
    invalidAtomFrontmatter('invalid_locator', 'Invalid cit:v1 scopeSlug "' + parts.scopeSlug + '".');
  }
  const fp16 = parts.fp16.toLowerCase();
  if (!HEX16_RE.test(fp16)) {
    invalidAtomFrontmatter('invalid_locator', 'Invalid cit:v1 fp16 "' + parts.fp16 + '"; expected 16 hex characters.');
  }
  if (!ADAPTER_ID_RE.test(parts.adapterId)) {
    invalidAtomFrontmatter('invalid_locator', 'Invalid cit:v1 adapterId "' + parts.adapterId + '".');
  }
  if (parts.docKey.trim() === '') {
    invalidAtomFrontmatter('invalid_locator', 'cit:v1 docKey must be non-empty.');
  }

  let frag = '';
  const f = parts.fragment;
  if (f.kind === 'time') {
    validateIntTuple('range_ms', [f.startMs, f.endMs], { minStart: 0 });
    const segs = ['t=' + f.startMs + '-' + f.endMs];
    if (f.editionId !== undefined) {
      if (f.editionId.trim() === '') invalidAtomFrontmatter('invalid_locator', 'cit:v1 editionId must be non-empty.');
      segs.push('ed=' + encodeCitationToken(f.editionId));
    }
    if (f.channel !== undefined) {
      if (!EVIDENCE_CHANNEL_SET.has(f.channel)) invalidAtomFrontmatter('invalid_locator', 'Invalid channel "' + f.channel + '".');
      segs.push('ch=' + f.channel);
    }
    if (f.timebase !== undefined) {
      if (f.timebase.trim() === '') invalidAtomFrontmatter('invalid_locator', 'cit:v1 timebase must be non-empty.');
      segs.push('tb=' + encodeCitationToken(f.timebase));
    }
    if (f.reelOffsetMs !== undefined) {
      if (!Number.isSafeInteger(f.reelOffsetMs)) invalidAtomFrontmatter('invalid_range', 'reelOffsetMs must be a safe integer.');
      segs.push('ro=' + f.reelOffsetMs);
    }
    frag = segs.join(';');
  } else if (f.kind === 'raw_bytes') {
    validateIntTuple('byte_range', [f.startByte, f.endByte], { minStart: 0 });
    if (!HEX16_RE.test(f.sliceSha256_16)) {
      invalidAtomFrontmatter('invalid_locator', 'raw_bytes sliceSha256_16 must be 16 lowercase hex characters.');
    }
    const segs = ['raw_bytes=' + f.startByte + '-' + f.endByte, 'slice=' + f.sliceSha256_16];
    if (f.extras) {
      for (const [k, v] of Object.entries(f.extras)) {
        if (!EXTRA_KEY_RE.test(k) || k === 'raw_bytes' || k === 'slice') {
          invalidAtomFrontmatter('invalid_locator', 'Invalid raw_bytes extra key "' + k + '".');
        }
        if (v.trim() === '') invalidAtomFrontmatter('invalid_locator', 'raw_bytes extra "' + k + '" must be non-empty.');
        segs.push(k + '=' + encodeCitationToken(v));
      }
    }
    frag = segs.join(';');
  } else if (f.kind === 'lines') {
    if (f.rev.trim() === '') invalidAtomFrontmatter('invalid_locator', 'cit:v1 rev must be non-empty.');
    validateIntTuple('line_range', [f.startLine, f.endLine], { minStart: 1, allowEqual: true });
    frag = 'rev=' + encodeCitationToken(f.rev) + ';lines=' + f.startLine + '-' + f.endLine;
  } else if (f.kind === 'chars') {
    if (f.rev.trim() === '') invalidAtomFrontmatter('invalid_locator', 'cit:v1 rev must be non-empty.');
    validateIntTuple('char_range', [f.startChar, f.endChar], { minStart: 0 });
    frag = 'rev=' + encodeCitationToken(f.rev) + ';chars=' + f.startChar + '-' + f.endChar;
  } else if (f.kind === 'region') {
    if (f.rev.trim() === '') invalidAtomFrontmatter('invalid_locator', 'cit:v1 rev must be non-empty.');
    const segs = ['rev=' + encodeCitationToken(f.rev)];
    if (f.region) {
      validateImageRegion(f.region);
      const r = f.region;
      segs.push('region=' + [r.x, r.y, r.w, r.h].map(formatDecimalCoord).join(',') + (r.unit ? ',' + r.unit : ''));
    }
    frag = segs.join(';');
  }

  return 'cit:v1:' + parts.scopeSlug + ':' + fp16 + ':' + parts.adapterId + ':' + encodeCitationToken(parts.docKey) + '#' + frag;
}

function parseIntPair(raw: string): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(raw);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  return [a, b];
}

/** Parses a canonical cit:v1: URI strictly, returning null if invalid. */
export function parseCitationId(uri: string): CitationIdParts | null {
  if (typeof uri !== 'string' || !uri.startsWith('cit:v1:')) return null;
  const hashIdx = uri.indexOf('#');
  if (hashIdx <= 7 || hashIdx === uri.length - 1) return null;

  const head = uri.slice(0, hashIdx);
  const fragStr = uri.slice(hashIdx + 1);
  if (/[#\s]/.test(fragStr)) return null;

  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < 5; i++) {
    const idx = head.indexOf(':', start);
    if (idx === -1) return null;
    parts.push(head.slice(start, idx));
    start = idx + 1;
  }
  parts.push(head.slice(start));

  const [scheme, version, scopeSlug, fp16, adapterId, pctDocKey] = parts;
  if (scheme !== 'cit' || version !== 'v1') return null;
  if (!scopeSlug || !SCOPE_SLUG_RE.test(scopeSlug)) return null;
  if (!fp16 || !HEX16_RE.test(fp16)) return null;
  if (!adapterId || !ADAPTER_ID_RE.test(adapterId)) return null;
  if (!pctDocKey) return null;

  let docKey: string;
  try {
    docKey = decodeCitationToken(pctDocKey);
  } catch {
    return null;
  }
  if (docKey.trim() === '') return null;

  const kv = new Map<string, string>();
  for (const entry of fragStr.split(';')) {
    const eq = entry.indexOf('=');
    if (eq <= 0 || eq === entry.length - 1) return null;
    const k = entry.slice(0, eq);
    const v = entry.slice(eq + 1);
    if (kv.has(k)) return null;
    kv.set(k, v);
  }

  if (kv.has('t')) {
    const allowedTime = new Set(['t', 'ed', 'ch', 'tb', 'ro']);
    for (const k of kv.keys()) if (!allowedTime.has(k)) return null;
    const pair = parseIntPair(kv.get('t')!);
    if (!pair || pair[1] <= pair[0]) return null;
    const frag: Extract<CitationFragment, { kind: 'time' }> = {
      kind: 'time',
      startMs: pair[0],
      endMs: pair[1],
    };
    try {
      if (kv.has('ed')) {
        const ed = decodeCitationToken(kv.get('ed')!);
        if (ed.trim() === '') return null;
        frag.editionId = ed;
      }
      if (kv.has('ch')) {
        const ch = kv.get('ch')!;
        if (!EVIDENCE_CHANNEL_SET.has(ch)) return null;
        frag.channel = ch as EvidenceChannel;
      }
      if (kv.has('tb')) {
        const tb = decodeCitationToken(kv.get('tb')!);
        if (tb.trim() === '') return null;
        frag.timebase = tb;
      }
      if (kv.has('ro')) {
        const rawRo = kv.get('ro')!;
        if (!DECIMAL_INT_RE.test(rawRo)) return null;
        const ro = Number(rawRo);
        if (!Number.isSafeInteger(ro)) return null;
        frag.reelOffsetMs = ro;
      }
    } catch {
      return null;
    }
    return { scopeSlug, fp16, adapterId, docKey, fragment: frag };
  }

  if (kv.has('raw_bytes')) {
    const pair = parseIntPair(kv.get('raw_bytes')!);
    const slice = kv.get('slice');
    if (!pair || pair[1] <= pair[0] || !slice || !HEX16_RE.test(slice)) return null;
    const extras: Record<string, string> = {};
    for (const [k, v] of kv.entries()) {
      if (k === 'raw_bytes' || k === 'slice') continue;
      if (!EXTRA_KEY_RE.test(k)) return null;
      try {
        const decoded = decodeCitationToken(v);
        if (decoded.trim() === '') return null;
        extras[k] = decoded;
      } catch {
        return null;
      }
    }
    const frag: Extract<CitationFragment, { kind: 'raw_bytes' }> = {
      kind: 'raw_bytes',
      startByte: pair[0],
      endByte: pair[1],
      sliceSha256_16: slice,
      ...(Object.keys(extras).length > 0 ? { extras } : {}),
    };
    return { scopeSlug, fp16, adapterId, docKey, fragment: frag };
  }

  if (kv.has('rev')) {
    let rev: string;
    try {
      rev = decodeCitationToken(kv.get('rev')!);
    } catch {
      return null;
    }
    if (rev.trim() === '') return null;
    if (kv.has('lines')) {
      if (kv.size !== 2) return null;
      const pair = parseIntPair(kv.get('lines')!);
      if (!pair || pair[0] < 1 || pair[1] < pair[0]) return null;
      return { scopeSlug, fp16, adapterId, docKey, fragment: { kind: 'lines', rev, startLine: pair[0], endLine: pair[1] } };
    }
    if (kv.has('chars')) {
      if (kv.size !== 2) return null;
      const pair = parseIntPair(kv.get('chars')!);
      if (!pair || pair[1] <= pair[0]) return null;
      return { scopeSlug, fp16, adapterId, docKey, fragment: { kind: 'chars', rev, startChar: pair[0], endChar: pair[1] } };
    }
    if (kv.has('region')) {
      if (kv.size !== 2) return null;
      const partsR = kv.get('region')!.split(',');
      if (partsR.length !== 4 && partsR.length !== 5) return null;
      const coordStrings = partsR.slice(0, 4);
      if (coordStrings.some(s => !DECIMAL_NONNEG_NUM_RE.test(s))) return null;
      const [x, y, w, h] = coordStrings.map(Number);
      const unit = partsR[4];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
      if (x! < 0 || y! < 0 || w! <= 0 || h! <= 0) return null;
      if (unit !== undefined && unit !== 'px' && unit !== 'norm') return null;
      if (unit === 'norm' && (x! + w! > 1.000001 || y! + h! > 1.000001)) return null;
      const region: ImageRegionV2 = unit ? { x: x!, y: y!, w: w!, h: h!, unit } : { x: x!, y: y!, w: w!, h: h! };
      return { scopeSlug, fp16, adapterId, docKey, fragment: { kind: 'region', rev, region } };
    }
    if (kv.size !== 1) return null;
    return { scopeSlug, fp16, adapterId, docKey, fragment: { kind: 'region', rev } };
  }

  return null;
}

export function isValidCitationId(uri: string): boolean {
  return parseCitationId(uri) !== null;
}

/** Builds a canonical cit:v1: URI from a validated SourceLocatorV2. */
export function locatorToCitationId(
  locator: SourceLocatorV2,
  opts: { scopeSlug: string; adapterId?: string },
): string {
  const valid = validateSourceLocator(locator);
  const docKey = valid.asset_page_slug ?? valid.source_id;
  if (!docKey) {
    invalidAtomFrontmatter('invalid_locator', 'Cannot build cit:v1 URI without asset_page_slug or source_id.');
  }
  const fp = valid.fingerprint;
  if (!fp || !HEX_FULL_OR_16_RE.test(fp)) {
    invalidAtomFrontmatter('invalid_locator', 'Cannot build cit:v1 URI without a hex content fingerprint (>= 16 hex chars).');
  }
  const fp16 = fp.slice(0, 16).toLowerCase();

  if (valid.range_ms) {
    return formatCitationId({
      scopeSlug: opts.scopeSlug,
      fp16,
      adapterId: opts.adapterId ?? 'media-v1',
      docKey,
      fragment: {
        kind: 'time',
        startMs: valid.range_ms[0],
        endMs: valid.range_ms[1],
        editionId: valid.edition_id,
        channel: valid.channel,
        timebase: valid.timebase,
        reelOffsetMs: valid.reel_offset_ms,
      },
    });
  }

  if (valid.byte_range) {
    if (!valid.slice_sha256_16) {
      invalidAtomFrontmatter('invalid_locator', 'locatorToCitationId requires "slice_sha256_16" when "byte_range" is set.');
    }
    return formatCitationId({
      scopeSlug: opts.scopeSlug,
      fp16,
      adapterId: opts.adapterId ?? 'text-v1',
      docKey,
      fragment: {
        kind: 'raw_bytes',
        startByte: valid.byte_range[0],
        endByte: valid.byte_range[1],
        sliceSha256_16: valid.slice_sha256_16,
      },
    });
  }

  const rev = valid.document_revision ?? valid.edition_id ?? fp16;
  if (valid.line_range) {
    return formatCitationId({
      scopeSlug: opts.scopeSlug,
      fp16,
      adapterId: opts.adapterId ?? 'text-v1',
      docKey,
      fragment: { kind: 'lines', rev, startLine: valid.line_range[0], endLine: valid.line_range[1] },
    });
  }
  if (valid.char_range) {
    return formatCitationId({
      scopeSlug: opts.scopeSlug,
      fp16,
      adapterId: opts.adapterId ?? 'text-v1',
      docKey,
      fragment: { kind: 'chars', rev, startChar: valid.char_range[0], endChar: valid.char_range[1] },
    });
  }
  return formatCitationId({
    scopeSlug: opts.scopeSlug,
    fp16,
    adapterId: opts.adapterId ?? 'image-v1',
    docKey,
    fragment: { kind: 'region', rev, region: valid.region },
  });
}
