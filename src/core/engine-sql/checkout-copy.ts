import type { BrainEngine } from '../engine.ts';
import type { SyncImportProvenance } from '../persistence/sync-holds.ts';
import { ADOPTION_KEY } from './write-misc.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;
export interface CheckoutPage { source_id: string; slug: string }

/** The binding's source rows, live and archived, with their folder below the checkout root. */
export async function checkoutMembers(engine: RawSql, worktreeId: string): Promise<Array<{ id: string; local_path: string | null; relative_path: string; last_commit: string | null; canonical_git: boolean }>> {
  return engine.executeRaw(`SELECT s.id,s.local_path,b.relative_path,s.last_commit,COALESCE(s.config->>'canonical','')='git' AS canonical_git FROM persistence_source_bindings b
    JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation WHERE b.worktree_id=$1::uuid ORDER BY s.id COLLATE "C"`, [worktreeId]);
}

export interface CheckoutPageState extends CheckoutPage { id: string; source_path: string | null; revision: string; incarnation: string; record: SyncImportProvenance | null }
/** Live pages with the record of their last import, newest first, before `before` (null: from the newest). */
export async function checkoutPages(engine: RawSql, sourceIds: string[], before: string | null, limit: number, provenanceOp: string): Promise<CheckoutPageState[]> {
  return engine.executeRaw(`SELECT p.id::text AS id,p.source_id,p.slug,p.source_path,p.knowledge_revision::text AS revision,s.incarnation::text AS incarnation,c.completed_keys->0 AS record
    FROM pages p JOIN sources s ON s.id=p.source_id LEFT JOIN op_checkpoints c ON c.op=$4 AND c.fingerprint=p.source_id||':'||s.incarnation::text||':'||p.id::text
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND ($2::bigint IS NULL OR p.id<$2::bigint) ORDER BY p.id DESC LIMIT $3::int`, [sourceIds, before, limit, provenanceOp]);
}

/** The deleted pages and the file each had, unless a live page has that file now. */
export async function deletedCheckoutPages(engine: RawSql, worktreeId: string, sourceIds: string[]): Promise<Array<CheckoutPage & { path: string; deleted_at: number | null }>> {
  return engine.executeRaw(`WITH gone AS (
      SELECT source_id,slug,COALESCE(source_path,slug||'.md') AS path,EXTRACT(EPOCH FROM deleted_at)::float8 AS deleted_at FROM pages WHERE source_id=ANY($2::text[]) AND deleted_at IS NOT NULL
      UNION SELECT source_id,slug,slug||'.md',NULL::float8 FROM persistence_requests WHERE worktree_id=$1::uuid AND state='committed' AND operation IN ('delete_page','purge_page'))
    SELECT g.source_id,g.slug,g.path,max(g.deleted_at) AS deleted_at FROM gone g WHERE g.source_id=ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM pages l WHERE l.source_id=g.source_id AND l.deleted_at IS NULL
      AND COALESCE(l.source_path,l.slug||'.md')=g.path) GROUP BY g.source_id,g.slug,g.path`, [worktreeId, sourceIds]);
}

/** Gives these pages a new revision, which no import, write receipt or agreement names. Their text stays, so a current search index stays current. */
export async function advanceRevisions(tx: RawSql, pageIds: string[]): Promise<void> {
  const current = await tx.executeRaw<{ id: string }>('SELECT id::text AS id FROM pages WHERE id=ANY($1::bigint[]) AND text_projection_revision=knowledge_revision', [pageIds]);
  await tx.executeRaw('UPDATE pages SET knowledge_revision=gen_random_uuid() WHERE id=ANY($1::bigint[])', [pageIds]);
  await tx.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE id=ANY($1::bigint[])', [current.map(page => page.id)]);
}

/** The same for deleted pages whose file is back, so a sync does not take that file for the page's newest text. */
export async function advanceDeletedRevisions(tx: RawSql, pages: CheckoutPage[]): Promise<void> {
  await tx.executeRaw(`UPDATE pages p SET knowledge_revision=gen_random_uuid() FROM unnest($1::text[],$2::text[]) AS g(source_id,slug)
    WHERE p.source_id=g.source_id AND p.slug=g.slug AND p.deleted_at IS NOT NULL`, [pages.map(page => page.source_id), pages.map(page => page.slug)]);
}

/**
 * Records who holds the checkout now (`WorktreeBinding.adoption`); a folder whose reservation carries another value is refused.
 * Git commits the replaced folder held up are due at once: they wait 30 s after a refusal, and the next sync waits for them.
 */
export async function recordAdoption(tx: RawSql, worktreeId: string, adoption: string): Promise<void> {
  await tx.executeRaw('INSERT INTO config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', [`${ADOPTION_KEY}${worktreeId}`, adoption]);
  await tx.executeRaw(`UPDATE persistence_effects SET next_attempt_at=now() WHERE worktree_id=$1::uuid AND state='queued' AND next_attempt_at>now()
    AND error_code IN ('recovery_required','owner_marker_missing')`, [worktreeId]);
}

/** Whether a checkout of this host was ever taken over by name, so two computers may answer to that host. */
export async function hostHasAdoption(engine: RawSql, hostId: string): Promise<boolean> {
  return (await engine.executeRaw<{ shared: boolean }>(`SELECT EXISTS (SELECT 1 FROM config c JOIN persistence_worktrees a
    ON c.key='checkout_adoption.'||a.id::text WHERE a.owner_host_id=$1::uuid) AS shared`, [hostId]))[0]?.shared === true;
}

/** Locks the worktree and its host binding; null while a refresh or a topology change owns the folder. Else the pages whose interrupted write still has to be finished there. */
export async function lockOwnership(tx: RawSql, binding: { worktree_id: string; local_path: string | null; coordination_path: string | null }, hostId: string): Promise<CheckoutPage[] | null> {
  await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
  const [row] = await tx.executeRaw<{ ok: boolean }>(`SELECT w.owner_host_id=$2::uuid AND w.state='active' AND h.local_path=$3 AND h.coordination_path=$4
      AND NOT EXISTS (SELECT 1 FROM persistence_worktree_refreshes WHERE worktree_id=w.id AND state IN ('draining','fenced','merged','syncing','recovery_required'))
      AND NOT EXISTS (SELECT 1 FROM persistence_topology_changes WHERE state='recovering' AND w.id=ANY(worktree_ids)) AS ok
    FROM persistence_worktrees w JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=$2::uuid WHERE w.id=$1::uuid FOR UPDATE OF w,h`,
  [binding.worktree_id, hostId, binding.local_path, binding.coordination_path]);
  if (row?.ok !== true) return null;
  return tx.executeRaw<CheckoutPage>(`SELECT source_id,slug FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL
    UNION SELECT r.source_id,r.slug FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE e.worktree_id=$1::uuid AND e.recovery IS NOT NULL`, [binding.worktree_id]);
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
