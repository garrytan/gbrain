/** Direct worktree-reader parity: real stored fixtures, no future writer-admin factory or filesystem transfer. */
import { randomUUID } from 'node:crypto';
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WorktreeInsert } from '../../src/core/engine-sql/worktree-claim.ts';
import type { StoredWorktreeManifest } from '../../src/core/persistence/worktree-manifest.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { guardOwnership } from '../../src/core/persistence/ownership.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { rustAccessBrain } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** Existing real NAPI fixture writes on Rust; identical table/columns on SQL. Readers remain typed on every arm. */
async function seedWorktree(engine: BrainEngine, backend: ParityBackend, row: WorktreeInsert): Promise<void> {
  if (backend === 'rust') {
    await rustAccessBrain(engine).insertWorktree(row);
    return;
  }
  await engine.executeRaw(`INSERT INTO persistence_worktrees(id,owner_host_id,owner_epoch,topology_generation,state,manifest)
    VALUES($1::uuid,$2::uuid,$3,$4,$5,$6::text::jsonb)`,
    [row.id, row.ownerHostId, row.ownerEpoch ?? 0, row.topologyGeneration ?? 1, row.state ?? 'active', row.manifest == null ? null : JSON.stringify(row.manifest)]);
}

function request(worktree: string, incarnation: string): WriteRequest {
  return {
    id: randomUUID(), principal_kind: 'local_cli', principal_id: 'manifest-parity', request_id: randomUUID(), operation: 'put_page',
    source_id: 'work', source_incarnation: incarnation, page_id: null, slug: 'notes/example', worktree_id: worktree, topology_generation: 7,
    digest: 'test-digest', intent: {}, authority: { version: 1, principal: { kind: 'local_cli', id: 'manifest-parity' }, remote: false,
      sourceId: 'work', sourceIncarnation: incarnation, scopes: [], operations: null, slugPrefixes: null },
    sequence: 1, state: 'running', execution_token: randomUUID(), claim_expires_at: null, recovery: null, recovery_bytes: 0,
    intent_bytes: 0, terminal_reservation: 0, outcome: null, error_code: null, error_message: null, blocked_reason: null,
    compacted: false, publication_started: false, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', completed_at: null,
  };
}

describe('typed ownership worktree readers', () => {
  parityTest('manifest lookup preserves the stored scope and recovery metadata, isolates ids, and distinguishes absent records', {
    methods: ['readWorktreeManifest'],
  }, async (engine, backend) => {
    const owner = randomUUID(), gitId = randomUUID(), legacyId = randomUUID(), emptyId = randomUUID(), missingId = randomUUID();
    const manifest: StoredWorktreeManifest = { digest: 'a'.repeat(64), file_count: 3, scope: 'git', untracked_count: 2,
      canonical_stamp: 'retained', recovery_git: [{ source: 'work', path: 'docs', commit: 'abc1234' }] };
    const legacy: StoredWorktreeManifest = { digest: 'b'.repeat(64), file_count: 1 };
    await seedWorktree(engine, backend, { id: gitId, ownerHostId: owner, manifest: { ...manifest } });
    await seedWorktree(engine, backend, { id: legacyId, ownerHostId: owner, manifest: { ...legacy } });
    await seedWorktree(engine, backend, { id: emptyId, ownerHostId: owner, manifest: null });
    const values = { git: await engine.readWorktreeManifest(gitId), legacy: await engine.readWorktreeManifest(legacyId),
      empty: await engine.readWorktreeManifest(emptyId), missing: await engine.readWorktreeManifest(missingId),
      again: await engine.readWorktreeManifest(gitId) };
    expect(values).toEqual({ git: manifest, legacy, empty: null, missing: null, again: manifest });
    if (backend === 'rust') await rustAccessBrain(engine).reactivateWorktree(gitId);
    else await engine.executeRaw("UPDATE persistence_worktrees SET state='active',manifest=NULL WHERE id=$1::uuid", [gitId]);
    const cleared = await engine.readWorktreeManifest(gitId);
    const otherUnchanged = await engine.readWorktreeManifest(legacyId);
    expect(cleared).toBeNull();
    expect(otherUnchanged).toEqual(legacy);
    return { ...values, cleared, otherUnchanged };
  });

  parityTest('the transaction ownership guard accepts only the live owner and exact source topology', {
    methods: ['publicationJournalStore', 'getWorktreeBinding'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'work', {});
    const source = await engine.readSourceIncarnation('work');
    if (!source) throw new Error('fixture source missing');
    const host = randomUUID(), worktree = randomUUID();
    await seedWorktree(engine, backend, { id: worktree, ownerHostId: host, ownerEpoch: 4, topologyGeneration: 7 });
    if (backend === 'rust') {
      const brain = rustAccessBrain(engine);
      await brain.insertHostBinding({ worktreeId: worktree, hostId: host, localPath: '/parity/worktree', coordinationPath: '/parity/coordination' });
      await brain.insertSourceBinding({ sourceId: 'work', incarnation: source.incarnation, worktreeId: worktree, relativePath: 'docs', topologyGeneration: 7 });
    } else {
      await engine.executeRaw('INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path) VALUES($1::uuid,$2::uuid,$3,$4)',
        [worktree, host, '/parity/worktree', '/parity/coordination']);
      await engine.executeRaw('INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id,relative_path,topology_generation) VALUES($1,$2::uuid,$3::uuid,$4,$5)',
        ['work', source.incarnation, worktree, 'docs', 7]);
    }
    const row = request(worktree, source.incarnation);
    const run = (changed: WriteRequest, caller = host) => engine.transaction(async tx => {
      const journal = await tx.publicationJournalStore();
      return guardOwnership(tx, journal, changed, caller);
    });
    const live = await run(row);
    expect(live?.worktree_id).toBe(worktree);
    expect(String(live?.owner_epoch)).toBe('4');
    for (const [changed, caller] of [[{ ...row, topology_generation: 8 }, host],
      [{ ...row, source_incarnation: randomUUID() }, host], [row, randomUUID()],
      [{ ...row, worktree_id: randomUUID() }, host]] as const) {
      await expect(run(changed, caller)).rejects.toMatchObject({ code: 'owner_unavailable' });
    }
    expect(await run({ ...row, worktree_id: null })).toBeNull();
    return { active: live?.state, epoch: String(live?.owner_epoch), refused: 4, unbound: null };
  });
});
