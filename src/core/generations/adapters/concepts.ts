/**
 * #9652: the concept generation adapter. One owner key per generated concept (`concept:<slug>`), kind `concept`.
 *
 * `synthesize_concepts` writes active concepts (groups with >= 2 live atoms) through `conceptWriter`
 * (`publishesInPlace: true`). When a generated concept's live atom count drops below threshold,
 * `reconcileConceptGeneration` baselines its current identity (if untracked or updated in-place) and
 * activates an empty successor generation through this adapter, versioning and soft-deleting the concept
 * (`retired_by: synthesis-cleanup`, held for `generations.restore_days`, restorable via
 * `gbrain repair generations --kind concept --mode restore` on unmanaged brains or `gbrain restore <slug>`
 * on managed brains).
 *
 * Per-concept owner keys ensure:
 *   - `lockKeys` always acquires the concept's page lock BEFORE `readItems` and planning (no concurrent
 *     edit race with `## Facets` or human curation on unmanaged Postgres).
 *   - `readInput` hashes both live atom membership and the concept's current page identity under lock, so a
 *     concurrent atom landing OR a concurrent concept edit between baseline and retirement fences `pin_moved`.
 *   - `proofHolds` re-verifies live atom count < 2 for this concept stem under lock.
 *   - Rewriting active concept A never interferes with restoring retired concept B, and first-run
 *     legacy retirements always carry a baseline predecessor so `--mode restore` works immediately.
 *
 * Human-authored concepts, merged archive records (`concepts/_merged/...`), concepts with edited titles,
 * tags, or any custom/stated frontmatter keys (such as `merged_into`, `aliases`, `pinned_question`,
 * `readable_by`, `derived_from`), and generated concepts carrying `## Facets` / `## Merged` sections,
 * `## Facts` / `## Takes` fences, timelines, or segmented bodies are omitted by this adapter and never retired.
 */
import type { BrainEngine } from '../../engine.ts';
import { opError } from '../../ops/contract.ts';
import { digest } from '../../persistence/digest.ts';
import { retireDerivedPagesInTransaction, type DerivedRetiredBy } from '../../persistence/derived-retirement-hold.ts';
import { preservedConceptSections } from '../../cycle/concept-sections.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../../takes-fence.ts';
import { countOutsideCode } from '../../fence-scan.ts';
import { addSpellingRedirects, canonicalConceptStem, loadConceptRedirects, loadLiveConceptStems } from '../../cycle/concept-redirects.ts';
import { slugifySegment } from '../../sync.ts';
import { validatePageSlug } from '../../ops/context.ts';
import type { GenerationAdapter, GenerationKey, InputState } from '../contract.ts';
import type { EmptySourceProof } from '../proofs.ts';
import { IDENTITY_EXCLUDED_KEYS, importPageItem, pageIdentityHash, pageItemRow, preimageIdentity, preimageMarkdown, readPageRows, type PageRowData } from './page.ts';

export const CONCEPT_KIND = 'concept';
export const CONCEPT_RETIRED_BY: DerivedRetiredBy = 'synthesis-cleanup';
export const CONCEPT_OWNER_PREFIX = 'concept:';
export const CONCEPT_NO_ACTIVE_GROUPS_REASON = 'concept_below_atom_threshold';
const CONCEPT_MIN_ATOMS = 2;
const TOP_LEVEL_CONCEPT_SLUG_RE = /^concepts\/[^/]+$/;

/** Frontmatter keys written by synthesize_concepts and persistence/retirement plumbing; any other key indicates owner/agent stated metadata. */
const SYNTHESIZED_CONCEPT_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'type',
  'title',
  'created',
  'tier',
  'mention_count',
  'composite_score',
  'synthesis_mode',
  'member_hash',
  'synthesized_at',
  'synthesized_by',
  'visibility',
  'unverified_claims',
  'trust_tier',
  ...IDENTITY_EXCLUDED_KEYS,
]);

export const conceptOwnerKey = (slug: string): string => `${CONCEPT_OWNER_PREFIX}${slug}`;

export function conceptSlugOf(key: GenerationKey): string {
  if (!key.ownerKey.startsWith(CONCEPT_OWNER_PREFIX)) {
    throw new Error(`not a concept owner key: ${key.ownerKey}`);
  }
  const slug = key.ownerKey.slice(CONCEPT_OWNER_PREFIX.length);
  if (!TOP_LEVEL_CONCEPT_SLUG_RE.test(slug)) {
    throw new Error(`concept owner key must name a top-level concepts/<stem> slug: ${key.ownerKey}`);
  }
  return slug;
}

function conceptStemForProof(ref: string): string | null {
  const stem = slugifySegment(String(ref).trim().split('/').pop() ?? '');
  if (!stem) return null;
  try {
    validatePageSlug(`concepts/${stem}`);
  } catch {
    return null;
  }
  return stem;
}

/** True when a concept page carries human-curated sections, canonical fences, timeline content, or segmented storage. */
export function hasCuratedConceptContent(row: Pick<PageRowData, 'compiled_truth' | 'timeline' | 'segmented'>): boolean {
  if (row.segmented) return true;
  const body = row.compiled_truth ?? '';
  const timeline = row.timeline ?? '';
  if (timeline.trim().length > 0) return true;
  if (preservedConceptSections(body).length > 0) return true;
  for (const marker of [FACTS_FENCE_BEGIN, FACTS_FENCE_END, TAKES_FENCE_BEGIN, TAKES_FENCE_END]) {
    if (countOutsideCode(body, marker) > 0 || countOutsideCode(timeline, marker) > 0) return true;
  }
  return false;
}

/** Whether a page row is a top-level, uncurated concept generated by `synthesize_concepts` with no owner-edited title, tags, or stated frontmatter. */
export function isOwnedGeneratedConcept(row: PageRowData): boolean {
  if (row.type !== 'concept') return false;
  if (!TOP_LEVEL_CONCEPT_SLUG_RE.test(row.slug)) return false;
  const expectedTitle = row.slug.slice('concepts/'.length).replace(/-/g, ' ');
  if (row.title.trim().toLowerCase() !== expectedTitle.toLowerCase()) return false;
  if (row.tags.length > 0) return false;
  const fm = row.frontmatter ?? {};
  if (!String(fm.synthesized_by ?? '').startsWith('synthesize_concepts')) return false;
  for (const key of Object.keys(fm)) {
    if (!SYNTHESIZED_CONCEPT_FRONTMATTER_KEYS.has(key)) return false;
  }
  return !hasCuratedConceptContent(row);
}

/** Live atom membership and deterministic source atom pin, read directly from the DB. */
export async function readLiveConceptAtomState(
  engine: BrainEngine,
  sourceId: string,
): Promise<{ counts: Map<string, number>; atomPin: string; atomCount: number }> {
  const rows = await readPageRows(
    engine,
    sourceId,
    `p.deleted_at IS NULL AND p.type = 'atom' AND (p.frontmatter->>'imported_from') IS NULL`,
    [],
  );
  const atoms = rows
    .filter((r) => Array.isArray(r.frontmatter?.concepts) && (r.frontmatter!.concepts as unknown[]).length > 0)
    .map((r) => ({
      slug: r.slug,
      concept_refs: (r.frontmatter!.concepts as unknown[]).map(String),
    }));

  const counts = new Map<string, number>();
  if (atoms.length === 0) {
    return { counts, atomPin: digest(['concept-atoms-v3', sourceId, []]), atomCount: 0 };
  }

  const redirects = await loadConceptRedirects(engine, sourceId, conceptStemForProof);
  const afterHuman = atoms.map((atom) => new Set(
    atom.concept_refs.map(conceptStemForProof).filter((s): s is string => s !== null).map((stem) => canonicalConceptStem(stem, redirects)),
  ));
  const rawCounts = new Map<string, number>();
  for (const stems of afterHuman) for (const stem of stems) rawCounts.set(stem, (rawCounts.get(stem) ?? 0) + 1);
  const liveStems = await loadLiveConceptStems(engine, sourceId, conceptStemForProof);
  addSpellingRedirects(redirects, rawCounts, liveStems);

  const foldedPerAtom: Array<[string, string[]]> = [];
  for (let i = 0; i < atoms.length; i++) {
    const folded = [...new Set([...afterHuman[i]!].map((stem) => canonicalConceptStem(stem, redirects)))].sort();
    for (const stem of folded) counts.set(stem, (counts.get(stem) ?? 0) + 1);
    foldedPerAtom.push([atoms[i]!.slug, folded]);
  }
  foldedPerAtom.sort((a, b) => a[0].localeCompare(b[0]));
  return {
    counts,
    atomPin: digest(['concept-atoms-v3', sourceId, foldedPerAtom]),
    atomCount: atoms.length,
  };
}

/** Deterministic InputState binding BOTH live atom membership and the concept's current page identity hash. */
export function conceptInputState(atomPin: string, atomCount: number, slug: string, pageIdentity: string | null): InputState {
  return {
    pin: digest(['concept-input-v3', atomPin, slug, pageIdentity]),
    size: atomCount,
  };
}

/** Reads every live owned generated concept row in `sourceId`. */
export async function readOwnedGeneratedConcepts(engine: BrainEngine, sourceId: string): Promise<PageRowData[]> {
  const rows = await readPageRows(
    engine,
    sourceId,
    `p.deleted_at IS NULL AND p.type = 'concept' AND COALESCE(p.frontmatter->>'synthesized_by', '') LIKE 'synthesize\_concepts%'`,
    [],
  );
  return rows.filter(isOwnedGeneratedConcept);
}

export const conceptGenerationAdapter: GenerationAdapter<undefined> = {
  kind: CONCEPT_KIND,
  retiredBy: CONCEPT_RETIRED_BY,
  modelProduced: false,
  publishesInPlace: true,
  // Always include the owner concept slug so unmanaged Postgres acquires the page lock BEFORE readItems and planning (D7).
  lockKeys: (key, itemKeys) => {
    const slugs = [...new Set([conceptSlugOf(key), ...itemKeys])].sort();
    return slugs.map((slug) => ({ sourceId: key.sourceId, slug }));
  },
  async readInput(engine, key) {
    const slug = conceptSlugOf(key);
    const [{ atomPin, atomCount }, pageRows] = await Promise.all([
      readLiveConceptAtomState(engine, key.sourceId),
      readPageRows(engine, key.sourceId, `p.slug = $2`, [slug]),
    ]);
    const liveRow = pageRows.find((r) => !r.deleted && isOwnedGeneratedConcept(r));
    return conceptInputState(atomPin, atomCount, slug, liveRow ? pageIdentityHash(liveRow) : null);
  },
  async readItems(engine, key, itemKeys) {
    const slug = conceptSlugOf(key);
    const wanted = [...new Set([slug, ...itemKeys])];
    const rows = await readPageRows(engine, key.sourceId, `p.slug = ANY($2::text[])`, [wanted]);
    const out = new Map<string, ReturnType<typeof pageItemRow>>();
    for (const row of rows) {
      if (row.slug !== slug || !isOwnedGeneratedConcept(row)) continue;
      if (row.deleted) {
        const stamp = row.frontmatter?.retired_by;
        if (stamp !== CONCEPT_RETIRED_BY && stamp !== 'generation-restore') continue;
      }
      out.set(row.slug, pageItemRow(row, true));
    }
    return out;
  },
  legacyEvidence: async (_engine, _key, rows) => new Set(rows.filter((row) => row.owned && row.live && !row.segmented).map((row) => row.key)),
  async publishItems(_tx, key, items) {
    throw opError(
      'generation_live_conflict',
      `The concept generation of ${key.ownerKey} was not activated: ${items.slice(0, 5).map((item) => item.key).join(', ')} changed after synthesis read it; nothing was retired.`,
      'Nothing to do: every concept stays live, and the next synthesize_concepts run plans from the pages as they are.',
      { docs: 'docs/architecture/generations.md#publishing' },
    );
  },
  retireItems: (tx, key, itemKeys, retiredBy) => retireDerivedPagesInTransaction(tx, key.sourceId, itemKeys, retiredBy),
  restoreItem: (tx, key, itemKey, preimage) => importPageItem(tx, key.sourceId, itemKey, preimageMarkdown(preimage)),
  preimageIdentity,
  async proofHolds(engine, key, proof: EmptySourceProof) {
    const slug = conceptSlugOf(key);
    if (proof.kind !== 'originIneligible' || proof.reason !== CONCEPT_NO_ACTIVE_GROUPS_REASON) return false;
    const stem = slug.slice('concepts/'.length);
    const { counts } = await readLiveConceptAtomState(engine, key.sourceId);
    return (counts.get(stem) ?? 0) < CONCEPT_MIN_ATOMS;
  },
};
