/**
 * One PGLite brain, two processes: while the first holds the brain, the real CLI in a second process changes no byte of it.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: a second process never opens a PGLite brain another process holds, whether the holder looks like a serve (its work
 *    would be handed over) or not (the command opens the brain itself). Two writers corrupt a PGLite brain for good.
 * 2. Credible regression: the check for who holds the brain (src/core/persistence/resident-owner.ts) says "nobody", or a lost
 *    delegate falls back to opening the brain, and the engine opens without the kernel lock.
 * 3. Why not already covered: test/pglite-lock.test.ts covers the lock alone; test/serve-read-only-pglite-owner-7599.test.ts a
 *    working serve that does take the write.
 * 4. Production seam: none. The holder is a real process with the real lock; the commands are the real CLI.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

const env = { GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_UPDATE_CHECK: '0', GBRAIN_SWEEP: '0', GBRAIN_NON_INTERACTIVE: '1', GBRAIN_NO_BANNER: '1', NO_COLOR: '1',
  NODE_ENV: 'test', GBRAIN_SOURCE: undefined, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
let home: string, brain: string, notes: string;
const gbrain = (...args: string[]) => runCli(args, { home, cwd: home, env, timeoutMs: 120_000 });
/** Every file of the brain with its content; the lock's own folder is the holder's. */
const contents = (): Record<string, string> => Object.fromEntries((readdirSync(brain, { recursive: true }) as string[]).sort()
  .filter((f) => !f.startsWith('.gbrain-lock') && statSync(join(brain, f)).isFile())
  .map((f) => [f, createHash('sha256').update(readFileSync(join(brain, f))).digest('hex')]));

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-second-writer-'));
  expect((await gbrain('init', '--pglite', '--no-embedding', '--non-interactive', '--json')).exitCode).toBe(0);
  brain = join(home, '.gbrain', 'brain.pglite');
  notes = join(home, 'notes');
  mkdirSync(notes);
  writeFileSync(join(notes, 'second.md'), '---\ntitle: Second\n---\n\nFrom a second process.\n');
  expect((await gbrain('capture', 'From the first process.', '--slug', 'inbox/first', '--json')).exitCode).toBe(0);
}, 180_000);
afterAll(() => rmSync(home, { recursive: true, force: true }));

test.each(['other', 'serve'])('a second process writes nothing while a process (%s) holds the brain', async (kind) => {
  const ready = join(home, `ready-${kind}`);
  const holder = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'fixtures/pglite-lock-process.ts'), brain, ready, kind], { stdin: 'pipe', stdout: 'ignore', stderr: 'inherit' });
  try {
    while (!existsSync(ready)) { if (holder.exitCode !== null) throw new Error('the holder did not start'); await Bun.sleep(10); }
    const before = contents();
    const commands = [['capture', 'From a second process.', '--slug', 'inbox/second', '--json'], ['import', notes, '--no-embed'], ['delete', 'inbox/first'], ['sweep']];
    const results = await Promise.all(commands.map(async (args) => ({ args: args[0], failed: (await gbrain(...args)).exitCode !== 0 })));
    expect(results).toEqual(commands.map((args) => ({ args: args[0], failed: true })));
    expect(holder.exitCode).toBeNull();
    expect(contents()).toEqual(before);
  } finally {
    holder.stdin.end();
    await holder.exited;
  }
  expect((await gbrain('get', 'inbox/first', '--json')).exitCode).toBe(0);
  expect((await gbrain('get', 'inbox/second', '--json')).exitCode).not.toBe(0);
}, 300_000);
