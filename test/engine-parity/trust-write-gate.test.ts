/**
 * BrainEngine parity — the owner's decision on a write-gate hold (decideWriteGateHold, engine-sql/trust-write-gate.ts), the
 * statement `gbrain trust release` and `gbrain trust drop` send.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a held hold becomes `released` or `dropped` with its decider and a decision time and the member answers
 *    true; a hold already decided, or one that does not exist, is left alone and answers false (a decision is made once).
 *    The answers and the rows are equal on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm
 *    with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: the decision was raw SQL inside the trust command, so a Rust brain refused to release or drop a hold.
 *  - Why existing coverage misses it: fence-overlay.test.ts decides one hold as setup and its overlay read is not served
 *    by the Rust store yet, so the case stops there on a typed refusal before it compares the decision.
 *  - Seam: none. Holds are written through upsertWriteGateHold and read back through getWriteGateHoldRow and
 *    listWriteGateHoldRows. Ids and times differ between arms: a hold is named by its fingerprint and a time by its type.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';

const hold = (fingerprint: string) => ({
  kind: 'fact' as const, source_id: SRC, slug: 'notes/held', fingerprint, detector_version: 1, tier: 'agent_written',
  reason_families: ['override'], reasons: ['override found'], detector_error: false, payload: { fact: fingerprint },
  write_origin: null, request_id: null,
});

describe('engine parity: the owner decision on a write-gate hold', () => {
  parityTest('decideWriteGateHold decides a held hold once and leaves a decided or missing hold alone', {
    methods: ['upsertWriteGateHold', 'decideWriteGateHold', 'getWriteGateHoldRow', 'listWriteGateHoldRows'],
  }, async (engine) => {
    const keep = await engine.upsertWriteGateHold(hold('hold-keep'));
    const release = await engine.upsertWriteGateHold(hold('hold-release'));
    const drop = await engine.upsertWriteGateHold(hold('hold-drop'));
    const view = async (id: number) => {
      const row = await engine.getWriteGateHoldRow(id);
      return row && { fingerprint: String(row.payload.fact), status: row.status, decided_by: row.decided_by, decided: row.decided_at instanceof Date };
    };
    const answers = {
      release: await engine.decideWriteGateHold(release, 'released', 'owner'),
      releaseAgain: await engine.decideWriteGateHold(release, 'dropped', 'someone-else'),
      drop: await engine.decideWriteGateHold(drop, 'dropped', 'owner'),
      dropAgain: await engine.decideWriteGateHold(drop, 'released', 'someone-else'),
      missing: await engine.decideWriteGateHold(987654321, 'released', 'owner'),
    };
    const rows = { keep: await view(keep), release: await view(release), drop: await view(drop) };
    const held = (await engine.listWriteGateHoldRows({ status: 'held', limit: 10 })).map(r => String(r.payload.fact));
    const decided = (await engine.listWriteGateHoldRows({ status: 'all', limit: 10 })).map(r => `${r.payload.fact}:${r.status}`).sort();
    expect(answers).toEqual({ release: true, releaseAgain: false, drop: true, dropAgain: false, missing: false });
    expect(rows).toEqual({
      keep: { fingerprint: 'hold-keep', status: 'held', decided_by: null, decided: false },
      release: { fingerprint: 'hold-release', status: 'released', decided_by: 'owner', decided: true },
      drop: { fingerprint: 'hold-drop', status: 'dropped', decided_by: 'owner', decided: true },
    });
    expect(held).toEqual(['hold-keep']);
    return { answers, rows, held, decided };
  });
});
