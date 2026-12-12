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

import type { BrainEngine } from '../engine.ts';
import { isRawOnlyFolderOrigin } from '../access/policy.ts';
import { hasReaders } from '../access/principals.ts';
import { folderRestricted, isDerivationPrivate } from '../search/private-visibility.ts';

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
