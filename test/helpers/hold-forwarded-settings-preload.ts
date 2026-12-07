/**
 * A `bun --preload` seam for test/rust-owner-notsent-rerun.serial.test.ts and test/rust-owner-notsent-rerun-multiuser.serial.test.ts: it holds a real `gbrain` CLI writer inside
 * the window of owner-ipc/whole-op.ts `forwardOwnerOperation` between its `connection.closed` check and the
 * `runOperation` request, so the test can make the owner exit while the writer is mid-write.
 *
 * It rewrites src/core/rust-engine/owner-ipc/forward-settings.ts as it loads: the real `forwardedSettings` runs, then
 * (on its first call in this process only) the writer creates `held-<pid>` in GBRAIN_TEST_HOLD_DIR and waits until
 * `release` exists there. The caller's own code is unchanged; only the timing moves. Without GBRAIN_TEST_HOLD_DIR the
 * preload does nothing.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const holdDir = process.env.GBRAIN_TEST_HOLD_DIR;
if (holdDir) {
  let held = false;
  (globalThis as Record<string, unknown>).__gbrainTestHoldForwardedSettings = async (): Promise<void> => {
    if (held) return;
    held = true;
    writeFileSync(join(holdDir, `held-${process.pid}`), '');
    const until = Date.now() + 90_000;
    while (!existsSync(join(holdDir, 'release'))) {
      if (Date.now() > until) throw new Error('hold-forwarded-settings-preload: no release within 90 s');
      await new Promise(r => setTimeout(r, 10));
    }
  };
  Bun.plugin({
    name: 'hold-forwarded-settings',
    setup(build) {
      build.onLoad({ filter: /owner-ipc[\\/]forward-settings\.ts$/ }, ({ path }) => {
        const source = readFileSync(path, 'utf8');
        const head = 'export async function forwardedSettings(';
        if (!source.includes(head)) throw new Error(`hold-forwarded-settings-preload: ${path} has no "${head}"`);
        const contents = source.replace(head, 'async function realForwardedSettingsHeldByTest(') + `
export async function forwardedSettings(...args: Parameters<typeof realForwardedSettingsHeldByTest>): Promise<ForwardedSettings> {
  const out = await realForwardedSettingsHeldByTest(...args);
  await (globalThis as { __gbrainTestHoldForwardedSettings?: () => Promise<void> }).__gbrainTestHoldForwardedSettings?.();
  return out;
}
`;
        return { contents, loader: 'ts' };
      });
    },
  });
}
