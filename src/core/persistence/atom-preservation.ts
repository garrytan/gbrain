import { dataFrontmatter } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { asciiLower } from '../edge-whitespace.ts';
import { frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { hasReaders, NOBODY, normalizeReaders } from '../access/principals.ts';
import { PRIVACY_ALIASES, privacyAliasSql, type Visibility } from '../search/private-visibility.ts';

/**
 * Deterministic slug shape emitted by extract_atoms (`atoms/<YYYY-MM-DD|undated>/<stem>-<6-or-8-hex>`).
 * Atoms outside this shape without explicit extractor provenance are treated as non-extractor / owner-curated.
 */
export const GENERATED_ATOM_SLUG_RE = /^atoms\/(?:\d{4}-\d{2}-\d{2}|undated)\/[^/]+-[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

/** Editorial and source-locator metadata that automated re-extraction must never strip from an existing atom. */
export const ATOM_EDITORIAL_KEYS = ['speaker', 'source_anchor', 'source_sha256'] as const;

function asRecord(frontmatter: unknown): Record<string, unknown> {
  return typeof frontmatter === 'object' && frontmatter !== null && !Array.isArray(frontmatter)
    ? frontmatter as Record<string, unknown>
    : {};
}

function hasOwn(fm: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(fm, key);
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== 'string' || value.trim() !== '';
}

function isPrivateAliasValue(key: string, value: unknown): boolean {
  const allowed = PRIVACY_ALIASES[key];
  return Boolean(allowed && typeof value === 'string' && allowed.includes(asciiLower(value.trim())));
}

function hasPrivateAliasValue(fm: Record<string, unknown>): boolean {
  return Object.keys(PRIVACY_ALIASES).some(key => isPrivateAliasValue(key, fm[key]));
}

function hasPinnedQuestion(fm: Record<string, unknown>): boolean {
  return hasOwn(fm, 'pinned_question');
}

function hasDerivedFrom(fm: Record<string, unknown>): boolean {
  return hasOwn(fm, 'derived_from');
}

function isExplicitlyPrivateFrontmatter(fm: Record<string, unknown>): boolean {
  const vis = typeof fm.visibility === 'string' ? asciiLower(fm.visibility.trim()) : '';
  if (vis === 'private') return true;
  if (hasPinnedQuestion(fm) || hasPrivateAliasValue(fm)) return true;
  // Unstamped atoms with readable_by default to private under derivedPageSql; explicit
  // visibility: 'world' alongside readable_by is Model C member-sharing and must not be flipped to private.
  return hasReaders(fm) && vis !== 'world';
}

function mergeDerivedFrom(incoming: Record<string, unknown>, prev: Record<string, unknown>): boolean {
  if (!hasDerivedFrom(prev)) return false;
  if (!hasDerivedFrom(incoming)) {
    incoming.derived_from = structuredClone(prev.derived_from);
    return true;
  }
  const toList = (v: unknown): string[] | null =>
    typeof v === 'string' ? [v]
      : Array.isArray(v) && v.every(item => typeof item === 'string') ? v as string[]
        : null;
  const prevList = toList(prev.derived_from);
  const nextList = toList(incoming.derived_from);
  if (!prevList || !nextList) {
    if (JSON.stringify(incoming.derived_from) === JSON.stringify(prev.derived_from)) return false;
    incoming.derived_from = structuredClone(prev.derived_from);
    return true;
  }
  const merged = [...prevList];
  for (const item of nextList) if (!merged.includes(item)) merged.push(item);
  if (merged.length === nextList.length && merged.every((item, idx) => nextList[idx] === item)) return false;
  incoming.derived_from = merged.length === 1 && typeof prev.derived_from === 'string' && typeof incoming.derived_from === 'string'
    ? merged[0]!
    : merged;
  return true;
}

/** True when an atom carries explicit extract_atoms provenance markers. */
export function hasExtractorAtomMarker(frontmatter: unknown): boolean {
  const fm = asRecord(frontmatter);
  return fm.managed_extraction === true
    || fm.managed_extraction === 'true'
    || (typeof fm.extracted_by === 'string' && fm.extracted_by.startsWith('extract_atoms'))
    || fm.dream_generated === true
    || fm.dream_generated === 'true';
}

/** True when an atom carries restricted ACL, declared lineage, or editorial/locator metadata typical of owner-curated atoms. */
export function hasCuratedAtomMarkers(frontmatter: unknown): boolean {
  const fm = asRecord(frontmatter);
  return hasReaders(fm)
    || hasPinnedQuestion(fm)
    || hasDerivedFrom(fm)
    || hasPrivateAliasValue(fm)
    || ATOM_EDITORIAL_KEYS.some(key => hasNonEmptyValue(fm[key]));
}

/**
 * True when an existing atom page belongs to extract_atoms and may be adopted, updated, or retired by it.
 * Greenfield-imported atoms and non-extractor owner-curated atoms (any atom without extractor provenance outside
 * the deterministic slug shape, or carrying restricted ACL / lineage / editorial-locator metadata) return false.
 */
export function isExtractorOwnedAtom(slug: string, frontmatter: unknown): boolean {
  const fm = asRecord(frontmatter);
  if (hasNonEmptyValue(fm.imported_from)) return false;
  if (hasExtractorAtomMarker(fm)) return true;
  return GENERATED_ATOM_SLUG_RE.test(slug) && !hasCuratedAtomMarkers(fm);
}

/**
 * True when an existing atom is eligible for legacy stale-atoms retirement or generation ownership:
 * either extractor-owned, or a pre-marker legacy hash-stamped atom with no imported_from and no curated ACL/editorial markers.
 */
export function isRetirableOwnedAtom(slug: string, frontmatter: unknown): boolean {
  if (isExtractorOwnedAtom(slug, frontmatter)) return true;
  const fm = asRecord(frontmatter);
  return !hasNonEmptyValue(fm.imported_from) && hasNonEmptyValue(fm.source_hash) && !hasCuratedAtomMarkers(fm);
}

function curatedMarkersAbsentSql(alias: string): string {
  const editorialAbsent = ATOM_EDITORIAL_KEYS
    .map(key => `NULLIF(BTRIM(COALESCE(${alias}.frontmatter->>'${key}', '')), '') IS NULL`)
    .join(' AND ');
  return `NOT (${alias}.frontmatter ? 'readable_by')
    AND NOT (${alias}.frontmatter ? 'pinned_question')
    AND NOT (${alias}.frontmatter ? 'derived_from')
    AND ${editorialAbsent}
    AND NOT ${privacyAliasSql(alias)}`;
}

/** SQL twin of isExtractorOwnedAtom for PostgreSQL and PGLite (table alias must be a code-provided literal). */
export function extractorOwnedAtomSql(alias = 'pages'): string {
  return `(NULLIF(BTRIM(COALESCE(${alias}.frontmatter->>'imported_from', '')), '') IS NULL
    AND (
      COALESCE(${alias}.frontmatter->>'managed_extraction', '') = 'true'
      OR COALESCE(${alias}.frontmatter->>'extracted_by', '') LIKE 'extract\\_atoms%'
      OR COALESCE(${alias}.frontmatter->>'dream_generated', '') = 'true'
      OR (
        ${alias}.slug ~ '^atoms/([0-9]{4}-[0-9]{2}-[0-9]{2}|undated)/[^/]+-[0-9a-f]{6}([0-9a-f]{2})?$'
        AND ${curatedMarkersAbsentSql(alias)}
      )
    ))`;
}

/** SQL twin of isRetirableOwnedAtom for stale-atoms discovery and cleanup (table alias must be a code-provided literal). */
export function retirableAtomSql(alias = 'pages'): string {
  return `(${extractorOwnedAtomSql(alias)}
    OR (
      NULLIF(BTRIM(COALESCE(${alias}.frontmatter->>'imported_from', '')), '') IS NULL
      AND NULLIF(BTRIM(COALESCE(${alias}.frontmatter->>'source_hash', '')), '') IS NOT NULL
      AND ${curatedMarkersAbsentSql(alias)}
    ))`;
}

/** True when an existing page snapshot is a live or extractor-retired extractor-owned atom whose metadata should carry forward. */
export function isPreservableExistingAtom(
  snapshot: { page: { slug: string; type: string; deleted_at?: Date | null; frontmatter: Record<string, unknown> } } | null | undefined,
): boolean {
  if (!snapshot || snapshot.page.type !== 'atom') return false;
  if (snapshot.page.deleted_at && !snapshot.page.frontmatter.retired_by) return false;
  return isExtractorOwnedAtom(snapshot.page.slug, snapshot.page.frontmatter);
}

/**
 * Mutates `incoming` frontmatter in place so automated re-extraction never widens restricted ACLs
 * (`visibility`, `access`, `confidentiality`, `readable_by`, `pinned_question`, `derived_from`) and never strips
 * editorial/locator metadata (`speaker`, `source_anchor`, `source_sha256`) from `existing`.
 * Returns true when at least one field was tightened or restored.
 */
export function preserveAtomFrontmatter(incoming: Record<string, unknown>, existing: unknown): boolean {
  const prev = asRecord(existing);
  let changed = false;

  if (isExplicitlyPrivateFrontmatter(prev)) {
    const incomingVis = typeof incoming.visibility === 'string' ? asciiLower(incoming.visibility.trim()) : '';
    if (incomingVis !== 'private') {
      incoming.visibility = 'private';
      changed = true;
    }
  }

  for (const key of Object.keys(PRIVACY_ALIASES)) {
    if (isPrivateAliasValue(key, prev[key]) && !isPrivateAliasValue(key, incoming[key])) {
      incoming[key] = prev[key];
      changed = true;
    }
  }

  if (hasReaders(prev)) {
    if (!hasReaders(incoming)) {
      incoming.readable_by = structuredClone(prev.readable_by);
      changed = true;
    } else {
      const prevReaders = normalizeReaders(prev);
      const nextReaders = normalizeReaders(incoming);
      const widens = prevReaders !== null && (
        prevReaders.includes(NOBODY)
          ? (nextReaders === null || !nextReaders.includes(NOBODY))
          : (nextReaders === null || (!nextReaders.includes(NOBODY) && nextReaders.some(r => !prevReaders.includes(r))))
      );
      if (widens) {
        incoming.readable_by = structuredClone(prev.readable_by);
        changed = true;
      }
    }
  }

  if (hasPinnedQuestion(prev) && !hasPinnedQuestion(incoming)) {
    incoming.pinned_question = structuredClone(prev.pinned_question);
    changed = true;
  }

  if (mergeDerivedFrom(incoming, prev)) changed = true;

  for (const key of ATOM_EDITORIAL_KEYS) {
    if (hasNonEmptyValue(prev[key]) && !hasNonEmptyValue(incoming[key])) {
      incoming[key] = structuredClone(prev[key]);
      changed = true;
    }
  }

  return changed;
}

/**
 * Preserves restricted ACLs and editorial/locator metadata in serialized atom markdown against `existingFrontmatter`.
 * Returns `content` unchanged when no field needs tightening or restoration.
 */
export function preserveAtomMarkdownMetadata(content: string, existingFrontmatter: unknown): string {
  const head = parseMarkdownHead(content);
  const merged: Record<string, unknown> = { ...head.frontmatter };
  if (!preserveAtomFrontmatter(merged, existingFrontmatter)) return content;
  const offset = frontmatterBodyOffset(content);
  return dataFrontmatter.stringify('', merged) + (offset > 0 ? content.slice(offset) : `\n${content}`);
}

export interface SerializeExtractedAtomInput {
  atom: {
    title: string;
    atom_type: string;
    body: string;
    lesson?: string;
    concepts?: string[];
    virality_score?: number;
    emotional_register?: string;
  };
  originFrontmatter: Record<string, unknown>;
  contentDate: unknown;
  hash16: string;
  visibility: Visibility;
  managed: boolean;
  quoteFields: Record<string, unknown>;
}

/** Builds extracted atom frontmatter while preserving existing ACLs and editorial/locator metadata on upsert. */
export async function buildExtractedAtomFrontmatter(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  input: SerializeExtractedAtomInput,
): Promise<Record<string, unknown>> {
  const { atom, originFrontmatter, contentDate, hash16, visibility, managed, quoteFields } = input;
  const frontmatter: Record<string, unknown> = {
    atom_type: atom.atom_type,
    ...originFrontmatter,
    ...(contentDate ? { date: contentDate } : {}),
    source_hash: `pending:${hash16}`,
    visibility,
    ...(managed ? { managed_extraction: true } : {}),
    ...quoteFields,
    ...(atom.lesson && { lesson: atom.lesson }),
    ...(atom.concepts && atom.concepts.length > 0 && { concepts: atom.concepts }),
    ...(atom.virality_score !== undefined && { virality_score: atom.virality_score }),
    ...(atom.emotional_register && { emotional_register: atom.emotional_register }),
    extracted_at: new Date().toISOString(),
    extracted_by: 'extract_atoms-v0.41.2.1',
    dream_generated: true,
  };
  const existing = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  if (isPreservableExistingAtom(existing)) preserveAtomFrontmatter(frontmatter, existing!.page.frontmatter);
  return frontmatter;
}
