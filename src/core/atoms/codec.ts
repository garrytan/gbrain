import { dataFrontmatter } from '../data-frontmatter.ts';
import type { RawQuery } from '../engine-sql/executor.ts';
import { findLiveAtomIdConflict, lockAtomIdInTx } from '../engine-sql/atoms-v2.ts';
import { frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { normalizeSlug } from '../utils.ts';
import { assertSafeLocatorString, asTimestampString, isValidCitationId, validateSourceLocator } from './locators.ts';
import {
  ATOM_KIND_SET,
  ATOM_MEDIUM_SET,
  ATOM_OWNER_SET,
  ATOM_RELATION_PREDICATE_SET,
  ATOM_SCHEMA_V1,
  ATOM_SCHEMA_V2,
  ATOM_USE_SLUG_RE,
  INTERPRETATION_STATUS_SET,
  RELATION_STATUS_SET,
  VERIFICATION_STATE_SET,
  invalidAtomFrontmatter,
  isAtomExtensionKey,
  isPlainObject,
  validateAtomRights,
  type AtomCorrection,
  type AtomInterpretation,
  type AtomKind,
  type AtomMedium,
  type AtomOwner,
  type AtomRelation,
  type AtomRelationPredicate,
  type AtomV2Document,
  type InterpretationStatus,
  type PublicationRights,
  type RelationStatus,
  type SourceLocatorV2,
  type VerificationState,
} from './schema.ts';

/** Returns the effective publication disposition (always fail-closed to `internal-only` when omitted). */
export function effectivePublicationRights(atom: Pick<AtomV2Document, 'rights'>): PublicationRights {
  return atom.rights?.publication ?? 'internal-only';
}

function parseInterpretations(raw: unknown): AtomInterpretation[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    invalidAtomFrontmatter('invalid_interpretation', 'Atom frontmatter "interpretations" must be an array.');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      invalidAtomFrontmatter('invalid_interpretation', `interpretations[${idx}] must be an object.`);
    }
    if (typeof item.text !== 'string' || item.text.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `interpretations[${idx}].text must be a non-empty string.`);
    }
    const status = item.status ?? 'proposed';
    if (typeof status !== 'string' || !INTERPRETATION_STATUS_SET.has(status)) {
      invalidAtomFrontmatter('invalid_interpretation', `Invalid interpretations[${idx}].status "${String(status)}".`);
    }
    const out: AtomInterpretation = { text: item.text, status: status as InterpretationStatus };
    for (const key of ['id', 'author', 'created_at', 'supersedes', 'correction_note'] as const) {
      const v = item[key];
      if (v === undefined || v === null) continue;
      if (key === 'created_at') {
        const ts = asTimestampString(v);
        if (ts === null) {
          invalidAtomFrontmatter('invalid_interpretation', `interpretations[${idx}].created_at must be a string or valid YAML timestamp.`);
        }
        out.created_at = ts;
        continue;
      }
      if (typeof v !== 'string') {
        invalidAtomFrontmatter('invalid_interpretation', `interpretations[${idx}].${key} must be a string.`);
      }
      out[key] = v;
    }
    return out;
  });
}

function parseCorrections(raw: unknown): AtomCorrection[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    invalidAtomFrontmatter('invalid_interpretation', 'Atom frontmatter "corrections" must be an array.');
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}] must be an object.`);
    }
    const at = asTimestampString(item.at);
    if (at === null || at.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].at must be a non-empty timestamp string.`);
    }
    if (typeof item.field !== 'string' || item.field.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].field must be a non-empty string.`);
    }
    if (typeof item.reason !== 'string' || item.reason.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].reason must be a non-empty string.`);
    }
    const out: AtomCorrection = { at, field: item.field, reason: item.reason };
    if (item.author !== undefined && item.author !== null) {
      if (typeof item.author !== 'string') {
        invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].author must be a string.`);
      }
      out.author = item.author;
    }
    if (item.supersedes !== undefined && item.supersedes !== null) {
      if (typeof item.supersedes !== 'string') {
        invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].supersedes must be a string.`);
      }
      out.supersedes = item.supersedes;
    }
    if (Object.prototype.hasOwnProperty.call(item, 'previous')) {
      out.previous = structuredClone(item.previous);
    }
    return out;
  });
}

function parseRelations(field: 'relations' | 'proposed_links', raw: unknown): AtomRelation[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    invalidAtomFrontmatter('invalid_relation', `Atom frontmatter "${field}" must be an array.`);
  }
  return raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      invalidAtomFrontmatter('invalid_relation', `${field}[${idx}] must be an object.`);
    }
    if (typeof item.predicate !== 'string' || !ATOM_RELATION_PREDICATE_SET.has(item.predicate)) {
      invalidAtomFrontmatter('invalid_relation', `Invalid ${field}[${idx}].predicate "${String(item.predicate)}".`);
    }
    if (typeof item.target !== 'string' || item.target.trim() === '') {
      invalidAtomFrontmatter('invalid_relation', `${field}[${idx}].target must be a non-empty string.`);
    }
    const status = item.status ?? 'proposed';
    if (typeof status !== 'string' || !RELATION_STATUS_SET.has(status)) {
      invalidAtomFrontmatter('invalid_relation', `Invalid ${field}[${idx}].status "${String(status)}".`);
    }
    const out: AtomRelation = {
      predicate: item.predicate as AtomRelationPredicate,
      target: item.target,
      status: status as RelationStatus,
    };
    for (const key of ['evidence_locator', 'reviewed_by', 'reviewed_at', 'note', 'extractor', 'proposed_at'] as const) {
      const v = item[key];
      if (v === undefined || v === null) continue;
      if (key === 'reviewed_at' || key === 'proposed_at') {
        const ts = asTimestampString(v);
        if (ts === null) {
          invalidAtomFrontmatter('invalid_relation', `${field}[${idx}].${key} must be a string or valid YAML timestamp.`);
        }
        out[key] = ts;
        continue;
      }
      if (typeof v !== 'string') {
        invalidAtomFrontmatter('invalid_relation', `${field}[${idx}].${key} must be a string.`);
      }
      if (key === 'evidence_locator') {
        assertSafeLocatorString(`${field}[${idx}].evidence_locator`, v);
        const trimmed = v.trim();
        if (trimmed.startsWith('cit:v1:') && !isValidCitationId(trimmed)) {
          invalidAtomFrontmatter('invalid_locator', `${field}[${idx}].evidence_locator is not a valid cit:v1: URI.`);
        }
      }
      out[key] = v;
    }
    if (item.confidence !== undefined && item.confidence !== null) {
      if (typeof item.confidence !== 'number' || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
        invalidAtomFrontmatter('invalid_relation', `${field}[${idx}].confidence must be a finite number in [0, 1].`);
      }
      out.confidence = item.confidence;
    }
    return out;
  });
}

function parseUses(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    invalidAtomFrontmatter('invalid_use', 'Atom frontmatter "uses" must be an array of lowercase slug strings.');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== 'string' || !ATOM_USE_SLUG_RE.test(val)) {
      invalidAtomFrontmatter(
        'invalid_use',
        `Invalid uses[${i}] "${String(val)}"; expected a lowercase slug matching /^[a-z0-9][a-z0-9_-]{0,63}$/.`,
      );
    }
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function tryLegacyV1<T>(strict: boolean, fn: () => T): T | undefined {
  if (strict) return fn();
  try {
    return fn();
  } catch {
    return undefined;
  }
}

const V2_SOURCE_KEYS = ['medium', 'asset_page_slug', 'citation_id', 'range_ms', 'line_range', 'char_range', 'byte_range', 'region', 'edition_id', 'fingerprint'] as const;

function isStructuredSourcesArray(raw: unknown): raw is Record<string, unknown>[] {
  return Array.isArray(raw)
    && raw.length > 0
    && raw.every(item => isPlainObject(item) && V2_SOURCE_KEYS.some(key => Object.prototype.hasOwnProperty.call(item, key)));
}

/**
 * Parses and validates atom frontmatter additively.
 *
 * - Nested `rights.visibility` / `rights.readable_by` are ALWAYS rejected fail-closed (`invalid_atom_frontmatter`, exit 2).
 * - Records declaring `schema: atom/v2` validate every v2 field strictly.
 * - Legacy `atom/v1` records default `schema` to `"atom/v1"`, preserve `atom_type` without
 *   inferring an evidentiary `kind`, tolerate legacy overlapping field types (numeric `id`,
 *   string `sources`, custom `kind`/`verification`), and still validate structured `SourceLocatorV2[]`
 *   arrays, `atom_id`, `atom_owner`, and `rights`.
 * - Unknown `x_*` extension namespace keys are collected and round-tripped verbatim.
 */
export function parseAtomFrontmatter(raw: Record<string, unknown>): AtomV2Document {
  if (!isPlainObject(raw)) {
    invalidAtomFrontmatter('invalid_schema', 'Atom frontmatter must be a mapping object.');
  }

  const rawSchema = raw.schema;
  let schema: AtomV2Document['schema'] = ATOM_SCHEMA_V1;
  if (rawSchema !== undefined && rawSchema !== null) {
    if (rawSchema !== ATOM_SCHEMA_V1 && rawSchema !== ATOM_SCHEMA_V2) {
      invalidAtomFrontmatter('invalid_schema', `Unsupported atom schema "${String(rawSchema)}"; expected "atom/v1" or "atom/v2".`);
    }
    schema = rawSchema;
  }
  const strict = schema === ATOM_SCHEMA_V2;

  let atom_id: string | undefined;
  if (raw.atom_id !== undefined && raw.atom_id !== null) {
    if (typeof raw.atom_id !== 'string' || raw.atom_id.trim() === '') {
      invalidAtomFrontmatter('invalid_schema', 'Atom "atom_id" must be a non-empty string.');
    }
    atom_id = raw.atom_id.trim();
  } else if (strict && raw.id !== undefined && raw.id !== null) {
    if (typeof raw.id === 'string' && raw.id.trim() !== '') {
      atom_id = raw.id.trim();
    } else {
      invalidAtomFrontmatter('invalid_schema', 'Atom "atom_id" / "id" must be a non-empty string.');
    }
  }

  let atom_owner: AtomOwner | undefined;
  if (raw.atom_owner !== undefined && raw.atom_owner !== null) {
    if (typeof raw.atom_owner !== 'string') {
      invalidAtomFrontmatter('invalid_schema', `Invalid atom_owner "${String(raw.atom_owner)}"; expected "extractor".`);
    }
    const normalizedOwner = raw.atom_owner.trim().toLowerCase();
    if (normalizedOwner === 'curated') {
      invalidAtomFrontmatter(
        'invalid_schema',
        'atom_owner "curated" is not yet supported on writes because curated-atom extraction protection ships in a later release; omit atom_owner or use "extractor".',
      );
    }
    if (!ATOM_OWNER_SET.has(normalizedOwner)) {
      invalidAtomFrontmatter('invalid_schema', `Invalid atom_owner "${String(raw.atom_owner)}"; expected "extractor".`);
    }
    atom_owner = normalizedOwner as AtomOwner;
  }

  const atom_type = typeof raw.atom_type === 'string' && raw.atom_type.trim() !== '' ? raw.atom_type : undefined;

  let kind: AtomKind | undefined;
  if (raw.kind !== undefined && raw.kind !== null) {
    if (typeof raw.kind === 'string' && ATOM_KIND_SET.has(raw.kind)) {
      kind = raw.kind as AtomKind;
    } else if (strict) {
      invalidAtomFrontmatter('invalid_kind', `Invalid atom kind "${String(raw.kind)}".`);
    }
  }

  let medium: AtomMedium | undefined;
  if (raw.medium !== undefined && raw.medium !== null) {
    if (typeof raw.medium === 'string' && ATOM_MEDIUM_SET.has(raw.medium)) {
      medium = raw.medium as AtomMedium;
    } else if (strict) {
      invalidAtomFrontmatter('invalid_medium', `Invalid atom medium "${String(raw.medium)}".`);
    }
  }

  const uses = tryLegacyV1(strict, () => parseUses(raw.uses));

  let observation: string | undefined;
  if (raw.observation !== undefined && raw.observation !== null) {
    if (typeof raw.observation === 'string') {
      observation = raw.observation;
    } else if (strict) {
      invalidAtomFrontmatter('invalid_schema', 'Atom "observation" must be a string.');
    }
  }

  let sources: SourceLocatorV2[] | undefined;
  if (raw.sources !== undefined && raw.sources !== null) {
    if (strict) {
      if (!Array.isArray(raw.sources)) {
        invalidAtomFrontmatter('invalid_locator', 'Atom "sources" must be an array of SourceLocatorV2 objects.');
      }
      sources = raw.sources.map(validateSourceLocator);
    } else if (isStructuredSourcesArray(raw.sources)) {
      sources = raw.sources.map(validateSourceLocator);
    } else if (Array.isArray(raw.sources) && raw.sources.length === 0) {
      sources = [];
    }
  }

  const interpretations = tryLegacyV1(strict, () => parseInterpretations(raw.interpretations));
  const corrections = tryLegacyV1(strict, () => parseCorrections(raw.corrections));
  const rights = validateAtomRights(raw.rights, strict);
  const relations = tryLegacyV1(strict, () => parseRelations('relations', raw.relations));
  const proposed_links = tryLegacyV1(strict, () => parseRelations('proposed_links', raw.proposed_links));

  let verification: VerificationState | undefined;
  if (raw.verification !== undefined && raw.verification !== null) {
    if (typeof raw.verification === 'string' && VERIFICATION_STATE_SET.has(raw.verification)) {
      verification = raw.verification as VerificationState;
    } else if (strict) {
      invalidAtomFrontmatter('invalid_schema', `Invalid atom verification "${String(raw.verification)}".`);
    }
  }

  let superseded_by: string | undefined;
  if (raw.superseded_by !== undefined && raw.superseded_by !== null) {
    if (typeof raw.superseded_by === 'string' && raw.superseded_by.trim() !== '') {
      superseded_by = raw.superseded_by;
    } else if (strict) {
      invalidAtomFrontmatter('invalid_schema', 'Atom "superseded_by" must be a non-empty string.');
    }
  }

  const extensions: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isAtomExtensionKey(k)) {
      extensions[k] = structuredClone(v);
    }
  }

  const doc: AtomV2Document = {
    schema,
    locator_status: sources && sources.length > 0 ? 'located' : 'unlocated',
    extensions,
  };
  if (atom_id !== undefined) doc.atom_id = atom_id;
  if (atom_owner !== undefined) doc.atom_owner = atom_owner;
  if (atom_type !== undefined) doc.atom_type = atom_type;
  if (kind !== undefined) doc.kind = kind;
  if (medium !== undefined) doc.medium = medium;
  if (uses !== undefined) doc.uses = uses;
  if (observation !== undefined) doc.observation = observation;
  if (sources !== undefined) doc.sources = sources;
  if (interpretations !== undefined) doc.interpretations = interpretations;
  if (corrections !== undefined) doc.corrections = corrections;
  if (rights !== undefined) doc.rights = rights;
  if (relations !== undefined) doc.relations = relations;
  if (proposed_links !== undefined) doc.proposed_links = proposed_links;
  if (verification !== undefined) doc.verification = verification;
  if (superseded_by !== undefined) doc.superseded_by = superseded_by;
  return doc;
}

/**
 * Mirrors canonicalized `sources[].asset_page_slug` (`normalizeSlug(s.trim())`) into
 * `frontmatter.derived_from` using exact stored-slug membership (stripping trailing `.md`
 * to match SQL lineage lookups), so GBrain origin-lineage ACL checks hide atoms automatically
 * whenever any backing source asset is private, revoked, or narrowed. Never fabricates
 * `frontmatter.source_slug` (which marks single-origin extractor ownership for `repair stale-atoms`).
 */
export function syncAtomOriginLineage(
  frontmatter: Record<string, unknown>,
  atom: Pick<AtomV2Document, 'sources'>,
): boolean {
  const assetSlugs = [...new Set(
    (atom.sources ?? [])
      .map(s => (typeof s.asset_page_slug === 'string' ? normalizeSlug(s.asset_page_slug.trim()).replace(/\.md$/i, '') : ''))
      .filter(s => s !== ''),
  )];
  if (assetSlugs.length === 0) return false;

  let changed = false;
  const existingDerived = frontmatter.derived_from;
  const rawList: unknown[] = typeof existingDerived === 'string'
    ? (existingDerived.trim() !== '' ? [existingDerived.trim()] : [])
    : Array.isArray(existingDerived)
      ? existingDerived.flatMap(item => {
          if (typeof item === 'string') return item.trim() !== '' ? [item.trim()] : [];
          return item === null || item === undefined ? [] : [item];
        })
      : (typeof existingDerived === 'number' && Number.isFinite(existingDerived) ? [existingDerived] : []);
  const exactPresent = new Set<string>();
  for (const item of rawList) {
    if (typeof item === 'string') exactPresent.add(item.replace(/\.md$/i, ''));
    else if (typeof item === 'number' && Number.isFinite(item)) exactPresent.add(String(item));
  }
  const merged: unknown[] = [...rawList];
  for (const slug of assetSlugs) {
    if (!exactPresent.has(slug)) {
      exactPresent.add(slug);
      merged.push(slug);
      changed = true;
    }
  }
  const droppedEmpty = (typeof existingDerived === 'string' && existingDerived.trim() === '')
    || (Array.isArray(existingDerived) && existingDerived.length !== rawList.length);
  if (changed || droppedEmpty || !Object.prototype.hasOwnProperty.call(frontmatter, 'derived_from')) {
    frontmatter.derived_from = merged;
    changed = true;
  }

  return changed;
}

/**
 * Serializes an `AtomV2Document` back into a frontmatter object additively, preserving all
 * legacy and unknown fields from `existingRaw` and mirroring `sources[].asset_page_slug`
 * into `derived_from` / `source_slug`.
 */
export function serializeAtomFrontmatter(
  atom: AtomV2Document,
  existingRaw: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(existingRaw);

  if (atom.schema === ATOM_SCHEMA_V2 || Object.prototype.hasOwnProperty.call(existingRaw, 'schema')) {
    out.schema = atom.schema;
  }
  if (atom.atom_id !== undefined) out.atom_id = atom.atom_id;
  if (atom.atom_owner !== undefined) out.atom_owner = atom.atom_owner;
  if (atom.atom_type !== undefined) out.atom_type = atom.atom_type;
  if (atom.kind !== undefined) out.kind = atom.kind;
  if (atom.medium !== undefined) out.medium = atom.medium;
  if (atom.uses !== undefined) out.uses = structuredClone(atom.uses);
  if (atom.observation !== undefined) out.observation = atom.observation;
  const mergeArray = <T extends object>(items: readonly T[], prev: unknown): Record<string, unknown>[] =>
    items.map((item, idx) => {
      const prevEntry = Array.isArray(prev) && isPlainObject(prev[idx]) ? structuredClone(prev[idx]) : {};
      return { ...prevEntry, ...structuredClone(item) };
    });
  if (atom.sources !== undefined) out.sources = mergeArray(atom.sources, existingRaw.sources);
  if (atom.interpretations !== undefined) out.interpretations = mergeArray(atom.interpretations, existingRaw.interpretations);
  if (atom.corrections !== undefined) out.corrections = mergeArray(atom.corrections, existingRaw.corrections);
  if (atom.rights !== undefined) {
    validateAtomRights(atom.rights);
    const prevRights = isPlainObject(existingRaw.rights) ? structuredClone(existingRaw.rights) : {};
    delete prevRights.visibility;
    delete prevRights.readable_by;
    out.rights = { ...prevRights, publication: atom.rights.publication };
  }
  if (atom.relations !== undefined) out.relations = mergeArray(atom.relations, existingRaw.relations);
  if (atom.proposed_links !== undefined) out.proposed_links = mergeArray(atom.proposed_links, existingRaw.proposed_links);
  if (atom.verification !== undefined) out.verification = atom.verification;
  if (atom.superseded_by !== undefined) out.superseded_by = atom.superseded_by;

  for (const [k, v] of Object.entries(atom.extensions)) {
    if (isAtomExtensionKey(k)) {
      out[k] = structuredClone(v);
    }
  }

  syncAtomOriginLineage(out, atom);
  return out;
}

export interface ParsedAtomMarkdown {
  atom: AtomV2Document;
  rawFrontmatter: Record<string, unknown>;
  body: string;
}

export function parseAtomMarkdown(content: string): ParsedAtomMarkdown {
  const offset = frontmatterBodyOffset(content);
  if (offset === 0 && /^---\r?(?:\n|$)/.test(content)) {
    invalidAtomFrontmatter('invalid_schema', 'Unclosed YAML frontmatter block in atom markdown.');
  }
  const head = parseMarkdownHead(content, { validate: true });
  const fatalYaml = head.errors?.find(e => e.code === 'YAML_PARSE' && !e.recoverable);
  if (fatalYaml) {
    invalidAtomFrontmatter('invalid_schema', `Invalid YAML frontmatter in atom markdown: ${fatalYaml.message}`);
  }
  const rawFrontmatter = isPlainObject(head.frontmatter) ? head.frontmatter : {};
  const atom = parseAtomFrontmatter(rawFrontmatter);
  const body = offset > 0 ? content.slice(offset) : content;
  return { atom, rawFrontmatter, body };
}

export function serializeAtomMarkdown(parsed: ParsedAtomMarkdown): string {
  const merged = serializeAtomFrontmatter(parsed.atom, parsed.rawFrontmatter);
  return dataFrontmatter.stringify(parsed.body, merged);
}

export interface AtomIdConflictOptions {
  /** Acquire a transaction-scoped advisory lock on (sourceId, atomId) before checking. */
  lockInTx?: boolean;
  /** Whether the caller is an untrusted remote caller (defaults to false when disclosable is absent). */
  remote?: boolean;
  /** Authoritative slug-disclosure predicate (e.g. `slugDisclosable(tx, authority, conflictSlug)`). */
  disclosable?: (conflictSlug: string) => Promise<boolean>;
  /** Additional slugs belonging to the same moving page (e.g. rename source before updateSlug). */
  excludeSlugs?: readonly string[];
}



/**
 * Guards against assigning an `atom_id` already held by another live atom page in the same source.
 * Soft-deleted tombstones and updates to `currentSlug` itself are allowed.
 * Never discloses private, restricted, or out-of-fence slugs to callers that cannot read them.
 */
export async function assertNoLiveAtomIdConflict(
  exec: RawQuery,
  sourceId: string,
  atomId: string,
  currentSlug: string,
  opts: AtomIdConflictOptions = {},
): Promise<void> {
  const canonicalId = atomId.trim();
  if (!canonicalId) return;
  if (opts.lockInTx) {
    await lockAtomIdInTx(exec, sourceId, canonicalId);
  }
  const conflictSlug = await findLiveAtomIdConflict(exec, sourceId, canonicalId, currentSlug, opts.excludeSlugs);
  if (!conflictSlug) return;
  const canDisclose = opts.disclosable
    ? await opts.disclosable(conflictSlug)
    : opts.remote !== true;
  if (canDisclose) {
    throw opError(
      'atom_id_conflict',
      `atom_id "${canonicalId}" is already owned by live atom page "${conflictSlug}" in source "${sourceId}".`,
      'Update the existing atom page that owns that atom_id instead, or choose a distinct atom_id for a new atom.',
    );
  }
  throw opError(
    'atom_id_conflict',
    `atom_id "${canonicalId}" is already in use by another live atom in source "${sourceId}".`,
    'Choose a distinct atom_id for this atom, or ask the brain owner to reconcile the existing atom.',
  );
}

/**
 * Synchronous parsed-frontmatter admission called AFTER structural YAML validation (`classifyImportHold`)
 * and stored-type alignment (`alignWithStored`), BEFORE `contentHash` and markdown/DB serialization.
 * Validates `atom/v2` fields, rejects nested ACLs fail-closed, trims `atom_id` in place, and mirrors
 * canonicalized `sources[].asset_page_slug` into `derived_from` / `source_slug`.
 */
export function admitAtomFrontmatter(
  parsed: { type?: unknown; frontmatter: Record<string, unknown> },
): AtomV2Document | null {
  const isAtom = parsed.type === 'atom' || parsed.frontmatter.schema === ATOM_SCHEMA_V2;
  if (!isAtom) return null;
  if (parsed.frontmatter.schema === ATOM_SCHEMA_V2 && parsed.type !== 'atom') {
    invalidAtomFrontmatter('invalid_schema', `Pages declaring schema "atom/v2" must have type "atom" (resolved type was "${String(parsed.type ?? 'unknown')}"); set type: atom or place under atoms/.`);
  }
  const atom = parseAtomFrontmatter(parsed.frontmatter);
  if (atom.atom_id && typeof parsed.frontmatter.atom_id === 'string' && parsed.frontmatter.atom_id !== atom.atom_id) {
    parsed.frontmatter.atom_id = atom.atom_id;
  }
  if (atom.sources && atom.sources.length > 0) {
    syncAtomOriginLineage(parsed.frontmatter, atom);
  }
  return atom;
}

/** Read-only screen check for import-screen.ts (never mutates parsed.frontmatter). */
export function validateAtomFrontmatterForScreen(
  parsed: { type?: unknown; typeExplicit?: boolean; frontmatter: Record<string, unknown> },
  opts?: { allowImplicitTypeUpdate?: boolean },
): AtomV2Document | null {
  const isAtom = parsed.type === 'atom' || parsed.frontmatter.schema === ATOM_SCHEMA_V2;
  if (!isAtom) return null;
  const deferImplicitType = opts?.allowImplicitTypeUpdate === true && parsed.typeExplicit !== true;
  if (parsed.frontmatter.schema === ATOM_SCHEMA_V2 && parsed.type !== 'atom' && !deferImplicitType) {
    invalidAtomFrontmatter('invalid_schema', `Pages declaring schema "atom/v2" must have type "atom" (resolved type was "${String(parsed.type ?? 'unknown')}"); set type: atom or place under atoms/.`);
  }
  return parseAtomFrontmatter(parsed.frontmatter);
}

/**
 * Returns a copy of `parsed.frontmatter` with deterministic atom lineage mirroring applied
 * when `effectiveType` is `atom` (or `schema: atom/v2`), for file-vs-DB snapshot comparisons
 * and purge-tombstone hash lookups. Returns the original frontmatter if validation fails.
 */
export function normalizeAtomFrontmatterForComparison(
  parsed: { type?: unknown; frontmatter: Record<string, unknown> },
  effectiveType?: string,
): Record<string, unknown> {
  const type = effectiveType ?? parsed.type;
  if (type !== 'atom' && parsed.frontmatter.schema !== ATOM_SCHEMA_V2) return parsed.frontmatter;
  try {
    const copy = structuredClone(parsed.frontmatter);
    const atom = parseAtomFrontmatter(copy);
    if (atom.atom_id && typeof copy.atom_id === 'string' && copy.atom_id !== atom.atom_id) {
      copy.atom_id = atom.atom_id;
    }
    if (atom.sources && atom.sources.length > 0) {
      syncAtomOriginLineage(copy, atom);
    }
    return copy;
  } catch {
    return parsed.frontmatter;
  }
}

/**
 * Validates stored frontmatter before an unread segmented or guest restore clears `deleted_at`.
 * Refuses fail-closed if the stored atom violates v2/ACL rules or lacks mirrored `derived_from`
 * lineage that an unread/guest restore cannot rewrite.
 */
export function assertStoredAtomRestorable(type: unknown, frontmatter: unknown): void {
  const fm = isPlainObject(frontmatter) ? frontmatter : null;
  if (type !== 'atom' && fm?.schema !== ATOM_SCHEMA_V2) return;
  const copy = structuredClone(fm ?? {});
  const atom = validateAtomFrontmatterForScreen({ type, frontmatter: copy });
  if (atom?.sources && atom.sources.length > 0 && syncAtomOriginLineage(copy, atom)) {
    invalidAtomFrontmatter(
      'invalid_schema',
      'Stored atom frontmatter is missing canonical derived_from lineage for sources[].asset_page_slug and cannot be restored without rewriting frontmatter.',
    );
  }
}

/** Extracts canonical `atom_id` from an atom page's frontmatter (explicit `atom_id`, or `id` only on `schema: atom/v2`). */
export function extractAtomIdFromFrontmatter(frontmatter: unknown): string | null {
  if (!isPlainObject(frontmatter)) return null;
  if (typeof frontmatter.atom_id === 'string' && frontmatter.atom_id.trim() !== '') {
    return frontmatter.atom_id.trim();
  }
  if (frontmatter.schema === ATOM_SCHEMA_V2 && typeof frontmatter.id === 'string' && frontmatter.id.trim() !== '') {
    return frontmatter.id.trim();
  }
  return null;
}

/** Transactional conflict check for restore/streamed paths given already-parsed atom frontmatter. */
export async function assertAtomFrontmatterIdAvailable(
  tx: RawQuery,
  sourceId: string,
  slug: string,
  type: unknown,
  frontmatter: unknown,
  opts: AtomIdConflictOptions = {},
): Promise<void> {
  const fm = isPlainObject(frontmatter) ? frontmatter : null;
  if (type !== 'atom' && fm?.schema !== ATOM_SCHEMA_V2) return;
  const atomId = extractAtomIdFromFrontmatter(fm);
  if (!atomId) return;
  await assertNoLiveAtomIdConflict(tx, sourceId, atomId, slug, { lockInTx: true, ...opts });
}

function extractDeclaredBatchAtomId(slug: string, content: string): string | null {
  if (frontmatterBodyOffset(content) === 0) return null;
  const head = parseMarkdownHead(content);
  const raw = isPlainObject(head.frontmatter) ? head.frontmatter : null;
  if (!raw) return null;
  const declaredType = typeof raw.type === 'string' ? raw.type.trim() : undefined;
  const normSlug = normalizeSlug(slug);
  const isAtom = declaredType === 'atom'
    || raw.schema === ATOM_SCHEMA_V2
    || (declaredType === undefined && normSlug.startsWith('atoms/'));
  if (!isAtom) return null;
  return extractAtomIdFromFrontmatter(raw);
}

/**
 * Refuses distinct pages in the same `put_pages` batch that declare the same `atom_id`,
 * preventing intra-batch duplicate live `atom_id` admissions before `admitBatch`.
 */
export function refuseBatchAtomIdConflicts(
  pages: ReadonlyArray<{ slug: string; content: string }>,
  repeats: { repeatOf: ReadonlyArray<number | undefined>; refusals: Map<number, OperationError> },
): void {
  const byAtomId = new Map<string, number[]>();
  for (let i = 0; i < pages.length; i++) {
    if (repeats.repeatOf[i] !== undefined || repeats.refusals.has(i)) continue;
    const atomId = extractDeclaredBatchAtomId(pages[i]!.slug, pages[i]!.content);
    if (!atomId) continue;
    byAtomId.set(atomId, [...(byAtomId.get(atomId) ?? []), i]);
  }
  for (const [atomId, indexes] of byAtomId.entries()) {
    if (indexes.length < 2) continue;
    for (const index of indexes) {
      const others = indexes.filter(other => other !== index).map(other => `pages[${other}]`).join(', ');
      repeats.refusals.set(index, opError(
        'atom_id_conflict',
        `atom_id "${atomId}" is declared by both pages[${index}] and ${others} in this batch; none of them was written.`,
        'Assign a distinct atom_id to each distinct atom page, then resubmit only the refused pages with a new request_id.',
      ));
    }
  }
}

