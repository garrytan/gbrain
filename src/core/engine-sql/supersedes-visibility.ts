/**
 * Atomic same-source visibility compatibility gate for derived `supersedes` edges (GST-6937).
 *
 * Ensures a broader-audience origin page cannot create a `supersedes` edge referencing a
 * more-restricted target (`visibility: private`, `readable_by` / `page_readers`,
 * `folder_rule_ids`, pending narrowing coverage, unreadable access state, derived-origin
 * restrictions, or `owner_only` lineage). Probes schema completeness via `pg_catalog` so
 * partially-migrated schemas fail closed without aborting an active transaction (no 25P02).
 */
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { privacyPartSql } from '../search/private-visibility.ts';
import { isMissingSchemaObject } from '../utils.ts';

type RawExec = Pick<BrainEngine, 'executeRaw'>;

const ACCESS_SCHEMA_PROBE_SQL = `
  SELECT
    to_regclass('access_pending_coverage') IS NOT NULL AS has_pending,
    to_regprocedure('gbrain_access_state_unreadable()') IS NOT NULL AS has_unreadable,
    to_regprocedure('gbrain_access_origin_restricted(integer,text,text,jsonb)') IS NOT NULL AS has_origin_restricted,
    to_regprocedure('gbrain_owner_only_lineage()') IS NOT NULL AS has_owner_only_present,
    to_regprocedure('gbrain_owner_only_lineage(text,bigint)') IS NOT NULL AS has_owner_only_row,
    EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = 'pages'::regclass AND attname = 'page_readers' AND NOT attisdropped
    ) AS has_page_readers,
    EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = 'pages'::regclass AND attname = 'folder_rule_ids' AND NOT attisdropped
    ) AS has_folder_rules
`;

interface AccessSchemaState {
  has_pending: boolean;
  has_unreadable: boolean;
  has_origin_restricted: boolean;
  has_owner_only_present: boolean;
  has_owner_only_row: boolean;
  has_page_readers: boolean;
  has_folder_rules: boolean;
}

/**
 * Filter `rows` so every `supersedes` row is same-source, non-self, and points only to
 * a peer page whose visibility/access restrictions are compatible with the origin page.
 * Non-`supersedes` rows pass through unchanged with zero extra queries.
 */
export async function filterReadableSupersedesRows(
  exec: RawExec,
  origin: { sourceId: string; slug: string },
  rows: LinkBatchInput[],
): Promise<LinkBatchInput[]> {
  if (!rows.some(r => r.link_type === 'supersedes')) return rows;
  const peers = new Set<string>();
  for (const row of rows) {
    if (row.link_type !== 'supersedes') continue;
    const fromSrc = row.from_source_id ?? origin.sourceId;
    const toSrc = row.to_source_id ?? origin.sourceId;
    if (fromSrc !== origin.sourceId || toSrc !== origin.sourceId) continue;
    if (row.from_slug === row.to_slug) continue;
    const peer = row.from_slug === origin.slug ? row.to_slug : row.to_slug === origin.slug ? row.from_slug : null;
    if (peer) peers.add(peer);
  }
  const allowedPeers = new Set<string>();
  if (peers.size > 0) {
    const [schema] = await exec.executeRaw<AccessSchemaState>(ACCESS_SCHEMA_PROBE_SQL);
    const schemaComplete = Boolean(
      schema?.has_pending
      && schema.has_unreadable
      && schema.has_origin_restricted
      && schema.has_owner_only_present
      && schema.has_owner_only_row
      && schema.has_page_readers
      && schema.has_folder_rules,
    );
    if (schemaComplete) {
      const peerList = [...peers];
      const query = renderFragment(sqlFragment`
        SELECT p.slug
          FROM pages o
          JOIN pages p
            ON p.source_id = o.source_id
           AND p.slug = ANY(${peerList}::text[])
           AND p.deleted_at IS NULL
         WHERE o.source_id = ${origin.sourceId}
           AND o.slug = ${origin.slug}
           AND o.deleted_at IS NULL
           AND (${trustedSql(privacyPartSql('p'))} OR NOT (${trustedSql(privacyPartSql('o'))}))
           AND (
             (p.page_readers IS NULL AND NOT (p.frontmatter ? 'readable_by'))
             OR (
               p.page_readers IS NOT NULL
               AND cardinality(p.page_readers) > 0
               AND o.page_readers IS NOT NULL
               AND cardinality(o.page_readers) > 0
               AND o.page_readers <@ p.page_readers
             )
           )
           AND (
             p.folder_rule_ids IS NULL
             OR (o.folder_rule_ids IS NOT NULL AND p.folder_rule_ids <@ o.folder_rule_ids)
           )
           AND (
             (p.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (p.frontmatter ? 'derived_from'))
             OR NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
           )
           AND (
             NOT ((SELECT gbrain_owner_only_lineage()) AND gbrain_owner_only_lineage('pages', p.id))
             OR ((SELECT gbrain_owner_only_lineage()) AND gbrain_owner_only_lineage('pages', o.id))
           )
           AND NOT EXISTS (
             SELECT 1
               FROM access_pending_coverage pc
              WHERE pc.source_id = p.source_id
                AND starts_with(p.slug, pc.prefix)
                AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR p.slug = pc.prefix)
           )
           AND NOT (SELECT gbrain_access_state_unreadable())
      `);
      const admitted = await exec.executeRaw<{ slug: string }>(query.text, query.params);
      for (const row of admitted) allowedPeers.add(row.slug);
    }
  }
  return rows.filter(row => {
    if (row.link_type !== 'supersedes') return true;
    const fromSrc = row.from_source_id ?? origin.sourceId;
    const toSrc = row.to_source_id ?? origin.sourceId;
    if (fromSrc !== origin.sourceId || toSrc !== origin.sourceId || row.from_slug === row.to_slug) return false;
    const peer = row.from_slug === origin.slug ? row.to_slug : row.to_slug === origin.slug ? row.from_slug : null;
    return peer !== null && allowedPeers.has(peer);
  });
}

/** Load live same-source rename aliases (`alias_slug -> canonical_slug`) for link reconciliation. */
export async function loadLiveSlugAliasesForSource(exec: RawExec, sourceId: string): Promise<Map<string, string>> {
  const query = renderFragment(sqlFragment`
    SELECT a.alias_slug, a.canonical_slug
      FROM slug_aliases a
     WHERE a.source_id = ${sourceId}
       AND NOT EXISTS (
         SELECT 1 FROM pages p
          WHERE p.source_id = a.source_id AND p.slug = a.alias_slug AND p.deleted_at IS NULL
       )
       AND EXISTS (
         SELECT 1 FROM pages c
          WHERE c.source_id = a.source_id AND c.slug = a.canonical_slug AND c.deleted_at IS NULL
       )
  `);
  try {
    const rows = await exec.executeRaw<{ alias_slug: string; canonical_slug: string }>(query.text, query.params);
    return new Map(rows.map(r => [r.alias_slug, r.canonical_slug]));
  } catch (error) {
    if (isMissingSchemaObject(error, 'table', 'slug_aliases')) return new Map();
    throw error;
  }
}
