import { opError } from '../ops/contract.ts';
import { ATOM_TYPES } from '../cycle/extract-atoms-schema.ts';

export const ATOM_SCHEMA_V1 = 'atom/v1' as const;
export const ATOM_SCHEMA_V2 = 'atom/v2' as const;
export type AtomSchemaVersion = typeof ATOM_SCHEMA_V1 | typeof ATOM_SCHEMA_V2;

export const ATOM_OWNERS = ['extractor', 'curated'] as const;
export type AtomOwner = (typeof ATOM_OWNERS)[number];

/** Primary epistemic kind — independent of legacy editorial `atom_type` labels. */
export const ATOM_KINDS = [
  'observation',
  'claim',
  'evidence',
  'principle',
  'mechanism',
  'decision',
  'prediction',
  'counterexample',
  'question',
  'analogy',
  'experience',
  'technique',
] as const;
export type AtomKind = (typeof ATOM_KINDS)[number];

/** Source medium taxonomy independent of kind and downstream uses. */
export const ATOM_MEDIA = [
  'text_passage',
  'spoken_quote',
  'meeting_exchange',
  'photograph',
  'diagram',
  'chart',
  'code',
  'historical_document',
  'audio_excerpt',
  'video_shot',
  'video_scene',
] as const;
export type AtomMedium = (typeof ATOM_MEDIA)[number];

/** Canonical built-in reuse intentions; open to lowercase slug uses (e.g. `founder-education`). */
export const ATOM_DEFAULT_USES = [
  'teaching',
  'argument',
  'challenge',
  'investment_research',
  'essay',
  'video',
  'meeting_prep',
  'hypothesis',
  'historical_precedent',
  'creative_treatment',
] as const;
export type AtomDefaultUse = (typeof ATOM_DEFAULT_USES)[number];

/** Evidence channel separation — visual observations remain distinct from narrated audio/captions. */
export const EVIDENCE_CHANNELS = [
  'caption',
  'audio',
  'ocr',
  'visual',
  'text',
  'image',
] as const;
export type EvidenceChannel = (typeof EVIDENCE_CHANNELS)[number];

/** Explicit provenance for timed text so auto-captions and translations are never mistaken for verbatim scripts. */
export const CAPTION_PROVENANCE = [
  'verbatim',
  'asr',
  'auto_caption',
  'translation',
  'unknown',
] as const;
export type CaptionProvenance = (typeof CAPTION_PROVENANCE)[number];

export const VERIFICATION_STATES = [
  'unverified',
  'proposed',
  'reviewed',
  'stale',
  'retracted',
] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];

/**
 * Publication disposition strictly additive to top-level `visibility` and `readable_by`.
 * Missing publication rights fail closed to `internal-only`.
 */
export const PUBLICATION_RIGHTS = [
  'internal-only',
  'review-required',
  'publishable',
] as const;
export type PublicationRights = (typeof PUBLICATION_RIGHTS)[number];

export const ATOM_RELATION_PREDICATES = [
  'supports',
  'contradicts',
  'illustrates',
  'explains',
  'precedes',
  'influenced',
  'analogous_to',
  'predicted_by',
  'refines',
  'derived_from',
  'used_in',
] as const;
export type AtomRelationPredicate = (typeof ATOM_RELATION_PREDICATES)[number];

/** Explicit inverse labels for bidirectional graph traversal and inspection. */
export const ATOM_RELATION_INVERSES: Readonly<Record<AtomRelationPredicate, string>> = {
  supports: 'supported_by',
  contradicts: 'contradicted_by',
  illustrates: 'illustrated_by',
  explains: 'explained_by',
  precedes: 'follows',
  influenced: 'influenced_by',
  analogous_to: 'analogous_to',
  predicted_by: 'predicts',
  refines: 'refined_by',
  derived_from: 'derives',
  used_in: 'uses_atom',
};

export const RELATION_STATUSES = ['proposed', 'reviewed', 'rejected'] as const;
export type RelationStatus = (typeof RELATION_STATUSES)[number];

export const INTERPRETATION_STATUSES = ['proposed', 'reviewed', 'superseded', 'retracted'] as const;
export type InterpretationStatus = (typeof INTERPRETATION_STATUSES)[number];

export const LEGACY_ATOM_TYPE_SET: ReadonlySet<string> = new Set(ATOM_TYPES);
export const ATOM_KIND_SET: ReadonlySet<string> = new Set(ATOM_KINDS);
export const ATOM_MEDIUM_SET: ReadonlySet<string> = new Set(ATOM_MEDIA);
export const ATOM_OWNER_SET: ReadonlySet<string> = new Set(ATOM_OWNERS);
export const EVIDENCE_CHANNEL_SET: ReadonlySet<string> = new Set(EVIDENCE_CHANNELS);
export const CAPTION_PROVENANCE_SET: ReadonlySet<string> = new Set(CAPTION_PROVENANCE);
export const VERIFICATION_STATE_SET: ReadonlySet<string> = new Set(VERIFICATION_STATES);
export const PUBLICATION_RIGHTS_SET: ReadonlySet<string> = new Set(PUBLICATION_RIGHTS);
export const ATOM_RELATION_PREDICATE_SET: ReadonlySet<string> = new Set(ATOM_RELATION_PREDICATES);
export const RELATION_STATUS_SET: ReadonlySet<string> = new Set(RELATION_STATUSES);
export const INTERPRETATION_STATUS_SET: ReadonlySet<string> = new Set(INTERPRETATION_STATUSES);

/** Strict publication rank (higher = more restrictive) for monotonic preservation. */
export const PUBLICATION_RIGHTS_RANK: Readonly<Record<PublicationRights, number>> = {
  publishable: 0,
  'review-required': 1,
  'internal-only': 2,
};

export const ATOM_USE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ATOM_EXTENSION_KEY_RE = /^x_[a-z0-9_]+$/i;

export interface ImageRegionV2 {
  x: number;
  y: number;
  w: number;
  h: number;
  unit?: 'px' | 'norm';
}

export interface SourceLocatorV2 {
  medium: AtomMedium;
  /** Anchor slug of the ACL-bearing `pages` row (`media_asset`, note, etc.). */
  asset_page_slug?: string;
  /** Optional pre-rendered canonical `cit:v1:` URI for this locator. */
  citation_id?: string;
  /** Durable external or internal asset identifier (never an OS path or signed URL). */
  source_id?: string;
  edition_id?: string;
  /** Content digest (e.g. full-file SHA-256 hex) pinning the exact edition or revision. */
  fingerprint?: string;
  document_revision?: string;
  /** Integer milliseconds `[start_ms, end_ms)` relative to the specified edition. */
  range_ms?: [number, number];
  /** Optional known edition duration in integer ms for upper-bound validation. */
  duration_ms?: number;
  timebase?: string;
  reel_offset_ms?: number;
  /** 1-based inclusive text line span `[start_line, end_line]`. */
  line_range?: [number, number];
  /** 0-based half-open character span `[start_char, end_char)`. */
  char_range?: [number, number];
  /** 0-based half-open byte span `[start_byte, end_byte)`. */
  byte_range?: [number, number];
  slice_sha256_16?: string;
  region?: ImageRegionV2;
  channel?: EvidenceChannel;
  caption_provenance?: CaptionProvenance;
  /** Explicit archival origin; `"unknown"` stays `"unknown"` and is never invented. */
  archival_origin?: string;
  speaker?: string;
  verbatim_quote?: string;
  machine_description?: string;
  extractor_name?: string;
  extractor_version?: string;
  confidence?: number;
  timing_uncertainty_ms?: number;
  language?: string;
  keyframe_ref?: string;
  verification?: VerificationState;
  reviewer?: string;
  reviewed_at?: string;
}

export interface AtomInterpretation {
  id?: string;
  text: string;
  author?: string;
  status: InterpretationStatus;
  created_at?: string;
  supersedes?: string;
  correction_note?: string;
}

export interface AtomCorrection {
  at: string;
  author?: string;
  field: string;
  reason: string;
  previous?: unknown;
  supersedes?: string;
}

export interface AtomRights {
  publication: PublicationRights;
}

export interface AtomRelation {
  predicate: AtomRelationPredicate;
  target: string;
  status: RelationStatus;
  evidence_locator?: string;
  reviewed_by?: string;
  reviewed_at?: string;
  note?: string;
  confidence?: number;
  extractor?: string;
  proposed_at?: string;
}

export type LocatorStatus = 'located' | 'unlocated';

export interface AtomV2Document {
  schema: AtomSchemaVersion;
  /** Canonical stable identifier (normalized from `atom_id` or fixture `id`). */
  atom_id?: string;
  atom_owner?: AtomOwner;
  /** Legacy editorial classification preserved verbatim without inferring `kind`. */
  atom_type?: string;
  kind?: AtomKind;
  medium?: AtomMedium;
  uses?: string[];
  observation?: string;
  sources?: SourceLocatorV2[];
  locator_status: LocatorStatus;
  interpretations?: AtomInterpretation[];
  corrections?: AtomCorrection[];
  rights?: AtomRights;
  relations?: AtomRelation[];
  proposed_links?: AtomRelation[];
  verification?: VerificationState;
  superseded_by?: string;
  /** Preserved `x_*` extension namespace keys. */
  extensions: Record<string, unknown>;
}

export type InvalidAtomFrontmatterReason =
  | 'nested_acl_forbidden'
  | 'invalid_schema'
  | 'invalid_kind'
  | 'invalid_medium'
  | 'invalid_use'
  | 'invalid_locator'
  | 'invalid_range'
  | 'invalid_rights'
  | 'invalid_interpretation'
  | 'invalid_relation'
  | 'unsafe_locator_uri';

export function invalidAtomFrontmatter(reason: InvalidAtomFrontmatterReason, message: string): never {
  throw opError(
    'invalid_atom_frontmatter',
    message,
    'Fix the named atom frontmatter field (keep read access on top-level visibility and readable_by, use integer [start_ms, end_ms) ranges, and set rights.publication to internal-only, review-required, or publishable) and retry.',
    { reason },
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isAtomExtensionKey(key: string): boolean {
  return ATOM_EXTENSION_KEY_RE.test(key);
}

export function stricterPublicationRights(a: PublicationRights, b: PublicationRights): PublicationRights {
  return PUBLICATION_RIGHTS_RANK[a] >= PUBLICATION_RIGHTS_RANK[b] ? a : b;
}

export function validateAtomRights(raw: unknown, strict = true): AtomRights | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    if (!strict) return undefined;
    invalidAtomFrontmatter('invalid_rights', 'Atom frontmatter rights must be an object with a publication field.');
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'visibility') || Object.prototype.hasOwnProperty.call(raw, 'readable_by')) {
    invalidAtomFrontmatter(
      'nested_acl_forbidden',
      'Nested rights.visibility and rights.readable_by are forbidden; use top-level visibility ("private" | "world") and top-level readable_by for read access control.',
    );
  }
  const pub = raw.publication;
  if (pub === undefined || pub === null) {
    return strict ? { publication: 'internal-only' } : undefined;
  }
  if (typeof pub !== 'string' || !PUBLICATION_RIGHTS_SET.has(pub)) {
    if (!strict) return undefined;
    invalidAtomFrontmatter(
      'invalid_rights',
      `Invalid rights.publication "${String(pub)}"; expected one of: ${PUBLICATION_RIGHTS.join(', ')}.`,
    );
  }
  return { publication: pub as PublicationRights };
}
