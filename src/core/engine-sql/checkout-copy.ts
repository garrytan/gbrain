import type { BrainEngine } from '../engine.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;
export interface CheckoutPage { source_id: string; slug: string }

/** The binding's source rows, live and archived, with their folder below the checkout root. */
export async function checkoutMembers(engine: RawSql, worktreeId: string): Promise<Array<{ id: string; local_path: string | null; relative_path: string; last_commit: string | null }>> {
  return engine.executeRaw(`SELECT s.id,s.local_path,b.relative_path,s.last_commit FROM persistence_source_bindings b
    JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation WHERE b.worktree_id=$1::uuid ORDER BY s.id COLLATE "C"`, [worktreeId]);
}

/** Live pages with a recorded file, in id order after `after`. */
export async function recordedPageFiles(engine: RawSql, sourceIds: string[], after: string, limit: number): Promise<Array<CheckoutPage & { id: string; source_path: string }>> {
  return engine.executeRaw(`SELECT id::text AS id,source_id,slug,source_path FROM pages
    WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND source_path IS NOT NULL AND id>$2::bigint ORDER BY id LIMIT $3::int`, [sourceIds, after, limit]);
}

/** The live pages with a file that changed last: `written` by the newest committed writes, `dated` by the page's own date. */
export async function newestCheckoutPages(engine: RawSql, worktreeId: string, sourceIds: string[], limit: number): Promise<{ written: CheckoutPage[]; dated: CheckoutPage[] }> {
  const written = await engine.executeRaw<CheckoutPage>(`SELECT p.source_id,p.slug FROM pages p JOIN persistence_requests r ON r.source_id=p.source_id AND r.slug=p.slug AND r.worktree_id=$1::uuid AND r.state='committed'
    WHERE p.source_id=ANY($2::text[]) AND p.deleted_at IS NULL AND p.source_path IS NOT NULL GROUP BY p.source_id,p.slug ORDER BY max(r.sequence) DESC LIMIT $3::int`, [worktreeId, sourceIds, limit]);
  const dated = await engine.executeRaw<CheckoutPage>(`SELECT source_id,slug FROM pages
    WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND source_path IS NOT NULL ORDER BY updated_at DESC,id DESC LIMIT $2::int`, [sourceIds, limit]);
  return { written, dated };
}

/** The pages deleted last and the file each had, unless a live page has that file now. */
export async function newestDeletedPages(engine: RawSql, worktreeId: string, sourceIds: string[], limit: number): Promise<Array<CheckoutPage & { path: string }>> {
  return engine.executeRaw(`WITH gone AS (
      (SELECT source_id,slug,COALESCE(source_path,slug||'.md') AS path FROM pages WHERE source_id=ANY($2::text[]) AND deleted_at IS NOT NULL ORDER BY deleted_at DESC,id DESC LIMIT $3::int)
      UNION (SELECT source_id,slug,slug||'.md' FROM persistence_requests WHERE worktree_id=$1::uuid AND state='committed' AND operation IN ('delete_page','purge_page') ORDER BY sequence DESC LIMIT $3::int))
    SELECT g.source_id,g.slug,g.path FROM gone g WHERE g.source_id=ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM pages l WHERE l.source_id=g.source_id AND l.deleted_at IS NULL
      AND COALESCE(l.source_path,l.slug||'.md')=g.path)`, [worktreeId, sourceIds, limit]);
}

/** Locks the worktree and its host binding; false while a recovery or a refresh still owns the folder. */
export async function lockIdleOwnership(tx: RawSql, binding: { worktree_id: string; local_path: string | null; coordination_path: string | null }, hostId: string): Promise<boolean> {
  await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
  const [row] = await tx.executeRaw<{ ok: boolean }>(`SELECT w.owner_host_id=$2::uuid AND w.state='active' AND h.local_path=$3 AND h.coordination_path=$4
      AND NOT EXISTS (SELECT 1 FROM persistence_worktree_refreshes WHERE worktree_id=w.id AND state IN ('draining','fenced','merged','syncing','recovery_required'))
      AND NOT EXISTS (SELECT 1 FROM persistence_topology_changes WHERE state='recovering' AND w.id=ANY(worktree_ids))
      AND NOT EXISTS (SELECT 1 FROM persistence_requests WHERE worktree_id=w.id AND recovery IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM persistence_effects WHERE worktree_id=w.id AND recovery IS NOT NULL) AS ok
    FROM persistence_worktrees w JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=$2::uuid WHERE w.id=$1::uuid FOR UPDATE OF w,h`,
  [binding.worktree_id, hostId, binding.local_path, binding.coordination_path]);
  return row?.ok === true;
}

/** The newest committed write of the checkout, so a check outside a transaction can be tied to the one that acts on it. */
export async function newestCheckoutWrite(engine: RawSql, worktreeId: string): Promise<string> {
  const [row] = await engine.executeRaw<{ sequence: string }>("SELECT COALESCE(max(sequence),0)::text AS sequence FROM persistence_requests WHERE worktree_id=$1::uuid AND state='committed'", [worktreeId]);
  return row?.sequence ?? '0';
}
export async function checkoutBrainId(engine: RawSql): Promise<string> {
  const [brain] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text AS brain_id FROM persistence_brain WHERE singleton=1');
  return brain?.brain_id ?? '';
}

/** Points the host binding and the given sources at the checkout's new place. */
export async function moveCheckoutBinding(tx: RawSql, worktreeId: string, hostId: string, root: string, coordinationPath: string, sources: Array<{ id: string; path: string }>): Promise<void> {
  await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
  await tx.executeRaw('UPDATE persistence_host_bindings SET local_path=$3,coordination_path=$4 WHERE worktree_id=$1::uuid AND host_id=$2::uuid', [worktreeId, hostId, root, coordinationPath]);
  for (const source of sources) await tx.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1', [source.id, source.path]);
}
