import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { quarantineSharedSkillRestore } from '../src/core/shared-skills/restore.ts';

let engine: PGLiteEngine;
const worktree = '11111111-0000-4000-8000-000000000001';
const host = '22222222-0000-4000-8000-000000000001';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text FROM sources WHERE id='default'");
  await engine.executeRaw(`INSERT INTO persistence_worktrees(id,owner_host_id,owner_epoch,topology_generation,state,manifest,heartbeat_at)
    VALUES($1::uuid,$2::uuid,4,7,'active','{"prepared_at":"old"}'::jsonb,now())`, [worktree, host]);
  await engine.executeRaw(`INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path)
    VALUES($1::uuid,$2::uuid,'/old','/old.lock')`, [worktree, host]);
  await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id,topology_generation)
    VALUES('default',$1::uuid,$2::uuid,7)`, [incarnation, worktree]);
  await engine.transaction(tx => quarantineSharedSkillRestore(tx, 'topology-quarantine'));
}, 60_000);

afterAll(async () => { await engine?.disconnect(); });

test('PGLite restore archives bindings and leaves each carried worktree inert', async () => {
  const [row] = await engine.executeRaw<{ owner_host_id: string | null; owner_epoch: string; topology_generation: string; state: string; manifest: unknown; heartbeat_at: unknown }>(
    'SELECT owner_host_id::text,owner_epoch::text,topology_generation::text,state,manifest,heartbeat_at FROM persistence_worktrees WHERE id=$1::uuid', [worktree]);
  expect(row).toEqual({ owner_host_id: null, owner_epoch: '5', topology_generation: '8', state: 'draining', manifest: null, heartbeat_at: null });
  expect(await engine.executeRaw('SELECT * FROM persistence_host_bindings')).toEqual([]);
  expect(await engine.executeRaw('SELECT * FROM persistence_source_bindings')).toEqual([]);
});
