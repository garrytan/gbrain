/**
 * Refusal-swallow site 5, the restart caller (src/commands/upgrade-restart.ts restartServeAfterSelfUpgrade): the idle check
 * lets a Rust brain's `engine_capability_missing` refusal through, and the caller sits in a catch that must stay nonfatal
 * (a self-upgrade problem never breaks the autopilot tick) but must not be silent about it, or a serve restart is skipped
 * indefinitely without a trace.
 *
 * Contract: restartServeAfterSelfUpgrade returns normally when the idle check is refused, does not try the restart, and
 * reports the refusal on stderr (`[autopilot] ...`); any other error stays silent as before.
 * Why new: the donor's C1 (attemptAutopilotSelfUpgrade) waits on the unported autopilot idle-read conversion and is not carried.
 * Seam: an idle callback that rejects with the real refusal, a temp GBRAIN_HOME.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { restartServeAfterSelfUpgrade } from '../src/commands/upgrade-restart.ts';
import { VERSION } from '../src/version.ts';
import { parseSemver } from '../src/core/semver.ts';
import { writeChannelCache } from './helpers/update-cache.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const v = parseSemver(VERSION)!;
const NEWER = `${v[0]}.${v[1]}.${v[2] + 1}.0`;

function brainHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-refusal-self-upgrade-'));
  dirs.push(root);
  const dotG = join(root, '.gbrain');
  mkdirSync(dotG, { recursive: true });
  const hour = new Date().getUTCHours();
  writeFileSync(join(dotG, 'config.json'), JSON.stringify({
    engine: 'pglite', database_path: join(dotG, 'brain.pglite'),
    self_upgrade: { mode: 'auto', channel: 'alpha', quiet_hours: { start: hour, end: (hour + 2) % 24, tz: 'UTC' } },
  }));
  writeChannelCache(dotG, `UPGRADE_AVAILABLE ${VERSION} ${NEWER}`);
  return root;
}

const refusal = () => capabilityMissing('minion_queue', 'readCycleLocks');

/** stderr lines written while `fn` runs. */
async function stderrOf(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const err = spyOn(console, 'error').mockImplementation(((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }) as never);
  try { await fn(); } finally { err.mockRestore(); }
  return lines.join('\n');
}

describe('serve-restart caller of the idle check', () => {
  test('restartServeAfterSelfUpgrade: a refused idle check is reported and the tick carries on; any other error stays silent', async () => {
    const home = brainHome();
    await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit') }, async () => {
      const state = { tried: false };
      const restart = async () => { throw new Error('must not restart'); };
      const out = await stderrOf(() => restartServeAfterSelfUpgrade(async () => { throw refusal(); }, { state, restart }));
      expect(out).toContain('[autopilot] serve restart skipped this tick');
      expect(out).toContain('does not support readCycleLocks');
      expect(state.tried).toBe(false);
      const quiet = await stderrOf(() => restartServeAfterSelfUpgrade(async () => { throw new Error('connection reset'); }, { state, restart }));
      expect(quiet).not.toContain('serve restart skipped');
    });
  });
});
