/**
 * Which replayed members the read-back sweep skips as reads (replayReadsOnly, src/shadow/replay.ts).
 *
 * 1. Protects: a member the capture classifies as a read (engine-write-map.ts memberKind 'read_name') is never treated as a
 *    write, so its first argument, such as the owner id hasNonOwnerAccessHolder takes, never joins the sweep's page
 *    list and never displaces a page a session changed.
 * 2. Fails when: the sweep's read check misses a member the capture calls a read.
 * 3. Existing coverage: shadow-replay.test.ts (the sweep reads back real writes).
 * 4. No production seam: the predicate over every engine member.
 */
import { describe, expect, test } from 'bun:test';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { replayReadsOnly } from '../src/shadow/replay.ts';
import { memberKind } from '../src/core/engine-write-map.ts';

describe('the read-back sweep skips every member the capture calls a read', () => {
  test('hasNonOwnerAccessHolder is a read, not a page write', () => {
    expect(replayReadsOnly('hasNonOwnerAccessHolder')).toBe(true);
  });

  test('every engine member the capture classifies as a read is skipped', () => {
    const missed = Object.keys(RUST_ENGINE_MEMBERS).filter(m => memberKind(m) === 'read_name' && !replayReadsOnly(m));
    expect(missed).toEqual([]);
  });

  test('a page write is still read back', () => {
    expect(replayReadsOnly('putPage')).toBe(false);
  });
});
