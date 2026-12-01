/**
 * Canonical holder string for "the brain owner," resolved in ONE place so the
 * calibration / think / doctor / brainstorm / takes defaults stop disagreeing.
 *
 * The default matches the consolidate facts→takes writer
 * (src/core/cycle/phases/consolidate.ts: holder:'self') and docs/takes-vs-facts.md.
 * Do NOT introduce a fourth literal — three already exist historically
 * ('garry', 'system', 'self'); this is the source of truth.
 *
 * `resolveOwnerHolders` resolves the canonical owner slug (explicit config
 * `emotional_weight.user_holder`, else trusted-local `ownerIdentity(engine)` /
 * `access.owner_member`, else `'self'`) and collects equivalent owner holder
 * aliases (canonical slug, `'self'`, owner basename, and unique person-page
 * aliases) so owner takes recorded under `people/<owner>`, `<owner>`, unique
 * aliases, or `'self'` aggregate cleanly on local reads without leaking owner
 * identity to untrusted remote callers.
 */
import type { BrainEngine } from './engine.ts';
import { ownerIdentity } from './identity/owner.ts';

export const DEFAULT_OWNER_HOLDER = 'self';

const NON_OWNER_ALIAS_DENYLIST = new Set(['world', 'brain']);

export function resolveOwnerHolder(
  opts: { override?: string | null; configValue?: string | null },
): string {
  return opts.override ?? opts.configValue ?? DEFAULT_OWNER_HOLDER;
}

export interface ResolvedOwnerHolder {
  /** Primary canonical holder label (e.g. 'people/alice-example', configured value, or 'self'). */
  canonical: string;
  /** Deduplicated equivalent holder strings to aggregate on reads (canonical first). */
  holders: string[];
  /** How the canonical holder was resolved. */
  source: 'override' | 'config' | 'owner_identity' | 'owner_member' | 'default';
  /** True when the request targets the brain owner (no explicit non-'self' override). */
  isOwner: boolean;
}

function ownerBasename(slug: string): string | null {
  if (slug.startsWith('people/')) {
    const base = slug.slice('people/'.length).trim();
    return base && !base.includes('/') ? base : null;
  }
  if (slug.startsWith('memory/members/')) {
    const base = slug.slice('memory/members/'.length).trim();
    return base && !base.includes('/') ? base : null;
  }
  return null;
}

async function readUniqueOwnerAliases(engine: BrainEngine, targetSlugs: string[]): Promise<string[]> {
  if (targetSlugs.length === 0 || typeof engine.executeRaw !== 'function') return [];
  try {
    const rows = await engine.executeRaw<{ alias: string | null }>(
      `WITH target_aliases AS (
         SELECT DISTINCT btrim(a) AS alias
           FROM pages p,
                LATERAL jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(p.frontmatter->'aliases') = 'array' THEN p.frontmatter->'aliases' ELSE '[]'::jsonb END
                ) AS a
          WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL
         UNION
         SELECT DISTINCT btrim(COALESCE(pa.alias_text, pa.alias_norm)) AS alias
           FROM page_aliases pa
           JOIN pages p ON p.source_id = pa.source_id AND p.slug = pa.slug
          WHERE pa.slug = ANY($1::text[]) AND p.deleted_at IS NULL
       )
       SELECT ta.alias
         FROM target_aliases ta
        WHERE ta.alias IS NOT NULL AND ta.alias <> ''
          AND NOT EXISTS (
            SELECT 1 FROM page_aliases other
             JOIN pages op ON op.source_id = other.source_id AND op.slug = other.slug
            WHERE lower(COALESCE(other.alias_text, other.alias_norm)) = lower(ta.alias)
              AND op.deleted_at IS NULL
              AND NOT (op.slug = ANY($1::text[]))
          )
          AND NOT EXISTS (
            SELECT 1 FROM pages op
            WHERE op.deleted_at IS NULL
              AND NOT (op.slug = ANY($1::text[]))
              AND jsonb_typeof(op.frontmatter->'aliases') = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(op.frontmatter->'aliases') AS oa
                WHERE lower(btrim(oa)) = lower(ta.alias)
              )
          )
        ORDER BY ta.alias`,
      [targetSlugs],
    );
    return rows
      .map((r) => (typeof r.alias === 'string' ? r.alias.trim() : ''))
      .filter((a) => a.length > 0 && !NON_OWNER_ALIAS_DENYLIST.has(a.toLowerCase()));
  } catch {
    return [];
  }
}

/**
 * Resolve the brain owner's canonical holder label and equivalent alias holder
 * strings for calibration / scorecard / brainstorm reads.
 *
 * Trust boundary: when `remote === true`, `ownerIdentity(engine)` and personal
 * alias tables are never queried — only `override` / `configValue` / `'self'`
 * are consulted.
 */
export async function resolveOwnerHolders(
  engine: BrainEngine,
  opts: { override?: string | null; configValue?: string | null; remote?: boolean } = {},
): Promise<ResolvedOwnerHolder> {
  const override = opts.override?.trim() || undefined;
  if (override && override !== DEFAULT_OWNER_HOLDER) {
    return { canonical: override, holders: [override], source: 'override', isOwner: false };
  }

  let rawConfig = opts.configValue;
  if (rawConfig === undefined && typeof engine.getConfig === 'function') {
    try {
      rawConfig = await engine.getConfig('emotional_weight.user_holder');
    } catch {
      rawConfig = null;
    }
  }
  const configured = rawConfig?.trim() || null;
  const configuredNonSelf = configured && configured !== DEFAULT_OWNER_HOLDER ? configured : null;

  if (opts.remote === true) {
    if (configuredNonSelf) {
      return {
        canonical: configuredNonSelf,
        holders: [configuredNonSelf, DEFAULT_OWNER_HOLDER],
        source: 'config',
        isOwner: true,
      };
    }
    return {
      canonical: DEFAULT_OWNER_HOLDER,
      holders: [DEFAULT_OWNER_HOLDER],
      source: 'default',
      isOwner: true,
    };
  }

  let canonical: string | null = configuredNonSelf;
  let source: ResolvedOwnerHolder['source'] = canonical ? 'config' : 'default';
  let ownerEntitySlug: string | null = null;
  let ownerMember: string | null = null;

  if (typeof engine.executeRaw === 'function') {
    try {
      const identity = await ownerIdentity(engine);
      const idMember = identity.member;
      let idEntitySlug: string | null = null;
      if (identity.entity.basis === 'identifier_page') {
        idEntitySlug = identity.entity.slug;
      } else if (idMember) {
        const candidateSlug = `people/${idMember}`;
        const personRows = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM pages WHERE slug = $1 AND deleted_at IS NULL LIMIT 1`,
          [candidateSlug],
        );
        if (personRows.length > 0 && personRows[0]?.slug === candidateSlug) {
          idEntitySlug = candidateSlug;
        }
      }

      const idMatchesConfigured = !canonical
        || canonical === idEntitySlug
        || canonical === idMember
        || (idEntitySlug != null && canonical === ownerBasename(idEntitySlug))
        || (idMember != null && canonical === `people/${idMember}`);

      if (idMatchesConfigured) {
        ownerMember = idMember;
        ownerEntitySlug = idEntitySlug;
        if (!canonical) {
          if (identity.entity.basis === 'identifier_page' && idEntitySlug) {
            canonical = idEntitySlug;
            source = 'owner_identity';
          } else if (idEntitySlug) {
            canonical = idEntitySlug;
            source = 'owner_member';
          } else if (idMember) {
            canonical = idMember;
            source = 'owner_member';
          }
        }
      }
    } catch {
      // Mock engine or pre-access schema — stay on configured value or 'self'.
    }
  }

  if (!canonical) {
    return {
      canonical: DEFAULT_OWNER_HOLDER,
      holders: [DEFAULT_OWNER_HOLDER],
      source: 'default',
      isOwner: true,
    };
  }

  const ordered = new Set<string>();
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    if (NON_OWNER_ALIAS_DENYLIST.has(trimmed.toLowerCase())) return;
    ordered.add(trimmed);
  };

  add(canonical);
  add(DEFAULT_OWNER_HOLDER);
  add(ownerEntitySlug);
  add(ownerBasename(canonical));
  if (ownerEntitySlug) add(ownerBasename(ownerEntitySlug));
  if (ownerMember) {
    add(ownerMember);
    if (!ownerEntitySlug || ownerEntitySlug === `people/${ownerMember}`) {
      add(`people/${ownerMember}`);
    }
  }

  const aliasTargets = [...new Set([canonical, ownerEntitySlug].filter((s): s is string => Boolean(s && s.includes('/'))))];
  for (const alias of await readUniqueOwnerAliases(engine, aliasTargets)) {
    add(alias);
  }

  return {
    canonical,
    holders: [...ordered],
    source,
    isOwner: true,
  };
}
