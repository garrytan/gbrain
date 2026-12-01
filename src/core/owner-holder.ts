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
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { ownerIdentity } from './identity/owner.ts';
import { isMissingSchemaObject } from './utils.ts';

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
    const candidateRows = await engine.executeRaw<{ alias: string | null; norm: string | null }>(
      `SELECT DISTINCT btrim(a) AS alias, lower(btrim(a)) AS norm
         FROM pages p,
              LATERAL jsonb_array_elements_text(p.frontmatter->'aliases') AS a
        WHERE p.slug = ANY($1::text[])
          AND p.deleted_at IS NULL
          AND p.frontmatter ? 'aliases'
          AND jsonb_typeof(p.frontmatter->'aliases') = 'array'
       UNION
       SELECT DISTINCT btrim(COALESCE(pa.alias_text, pa.alias_norm)) AS alias, pa.alias_norm AS norm
         FROM page_aliases pa
         JOIN pages p ON p.source_id = pa.source_id AND p.slug = pa.slug
        WHERE pa.slug = ANY($1::text[]) AND p.deleted_at IS NULL`,
      [targetSlugs],
    );
    const candidates: Array<{ alias: string; lower: string; norm: string }> = [];
    const seenAliases = new Set<string>();
    for (const row of candidateRows) {
      const alias = typeof row.alias === 'string' ? row.alias.trim() : '';
      if (!alias || NON_OWNER_ALIAS_DENYLIST.has(alias.toLowerCase()) || seenAliases.has(alias)) continue;
      seenAliases.add(alias);
      const lower = alias.toLowerCase();
      const norm = (typeof row.norm === 'string' && row.norm.trim() ? row.norm.trim().toLowerCase() : lower);
      candidates.push({ alias, lower, norm });
    }
    if (candidates.length === 0) return [];

    const lowerTargets = [...new Set(candidates.map((c) => c.lower))];
    const normTargets = [...new Set([...candidates.map((c) => c.norm), ...lowerTargets])];

    const collisionRows = await engine.executeRaw<{ norm: string | null }>(
      `SELECT DISTINCT other.alias_norm AS norm
         FROM page_aliases other
         JOIN pages op ON op.source_id = other.source_id AND op.slug = other.slug
        WHERE other.alias_norm = ANY($2::text[])
          AND op.deleted_at IS NULL
          AND NOT (op.slug = ANY($1::text[]))
       UNION
       SELECT DISTINCT lower(btrim(oa)) AS norm
         FROM pages op,
              LATERAL jsonb_array_elements_text(op.frontmatter->'aliases') AS oa
        WHERE op.deleted_at IS NULL
          AND NOT (op.slug = ANY($1::text[]))
          AND op.frontmatter ? 'aliases'
          AND jsonb_typeof(op.frontmatter->'aliases') = 'array'
          AND lower(btrim(oa)) = ANY($3::text[])`,
      [targetSlugs, normTargets, lowerTargets],
    );
    const colliding = new Set(
      collisionRows
        .map((r) => (typeof r.norm === 'string' ? r.norm.trim().toLowerCase() : ''))
        .filter((s) => s.length > 0),
    );
    return candidates
      .filter((c) => !colliding.has(c.lower) && !colliding.has(c.norm))
      .map((c) => c.alias)
      .sort();
  } catch (err) {
    // silent-read-ok: pre-alias schema without page_aliases/pages table has no aliases; real errors rethrow
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', ['page_aliases', 'pages'])) return [];
    throw err;
  }
}

/**
 * Resolve the brain owner's canonical holder label and equivalent alias holder
 * strings for calibration / scorecard / brainstorm reads.
 *
 * Trust boundary (fail-closed): only explicit `remote: false` (trusted local
 * CLI / admin / cycle callers) queries `ownerIdentity(engine)` and personal
 * alias tables; `remote: true` or omitted `remote` consults only `override` /
 * `configValue` / `'self'`.
 */
export async function resolveOwnerHolders(
  engine: BrainEngine,
  opts: { override?: string | null; configValue?: string | null; remote?: boolean } = {},
): Promise<ResolvedOwnerHolder> {
  const override = typeof opts.override === 'string' ? opts.override.trim() || undefined : undefined;
  if (override && override !== DEFAULT_OWNER_HOLDER) {
    return { canonical: override, holders: [override], source: 'override', isOwner: false };
  }

  let rawConfig = opts.configValue;
  if (rawConfig === undefined && typeof engine.getConfig === 'function') {
    try {
      rawConfig = await engine.getConfig('emotional_weight.user_holder');
    } catch (err) {
      // silent-read-ok: pre-config schema has no emotional_weight.user_holder override; real errors rethrow
      rethrowCapabilityRefusal(err);
      if (!isMissingSchemaObject(err, 'table', 'config')) throw err;
      rawConfig = null;
    }
  }
  const configured = typeof rawConfig === 'string' ? rawConfig.trim() || null : null;
  const configuredNonSelf = configured && configured !== DEFAULT_OWNER_HOLDER ? configured : null;

  if (opts.remote !== false) {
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
    } catch (err) {
      // silent-read-ok: pre-access schema without access_members/config/pages stays on configured value or 'self'; real errors rethrow
      rethrowCapabilityRefusal(err);
      if (!isMissingSchemaObject(err, 'table', ['access_members', 'config', 'pages'])) throw err;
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

  const ordered = new Set<string>([canonical]);
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    if (NON_OWNER_ALIAS_DENYLIST.has(trimmed.toLowerCase())) return;
    ordered.add(trimmed);
  };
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
