/**
 * GST-3534: a managed pass while other writers keep committing, when the newest drained round's read has not settled.
 *
 * A pass whose last round finds HEAD moved past the newest round that drained stamps that round's commit behind HEAD only when
 * every path of its confirm read settles (test/sync-pass-moving-head-gst3534.test.ts covers the stamp).
 *
 * Protects:
 * - No stamp behind HEAD when the drained round passed over a write (its file changed after admission) that the next commit then
 *   removed, while a write of the source is in flight on the last round (writer_pending), or when a round read the working tree (a
 *   HEAD detached mid-pass).
 * Shared fixture: test/helpers/moving-head-pass.ts.
 * Real PGLite (and Postgres when DATABASE_URL is set), real managed syncs and real Git.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { __resetTreeReuseForTests } from '../src/core/persistence/sync-tree-reuse.ts';
import { git, movingHeadFixture, note, OPTS } from './helpers/moving-head-pass.ts';
import { testBackends } from './helpers/test-backends.ts';

afterEach(() => { installFaultHook(undefined); __resetTreeReuseForTests(); });

for (const backend of testBackends()) describe(`[${backend}] GST-3534: a pass while HEAD keeps moving, and the drained round has not settled`, () => {
  const { brain, write, slugs, lastCommit, convergence, movingPass, writes } = movingHeadFixture(backend);

  test('round 3 passed over a write (its file changed after admission) that round 4\'s commit removed: no stamp behind HEAD', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    let edited = false;
    const { pass, seen, confirms } = await movingPass(engine, root, writes(root), { 4: () => { git(root, 'rm', '-q', 'notes/w2.md'); git(root, 'commit', '-qm', 'remove w2'); } }, (point, detail, round) => {
      if (point === 'sync:after_freeze' && round === 3 && detail.path === 'notes/w2.md' && !edited) { edited = true; writeFileSync(join(root, 'notes/w2.md'), note('w2', 'Edited after admission.')); }
    });
    expect(edited).toBe(true);
    // The confirm read found w2 unimported at round 3's commit, so the round read HEAD as before.
    expect(confirms).toEqual([false]);
    expect(seen.map(r => r.round)).toEqual([1, 2, 3, 4]);
    expect(pass.toCommit).not.toBe(seen[2]!.head);
    expect((await convergence(engine)).stamped_behind).toBeNull();
    await performManagedSync(engine, OPTS);
    expect(await lastCommit(engine)).toBe(git(root, 'rev-parse', 'HEAD'));
    expect(await slugs(engine)).toEqual(['notes/w0', 'notes/w1', 'notes/w3']);
  }), 300_000);

  test('a write in flight on the last round: writer_pending, no stamp behind HEAD', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    const binding = (await getWorktreeBinding(engine, 'default'))!;
    const asProtocol2 = (sql: string, params: unknown[] = []) => engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
      await tx.executeRaw(sql, params);
    });
    const { pass, confirms } = await movingPass(engine, root, writes(root), { 4: () => asProtocol2(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,
      source_id,source_incarnation,slug,worktree_id,digest,intent,authority,intent_bytes,terminal_reservation,state) VALUES ('local_cli','fixture',gen_random_uuid(),'put_page',
      'default',$1::uuid,'notes/w3',$2::uuid,'d','{"kind":"put_page","sourcePath":"notes/w3.md"}'::jsonb,'{}'::jsonb,0,0,'queued')`, [binding.source_incarnation, binding.worktree_id]) });
    await asProtocol2("DELETE FROM persistence_requests WHERE principal_id='fixture'");
    // The confirm read saw the open write and refused, so the round read HEAD and waited on it.
    expect(confirms).toEqual([false]);
    expect({ status: pass.status, reason: pass.reason ?? null }).toEqual({ status: 'partial', reason: 'writer_pending' });
    expect((await convergence(engine)).stamped_behind).toBeNull();
  }), 300_000);

  test('a HEAD detached mid-pass reads the working tree: no stamp behind HEAD', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    // Round 3 reads the working tree (HEAD detached, n5 edited) and imports the edit; round 4's commit is that edit, so a working
    // read of round 3's commit would match it and stamp uncommitted bytes as round 3's commit.
    const { confirms } = await movingPass(engine, root, r => (r === 4 ? git(root, 'commit', '-qam', 'commit the edit') : write(root, `w${r - 1}`)),
      { 3: () => { git(root, 'checkout', '-q', '--detach'); writeFileSync(join(root, 'notes/n5.md'), note('n5', 'An uncommitted edit.')); } });
    expect(confirms).not.toContain(true);
    expect((await convergence(engine)).stamped_behind).toBeNull();
  }), 300_000);
});
