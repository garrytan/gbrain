/**
 * `gbrain init` must exit nonzero when a setup migration fails (#11697), while
 * the failure stays visible in the JSON document and on stderr, and a normal
 * fresh init still exits 0.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { PROVIDER_ENV_KEYS } from './helpers/provider-env.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function init(block: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-init-exit-'));
  roots.push(root);
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  // A directory where the migration writes pending-host-work.jsonl blocks the write.
  if (block) mkdirSync(join(home, '.gbrain', 'migrations', 'pending-host-work.jsonl'), { recursive: true });
  else mkdirSync(home, { recursive: true });
  return runCli(['init', '--pglite', '--db-only', '--no-embedding', '--non-interactive', '--json'], {
    home, cwd: home, timeoutMs: 180_000,
    env: { GBRAIN_INIT_SKIP_FIRST_RUN: undefined, TMPDIR: tmp, ...Object.fromEntries(PROVIDER_ENV_KEYS.map(k => [k, undefined])) },
  });
}

describe('init exit status when setup migrations fail', () => {
  test('failed setup migration: failure visible, exit nonzero', async () => {
    const r = await init(true);
    const doc = JSON.parse(r.stdout);
    expect(doc.first_value.setup_migrations.failed).toBeTruthy();
    expect(r.stderr).toContain('one failed');
    expect(r.exitCode).not.toBe(0);
  }, 200_000);

  test('normal fresh init still exits 0 with no failure', async () => {
    const r = await init(false);
    const doc = JSON.parse(r.stdout);
    expect(doc.first_value.setup_migrations.failed).toBeUndefined();
    expect(r.exitCode, r.stderr).toBe(0);
  }, 200_000);
});
