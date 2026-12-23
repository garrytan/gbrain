/**
 * `gbrain upgrade` while an agent harness has its gbrain MCP server open on a local (PGLite) brain (#13642).
 *
 * 1. Protects: with --stop-mcp the server is stopped before the migrations, so they run and the one-time notices appear;
 *    when the migrations cannot run, the summary says so and the exit code is not 0.
 * 2. Fails when: the server still holds the brain during post-upgrade, or a failed migration reads as "complete".
 * 3. Real seams: a real `gbrain serve` on a real PGLite brain, the real post-upgrade; only the install step and the
 *    restart of the (already current) build are stand-ins.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { VERSION } from '../src/version.ts';

const REPO = resolve(import.meta.dir, '..');
const CLI = join(REPO, 'src', 'cli.ts');
const NEWER = VERSION.split('.').map((part, i) => (i === 2 ? String(Number(part) + 1) : part)).join('.');
const homes: string[] = [];
const servers: Array<{ kill: () => void }> = [];
afterAll(() => { for (const s of servers) s.kill(); for (const h of homes) rmSync(h, { recursive: true, force: true }); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-upgrade-mcp-'));
  homes.push(home);
  const bin = join(home, 'bin'), pkg = join(home, 'node_modules', 'gbrain');
  for (const d of [bin, join(pkg, 'src'), join(home, '.bun', 'install', 'global')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'gbrain', repository: { url: 'https://github.com/garrytan/gbrain' } }));
  writeFileSync(join(pkg, 'src', 'cli.ts'), `const { runUpgrade } = await import(${JSON.stringify(join(REPO, 'src/commands/upgrade.ts'))});\nconst { currentExitCode } = await import(${JSON.stringify(join(REPO, 'src/core/cli-force-exit.ts'))});\nawait runUpgrade(process.argv.slice(2));\nprocess.exit(currentExitCode());\n`);
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\ncase "$1" in\n  --version) echo 'gbrain ${NEWER}' ;;\n  post-upgrade) exec '${process.execPath}' --no-env-file '${CLI}' "$@" ;;\nesac\n`, { mode: 0o755 });
  const env = { HOME: home, GBRAIN_HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${bin}:/usr/bin:/bin`, GBRAIN_RELEASE_CHANNEL: 'alpha', GBRAIN_NO_AUTOPILOT_INSTALL: '1', GBRAIN_SKIP_REFERENCE_SWEEP: '1' };
  const run = async (argv: string[]) => {
    const proc = Bun.spawn([process.execPath, '--no-env-file', ...argv], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out + err };
  };
  return { home, env, run, upgrade: (...args: string[]) => run([join(pkg, 'src', 'cli.ts'), '--no-bun-floor-check', ...args]) };
}

/** What a harness does: start `gbrain serve`, say hello over stdio and keep it open. */
async function openServer(fx: ReturnType<typeof fixture>) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, 'serve'], { cwd: fx.home, env: fx.env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  servers.push(proc);
  proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example', version: '1' } } })}\n`);
  proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_stats', arguments: {} } })}\n`);
  await proc.stdin.flush();
  let seen = '';
  for await (const chunk of proc.stdout) { seen += new TextDecoder().decode(chunk); if (seen.includes('"id":2')) break; }
  expect(proc.exitCode).toBeNull();
  return proc;
}

test('with --stop-mcp the open server stops before the migrations, which then run; without it a migration that cannot run fails the upgrade', async () => {
  const fx = fixture();
  const init = await fx.run([CLI, 'init', '--pglite', '--no-embedding', '--json']);
  expect(init.code, init.out).toBe(0);

  const held = await openServer(fx);
  const failed = await fx.upgrade('--no-restart');
  expect(failed.out).toContain('apply-migrations failed');
  expect(failed.out).toContain('Migrations: failed');
  expect(failed.out).not.toContain('Migrations: complete');
  expect(failed.code, failed.out).toBe(1);
  expect(held.exitCode).toBeNull();

  const done = await fx.upgrade('--stop-mcp');
  expect(done.code, done.out).toBe(0);
  expect(await held.exited).toBeDefined();
  expect(done.out).not.toContain('apply-migrations failed');
  expect(done.out).toContain('Schema up to date.');
  expect(done.out).toContain('Migrations: complete');
  expect(done.out.indexOf('Before the migrations: stopped mcp')).toBeLessThan(done.out.indexOf('Schema up to date.'));
  expect(done.out).toContain('Reconnect gbrain in the harness');
}, 180_000);
