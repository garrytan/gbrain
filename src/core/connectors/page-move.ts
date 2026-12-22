/**
 * Connector sync page-move preservation (#13087).
 *
 * When a connector item (Google Calendar event, Google Contact, Apple Contact,
 * or Gmail thread) derives a new slug on update, the replacement lands at the
 * new slug before the old page is retired. This module carries privacy labels
 * and migrates brain-added state (facts with intact trust tiers, added tags,
 * timeline rows, manual/typed links + dated transitions, takes, open loops,
 * and rename aliases) onto the replacement page via the shared rename-alias
 * seam (src/core/page-state/rename-alias.ts), without duplicating its table
 * list.
 */
import { dump as yamlDump } from 'js-yaml';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { recordRenameAlias, moveSlugBindings, movePageIdReferences } from '../page-state/rename-alias.ts';
import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { isPrivatePage, isPrivacyPrivatePage } from '../search/private-visibility.ts';
import { readLabelGuardTiers } from '../engine-sql/c1-privacy.ts';
import { isTrustTier, maxTrust } from '../trust/tier.ts';
import { withPrivateVisibility } from '../google/google-render.ts';
import { readersLeftBehind } from '../access/policy.ts';
import { NOBODY, normalizeReaders } from '../access/principals.ts';
import { opError } from '../ops/contract.ts';

export const CARRIED_PRIVACY_KEYS = [
  'readable_by',
  'readers',
  'private_reason',
  'access',
  'confidentiality',
  'pinned_question',
] as const;

type PrivacyPageLike = { type: string; frontmatter?: unknown } | null | undefined;

/** Carry privacy class and access-label frontmatter from a prior or moved page without fabricating visibility: private on readable_by-only or alias-private pages. */
export function applyCarriedPrivacyFrontmatter(source: PrivacyPageLike, target: Record<string, unknown>): void {
  if (!source || !isPrivatePage(source)) return;
  const fm = (source.frontmatter ?? {}) as Record<string, unknown>;
  for (const key of CARRIED_PRIVACY_KEYS) {
    if (fm[key] !== undefined && target[key] === undefined) {
      target[key] = fm[key];
    }
  }
  if (isPrivacyPrivatePage(source) && (fm.visibility === 'private' || !isPrivacyPrivatePage({ type: source.type, frontmatter: target }))) {
    target.visibility = 'private';
  }
}

/**
 * Carry privacy class and access-label frontmatter keys from source into
 * markdown without touching the body text or fabricating visibility: private
 * on readable_by-only or alias-private pages.
 */
export function carryPrivacyIntoMarkdown(source: PrivacyPageLike, markdown: string): string {
  if (!source || !isPrivatePage(source)) return markdown;
  const fm = (source.frontmatter ?? {}) as Record<string, unknown>;
  const carried: Record<string, unknown> = {};
  for (const key of CARRIED_PRIVACY_KEYS) {
    if (fm[key] !== undefined) carried[key] = fm[key];
  }
  const rawMatch = /^---\n([\s\S]*?)\n---(\n|$)/.exec(markdown);
  let existingFm: Record<string, unknown> | null = {};
  if (rawMatch) {
    try {
      const loaded = loadBoundedYaml(rawMatch[1]!);
      existingFm = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? (loaded as Record<string, unknown>) : {};
    } catch { // silent-read-ok: malformed frontmatter fails closed to adding visibility: private
      existingFm = null;
    }
  }
  const addedCarried: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(carried)) {
    if (!rawMatch || !new RegExp(`^${key}\\s*:`, 'm').test(rawMatch[1]!)) {
      addedCarried[key] = val;
    }
  }
  const effectiveFm = existingFm ? { ...existingFm, ...addedCarried } : null;
  const needVisibility = isPrivacyPrivatePage(source)
    && (fm.visibility === 'private' || !effectiveFm || !isPrivacyPrivatePage({ type: source.type, frontmatter: effectiveFm }));
  const out = needVisibility ? withPrivateVisibility(markdown) : markdown;
  const match = /^---\n([\s\S]*?)\n---(\n|$)/.exec(out);
  if (!match) {
    if (Object.keys(carried).length === 0) return out;
    const dumped = yamlDump(carried, { lineWidth: -1, noRefs: true }).trimEnd();
    return `---\n${dumped}\n---\n${out}`;
  }
  const existingBlock = match[1]!;
  const extra: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(carried)) {
    const keyRe = new RegExp(`^${key}\\s*:`, 'm');
    if (!keyRe.test(existingBlock)) extra[key] = val;
  }
  if (Object.keys(extra).length === 0) return out;
  const dumped = yamlDump(extra, { lineWidth: -1, noRefs: true }).trimEnd();
  return `---\n${existingBlock}\n${dumped}\n---${out.slice(match[0].length - match[2]!.length)}`;
}

/**
 * Access rules cover slugs, so a move can leave them behind. Returns `page` with `readable_by` naming the readers those
 * rules allowed (within any it already names; nobody when none are left), for the privacy carry to write onto `toSlug`.
 */
export async function withReadersLeftBehind<T extends { frontmatter?: unknown }>(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  page: T,
  fromSlug: string,
  toSlug: string,
): Promise<T> {
  const left = await readersLeftBehind(engine, sourceId, fromSlug, toSlug);
  if (!left) return page;
  const own = normalizeReaders(page.frontmatter);
  const readers = own ? left.filter((p) => own.includes(p)) : left;
  return { ...page, frontmatter: { ...(page.frontmatter ?? {}) as Record<string, unknown>, readable_by: readers.length ? readers : [NOBODY] } };
}

/** Refuses, inside the transaction that moves the memory, a replacement readable by anyone the rules over `fromSlug` keep out (a rule added after the render was labelled). */
export async function assertMoveKeepsReaders(tx: Pick<BrainEngine, 'executeRaw' | 'getPage'>, sourceId: string, fromSlug: string, toSlug: string): Promise<void> {
  const left = await readersLeftBehind(tx, sourceId, fromSlug, toSlug);
  if (!left) return;
  const readers = normalizeReaders((await tx.getPage(toSlug, { sourceId }))?.frontmatter);
  if (readers?.every((p) => p === NOBODY || left.includes(p))) return;
  throw opError('access_policy_pending', `An access rule over ${fromSlug} in ${sourceId} changed while the page was moving to ${toSlug}, so its memory was not moved.`,
    `The next sync of ${sourceId} labels ${toSlug} with the rule's readers and finishes the move.`);
}

/** Carry brain-added tags into markdown frontmatter without rewriting the body text. */
export function carryTagsIntoMarkdown(extraTags: readonly string[], markdown: string): string {
  if (extraTags.length === 0) return markdown;
  const match = /^---\n([\s\S]*?)\n---(\n|$)/.exec(markdown);
  if (!match) {
    const dumped = yamlDump({ tags: [...new Set(extraTags)].sort() }, { lineWidth: -1, noRefs: true }).trimEnd();
    return `---\n${dumped}\n---\n${markdown}`;
  }
  const fmText = match[1]!;
  let parsedFm: Record<string, unknown>;
  try {
    const loaded = loadBoundedYaml(fmText);
    parsedFm = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? (loaded as Record<string, unknown>) : {};
  } catch {
    return markdown;
  }
  const existing = Array.isArray(parsedFm.tags) ? parsedFm.tags.map(String) : [];
  const merged = [...new Set([...existing, ...extraTags])].sort();
  if (merged.length === existing.length && merged.every((t, i) => existing[i] === t)) return markdown;
  const updated = yamlDump({ ...parsedFm, tags: merged }, { lineWidth: -1, noRefs: true }).trimEnd();
  return `---\n${updated}\n---${markdown.slice(match[0].length - match[2]!.length)}`;
}

type MoveTx = Pick<BrainEngine, 'executeRaw' | 'transaction' | 'readTransactionSettings' | 'applyTransactionSettings'>;

async function runMoveStatements(
  tx: Pick<BrainEngine, 'executeRaw'>,
  statements: ReadonlyArray<readonly [sql: string, params: readonly unknown[]]>,
): Promise<void> {
  for (const [sql, params] of statements) {
    await tx.executeRaw(sql, [...params]);
  }
}

async function runOptionalSavepoint(
  tx: MoveTx,
  tables: readonly string[],
  columns: readonly string[],
  fn: (sp: Pick<BrainEngine, 'executeRaw'>) => Promise<void>,
): Promise<void> {
  try {
    await tx.transaction(async (sp) => fn(sp));
  } catch (error) {
    if (
      !isMissingSchemaObject(error, 'table', [...tables]) &&
      !(columns.length > 0 && isMissingSchemaObject(error, 'column', [...columns]))
    ) {
      throw error;
    }
  }
}

/** Read brain-added (non-frontmatter) tags on a page id, for canonical file carry on move. */
export async function readNonFrontmatterTags(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pageId: number,
): Promise<string[]> {
  const rows = await engine.executeRaw<{ tag: string }>(
    "SELECT tag FROM tags WHERE page_id = $1 AND tag_source IS DISTINCT FROM 'frontmatter' ORDER BY tag",
    [pageId],
  );
  return rows.map((r) => r.tag);
}

/**
 * Read privacy label rows for slug (and optionally movedFrom) in a single query.
 * Prefers the live page at slug; falls back to movedFrom when slug has no live row. While movedFrom is live, the
 * readers its access rules allow and slug's do not are added (withReadersLeftBehind).
 */
export async function readPrivacySourceForMove(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  slug: string,
  movedFrom?: string,
): Promise<{ type: string; frontmatter: unknown } | null> {
  const slugs = movedFrom && movedFrom !== slug ? [slug, movedFrom] : [slug];
  const rows = await engine.executeRaw<{ slug: string; type: string; frontmatter: unknown }>(
    'SELECT slug, type, frontmatter FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL',
    [sourceId, slugs],
  );
  const moved = rows.find((r) => r.slug === movedFrom && r.slug !== slug);
  const row = rows.find((r) => r.slug === slug) ?? moved ?? null;
  return row && moved ? withReadersLeftBehind(engine, sourceId, row, moved.slug, slug) : row;
}

/**
 * Migrate all brain-added state and rename lineage from fromSlug to toSlug
 * inside the caller's transaction. Delegates core rename aliases, slug-keyed
 * bindings (facts with withTrustKeep, withdrawals, page_aliases, secrets,
 * files), and page-id references (links, timeline_entries, page_versions,
 * holds, files, secrets) to src/core/page-state/rename-alias.ts, then
 * idempotently carries connector-relevant additions (tags preserving
 * tag_source, takes, link_transitions + link_relationships, open_loops, and
 * take_proposals).
 */
export async function migrateMovedConnectorPage(
  tx: MoveTx,
  sourceId: string,
  fromSlug: string,
  toSlug: string,
  ids?: { fromPageId?: number; toPageId?: number; preserveSourceTags?: boolean; clearStaleTargetTags?: boolean; keepTargetTags?: readonly string[] },
): Promise<void> {
  if (!fromSlug || !toSlug || fromSlug === toSlug) return;

  await recordRenameAlias(tx, sourceId, fromSlug, toSlug);
  await moveSlugBindings(tx, sourceId, fromSlug, toSlug);

  let fromPageId = ids?.fromPageId;
  let toPageId = ids?.toPageId;
  if (fromPageId == null || toPageId == null) {
    const rows = await tx.executeRaw<{ id: number; slug: string }>(
      'SELECT id, slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL',
      [sourceId, [fromSlug, toSlug]],
    );
    fromPageId ??= rows.find((r) => r.slug === fromSlug)?.id;
    toPageId ??= rows.find((r) => r.slug === toSlug)?.id;
  }

  if (fromPageId != null && toPageId != null && Number(fromPageId) !== Number(toPageId)) {
    const srcId = Number(fromPageId);
    const dstId = Number(toPageId);

    let relationshipKeys: RelationshipKey[] = [];
    await runOptionalSavepoint(tx, ['links', 'link_transitions', 'link_relationships'], [], async (sp) => {
      const linkKeys = await sp.executeRaw<{ from_page_id: number; to_page_id: number; link_type: string }>(
        `SELECT from_page_id, to_page_id, link_type FROM links
          WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1
         UNION
         SELECT from_page_id, to_page_id, link_type FROM link_transitions
          WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1`,
        [srcId],
      );
      relationshipKeys = linkKeys.map((k) => ({
        from_page_id: Number(k.from_page_id) === srcId ? dstId : Number(k.from_page_id),
        to_page_id: Number(k.to_page_id) === srcId ? dstId : Number(k.to_page_id),
        link_type: k.link_type,
      }));
    });

    await movePageIdReferences(tx, srcId, dstId);

    await runOptionalSavepoint(tx, ['page_label_guards', 'trust_proposals'], [], async (sp) => {
      const srcGuard = await readLabelGuardTiers(sp, srcId);
      const srcTiers = [srcGuard.owner_set, ...srcGuard.priors].filter(isTrustTier);
      if (srcTiers.length === 0) return;
      const dstGuard = await readLabelGuardTiers(sp, dstId);
      const existingDst = [dstGuard.owner_set, ...dstGuard.priors].filter(isTrustTier);
      const carriedTier = maxTrust(srcTiers[0]!, ...srcTiers.slice(1), ...existingDst);
      await runMoveStatements(sp, [[
        `INSERT INTO page_label_guards (page_id, tier) VALUES ($1, $2)
         ON CONFLICT (page_id) DO UPDATE SET tier = EXCLUDED.tier, set_at = now()`,
        [dstId, carriedTier],
      ]]);
    });

    await runMoveStatements(tx, [
      ...(ids?.clearStaleTargetTags
        ? [['DELETE FROM tags WHERE page_id = $1 AND NOT (tag = ANY($2::text[]))', [dstId, [...(ids.keepTargetTags ?? [])]]] as const]
        : []),
      [
        `INSERT INTO tags (page_id, tag, tag_source)
         SELECT $2, tag, tag_source FROM tags
          WHERE page_id = $1 AND tag_source IS DISTINCT FROM 'frontmatter'
         ON CONFLICT (page_id, tag) DO UPDATE
           SET tag_source = CASE
             WHEN tags.tag_source = 'added' OR EXCLUDED.tag_source = 'added' THEN 'added'
             WHEN tags.tag_source IS NULL OR EXCLUDED.tag_source IS NULL THEN COALESCE(tags.tag_source, EXCLUDED.tag_source)
             ELSE tags.tag_source
           END`,
        [srcId, dstId],
      ],
      ...(ids?.preserveSourceTags
        ? []
        : [["DELETE FROM tags WHERE page_id = $1 AND tag_source IS DISTINCT FROM 'frontmatter'", [srcId]] as const]),
      [
        `DELETE FROM takes d WHERE d.page_id = $2
           AND ($3::boolean OR EXISTS (SELECT 1 FROM takes s WHERE s.page_id = $1 AND s.row_num = d.row_num))`,
        [srcId, dstId, Boolean(ids?.clearStaleTargetTags)],
      ],
      ['UPDATE takes SET page_id = $2 WHERE page_id = $1', [srcId, dstId]],
    ]);

    await runOptionalSavepoint(tx, ['link_transitions', 'link_relationships'], ['link_source'], async (sp) => {
      await runMoveStatements(sp, [
        [
          `DELETE FROM link_transitions s WHERE s.from_page_id = $1
             AND EXISTS (SELECT 1 FROM link_transitions o
               WHERE o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id
                 AND o.from_page_id = $2 AND o.to_page_id = s.to_page_id
                 AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source
                 AND o.kind = s.kind AND o.occurred_on = s.occurred_on AND o.producer = s.producer)`,
          [srcId, dstId],
        ],
        ['UPDATE link_transitions SET from_page_id = $2 WHERE from_page_id = $1', [srcId, dstId]],
        [
          `DELETE FROM link_transitions s WHERE s.to_page_id = $1
             AND EXISTS (SELECT 1 FROM link_transitions o
               WHERE o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id
                 AND o.from_page_id = s.from_page_id AND o.to_page_id = $2
                 AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source
                 AND o.kind = s.kind AND o.occurred_on = s.occurred_on AND o.producer = s.producer)`,
          [srcId, dstId],
        ],
        ['UPDATE link_transitions SET to_page_id = $2 WHERE to_page_id = $1', [srcId, dstId]],
        [
          `DELETE FROM link_transitions s WHERE s.origin_page_id = $1
             AND EXISTS (SELECT 1 FROM link_transitions o
               WHERE o.origin_page_id = $2
                 AND o.from_page_id = s.from_page_id AND o.to_page_id = s.to_page_id
                 AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source
                 AND o.kind = s.kind AND o.occurred_on = s.occurred_on AND o.producer = s.producer)`,
          [srcId, dstId],
        ],
        ['UPDATE link_transitions SET origin_page_id = $2 WHERE origin_page_id = $1', [srcId, dstId]],
      ]);
      if (relationshipKeys.length > 0) {
        await refreshRelationships(sp, relationshipKeys);
      }
    });
  }

  await runOptionalSavepoint(tx, ['open_loops'], [], async (sp) => {
    await runMoveStatements(sp, [
      ['UPDATE open_loops SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2', [sourceId, fromSlug, toSlug]],
    ]);
  });
  let movedCounterpartyBySource = false;
  await runOptionalSavepoint(tx, ['open_loops'], ['counterparty_source_id'], async (sp) => {
    await runMoveStatements(sp, [
      ['UPDATE open_loops SET counterparty_slug = $3 WHERE COALESCE(counterparty_source_id, source_id) = $1 AND counterparty_slug = $2', [sourceId, fromSlug, toSlug]],
    ]);
    movedCounterpartyBySource = true;
  });
  if (!movedCounterpartyBySource) {
    await runOptionalSavepoint(tx, ['open_loops'], [], async (sp) => {
      await runMoveStatements(sp, [
        ['UPDATE open_loops SET counterparty_slug = $3 WHERE source_id = $1 AND counterparty_slug = $2', [sourceId, fromSlug, toSlug]],
      ]);
    });
  }
  await runOptionalSavepoint(tx, ['take_proposals'], [], async (sp) => {
    await runMoveStatements(sp, [
      ids?.clearStaleTargetTags
        ? [
          `DELETE FROM take_proposals o
            WHERE o.source_id = $1 AND o.page_slug = $3
              AND EXISTS (
                SELECT 1 FROM take_proposals s
                 WHERE s.source_id = $1 AND s.page_slug = $2
                   AND s.content_hash = o.content_hash
                   AND s.prompt_version = o.prompt_version
                   AND md5(s.claim_text) = md5(o.claim_text)
              )`,
          [sourceId, fromSlug, toSlug],
        ]
        : [
          `DELETE FROM take_proposals s
            WHERE s.source_id = $1 AND s.page_slug = $2
              AND EXISTS (
                SELECT 1 FROM take_proposals o
                 WHERE o.source_id = $1 AND o.page_slug = $3
                   AND o.content_hash = s.content_hash
                   AND o.prompt_version = s.prompt_version
                   AND md5(o.claim_text) = md5(s.claim_text)
              )`,
          [sourceId, fromSlug, toSlug],
        ],
      ['UPDATE take_proposals SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2', [sourceId, fromSlug, toSlug]],
    ]);
  });
}

/**
 * Atomically migrate brain-added memory and retire the superseded unmanaged page
 * in one transaction under both page keys' advisory locks. Refuses to delete if
 * toSlug is not live inside the transaction, or if it holds a fact of its own in
 * a fence row fromSlug uses for another one: the move keeps one fact per row
 * (moveSlugBindings), so both pages stay as they are.
 */
export async function retireMovedUnmanagedPage(
  engine: BrainEngine,
  sourceId: string,
  fromSlug: string,
  toSlug: string,
  opts: { soft?: boolean } = {},
): Promise<boolean> {
  if (!fromSlug || !toSlug || fromSlug === toSlug) return false;
  return maintenanceTransaction(engine, async (tx) => {
    await tx.lockPageKeys([
      { sourceId, slug: fromSlug },
      { sourceId, slug: toSlug },
    ]);
    const rows = await tx.executeRaw<{ id: number; slug: string; facts_clash: boolean }>(
      `SELECT id, slug, EXISTS (
         SELECT 1 FROM facts s JOIN facts o ON o.source_id = s.source_id AND o.row_num = s.row_num
          WHERE s.source_id = $1 AND s.source_markdown_slug = ($2::text[])[1] AND o.source_markdown_slug = ($2::text[])[2]
            AND o.expired_at IS NULL AND gbrain_fact_fingerprint(o.fact) <> gbrain_fact_fingerprint(s.fact)) AS facts_clash
         FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL`,
      [sourceId, [fromSlug, toSlug]],
    );
    const fromRow = rows.find((r) => r.slug === fromSlug);
    const toRow = rows.find((r) => r.slug === toSlug);
    if (!fromRow || !toRow || toRow.facts_clash) return false;
    await assertMoveKeepsReaders(tx, sourceId, fromSlug, toSlug);
    await migrateMovedConnectorPage(tx, sourceId, fromSlug, toSlug, {
      fromPageId: Number(fromRow.id),
      toPageId: Number(toRow.id),
    });
    if (opts.soft) {
      await tx.softDeletePages([fromSlug], { sourceId });
    } else {
      await tx.deletePages([fromSlug], { sourceId });
    }
    return true;
  });
}
