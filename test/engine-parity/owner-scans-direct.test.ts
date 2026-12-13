/** Contract: owner scans do not invent work; source commit reads filter unknown and duplicate source ids. */
import { expect, test } from 'bun:test';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { admitWrite, seedDrainingRefresh, seedImportHold, seedWorktree } from './persistence-fixtures.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
const { parityTest } = parityArms(testBackends());
const host = '60000000-0000-4000-8000-000000000001';
const other = '60000000-0000-4000-8000-000000000002';
/** The typed refusal as a failure, not an expected stop (the harness would count it as a refusal and move on). */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}
const heldId = (n: number) => `61000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
parityTest('owner held-write scan lists the owned writes held past the wait limit, in sequence order, and the hold lock agrees', {
  methods: ['listOverdueHeldWrites', 'lockOverdueHold', 'insertWriteRequest'],
  timeout: 30_000,
}, (engine) => strictly(async () => {
  // Empty brain: no held write, so nothing is invented.
  const empty = { refresh: await engine.listOverdueHeldWrites(host, 1, 'refresh'), imports: await engine.listOverdueHeldWrites(host, 1, 'import') };
  expect(empty).toEqual({ refresh: [], imports: [] });
  const label = new Map<string, string>();
  const mine = await seedWorktree(engine, host); label.set(mine, 'wA');
  const theirs = await seedWorktree(engine, other); label.set(theirs, 'wC');
  const refresh = await seedDrainingRefresh(engine, mine); label.set(refresh, 'refreshA');
  const foreignRefresh = await seedDrainingRefresh(engine, theirs); label.set(foreignRefresh, 'refreshC');
  // On the owned worktree: two writes behind the unreleased refresh, one held for an import, one queued. On the other
  // host's worktree: one behind its refresh and one held for an import, which no scan of `host` lists.
  label.set(await admitWrite(engine, host, mine, heldId(1), 'put', { kind: 'put' }, { refreshId: refresh }), 'r1');
  const imported = await admitWrite(engine, host, mine, heldId(2), 'remember', { kind: 'remember', entity_slug: 'people/alice-example' });
  await seedImportHold(engine, imported, '62000000-0000-4000-8000-000000000002'); label.set(imported, 'i1');
  label.set(await admitWrite(engine, host, mine, heldId(3), 'put', { kind: 'put' }, { refreshId: refresh }), 'r2');
  label.set(await admitWrite(engine, host, mine, heldId(4), 'put', { kind: 'put' }), 'queued');
  label.set(await admitWrite(engine, host, theirs, heldId(5), 'put', { kind: 'put' }, { refreshId: foreignRefresh }), 'rC');
  const foreign = await admitWrite(engine, host, theirs, heldId(6), 'put', { kind: 'put' });
  await seedImportHold(engine, foreign, '62000000-0000-4000-8000-000000000006'); label.set(foreign, 'iC');
  await Bun.sleep(50);
  const shape = (rows: Record<string, unknown>[]) => rows.map(row => ({ id: label.get(String(row.id)), request_id: row.request_id, operation: row.operation,
    source_id: row.source_id, worktree: label.get(String(row.worktree_id)), state: row.state, intent: row.intent,
    deferred_refresh: row.deferred_refresh_id == null ? null : label.get(String(row.deferred_refresh_id)), deferred_import_from: row.deferred_import_from ?? null }));
  const overdue = { refresh: shape(await engine.listOverdueHeldWrites(host, 10, 'refresh')), imports: shape(await engine.listOverdueHeldWrites(host, 10, 'import')) };
  // Inside an hour's limit nothing is overdue yet (the import ceiling is four times the limit, at least four hours).
  const inside = { refresh: await engine.listOverdueHeldWrites(host, 3_600_000, 'refresh'), imports: await engine.listOverdueHeldWrites(host, 3_600_000, 'import') };
  const held = (id: string, n: number, operation: string, intent: Record<string, unknown>, over: { deferred_refresh?: string; deferred_import_from?: string }) => ({
    id, request_id: heldId(n), operation, source_id: 'default', worktree: 'wA', state: 'deferred', intent,
    deferred_refresh: over.deferred_refresh ?? null, deferred_import_from: over.deferred_import_from ?? null });
  expect(overdue).toEqual({
    refresh: [held('r1', 1, 'put', { kind: 'put' }, { deferred_refresh: 'refreshA' }), held('r2', 3, 'put', { kind: 'put' }, { deferred_refresh: 'refreshA' })],
    imports: [held('i1', 2, 'remember', { kind: 'remember', entity_slug: 'people/alice-example' }, { deferred_import_from: '' })],
  });
  expect(inside).toEqual({ refresh: [], imports: [] });
  // The expiry's hold lock, in a transaction: a refresh stands while unreleased; an import hold while the request is
  // still deferred on that import, the import still pending and the hold past the limit.
  const locks = await engine.transaction(async tx => ({
    refresh: await tx.lockOverdueHold({ hold: 'refresh', id: refresh }),
    unknownRefresh: await tx.lockOverdueHold({ hold: 'refresh', id: heldId(99) }),
    imported: await tx.lockOverdueHold({ hold: 'import', id: imported, importFrom: '', maxWaitMs: 10 }),
    importInsideLimit: await tx.lockOverdueHold({ hold: 'import', id: imported, importFrom: '', maxWaitMs: 3_600_000 }),
    importOtherCommit: await tx.lockOverdueHold({ hold: 'import', id: imported, importFrom: 'c0ffee', maxWaitMs: 10 }),
    queued: await tx.lockOverdueHold({ hold: 'import', id: [...label].find(([, name]) => name === 'queued')![0], importFrom: '', maxWaitMs: 10 }),
  }));
  expect(locks).toEqual({ refresh: true, unknownRefresh: false, imported: true, importInsideLimit: false, importOtherCommit: false, queued: false });
  return { empty, overdue, inside, locks };
}));
// Seeds a running write for the recovery-head scan (one request per group on the worktree, claimed) and returns the step
// that records its recovery, which stamps updated_at. The case runs those steps one by one with a short gap, so
// updated_at order is the record order.
async function recoveringWrite(engine: BrainEngine, backend: string, worktreeId: string, requestId: string, incarnation: string, names: Map<string, string>, name: string): Promise<() => Promise<void>> {
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: host, operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId, topologyGeneration: 1, authority: { fixture: 'owner-scan' }, admitterVersion: 'fixture', admitterHostId: null, counterKeys: [COUNTER],
    items: [{ requestId, pageId: null, slug: `notes/${requestId.slice(-4)}`, digest: `owner-scan-${requestId.slice(-4)}`, intent: { fixture: 'owner-scan' }, intentBytes: 10, terminalReservation: 100, clientRequestId: null }] };
  const [request] = await engine.insertWriteRequestGroup(group);
  names.set(String(request!.id), name);
  const token = requestId.replace(/^7/, '8');
  if (backend === 'rust') await (engine as RustEngine).openStore('owner recovery-head fixture').brain.stampWriteClaim({ id: request!.id, token, leaseMs: 60_000, phaseJson: '{}' });
  else await engine.stampWriteClaim(request!.id, token, 60_000, '{}');
  return async () => {
    if (backend === 'rust') {
      await (engine as RustEngine).openStore('owner recovery-head fixture').brain.publicationJournalWrite({ kind: 'record_recovery', id: request!.id, executionToken: token,
        recovery: { fixture: 'owner-scan' }, bytes: 1, keys: [COUNTER], checked: true });
    } else {
      expect(await (await engine.publicationJournalStore()).recordRecovery({ id: request!.id, executionToken: token,
        recovery: { version: 1, path: 'notes/owner-scan.md', root: '/fixture', before: null, beforeHash: 'fixture', afterHash: null, mode: null, ownerEpoch: '1', attempt: 'fixture' },
        bytes: 1, keys: [COUNTER] }, true)).toBe(true);
    }
  };
}
const COUNTER = 'owner-scan-fixture';
const requestId = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
parityTest('owner recovery-head scan lists the oldest recovering write of each owned worktree, oldest update first, at most 16', {
  methods: ['listOwnerRecoveryHeads', 'insertWriteRequestGroup'],
}, (engine, backend) => strictly(async () => {
  // Empty brain: no owned recovery, so nothing is invented.
  const empty = { recovery: await engine.listOwnerRecoveryHeads(host, []), excluded: await engine.listOwnerRecoveryHeads(host, [host]) };
  expect(empty).toEqual({ recovery: [], excluded: [] });
  const pending: Array<() => Promise<void>> = [];
  const incarnation = String((await engine.readSourceState('default'))!.incarnation);
  if (backend === 'rust') await (engine as RustEngine).openStore('owner recovery-head fixture').brain.lockPersistenceCounters([COUNTER]);
  else await engine.lockPersistenceCounters([COUNTER]);
  const label = new Map<string, string>();
  // A1..A17: one recovering write per owned worktree, inserted in sequence order A1 first.
  const owned: string[] = [];
  for (let n = 1; n <= 17; n++) { const w = await seedWorktree(engine, host); owned.push(w); label.set(w, `wA${n}`); pending.push(await recoveringWrite(engine, backend, w, requestId(n), incarnation, label, `A${n}`)); }
  // B: an owned worktree with two recovering writes; only the earlier (b1) is its head.
  const b = await seedWorktree(engine, host); label.set(b, 'wB');
  pending.push(await recoveringWrite(engine, backend, b, requestId(21), incarnation, label, 'b1'));
  pending.push(await recoveringWrite(engine, backend, b, requestId(22), incarnation, label, 'b2'));
  // C: a recovering write on a worktree another host owns.
  const c = await seedWorktree(engine, other); label.set(c, 'wC');
  pending.push(await recoveringWrite(engine, backend, c, requestId(31), incarnation, label, 'c1'));
  // Record order (oldest update first): b2, C, A17, A16, ..., A1, b1. So b2 and C would lead if the head or owner
  // filters were lost, and sequence order (A1 first) differs from update order (A17 first).
  const [b1, b2, c1] = [pending[17]!, pending[18]!, pending[19]!];
  const order = [b2, c1, ...pending.slice(0, 17).reverse(), b1];
  for (const record of order) { await record(); await Bun.sleep(5); }
  const shape = (rows: Record<string, unknown>[]) => rows.map(row => ({ head: `${label.get(String(row.worktree_id))}:${label.get(String(row.id))}`,
    source_id: row.source_id, state: row.state, blocked_reason: row.blocked_reason }));
  const recovery = shape(await engine.listOwnerRecoveryHeads(host, []));
  const excluded = shape(await engine.listOwnerRecoveryHeads(host, owned.slice(9)));
  const head = (worktree: string, request: string) => ({ head: `${worktree}:${request}`, source_id: 'default', state: 'running', blocked_reason: null });
  // 18 heads qualify (A1..A17, b1); the 16 oldest updates are A17 down to A2.
  expect(recovery).toEqual(Array.from({ length: 16 }, (_, i) => head(`wA${17 - i}`, `A${17 - i}`)));
  // Excluding A10..A17 leaves A9..A1 then b1, in update order.
  expect(excluded).toEqual([...Array.from({ length: 9 }, (_, i) => head(`wA${9 - i}`, `A${9 - i}`)), head('wB', 'b1')]);
  return { empty, recovery, excluded };
}));
parityTest('owner source commit reads retain known, missing, duplicate, and cross-source semantics', {
  methods: ['listSourceLastCommits'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'owner-scan-other');
  expect(await engine.listSourceLastCommits([])).toEqual([]);
  expect(await engine.listSourceLastCommits(['missing'])).toEqual([]);
  const rows = await engine.listSourceLastCommits(['owner-scan-other', 'missing', 'default', 'default']);
  expect(rows).toEqual([{ last_commit: null }, { last_commit: null }]);
  return rows;
});

// The held-write scan, the recovery-head scan and the source commit reads all compare on the Rust store.
test('the Rust arm compares the owner held-write, recovery-head and source commit cases', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/owner-scans-direct.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
