/**
 * Single-source-of-truth SQL leaf for phantom-redirect residue protection (#13009, #12737).
 *
 * Phantom redirect only migrates fenced facts, fact withdrawals, links, and the
 * slug alias. Any other row keyed to the phantom page (attachments bound by
 * page_id or slug-only including legacy NULL source_id rows, raw_data,
 * entity_identities, takes, tags, timeline_entries, link_transitions, aliases,
 * open_loops, holds, etc.) is unmoved data that soft-deleting and purging the
 * phantom would destroy or orphan.
 *
 * Both queries below are static SQL literals (zero dynamic interpolation) and
 * are pinned by test/phantom-redirect-residue-protection.test.ts against live
 * pg_constraint + information_schema metadata so any future page-referencing
 * table must be classified in PHANTOM_PAGE_REF_TABLES.
 */
import type { BrainEngine } from '../engine.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence } from '../facts-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { MOVE_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { BOUNDED_PREFIX_BYTES } from '../page-window/document.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { readPageBodySizes } from './large-page.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

function stripPhantomStubBody(body: string): string {
  if (!body) return '';
  let working = body;
  const located = locateOutsideCode(working, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  if (located.beginIdx !== -1 && located.endIdx !== -1) {
    let headingStart = located.beginIdx;
    while (headingStart > 0 && working[headingStart - 1] !== '\n') headingStart--;
    while (headingStart > 0) {
      const prevLineEnd = headingStart - 1;
      const prevLineStart = working.lastIndexOf('\n', prevLineEnd - 1) + 1;
      const prevLine = working.slice(prevLineStart, prevLineEnd);
      if (prevLine.trim() === '') { headingStart = prevLineStart; continue; }
      if (/^#{1,6}\s+facts\b/i.test(prevLine)) headingStart = prevLineStart;
      break;
    }
    working = working.slice(0, headingStart) + working.slice(located.endIdx + FACTS_FENCE_END.length);
  }
  return working.replace(/^\s*#\s+[^\n]*\n?/, '').trim();
}

async function resolveRepeatedStubClaims(
  exec: Raw,
  pageId: number,
  bodyLead: string | null | undefined,
  cache: Map<number, Set<string> | null>,
): Promise<Set<string> | null> {
  if (cache.has(pageId)) return cache.get(pageId) ?? null;
  const sizes = await readPageBodySizes(exec, pageId);
  if (
    sizes === null
    || sizes.truth === null
    || (sizes.bytes !== null && sizes.bytes > sizes.truth)
  ) {
    cache.set(pageId, null);
    return null;
  }
  const fullBody = sizes.truth <= BOUNDED_PREFIX_BYTES
    ? (bodyLead ?? '')
    : (await inlineRegions(exec, pageId)).truth;
  if (!fullBody || stripPhantomStubBody(fullBody) !== '') {
    cache.set(pageId, null);
    return null;
  }
  const claims = new Set<string>();
  for (const row of parseFactsFence(fullBody).facts) {
    const trimmed = row.claim.trim();
    if (trimmed) claims.add(trimmed);
  }
  const out = claims.size > 0 ? claims : null;
  cache.set(pageId, out);
  return out;
}

export type PhantomPageRefDisposition = 'residue' | 'migrated' | 'derived';

/**
 * Exhaustive classification of every table referencing pages(id) or page_slug.
 *
 *  - 'residue':  holds unmoved data; presence blocks automatic phantom deletion
 *                and holds already-soft-deleted phantom tombstones out of
 *                automatic retention purges.
 *  - 'migrated': moved to the canonical page by phantom redirect.
 *  - 'derived':  recomputable projections, caches, or audit/cursor state that
 *                safe deletion of a genuinely empty stub may drop.
 */
export const PHANTOM_PAGE_REF_TABLES: Readonly<Record<string, PhantomPageRefDisposition>> = {
  // Unmoved data (residue)
  timeline_entries: 'residue',
  files: 'residue',
  raw_data: 'residue',
  entity_identities: 'residue',
  takes: 'residue',
  tags: 'residue',
  link_transitions: 'residue',
  link_edge_proposals: 'residue',
  page_aliases: 'residue',
  open_loops: 'residue',
  guest_marks: 'residue',
  guest_promotions: 'residue',
  page_label_guards: 'residue',
  secret_store_occurrence: 'residue',
  synthesis_evidence: 'residue',
  core_edit_notices: 'residue',
  write_gate_holds: 'residue',
  drift_decisions: 'residue',
  page_body_manifest: 'residue',
  page_body_stagings: 'residue',
  take_proposals: 'residue',
  pinned_questions: 'residue',
  question_evidence: 'residue',
  memory_proposals: 'residue',
  trust_proposals: 'residue',
  // owner_only_marks is polymorphic and checked via PL/pgSQL gbrain_owner_only_lineage() +
  // gbrain_owner_only_marks_denied('r') (never static FROM owner_only_marks) per v322/v328.
  derivation_inputs: 'residue',
  needs_rederive: 'residue',
  access_rules: 'residue',
  access_pending_coverage: 'residue',

  // Migrated by phantom redirect (links.from_page_id/to_page_id migrated; links.origin_page_id blocked as residue)
  links: 'migrated',
  slug_aliases: 'migrated',

  // Derived / recomputable / bookkeeping tables
  kept_pages: 'derived', // copies of pages that are already erased; the live page's own rows are what a redirect could lose
  content_chunks: 'derived',
  chunk_fts: 'derived',
  page_versions: 'derived',
  page_retrievals: 'derived',
  page_facts_reconcile: 'derived',
  page_extraction_state: 'derived',
  page_embedding_budget: 'derived',
  page_mention_state: 'derived',
  page_view_digests: 'derived',
  page_derivation_spend: 'derived',
  page_segment_derivations: 'derived',
  page_segment_derivation_purge_pages: 'derived',
  page_segment_derivation_purges: 'derived',
  chronicle_page_state: 'derived',
  chronicle_judge_reservations: 'derived',
  conversation_publication_clock: 'derived',
  extract_atoms_page_state: 'derived',
  wanted_links: 'derived',
  link_relationships: 'derived',
  belief_page_lifetimes: 'derived',
  persistence_requests: 'derived',
  access_read_log: 'derived',
};

/**
 * Checks whether a single page ($1::int page_id, $2::text source_id, $3::text slug,
 * $4::int[] mapped fence row numbers, $5::text migrated canonical slug) owns any
 * unmoved residue row across all 29 direct residue tables (including access_rules,
 * access_pending_coverage, needs_rederive, and derivation_inputs), page/fact
 * owner-only lineage via PL/pgSQL gbrain_owner_only_lineage/marks_denied,
 * page access-control columns/origins, links.origin_page_id, or unmoved/dimensioned facts.
 *
 * Parity with deletePurgedPageFiles: matches files bound by page_id OR slug-only
 * rows where page_id IS NULL AND page_slug = $3 AND (source_id = $2 OR source_id IS NULL).
 */
export const PHANTOM_UNMOVED_ROWS_SQL = `
SELECT 1 AS has_residue
WHERE (
  EXISTS (SELECT 1 FROM timeline_entries WHERE page_id = $1::int OR event_page_id = $1::int)
  OR EXISTS (SELECT 1 FROM files f WHERE f.page_id = $1::int OR (f.page_id IS NULL AND f.page_slug = $3::text AND (f.source_id = $2::text OR f.source_id IS NULL)))
  OR EXISTS (SELECT 1 FROM raw_data rd WHERE rd.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM entity_identities ei WHERE ei.source_id = $2::text AND ei.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM tags tg WHERE tg.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM link_transitions lt WHERE lt.from_page_id = $1::int OR lt.to_page_id = $1::int OR lt.origin_page_id = $1::int)
  OR EXISTS (SELECT 1 FROM link_edge_proposals lep WHERE lep.from_page_id = $1::int OR lep.a_to_page_id = $1::int OR lep.b_to_page_id = $1::int OR lep.ending_to_page_id = $1::int)
  OR EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id = $2::text AND pa.slug = $3::text)
  OR EXISTS (SELECT 1 FROM open_loops ol WHERE (ol.source_id = $2::text AND ol.page_slug = $3::text) OR (COALESCE(ol.counterparty_source_id, ol.source_id) = $2::text AND ol.counterparty_slug = $3::text))
  OR EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM guest_promotions gp WHERE gp.guest_page_id = $1::int)
  OR EXISTS (SELECT 1 FROM page_label_guards plg WHERE plg.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM secret_store_occurrence sso WHERE sso.commit_sha IS NULL AND (sso.page_id = $1::int OR (sso.page_id IS NULL AND sso.source_id = $2::text AND sso.slug = $3::text)))
  OR EXISTS (SELECT 1 FROM synthesis_evidence se WHERE se.synthesis_page_id = $1::int OR se.take_page_id = $1::int)
  OR EXISTS (SELECT 1 FROM core_edit_notices cen WHERE cen.page_id = $1::int OR (cen.source_id = $2::text AND cen.slug = $3::text))
  OR EXISTS (SELECT 1 FROM write_gate_holds wgh WHERE wgh.source_id = $2::text AND (wgh.page_id = $1::int OR (wgh.page_id IS NULL AND (wgh.slug = $3::text OR ($1::int)::bigint = ANY(COALESCE(wgh.page_candidates, '{}'::bigint[]))))))
  OR EXISTS (SELECT 1 FROM drift_decisions dd WHERE dd.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM page_body_manifest pbm WHERE pbm.page_id = $1::int)
  OR EXISTS (SELECT 1 FROM page_body_stagings pbs WHERE pbs.state IN ('open', 'sealed', 'prepared') AND (pbs.page_id = $1::int OR (pbs.source_id = $2::text AND pbs.slug = $3::text)))
  OR EXISTS (SELECT 1 FROM take_proposals tp WHERE tp.source_id = $2::text AND tp.page_slug = $3::text)
  OR EXISTS (SELECT 1 FROM pinned_questions pq WHERE pq.source_id = $2::text AND pq.slug = $3::text)
  OR EXISTS (SELECT 1 FROM question_evidence qe WHERE qe.page_id = $1::int OR (qe.page_id IS NULL AND qe.source_id = $2::text AND qe.page_slug = $3::text))
  OR EXISTS (SELECT 1 FROM memory_proposals mp WHERE mp.source_id = $2::text AND (mp.slug = $3::text OR mp.to_slug = $3::text))
  OR EXISTS (SELECT 1 FROM trust_proposals tp2 WHERE tp2.source_id = $2::text AND ((tp2.target_table = 'pages' AND tp2.target_id = $1::int) OR (tp2.related_table = 'pages' AND tp2.related_id = $1::int)))
  OR EXISTS (SELECT 1 FROM pages p WHERE p.id = $1::int AND (p.folder_rule_ids IS NOT NULL OR p.page_readers IS NOT NULL OR (jsonb_typeof(p.frontmatter) = 'object' AND p.frontmatter ? 'readable_by') OR gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)))
  OR EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = $2::text AND starts_with($3::text, ar.prefix) AND (right(ar.prefix, 1) = '/' OR $3::text = ar.prefix))
  OR EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = $2::text AND starts_with($3::text, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR $3::text = apc.prefix))
  OR gbrain_access_state_unreadable()
  OR CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE (gbrain_owner_only_lineage('pages', $1::int) OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $2::text AND (f.source_markdown_slug = $3::text OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5($3::text) AND split_part(f.context, ' — ', 1) = $3::text) OR (f.entity_slug = $3::text AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> $3::text)))) AND gbrain_owner_only_lineage('facts', f.id))) END
  OR EXISTS (SELECT 1 FROM derivation_inputs di WHERE (di.derived_table = 'pages' AND di.derived_id = ($1::int)::text) OR (di.input_table = 'pages' AND di.input_id = ($1::int)::text AND NOT (di.derived_table = 'facts' AND EXISTS (SELECT 1 FROM facts df WHERE df.id = (CASE WHEN di.derived_id ~ '^[0-9]{1,18}$' THEN di.derived_id::bigint END) AND df.source_id = $2::text AND df.dimension IS NULL AND df.source_markdown_slug = $3::text AND (df.expired_at IS NOT NULL OR df.row_num = ANY($4::int[]))))))
  OR EXISTS (SELECT 1 FROM facts f JOIN derivation_inputs di ON (di.derived_table = 'facts' AND di.derived_id = f.id::text AND NOT (di.input_table = 'pages' AND di.input_id = ($1::int)::text)) OR (di.input_table = 'facts' AND di.input_id = f.id::text) WHERE f.source_id = $2::text AND (f.source_markdown_slug = $3::text OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5($3::text) AND split_part(f.context, ' — ', 1) = $3::text) OR (f.entity_slug = $3::text AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> $3::text)))))
  OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE (nr.derived_table = 'pages' AND nr.derived_id = ($1::int)::text) OR (nr.derived_table = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = (CASE WHEN nr.derived_id ~ '^[0-9]{1,18}$' THEN nr.derived_id::bigint END) AND f.source_id = $2::text AND (f.source_markdown_slug = $3::text OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5($3::text) AND split_part(f.context, ' — ', 1) = $3::text) OR (f.entity_slug = $3::text AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> $3::text)))))))
  OR EXISTS (SELECT 1 FROM links l WHERE l.origin_page_id = $1::int)
  OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $2::text AND f.source_markdown_slug = $3::text AND (f.dimension IS NOT NULL OR (f.expired_at IS NULL AND (f.row_num IS NULL OR NOT (f.row_num = ANY($4::int[]))))))
  OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $2::text AND f.source_markdown_slug IS NULL AND f.expired_at IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5($3::text) AND split_part(f.context, ' — ', 1) = $3::text)
  OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $2::text AND f.entity_slug = $3::text AND f.expired_at IS NULL AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug <> $3::text) AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> $3::text))
  OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['timeline_entries','files','raw_data','entity_identities','takes','tags','link_transitions','link_edge_proposals','page_aliases','open_loops','guest_marks','guest_promotions','page_label_guards','secret_store_occurrence','synthesis_evidence','core_edit_notices','write_gate_holds','drift_decisions','page_body_manifest','page_body_stagings','take_proposals','pinned_questions','question_evidence','memory_proposals','trust_proposals','derivation_inputs','needs_rederive','access_rules','access_pending_coverage','links','facts']::text[]) AS rls_t(rel) WHERE pg_catalog.row_security_active(rls_t.rel))
)
`;

/**
 * Finds already-soft-deleted phantom-redirect tombstones still inside or past
 * retention ($1::text hours) that carry unmoved residue rows.
 *
 * Matches ONLY unprefixed root pages soft-deleted by phantom redirect (via
 * durable op_checkpoints phantom-redirect-tombstone marker keyed to exact
 * deleted_at, legacy prefixed slug_aliases rename or slug_rename_history row
 * recorded at or after the page's last live write, or uncompacted committed
 * managed_maintenance_phantom_delete receipt), excluding origin_twin tombstones
 * (twin-merge intentionally leaves import-owned frontmatter tags on the twin)
 * and intentional user deletes (including reused root names after an earlier
 * rename, restored-then-deleted pages, and post-delete non-rename aliases).
 */
export const PHANTOM_REDIRECT_TOMBSTONE_OP = 'phantom-redirect-tombstone';

export const PHANTOM_RESIDUE_TOMBSTONES_SQL = `
SELECT p.id, p.source_id, p.slug,
       p.deleted_at < now() - ($1::text || ' hours')::interval AS expired
FROM pages p
WHERE p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND (
    EXISTS (
      SELECT 1 FROM op_checkpoints prt
      WHERE prt.op = 'phantom-redirect-tombstone'
        AND prt.fingerprint = p.id::text
        AND p.deleted_at = (prt.completed_keys->0->>'deleted_at')::timestamptz
    )
    OR EXISTS (
      SELECT 1 FROM slug_aliases sa
      WHERE sa.source_id = p.source_id
        AND sa.alias_slug = p.slug
        AND sa.canonical_slug LIKE '%/%'
        AND (
          (sa.notes = 'rename' AND sa.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END)
          OR EXISTS (
            SELECT 1 FROM slug_rename_history h
            WHERE h.source_id = p.source_id
              AND h.old_slug = p.slug
              AND h.new_slug = sa.canonical_slug
              AND h.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
          )
        )
    )
    OR EXISTS (
      SELECT 1 FROM persistence_requests pr
      WHERE pr.source_id = p.source_id AND pr.slug = p.slug AND pr.page_id = p.id
        AND pr.intent IS NOT NULL AND NOT pr.compacted AND pr.state = 'committed'
        AND pr.intent->>'kind' = 'managed_maintenance_phantom_delete'
        AND pr.completed_at >= p.deleted_at
    )
    OR EXISTS (
      SELECT 1 FROM pg_catalog.unnest(ARRAY['op_checkpoints','slug_aliases','slug_rename_history','persistence_requests']::text[]) AS rls_o(rel)
      WHERE pg_catalog.row_security_active(rls_o.rel)
    )
  )
  AND (
    (jsonb_typeof(p.frontmatter->'tags') = 'array' AND jsonb_array_length(p.frontmatter->'tags') > 0)
    OR (jsonb_typeof(p.frontmatter->'tags') = 'string' AND btrim(p.frontmatter->>'tags') <> '')
    OR (jsonb_typeof(p.frontmatter) = 'object' AND EXISTS (SELECT 1 FROM jsonb_object_keys(p.frontmatter) AS k WHERE k NOT IN ('title', 'type', 'tags')))
    OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = p.id OR te.event_page_id = p.id)
    OR EXISTS (SELECT 1 FROM files f WHERE f.page_id = p.id OR (f.page_id IS NULL AND f.page_slug = p.slug AND (f.source_id = p.source_id OR f.source_id IS NULL)))
    OR EXISTS (SELECT 1 FROM raw_data rd WHERE rd.page_id = p.id)
    OR EXISTS (SELECT 1 FROM entity_identities ei WHERE ei.source_id = p.source_id AND ei.page_id = p.id)
    OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = p.id)
    OR EXISTS (SELECT 1 FROM tags tg WHERE tg.page_id = p.id)
    OR EXISTS (SELECT 1 FROM link_transitions lt WHERE lt.from_page_id = p.id OR lt.to_page_id = p.id OR lt.origin_page_id = p.id)
    OR EXISTS (SELECT 1 FROM link_edge_proposals lep WHERE lep.from_page_id = p.id OR lep.a_to_page_id = p.id OR lep.b_to_page_id = p.id OR lep.ending_to_page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id = p.source_id AND pa.slug = p.slug)
    OR EXISTS (SELECT 1 FROM open_loops ol WHERE (ol.source_id = p.source_id AND ol.page_slug = p.slug) OR (COALESCE(ol.counterparty_source_id, ol.source_id) = p.source_id AND ol.counterparty_slug = p.slug))
    OR EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
    OR EXISTS (SELECT 1 FROM guest_promotions gp WHERE gp.guest_page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_label_guards plg WHERE plg.page_id = p.id)
    OR EXISTS (SELECT 1 FROM secret_store_occurrence sso WHERE sso.commit_sha IS NULL AND (sso.page_id = p.id OR (sso.page_id IS NULL AND sso.source_id = p.source_id AND sso.slug = p.slug)))
    OR EXISTS (SELECT 1 FROM synthesis_evidence se WHERE se.synthesis_page_id = p.id OR se.take_page_id = p.id)
    OR EXISTS (SELECT 1 FROM core_edit_notices cen WHERE cen.page_id = p.id OR (cen.source_id = p.source_id AND cen.slug = p.slug))
    OR EXISTS (SELECT 1 FROM write_gate_holds wgh WHERE wgh.source_id = p.source_id AND (wgh.page_id = p.id OR (wgh.page_id IS NULL AND (wgh.slug = p.slug OR p.id::bigint = ANY(COALESCE(wgh.page_candidates, '{}'::bigint[]))))))
    OR EXISTS (SELECT 1 FROM drift_decisions dd WHERE dd.page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_body_manifest pbm WHERE pbm.page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_body_stagings pbs WHERE pbs.state IN ('open', 'sealed', 'prepared') AND (pbs.page_id = p.id OR (pbs.source_id = p.source_id AND pbs.slug = p.slug)))
    OR EXISTS (SELECT 1 FROM take_proposals tp WHERE tp.source_id = p.source_id AND tp.page_slug = p.slug)
    OR EXISTS (SELECT 1 FROM pinned_questions pq WHERE pq.source_id = p.source_id AND pq.slug = p.slug)
    OR EXISTS (SELECT 1 FROM question_evidence qe WHERE qe.page_id = p.id OR (qe.page_id IS NULL AND qe.source_id = p.source_id AND qe.page_slug = p.slug))
    OR EXISTS (SELECT 1 FROM memory_proposals mp WHERE mp.source_id = p.source_id AND (mp.slug = p.slug OR mp.to_slug = p.slug))
    OR EXISTS (SELECT 1 FROM trust_proposals tp2 WHERE tp2.source_id = p.source_id AND ((tp2.target_table = 'pages' AND tp2.target_id = p.id) OR (tp2.related_table = 'pages' AND tp2.related_id = p.id)))
    OR p.folder_rule_ids IS NOT NULL
    OR p.page_readers IS NOT NULL
    OR gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
    OR EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
    OR EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix))
    OR gbrain_access_state_unreadable()
    OR CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE (gbrain_owner_only_lineage('pages', p.id) OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))) AND gbrain_owner_only_lineage('facts', f.id))) END
    OR EXISTS (SELECT 1 FROM derivation_inputs di WHERE (di.derived_table = 'pages' AND di.derived_id = p.id::text) OR (di.input_table = 'pages' AND di.input_id = p.id::text))
    OR EXISTS (SELECT 1 FROM facts f JOIN derivation_inputs di ON (di.derived_table = 'facts' AND di.derived_id = f.id::text AND NOT (di.input_table = 'pages' AND di.input_id = p.id::text)) OR (di.input_table = 'facts' AND di.input_id = f.id::text) WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))))
    OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE (nr.derived_table = 'pages' AND nr.derived_id = p.id::text) OR (nr.derived_table = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = (CASE WHEN nr.derived_id ~ '^[0-9]{1,18}$' THEN nr.derived_id::bigint END) AND f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))))))
    OR EXISTS (SELECT 1 FROM links l WHERE l.origin_page_id = p.id)
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND (f.expired_at IS NULL OR f.dimension IS NOT NULL))
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug IS NULL AND f.expired_at IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug)
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.entity_slug = p.slug AND f.expired_at IS NULL AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug <> p.slug) AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug))
    OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['timeline_entries','files','raw_data','entity_identities','takes','tags','link_transitions','link_edge_proposals','page_aliases','open_loops','guest_marks','guest_promotions','page_label_guards','secret_store_occurrence','synthesis_evidence','core_edit_notices','write_gate_holds','drift_decisions','page_body_manifest','page_body_stagings','take_proposals','pinned_questions','question_evidence','memory_proposals','trust_proposals','derivation_inputs','needs_rederive','access_rules','access_pending_coverage','links','facts']::text[]) AS rls_t(rel) WHERE pg_catalog.row_security_active(rls_t.rel))
  )
ORDER BY p.deleted_at ASC, p.source_id ASC, p.slug ASC
`;

/**
 * Single-page variant of PHANTOM_RESIDUE_TOMBSTONES_SQL ($1::int page_id), used
 * at the destructive automatic-purge boundary inside a transaction AFTER
 * locking pages(id) FOR UPDATE so PostgreSQL READ COMMITTED sees concurrent
 * FOR SHARE / FOR KEY SHARE writers in a fresh MVCC snapshot.
 */
export const IS_PHANTOM_RESIDUE_TOMBSTONE_SQL = `
SELECT 1 AS has_residue
FROM pages p
WHERE p.id = $1::int
  AND p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND (
    EXISTS (
      SELECT 1 FROM op_checkpoints prt
      WHERE prt.op = 'phantom-redirect-tombstone'
        AND prt.fingerprint = p.id::text
        AND p.deleted_at = (prt.completed_keys->0->>'deleted_at')::timestamptz
    )
    OR EXISTS (
      SELECT 1 FROM slug_aliases sa
      WHERE sa.source_id = p.source_id
        AND sa.alias_slug = p.slug
        AND sa.canonical_slug LIKE '%/%'
        AND (
          (sa.notes = 'rename' AND sa.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END)
          OR EXISTS (
            SELECT 1 FROM slug_rename_history h
            WHERE h.source_id = p.source_id
              AND h.old_slug = p.slug
              AND h.new_slug = sa.canonical_slug
              AND h.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
          )
        )
    )
    OR EXISTS (
      SELECT 1 FROM persistence_requests pr
      WHERE pr.source_id = p.source_id AND pr.slug = p.slug AND pr.page_id = p.id
        AND pr.intent IS NOT NULL AND NOT pr.compacted AND pr.state = 'committed'
        AND pr.intent->>'kind' = 'managed_maintenance_phantom_delete'
        AND pr.completed_at >= p.deleted_at
    )
    OR EXISTS (
      SELECT 1 FROM pg_catalog.unnest(ARRAY['op_checkpoints','slug_aliases','slug_rename_history','persistence_requests']::text[]) AS rls_o(rel)
      WHERE pg_catalog.row_security_active(rls_o.rel)
    )
  )
  AND (
    (jsonb_typeof(p.frontmatter->'tags') = 'array' AND jsonb_array_length(p.frontmatter->'tags') > 0)
    OR (jsonb_typeof(p.frontmatter->'tags') = 'string' AND btrim(p.frontmatter->>'tags') <> '')
    OR (jsonb_typeof(p.frontmatter) = 'object' AND EXISTS (SELECT 1 FROM jsonb_object_keys(p.frontmatter) AS k WHERE k NOT IN ('title', 'type', 'tags')))
    OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = p.id OR te.event_page_id = p.id)
    OR EXISTS (SELECT 1 FROM files f WHERE f.page_id = p.id OR (f.page_id IS NULL AND f.page_slug = p.slug AND (f.source_id = p.source_id OR f.source_id IS NULL)))
    OR EXISTS (SELECT 1 FROM raw_data rd WHERE rd.page_id = p.id)
    OR EXISTS (SELECT 1 FROM entity_identities ei WHERE ei.source_id = p.source_id AND ei.page_id = p.id)
    OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = p.id)
    OR EXISTS (SELECT 1 FROM tags tg WHERE tg.page_id = p.id)
    OR EXISTS (SELECT 1 FROM link_transitions lt WHERE lt.from_page_id = p.id OR lt.to_page_id = p.id OR lt.origin_page_id = p.id)
    OR EXISTS (SELECT 1 FROM link_edge_proposals lep WHERE lep.from_page_id = p.id OR lep.a_to_page_id = p.id OR lep.b_to_page_id = p.id OR lep.ending_to_page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id = p.source_id AND pa.slug = p.slug)
    OR EXISTS (SELECT 1 FROM open_loops ol WHERE (ol.source_id = p.source_id AND ol.page_slug = p.slug) OR (COALESCE(ol.counterparty_source_id, ol.source_id) = p.source_id AND ol.counterparty_slug = p.slug))
    OR EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
    OR EXISTS (SELECT 1 FROM guest_promotions gp WHERE gp.guest_page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_label_guards plg WHERE plg.page_id = p.id)
    OR EXISTS (SELECT 1 FROM secret_store_occurrence sso WHERE sso.commit_sha IS NULL AND (sso.page_id = p.id OR (sso.page_id IS NULL AND sso.source_id = p.source_id AND sso.slug = p.slug)))
    OR EXISTS (SELECT 1 FROM synthesis_evidence se WHERE se.synthesis_page_id = p.id OR se.take_page_id = p.id)
    OR EXISTS (SELECT 1 FROM core_edit_notices cen WHERE cen.page_id = p.id OR (cen.source_id = p.source_id AND cen.slug = p.slug))
    OR EXISTS (SELECT 1 FROM write_gate_holds wgh WHERE wgh.source_id = p.source_id AND (wgh.page_id = p.id OR (wgh.page_id IS NULL AND (wgh.slug = p.slug OR p.id::bigint = ANY(COALESCE(wgh.page_candidates, '{}'::bigint[]))))))
    OR EXISTS (SELECT 1 FROM drift_decisions dd WHERE dd.page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_body_manifest pbm WHERE pbm.page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_body_stagings pbs WHERE pbs.state IN ('open', 'sealed', 'prepared') AND (pbs.page_id = p.id OR (pbs.source_id = p.source_id AND pbs.slug = p.slug)))
    OR EXISTS (SELECT 1 FROM take_proposals tp WHERE tp.source_id = p.source_id AND tp.page_slug = p.slug)
    OR EXISTS (SELECT 1 FROM pinned_questions pq WHERE pq.source_id = p.source_id AND pq.slug = p.slug)
    OR EXISTS (SELECT 1 FROM question_evidence qe WHERE qe.page_id = p.id OR (qe.page_id IS NULL AND qe.source_id = p.source_id AND qe.page_slug = p.slug))
    OR EXISTS (SELECT 1 FROM memory_proposals mp WHERE mp.source_id = p.source_id AND (mp.slug = p.slug OR mp.to_slug = p.slug))
    OR EXISTS (SELECT 1 FROM trust_proposals tp2 WHERE tp2.source_id = p.source_id AND ((tp2.target_table = 'pages' AND tp2.target_id = p.id) OR (tp2.related_table = 'pages' AND tp2.related_id = p.id)))
    OR p.folder_rule_ids IS NOT NULL
    OR p.page_readers IS NOT NULL
    OR gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
    OR EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
    OR EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix))
    OR gbrain_access_state_unreadable()
    OR CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE (gbrain_owner_only_lineage('pages', p.id) OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))) AND gbrain_owner_only_lineage('facts', f.id))) END
    OR EXISTS (SELECT 1 FROM derivation_inputs di WHERE (di.derived_table = 'pages' AND di.derived_id = p.id::text) OR (di.input_table = 'pages' AND di.input_id = p.id::text))
    OR EXISTS (SELECT 1 FROM facts f JOIN derivation_inputs di ON (di.derived_table = 'facts' AND di.derived_id = f.id::text AND NOT (di.input_table = 'pages' AND di.input_id = p.id::text)) OR (di.input_table = 'facts' AND di.input_id = f.id::text) WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))))
    OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE (nr.derived_table = 'pages' AND nr.derived_id = p.id::text) OR (nr.derived_table = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = (CASE WHEN nr.derived_id ~ '^[0-9]{1,18}$' THEN nr.derived_id::bigint END) AND f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))))))
    OR EXISTS (SELECT 1 FROM links l WHERE l.origin_page_id = p.id)
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND (f.expired_at IS NULL OR f.dimension IS NOT NULL))
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug IS NULL AND f.expired_at IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug)
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.entity_slug = p.slug AND f.expired_at IS NULL AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug <> p.slug) AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug))
    OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['timeline_entries','files','raw_data','entity_identities','takes','tags','link_transitions','link_edge_proposals','page_aliases','open_loops','guest_marks','guest_promotions','page_label_guards','secret_store_occurrence','synthesis_evidence','core_edit_notices','write_gate_holds','drift_decisions','page_body_manifest','page_body_stagings','take_proposals','pinned_questions','question_evidence','memory_proposals','trust_proposals','derivation_inputs','needs_rederive','access_rules','access_pending_coverage','links','facts']::text[]) AS rls_t(rel) WHERE pg_catalog.row_security_active(rls_t.rel))
  )
`;

/**
 * Lock a soft-deleted phantom tombstone row FOR UPDATE as its own SQL statement
 * BEFORE calling isPhantomResidueTombstone inside the same transaction.
 */
export async function lockDeletedPhantomPageRow(exec: Raw, pageId: number, sourceId: string): Promise<boolean> {
  const rows = await exec.executeRaw<{ id: number }>(
    'SELECT id FROM pages WHERE id = $1::int AND source_id = $2::text AND deleted_at IS NOT NULL FOR UPDATE',
    [pageId, sourceId],
  );
  return rows.length > 0;
}

/** True iff the given soft-deleted page id is a phantom-redirect tombstone still holding unmoved residue. */
export async function isPhantomResidueTombstone(exec: Raw, pageId: number): Promise<boolean> {
  const rows = await exec.executeRaw<{ has_residue: number }>(IS_PHANTOM_RESIDUE_TOMBSTONE_SQL, [pageId]);
  if (rows.length > 0) return true;
  const repeated = await findRepeatedLegacyPhantomHoldPages(exec, { kind: 'page', pageId });
  return repeated.length > 0;
}

/**
 * Lock a soft-deleted phantom tombstone FOR UPDATE in its own statement, then
 * check IS_PHANTOM_RESIDUE_TOMBSTONE_SQL in a fresh READ COMMITTED snapshot.
 */
export async function lockedPhantomTombstoneHasResidue(exec: Raw, pageId: number, sourceId: string): Promise<boolean> {
  await lockDeletedPhantomPageRow(exec, pageId, sourceId);
  return isPhantomResidueTombstone(exec, pageId);
}

/**
 * Lock a live phantom page row FOR UPDATE as its own SQL statement BEFORE
 * calling phantomHasUnmovedRows inside the same transaction.
 *
 * In PostgreSQL READ COMMITTED, locking FOR UPDATE in a separate statement
 * waits for concurrent FOR SHARE (file_upload) and FOR KEY SHARE (FK inserts
 * into raw_data, entity_identities, takes, tags, etc.) transactions to settle
 * so the subsequent phantomHasUnmovedRows query reads a fresh MVCC snapshot
 * containing their committed rows.
 */
/** Move fact_withdrawals from phantomSlug to canonicalSlug inside the caller's transaction. */
export async function movePhantomWithdrawals(exec: Raw, sourceId: string, phantomSlug: string, canonicalSlug: string): Promise<void> {
  await exec.executeRaw(MOVE_WITHDRAWAL_SUBJECT_SQL, [sourceId, phantomSlug, canonicalSlug]);
}

export async function lockPhantomPageRow(exec: Raw, pageId: number, sourceId: string): Promise<boolean> {
  const rows = await exec.executeRaw<{ id: number }>(
    'SELECT id FROM pages WHERE id = $1::int AND source_id = $2::text AND deleted_at IS NULL FOR UPDATE',
    [pageId, sourceId],
  );
  return rows.length > 0;
}

const RECORD_PHANTOM_REDIRECT_TOMBSTONE_SQL = `
INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
SELECT 'phantom-redirect-tombstone', p.id::text,
  jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'slug', p.slug, 'deleted_at', p.deleted_at)),
  now()
FROM pages p
WHERE p.id = $1::int AND p.source_id = $2::text AND p.slug = $3::text AND p.deleted_at IS NOT NULL
ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()
`;

const PRESERVE_PHANTOM_TOMBSTONE_MARKERS_SQL = `
INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
SELECT 'phantom-redirect-tombstone', p.id::text,
  jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'slug', p.slug, 'deleted_at', p.deleted_at)),
  now()
FROM slug_aliases sa
JOIN pages p
  ON p.source_id = sa.source_id
 AND p.slug = sa.alias_slug
WHERE sa.source_id = $1::text
  AND sa.canonical_slug = ANY($2::text[])
  AND sa.canonical_slug LIKE '%/%'
  AND p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND (
    (sa.notes = 'rename' AND sa.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END)
    OR EXISTS (
      SELECT 1 FROM slug_rename_history h
      WHERE h.source_id = p.source_id
        AND h.old_slug = p.slug
        AND h.new_slug = sa.canonical_slug
        AND h.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
    )
  )
  AND NOT (p.slug = ANY($2::text[]))
ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()
`;

const CLEAR_PHANTOM_TOMBSTONE_MARKERS_SQL = `
DELETE FROM op_checkpoints
WHERE op = 'phantom-redirect-tombstone'
  AND (
    (completed_keys->0->>'source_id' = $1::text AND completed_keys->0->>'slug' = ANY($2::text[]))
    OR fingerprint = ANY($3::text[])
  )
`;

const REPOINT_MOVED_FACT_DERIVATION_INPUTS_INSERT_SQL = `
INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
SELECT di.derived_table, di.derived_id, 'pages', $2::text, di.source_id
FROM derivation_inputs di
WHERE di.derived_table = 'facts'
  AND di.derived_id = ANY($3::text[])
  AND di.input_table = 'pages'
  AND di.input_id = $1::text
ON CONFLICT DO NOTHING
`;

const REPOINT_MOVED_FACT_DERIVATION_INPUTS_DELETE_SQL = `
DELETE FROM derivation_inputs
WHERE derived_table = 'facts'
  AND derived_id = ANY($2::text[])
  AND input_table = 'pages'
  AND input_id = $1::text
`;

/** Record a durable phantom-redirect tombstone marker keyed to the page's exact deleted_at. */
export async function recordPhantomRedirectTombstone(
  exec: Raw,
  pageId: number,
  sourceId: string,
  slug: string,
): Promise<void> {
  await exec.executeRaw(RECORD_PHANTOM_REDIRECT_TOMBSTONE_SQL, [pageId, sourceId, slug]);
}

export async function preservePhantomTombstoneForCompactedReceipt(
  exec: Raw,
  receipt: { state: string; intent: unknown; page_id: number | null; source_id: string; slug: string },
): Promise<void> {
  if (receipt.state === 'committed' && (receipt.intent as Record<string, unknown> | null)?.kind === 'managed_maintenance_phantom_delete' && receipt.page_id != null) {
    await recordPhantomRedirectTombstone(exec, Number(receipt.page_id), receipt.source_id, receipt.slug);
  }
}

/**
 * Snapshot durable phantom-redirect tombstone markers before deleting slug_aliases
 * pointing at canonicalSlugs (canonical purge or repair aliases) so surviving
 * root tombstones retain their automatic-purge hold without keeping purged canonical slugs.
 */
export async function preservePhantomTombstoneMarkersForCanonicalSlugs(
  exec: Raw,
  sourceId: string,
  canonicalSlugs: readonly string[],
  opts: { ifPresent?: boolean } = {},
): Promise<void> {
  if (!canonicalSlugs.length) return;
  if (opts.ifPresent) {
    const [present] = await exec.executeRaw<{ ok: boolean }>(
      "SELECT to_regclass('op_checkpoints') IS NOT NULL AND to_regclass('slug_aliases') IS NOT NULL AND to_regclass('slug_rename_history') IS NOT NULL AS ok",
    );
    if (!present?.ok) return;
  }
  await exec.executeRaw(PRESERVE_PHANTOM_TOMBSTONE_MARKERS_SQL, [sourceId, [...canonicalSlugs]]);
  if (opts.ifPresent) {
    const [hasFacts] = await exec.executeRaw<{ ok: boolean }>(
      "SELECT to_regclass('facts') IS NOT NULL AS ok",
    );
    if (!hasFacts?.ok) return;
  }
  const repeated = await findRepeatedLegacyPhantomHoldPages(exec, { kind: 'canonicals', sourceId, canonicalSlugs, skipResidueFilter: Boolean(opts.ifPresent) });
  for (const row of repeated) {
    await recordPhantomRedirectTombstone(exec, row.id, row.source_id, row.slug);
  }
}

/** Immediately drop phantom-redirect tombstone markers for pages that were themselves purged. */
export async function clearPhantomTombstoneMarkersForPurgedSlugs(
  exec: Raw,
  sourceId: string,
  purgedSlugs: readonly string[],
  opts: { ifPresent?: boolean; pageIds?: readonly number[] } = {},
): Promise<void> {
  if (!purgedSlugs.length && !(opts.pageIds?.length)) return;
  if (opts.ifPresent) {
    const [present] = await exec.executeRaw<{ ok: boolean }>("SELECT to_regclass('op_checkpoints') IS NOT NULL AS ok");
    if (!present?.ok) return;
  }
  await exec.executeRaw(CLEAR_PHANTOM_TOMBSTONE_MARKERS_SQL, [
    sourceId,
    [...purgedSlugs],
    (opts.pageIds ?? []).map(String),
  ]);
}

const FIND_LEGACY_PHANTOM_REPOINT_SQL = `
SELECT c.id::bigint AS canonical_id, f.id::bigint AS fact_id
FROM pages p
JOIN derivation_inputs di
  ON di.derived_table = 'facts'
 AND di.input_table = 'pages'
 AND di.input_id = p.id::text
JOIN facts f
  ON f.id = CASE WHEN di.derived_id ~ '^[0-9]{1,18}$' THEN di.derived_id::bigint ELSE NULL END
 AND f.source_id = p.source_id
JOIN pages c
  ON c.source_id = p.source_id
 AND c.slug = f.source_markdown_slug
 AND c.id <> p.id
 AND c.slug LIKE '%/%'
WHERE p.id = $1::int
  AND p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND NOT pg_catalog.row_security_active('pages')
  AND NOT pg_catalog.row_security_active('facts')
  AND NOT pg_catalog.row_security_active('derivation_inputs')
  AND NOT pg_catalog.row_security_active('slug_aliases')
  AND NOT pg_catalog.row_security_active('slug_rename_history')
  AND NOT pg_catalog.row_security_active('persistence_requests')
  AND NOT pg_catalog.row_security_active('access_rules')
  AND NOT pg_catalog.row_security_active('access_pending_coverage')
  AND NOT pg_catalog.row_security_active('op_checkpoints')
  AND NOT (CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE gbrain_owner_only_lineage('pages', p.id) END)
  AND NOT gbrain_access_state_unreadable()
  AND NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
  AND p.folder_rule_ids IS NULL
  AND p.page_readers IS NULL
  AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND p.frontmatter ? 'readable_by', false)
  AND NOT EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
  AND NOT EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix) AND (apc.detail -> 'purge_replay' IS NULL OR apc.detail - 'purge_replay' <> '{}'::jsonb))
  AND (COALESCE(p.frontmatter->>'visibility', 'world') <> 'private' OR COALESCE(c.frontmatter->>'visibility', '') = 'private')
  AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND (p.frontmatter ? 'private' OR p.frontmatter ? 'confidential' OR p.frontmatter ? 'sensitivity' OR p.frontmatter ? 'derived_from'), false)
  AND (
    EXISTS (
      SELECT 1 FROM slug_aliases sa
      WHERE sa.source_id = p.source_id
        AND sa.alias_slug = p.slug
        AND sa.canonical_slug = c.slug
        AND (
          (sa.notes = 'rename' AND (
            sa.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
            OR (p.created_at <= sa.created_at AND f.created_at <= sa.created_at)
          ))
          OR EXISTS (
            SELECT 1 FROM slug_rename_history h
            WHERE h.source_id = p.source_id
              AND h.old_slug = p.slug
              AND h.new_slug = c.slug
              AND (
                h.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
                OR (p.created_at <= h.created_at AND f.created_at <= h.created_at)
              )
          )
        )
    )
    OR EXISTS (
      SELECT 1 FROM persistence_requests pr
      WHERE pr.source_id = p.source_id
        AND pr.operation = 'maintenance'
        AND pr.state = 'committed'
        AND pr.intent->>'kind' = 'managed_maintenance_phantom_delete'
        AND pr.page_id = p.id
        AND pr.intent->>'canonical_slug' = c.slug
        AND pr.completed_at >= p.deleted_at
    )
  )
`;

const LIST_LEGACY_PHANTOM_REPOINT_IDS_SQL = `
SELECT DISTINCT p.id, p.source_id
FROM pages p
JOIN sources s ON s.id = p.source_id AND NOT s.archived
JOIN derivation_inputs di
  ON di.derived_table = 'facts'
 AND di.input_table = 'pages'
 AND di.input_id = p.id::text
JOIN facts f
  ON f.id = CASE WHEN di.derived_id ~ '^[0-9]{1,18}$' THEN di.derived_id::bigint ELSE NULL END
 AND f.source_id = p.source_id
JOIN pages c
  ON c.source_id = p.source_id
 AND c.slug = f.source_markdown_slug
 AND c.id <> p.id
 AND c.slug LIKE '%/%'
WHERE p.deleted_at IS NOT NULL
  AND p.deleted_at < now() - ($1 || ' hours')::interval
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND NOT pg_catalog.row_security_active('pages')
  AND NOT pg_catalog.row_security_active('facts')
  AND NOT pg_catalog.row_security_active('derivation_inputs')
  AND NOT pg_catalog.row_security_active('slug_aliases')
  AND NOT pg_catalog.row_security_active('slug_rename_history')
  AND NOT pg_catalog.row_security_active('persistence_requests')
  AND NOT pg_catalog.row_security_active('access_rules')
  AND NOT pg_catalog.row_security_active('access_pending_coverage')
  AND NOT pg_catalog.row_security_active('op_checkpoints')
  AND NOT (CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE gbrain_owner_only_lineage('pages', p.id) END)
  AND NOT gbrain_access_state_unreadable()
  AND NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
  AND p.folder_rule_ids IS NULL
  AND p.page_readers IS NULL
  AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND p.frontmatter ? 'readable_by', false)
  AND NOT EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
  AND NOT EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix) AND (apc.detail -> 'purge_replay' IS NULL OR apc.detail - 'purge_replay' <> '{}'::jsonb))
  AND (COALESCE(p.frontmatter->>'visibility', 'world') <> 'private' OR COALESCE(c.frontmatter->>'visibility', '') = 'private')
  AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND (p.frontmatter ? 'private' OR p.frontmatter ? 'confidential' OR p.frontmatter ? 'sensitivity' OR p.frontmatter ? 'derived_from'), false)
  AND (
    EXISTS (
      SELECT 1 FROM slug_aliases sa
      WHERE sa.source_id = p.source_id
        AND sa.alias_slug = p.slug
        AND sa.canonical_slug = c.slug
        AND (
          (sa.notes = 'rename' AND (
            sa.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
            OR (p.created_at <= sa.created_at AND f.created_at <= sa.created_at)
          ))
          OR EXISTS (
            SELECT 1 FROM slug_rename_history h
            WHERE h.source_id = p.source_id
              AND h.old_slug = p.slug
              AND h.new_slug = c.slug
              AND (
                h.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
                OR (p.created_at <= h.created_at AND f.created_at <= h.created_at)
              )
          )
        )
    )
    OR EXISTS (
      SELECT 1 FROM persistence_requests pr
      WHERE pr.source_id = p.source_id
        AND pr.operation = 'maintenance'
        AND pr.state = 'committed'
        AND pr.intent->>'kind' = 'managed_maintenance_phantom_delete'
        AND pr.page_id = p.id
        AND pr.intent->>'canonical_slug' = c.slug
        AND pr.completed_at >= p.deleted_at
    )
  )
ORDER BY p.id ASC
`;

const PHANTOM_UNREPOINTABLE_DERIVED_LIVE_TARGETS_SQL = `
SELECT DISTINCT p.id AS page_id, t.slug AS target_slug, f.id::bigint AS fact_id
FROM pages p
JOIN derivation_inputs di
  ON di.derived_table = 'facts'
 AND di.input_table = 'pages'
 AND di.input_id = p.id::text
JOIN facts f
  ON f.id = CASE WHEN di.derived_id ~ '^[0-9]{1,18}$' THEN di.derived_id::bigint ELSE NULL END
 AND f.source_id = p.source_id
 AND f.expired_at IS NULL
JOIN pages t
  ON t.source_id = p.source_id
 AND t.id <> p.id
 AND (t.slug = f.source_markdown_slug OR t.slug = f.entity_slug)
WHERE p.id = ANY($1::int[])
  AND p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND NOT COALESCE((
    f.source_markdown_slug IS NOT NULL
    AND t.slug = f.source_markdown_slug
    AND t.slug LIKE '%/%'
    AND NOT pg_catalog.row_security_active('pages')
    AND NOT pg_catalog.row_security_active('facts')
    AND NOT pg_catalog.row_security_active('derivation_inputs')
    AND NOT pg_catalog.row_security_active('slug_aliases')
    AND NOT pg_catalog.row_security_active('slug_rename_history')
    AND NOT pg_catalog.row_security_active('persistence_requests')
    AND NOT pg_catalog.row_security_active('access_rules')
    AND NOT pg_catalog.row_security_active('access_pending_coverage')
    AND NOT pg_catalog.row_security_active('op_checkpoints')
    AND NOT (CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE gbrain_owner_only_lineage('pages', p.id) END)
    AND NOT gbrain_access_state_unreadable()
    AND NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
    AND p.folder_rule_ids IS NULL
    AND p.page_readers IS NULL
    AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND p.frontmatter ? 'readable_by', false)
    AND NOT EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
    AND NOT EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix) AND (apc.detail -> 'purge_replay' IS NULL OR apc.detail - 'purge_replay' <> '{}'::jsonb))
    AND (COALESCE(p.frontmatter->>'visibility', 'world') <> 'private' OR COALESCE(t.frontmatter->>'visibility', '') = 'private')
    AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND (p.frontmatter ? 'private' OR p.frontmatter ? 'confidential' OR p.frontmatter ? 'sensitivity' OR p.frontmatter ? 'derived_from'), false)
    AND (
      EXISTS (
        SELECT 1 FROM slug_aliases sa
        WHERE sa.source_id = p.source_id
          AND sa.alias_slug = p.slug
          AND sa.canonical_slug = t.slug
          AND (
            (sa.notes = 'rename' AND (
              sa.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
              OR (p.created_at <= sa.created_at AND f.created_at <= sa.created_at)
            ))
            OR EXISTS (
              SELECT 1 FROM slug_rename_history h
              WHERE h.source_id = p.source_id
                AND h.old_slug = p.slug
                AND h.new_slug = t.slug
                AND (
                  h.created_at >= CASE WHEN p.updated_at <= p.deleted_at THEN GREATEST(p.created_at, p.updated_at) ELSE p.created_at END
                  OR (p.created_at <= h.created_at AND f.created_at <= h.created_at)
                )
            )
          )
      )
      OR EXISTS (
        SELECT 1 FROM persistence_requests pr
        WHERE pr.source_id = p.source_id
          AND pr.operation = 'maintenance'
          AND pr.state = 'committed'
          AND pr.intent->>'kind' = 'managed_maintenance_phantom_delete'
          AND pr.page_id = p.id
          AND pr.intent->>'canonical_slug' = t.slug
          AND pr.completed_at >= p.deleted_at
      )
    )
  ), false)
ORDER BY p.id ASC, t.slug ASC, f.id ASC
`;

interface RepeatedLegacyRepointRow {
  page_id: number;
  source_id: string;
  phantom_slug: string;
  canonical_id: number;
  fact_id: number;
  has_prior_marker: boolean;
}

type RepeatedRepointScope =
  | { kind: 'page'; pageId: number }
  | { kind: 'pages'; pageIds: readonly number[] }
  | { kind: 'expired'; hours: string };

async function findRepeatedLegacyPhantomRepointRows(
  exec: Raw,
  scope: RepeatedRepointScope,
): Promise<RepeatedLegacyRepointRow[]> {
  if (scope.kind === 'pages' && scope.pageIds.length === 0) return [];
  const lead = trustedSql(boundedBodyPrefixSql('p'));
  const scopeFilter = scope.kind === 'page'
    ? sqlFragment`p.id = ${scope.pageId}::int`
    : scope.kind === 'pages'
      ? sqlFragment`p.id = ANY(${[...new Set(scope.pageIds)]}::int[])`
      : sqlFragment`p.deleted_at < now() - (${scope.hours}::text || ' hours')::interval AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND NOT s.archived)`;
  const { text, params } = renderFragment(sqlFragment`
SELECT p.id AS page_id,
       p.source_id,
       p.slug AS phantom_slug,
       c.id::bigint AS canonical_id,
       f.id::bigint AS fact_id,
       f.fact AS fact_text,
       ${lead} AS body_lead,
       EXISTS (
         SELECT 1 FROM op_checkpoints oc
         WHERE oc.op = 'phantom-redirect-tombstone'
           AND oc.fingerprint = p.id::text
           AND p.deleted_at = (oc.completed_keys->0->>'deleted_at')::timestamptz
       ) AS has_prior_marker
FROM pages p
JOIN derivation_inputs di
  ON di.derived_table = 'facts'
 AND di.input_table = 'pages'
 AND di.input_id = p.id::text
JOIN facts f
  ON f.id = CASE WHEN di.derived_id ~ '^[0-9]{1,18}$' THEN di.derived_id::bigint ELSE NULL END
 AND f.source_id = p.source_id
JOIN pages c
  ON c.source_id = p.source_id
 AND c.slug = f.source_markdown_slug
 AND c.id <> p.id
 AND c.slug LIKE '%/%'
WHERE ${scopeFilter}
  AND p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND p.body_storage = 'inline'
  AND NOT pg_catalog.row_security_active('pages')
  AND NOT pg_catalog.row_security_active('facts')
  AND NOT pg_catalog.row_security_active('derivation_inputs')
  AND NOT pg_catalog.row_security_active('slug_aliases')
  AND NOT pg_catalog.row_security_active('slug_rename_history')
  AND NOT pg_catalog.row_security_active('persistence_requests')
  AND NOT pg_catalog.row_security_active('access_rules')
  AND NOT pg_catalog.row_security_active('access_pending_coverage')
  AND NOT pg_catalog.row_security_active('op_checkpoints')
  AND NOT (CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE gbrain_owner_only_lineage('pages', p.id) END)
  AND NOT gbrain_access_state_unreadable()
  AND NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
  AND p.folder_rule_ids IS NULL
  AND p.page_readers IS NULL
  AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND p.frontmatter ? 'readable_by', false)
  AND NOT EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
  AND NOT EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix) AND (apc.detail -> 'purge_replay' IS NULL OR apc.detail - 'purge_replay' <> '{}'::jsonb))
  AND (COALESCE(p.frontmatter->>'visibility', 'world') <> 'private' OR COALESCE(c.frontmatter->>'visibility', '') = 'private')
  AND NOT COALESCE(jsonb_typeof(p.frontmatter) = 'object' AND (p.frontmatter ? 'private' OR p.frontmatter ? 'confidential' OR p.frontmatter ? 'sensitivity' OR p.frontmatter ? 'derived_from'), false)
  AND strpos(COALESCE(${lead}, ''), ${FACTS_FENCE_BEGIN}) > 0
  AND EXISTS (
    SELECT 1 FROM slug_aliases sa
    WHERE sa.source_id = p.source_id
      AND sa.alias_slug = p.slug
      AND sa.canonical_slug = c.slug
      AND (
        sa.notes = 'rename'
        OR EXISTS (
          SELECT 1 FROM slug_rename_history h
          WHERE h.source_id = p.source_id
            AND h.old_slug = p.slug
            AND h.new_slug = c.slug
        )
      )
  )
ORDER BY p.id ASC, f.id ASC`);
  const candidates = await exec.executeRaw<{
    page_id: number | string;
    source_id: string;
    phantom_slug: string;
    canonical_id: number | string;
    fact_id: number | string;
    fact_text: string;
    body_lead: string | null;
    has_prior_marker: boolean;
  }>(text, params);
  if (!candidates.length) return [];
  const claimCache = new Map<number, Set<string> | null>();
  const provenPairs = new Set<string>();
  for (const row of candidates) {
    const pid = Number(row.page_id);
    const pairKey = `${pid}:${Number(row.canonical_id)}`;
    if (provenPairs.has(pairKey)) continue;
    const target = row.fact_text?.trim();
    if (!target) continue;
    const claims = await resolveRepeatedStubClaims(exec, pid, row.body_lead, claimCache);
    if (!claims || !claims.has(target)) continue;
    provenPairs.add(pairKey);
  }
  if (!provenPairs.size) return [];
  const out: RepeatedLegacyRepointRow[] = [];
  for (const row of candidates) {
    const pid = Number(row.page_id);
    const cid = Number(row.canonical_id);
    if (!provenPairs.has(`${pid}:${cid}`)) continue;
    out.push({
      page_id: pid,
      source_id: row.source_id,
      phantom_slug: row.phantom_slug,
      canonical_id: cid,
      fact_id: Number(row.fact_id),
      has_prior_marker: Boolean(row.has_prior_marker),
    });
  }
  return out;
}

export const FILTER_PHANTOM_RESIDUE_PAGE_IDS_SQL = `
SELECT p.id
FROM pages p
WHERE p.id = ANY($1::int[])
  AND p.deleted_at IS NOT NULL
  AND (
    (jsonb_typeof(p.frontmatter->'tags') = 'array' AND jsonb_array_length(p.frontmatter->'tags') > 0)
    OR (jsonb_typeof(p.frontmatter->'tags') = 'string' AND btrim(p.frontmatter->>'tags') <> '')
    OR (jsonb_typeof(p.frontmatter) = 'object' AND EXISTS (SELECT 1 FROM jsonb_object_keys(p.frontmatter) AS k WHERE k NOT IN ('title', 'type', 'tags')))
    OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = p.id OR te.event_page_id = p.id)
    OR EXISTS (SELECT 1 FROM files f WHERE f.page_id = p.id OR (f.page_id IS NULL AND f.page_slug = p.slug AND (f.source_id = p.source_id OR f.source_id IS NULL)))
    OR EXISTS (SELECT 1 FROM raw_data rd WHERE rd.page_id = p.id)
    OR EXISTS (SELECT 1 FROM entity_identities ei WHERE ei.source_id = p.source_id AND ei.page_id = p.id)
    OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = p.id)
    OR EXISTS (SELECT 1 FROM tags tg WHERE tg.page_id = p.id)
    OR EXISTS (SELECT 1 FROM link_transitions lt WHERE lt.from_page_id = p.id OR lt.to_page_id = p.id OR lt.origin_page_id = p.id)
    OR EXISTS (SELECT 1 FROM link_edge_proposals lep WHERE lep.from_page_id = p.id OR lep.a_to_page_id = p.id OR lep.b_to_page_id = p.id OR lep.ending_to_page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id = p.source_id AND pa.slug = p.slug)
    OR EXISTS (SELECT 1 FROM open_loops ol WHERE (ol.source_id = p.source_id AND ol.page_slug = p.slug) OR (COALESCE(ol.counterparty_source_id, ol.source_id) = p.source_id AND ol.counterparty_slug = p.slug))
    OR EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
    OR EXISTS (SELECT 1 FROM guest_promotions gp WHERE gp.guest_page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_label_guards plg WHERE plg.page_id = p.id)
    OR EXISTS (SELECT 1 FROM secret_store_occurrence sso WHERE sso.commit_sha IS NULL AND (sso.page_id = p.id OR (sso.page_id IS NULL AND sso.source_id = p.source_id AND sso.slug = p.slug)))
    OR EXISTS (SELECT 1 FROM synthesis_evidence se WHERE se.synthesis_page_id = p.id OR se.take_page_id = p.id)
    OR EXISTS (SELECT 1 FROM core_edit_notices cen WHERE cen.page_id = p.id OR (cen.source_id = p.source_id AND cen.slug = p.slug))
    OR EXISTS (SELECT 1 FROM write_gate_holds wgh WHERE wgh.source_id = p.source_id AND (wgh.page_id = p.id OR (wgh.page_id IS NULL AND (wgh.slug = p.slug OR p.id::bigint = ANY(COALESCE(wgh.page_candidates, '{}'::bigint[]))))))
    OR EXISTS (SELECT 1 FROM drift_decisions dd WHERE dd.page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_body_manifest pbm WHERE pbm.page_id = p.id)
    OR EXISTS (SELECT 1 FROM page_body_stagings pbs WHERE pbs.state IN ('open', 'sealed', 'prepared') AND (pbs.page_id = p.id OR (pbs.source_id = p.source_id AND pbs.slug = p.slug)))
    OR EXISTS (SELECT 1 FROM take_proposals tp WHERE tp.source_id = p.source_id AND tp.page_slug = p.slug)
    OR EXISTS (SELECT 1 FROM pinned_questions pq WHERE pq.source_id = p.source_id AND pq.slug = p.slug)
    OR EXISTS (SELECT 1 FROM question_evidence qe WHERE qe.page_id = p.id OR (qe.page_id IS NULL AND qe.source_id = p.source_id AND qe.page_slug = p.slug))
    OR EXISTS (SELECT 1 FROM memory_proposals mp WHERE mp.source_id = p.source_id AND (mp.slug = p.slug OR mp.to_slug = p.slug))
    OR EXISTS (SELECT 1 FROM trust_proposals tp2 WHERE tp2.source_id = p.source_id AND ((tp2.target_table = 'pages' AND tp2.target_id = p.id) OR (tp2.related_table = 'pages' AND tp2.related_id = p.id)))
    OR p.folder_rule_ids IS NOT NULL
    OR p.page_readers IS NOT NULL
    OR gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)
    OR EXISTS (SELECT 1 FROM access_rules ar WHERE ar.source_id = p.source_id AND starts_with(p.slug, ar.prefix) AND (right(ar.prefix, 1) = '/' OR p.slug = ar.prefix))
    OR EXISTS (SELECT 1 FROM access_pending_coverage apc WHERE apc.source_id = p.source_id AND starts_with(p.slug, apc.prefix) AND (apc.prefix = '' OR right(apc.prefix, 1) = '/' OR p.slug = apc.prefix))
    OR gbrain_access_state_unreadable()
    OR CASE WHEN gbrain_owner_only_marks_denied('r') THEN gbrain_owner_only_lineage() ELSE (gbrain_owner_only_lineage('pages', p.id) OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))) AND gbrain_owner_only_lineage('facts', f.id))) END
    OR EXISTS (SELECT 1 FROM derivation_inputs di WHERE (di.derived_table = 'pages' AND di.derived_id = p.id::text) OR (di.input_table = 'pages' AND di.input_id = p.id::text))
    OR EXISTS (SELECT 1 FROM facts f JOIN derivation_inputs di ON (di.derived_table = 'facts' AND di.derived_id = f.id::text AND NOT (di.input_table = 'pages' AND di.input_id = p.id::text)) OR (di.input_table = 'facts' AND di.input_id = f.id::text) WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))))
    OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE (nr.derived_table = 'pages' AND nr.derived_id = p.id::text) OR (nr.derived_table = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = (CASE WHEN nr.derived_id ~ '^[0-9]{1,18}$' THEN nr.derived_id::bigint END) AND f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug) OR (f.entity_slug = p.slug AND (f.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug)))))))
    OR EXISTS (SELECT 1 FROM links l WHERE l.origin_page_id = p.id)
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND (f.expired_at IS NULL OR f.dimension IS NOT NULL))
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug IS NULL AND f.expired_at IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import') AND md5(split_part(f.context, ' — ', 1)) = md5(p.slug) AND split_part(f.context, ' — ', 1) = p.slug)
    OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.entity_slug = p.slug AND f.expired_at IS NULL AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug <> p.slug) AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> p.slug))
    OR EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['timeline_entries','files','raw_data','entity_identities','takes','tags','link_transitions','link_edge_proposals','page_aliases','open_loops','guest_marks','guest_promotions','page_label_guards','secret_store_occurrence','synthesis_evidence','core_edit_notices','write_gate_holds','drift_decisions','page_body_manifest','page_body_stagings','take_proposals','pinned_questions','question_evidence','memory_proposals','trust_proposals','derivation_inputs','needs_rederive','access_rules','access_pending_coverage','links','facts']::text[]) AS rls_t(rel) WHERE pg_catalog.row_security_active(rls_t.rel))
  )
`;

type RepeatedHoldScope =
  | { kind: 'page'; pageId: number }
  | { kind: 'all'; hours: string }
  | { kind: 'canonicals'; sourceId: string; canonicalSlugs: readonly string[]; skipResidueFilter?: boolean };

async function findRepeatedLegacyPhantomHoldPages(
  exec: Raw,
  scope: RepeatedHoldScope,
): Promise<PhantomResidueTombstone[]> {
  if (scope.kind === 'canonicals' && scope.canonicalSlugs.length === 0) return [];
  const lead = trustedSql(boundedBodyPrefixSql('p'));
  const expiredExpr = scope.kind === 'all'
    ? sqlFragment`p.deleted_at < now() - (${scope.hours}::text || ' hours')::interval`
    : sqlFragment`false`;
  const scopeFilter = scope.kind === 'page'
    ? sqlFragment`p.id = ${scope.pageId}::int`
    : scope.kind === 'canonicals'
      ? sqlFragment`sa.source_id = ${scope.sourceId}::text AND sa.canonical_slug = ANY(${[...scope.canonicalSlugs]}::text[]) AND NOT (p.slug = ANY(${[...scope.canonicalSlugs]}::text[]))`
      : sqlFragment`true`;
  const { text, params } = renderFragment(sqlFragment`
SELECT p.id,
       p.source_id,
       p.slug,
       ${expiredExpr} AS expired,
       f.fact AS fact_text,
       ${lead} AS body_lead
FROM pages p
JOIN slug_aliases sa
  ON sa.source_id = p.source_id
 AND sa.alias_slug = p.slug
 AND sa.canonical_slug LIKE '%/%'
JOIN facts f
  ON f.source_id = p.source_id
 AND f.source_markdown_slug = sa.canonical_slug
WHERE ${scopeFilter}
  AND p.deleted_at IS NOT NULL
  AND p.slug NOT LIKE '%/%'
  AND p.database_only_reason IS DISTINCT FROM 'origin_twin'
  AND p.body_storage = 'inline'
  AND NOT EXISTS (
    SELECT 1 FROM op_checkpoints oc
    WHERE oc.op = 'phantom-redirect-tombstone'
      AND oc.fingerprint = p.id::text
      AND p.deleted_at = (oc.completed_keys->0->>'deleted_at')::timestamptz
  )
  AND strpos(COALESCE(${lead}, ''), ${FACTS_FENCE_BEGIN}) > 0
  AND (
    sa.notes = 'rename'
    OR EXISTS (
      SELECT 1 FROM slug_rename_history h
      WHERE h.source_id = p.source_id
        AND h.old_slug = p.slug
        AND h.new_slug = sa.canonical_slug
    )
  )
ORDER BY p.deleted_at ASC, p.source_id ASC, p.slug ASC`);
  const candidates = await exec.executeRaw<{
    id: number | string;
    source_id: string;
    slug: string;
    expired: boolean;
    fact_text: string;
    body_lead: string | null;
  }>(text, params);
  if (!candidates.length) return [];
  const claimCache = new Map<number, Set<string> | null>();
  const seen = new Set<number>();
  const matched: PhantomResidueTombstone[] = [];
  for (const row of candidates) {
    const pid = Number(row.id);
    if (seen.has(pid)) continue;
    const target = row.fact_text?.trim();
    if (!target) continue;
    const claims = await resolveRepeatedStubClaims(exec, pid, row.body_lead, claimCache);
    if (!claims || !claims.has(target)) continue;
    seen.add(pid);
    matched.push({ id: pid, source_id: row.source_id, slug: row.slug, expired: Boolean(row.expired) });
  }
  if (!matched.length) return [];
  if (scope.kind === 'canonicals' && scope.skipResidueFilter) return matched;
  const residueRows = await exec.executeRaw<{ id: number | string }>(
    FILTER_PHANTOM_RESIDUE_PAGE_IDS_SQL,
    [matched.map(r => r.id)],
  );
  const residueIds = new Set(residueRows.map(r => Number(r.id)));
  return matched.filter(r => residueIds.has(r.id));
}

/**
 * Repoint self-derivation edges for moved phantom facts from ('pages', phantomId)
 * to ('pages', canonicalId) inside the redirect commit transaction so purging the
 * phantom tombstone past retention does not scrub the moved facts from canonical.
 */
export async function repointMovedFactDerivationInputs(
  exec: Raw,
  phantomId: number,
  canonicalId: number,
  movedFactIds: readonly number[],
): Promise<void> {
  if (!movedFactIds.length || phantomId === canonicalId) return;
  const ids = movedFactIds.map(String);
  await exec.executeRaw(REPOINT_MOVED_FACT_DERIVATION_INPUTS_INSERT_SQL, [String(phantomId), String(canonicalId), ids]);
  await exec.executeRaw(REPOINT_MOVED_FACT_DERIVATION_INPUTS_DELETE_SQL, [String(phantomId), ids]);
}

/**
 * Repoint legacy pre-fix derivation_inputs edges on a soft-deleted phantom tombstone
 * for facts that were already moved to its live canonical page before this fix shipped.
 * Runs inside the purge transaction BEFORE derived-row walks so neither automatic nor
 * manual --yes purges scrub moved facts from the live canonical page. The mark that keeps a
 * source closed after a restore does not stop it: the edge stays in its source.
 * Null with `ifPresent`, for a restore of an older schema: nothing there tells whose the facts are.
 */
export async function repointLegacyPhantomDerivationInputs(exec: Raw, pageId: number): Promise<number>;
export async function repointLegacyPhantomDerivationInputs(exec: Raw, pageId: number, opts: { ifPresent: true }): Promise<number | null>;
export async function repointLegacyPhantomDerivationInputs(
  exec: Raw,
  pageId: number,
  opts: { ifPresent?: true } = {},
): Promise<number | null> {
  if (opts.ifPresent) {
    const [stub] = await exec.executeRaw<{ known: boolean }>(
      "SELECT to_regprocedure('gbrain_owner_only_marks_denied(text)') IS NOT NULL AS known FROM pages WHERE id = $1::int AND deleted_at IS NOT NULL", [pageId]);
    if (!stub?.known) return stub ? null : 0;
  }
  const rows = await exec.executeRaw<{ canonical_id: number | string; fact_id: number | string }>(
    FIND_LEGACY_PHANTOM_REPOINT_SQL,
    [pageId],
  );
  const repeated = await findRepeatedLegacyPhantomRepointRows(exec, { kind: 'page', pageId });
  if (!rows.length && !repeated.length) return 0;
  const byCanonical = new Map<number, Set<number>>();
  const add = (cid: number, fid: number) => {
    const set = byCanonical.get(cid) ?? new Set<number>();
    set.add(fid);
    byCanonical.set(cid, set);
  };
  for (const row of rows) add(Number(row.canonical_id), Number(row.fact_id));
  let repeatedUnmarkedMeta: { source_id: string; slug: string } | null = null;
  for (const row of repeated) {
    add(row.canonical_id, row.fact_id);
    if (!row.has_prior_marker && !repeatedUnmarkedMeta) {
      repeatedUnmarkedMeta = { source_id: row.source_id, slug: row.phantom_slug };
    }
  }
  let count = 0;
  for (const [canonicalId, factIdSet] of byCanonical) {
    const factIds = [...factIdSet];
    await repointMovedFactDerivationInputs(exec, pageId, canonicalId, factIds);
    count += factIds.length;
  }
  if (repeatedUnmarkedMeta && count > 0) {
    await recordPhantomRedirectTombstone(exec, pageId, repeatedUnmarkedMeta.source_id, repeatedUnmarkedMeta.slug);
  }
  return count;
}

/**
 * List expired soft-deleted phantom tombstone IDs carrying repointable legacy moved-fact
 * derivation_inputs edges, sorted ascending for deadlock-free locking.
 */
export async function listLegacyPhantomRepointIds(
  exec: Raw,
  olderThanHours: number,
): Promise<Array<{ id: number; source_id: string }>> {
  const hours = String(Math.max(0, Math.floor(olderThanHours)));
  const rows = await exec.executeRaw<{ id: number | string; source_id: string }>(LIST_LEGACY_PHANTOM_REPOINT_IDS_SQL, [hours]);
  const repeated = await findRepeatedLegacyPhantomRepointRows(exec, { kind: 'expired', hours });
  const byId = new Map<number, string>();
  for (const r of rows) byId.set(Number(r.id), r.source_id);
  for (const r of repeated) {
    if (!byId.has(r.page_id)) byId.set(r.page_id, r.source_id);
  }
  return [...byId.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, source_id]) => ({ id, source_id }));
}

/**
 * Read-only lookup of live page slugs whose active facts still depend on the given
 * phantom tombstone IDs through edges that cannot be safely auto-repointed, so holds,
 * dry-run previews, and manual purge consent prompts explicitly disclose that loss.
 */
export async function readPhantomUnrepointableDerivedTargets(
  exec: Raw,
  pageIds: readonly number[],
): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  if (!pageIds.length) return out;
  const rows = await exec.executeRaw<{ page_id: number | string; target_slug: string; fact_id: number | string }>(
    PHANTOM_UNREPOINTABLE_DERIVED_LIVE_TARGETS_SQL,
    [[...new Set(pageIds)]],
  );
  if (!rows.length) return out;
  const candidatePageIds = [...new Set(rows.map(r => Number(r.page_id)))];
  const repeated = await findRepeatedLegacyPhantomRepointRows(exec, { kind: 'pages', pageIds: candidatePageIds });
  const repointableFactKeys = new Set(repeated.map(r => `${r.page_id}:${r.fact_id}`));
  for (const row of rows) {
    const pid = Number(row.page_id);
    if (repointableFactKeys.has(`${pid}:${Number(row.fact_id)}`)) continue;
    const list = out.get(pid) ?? [];
    if (!list.includes(row.target_slug)) list.push(row.target_slug);
    out.set(pid, list);
  }
  return out;
}

/** True iff the page owns any unmoved row across all residue tables. */
export async function phantomHasUnmovedRows(
  exec: Raw,
  pageId: number,
  sourceId: string,
  slug: string,
  fenceRowNums: readonly number[] = [],
): Promise<boolean> {
  const rows = await exec.executeRaw<{ has_residue: number }>(
    PHANTOM_UNMOVED_ROWS_SQL,
    [pageId, sourceId, slug, [...fenceRowNums]],
  );
  return rows.length > 0;
}

export interface PhantomResidueTombstone {
  id: number;
  source_id: string;
  slug: string;
  expired: boolean;
}

/**
 * Every soft-deleted phantom-redirect tombstone still holding unmoved residue
 * rows, whatever its age, so automatic purges cannot race a tombstone across
 * the retention cutoff.
 */
export async function readPhantomResidueTombstones(
  exec: Raw,
  olderThanHours: number,
): Promise<PhantomResidueTombstone[]> {
  const hours = String(Math.max(0, Math.floor(olderThanHours)));
  const rows = await exec.executeRaw<{ id: number | string; source_id: string; slug: string; expired: boolean }>(
    PHANTOM_RESIDUE_TOMBSTONES_SQL,
    [hours],
  );
  const repeated = await findRepeatedLegacyPhantomHoldPages(exec, { kind: 'all', hours });
  if (!repeated.length) return rows.map(row => ({ ...row, id: Number(row.id) }));
  const seen = new Set(rows.map(row => Number(row.id)));
  const merged = rows.map(row => ({ ...row, id: Number(row.id) }));
  for (const row of repeated) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      merged.push(row);
    }
  }
  return merged;
}

export const PHANTOM_RESIDUE_HELD_CODE = 'phantom_redirect_residue_unreviewed';

/** The blocked entry for a phantom-redirect tombstone with unmoved residue held by an automatic purge. */
export const phantomResidueHeld = (
  row: { source_id: string; slug: string },
  olderThanHours: number,
  derivedLiveTargets: readonly string[] = [],
) => ({
  source_id: row.source_id,
  slug: row.slug,
  code: PHANTOM_RESIDUE_HELD_CODE,
  reason: `This root page was soft-deleted by a phantom redirect while still holding unmoved data (attachments, raw data, takes, tags, entity identities, or related records), so the automatic purge keeps it. `
    + (derivedLiveTargets.length
      ? `Purging this tombstone with --yes will also permanently remove derived facts from other page(s) (live or soft-deleted and still restorable): ${derivedLiveTargets.join(', ')}. `
      : '')
    + `Restore it with gbrain restore ${row.slug} --source-id ${row.source_id} --force (add --detach on an unmanaged brain whose markdown file was removed), `
    + `or review with gbrain pages purge-deleted --older-than ${olderThanHours}h --dry-run and purge with --yes; a purged page can only come back from a backup.`,
});
