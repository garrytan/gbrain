/**
 * Typed seeders for the persistence binding rows the collate parity cases need (persistence_worktrees,
 * persistence_source_bindings, persistence_host_bindings), written through BrainEngine.worktreeClaimStore, so the same
 * fixture lands on PGLite, Postgres and the Rust store. Each insert runs in its own transaction, as the store expects. The inserts take the column defaults the raw seeds took (owner
 * epoch 0, generation 1, state active unless given); the worktree id is a fresh uuid, as the table default made it.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource } from './harness.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';

type Backend = Parameters<typeof createSource>[1];

type ClaimStore = Awaited<ReturnType<BrainEngine['worktreeClaimStore']>>;
const withStore = (engine: BrainEngine, run: (store: ClaimStore) => Promise<void>) => engine.transaction(async tx => run(await tx.worktreeClaimStore()));

/** Registers the source (no change when it exists) and returns its incarnation. */
export async function seedSource(engine: BrainEngine, backend: Backend, id: string, localPath?: string): Promise<string> {
  if (!(await engine.readSourceState(id))) await createSource(engine, backend, id, {}, localPath);
  return String((await engine.readSourceState(id))!.incarnation);
}

/** A worktree row owned by `owner` (null: unowned) in `state`; returns its id. */
export async function seedWorktree(engine: BrainEngine, owner: string | null = null, state: 'active' | 'draining' | 'recovering' = 'active'): Promise<string> {
  const id = randomUUID();
  if (engine instanceof RustEngine) { await engine.openStore('worktree test fixture').brain.insertWorktree({ id, ownerHostId: owner, state }); return id; }
  await withStore(engine, store => store.insertWorktree({ id, ownerHostId: owner, state }));
  return id;
}

/** Binds the source incarnation to the worktree at `relativePath`. */
export async function seedSourceBinding(engine: BrainEngine, sourceId: string, incarnation: string, worktreeId: string, relativePath = ''): Promise<void> {
  if (engine instanceof RustEngine) { await engine.openStore('source binding test fixture').brain.insertSourceBinding({ sourceId, incarnation, worktreeId, relativePath }); return; }
  await withStore(engine, store => store.insertSourceBinding({ sourceId, incarnation, worktreeId, relativePath }));
}

/** Binds the worktree to `hostId` at `localPath`, with its coordination file beside it (`<path>.lock`). */
export async function seedHostBinding(engine: BrainEngine, worktreeId: string, hostId: string, localPath: string): Promise<void> {
  if (engine instanceof RustEngine) { await engine.openStore('host binding test fixture').brain.insertHostBinding({ worktreeId, hostId, localPath, coordinationPath: `${localPath}.lock` }); return; }
  await withStore(engine, store => store.insertHostBinding({ worktreeId, hostId, localPath, coordinationPath: `${localPath}.lock` }));
}

/** A draining refresh of `worktreeId` over `sourceIds`, unreleased (owner epoch 0, generation 1); returns its id. */
export async function seedDrainingRefresh(engine: BrainEngine, worktreeId: string, sourceIds: readonly string[] = ['default']): Promise<string> {
  if (engine instanceof RustEngine) {
    const row = await engine.openStore('draining refresh test fixture').brain.refreshWrite({ kind: 'insert_draining', worktreeId, sourceIds: [...sourceIds],
      principalId: worktreeId, ownerEpoch: '0', topologyGeneration: '1', oldHead: 'old', targetHead: 'target', upstreamRef: 'origin/master', preserved: [], outcome: {} });
    return String(row.id);
  }
  const [row] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktree_refreshes(worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref)
    VALUES ($1::uuid,$2::text[],$1::uuid,0,1,'draining','old','target','origin/master') RETURNING id`, [worktreeId, [...sourceIds]]);
  return String(row!.id);
}

/** Claims queued request `id` with `token` and holds it deferred for its source's import ('' : nothing imported yet), as the consumer does. */
export async function seedImportHold(engine: BrainEngine, id: string, token: string): Promise<void> {
  await engine.stampWriteClaim(id, token, 60_000, '{}');
  if (engine instanceof RustEngine) {
    await engine.openStore('import hold test fixture').brain.refreshWrite({ kind: 'hold_for_import', id, token, importFrom: '' });
    return;
  }
  await engine.executeRaw(`UPDATE persistence_requests SET state='deferred',deferred_import_from='',deferred_refresh_id=NULL,execution_token=NULL,
    claim_expires_at=NULL,blocked_reason=NULL,claim_phase=NULL,updated_at=now() WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running'
    AND set_config('gbrain.persistence_protocol','2',true)='2' AND set_config('gbrain.refresh_barrier','1',true)='1'`, [id, token]);
}

/**
 * Admits one request from local writer `writer` on worktree `worktreeId` for source `default` (deferred behind
 * `refreshId`, or queued) with 100 intent bytes; returns its row id.
 */
export async function admitWrite(engine: BrainEngine, writer: string, worktreeId: string, requestId: string, operation: string, intent: Record<string, unknown>,
  over: { refreshId?: string; terminalReservation?: number } = {}): Promise<string> {
  const keys = [`principal:local_cli:${writer}`, 'brain', `worktree:${worktreeId}`];
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(keys);
  const row = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: writer, requestId, operation, sourceId: 'default', sourceIncarnation: source!.incarnation,
    pageId: null, slug: 'people/alice-example', worktreeId, topologyGeneration: 1, digest: 'e'.repeat(64), intent, authority: { scopes: ['write'] },
    intentBytes: 100, terminalReservation: over.terminalReservation ?? 65536, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity',
    admitterHostId: null, counterKeys: keys, clientRequestId: null, state: over.refreshId ? 'deferred' : 'queued', deferredRefreshId: over.refreshId ?? null,
  });
  return row.id;
}
