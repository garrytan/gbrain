/**
 * GST-3534: a managed pass while other writers keep committing.
 *
 * Before: a writer committing during every round left each of the pass's four rounds a new commit to import, so the pass ended
 * `not_converged` every time, however little was left, even though it had absorbed an older commit completely.
 *
 * Protects:
 * - A pass whose last round finds HEAD moved past the newest round that drained reads that round's commit again; when every path
 *   of that read settles, it stamps that commit (`synced`, `last_commit` there) and records `stamped_behind` with the HEAD it saw,
 *   for an import-only writer and for one that edits the same note and deletes another every round. The next sync imports the rest
 *   and clears the marker. Rounds after the first patch the previous round's `I⋈P` (checked against a whole read by
 *   GBRAIN_SYNC_LEVEL_REUSE_VERIFY).
 * - The marker lives only in the checkpoint: a stop before the stamp's empty batch leaves `last_commit` and the marker unchanged.
 *   While it is set the next tick reads in full, never idle (a HEAD rewound to the stamped commit is read again, then idle), and
 *   under `sync.admission=classify_only` it is `admission_paused`, never up to date. Status reads it as `pass_unfinished` (a failed
 *   writeback or withheld deletes still read blocked) and the backlog as owing a pass.
 * - A selection-scoped pass (an exclude flag) never reads a confirm level or stamps behind HEAD, and a selection-scoped stamp
 *   keeps the marker: only a configured stamp clears it. Neither does a conversion-bound pass (`sources canonical --to git`),
 *   whose binding must classify the HEAD it flips at.
 * - A pass that stops resumable (a slice's writer_yield) keeps its `I⋈P` for the next pass, whose first round patches it.
 * The cases where the drained round's read has not settled (no stamp behind HEAD) are in
 * test/sync-pass-moving-head-gst3534-unsettled.test.ts; the shared fixture is test/helpers/moving-head-pass.ts.
 * Real PGLite (and Postgres when DATABASE_URL is set), real managed syncs and real Git.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { SYNC_ADMISSION_KEY } from '../src/core/persistence/sync-admission.ts';
import type { DeletesWithheld } from '../src/core/persistence/sync-markers.ts';
import type { ConversionBinding } from '../src/core/persistence/sync-pass.ts';
import { passHealth, readPassRow } from '../src/core/persistence/sync-pass-row.ts';
import { passStatusState } from '../src/core/persistence/sync-pass-status.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { __resetTreeReuseForTests } from '../src/core/persistence/sync-tree-reuse.ts';
import { git, movingHeadFixture, note, OPTS, roundOf, type Convergence, type Round } from './helpers/moving-head-pass.ts';
import { testBackends } from './helpers/test-backends.ts';

afterEach(() => { installFaultHook(undefined); __resetTreeReuseForTests(); });

for (const backend of testBackends()) describe(`[${backend}] GST-3534: a pass while HEAD keeps moving`, () => {
  const { brain, commit, write, churn, slugs, body, lastCommit, convergence, movingPass, writes } = movingHeadFixture(backend);

  test('a writer committing during every round: the last round stamps the newest drained commit behind HEAD, and the next sync imports the rest', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    const { pass, seen, confirms, head } = await movingPass(engine, root, writes(root));
    // Rounds 1-3 read and drained; round 4 found HEAD moved, read round 3's commit again and stamped it instead of reading HEAD.
    expect(seen.map(r => r.round)).toEqual([1, 2, 3]);
    expect(seen.map(r => r.patched)).toEqual([seen[0]!.patched, true, true]);
    expect(confirms).toEqual([true]);
    expect({ status: pass.status, reason: pass.reason ?? null, round: pass.pass?.round, toCommit: pass.toCommit }).toEqual({ status: 'synced', reason: null, round: 4, toCommit: seen[2]!.head });
    expect(await lastCommit(engine)).toBe(seen[2]!.head);
    expect(await slugs(engine)).toEqual(['notes/w0', 'notes/w1', 'notes/w2']);
    const status = await readSyncStatus(engine, 'default');
    expect({ state: status.state, reason: status.reason, outcome: (status.convergence as Convergence).outcome, stamped_behind: (status.convergence as Convergence).stamped_behind })
      .toEqual({ state: 'resumable', reason: 'pass_unfinished', outcome: 'synced', stamped_behind: { commit: seen[2]!.head, head_seen: head } });
    // Rounds 1-3 count as level reads; the confirm read of round 3's commit does not.
    expect((status.convergence as { levels: unknown }).levels).toEqual({ heads: 3, whole: seen[0]!.patched ? 0 : 1, patched: seen[0]!.patched ? 3 : 2 });
    // The backlog owes a pass while the marker stands; a failed writeback or withheld deletes still read blocked.
    const row = (await readPassRow(engine, 'default', (await getWorktreeBinding(engine, 'default'))!.source_incarnation))!;
    expect(passHealth(row, { stalledMs: Number.POSITIVE_INFINITY }).nothing_pending).toBe(false);
    expect(passStatusState(row, null, 'request-a')).toEqual(['blocked', 'writeback_failed']);
    const withheld: DeletesWithheld = { source_id: 'default', incarnation: row.value.incarnation ?? '', target: head, count: 1, reconcilable: 2, ratio: 0.5, set_hash: 'h', samples: ['notes/n1.md'], at: row.updated_at };
    expect(passStatusState(row, withheld)).toEqual(['blocked', 'deletes_withheld']);
    // A selection-scoped sync converges for its own selection, leaves last_commit behind and keeps the marker.
    expect((await performManagedSync(engine, { ...OPTS, exclude: ['notes/n1.md'] })).reason).toBe('selection_scoped');
    expect({ lastCommit: await lastCommit(engine), stamped_behind: (await convergence(engine)).stamped_behind }).toEqual({ lastCommit: seen[2]!.head, stamped_behind: { commit: seen[2]!.head, head_seen: head } });
    const next = await performManagedSync(engine, OPTS);
    expect({ status: next.status, toCommit: next.toCommit }).toEqual({ status: 'synced', toCommit: head });
    expect(await slugs(engine)).toEqual(['notes/w0', 'notes/w1', 'notes/w2', 'notes/w3']);
    expect((await convergence(engine)).stamped_behind).toBeNull();
    expect((await performManagedSync(engine, OPTS)).status).toBe('up_to_date');
  }), 300_000);

  test('a selection-scoped pass (an exclude flag) with HEAD moving never stamps behind HEAD', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    const before = await lastCommit(engine);
    const { confirms } = await movingPass(engine, root, writes(root), {}, undefined, { ...OPTS, exclude: ['notes/n1.md'] });
    expect(confirms).toEqual([]);
    expect({ lastCommit: await lastCommit(engine), stamped_behind: (await convergence(engine)).stamped_behind }).toEqual({ lastCommit: before, stamped_behind: null });
  }), 300_000);

  test('a conversion-bound pass (sources canonical --to git) with HEAD moving never stamps behind HEAD: it ends not_converged', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    const conversionBinding: ConversionBinding = { expect: new Map(), reclassified: new Set() };
    const { pass, confirms } = await movingPass(engine, root, writes(root), {}, undefined, { ...OPTS, conversionBinding });
    expect(confirms).toEqual([]);
    expect({ reason: pass.reason ?? null, stamped_behind: (await convergence(engine)).stamped_behind }).toEqual({ reason: 'not_converged', stamped_behind: null });
  }), 300_000);

  test('a writer editing the same note and deleting another every round: the pass still stamps the newest drained commit', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    churn(root, 1);
    const { pass, seen, confirms, head } = await movingPass(engine, root, r => churn(root, r));
    expect(confirms).toEqual([true]);
    expect({ status: pass.status, toCommit: pass.toCommit }).toEqual({ status: 'synced', toCommit: seen[2]!.head });
    expect((await convergence(engine)).stamped_behind).toEqual({ commit: seen[2]!.head, head_seen: head });
    // The stamped commit's state: round 3's edit, and the notes rounds 1-3 deleted are gone; round 4's deletion is the next pass's.
    expect(await body(engine, 'notes/n0')).toBe('Edit 3.');
    expect(await slugs(engine, 'notes/n_')).toEqual(['notes/n0', 'notes/n4', 'notes/n5', 'notes/n6', 'notes/n7', 'notes/n8', 'notes/n9']);
    expect((await performManagedSync(engine, OPTS)).status).toBe('synced');
    expect(await body(engine, 'notes/n0')).toBe('Edit 4.');
    expect(await slugs(engine, 'notes/n_')).toEqual(['notes/n0', 'notes/n5', 'notes/n6', 'notes/n7', 'notes/n8', 'notes/n9']);
    expect((await convergence(engine)).stamped_behind).toBeNull();
  }), 300_000);

  test('a stop before the stamp\'s empty batch leaves last_commit and the marker unchanged; a rewind then reads the level again', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    churn(root, 1);
    const before = await lastCommit(engine);
    await expect(movingPass(engine, root, r => churn(root, r), {}, point => { if (point === 'sync:stamp_behind') throw new Error('stopped before the stamp batch'); }))
      .rejects.toThrow('stopped before the stamp batch');
    expect({ lastCommit: await lastCommit(engine), stamped_behind: (await convergence(engine)).stamped_behind }).toEqual({ lastCommit: before, stamped_behind: null });
    const stamped = git(root, 'rev-list', '--skip=1', '-n', '1', 'HEAD');
    git(root, 'reset', '-q', '--hard', stamped);
    expect((await performManagedSync(engine, OPTS)).status).toBe('synced');
    expect((await convergence(engine)).kind).not.toBe('idle');
    expect(await lastCommit(engine)).toBe(stamped);
    expect(await body(engine, 'notes/n0')).toBe('Edit 3.');
  }), 300_000);

  test('with the marker set, classify_only and a HEAD rewound to the stamped commit is admission_paused, never up to date', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    const { pass, seen } = await movingPass(engine, root, writes(root));
    expect(pass.toCommit).toBe(seen[2]!.head);
    git(root, 'reset', '-q', '--hard', seen[2]!.head);
    await engine.setConfig(SYNC_ADMISSION_KEY, 'classify_only');
    const paused = await performManagedSync(engine, OPTS);
    expect({ status: paused.status, reason: paused.reason }).toEqual({ status: 'partial', reason: 'admission_paused' });
    expect((await convergence(engine)).stamped_behind?.commit).toBe(seen[2]!.head);
    await engine.setConfig(SYNC_ADMISSION_KEY, 'normal');
    expect((await performManagedSync(engine, OPTS)).status).toBe('up_to_date');
    expect((await convergence(engine)).stamped_behind).toBeNull();
  }), 300_000);

  test('after a stamp behind HEAD, a HEAD rewound to the stamped commit is read in full, then the next tick is idle', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'w0');
    const { pass, seen } = await movingPass(engine, root, writes(root));
    expect({ status: pass.status, toCommit: pass.toCommit }).toEqual({ status: 'synced', toCommit: seen[2]!.head });
    git(root, 'reset', '-q', '--hard', seen[2]!.head);
    expect(readFileSync(join(root, 'notes/w2.md'), 'utf8')).toContain('w2');
    expect((await performManagedSync(engine, OPTS)).status).toBe('up_to_date');
    expect((await convergence(engine)).kind).toBe('full');
    await performManagedSync(engine, OPTS);
    expect((await convergence(engine)).kind).toBe('idle');
  }), 300_000);

  test('a pass that stops resumable keeps its I⋈P: the next pass\'s first round patches it', () => brain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    for (const name of ['w0', 'w1', 'w2']) writeFileSync(join(root, `notes/${name}.md`), note(name, `The body of ${name}.`));
    commit(root, 'three notes');
    const sliced = await performManagedSync(engine, OPTS, { maxPages: 1, maxMs: 120_000 });
    expect({ status: sliced.status, reason: sliced.reason }).toEqual({ status: 'partial', reason: 'writer_yield' });
    const seen: Round[] = [];
    installFaultHook((point, detail) => { if (point === 'sync:level_read' && detail.level) seen.push(roundOf(detail)); });
    const next = await performManagedSync(engine, OPTS);
    expect(next.status).toBe('synced');
    expect(seen[0]).toMatchObject({ round: 1, patched: true });
    expect(await slugs(engine)).toEqual(['notes/w0', 'notes/w1', 'notes/w2']);
  }), 300_000);
});
