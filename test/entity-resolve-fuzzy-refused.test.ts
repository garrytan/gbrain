/**
 * The fuzzy arm of entity resolution when the engine refuses its read to the code running now (multi-user lane L3,
 * slice g1; coordinator ruling EMBER-L3:0912-PST, red 3).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: an engine that refuses `findFuzzyEntityCandidates` to the current caller before the call is sent (a Rust
 *    client of its brain's owner, local or served, for a remote caller: owner-ipc/routes.ts OWNER_IPC_REMOTE_DENY, the
 *    read returns private pages with no privacy argument) gives that caller no fuzzy arm, as a brain with no pg_trgm:
 *    the reference falls back to its own slug and the read is never sent. An engine that refuses nothing runs the arm.
 *    A capability refusal the engine raises from the call itself still propagates (the arm does not widen its catch).
 *  - Regression: a remote `recall` on a served Rust brain reached the fuzzy read, which the client refuses for a remote
 *    caller, and the refusal failed the whole recall (engine_capability_missing) instead of reading as no fuzzy match.
 *  - Why existing coverage misses it: test/engine-parity/fact-keys-private-title.test.ts shows it only on the served
 *    arms; no in-process test sets a member refusal on the engine resolution runs on.
 *  - Seam: a real PGLite engine; the refusal is the engine's own member-refusal record (member-refusal.ts
 *    setMemberRefusal, which the owner-socket and served clients install), and the fuzzy member is wrapped to count calls.
 *    Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveEntitySlug } from '../src/core/entities/resolve.ts';
import { setMemberRefusal } from '../src/core/member-refusal.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';

let engine: PGLiteEngine;
let calls = 0;
let failWith: Error | null = null;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const real = engine.findFuzzyEntityCandidates.bind(engine);
  engine.findFuzzyEntityCandidates = async (...args: Parameters<typeof real>) => {
    calls++;
    if (failWith) throw failWith;
    return real(...args);
  };
});

afterAll(async () => {
  await engine.disconnect();
});

const REFERENCE = 'Quinn Rivers Example';

describe('entity resolution when the fuzzy read is refused to the caller', () => {
  test('an engine that refuses nothing runs the fuzzy arm', async () => {
    calls = 0;
    expect(await resolveEntitySlug(engine, 'default', REFERENCE)).toBe('quinn-rivers-example');
    expect(calls).toBe(1);
  });

  test('an engine that refuses the fuzzy read falls back to the reference\'s own slug and never sends the read', async () => {
    const unset = setMemberRefusal(engine, member => member === 'findFuzzyEntityCandidates');
    try {
      calls = 0;
      expect(await resolveEntitySlug(engine, 'default', REFERENCE)).toBe('quinn-rivers-example');
      expect(calls).toBe(0);
    } finally { unset(); }
  });

  test('a capability refusal raised by the fuzzy read itself still propagates', async () => {
    failWith = capabilityMissing('pages', 'findFuzzyEntityCandidates');
    try {
      await expect(resolveEntitySlug(engine, 'default', REFERENCE)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    } finally { failWith = null; }
  });
});
