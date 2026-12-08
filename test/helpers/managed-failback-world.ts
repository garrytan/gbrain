/**
 * Managed failback test worlds (test/engine-swap-managed-failback.test.ts): the failback world of failback-world.ts,
 * with the old primary a managed brain at the end state of a managed swap and a stand-in Rust engine that holds the
 * same managed rows plus the writes the Rust engine took after the swap. `sqlManagedExport` serves the export the
 * Rust store serves (rust/crates/gbrain-store/src/persistence/carry/export.rs) from the stand-in's rows.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { digestPlan, readKeysetRows, tableColumns } from '../../src/core/persistence/graduation-digest.ts';
import type { InventoryEntry } from '../../src/core/persistence/engine-graduation.types.ts';
import { openFailbackWorld, HOST, type FailbackArm, type FailbackWorld } from './failback-world.ts';
import type { FailbackDeps } from '../../src/core/engine-swap/failback.ts';

/** The 13 relations a Rust store changes natively, parents before children. */
export const MANAGED_RELATIONS = [
  'persistence_brain', 'persistence_worktrees', 'persistence_host_bindings', 'persistence_source_bindings', 'persistence_requests',
  'persistence_effects', 'persistence_counters', 'persistence_local_writers', 'persistence_topology_changes',
  'persistence_worktree_refreshes', 'sync_wanted_markers', 'op_checkpoints', 'op_checkpoint_paths',
] as const;

export const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const REQ = (n: number): string => `00000000-0000-4000-8000-0000000a${String(n).padStart(4, '0')}`;

const COPIED = MANAGED_RELATIONS.filter(r => r !== 'persistence_brain');

/** One committed request of the example source, written in the protocol the request trigger accepts. */
export async function insertRequest(engine: BrainEngine, id: string, slug: string, worktree: string, state = 'committed'): Promise<void> {
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest,
        authority, intent_bytes, terminal_reservation, intent, worktree_id, state, outcome, completed_at)
      VALUES ('local_cli', 'managed-failback', $1::uuid, 'put_page', 'work-example', (SELECT incarnation FROM sources WHERE id = 'work-example'), $2, $1::text,
        '{}'::jsonb, 0, 0, '{"n": 1}'::jsonb, $3::uuid, $4, '{"ok": true}'::jsonb, now())`, [id, slug, worktree, state]);
  });
}

/** Managed rows of an engine at the swap: two worktrees, a claimed source, a request with an effect, counters, writers, markers. */
async function managedRowsOf(engine: BrainEngine, page: number | null): Promise<void> {
  await engine.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id, state, manifest) VALUES ($1::uuid, $2::uuid, 'active', '{"a": 1}'::jsonb)`, [WT(1), HOST]);
  await engine.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, $2::uuid)`, [WT(2), HOST]);
  await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path, git_durability)
    VALUES ($1::uuid, $2::uuid, '/work/example', '/work/example/.coordination', 'enabled')`, [WT(1), HOST]);
  await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id)
    SELECT id, incarnation, $1::uuid FROM sources WHERE id = 'work-example'`, [WT(1)]);
  await insertRequest(engine, REQ(1), 'notes/carry-example', WT(1));
  if (page !== null) await engine.executeRaw('UPDATE persistence_requests SET page_id = $1 WHERE request_id = $2::uuid', [page, REQ(1)]);
  await engine.executeRaw(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id) SELECT id, 'git', '{"path": "a.md"}'::jsonb, 'committed', 'work-example' FROM persistence_requests WHERE request_id = $1::uuid`, [REQ(1)]);
  await engine.executeRaw(`INSERT INTO persistence_counters (key, outstanding_count, intent_bytes, lifetime_ids) VALUES ('brain', 0, 0, 1)`);
  await engine.executeRaw(`INSERT INTO persistence_local_writers (id, lane, credential_hash, grant_ceiling) VALUES ($1::uuid, 'cli', 'hash-1', '{"read": true}'::jsonb)`, [WT(9)]);
  await engine.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'carry-test')`);
  await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('example-op', 'fp-1', '["a"]'::jsonb)`);
  await engine.executeRaw(`INSERT INTO op_checkpoint_paths (op, fingerprint, path) VALUES ('example-op', 'fp-1', 'notes/a.md')`);
  await engine.executeRaw(`INSERT INTO persistence_topology_changes (id, principal_id, request_id, digest, operation, source_id, state, outcome)
    VALUES ($1::uuid, $1::uuid, $1::uuid, 'd-1', 'bind', 'work-example', 'committed', '{"ok": true}'::jsonb)`, [WT(7)]);
  await engine.executeRaw(`INSERT INTO persistence_worktree_refreshes (id, worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
    VALUES ($1::uuid, $2::uuid, ARRAY['work-example'], $1::uuid, 1, 1, 'completed', 'aaaa', 'bbbb', 'origin/main')`, [WT(8), WT(1)]);
}

/** Copies the primary's managed rows to the stand-in, row for row, and makes both hold the same brain identity. */
async function copyManaged(primary: BrainEngine, standIn: BrainEngine): Promise<void> {
  for (const relation of [...COPIED].reverse()) await standIn.executeRaw(`DELETE FROM ${relation}`);
  await standIn.executeRaw(`INSERT INTO sources SELECT * FROM jsonb_populate_recordset(null::sources, $1::text::jsonb) ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify(await primary.executeRaw(`SELECT to_jsonb(s) AS j FROM sources s WHERE id = 'work-example'`).then(r => r.map(x => (x as { j: unknown }).j)))]);
  for (const relation of COPIED) {
    const rows = await primary.executeRaw<{ j: unknown }>(`SELECT to_jsonb(t) AS j FROM ${relation} t`);
    if (!rows.length) continue;
    await standIn.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
      await tx.executeRaw(`INSERT INTO ${relation} SELECT * FROM jsonb_populate_recordset(null::${relation}, $1::text::jsonb)`,
        [JSON.stringify(rows.map(r => typeof r.j === 'string' ? JSON.parse(r.j) : r.j))]);
    });
  }
  // The stand-in's sequences continue after the copied rows, as the Rust store's counters do.
  await standIn.executeRaw(`SELECT setval('persistence_requests_sequence_seq', GREATEST((SELECT max(sequence) FROM persistence_requests), 1))`);
  await standIn.executeRaw(`SELECT setval('persistence_effects_id_seq', GREATEST((SELECT max(id) FROM persistence_effects), 1))`);
  await standIn.executeRaw(`UPDATE persistence_brain SET brain_id = p.brain_id, writer_version_cutoff = p.writer_version_cutoff, activated_at = p.activated_at,
      mode_epoch = p.mode_epoch, writer_protocol_floor = p.writer_protocol_floor, skill_bundles_enabled = p.skill_bundles_enabled
    FROM (SELECT * FROM jsonb_populate_record(null::persistence_brain, $1::text::jsonb)) p WHERE persistence_brain.singleton = 1`,
  [JSON.stringify((await primary.executeRaw<{ j: unknown }>('SELECT to_jsonb(b) AS j FROM persistence_brain b'))[0]!.j)]);
}

/** Makes both engines hold the managed rows at the swap (the stand-in unmanaged until `rustManaged`, so its content writes are not guarded). */
export async function prepareManaged(w: { primary: BrainEngine; rust: BrainEngine }): Promise<void> {
  await w.primary.executeRaw(`INSERT INTO sources (id, name) VALUES ('work-example', 'work-example')`);
  const page = (await w.primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'companies/widget-co'`))[0]!.id;
  await managedRowsOf(w.primary, Number(page));
  await copyManaged(w.primary, w.rust);
  // Same page ids on both engines: the stand-in's pages are written in the same order.
  await w.primary.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
}

/** The stand-in takes the managed writes the Rust engine takes after the swap: a request with an effect, a heartbeat, a counter, a marker; one marker is gone. */
export async function writeManagedAfterSwap(rust: BrainEngine): Promise<void> {
  await insertRequest(rust, REQ(2), 'notes/after-swap', WT(1));
  await rust.executeRaw(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id) SELECT id, 'git', '{"path": "b.md"}'::jsonb, 'committed', 'work-example' FROM persistence_requests WHERE request_id = $1::uuid`, [REQ(2)]);
  await rust.executeRaw(`UPDATE persistence_worktrees SET heartbeat_at = '2026-11-25T10:00:00Z'::timestamptz, owner_epoch = 2 WHERE id = $1::uuid`, [WT(1)]);
  await rust.executeRaw(`UPDATE persistence_counters SET lifetime_ids = 2 WHERE key = 'brain'`);
  await rust.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('work-example', 'full', 'after-swap')`);
  await rust.executeRaw(`DELETE FROM sync_wanted_markers WHERE source_id = 'default'`);
  await rust.executeRaw(`UPDATE op_checkpoints SET completed_keys = '["a", "b"]'::jsonb, updated_at = '2026-11-25T10:00:00Z'::timestamptz WHERE op = 'example-op'`);
}

/** The stand-in's mode record after the swap: managed, at the next epoch. */
export async function rustManaged(rust: BrainEngine, enabled = true): Promise<void> {
  await rust.executeRaw('UPDATE persistence_brain SET enabled = $1, mode_epoch = mode_epoch + 1, activated_at = now() WHERE singleton = 1', [enabled]);
}

export interface ManagedExportPage { rows: Array<Record<string, string | null>>; next: string | null }
export type ManagedExport = (relation: string, after: string | null, limit: number) => Promise<ManagedExportPage>;

/** Serves the export from the stand-in: every column as Postgres text, rows in primary-key order, `after` a hex of the last key. */
export function sqlManagedExport(standIn: BrainEngine): ManagedExport {
  return async (relation, after, limit) => {
    const entry = { relation, transforms: [] } as unknown as InventoryEntry;
    const plan = await digestPlan(standIn, entry, false);
    const key = after ? JSON.parse(Buffer.from(after, 'hex').toString('utf8')) as string[] : null;
    const rows = await standIn.transaction(async tx => readKeysetRows(tx, plan, key, limit + 1));
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { rows: page.map(r => ({ ...r.values })), next: rows.length > limit && last ? Buffer.from(JSON.stringify(last.key), 'utf8').toString('hex') : null };
  };
}

/** The world: a managed primary, a stand-in with the same managed rows, the export served from the stand-in. */
export async function openManagedFailbackWorld(arm: FailbackArm, over: (w: { primary: BrainEngine; rust: BrainEngine }) => Partial<FailbackDeps> = () => ({})): Promise<FailbackWorld> {
  return openFailbackWorld(arm, w => ({ managedExport: sqlManagedExport(w.rust), hostId: HOST, managedSwitchEnv: '1', ...over(w) } as Partial<FailbackDeps>), prepareManaged);
}

/** Every row of a relation as `::text`, in key order: what two engines must hold equal after a managed failback. */
export async function relationRows(engine: BrainEngine, relation: string): Promise<string[]> {
  const columns = await tableColumns(engine, relation);
  const plan = await digestPlan(engine, { relation, transforms: [] } as unknown as InventoryEntry, false);
  const out: string[] = [];
  await engine.transaction(async tx => {
    for (let key: readonly string[] | null = null; ;) {
      const rows = await readKeysetRows(tx, plan, key, 500);
      for (const r of rows) out.push(JSON.stringify(columns.map(c => r.values[c.name])));
      if (rows.length < 500) return;
      key = rows[rows.length - 1]!.key;
    }
  });
  return out;
}

/** Runs `sql` on an engine in a transaction that declares protocol 2, as the request and effect triggers need for any write. */
export async function execProtocol2(engine: BrainEngine, sql: string, params: unknown[] = []): Promise<void> {
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw(sql, params);
  });
}

/** Runs `sql` on the stand-in with triggers and foreign keys off for that transaction: it makes a state the Rust store's own writers refuse. */
export async function execReplica(engine: BrainEngine, sql: string, params: unknown[] = []): Promise<void> {
  await engine.transaction(async tx => {
    await tx.executeRaw("SET LOCAL session_replication_role = 'replica'");
    await tx.executeRaw(sql, params);
  });
}
