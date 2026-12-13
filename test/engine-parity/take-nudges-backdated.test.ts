/**
 * A take nudge written with an explicit, backdated firedAt is found again by the four keys the lost-reply advice names.
 *
 * 1. Protects: insertTakeNudge keeps an explicit firedAt in the past, and listTakeNudges for that source, take, pattern
 *    and wave returns the row with that fired_at on every engine arm (the owner-IPC advice for a lost insertTakeNudge
 *    reply sends the caller to exactly this read, test/rust-owner-ipc-nudge-advice.test.ts).
 * 2. Fails on: an engine that stamps now() over an explicit firedAt, or whose four-key read drops a row because of its
 *    fired_at. Green today on every arm: this is a guard for the fix that changes the advice, not a fail-first case.
 * 3. Existing coverage: take-nudges.test.ts inserts firedAt 2026-12-01 and lists by source only; no case reads a
 *    backdated row by the four keys.
 */
import { describe, expect, test } from 'bun:test';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const BACKDATED = '2020-01-01T00:00:00.000Z';

describe('engine parity: a backdated take nudge read by its four keys', () => {
  // Value: protects=the row a lost-reply caller looks for is found by source, take, pattern and wave whatever its
  // fired_at; fails_when=an arm replaces the explicit firedAt with the insert time, or filters the read by time;
  // why_new=no case lists a backdated row by the four keys; seam=none; no_claim=how the owner socket forwards the call
  parityTest(
    'insertTakeNudge keeps firedAt 2020-01-01 and listTakeNudges by source, take, pattern and wave returns it',
    { methods: ['insertTakeNudge', 'listTakeNudges'] },
    async (engine) => {
      const nudge = { sourceId: 'default', takeId: 7, nudgePattern: 'stale-take', waveVersion: 'v9.9.9.0', firedAt: BACKDATED };
      const id = await engine.insertTakeNudge(nudge);
      // An unrelated row with the same keys but another take is not the call's row.
      await engine.insertTakeNudge({ ...nudge, takeId: 8, firedAt: '2026-12-01T00:00:00.000Z' });
      const rows = await engine.listTakeNudges({ sourceId: 'default', takeId: 7, nudgePattern: 'stale-take', waveVersion: 'v9.9.9.0' });
      expect(rows.map(r => r.id)).toEqual([id]);
      expect(rows.map(r => r.fired_at)).toEqual([BACKDATED]);
      const values = rows.map(({ id: _id, ...r }) => r);
      expect(values).toEqual([{
        source_id: 'default', take_id: 7, proposal_id: null, nudge_pattern: 'stale-take',
        fired_at: BACKDATED, channel: 'stderr', wave_version: 'v9.9.9.0',
      }]);
      return values;
    },
  );
});

test('the Rust arm compares the backdated-nudge case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/take-nudges-backdated.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
