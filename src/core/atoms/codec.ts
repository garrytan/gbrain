import { dataFrontmatter } from '../data-frontmatter.ts';
import type { RawQuery } from '../engine-sql/executor.ts';
import { findLiveAtomIdConflict } from '../engine-sql/atoms-v2.ts';
import { frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { validateSourceLocator } from './locators.ts';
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
    if (typeof item.at !== 'string' || item.at.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].at must be a non-empty timestamp string.`);
    }
    if (typeof item.field !== 'string' || item.field.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].field must be a non-empty string.`);
    }
    if (typeof item.reason !== 'string' || item.reason.trim() === '') {
      invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].reason must be a non-empty string.`);
    }
    const out: AtomCorrection = { at: item.at, field: item.field, reason: item.reason };
    if (item.author !== undefined && item.author !== null) {
      if (typeof item.author !== 'string') invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].author must be a string.`);
      out.author = item.author;
    }
    if (item.supersedes !== undefined && item.supersedes !== null) {
      if (typeof item.supersedes !== 'string') invalidAtomFrontmatter('invalid_interpretation', `corrections[${idx}].supersedes must be a string.`);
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
      if (typeof v !== 'string') {
        invalidAtomFrontmatter('invalid_relation', `${field}[${idx}].${key} must be a string.`);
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

/**
 * Parses and validates atom frontmatter additively.
 *
 * - Legacy `atom/v1` records default `schema` to `"atom/v1"`, preserve `atom_type` without
 *   inferring an evidentiary `kind`, and report `locator_status: "unlocated"` when no `sources` exist.
 * - Any `atom/v2` fields present are validated strictly; nested `rights.visibility` /
 *   `rights.readable_by` are always rejected fail-closed (`invalid_atom_frontmatter`, exit 2).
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

  let atom_id: string | undefined;
  const rawId = raw.atom_id ?? raw.id;
  if (rawId !== undefined && rawId !== null) {
    if (typeof rawId !== 'string' || rawId.trim() === '') {
      invalidAtomFrontmatter('invalid_schema', 'Atom "atom_id" / "id" must be a non-empty string.');
    }
    atom_id = rawId.trim();
  }

  let atom_owner: AtomOwner | undefined;
  if (raw.atom_owner !== undefined && raw.atom_owner !== null) {
    if (typeof raw.atom_owner !== 'string' || !ATOM_OWNER_SET.has(raw.atom_owner.trim().toLowerCase())) {
      invalidAtomFrontmatter('invalid_schema', `Invalid atom_owner "${String(raw.atom_owner)}"; expected "extractor" or "curated".`);
    }
    atom_owner = raw.atom_owner.trim().toLowerCase() as AtomOwner;
  }

  const atom_type = typeof raw.atom_type === 'string' && raw.atom_type.trim() !== '' ? raw.atom_type : undefined;

  let kind: AtomKind | undefined;
  if (raw.kind !== undefined && raw.kind !== null) {
    if (typeof raw.kind !== 'string' || !ATOM_KIND_SET.has(raw.kind)) {
      invalidAtomFrontmatter('invalid_kind', `Invalid atom kind "${String(raw.kind)}".`);
    }
    kind = raw.kind as AtomKind;
  }

  let medium: AtomMedium | undefined;
  if (raw.medium !== undefined && raw.medium !== null) {
    if (typeof raw.medium !== 'string' || !ATOM_MEDIUM_SET.has(raw.medium)) {
      invalidAtomFrontmatter('invalid_medium', `Invalid atom medium "${String(raw.medium)}".`);
    }
    medium = raw.medium as AtomMedium;
  }

  const uses = parseUses(raw.uses);

  let observation: string | undefined;
  if (raw.observation !== undefined && raw.observation !== null) {
    if (typeof raw.observation !== 'string') {
      invalidAtomFrontmatter('invalid_schema', 'Atom "observation" must be a string.');
    }
    observation = raw.observation;
  }

  let sources: SourceLocatorV2[] | undefined;
  if (raw.sources !== undefined && raw.sources !== null) {
    if (!Array.isArray(raw.sources)) {
      invalidAtomFrontmatter('invalid_locator', 'Atom "sources" must be an array of SourceLocatorV2 objects.');
    }
    sources = raw.sources.map(validateSourceLocator);
  }

  const interpretations = parseInterpretations(raw.interpretations);
  const corrections = parseCorrections(raw.corrections);
  const rights = validateAtomRights(raw.rights);
  const relations = parseRelations('relations', raw.relations);
  const proposed_links = parseRelations('proposed_links', raw.proposed_links);

  let verification: VerificationState | undefined;
  if (raw.verification !== undefined && raw.verification !== null) {
    if (typeof raw.verification !== 'string' || !VERIFICATION_STATE_SET.has(raw.verification)) {
      invalidAtomFrontmatter('invalid_schema', `Invalid atom verification "${String(raw.verification)}".`);
    }
    verification = raw.verification as VerificationState;
  }

  let superseded_by: string | undefined;
  if (raw.superseded_by !== undefined && raw.superseded_by !== null) {
    if (typeof raw.superseded_by !== 'string' || raw.superseded_by.trim() === '') {
      invalidAtomFrontmatter('invalid_schema', 'Atom "superseded_by" must be a non-empty string.');
    }
    superseded_by = raw.superseded_by;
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
 * Mirrors `sources[].asset_page_slug` into `frontmatter.derived_from` (union, deduplicated)
 * and sets `frontmatter.source_slug` when unset, so existing GBrain origin-lineage ACL checks
 * hide atoms automatically whenever any backing source asset is revoked or narrowed.
 */
export function syncAtomOriginLineage(
  frontmatter: Record<string, unknown>,
  atom: Pick<AtomV2Document, 'sources'>,
): boolean {
  const assetSlugs = (atom.sources ?? [])
    .map(s => s.asset_page_slug)
    .filter((s): s is string => typeof s === 'string' && s.trim() !== '');
  if (assetSlugs.length === 0) return false;

  let changed = false;
  const existingDerived = frontmatter.derived_from;
  const list: string[] = typeof existingDerived === 'string'
    ? [existingDerived]
    : Array.isArray(existingDerived)
      ? existingDerived.filter((item): item is string => typeof item === 'string')
      : [];
  const merged = [...list];
  for (const slug of assetSlugs) {
    if (!merged.includes(slug)) {
      merged.push(slug);
      changed = true;
    }
  }
  if (changed || !Object.prototype.hasOwnProperty.call(frontmatter, 'derived_from')) {
    frontmatter.derived_from = merged;
    changed = true;
  }

  const existingSourceSlug = frontmatter.source_slug;
  if (typeof existingSourceSlug !== 'string' || existingSourceSlug.trim() === '') {
    frontmatter.source_slug = assetSlugs[0]!;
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
  if (atom.sources !== undefined) out.sources = structuredClone(atom.sources);
  if (atom.interpretations !== undefined) out.interpretations = structuredClone(atom.interpretations);
  if (atom.corrections !== undefined) out.corrections = structuredClone(atom.corrections);
  if (atom.rights !== undefined) {
    validateAtomRights(atom.rights);
    out.rights = { publication: atom.rights.publication };
  }
  if (atom.relations !== undefined) out.relations = structuredClone(atom.relations);
  if (atom.proposed_links !== undefined) out.proposed_links = structuredClone(atom.proposed_links);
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
  const head = parseMarkdownHead(content);
  const rawFrontmatter = isPlainObject(head.frontmatter) ? head.frontmatter : {};
  const atom = parseAtomFrontmatter(rawFrontmatter);
  const offset = frontmatterBodyOffset(content);
  const body = offset > 0 ? content.slice(offset) : content;
  return { atom, rawFrontmatter, body };
}

export function serializeAtomMarkdown(parsed: ParsedAtomMarkdown): string {
  const merged = serializeAtomFrontmatter(parsed.atom, parsed.rawFrontmatter);
  return dataFrontmatter.stringify(parsed.body, merged);
}

/**
 * Guards against assigning a `atom_id` already held by another live atom page in the same source.
 * Soft-deleted tombstones and updates to `currentSlug` itself are allowed.
 */
export async function assertNoLiveAtomIdConflict(
  exec: RawQuery,
  sourceId: string,
  atomId: string,
  currentSlug: string,
): Promise<void> {
  const conflictSlug = await findLiveAtomIdConflict(exec, sourceId, atomId, currentSlug);
  if (conflictSlug) {
    throw opError(
      'atom_id_conflict',
      `atom_id "${atomId}" is already owned by live atom page "${conflictSlug}" in source "${sourceId}".`,
      'Update the existing atom page that owns that atom_id instead, or choose a distinct atom_id for a new atom.',
    );
  }
}

/**
 * Validates an incoming page write at admission time when it declares `type: atom` or `schema: atom/v2`.
 *
 * - Rejects nested `rights.visibility` / `rights.readable_by` and invalid `atom/v2` fields fail-closed.
 * - Rejects live duplicate `atom_id` values within `sourceId` (`atom_id_conflict`).
 * - When `mirrorLineage` is true and `sources[].asset_page_slug` introduces missing `derived_from` or
 *   `source_slug` entries, returns updated markdown with origin lineage mirrored; otherwise returns `null`.
 */
export async function validateAtomWriteAdmission(
  exec: RawQuery,
  opts: {
    sourceId: string;
    slug: string;
    content: string;
    priorType?: string | null;
    mirrorLineage?: boolean;
  },
): Promise<string | null> {
  const head = parseMarkdownHead(opts.content);
  const raw = isPlainObject(head.frontmatter) ? head.frontmatter : {};
  const declaredType = typeof raw.type === 'string' ? raw.type.trim() : undefined;
  const isAtom = declaredType === 'atom'
    || (declaredType === undefined && opts.priorType === 'atom')
    || raw.schema === ATOM_SCHEMA_V2;
  if (!isAtom) return null;

  const atom = parseAtomFrontmatter(raw);
  if (atom.atom_id) {
    await assertNoLiveAtomIdConflict(exec, opts.sourceId, atom.atom_id, opts.slug);
  }
  if (!opts.mirrorLineage || !atom.sources || atom.sources.length === 0) return null;

  const updatedRaw = structuredClone(raw);
  if (!syncAtomOriginLineage(updatedRaw, atom)) return null;
  const offset = frontmatterBodyOffset(opts.content);
  const body = offset > 0 ? opts.content.slice(offset) : opts.content;
  return dataFrontmatter.stringify(body, updatedRaw);
}
