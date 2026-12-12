/**
 * The lost-reply advice for insertTakeNudge (owner-ipc/confirming-reads.ts, composed by routes.ts confirmingReadAdvice).
 *
 * 1. Protects: a caller that follows the advice of a timed-out or cancelled insertTakeNudge finds the nudge the call
 *    wrote, whatever fired_at it carries, and replays only when it is missing. An explicit firedAt keeps its own time
 *    (engine-sql/takes-reads.ts COALESCE($5, now()); Rust takes/nudges.rs), so a call that passed a past firedAt wrote a
 *    row that "fired since the call began" does not match, and a caller that applied that window would replay it.
 * 2. Fails on: advice that restricts every call to rows "fired since the call began" and never names the firedAt the
 *    call passed (Astra audit part9-413). The advice pin and the backdated flow are red on that advice; the control
 *    flow (no firedAt) and the four-key read are green guards.
 * 3. Existing coverage: rust-owner-ipc-confirming-reads.test.ts pins the advice of insertFact and the generic template,
 *    not insertTakeNudge; engine-parity/take-nudges-backdated.test.ts proves each engine returns a backdated row by the
 *    four keys. The orphans test of insertTakeNudge exists only on part 9 and does not pass firedAt.
 * 4. Seam: none beyond `serveOwnerEngine` / `connectOwner` / `installOwnerClient`; the owner hosts a small fake engine
 *    whose insertTakeNudge ignores the abort, stores fired_at as the engine does, and commits only when the test opens
 *    its gate. The exact advice wording pinned below is a proposal: change it together with the pin.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { confirmingReadAdvice } from '../src/core/rust-engine/owner-ipc/routes.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Nudge = { sourceId: string; takeId: number; nudgePattern: string; waveVersion: string; firedAt?: string };
type NudgeRow = { id: number; source_id: string; take_id: number; nudge_pattern: string; wave_version: string; fired_at: string };
type NudgeFilter = { sourceId: string; takeId?: number; nudgePattern?: string; waveVersion?: string };
type NudgeClient = { insertTakeNudge(n: Nudge): Promise<number>; listTakeNudges(f: NudgeFilter): Promise<NudgeRow[]> };

/** An owner whose insertTakeNudge ignores its abort and logs the nudge only after `open()`; listTakeNudges answers at once. */
async function gatedNudgeOwner() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-nudge-advice-'));
  const rows: NudgeRow[] = [];
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const owner = {
    kind: 'pglite', capabilities: new Set<string>(),
    insertTakeNudge: async (n: Nudge) => {
      await gate;
      // As the engines do: an explicit firedAt is kept, otherwise the row is stamped with the time it is written.
      rows.push({ id: rows.length + 1, source_id: n.sourceId, take_id: n.takeId, nudge_pattern: n.nudgePattern, wave_version: n.waveVersion, fired_at: n.firedAt ?? new Date().toISOString() });
      return rows.length;
    },
    // As the engines do: filter by source, take, pattern and wave; there is no time filter.
    listTakeNudges: async (f: NudgeFilter) => rows.filter(r => r.source_id === f.sourceId
      && (f.takeId === undefined || r.take_id === f.takeId)
      && (f.nudgePattern === undefined || r.nudge_pattern === f.nudgePattern)
      && (f.waveVersion === undefined || r.wave_version === f.waveVersion)),
  } as unknown as BrainEngine;
  const server = await serveOwnerEngine(owner, join(dir, 'owner.sock'), { permits: 4 });
  if (!server) throw new Error('no socket');
  cleanups.push(async () => { open(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, rows, open };
}

/** Polls `done` every 10 ms for up to 2 s; the caller asserts the state it waited for. */
async function until(done: () => boolean): Promise<void> { for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10); }

/**
 * A caller that follows the advice text literally: read the source's nudges for the take, keep the rows with the call's
 * pattern and wave, then apply the time test the advice states. Advice that names the firedAt the call passed means the
 * row's fired_at equals it; advice that only names "fired since the call began" means fired_at is at or after the start.
 */
function advisedRow(advice: string, nudge: Nudge, startedAt: number, rows: NudgeRow[]): NudgeRow | undefined {
  const byFiredAt = nudge.firedAt !== undefined && advice.includes('with the fired_at the call passed');
  return rows.find(r => r.nudge_pattern === nudge.nudgePattern && r.wave_version === nudge.waveVersion
    && (byFiredAt ? r.fired_at === nudge.firedAt : Date.parse(r.fired_at) >= startedAt));
}

describe('the advice for a lost insertTakeNudge reply', () => {
  // Value: protects=the advice tells a caller to find the call's own row by what the call named, including the firedAt it
  // passed, so a committed backdated nudge is found and not replayed; fails_when=the advice limits the row to "fired since
  // the call began" and never names the firedAt; why_new=Astra audit part9-413: nothing pins insertTakeNudge's advice on
  // part 8; seam=none; no_claim=the wording (a proposal, change it together with this pin)
  test('names the firedAt the call passed, and the call-began window only when it passed none', () => {
    expect(confirmingReadAdvice('insertTakeNudge')).toBe(
      'Before you rerun insertTakeNudge, run listTakeNudges for that source and the take or proposal the call named'
      + ' (look for that pattern and wave, with the fired_at the call passed, or, when it passed none, fired since the call began)'
      + ' to see whether it committed; rerun it only if it did not.'
      + ' The owner answers that read only after the earlier insertTakeNudge call has ended, so what it finds is final.');
  });
});

describe('a nudge write whose reply was lost, then replayed by a caller that follows the advice', () => {
  // Value: protects=a take nudge whose insertTakeNudge forward timed out is logged once when the caller reads the nudges
  // the advice names and replays only when its row is missing, for a call with a past firedAt too; fails_when=the advice
  // limits the row to "fired since the call began", the caller does not find the 2020 row and logs the nudge twice;
  // why_new=Astra audit part9-413; seam=none; no_claim=how the Rust store orders commits
  for (const [label, firedAt] of [
    ['a backdated firedAt (2020-01-01)', '2020-01-01T00:00:00.000Z'],
    // Green guard: with no firedAt the row is stamped now, so the call-began window of the current advice finds it.
    ['no firedAt', undefined],
  ] as const) {
    test(`after a deadline, a call with ${label} is logged once`, async () => {
      const owner = await gatedNudgeOwner();
      const connection = await connectOwner(owner.server.socketPath);
      const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as NudgeClient;
      cleanups.push(installOwnerClient(engine as unknown as BrainEngine, connection));
      const nudge: Nudge = { sourceId: 'default', takeId: 7, nudgePattern: 'stale-take', waveVersion: 'v9.9.9.0', ...(firedAt ? { firedAt } : {}) };
      const startedAt = Date.now();
      const error = await withReadDeadline(Date.now() + 100, () => engine.insertTakeNudge(nudge)).then(() => null, e => e as OperationError);
      expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
      // The owner commits the orphaned write 150 ms later; the advised read waits for it (server.ts), then the caller
      // replays only when the advised test finds no row.
      setTimeout(owner.open, 150);
      const rows = await engine.listTakeNudges({ sourceId: nudge.sourceId, takeId: nudge.takeId, nudgePattern: nudge.nudgePattern, waveVersion: nudge.waveVersion });
      // The four-key read finds the committed row whatever its fired_at: only the advised time test can lose it.
      expect(rows.map(r => r.fired_at)).toEqual([firedAt ?? expect.any(String)]);
      if (!advisedRow(error!.suggestion ?? '', nudge, startedAt, rows)) await engine.insertTakeNudge(nudge);
      await until(() => owner.server.stats().active === 0);
      expect(owner.rows.map(r => [r.source_id, r.take_id, r.nudge_pattern, r.wave_version])).toEqual([['default', 7, 'stale-take', 'v9.9.9.0']]);
    });
  }
});
