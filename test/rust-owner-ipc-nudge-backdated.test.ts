/**
 * The lost-reply advice of insertTakeNudge on the Rust engine owner socket (confirming-reads.ts) for a nudge that names
 * its own firedAt.
 *
 * 1. Protects: a caller that follows the advice of a timed-out or cancelled insertTakeNudge that named a historical
 *    firedAt finds the row the orphaned write committed, and does not log the nudge a second time.
 * 2. Fails on: advice that tells the caller to look only for a row fired since the call began. insertTakeNudge keeps an
 *    explicit firedAt (engine-sql/takes-reads.ts, Rust takes/nudges.rs), so the committed backdated row fails that
 *    filter, and the nudge log has no idempotency key to stop the replay.
 * 3. Existing coverage: none on this branch reads a backdated nudge back through the advice.
 * 4. Seam: none beyond `serveOwnerEngine` / `connectOwner` / `installOwnerClient`; the owner hosts a small fake engine
 *    whose insertTakeNudge ignores the abort and logs the nudge only when the test opens its gate.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import type { TakeNudgeFilter, TakeNudgeInput, TakeNudgeRow } from '../src/core/engine-sql/takes-reads.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function until(done: () => boolean): Promise<void> { for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10); }

type NudgeClient = { insertTakeNudge(n: TakeNudgeInput): Promise<number>; listTakeNudges(f: TakeNudgeFilter): Promise<TakeNudgeRow[]> };

/** An owner whose insertTakeNudge ignores its abort and logs the nudge (keeping its firedAt) only after `open()`. */
async function gatedNudgeOwner() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-nudges-backdated-'));
  const rows: TakeNudgeRow[] = [];
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const owner = {
    kind: 'pglite', capabilities: new Set<string>(),
    insertTakeNudge: async (n: TakeNudgeInput) => {
      await gate;
      rows.push({
        id: rows.length + 1, source_id: n.sourceId, take_id: n.takeId ?? null, proposal_id: n.proposalId ?? null,
        nudge_pattern: n.nudgePattern, fired_at: n.firedAt ?? new Date().toISOString(), channel: n.channel ?? 'stderr',
        wave_version: n.waveVersion ?? 'v0.36.1.0',
      });
      return rows.length;
    },
    listTakeNudges: async (f: TakeNudgeFilter) => rows.filter(r => r.source_id === f.sourceId && (f.takeId == null || r.take_id === f.takeId)),
  } as unknown as BrainEngine;
  const server = await serveOwnerEngine(owner, join(dir, 'owner.sock'), { permits: 4 });
  if (!server) throw new Error('no socket');
  cleanups.push(async () => { open(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, rows, open };
}

const ADVICE = 'run listTakeNudges for that source and the take or proposal the call named (look for that pattern and wave, fired at the firedAt the call passed, or, when it passed none, fired since the call began)';

describe('a backdated nudge write whose reply was lost, then replayed by a caller that follows the advice', () => {
  for (const how of ['timeout', 'cancel'] as const) {
    test(`after a ${how}, the nudge fired at 2020-01-01 is logged once`, async () => {
      const owner = await gatedNudgeOwner();
      const connection = await connectOwner(owner.server.socketPath);
      const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as NudgeClient;
      cleanups.push(installOwnerClient(engine as unknown as BrainEngine, connection));
      const nudge = { sourceId: 'default', takeId: 7, nudgePattern: 'stale-take', waveVersion: 'v9.9.9.0', firedAt: '2020-01-01T00:00:00.000Z' };
      const began = Date.now();
      const controller = new AbortController();
      const first = how === 'timeout'
        ? withReadDeadline(Date.now() + 100, () => engine.insertTakeNudge(nudge)).then(() => null, e => e as OperationError)
        : withRequestSignal(controller.signal, () => engine.insertTakeNudge(nudge)).then(() => null, e => e as OperationError);
      await until(() => owner.server.stats().active === 1);
      if (how === 'cancel') controller.abort();
      const error = await first;
      expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
      // Follow the advice as written: when it names the call's firedAt, match that; otherwise match a row fired since the
      // call began. The gate opens 150 ms later, as the orphaned write finishes; the owner holds the read back until then.
      const byFiredAt = error!.suggestion!.includes('fired at the firedAt the call passed');
      setTimeout(owner.open, 150);
      const seen = await engine.listTakeNudges({ sourceId: nudge.sourceId, takeId: nudge.takeId });
      const found = seen.some(r => r.nudge_pattern === nudge.nudgePattern && r.wave_version === nudge.waveVersion
        && (byFiredAt ? Date.parse(r.fired_at) === Date.parse(nudge.firedAt) : Date.parse(r.fired_at) >= began));
      if (!found) await engine.insertTakeNudge(nudge);
      await until(() => owner.server.stats().active === 0);
      expect(owner.rows.map(r => [r.source_id, r.take_id, r.nudge_pattern, r.wave_version, r.fired_at]))
        .toEqual([['default', 7, 'stale-take', 'v9.9.9.0', '2020-01-01T00:00:00.000Z']]);
      expect(error!.suggestion).toContain(ADVICE);
    });
  }
});
