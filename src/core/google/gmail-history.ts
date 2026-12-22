/**
 * What a saved Gmail page's version history still holds after its mail changed. The write that drops a message keeps the
 * page's earlier text as a version. No version is deleted, since one can hold the only copy of what a person wrote;
 * each version that may show more mail than the page is closed instead, so no reader over MCP gets it. That is every
 * version unless it records which messages it shows and the page shows all of them, and every version at all with
 * `google.gmail.redact_credentials` on, because earlier text can hold a value redaction now takes out.
 * The owner clears them with `gbrain pages prune-history`. The recorded events of a closed version become private with it,
 * and the brain is marked as holding lists of readers, so an older gbrain on the same database doesn't show it either.
 */
import type { BrainEngine } from '../engine.ts';
import { ACCESS_RESTRICTIONS_KEY } from '../search/private-visibility.ts';
import { gmailRedactionOn } from './gmail-redact.ts';
import { pageLabelIds } from './loops-exclusion.ts';
import { hasExcludedGmailPageLabel } from './types.ts';

const idsOf = (frontmatter: Record<string, unknown> | null) => Array.isArray(frontmatter?.message_ids) ? frontmatter.message_ids.map(String) : null;

/** The versions of a live page that are to be closed and are not yet. */
export async function versionsToClose(engine: BrainEngine, sourceId: string, slug: string): Promise<{ pageId: number; ids: number[] }> {
  const [page] = await engine.executeRaw<{ id: number | string; ids: unknown }>(
    `SELECT id, frontmatter->'message_ids' AS ids FROM pages WHERE source_id = $1 AND slug = $2 AND type = 'email' AND deleted_at IS NULL`, [sourceId, slug]);
  if (!page) return { pageId: 0, ids: [] };
  const shown = new Set(idsOf({ message_ids: typeof page.ids === 'string' ? JSON.parse(page.ids) : page.ids }) ?? []);
  const redacting = await gmailRedactionOn(engine);
  const versions = await engine.executeRaw<{ id: number | string; frontmatter: unknown }>(
    `SELECT id, frontmatter FROM page_versions WHERE page_id = $1 AND NOT (frontmatter->>'visibility' IS NOT DISTINCT FROM 'private' AND frontmatter->'readable_by' IS NOT DISTINCT FROM '[]'::jsonb)`, [Number(page.id)]);
  const closing = versions.filter((v) => {
    const frontmatter = (typeof v.frontmatter === 'string' ? JSON.parse(v.frontmatter) : v.frontmatter) as Record<string, unknown> | null;
    const ids = idsOf(frontmatter);
    return redacting || ids === null || ids.some((id) => !shown.has(id)) || hasExcludedGmailPageLabel(pageLabelIds(frontmatter ?? {}));
  });
  return { pageId: Number(page.id), ids: closing.map((v) => Number(v.id)) };
}

/** Runs after a write of the page, in its transaction, and for a sync that finds the page unchanged. */
export async function settleGmailHistory(tx: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const { pageId, ids } = await versionsToClose(tx, sourceId, slug);
  if (ids.length === 0) return;
  // An empty readers list is read by no remote caller, one with access to private pages included.
  await tx.executeRaw(`UPDATE page_versions SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private","readable_by":[]}'::jsonb WHERE page_id = $1 AND id = ANY($2::bigint[])`, [pageId, ids]);
  // The relaxed `search.remote_private_pages` skips readers on a brain without this mark; with it, private pages stay open there and only lists of readers bind.
  await tx.executeRaw(`INSERT INTO config (key, value) VALUES ('${ACCESS_RESTRICTIONS_KEY}', '1') ON CONFLICT (key) DO UPDATE SET value = '1' WHERE config.value IS DISTINCT FROM '1'`);
  await tx.executeRaw(`UPDATE belief_events e SET visibility = 'private' FROM belief_page_lifetimes l
    WHERE l.page_id = $1 AND e.page_lifetime = l.page_lifetime AND e.source_id = $3 AND e.subject_kind = 'page' AND e.visibility = 'world'
      AND (SELECT c.value->>'revision_after' FROM belief_events c WHERE c.page_lifetime = e.page_lifetime AND c.subject_kind = 'page' AND c.origin <> 'backfill' AND c.id <= e.id
             AND c.value->>'revision_after' IS NOT NULL ORDER BY c.id DESC LIMIT 1)
        IN (SELECT v.knowledge_revision::text FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE v.page_id = $1 AND v.id = ANY($2::bigint[]) AND v.knowledge_revision IS DISTINCT FROM p.knowledge_revision)`, [pageId, ids, sourceId]);
}
