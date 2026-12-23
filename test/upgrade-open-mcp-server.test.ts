/**
 * `gbrain upgrade` while an agent harness has its gbrain MCP server open on a local (PGLite) brain (#13642).
 *
 * 1. Protects: with --stop-mcp the server is stopped before the migrations, so they run and the one-time notices appear;
 *    when the migrations cannot run, the summary says so and the exit code is not 0.
 *    A clone finishing an earlier upgrade does the same. A server whose brain home cannot be read is not this brain's to stop.
 * 2. Fails when: the server still holds the brain during post-upgrade, a failed migration reads as "complete", or a server
 *    of an unknown brain is stopped before the migrations.
 * 3. Real seams: a real `gbrain serve` on a real PGLite brain, the real post-upgrade; only the install step and the
 *    restart of the (already current) build are stand-ins.
 */
import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  writeFileSync(join(pkg, 'src', 'cli.ts'), `const { runUpgrade } = await import(${JSON.stringify(join(REPO, 'src/commands/upgrade.ts'))});\nconst { currentExitCode, _resetCliExitVerdictForTests } = await import(${JSON.stringify(join(REPO, 'src/core/cli-force-exit.ts'))});\n_resetCliExitVerdictForTests();\nawait runUpgrade(process.argv.slice(2));\nprocess.exit(currentExitCode());\n`);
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
  expect([proc.exitCode, proc.signalCode]).toEqual([null, null]);
  return proc;
}

/** A process `ps` shows as this install's gbrain MCP server, with no HOME or GBRAIN_HOME to say which brain it serves. Only this fixture's `ps` shows it so. */
function unknownServer(fx: ReturnType<typeof fixture>) {
  const proc = Bun.spawn(['/bin/sleep', '600'], { env: {}, stdio: ['ignore', 'ignore', 'ignore'] });
  servers.push(proc);
  writeFileSync(join(fx.home, 'bin', 'ps'), `#!/bin/sh\n'${Bun.which('ps')}' "$@" | sed -E 's#^( *${proc.pid} .* )/bin/sleep 600#\\1${process.execPath} --no-env-file ${CLI} serve#'\n`, { mode: 0o755 });
  return proc;
}

/** The package as a clone at NEWER whose earlier upgrade did not finish, on a stable channel with nothing newer. */
function makeUnfinishedClone(fx: ReturnType<typeof fixture>) {
  const clone = join(fx.home, 'clone'), cli = join(clone, 'src', 'cli.ts'), commit = 'a'.repeat(40);
  mkdirSync(join(clone, 'src'), { recursive: true });
  writeFileSync(join(clone, 'package.json'), JSON.stringify({ name: 'gbrain', version: NEWER }));
  writeFileSync(cli, `const args = process.argv.slice(2);
if (args[0] === '--version') console.log('gbrain ${NEWER}');
else if (args[0] === 'post-upgrade') process.exit(Bun.spawnSync([process.execPath, '--no-env-file', ${JSON.stringify(CLI)}, ...args], { stdio: ['ignore', 'inherit', 'inherit'] }).exitCode);
else if (args[0] === '--no-bun-floor-check') {
  globalThis.fetch = (async () => new Response(${JSON.stringify(JSON.stringify({ schema: 1, channel: 'stable', version: VERSION, commit, tree: 'f'.repeat(40), soak_run: 'https://github.com/garrytan/gbrain/actions/runs/123456', known_bad: [] }))})) as unknown as typeof fetch;
  const { runUpgrade } = await import(${JSON.stringify(join(REPO, 'src/commands/upgrade.ts'))});
  const { currentExitCode, _resetCliExitVerdictForTests } = await import(${JSON.stringify(join(REPO, 'src/core/cli-force-exit.ts'))});
  _resetCliExitVerdictForTests();
  await runUpgrade(args);
  process.exit(currentExitCode());
}
`);
  const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: clone, env: { PATH: '/usr/bin:/bin', HOME: fx.home, GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q'); git('remote', 'add', 'origin', 'https://github.com/garrytan/gbrain.git'); git('add', '-A'); expect(git('commit', '-qm', 'new').exitCode).toBe(0);
  writeFileSync(join(fx.home, 'bin', 'git'), `#!/bin/sh\n[ "$1" = ls-remote ] && { printf '${commit}\\trefs/tags/stable\\n${commit}\\trefs/tags/v${VERSION}\\n'; exit 0; }\nexec '${Bun.which('git')}' "$@"\n`, { mode: 0o755 });
  mkdirSync(join(fx.home, '.gbrain', 'clone-upgrades'));
  writeFileSync(join(fx.home, '.gbrain', 'clone-upgrades', `${createHash('sha256').update(realpathSync(clone)).digest('hex').slice(0, 16)}.json`), JSON.stringify({ repo_root: realpathSync(clone), from_version: VERSION, from_sha: 'b'.repeat(40) }));
  return (...args: string[]) => fx.run([cli, '--no-bun-floor-check', '--channel', 'stable', ...args]);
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
  expect([held.exitCode, held.signalCode]).toEqual([null, null]);

  const unknown = unknownServer(fx);
  const done = await fx.upgrade('--stop-mcp');
  expect([unknown.exitCode, unknown.signalCode]).toEqual([null, null]);
  expect(done.code, done.out).toBe(0);
  expect(await held.exited).toBeDefined();
  expect(done.out).not.toContain('apply-migrations failed');
  expect(done.out).toContain('Schema up to date.');
  expect(done.out).toContain('Migrations: complete');
  expect(done.out.indexOf('Before the migrations: stopped mcp')).toBeLessThan(done.out.indexOf('Schema up to date.'));
  expect(done.out).toContain('Reconnect gbrain in the harness');
}, 180_000);

test('a clone that finishes an earlier upgrade stops the open server before the migrations too', async () => {
  const fx = fixture();
  const init = await fx.run([CLI, 'init', '--pglite', '--no-embedding', '--json']);
  expect(init.code, init.out).toBe(0);
  const upgrade = makeUnfinishedClone(fx);

  const held = await openServer(fx);
  const failed = await upgrade('--no-restart');
  expect(failed.out).toContain('Migrations: failed');
  expect(failed.code, failed.out).toBe(1);
  expect([held.exitCode, held.signalCode]).toEqual([null, null]);

  const done = await upgrade('--stop-mcp');
  expect(done.code, done.out).toBe(0);
  expect(await held.exited).toBeDefined();
  expect(done.out).toContain('Finishing the upgrade of this clone');
  expect(done.out.indexOf('Before the migrations: stopped mcp')).toBeLessThan(done.out.indexOf('Schema up to date.'));
  expect(done.out).toContain('Migrations: complete');
  expect((await upgrade('--stop-mcp')).out).toContain("Already on the stable channel's release");
}, 180_000);
