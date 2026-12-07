/**
 * The follow child's dispatch of the managed carry and the swap fence's `release` op: a swap run reaches the Rust store
 * only through the shadow child, which supplies the seed id itself, so the caller names the run and relation only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FollowChild, type FollowStore } from '../src/shadow/follow-child.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const SEED = { version: 1, seed_id: 'seed-9', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const RESULT = { upserted: 0, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };

function store(over: Partial<FollowStore>): FollowStore {
  return {
    replaceRelationRows: async () => RESULT, replaceInterval: async () => RESULT, relationDigest: async () => ({ rows: 0, digest: '' }),
    relationEntries: async () => [], allocatorCheck: async () => [], allocatorAdvance: async () => [], holdOwnerOnly: async () => false,
    factFingerprints: async () => [], seedPlan: async () => ({ relations: [], carried: [], not_copied: [], gap_columns: [] }) as never, ...over,
  };
}

async function run(over: Partial<FollowStore>, calls: Array<[string, Record<string, unknown>]>, owner = true) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-carry-dispatch-'));
  dirs.push(dir);
  writeSeedRecord(dir, SEED);
  const lines: Array<Record<string, unknown>> = [];
  const child = new FollowChild({ dir, store: async () => store(over), owner: () => owner, writeControl: (l) => lines.push(JSON.parse(l)), now: () => Date.now() });
  calls.forEach(([method, args], i) => child.handle({ t: 'rpc', id: i + 1, method, args }));
  await child.close();
  return lines;
}

describe('follow child carry dispatch', () => {
  test('every carry rpc reaches the store with the seed id the child holds, never one from the caller', async () => {
    const seen: unknown[][] = [];
    const take = (name: string, value: unknown) => async (...args: unknown[]) => { seen.push([name, ...args]); return value; };
    const lines = await run({
      managedCarryPlan: take('plan', { version: 1, relations: [] }) as never,
      carryManagedRows: take('rows', { stored: 1 }) as never,
      carryManagedDelete: take('delete', { deleted: 2 }) as never,
      carryManagedClear: take('clear', { cleared: 3 }) as never,
      carryManagedEntries: take('entries', [{ sort: 'aa', digest: null }]) as never,
      carryManagedDigest: take('digest', { rows: 0, digest: 'd' }) as never,
      carryManagedFinish: take('finish', { relations: [], floors: {} }) as never,
      swapFence: take('fence', null) as never,
    }, [
      ['managedCarryPlan', {}],
      ['carryManagedRows', { seedId: 'caller-seed', runId: 'run-1', relation: 'persistence_worktrees', rows: [{ id: 'x' }], digests: [{ sort: 'aa', digest: 'bb' }] }],
      ['carryManagedDelete', { runId: 'run-1', relation: 'persistence_worktrees', sorts: ['aa'] }],
      ['carryManagedClear', { runId: 'run-1', relation: 'persistence_worktrees' }],
      ['carryManagedEntries', { relation: 'persistence_worktrees', sorts: ['aa'] }],
      ['carryManagedDigest', { relation: 'persistence_worktrees' }],
      ['carryManagedFinish', { runId: 'run-1', primaryNow: '2026-01-02T03:04:05.000Z' }],
      ['carryManagedFinish', { runId: 'run-1' }],
      ['swapFence', { op: 'release', runId: 'run-1' }],
    ]);
    expect(seen).toEqual([
      ['plan'],
      ['rows', 'seed-9', 'run-1', 'persistence_worktrees', [{ id: 'x' }], [{ sort: 'aa', digest: 'bb' }]],
      ['delete', 'seed-9', 'run-1', 'persistence_worktrees', ['aa']],
      ['clear', 'seed-9', 'run-1', 'persistence_worktrees'],
      ['entries', 'seed-9', 'persistence_worktrees', ['aa']],
      ['digest', 'seed-9', 'persistence_worktrees'],
      ['finish', 'seed-9', 'run-1', '2026-01-02T03:04:05.000Z'],
      ['finish', 'seed-9', 'run-1', undefined],
      ['fence', 'release', 'run-1'],
    ]);
    expect(lines.map((l) => l.ok)).toEqual(Array(9).fill(true));
    expect(lines[1]).toMatchObject({ value: { stored: 1 } });
    expect(lines[2]).toMatchObject({ value: { deleted: 2 } });
    expect(lines[3]).toMatchObject({ value: { cleared: 3 } });
  });

  test('a store built before the carry refuses the call by name, and a process that does not own the store refuses it', async () => {
    const lines = await run({}, [['carryManagedClear', { runId: 'run-1', relation: 'persistence_worktrees' }], ['managedCarryPlan', {}]]);
    expect(lines.map((l) => l.ok)).toEqual([false, false]);
    const notOwner = await run({ carryManagedFinish: (async () => ({})) as never }, [['carryManagedFinish', { runId: 'run-1' }]], false);
    expect(notOwner[0]).toMatchObject({ ok: false, error: { code: 'not_owner' } });
  });

  test('a refusal keeps its code, its carry reason and the relation or column it names, and a missing member has its own code', async () => {
    const refuse = (code: string, message: string) => (async () => { throw Object.assign(new Error(message), { code }); }) as never;
    const lines = await run({
      carryManagedRows: refuse('invalid_argument', 'carry_entry_mismatch: persistence_effects: the digest differs (row 3)'),
      carryManagedFinish: refuse('invalid_state', 'carry_consumer_live: persistence_consumers: host h pid 4 is still listed'),
      carryManagedDelete: refuse('invalid_argument', 'carry persistence_writer_protocols.protocol_version: is not 2'),
      carryManagedClear: refuse('invalid_state', 'carry_sealed: the engine swap fence was accepted'),
      carryManagedDigest: refuse('invalid_argument', 'carry_entry_mismatch: not_a_relation_secret: x'),
    }, [
      ['carryManagedRows', { runId: 'r', relation: 'persistence_effects', rows: [], digests: [] }],
      ['carryManagedFinish', { runId: 'r' }],
      ['carryManagedDelete', { runId: 'r', relation: 'persistence_writer_protocols', sorts: [] }],
      ['carryManagedClear', { runId: 'r', relation: 'persistence_effects' }],
      ['carryManagedDigest', { relation: 'x' }],
      ['carryManagedEntries', { relation: 'persistence_effects', sorts: [] }],
    ]);
    expect(lines[0]).toMatchObject({ ok: false, error: { code: 'invalid_argument', reason: 'carry_entry_mismatch', relation: 'persistence_effects' } });
    expect(lines[1]).toMatchObject({ ok: false, error: { code: 'invalid_state', reason: 'carry_consumer_live', relation: 'persistence_consumers' } });
    expect(lines[2]).toMatchObject({ ok: false, error: { code: 'invalid_argument', relation: 'persistence_writer_protocols', column: 'protocol_version' } });
    expect(lines[3]).toMatchObject({ ok: false, error: { code: 'invalid_state', reason: 'carry_sealed' } });
    expect((lines[3].error as Record<string, unknown>).relation).toBeUndefined();
    // A name the plan does not hold is not repeated.
    expect((lines[4].error as Record<string, unknown>).relation).toBeUndefined();
    expect(JSON.stringify(lines[0])).not.toContain('row 3');
    expect(lines[5]).toMatchObject({ ok: false, error: { code: 'carry_member_missing' } });
  });
});
