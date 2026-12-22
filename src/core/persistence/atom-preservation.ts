import { dataFrontmatter } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { asciiLower, asciiLowerSql, edgeTrimSql } from '../edge-whitespace.ts';
import { isAtomExtensionKey, PUBLICATION_RIGHTS_SET, stricterPublicationRights, type PublicationRights } from '../atoms/schema.ts';
import { frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { hasReaders, NOBODY, normalizeReaders } from '../access/principals.ts';
import { PRIVACY_ALIASES, privacyAliasSql, type Visibility } from '../search/private-visibility.ts';
import { frontmatterTrustCaps } from '../trust/channel.ts';
import { heldPrivacyLabels, holdPrivacyLabels, labelGuardTier, recordAgentPageLowering, type HeldPrivacyLabels } from '../trust/page-write.ts';
import { pendingTrustProposalsFor, transitionTrustProposal, type TrustProposalRow } from '../trust/proposals.ts';
import { OWNER_TIER_FLOOR, compareTrust, isTrustTier, maxTrust, minTrust, storedTrustTier, trustRankSql, type TrustTier, type WriteTrust } from '../trust/tier.ts';
import { DERIVED_RETIRED_BY } from './derived-retirement-hold.ts';
import type { WriteRequest } from './model.ts';
import type { GenerationKey } from '../generations/contract.ts';

/**
 * Deterministic slug shape emitted by extract_atoms (`atoms/<YYYY-MM-DD|undated>/<stem>-<6-or-8-hex>`).
 * Atoms outside this shape without explicit extractor provenance are treated as non-extractor / owner-curated.
 */
export const GENERATED_ATOM_SLUG_RE = /^atoms\/(?:\d{4}-\d{2}-\d{2}|undated)\/[^/]+-[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

/** Editorial and source-locator metadata that automated re-extraction must never strip from an existing atom. */
export const ATOM_EDITORIAL_KEYS = ['speaker', 'source_anchor', 'source_sha256'] as const;

/** Structured atom/v2 keys that automated re-extraction must preserve verbatim if already curated. */
export const ATOM_V2_PRESERVED_KEYS = [
  'schema',
  'id',
  'atom_id',
  'atom_owner',
  'kind',
  'medium',
  'uses',
  'observation',
  'sources',
  'interpretations',
  'relations',
  'proposed_links',
  'verification',
  'corrections',
  'superseded_by',
] as const;

const ATOM_V2_CURATED_MARKER_KEYS = [
  'atom_id',
  'uses',
  'interpretations',
  'sources',
  'proposed_links',
  'relations',
] as const;

const DERIVED_RETIRED_BY_SET: ReadonlySet<string> = new Set(DERIVED_RETIRED_BY);

const DERIVED_ATOM_TRUST: WriteTrust = { tier: 'agent_written', origin: null };

function asRecord(frontmatter: unknown): Record<string, unknown> {
  if (typeof frontmatter === 'string') {
    try {
      const parsed = JSON.parse(frontmatter) as unknown;
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return typeof frontmatter === 'object' && frontmatter !== null && !Array.isArray(frontmatter)
    ? frontmatter as Record<string, unknown>
    : {};
}

function hasOwn(fm: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(fm, key);
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== 'string' || value.trim() !== '';
}

function normalizedVisibility(fm: Record<string, unknown>): string {
  return typeof fm.visibility === 'string' ? asciiLower(fm.visibility.trim()) : '';
}

function isEffectivelyPrivateAtomFrontmatter(fm: Record<string, unknown>): boolean {
  const vis = normalizedVisibility(fm);
  return vis === 'private' || vis === '';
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

/**
 * True when an existing extractor-owned atom carries its own independent privacy restriction
 * (privacy alias, pinned_question, non-Model-C readable_by, or private/unstamped visibility paired
 * with explicit lineage or editorial curation). A plain extractor atom carrying only inherited
 * `visibility: private` without atom-level ACL/curation markers follows its source page only when
 * the derivation's write tier is at or above its authoritative guard tier.
 */
function hasExplicitAtomPrivacyRestriction(fm: Record<string, unknown>): boolean {
  const vis = normalizedVisibility(fm);
  if (hasPinnedQuestion(fm) || hasPrivateAliasValue(fm)) return true;
  // Unstamped or private atoms with readable_by must stay private; explicit visibility: 'world'
  // alongside readable_by is Model C member-sharing and must not be flipped to private.
  if (hasReaders(fm) && vis !== 'world') return true;
  return isEffectivelyPrivateAtomFrontmatter(fm) && (hasDerivedFrom(fm) || ATOM_EDITORIAL_KEYS.some(key => hasNonEmptyValue(fm[key])));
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

/** True when a soft-deleted page row was deleted by a user rather than retired by a canonical derived writer. */
export function isUserDeletedTombstone(page: { deleted_at?: Date | string | null; frontmatter?: unknown }): boolean {
  if (!page.deleted_at) return false;
  const fm = asRecord(page.frontmatter);
  return typeof fm.retired_by !== 'string' || !DERIVED_RETIRED_BY_SET.has(fm.retired_by);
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

/** True when an atom explicitly declares curated ownership (`atom_owner: curated`), overriding extractor markers. */
export function isCuratedAtomOwner(frontmatter: unknown): boolean {
  const fm = asRecord(frontmatter);
  return typeof fm.atom_owner === 'string' && asciiLower(fm.atom_owner.trim()) === 'curated';
}

function hasAtomV2CuratedMarkers(fm: Record<string, unknown>): boolean {
  return (typeof fm.schema === 'string' && asciiLower(fm.schema.trim()) === 'atom/v2')
    || ATOM_V2_CURATED_MARKER_KEYS.some(key => hasNonEmptyValue(fm[key]));
}

/** True when an atom carries restricted ACL, declared lineage, atom/v2 curation fields, or editorial/locator metadata typical of owner-curated atoms. */
function hasCuratedAtomMarkers(frontmatter: unknown): boolean {
  const fm = asRecord(frontmatter);
  return hasReaders(fm)
    || hasPinnedQuestion(fm)
    || hasDerivedFrom(fm)
    || hasPrivateAliasValue(fm)
    || ATOM_EDITORIAL_KEYS.some(key => hasNonEmptyValue(fm[key]))
    || hasAtomV2CuratedMarkers(fm);
}

/**
 * True when an existing atom page belongs to extract_atoms and may be adopted or updated by it.
 * Greenfield-imported atoms, explicitly curated atoms (`atom_owner: curated`), and non-extractor
 * owner-curated atoms (any atom without extractor provenance outside the deterministic slug shape,
 * or carrying restricted ACL / lineage / atom/v2 / editorial-locator metadata) return false.
 */
export function isExtractorOwnedAtom(slug: string, frontmatter: unknown): boolean {
  const fm = asRecord(frontmatter);
  if (hasNonEmptyValue(fm.imported_from)) return false;
  if (isCuratedAtomOwner(fm)) return false;
  if (hasExtractorAtomMarker(fm)) return true;
  return GENERATED_ATOM_SLUG_RE.test(slug) && !hasCuratedAtomMarkers(fm);
}

function curatedMarkersAbsentSql(alias: string): string {
  const editorialAbsent = [...ATOM_EDITORIAL_KEYS, ...ATOM_V2_CURATED_MARKER_KEYS]
    .map(key => `(CASE WHEN jsonb_typeof(${alias}.frontmatter->'${key}') = 'array' THEN jsonb_array_length(${alias}.frontmatter->'${key}') = 0 ELSE NULLIF(${edgeTrimSql(`COALESCE(${alias}.frontmatter->>'${key}', '')`)}, '') IS NULL END)`)
    .join(' AND ');
  return `NOT (${alias}.frontmatter ? 'readable_by')
    AND NOT (${alias}.frontmatter ? 'pinned_question')
    AND NOT (${alias}.frontmatter ? 'derived_from')
    AND ${asciiLowerSql(edgeTrimSql(`COALESCE(${alias}.frontmatter->>'schema', '')`))} <> 'atom/v2'
    AND ${editorialAbsent}
    AND NOT ${privacyAliasSql(alias)}`;
}

/** SQL twin of isExtractorOwnedAtom for PostgreSQL and PGLite (table alias must be a code-provided literal). */
export function extractorOwnedAtomSql(alias = 'pages'): string {
  return `(NULLIF(${edgeTrimSql(`COALESCE(${alias}.frontmatter->>'imported_from', '')`)}, '') IS NULL
    AND ${asciiLowerSql(edgeTrimSql(`COALESCE(${alias}.frontmatter->>'atom_owner', '')`))} <> 'curated'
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

/** True when an existing page snapshot is a live or derived-retired extractor-owned atom whose metadata should carry forward. */
export function isPreservableExistingAtom(
  snapshot: { page: { slug: string; type: string; deleted_at?: Date | string | null; frontmatter: Record<string, unknown> } } | null | undefined,
): boolean {
  if (!snapshot || snapshot.page.type !== 'atom') return false;
  if (isUserDeletedTombstone(snapshot.page)) return false;
  return isExtractorOwnedAtom(snapshot.page.slug, snapshot.page.frontmatter);
}

/** Reads the raw `visibility` field from serialized atom markdown frontmatter, or undefined when absent/non-string. */
export function extractMarkdownVisibility(content: string): string | undefined {
  const raw = parseMarkdownHead(content).frontmatter.visibility;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}

/** Returns the requested non-private visibility when preservation tightened an incoming atom to private. */
export function resolveHeldRequestedVisibility(
  explicitRequested: string | undefined,
  rawContent: string,
  preparedContent: string,
): string | undefined {
  if (explicitRequested) return explicitRequested;
  const rawVis = extractMarkdownVisibility(rawContent);
  const preparedVis = extractMarkdownVisibility(preparedContent);
  if (rawVis && asciiLower(rawVis) !== 'private' && preparedVis && asciiLower(preparedVis) === 'private') {
    return rawVis;
  }
  return undefined;
}

/**
 * Returns the authoritative privacy guard tier (or null when unguarded) for an existing private or
 * unstamped atom under a derivation write at `writeTrust`.
 *
 * Uses `labelGuardTier` (`page_label_guards`, `lower_page` trust proposals, stored `trust_tier`,
 * and `unknown`-tier `frontmatterTrustCaps`). On unmanaged brains, the narrow GST-4020 unclassified
 * pass-through applies only when both stored and write tiers are `unknown`, explicit extractor
 * provenance markers exist, no explicit atom privacy restriction is set, and no DB guard tier sits
 * above `unknown`.
 */
export async function ownerPrivacyGuardTier(
  engine: BrainEngine,
  sourceId: string,
  page: { id: number; slug: string; frontmatter?: Record<string, unknown> | null } | null | undefined,
  writeTrust: WriteTrust = DERIVED_ATOM_TRUST,
  opts: { managed?: boolean } = {},
): Promise<TrustTier | null> {
  if (!page) return null;
  const fm = asRecord(page.frontmatter);
  if (!isEffectivelyPrivateAtomFrontmatter(fm)) return null;
  const rawStored = await engine.readStoredPageTier(sourceId, page.slug);
  if (!rawStored) return null;
  const stored = storedTrustTier(rawStored);
  if (!opts.managed && stored === 'unknown' && writeTrust.tier === 'unknown' && hasExtractorAtomMarker(fm) && !hasExplicitAtomPrivacyRestriction(fm)) {
    const guard = await engine.readLabelGuardTiers(Number(page.id));
    const tiers = [guard.owner_set, ...guard.priors].filter(isTrustTier);
    const highest = tiers.length ? maxTrust(tiers[0]!, ...tiers.slice(1)) : null;
    return highest && compareTrust(writeTrust.tier, highest) < 0 ? highest : null;
  }
  const pageForGuard = fm.visibility === 'private' ? page : { ...page, frontmatter: { ...fm, visibility: 'private' } };
  return labelGuardTier(engine, writeTrust, pageForGuard, stored);
}

/**
 * Computes `HeldPrivacyLabels` when a guarded atom write originally requested a non-private
 * visibility (e.g. `world`) over a stored private/unstamped atom, so `recordAgentPageLowering`
 * persists both the authoritative guard tier and the owner-reviewable label request.
 */
export function heldAtomPrivacyLabels(
  rawIncomingVisibility: unknown,
  existingFrontmatter: unknown,
  guardTier: TrustTier | null,
): HeldPrivacyLabels | null {
  if (!guardTier) return null;
  if (typeof rawIncomingVisibility !== 'string') return null;
  const reqVis = asciiLower(rawIncomingVisibility.trim());
  if (!reqVis || reqVis === 'private') return null;
  const stored = asRecord(existingFrontmatter);
  if (!isEffectivelyPrivateAtomFrontmatter(stored)) return null;
  const storedNormalized = stored.visibility === 'private' ? stored : { ...stored, visibility: 'private' };
  return holdPrivacyLabels({ ...storedNormalized, visibility: reqVis }, storedNormalized, { tier: guardTier, owner: null });
}

function isLabelsOnlyLowerPageProposal(proposal: TrustProposalRow): boolean {
  const pageTier = proposal.before_state.page_tier;
  return heldPrivacyLabels(proposal.after_state) !== null
    && isTrustTier(pageTier)
    && pageTier !== 'unknown'
    && compareTrust(pageTier, OWNER_TIER_FLOOR) < 0;
}

/**
 * Supersedes a pending `labels_only` `lower_page` proposal on `pageId` when a subsequent write
 * withdraws the held visibility widening (e.g. source flipped `world -> private`), before
 * `preparePageMutation` can fold the revision into it and strip `after_state.labels`.
 */
export async function supersedeWithdrawnLabelsOnlyProposal(
  tx: BrainEngine,
  pageId: number,
  after?: { tier?: TrustTier; revision?: string | null },
): Promise<boolean> {
  const pending = (await pendingTrustProposalsFor(tx, 'pages', pageId))
    .find(p => p.action === 'lower_page' && p.target_table === 'pages' && p.target_id === pageId);
  if (!pending || !isLabelsOnlyLowerPageProposal(pending)) return false;
  await transitionTrustProposal(tx, pending.id, 'pending', 'superseded', {
    after: {
      ...pending.after_state,
      ...(after?.tier ? { tier: after.tier } : {}),
      ...(after?.revision !== undefined ? { revision: after.revision } : {}),
      resolution: 'labels_withdrawn',
    },
  });
  return true;
}

export interface PersistAtomGuardLoweringInput {
  priorTier: TrustTier;
  priorRevision: string | null;
  priorFrontmatter: Record<string, unknown> | null | undefined;
  guardTier: TrustTier | null;
  heldLabels: HeldPrivacyLabels | null;
  alreadyHeldLabels?: boolean;
  alreadyRecordedLowering?: boolean;
  loweredIds?: readonly number[];
  proposer?: string;
}

/**
 * Atomically persists an atom's authoritative guard tier via `recordAgentPageLowering` inside the
 * write transaction whenever (a) `pages.trust_tier` was lowered (including canonical no-op lowering),
 * (b) an `unknown`-tier private atom's implicit frontmatter trust cap was narrowed (CEO-21 marker
 * stamping), or (c) a guarded visibility widening was held. Ensures Pass 2..N and replay reads see
 * the preserved guard tier through `readLabelGuardTiers`.
 */
export async function persistAtomGuardLowering(
  tx: BrainEngine,
  row: Pick<WriteRequest, 'operation' | 'source_id' | 'slug'> & { intent?: WriteRequest['intent'] | null },
  input: PersistAtomGuardLoweringInput,
): Promise<{ proposal_ref: string } | null> {
  const {
    priorTier,
    priorRevision,
    priorFrontmatter,
    guardTier,
    heldLabels,
    alreadyHeldLabels = false,
    alreadyRecordedLowering = false,
    loweredIds = [],
    proposer,
  } = input;
  const [afterSnap, rawAfterTier] = await Promise.all([
    tx.readPageSnapshot(row.slug, { sourceId: row.source_id }),
    tx.readStoredPageTier(row.source_id, row.slug),
  ]);
  if (!afterSnap || !rawAfterTier) return null;
  const pageId = Number(afterSnap.page.id);
  const afterTier = storedTrustTier(rawAfterTier);
  const afterFm = asRecord(afterSnap.page.frontmatter);
  const priorFm = asRecord(priorFrontmatter);
  const tierDropped = loweredIds.length > 0 || (compareTrust(afterTier, priorTier) < 0 && !alreadyRecordedLowering);
  const implicitBefore = priorTier === 'unknown' ? minTrust(OWNER_TIER_FLOOR, ...frontmatterTrustCaps(priorFm)) : priorTier;
  const implicitAfter = afterTier === 'unknown' ? minTrust(OWNER_TIER_FLOOR, ...frontmatterTrustCaps(afterFm)) : afterTier;
  const implicitGuardDropped = !alreadyRecordedLowering && guardTier !== null && compareTrust(implicitAfter, implicitBefore) < 0;
  const labelsNeedRecord = heldLabels !== null && !alreadyHeldLabels;
  const revisionChanged = !alreadyRecordedLowering && afterSnap.revision !== priorRevision;
  const effectivePrior = guardTier ? maxTrust(priorTier, guardTier) : priorTier;

  let proposal: { proposal_ref: string } | null = null;
  if (tierDropped || implicitGuardDropped || labelsNeedRecord) {
    if (!(alreadyHeldLabels && heldLabels === null)) {
      proposal = await recordAgentPageLowering(
        tx,
        row,
        { tier: effectivePrior, revision: priorRevision, pageTier: priorTier },
        proposer,
        heldLabels,
      );
    }
  } else if (revisionChanged) {
    const pending = (await pendingTrustProposalsFor(tx, 'pages', pageId))
      .find(p => p.action === 'lower_page' && p.target_table === 'pages' && p.target_id === pageId);
    if (pending) {
      if (isLabelsOnlyLowerPageProposal(pending)) {
        await transitionTrustProposal(tx, pending.id, 'pending', 'superseded', {
          after: { ...pending.after_state, tier: afterTier, revision: afterSnap.revision, resolution: 'labels_withdrawn' },
        });
      } else {
        proposal = await recordAgentPageLowering(
          tx,
          row,
          { tier: priorTier, revision: priorRevision, pageTier: priorTier },
          proposer,
          null,
        );
      }
    }
  }

  if (guardTier && compareTrust(effectivePrior, priorTier) > 0 && (proposal !== null || alreadyRecordedLowering)) {
    await tx.executeRaw(
      `UPDATE trust_proposals
          SET before_state = jsonb_set(before_state, '{prior_tier}', to_jsonb($3::text)), updated_at = now()
        WHERE source_id = $1 AND target_table = 'pages' AND target_id = $2
          AND action = 'lower_page' AND status = 'pending'
          AND ${trustRankSql("COALESCE(before_state->>'prior_tier', 'unknown')")} < ${trustRankSql('$3::text')}`,
      [row.source_id, pageId, effectivePrior],
    );
  }

  return proposal;
}

/**
 * Mutates `incoming` frontmatter in place so automated re-extraction never widens restricted ACLs
 * (`visibility`, `access`, `confidentiality`, `readable_by`, `pinned_question`, `derived_from`) and never strips
 * editorial/locator metadata (`speaker`, `source_anchor`, `source_sha256`) from `existing`.
 * Returns true when at least one field was tightened or restored.
 */
export function preserveAtomFrontmatter(
  incoming: Record<string, unknown>,
  existing: unknown,
  opts: { guardedPrivate?: boolean } = {},
): boolean {
  const prev = asRecord(existing);
  let changed = false;

  if ((hasExplicitAtomPrivacyRestriction(prev) || (opts.guardedPrivate === true && isEffectivelyPrivateAtomFrontmatter(prev))) && incoming.visibility !== 'private') {
    incoming.visibility = 'private';
    changed = true;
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

  if (hasPinnedQuestion(prev) && (!hasPinnedQuestion(incoming) || (prev.pinned_question != null && incoming.pinned_question == null))) {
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

  for (const key of ATOM_V2_PRESERVED_KEYS) {
    if (key === 'atom_owner' && isCuratedAtomOwner(prev) && !isCuratedAtomOwner(incoming)) {
      incoming.atom_owner = 'curated';
      changed = true;
      continue;
    }
    if (hasNonEmptyValue(prev[key]) && !hasNonEmptyValue(incoming[key])) {
      incoming[key] = structuredClone(prev[key]);
      changed = true;
    }
  }

  const prevHasRights = typeof prev.rights === 'object' && prev.rights !== null && !Array.isArray(prev.rights);
  const incomingHasRights = typeof incoming.rights === 'object' && incoming.rights !== null && !Array.isArray(incoming.rights);
  if (prevHasRights || incomingHasRights) {
    const rawPrevPub = prevHasRights ? (prev.rights as Record<string, unknown>).publication : undefined;
    // Omitted publication on an existing atom fails closed to 'internal-only' so re-extraction can never widen it.
    const prevPub: PublicationRights = typeof rawPrevPub === 'string' && PUBLICATION_RIGHTS_SET.has(rawPrevPub)
      ? rawPrevPub as PublicationRights
      : 'internal-only';
    const nextRights = incomingHasRights ? { ...(incoming.rights as Record<string, unknown>) } : {};
    const rawNextPub = nextRights.publication;
    const nextPub: PublicationRights = typeof rawNextPub === 'string' && PUBLICATION_RIGHTS_SET.has(rawNextPub)
      ? rawNextPub as PublicationRights
      : prevPub;
    const targetPub: PublicationRights = stricterPublicationRights(prevPub, nextPub);
    if (nextRights.publication !== targetPub || !incomingHasRights) {
      nextRights.publication = targetPub;
      incoming.rights = nextRights;
      changed = true;
    }
  }

  for (const [key, val] of Object.entries(prev)) {
    if (isAtomExtensionKey(key) && (!hasOwn(incoming, key) || incoming[key] === undefined)) {
      incoming[key] = structuredClone(val);
      changed = true;
    }
  }

  return changed;
}

/**
 * Preserves restricted ACLs and editorial/locator metadata in serialized atom markdown against `existingFrontmatter`.
 * Returns `content` unchanged when no field needs tightening or restoration.
 */
export function preserveAtomMarkdownMetadata(
  content: string,
  existingFrontmatter: unknown,
  opts: { guardedPrivate?: boolean } = {},
): string {
  const head = parseMarkdownHead(content);
  const merged: Record<string, unknown> = { ...head.frontmatter };
  if (!preserveAtomFrontmatter(merged, existingFrontmatter, opts)) return content;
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
  writeTrust?: WriteTrust;
}

/**
 * Recorded transcript generation locators and active item keys for ownership verification
 * across live and activating-superseded generations.
 */
export interface TranscriptGenerationOwnership {
  locators: readonly string[];
  itemKeys: ReadonlySet<string>;
  foreignLiveItemKeys: ReadonlySet<string>;
}

/** Loads recorded locators, owned item keys (including retired items), and foreign live item vetoes across live and superseded generations of a transcript. */
export async function readTranscriptGenerationOwnership(
  db: BrainEngine,
  generationKey: GenerationKey,
  activationId?: string | null,
  candidateSlugs?: readonly string[],
): Promise<TranscriptGenerationOwnership> {
  const gens = await db.executeRaw<{ id: number; locator: string | null }>(
    `SELECT g.id,
            CASE WHEN g.locator IS NOT NULL AND EXISTS (
              SELECT 1 FROM derived_generations og
               WHERE og.source_id=$1 AND og.kind=$2 AND og.owner_key<>$3
                 AND og.state IN ('live','superseded') AND og.locator=g.locator
                 AND (og.state='live' OR og.id > g.id)
            ) THEN NULL ELSE g.locator END AS locator
       FROM derived_generations g
      WHERE g.source_id=$1 AND g.kind=$2 AND g.owner_key=$3 AND g.state IN ('live','superseded')
     UNION
     SELECT prev.id,
            CASE WHEN prev.locator IS NOT NULL AND EXISTS (
              SELECT 1 FROM derived_generations og
               WHERE og.source_id=$1 AND og.kind=$2 AND og.owner_key<>$3
                 AND og.state IN ('live','superseded') AND og.locator=prev.locator
                 AND (og.state='live' OR og.id > prev.id)
            ) THEN NULL ELSE prev.locator END AS locator
       FROM derived_generations cur
       JOIN derived_generations prev ON prev.superseded_by = cur.id
      WHERE cur.source_id=$1 AND cur.kind=$2 AND cur.owner_key=$3 AND $4::text IS NOT NULL AND cur.activation_id=$4`,
    [generationKey.sourceId, generationKey.kind, generationKey.ownerKey, activationId ?? null],
  );
  const locators = [...new Set(gens.map(g => g.locator).filter((v): v is string => typeof v === 'string' && v.length > 0))];
  const genIds = gens.map(g => Number(g.id));
  const slugs = candidateSlugs ? [...new Set(candidateSlugs)] : [];
  if (!genIds.length && !slugs.length) return { locators, itemKeys: new Set(), foreignLiveItemKeys: new Set() };
  const rows = await db.executeRaw<{ item_key: string; foreign_live: boolean }>(
    `SELECT DISTINCT i.item_key, false AS foreign_live
       FROM derived_generation_items i
      WHERE i.generation_id = ANY($1::bigint[])
        AND i.action IN ('published','kept','adopted','revived','retired')
        AND NOT EXISTS (
          SELECT 1 FROM derived_generations og
            JOIN derived_generation_items oi ON oi.generation_id = og.id
           WHERE og.source_id=$2 AND og.kind=$3 AND og.owner_key<>$4 AND og.state='live'
             AND oi.item_key=i.item_key AND oi.action IN ('published','kept','adopted','revived')
        )
     UNION ALL
     SELECT DISTINCT oi.item_key, true AS foreign_live
       FROM derived_generations og
       JOIN derived_generation_items oi ON oi.generation_id = og.id
      WHERE og.source_id=$2 AND og.kind=$3 AND og.owner_key<>$4 AND og.state='live'
        AND oi.item_key = ANY($5::text[])
        AND oi.action IN ('published','kept','adopted','revived')`,
    [genIds, generationKey.sourceId, generationKey.kind, generationKey.ownerKey, slugs],
  );
  const itemKeys = new Set<string>();
  const foreignLiveItemKeys = new Set<string>();
  for (const r of rows) {
    if (r.foreign_live) foreignLiveItemKeys.add(r.item_key);
    else itemKeys.add(r.item_key);
  }
  return { locators, itemKeys, foreignLiveItemKeys };
}

export async function matchesTranscriptGeneration(
  db: BrainEngine,
  sourceId: string,
  slug: string,
  sourcePath: string | null,
  generationKey: GenerationKey,
  activationId?: string | null,
): Promise<boolean> {
  const owned = await readTranscriptGenerationOwnership(db, { ...generationKey, sourceId }, activationId, [slug]);
  if (owned.foreignLiveItemKeys.has(slug)) return false;
  return (sourcePath !== null && owned.locators.includes(sourcePath)) || owned.itemKeys.has(slug);
}

/** True when a stored atom's frontmatter matches a managed origin (including relocated transcript generations). */
export async function matchesManagedAtomOrigin(
  db: BrainEngine,
  sourceId: string,
  slug: string,
  frontmatter: Record<string, unknown>,
  origin: { kind: 'page' | 'transcript'; locator: string },
  generationKey?: GenerationKey,
  activationId?: string | null,
  preloaded?: TranscriptGenerationOwnership,
): Promise<boolean> {
  if (origin.kind === 'page') {
    return frontmatter.source_path == null
      && (frontmatter.source_slug === origin.locator || frontmatter.source_slug == null);
  }
  if (frontmatter.source_slug != null) return false;
  if (frontmatter.source_path == null) return true;
  if (typeof frontmatter.source_path !== 'string') return false;
  const owned = preloaded ?? (generationKey
    ? await readTranscriptGenerationOwnership(db, { ...generationKey, sourceId }, activationId, [slug])
    : undefined);
  if (owned?.foreignLiveItemKeys.has(slug)) return false;
  if (frontmatter.source_path === origin.locator) return true;
  return Boolean(owned && (owned.locators.includes(frontmatter.source_path) || owned.itemKeys.has(slug)));
}

/** Asserts an existing managed atom target belongs to atom extraction and this origin; throws `page_identity_changed` otherwise. */
export async function assertManagedAtomOwned(
  db: BrainEngine,
  sourceId: string,
  slug: string,
  snapshot: { page: { type: string; deleted_at?: Date | string | null; frontmatter: Record<string, unknown> } } | null | undefined,
  origin: { kind: 'page' | 'transcript'; locator: string },
  generationKey?: GenerationKey,
  activationId?: string | null,
  preloaded?: TranscriptGenerationOwnership,
): Promise<void> {
  if (!snapshot) return;
  if (!isUserDeletedTombstone(snapshot.page) && snapshot.page.type === 'atom' &&
    isExtractorOwnedAtom(slug, snapshot.page.frontmatter) &&
    await matchesManagedAtomOrigin(db, sourceId, slug, snapshot.page.frontmatter, origin, generationKey, activationId, preloaded)) return;
  throw opError('page_identity_changed', 'The atom target is not owned by atom extraction, belongs to another origin, or was removed.',
    `Atom slug ${slug} in source ${sourceId} is held by a page this extraction does not own (another origin, a non-atom page, a non-extractor atom or a deleted page); nothing was written. Read that page; whether to move or remove it is the user's decision.`,
    { fix: readFix(`Reads ${slug} in source ${sourceId} to inspect its current revision and content, read-only.`, { argv: ['gbrain', 'get', '--source', sourceId, '--', slug] }) });
}

/**
 * Opus F2: returns true when `slug` holds a same-origin extractor-owned user-deleted tombstone
 * so the per-atom extraction loop skips only that deleted atom instead of aborting sibling atoms.
 */
export async function shouldSkipUserDeletedAtom(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  origin: { kind: 'page'; slug: string } | { kind: 'transcript'; filePath: string; transcriptKey?: string },
): Promise<boolean> {
  const existingSnap = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  if (!existingSnap || !isUserDeletedTombstone(existingSnap.page) || existingSnap.page.type !== 'atom') return false;
  if (!isExtractorOwnedAtom(slug, existingSnap.page.frontmatter)) return false;
  const fm = existingSnap.page.frontmatter;
  if (origin.kind === 'page') {
    return fm.source_slug === origin.slug || (fm.source_slug == null && fm.source_path == null);
  }
  if (fm.source_slug != null) return false;
  if (fm.source_path == null) return true;
  if (typeof fm.source_path !== 'string') return false;
  const owned = await readTranscriptGenerationOwnership(
    engine,
    { kind: 'atom', sourceId, ownerKey: `transcript:${origin.transcriptKey ?? origin.filePath}` },
    undefined,
    [slug],
  );
  if (owned.foreignLiveItemKeys.has(slug)) return false;
  return fm.source_path === origin.filePath || owned.locators.includes(fm.source_path) || owned.itemKeys.has(slug);
}

export async function buildExtractedAtomFrontmatter(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  input: SerializeExtractedAtomInput,
): Promise<Record<string, unknown>> {
  const { atom, originFrontmatter, contentDate, hash16, visibility, managed, quoteFields, writeTrust } = input;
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
  if (isPreservableExistingAtom(existing)) {
    const guardTier = await ownerPrivacyGuardTier(engine, sourceId, existing!.page, writeTrust, { managed });
    preserveAtomFrontmatter(frontmatter, existing!.page.frontmatter, { guardedPrivate: guardTier !== null });
  }
  return frontmatter;
}
