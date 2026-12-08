/**
 * The Rust brain's head-blocker members forward the consumer's host id and ask the store for the recovering head, instead of
 * answering as if no request had a worktree. The store's own answers are tested in
 * rust/crates/gbrain-store/src/persistence/head_blocker.rs.
 */
import { describe, expect, test } from 'bun:test';
import { readHeadBlockerRows, readRecoveringHeadRow } from '../src/core/rust-engine/store-members/head-blocker.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';

const HOST = 'd0000000-0000-4000-8000-0000000000d1';
const ID = 'b0000000-0000-4000-8000-0000000000b1';

describe('head-blocker store members', () => {
  test('the probe sends the host id and priority to the store', async () => {
    const calls: unknown[] = [];
    const brain = { readHeadBlockerRows: async (spec: unknown) => { calls.push(spec); return []; } } as unknown as StoreBrain;
    await readHeadBlockerRows(brain, [ID], HOST, { priority: true });
    await readHeadBlockerRows(brain, [ID], null);
    expect(calls).toEqual([{ ids: [ID], hostId: HOST, priority: true }, { ids: [ID], hostId: null, priority: null }]);
  });

  test('the recovering head comes from the store, and a malformed id refuses before the call', async () => {
    const ref = { request_id: 'r', state: 'running', blocked_reason: null, slug: 's', version: null, path: null, before: null, after: null, files: null };
    const seen: string[] = [];
    const brain = { readRecoveringHeadRow: async (id: string) => { seen.push(id); return { ref, owner_host_id: HOST }; } } as unknown as StoreBrain;
    expect(await readRecoveringHeadRow(brain, ID)).toEqual({ ref, owner_host_id: HOST });
    expect(seen).toEqual([ID]);
    await expect(readRecoveringHeadRow(brain, 'not-a-uuid')).rejects.toThrow(/invalid input syntax for type uuid/);
    expect(seen).toEqual([ID]);
  });
});
