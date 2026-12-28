/**
 * [ENG-8] Facts default-visibility resolver — the ONE helper behind every
 * "caller didn't say" visibility decision.
 *
 * The 'private' default used to be duplicated at four sites (backstop.ts
 * minion-payload + pipeline, operations.ts extract_facts + ontology_propose),
 * and the op-layer ternaries coerced ANY non-'world' value — including unset —
 * to 'private' before a config default could run. This module centralizes the
 * ladder:
 *
 *   explicit caller value ('private' | 'world')  — always wins
 *     → config key `facts.default_visibility`     — operator-set brain default
 *       → 'private'                               — fail-closed floor
 *
 * Security note (stated intent, per the eng review): setting
 * `facts.default_visibility = world` widens what remote/MCP callers can read
 * back through the hot-memory meta hook and turn_context — that is the
 * DELIBERATE single-principal posture bootstrap configures (CX-P1.1), not a
 * leak. Invalid or unreadable config always resolves 'private'.
 */

import type { BrainEngine, FactAttribution, FactRow } from '../engine.ts';
import { isRawOnlyFolderOrigin } from '../access/policy.ts';
import { hasReaders } from '../access/principals.ts';
import { folderRestricted, isDerivationPrivate, isPrivatePage, readHonorAliases, worldOnlyFacts } from '../search/private-visibility.ts';
import type { DedupVetoMode, DedupVetoResult } from './idf-veto.ts';

export type FactVisibility = 'private' | 'world';

export const FACTS_DEFAULT_VISIBILITY_KEY = 'facts.default_visibility';

/**
 * Resolve the brain-level default visibility for facts writes when the caller
 * did not specify one. Reads `facts.default_visibility` via engine.getConfig
 * (the extract.ts:isFactsExtractionEnabled precedent). Returns 'world' only on
 * an explicit, well-formed opt-in; anything else — unset, invalid, or a config
 * read failure — fails closed to 'private'.
 */
export async function resolveDefaultVisibility(engine: BrainEngine): Promise<FactVisibility> {
  try {
    const val = await engine.getConfig(FACTS_DEFAULT_VISIBILITY_KEY);
    if (val == null) return 'private';
    return val.trim().toLowerCase() === 'world' ? 'world' : 'private';
  } catch {
    return 'private'; // config read failure must never widen visibility
  }
}

/**
 * Op-layer param resolution shared by extract_facts and ontology_propose.
 * Contract (the :4468-ternary fix):
 *   - explicit 'world'  → 'world'  (caller wins)
 *   - explicit 'private'→ 'private' (caller wins — even over a world default)
 *   - unset (null/undefined) → resolveDefaultVisibility(engine)
 *   - any other garbage value → 'private' (fail-closed, matches the historic
 *     coercion for invalid input; only genuinely-unset reaches the config).
 */
export async function resolveVisibilityParam(
  engine: BrainEngine,
  value: unknown,
): Promise<FactVisibility> {
  if (value === 'world') return 'world';
  if (value === 'private') return 'private';
  if (value == null) return resolveDefaultVisibility(engine);
  return 'private';
}

/**
 * Facts derived from a page never take a broader visibility than that page: a
 * `visibility: private` page, a derived page that reads as private, a page
 * carrying a privacy marker (`access: private`, a private `confidentiality`) or
 * a page under a folder rule (`folder_restricted`, see tightenToStoredPage) yields private facts whatever the caller
 * or the brain default asked for.
 */
export function tightenToPage(visibility: FactVisibility, page: { type?: string | null; frontmatter?: unknown; folder_restricted?: boolean | null } | null | undefined): FactVisibility {
  return page && isDerivationPrivate(page) ? 'private' : visibility;
}

/** tightenToPage for a page of `sourceId` known by its slug, its folder restriction looked up (folderRestricted). */
export async function tightenToStoredPage(engine: Pick<BrainEngine, 'executeRaw' | 'isFolderRestricted'>, sourceId: string, visibility: FactVisibility,
  page: { slug: string; type?: string | null; frontmatter?: unknown }): Promise<FactVisibility> {
  return tightenToPage(visibility, { type: page.type, frontmatter: page.frontmatter, folder_restricted: await folderRestricted(engine, sourceId, page.slug) });
}

/** The visibility of a fact filed on page `slug` in a run that asked for `asked`: private on a page that is itself private. Each page is read once. */
export function visibilityByPage(engine: Pick<BrainEngine, 'executeRaw' | 'isFolderRestricted' | 'readPageSnapshot'>, sourceId: string, asked: FactVisibility): (slug: string | null) => Promise<FactVisibility> {
  const known = new Map<string, FactVisibility>();
  return async slug => {
    if (slug === null || asked === 'private') return asked;
    let visibility = known.get(slug);
    if (visibility === undefined) {
      const page = (await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true }))?.page;
      known.set(slug, visibility = page ? await tightenToStoredPage(engine, sourceId, asked, page) : asked);
    }
    return visibility;
  };
}

/**
 * GST-6589: whether `slug` in `sourceId` carries a derived-covering member-access
 * restriction (applied folder or exact page rule with `covers_derived !== false`,
 * pending coverage, unreadable access state, or frontmatter `readable_by`,
 * failing closed on lookup errors). Plain `visibility: private` pages and
 * `--raw-only` (`covers_derived: false`) pages without `readable_by` or an
 * overlapping covering rule return false so their derived facts stay unbound.
 */
export async function originAccessRestricted(
  engine: Pick<BrainEngine, 'isFolderRestricted' | 'readPageSnapshot' | 'executeRaw'>,
  sourceId: string,
  slug: string,
  frontmatter?: unknown,
): Promise<boolean> {
  if (await folderRestricted(engine, sourceId, slug)) {
    try {
      if (!await isRawOnlyFolderOrigin(engine, sourceId, slug)) return true;
    } catch {
      return true;
    }
  }
  if (frontmatter !== undefined) return hasReaders(frontmatter);
  try {
    const snap = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
    return snap ? hasReaders(snap.page.frontmatter) : false;
  } catch {
    return true;
  }
}

export interface OriginalDuplicateOptions {
  embedding?: Float32Array | null;
  embeddingModel?: string | null;
  lane?: string | null;
  remote?: boolean;
  excludePrivate?: boolean;
  canReadPrivateFacts?: boolean;
  dedupVetoMode?: DedupVetoMode;
  onVeto?: (result: DedupVetoResult) => void;
}

/**
 * GST-6589: read-only, drop-only duplicate check against an unrestricted
 * original subject under existing source, identity, attribution and visibility
 * rules. Fails closed when the original subject is access-restricted, hidden
 * from an excludePrivate caller, or the caller cannot read private facts, so
 * inaccessible IDs and existence are never disclosed and targets are never
 * mutated, superseded, or merged across restricted origins.
 */
export async function findUnrestrictedOriginalDuplicate(
  engine: BrainEngine,
  sourceId: string,
  fact: { entity_slug: string | null; fact: string; kind: FactRow['kind']; visibility: FactVisibility; attributed_to?: FactAttribution | null },
  originalSubject: string | null | undefined,
  opts: OriginalDuplicateOptions = {},
): Promise<number | null> {
  if (!originalSubject || originalSubject === fact.entity_slug) return null;
  const remote = opts.remote === true;
  const excludePrivate = opts.excludePrivate ?? remote;
  if (fact.visibility === 'private') {
    const canReadPrivate = opts.canReadPrivateFacts ?? (remote ? !worldOnlyFacts(true) : !excludePrivate || !worldOnlyFacts(true));
    if (!canReadPrivate) return null;
  }
  if (await originAccessRestricted(engine, sourceId, originalSubject)) return null;
  if (excludePrivate) {
    await readHonorAliases(engine);
    const visible = await engine.readPageSnapshot(originalSubject, { sourceId, includeDeleted: true, excludePrivate: true });
    if (!visible || isPrivatePage(visible.page)) return null;
  }
  const { decideSingleFact } = await import('./single-prepare.ts');
  const decision = await decideSingleFact(
    engine,
    sourceId,
    {
      entity_slug: originalSubject,
      fact: fact.fact,
      kind: fact.kind,
      visibility: fact.visibility,
      attributed_to: fact.attributed_to ?? null,
    },
    opts.embedding ?? null,
    opts.embeddingModel ?? null,
    opts.lane ?? null,
    {
      dropOnly: true,
      excludePrivate,
      dedupVetoMode: opts.dedupVetoMode,
      onVeto: opts.onVeto,
    },
  );
  const candidate = decision.candidate;
  if (!candidate) return null;
  if (candidate.source_markdown_slug && candidate.source_markdown_slug !== originalSubject
    && await originAccessRestricted(engine, sourceId, candidate.source_markdown_slug)) {
    return null;
  }
  return candidate.id;
}

/**
 * `remember` without a `visibility`: the v1 default is `world`, except where
 * that would widen what the caller is saving into. A private target page, an
 * operator's explicit private `facts.default_visibility` (any non-empty value
 * other than `world`, as the writeback posture reads it) or an unreadable
 * config resolve `private`.
 */
export async function resolveRememberVisibility(engine: BrainEngine, page: { type?: string | null; frontmatter?: unknown; folder_restricted?: boolean | null } | null | undefined): Promise<FactVisibility> {
  if (page && isDerivationPrivate(page)) return 'private';
  try {
    const raw = (await engine.getConfig(FACTS_DEFAULT_VISIBILITY_KEY))?.trim().toLowerCase() ?? '';
    return raw === '' || raw === 'world' ? 'world' : 'private';
  } catch {
    return 'private';
  }
}
