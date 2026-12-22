/**
 * What a saved Gmail page's version history still holds after its mail changed. The write that drops a message keeps the
 * page's earlier text as a version, so `gbrain history` still shows it to the owner:
 *   - a version that shows a message the page no longer shows becomes `visibility: private`, so nobody who only reads the
 *     page over MCP gets the removed text;
 *   - with `google.gmail.redact_credentials` on, a version that holds a value redaction took out of the page is deleted.
 * The owner clears the rest with `gbrain pages prune-history`.
 */
import type { BrainEngine } from '../engine.ts';
import { pruneInlineVersionsById } from '../page-state/versions.ts';
import { gmailRedactionOn, mailSecretValues } from './gmail-redact.ts';

/** Runs after a write of the page, in its transaction where the caller has one. */
export async function settleGmailHistory(tx: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const [page] = await tx.executeRaw<{ id: number | string; compiled_truth: string | null }>(
    `SELECT id, compiled_truth FROM pages WHERE source_id = $1 AND slug = $2 AND type = 'email' AND deleted_at IS NULL AND jsonb_typeof(frontmatter->'message_ids') = 'array'`, [sourceId, slug]);
  if (!page) return;
  await tx.executeRaw(`UPDATE page_versions pv SET frontmatter = jsonb_set(COALESCE(pv.frontmatter, '{}'::jsonb), '{visibility}', '"private"')
    FROM pages p WHERE p.id = $1 AND pv.page_id = p.id AND pv.frontmatter->>'visibility' IS DISTINCT FROM 'private'
      AND CASE WHEN jsonb_typeof(pv.frontmatter->'message_ids') = 'array' THEN NOT ((pv.frontmatter->'message_ids') <@ (p.frontmatter->'message_ids'))
        ELSE COALESCE(NOT jsonb_exists(p.frontmatter->'message_ids', pv.frontmatter->>'message_id'), true)
          OR COALESCE(pv.frontmatter->>'message_count', '0')::numeric > jsonb_array_length(p.frontmatter->'message_ids') END`, [Number(page.id)]);
  if (page.compiled_truth === null || !await gmailRedactionOn(tx)) return;
  const versions = await tx.executeRaw<{ id: number | string; compiled_truth: string | null }>(
    'SELECT id, compiled_truth FROM page_versions WHERE page_id = $1', [Number(page.id)]);
  const holding = versions.filter((v) => mailSecretValues(v.compiled_truth ?? '').some((value) => !page.compiled_truth!.includes(value)));
  await pruneInlineVersionsById(tx, { pageId: Number(page.id), sourceId, slug }, holding.map((v) => Number(v.id)));
}
