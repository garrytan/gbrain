/**
 * A mounts registry that cannot be read is said once, instead of silently routing a mount's folder to the host brain.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with a hand-edited mounts.json that no longer parses, a command run inside a mount's folder (no
 *    `.gbrain-mount` dotfile, the path-prefix tier) prints a warning naming the registry problem and that the host
 *    brain is used; resolution still falls through to the host, as test/brain-resolver.test.ts pins. With a valid
 *    registry there is no warning.
 * 2. Fails when: resolveBrainId swallows the loader error with no word, so `gbrain put` from the mount's folder exits
 *    0 having written the team's page into the host brain.
 * 3. Existing coverage: test/brain-resolver.test.ts checks the fall-through (no crash) only.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME and a PGLite mount.
 */
import { describe, expect, test as testRaw } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite cold start + initSchema in the subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const REPO_ROOT = join(import.meta.dir, '..');

async function runCli(args: string[], home: string, cwd: string, stdin?: string) {
  const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home },
    cwd, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

describe('an unreadable mounts registry', () => {
  test('a command inside a mount folder says the registry is broken and the host brain is used', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-mounts-unreadable-'));
    const home = join(root, 'home'); const team = join(root, 'team');
    mkdirSync(home); mkdirSync(team);
    try {
      expect((await runCli(['init', '--pglite', '--no-embedding'], home, home)).exitCode).toBe(0);
      expect((await runCli(['mounts', 'add', 'team', '--path', team, '--db-path', join(team, 'team.pglite')], home, home)).exitCode).toBe(0);

      // Control: with a valid registry the mount's folder routes to the mount, with no warning.
      const before = await runCli(['stats'], home, team);
      expect(before.stderr).not.toContain('mounts registry could not be read');

      const registry = join(home, '.gbrain', 'mounts.json');
      writeFileSync(registry, readFileSync(registry, 'utf8').replace('"enabled": true', '"enabled": true,'));
      const put = await runCli(['put', 'notes/team-retro', '--content-origin', 'user_said'], home, team,
        '---\ntitle: Team retro\n---\nShared retro.\n');
      expect(put.exitCode, put.stderr).toBe(0);
      expect(put.stderr).toContain('the mounts registry could not be read (Malformed mounts.json');
      expect(put.stderr).toContain("commands run inside a mount's folder use the host brain");
      expect(put.stderr.split('mounts registry could not be read').length - 1).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
