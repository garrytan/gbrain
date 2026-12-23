import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { suppressConnectRootRefresh } from '../../src/core/persistence/filesystem-guard.ts';
import { launchTty } from './tty-harness.ts';

/** A fresh in-memory brain, or the one at `databasePath` opened without refreshing roots or migrating. The caller disconnects it. */
export async function movedBrainEngine(databasePath?: string): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  if (databasePath) suppressConnectRootRefresh(engine);
  await engine.connect(databasePath ? { engine: 'pglite', database_path: databasePath } : {});
  if (!databasePath) await engine.initSchema();
  return engine;
}

const CLI = join(import.meta.dir, '../../src/cli.ts');
const PRELOAD = join(import.meta.dir, 'fault-cli-preload.ts');
const CLEARED = ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_ACCEPT_PENDING', 'GBRAIN_WRITE_WAIT_MS', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'GEMINI_API_KEY'];
function machineEnv(home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, GBRAIN_HOME: home, HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0' };
  for (const name of CLEARED) delete env[name];
  return env;
}

interface Fault { point: string; signal: 'SIGSTOP' | 'SIGKILL'; nth?: number }
/** Starts the real CLI on the machine whose gbrain home is `home`, with no terminal; `fault` signals it at a crash seam, and `reached` then resolves. */
export function startMachineCli(home: string, args: string[], stdin?: string, fault?: Fault) {
  const file = join(home, `fault-${randomUUID()}`);
  const env = { ...machineEnv(home), ...(fault ? { GBRAIN_TEST_FAULT: `${fault.point}=${fault.signal}=${fault.nth ?? 1}`, GBRAIN_TEST_FAULT_FILE: file } : {}) };
  const child = Bun.spawn([process.execPath, ...(fault ? ['--preload', PRELOAD] : []), CLI, ...args],
    { cwd: home, env, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 150_000);
  const done = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(([stdout, stderr, code]) => ({ stdout, stderr, code })).finally(() => clearTimeout(watchdog));
  const reached = async () => { while (!existsSync(file)) { if (child.exitCode !== null) throw new Error(`exited before ${fault?.point}: ${JSON.stringify(await done)}`); await Bun.sleep(50); } };
  return { child, done, reached };
}
export const machineCli = (home: string, args: string[], stdin?: string) => startMachineCli(home, args, stdin).done;
export async function machineOk(home: string, args: string[], stdin?: string): Promise<any> {
  const run = await machineCli(home, args, stdin);
  expect({ args, code: run.code, stderr: run.code ? run.stderr + run.stdout : '' }).toEqual({ args, code: 0, stderr: '' });
  try { return JSON.parse(run.stdout); } catch { return run.stdout; }
}

/** Runs a printed command at a real pseudo-terminal and types `answer` once it asks; `fault` signals it at a crash seam. */
export async function atTerminal(home: string, command: string, answer: string, extra: Record<string, string> = {}, fault?: Fault): Promise<{ screen: string; code: number | null }> {
  const env = { ...extra, ...(fault ? { GBRAIN_TEST_FAULT: `${fault.point}=${fault.signal}=${fault.nth ?? 1}`, GBRAIN_TEST_FAULT_FILE: join(home, `fault-${randomUUID()}`) } : {}) };
  const session = launchTty([process.execPath, ...(fault ? ['--preload', PRELOAD] : []), CLI, ...command.split(' ').slice(1)], { cwd: home, cols: 400, rows: 50, timeoutMs: 90_000, dropEnv: CLEARED,
    env: { GBRAIN_HOME: home, HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', ...env } });
  try {
    await session.waitFor(/to confirm \(/, { timeoutMs: 60_000 }).then(() => session.send(`${answer}\r`), error => { if (!session.exited()) throw error; });
    const code = await session.waitForExit(90_000);
    return { screen: session.visible(), code };
  } finally { await session.close(); }
}
/** Applies a printed retirement command as the brain's owner would: at a terminal, typing the old machine's id. */
export async function confirmRetirement(home: string, command: string, oldHost: string): Promise<string> {
  const run = await atTerminal(home, command, oldHost.slice(0, 8));
  expect({ command, code: run.code, screen: run.code ? run.screen : '' }).toEqual({ command, code: 0, screen: '' });
  return run.screen;
}

/** Makes `<home>/brain` a Git checkout with one commit pushed to the bare `<home>/remote.git`, which a copy of the home takes along. */
export function gitCheckout(home: string) {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, HOME: home } });
  git(home, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  const checkout = join(home, 'brain');
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, 'README.md'), 'Example brain.\n');
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'config', 'user.name', 'Example'); git(checkout, 'config', 'user.email', 'example@example.com');
  git(checkout, 'remote', 'add', 'origin', '../remote.git');
  git(checkout, 'add', 'README.md'); git(checkout, 'commit', '-q', '-m', 'First'); git(checkout, 'push', '-q', '-u', 'origin', 'main');
}

const COMPARED = ['.gbrain', 'brain', 'remote.git'];
/**
 * Every file of a machine by content: the checkout with its Git history, the remote, and the config, identity and owner records.
 * The log of closed connections (`audit`) and the lookup cache change on every run; the PGLite database is `databaseState`'s.
 */
export function machineFiles(home: string, at = home): Record<string, string> {
  return Object.assign({}, ...readdirSync(at, { withFileTypes: true }).filter(entry => at !== home || COMPARED.includes(entry.name))
    .filter(entry => at !== join(home, '.gbrain') || !['audit', 'cache'].includes(entry.name)).map(entry => {
      const path = join(at, entry.name);
      return entry.isDirectory() ? { [relative(home, path)]: 'folder', ...machineFiles(home, path) }
        : { [relative(home, path)]: createHash('sha256').update(readFileSync(path)).digest('hex') };
    }));
}

/** Every row of every table, and the columns, functions and triggers a migration would change. */
export async function databaseState(engine: BrainEngine): Promise<Record<string, unknown>> {
  const state: Record<string, unknown> = {
    columns: await engine.executeRaw("SELECT table_name, column_name, data_type, column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY 1, 2"),
    functions: await engine.executeRaw("SELECT proname::text AS name, md5(prosrc) AS body FROM pg_proc WHERE pronamespace='public'::regnamespace ORDER BY 1, 2"),
    triggers: await engine.executeRaw("SELECT tgrelid::regclass::text AS on_table, tgname::text AS name, tgenabled::text AS enabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2"),
  };
  for (const { name } of await engine.executeRaw<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1"))
    state[`rows of ${name}`] = (await engine.executeRaw<{ row: string }>(`SELECT t::text AS row FROM "${name}" t ORDER BY 1`)).map(({ row }) => row.length > 400 ? createHash('sha256').update(row).digest('hex') : row);
  return state;
}

/** Undoes migration 361 (the retired-owner fence), as a brain from the release before has it. */
export async function beforeFence(engine: BrainEngine) {
  await engine.executeRaw('DROP FUNCTION gbrain_guard_retired_owner() CASCADE');
  await engine.executeRaw('DROP FUNCTION IF EXISTS gbrain_refuse_older_writer() CASCADE');
  await engine.executeRaw('ALTER TABLE persistence_brain DROP COLUMN retired_hosts');
  await engine.setConfig('version', '360');
}

/** Every way to run the printed command without the person's word: each is refused, and `state` stays exactly as it was. */
export async function expectNothingBeforeConfirmation(home: string, command: string, oldHost: string, state: () => Promise<Record<string, Record<string, unknown>>>) {
  const args = command.split(' ').slice(1), id = oldHost.slice(0, 8), before = await state();
  const attempts: Record<string, () => Promise<{ code: number | null }>> = {
    'the preview': async () => ({ code: (await machineCli(home, [...args.slice(0, args.indexOf('--admin-intent')), '--dry-run', '--json'])).code || 3 }),
    'no terminal': () => machineCli(home, [...args, '--json']),
    'the id through a pipe': () => machineCli(home, [...args, '--json'], `${id}\n`),
    'an agent at a terminal': () => atTerminal(home, command, id, { CLAUDECODE: '1' }),
    'another answer at a terminal': () => atTerminal(home, command, 'yes'),
    'Ctrl-C at the prompt': async () => ({ code: (await atTerminal(home, command, '\x03')).code ? 3 : 0 }),
    '--yes': async () => ({ code: (await machineCli(home, [...args, '--yes'], `${id}\n`)).code ? 3 : 0 }),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    const { code } = await attempt();
    const after = await state();
    const changed = Object.keys(before).flatMap(part => [...new Set([...Object.keys(before[part]), ...Object.keys(after[part])])]
      .filter(key => !Bun.deepEquals(before[part][key], after[part][key])).map(key => ({ part, key, before: before[part][key], after: after[part][key] })));
    expect({ name, code, changed }).toEqual({ name, code: 3, changed: [] });
  }
}

/** `gbrain doctor --json` on a machine: its checks by name, whatever the exit code. */
export async function doctorChecks(home: string): Promise<Record<string, { status: string; message: string; details?: any; fix?: { argv?: string[] } }>> {
  const run = await machineCli(home, ['doctor', '--json']);
  return Object.fromEntries(JSON.parse(run.stdout).checks.map((check: { name: string }) => [check.name, check]));
}
