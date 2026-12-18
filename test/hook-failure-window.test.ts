/**
 * The hook failure rate (doctor's bootstrap_hooks_heartbeat, `gbrain bootstrap status`, and the "brain context
 * unavailable for recent turns" notice the hook adds to the session digest) was taken over the last 20 lines of the
 * heartbeat file. That file is shared: serve writes a `writeback` / `checkpoint-harvest` line per harvest (`error` when
 * the provider call fails), the OpenClaw gateway an `openclaw-compact` line per compaction. A run of harvest errors after
 * healthy hooks read as "recent hook invocations hard-failed", and real hook errors among healthy serve lines were
 * diluted. The window now holds hook-lane entries only. Hermetic temp GBRAIN_HOME; entries written with writeHeartbeat.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the hook failure rate is the share of hard errors among the last 20 hook invocations.
 *  - Regression: a window of the last 20 heartbeat lines of every writer.
 *  - Why existing coverage misses it: the bootstrap tests write only `session-start` lines.
 *  - Seam: none; writeHeartbeat with explicit timestamps, as each writer stamps its own entry.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapDoctorChecks } from '../src/commands/doctor.ts';
import { writeHeartbeat, type HookHeartbeatEntry } from '../src/core/context/hook-heartbeat.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

describe('the hook failure rate counts hook invocations only', () => {
  let parent: string;
  beforeEach(() => { parent = mkdtempSync(join(tmpdir(), 'gbrain-hook-window-')); homes.push(parent); });

  let t = Date.now() - 3_600_000;
  const line = (event: string, outcome: HookHeartbeatEntry['outcome'], reason?: string) =>
    writeHeartbeat({ ts: new Date(t += 1000).toISOString(), event, outcome, ...(reason ? { reason } : {}), duration_ms: 5 }, { trim: false });
  const hookCheck = async () => (await bootstrapDoctorChecks(null)).find(c => c.name === 'bootstrap_hooks_heartbeat');

  test('harvest errors from serve after healthy hooks do not read as hooks failing', async () => {
    await withEnv({ GBRAIN_HOME: parent }, async () => {
      for (let i = 0; i < 20; i++) await line(i % 2 ? 'stop' : 'user-prompt', 'ok');
      for (let i = 0; i < 15; i++) await line('checkpoint-harvest', 'error', 'provider_quota');
      for (let i = 0; i < 3; i++) await line('openclaw-compact', 'degraded', 'no_session');
      for (let i = 0; i < 2; i++) await line('writeback', 'error', 'provider_quota');

      const check = await hookCheck();
      expect(check?.status).toBe('ok');
      expect(check?.message).toContain('0/20 hard failures');
    });
  });

  test('hook errors among healthy serve lines still trip the failure rate', async () => {
    await withEnv({ GBRAIN_HOME: parent }, async () => {
      for (let i = 0; i < 8; i++) await line('user-prompt', 'ok');
      for (let i = 0; i < 12; i++) {
        await line('user-prompt', 'error', 'serve_crashed');
        await line('writeback', 'ok');
        await line('checkpoint-harvest', 'ok');
      }
      const check = await hookCheck();
      expect(check?.status).toBe('fail');
      expect(check?.message).toStartWith('12/20 recent hook invocations hard-failed');
    });
  });
});
