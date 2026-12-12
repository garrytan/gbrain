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
import { lacksRawSql } from './engine-capabilities.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { ownerIdentity } from './identity/owner.ts';
import { normalizeAlias } from './search/alias-normalize.ts';
import { isMissingSchemaObject } from './utils.ts';
import { backgroundChatPermittedSql, checkBackgroundChatSource } from './background-chat-policy.ts';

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
  /** Source id of the resolved owner entity page, when backed by a page. */
  ownerEntitySourceId?: string | null;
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

async function readUniqueOwnerAliases(
  engine: BrainEngine,
  targetSlugs: string[],
  ownerSourceId: string | null = null,
  requireBackgroundChatPermitted = false,
): Promise<string[]> {
  if (targetSlugs.length === 0 || lacksRawSql(engine) || typeof engine.executeRaw !== 'function') return [];
  try {
    const bgFilter = requireBackgroundChatPermitted ? ` AND ${backgroundChatPermittedSql('p.source_id')}` : '';
    const sourceFilter = `${ownerSourceId ? ' AND p.source_id = $2' : ''}${bgFilter}`;
    const candidateParams: unknown[] = ownerSourceId ? [targetSlugs, ownerSourceId] : [targetSlugs];
    const candidateRows = await engine.executeRaw<{ alias: string | null; norm: string | null }>(
      `SELECT DISTINCT btrim(a) AS alias, lower(btrim(a)) AS norm
         FROM pages p
         JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE,
              LATERAL jsonb_array_elements_text(p.frontmatter->'aliases') AS a
        WHERE p.slug = ANY($1::text[])
          AND p.deleted_at IS NULL
          AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine')
          AND p.frontmatter ? 'aliases'
          AND jsonb_typeof(p.frontmatter->'aliases') = 'array'${sourceFilter}
       UNION
       SELECT DISTINCT btrim(COALESCE(pa.alias_text, pa.alias_norm)) AS alias, pa.alias_norm AS norm
         FROM page_aliases pa
         JOIN pages p ON p.source_id = pa.source_id AND p.slug = pa.slug
         JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE
        WHERE pa.slug = ANY($1::text[])
          AND pa.origin = 'frontmatter'
          AND p.deleted_at IS NULL
          AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine')${sourceFilter}`,
      candidateParams,
    );
    const candidates: Array<{ alias: string; lower: string; norm: string }> = [];
    const seenAliases = new Set<string>();
    for (const row of candidateRows) {
      const alias = typeof row.alias === 'string' ? row.alias.trim() : '';
      if (!alias || alias.includes('/') || NON_OWNER_ALIAS_DENYLIST.has(alias.toLowerCase()) || seenAliases.has(alias)) continue;
      seenAliases.add(alias);
      const lower = alias.toLowerCase();
      const canonicalNorm = normalizeAlias(alias) || lower;
      const norm = (typeof row.norm === 'string' && row.norm.trim() ? normalizeAlias(row.norm) || row.norm.trim().toLowerCase() : canonicalNorm);
      candidates.push({ alias, lower, norm });
    }
    if (candidates.length === 0) return [];

    const lowerTargets = [...new Set(candidates.map((c) => c.lower))];
    const normTargets = [...new Set([...candidates.map((c) => c.norm), ...candidates.map((c) => normalizeAlias(c.alias) || c.lower), ...lowerTargets])];

    const collisionRows = await engine.executeRaw<{ norm: string | null }>(
      `SELECT DISTINCT other.alias_norm AS norm
         FROM page_aliases other
         JOIN pages op ON op.source_id = other.source_id AND op.slug = other.slug
         JOIN sources os ON os.id = op.source_id AND os.archived IS NOT TRUE
        WHERE other.alias_norm = ANY($2::text[])
          AND op.deleted_at IS NULL
          AND NOT (COALESCE(op.frontmatter, '{}'::jsonb) ? 'quarantine')
          AND NOT (op.slug = ANY($1::text[]))
       UNION
       SELECT DISTINCT lower(btrim(oa)) AS norm
         FROM pages op
         JOIN sources os ON os.id = op.source_id AND os.archived IS NOT TRUE,
              LATERAL jsonb_array_elements_text(op.frontmatter->'aliases') AS oa
        WHERE op.deleted_at IS NULL
          AND NOT (COALESCE(op.frontmatter, '{}'::jsonb) ? 'quarantine')
          AND NOT (op.slug = ANY($1::text[]))
          AND op.frontmatter ? 'aliases'
          AND jsonb_typeof(op.frontmatter->'aliases') = 'array'
          AND lower(btrim(oa)) = ANY($3::text[])`,
      [targetSlugs, normTargets, lowerTargets],
    );
    const colliding = new Set<string>();
    for (const r of collisionRows) {
      if (typeof r.norm !== 'string') continue;
      const trimmed = r.norm.trim().toLowerCase();
      if (!trimmed) continue;
      colliding.add(trimmed);
      const n = normalizeAlias(trimmed);
      if (n) colliding.add(n);
    }
    return candidates
      .filter((c) => !colliding.has(c.lower) && !colliding.has(c.norm) && !colliding.has(normalizeAlias(c.alias) || c.lower))
      .map((c) => c.alias)
      .sort();
  } catch (err) {
    // silent-read-ok: pre-alias/pre-v206 schema without page_aliases/sources/alias_text/origin has no aliases; real errors rethrow
    rethrowCapabilityRefusal(err);
    if (
      isMissingSchemaObject(err, 'table', ['page_aliases', 'pages', 'sources'])
      || isMissingSchemaObject(err, 'column', ['alias_text', 'origin'])
    ) {
      return [];
    }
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
  opts: { override?: string | null; configValue?: string | null; remote?: boolean; requireBackgroundChatPermitted?: boolean } = {},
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
  let ownerEntitySourceId: string | null = null;
  let ownerMember: string | null = null;

  if (!lacksRawSql(engine) && typeof engine.executeRaw === 'function') {
    try {
      const identity = await ownerIdentity(engine);
      const idMember = identity.member;
      let idEntitySlug: string | null = null;
      let idEntitySourceId: string | null = null;
      const bgOnly = opts.requireBackgroundChatPermitted === true;
      if (identity.entity.basis === 'identifier_page') {
        const candidateSourceId = identity.entity.source_id ?? 'default';
        const allowed = !bgOnly || (await checkBackgroundChatSource(engine, candidateSourceId)).permitted;
        if (allowed) {
          idEntitySlug = identity.entity.slug;
          idEntitySourceId = identity.entity.source_id ?? null;
        }
      } else if (idMember) {
        const candidateSlug = `people/${idMember}`;
        const bgSql = bgOnly ? ` AND ${backgroundChatPermittedSql('p.source_id')}` : '';
        const personRows = await engine.executeRaw<{ slug: string; source_id: string }>(
          `SELECT p.slug, p.source_id
             FROM pages p
             JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE
            WHERE p.slug = $1
              AND p.deleted_at IS NULL
              AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine')${bgSql}
            ORDER BY p.source_id ASC
            LIMIT 1`,
          [candidateSlug],
        );
        if (personRows.length > 0 && personRows[0]?.slug === candidateSlug) {
          idEntitySlug = candidateSlug;
          idEntitySourceId = personRows[0].source_id ?? null;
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
        ownerEntitySourceId = idEntitySourceId;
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
      // silent-read-ok: pre-access/pre-v308 schema without access tables or member columns stays on configured value or 'self'; real errors rethrow
      rethrowCapabilityRefusal(err);
      if (
        !isMissingSchemaObject(err, 'table', ['access_members', 'access_group_members', 'access_member_sources', 'access_member_links', 'sources', 'config', 'pages'])
        && !isMissingSchemaObject(err, 'column', ['email', 'kind', 'labelled_only'])
      ) {
        throw err;
      }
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
  for (const alias of await readUniqueOwnerAliases(engine, aliasTargets, ownerEntitySourceId, opts.requireBackgroundChatPermitted === true)) {
    add(alias);
  }

  return {
    canonical,
    holders: [...ordered],
    source,
    isOwner: true,
    ...(ownerEntitySourceId ? { ownerEntitySourceId } : {}),
  };
}
