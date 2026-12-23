/**
 * #13289: gbrain post-upgrade keeps the brain `gbrain setup` pinned in a harness entry (GST-4069).
 *
 * 1. Protects: post-upgrade's pass over setup's entries leaves a pinned Claude Code entry that is already current byte
 *    for byte as setup wrote it, carries GBRAIN_BRAIN_ID and the receipt's brain_id forward when it moves an older entry
 *    onto the hook launcher, leaves pinned Codex and project-scope entries alone without asking for a re-run, and adds
 *    no pin to an entry without one.
 * 2. Fails when: the plan post-upgrade rebuilds from the receipt drops brain_id, so sessions open the host brain.
 * 3. Existing coverage: setup-brain-pin-gst4069.test.ts (setup and its re-runs), setup-serves-upgrade.test.ts
 *    (--stdio-member across the same pass), setup-launcher-migration.test.ts (unpinned entries).
 * 4. Real seams: `bun src/cli.ts setup` spawned against a temp HOME / GBRAIN_HOME with PGLite brains, refreshHookLaunchers
 *    in process.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import { refreshHookLaunchers } from '../src/core/setup/hook-launcher-refresh.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { box, CLEAN, gbrain, removeTempDirs, staleEntry, type Box } from './helpers/setup-serves-box.ts';
import { withEnv } from './helpers/with-env.ts';

afterAll(removeTempDirs);

const MOVED = 'now start gbrain from its own directory';
type Env = Record<string, string | undefined>;

async function mountedBox(): Promise<{ b: Box; env: Env }> {
  const b = box();
  expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
  const mountDb = join(b.root, 'mount.pglite');
  const mount = await createEngine({ engine: 'pglite', database_path: mountDb });
  await mount.connect({ engine: 'pglite', database_path: mountDb });
  await mount.initSchema();
  await mount.disconnect();
  const mountsPath = join(b.home, '.gbrain', 'mounts.json');
  writeFileSync(mountsPath, JSON.stringify({ version: 1, mounts: [{ id: 'example-mount', path: join(b.root, 'mount-clone'), engine: 'pglite', database_path: mountDb, enabled: true }] }), { mode: 0o600 });
  mkdirSync(join(b.root, 'elsewhere'));
  return { b, env: { ...CLEAN, HOME: b.home, GBRAIN_HOME: b.home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MOUNTS_PATH: mountsPath, CODEX_HOME: join(b.home, '.codex'), OPENCLAW_STATE_DIR: join(b.root, 'openclaw-state'), OPENCLAW_PROFILE: undefined, HERMES_HOME: join(b.root, 'hermes-home') } };
}

async function setupOn(b: Box, env: Env, args: string[]): Promise<void> {
  const r = await runCli([...args, '--json', '--gbrain-bin', b.bin], { env, cwd: join(b.root, 'elsewhere'), timeoutMs: 240_000 });
  expect(r.exitCode, r.stdout + r.stderr).toBe(0);
}
async function refresh(env: Env): Promise<string> {
  const lines: string[] = [];
  await withEnv(env, () => refreshHookLaunchers((l) => lines.push(l)));
  return lines.join('\n');
}
const claudeEntry = (b: Box) => JSON.parse(readFileSync(join(b.home, '.claude.json'), 'utf8')).mcpServers.gbrain as { command: string; env: Record<string, string> };
const claudeReceipt = (b: Box) => JSON.parse(readFileSync(join(b.home, '.gbrain-connection-claude-code-gbrain.json'), 'utf8')) as { brain_id?: string };

describe('post-upgrade keeps the brain setup pinned (#13289)', () => {
  test('claude-code: a current entry is left alone, and an entry from before the launcher moves onto it with its brain', async () => {
    const { b, env } = await mountedBox();
    await setupOn(b, env, ['--brain', 'example-mount', 'setup', 'claude-code']);
    const written = claudeEntry(b);
    const receipt = claudeReceipt(b);
    expect(written.env.GBRAIN_BRAIN_ID).toBe('example-mount');
    expect(receipt.brain_id).toBe('example-mount');

    expect(await refresh(env)).not.toContain(MOVED);
    expect(claudeEntry(b)).toEqual(written);
    expect(claudeReceipt(b)).toEqual(receipt);

    staleEntry(b);
    expect(claudeEntry(b).command).toBe(b.bin);
    expect(await refresh(env)).toContain(MOVED);
    expect(claudeEntry(b)).toEqual(written);
    expect(claudeReceipt(b).brain_id).toBe('example-mount');
  }, 600_000);

  test('codex and project-scope claude-code: pinned entries and receipts are untouched, and nothing asks for a re-run', async () => {
    const { b, env } = await mountedBox();
    await setupOn(b, env, ['--brain', 'example-mount', 'setup', 'codex']);
    await setupOn(b, env, ['--brain', 'example-mount', 'setup', 'claude-code', '--scope', 'project']);
    const receipts = [join(b.home, '.codex'), b.home].flatMap((dir) => readdirSync(dir).filter((f) => f.startsWith('.gbrain-connection-')).map((f) => join(dir, f)));
    expect(receipts.map((f) => JSON.parse(readFileSync(f, 'utf8')).brain_id)).toEqual(['example-mount', 'example-mount']);
    const files = [join(b.home, '.codex', 'config.toml'), join(b.home, '.claude.json'), ...receipts];
    const before = files.map((f) => readFileSync(f, 'utf8'));
    for (const text of before) expect(text).toContain('example-mount');
    expect(await refresh(env)).not.toContain('gbrain setup');
    expect(files.map((f) => readFileSync(f, 'utf8'))).toEqual(before);
  }, 600_000);

  test('claude-code: an entry without a pin moves onto the launcher and gains none', async () => {
    const { b, env } = await mountedBox();
    await setupOn(b, env, ['setup', 'claude-code']);
    staleEntry(b);
    expect(await refresh(env)).toContain(MOVED);
    expect(claudeEntry(b).env.GBRAIN_BRAIN_ID).toBeUndefined();
    expect(claudeReceipt(b).brain_id).toBeUndefined();
  }, 600_000);
});
