/** Part 7b (7.5 takes, versions and receipt reads): the SQL each member runs, moved from its caller at master 509054b0be. */
import type { RawQuery, SqlExecutor } from './executor.ts';
import { renderFragment, sqlFragment } from './fragment.ts';
import type { StoredWorktreeManifest } from '../persistence/worktree-manifest.ts';

/** The content columns of a page version (repair overwritten-edits renders them as `revert_version` does). */
export interface OverwriteContentRow {
  body_storage: string | null; title: string | null; type: string | null; compiled_truth: string | null; timeline: string | null;
  frontmatter: Record<string, unknown> | null; tags: unknown;
}
export interface ArchivedVersionBody { id: number; body_storage: string | null; compiled_truth: string | null; timeline: string | null }
/** A source's content receipt and the owner binding of its worktree. */
export interface ContentReceiptBinding {
  incarnation: string; brain_id: string; key: string; value: string; owner_host_id: string;
  manifest: StoredWorktreeManifest | null; worktree_root: string; relative_path: string;
}

/** repair accepted-takes (src/core/repair/accepted-takes.ts, archivedRow). */
export async function readArchivedVersionBody(exec: RawQuery, pageId: number, receiptId: string): Promise<ArchivedVersionBody | null> {
  const [version] = await exec.executeRaw<ArchivedVersionBody>(
    `SELECT id::int AS id, body_storage, compiled_truth, timeline FROM page_versions
      WHERE page_id = $1 AND archived_write_request_id::text = $2 ORDER BY id DESC LIMIT 1`, [pageId, receiptId]);
  return version ?? null;
}

/** repair overwritten-edits (src/core/repair/overwritten-edits.ts, versionMarkdown). */
export async function readVersionContent(exec: RawQuery, versionId: number, pageId: number): Promise<OverwriteContentRow | null> {
  const [row] = await exec.executeRaw<OverwriteContentRow>(
    'SELECT body_storage, title, type, compiled_truth, timeline, frontmatter, tags FROM page_versions WHERE id=$1 AND page_id=$2', [versionId, pageId]);
  return row ?? null;
}

/** repair redacted-facts (src/core/repair/redacted-facts.ts): master's statement carried its constant limit in the text, so `limit` is written in the same place. */
export async function listRetainedVersionBodies(exec: RawQuery, pageId: number, limit: number): Promise<Array<{ id: number; compiled_truth: string }>> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error(`listRetainedVersionBodies: limit must be a non-negative whole number: ${String(limit)}`);
  const { text, params } = renderFragment(sqlFragment`SELECT id, compiled_truth FROM page_versions
    WHERE page_id=${pageId} AND compiled_truth IS NOT NULL ORDER BY id DESC LIMIT ${limit}`);
  return exec.executeRaw<{ id: number; compiled_truth: string }>(text, params);
}

/** repair content-receipt-root (src/core/repair/content-receipt-root.ts, verdicts). */
export async function readContentReceiptBinding(exec: RawQuery, sourceId: string): Promise<ContentReceiptBinding | null> {
  const [row] = await exec.executeRaw<ContentReceiptBinding>(
    `SELECT s.incarnation::text AS incarnation,p.brain_id,c.key,c.value,w.owner_host_id::text AS owner_host_id,w.manifest,h.local_path AS worktree_root,b.relative_path
         FROM sources s JOIN persistence_brain p ON p.singleton=1
         JOIN config c ON c.key='shared_skills.content.v1.'||s.id||'.'||s.incarnation::text
         JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
         JOIN persistence_worktrees w ON w.id=b.worktree_id
         JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=w.owner_host_id
        WHERE s.id=$1`, [sourceId]);
  return row ?? null;
}

/** repair content-receipt-root (apply): the receipt's row locked in the caller's transaction, so `exec` is that transaction's executor. */
export async function readConfigForUpdate(exec: Pick<SqlExecutor, 'executeRaw'>, key: string): Promise<string | null> {
  const [row] = await exec.executeRaw<{ value: string }>('SELECT value FROM config WHERE key=$1 FOR UPDATE', [key]);
  return row?.value ?? null;
}
