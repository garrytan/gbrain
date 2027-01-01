/**
 * The opt-in Rust engine of a config with `"engine": "rust-next"`. It is a program of its own that serves one brain on a private Unix
 * socket in the brain's folder. This is the client: it starts the program if none runs, and never decides who the caller is.
 */
import { existsSync, openSync, readFileSync, closeSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
import { isRustNext } from '../../core/rust-next/kind.ts';
import { opError } from '../../core/ops/contract.ts';
import { configuredEngine, engineProgram, laterEngine } from '../../core/rust-next/program.ts';
import { parseSemver, semverGt } from '../../core/semver.ts';
import { spawn } from '../../core/spawn.ts';
import { VERSION } from '../../version.ts';

/** Unix limits a socket's path: 104 bytes on macOS, 108 on Linux. */
const SOCKET_PATH_MOST = 103;
/** Less than the minute that many MCP clients wait, so an agent is told rather than left. The engine goes on starting without us. */
export const START_MS = 50_000;
/** What the program exits with when another one has the brain. */
const BRAIN_IN_USE = 75;
/** And when the disk is too full to open the brain. Its log is on that disk, so the reason may not be in there. */
const DISK_FULL = 74;
/** And when a later release may have written what it can't read. */
const BRAIN_NEWER = 76;
/** In the folder of a brain that was left with `gbrain engine back`. With `given_up` in it, that was without what was saved there. The engine of 0.60.897.0 knows this file too. */
export const LEFT = 'moved-back.json';
/** An engine that is stopping, or was just started, has this long to let go of the brain or to answer. */
const IN_USE_MS = 30_000;
/** An engine started by one command stays this long for the next, and long enough to push what that one saved: it does so once a minute. */
const IDLE_SECONDS = 90;

/** `bin` is the program that somebody chose. Without one it is the one of this release. */
export interface RustNextConfig { dir: string; bin: string | null }

export function rustNextConfig(config: GBrainConfig): RustNextConfig {
  const dir = config.database_path;
  if (!dir || !isAbsolute(dir)) throw opError('config_error', 'A rust-next brain needs an absolute database_path.', 'Set database_path in config.json to the brain\'s folder.');
  if (Buffer.byteLength(join(dir, 'engine.sock')) > SOCKET_PATH_MOST) throw opError('config_error', `The brain's folder has too long a path for a socket (${SOCKET_PATH_MOST} bytes with /engine.sock).`, 'Move the brain to a folder with a shorter path.');
  return { dir, bin: configuredEngine(config) };
}

/** After an upgrade the engine of the release before may still run, for a server that wasn't restarted. The newer one takes over. */
async function isOlder(socket: Socket): Promise<boolean> {
  const said = await exchange(socket, { op: 'version' }).catch(() => ({}));
  const [its, ours] = [parseSemver(String((said as { engine?: { release?: unknown } }).engine?.release ?? '')), parseSemver(VERSION)];
  return !!its && !!ours && semverGt(ours, its);
}

function connectOnce(dir: string): Promise<Socket | null> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: join(dir, 'engine.sock') });
    socket.once('connect', () => { socket.removeAllListeners('error'); resolve(socket); });
    socket.once('error', (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? resolve(null) : reject(e)));
  });
}

/** Stops the engine that has this brain open, if there is one. It needs no program for that. */
export async function stopEngine(dir: string): Promise<void> {
  for (const began = Date.now(); ;) {
    const running = await connectOnce(dir);
    if (!running) return;
    const left = began + IN_USE_MS - Date.now();
    if (left <= 0) { running.destroy(); throw new Error('its engine doesn\'t stop'); }
    const late = setTimeout(() => running.destroy(), left);
    await exchange(running, { op: 'stop' }).catch(() => undefined);
    clearTimeout(late);
    running.destroy();
    await new Promise(r => setTimeout(r, 50));
  }
}

/** What the program said last, if it is one of its own errors. */
function lastError(log: string): { code?: string; message?: string } | null {
  try {
    const last = readFileSync(log, 'utf8').trimEnd().split('\n').at(-1) ?? '';
    return (JSON.parse(last) as { error?: { code?: string; message?: string } }).error ?? null;
  // silent-read-ok: a program that wrote no error of its own is named with the log's path instead.
  } catch { return null; }
}

/** A restart helps only whoever began before config.json named the other brain. */
function whatNow(dir: string): string {
  const now = loadConfigFileOnly();
  if (!isRustNext(now) || now?.database_path !== dir) return 'Restart this gbrain serve, or the agent that has it open. Then it uses the brain that config.json names, and you can save this again.';
  return (JSON.parse(readFileSync(join(dir, LEFT), 'utf8')) as { given_up?: boolean }).given_up
    ? `config.json still names it. If gbrain engine back --discard stopped before its end, run it again. Otherwise write the brain that is in use there, or delete ${join(dir, LEFT)} to open this one again. What was saved in the other brain since isn't in it.`
    : 'config.json still names this brain. If gbrain engine back stopped before its end, run it again: it finishes, and nothing saved is lost. Then restart every gbrain serve and agent, and save this again. If it ended, this config.json is an older copy: write the brain that is in use there. Don\'t run it again if that brain was moved again since, because it would be brought back.';
}

export function refuseIfLeft(dir: string): void {
  if (existsSync(join(dir, LEFT))) throw opError('config_error', 'This brain isn\'t in use any more, so nothing is read or saved in it: somebody went back to the one it was copied from.', whatNow(dir));
}

export const stillStarting = () => opError('rust_engine_starting', 'The rust-next engine is still getting this brain ready, or another gbrain-engine command is working on it. Nothing was read or saved.', 'Wait a minute, then ask the same again. Leave the brain\'s folder and the engine alone meanwhile.');

async function connect(config: RustNextConfig, startMs = START_MS): Promise<Socket> {
  const socket = await connected(config, startMs);
  await Promise.all([...keepers].map(k => k.again(config.dir)));
  return socket;
}

async function connected(config: RustNextConfig, startMs: number): Promise<Socket> {
  const running = await connectOnce(config.dir);
  if (running && (config.bin || !await isOlder(running))) return running;
  if (!existsSync(config.dir)) throw opError('config_error', `There is no rust-next brain in ${config.dir}.`, 'Create one with `gbrain-engine create`.');
  let bin: string;
  try {
    bin = config.bin ?? await engineProgram(null);
  } catch (e) {
    if (running) return running;
    throw e;
  }
  if (running) await exchange(running, { op: 'stop' }).catch(() => undefined).finally(() => running.destroy());
  const log = join(config.dir, 'engine.log');
  let ended: number | null = null;
  const start = () => {
    ended = null;
    const file = openSync(log, 'w', 0o600);
    const child = spawn(bin, ['serve', config.dir, '--idle-seconds', String(IDLE_SECONDS)], { detached: true, stdio: ['ignore', 'ignore', file] });
    closeSync(file);
    child.unref();
    child.once('exit', code => { ended = code ?? 1; });
    child.once('error', () => { ended = 1; });
  };
  const began = Date.now();
  start();
  while (Date.now() - began < startMs) {
    const socket = await connectOnce(config.dir);
    if (socket) return socket;
    if (ended !== null) {
      const later = ended === BRAIN_NEWER && !config.bin ? laterEngine() : null;
      if (later && later !== bin) {
        bin = later;
        start();
        continue;
      }
      // Only one engine can have the brain: another command may have started one just now, or the last one is still stopping. 0 is one
      // that was told to stop. The log can't tell: they all write to it.
      if ((ended !== BRAIN_IN_USE && ended !== 0) || Date.now() - began > Math.min(IN_USE_MS, startMs)) break;
      await new Promise(r => setTimeout(r, 100));
      start();
    }
    await new Promise(r => setTimeout(r, 10));
  }
  if (ended === DISK_FULL) throw opError('config_error', 'The disk with the rust-next brain is full, so it can\'t be opened. What was saved is safe.', 'Make room on that disk, then try again.');
  // What the log says can be from the engine of another agent.
  refuseIfLeft(config.dir);
  if (ended === null || ended === BRAIN_IN_USE) throw stillStarting();
  const said = lastError(log);
  if (ended === BRAIN_NEWER) throw opError('config_error', `The rust-next engine can't read this brain: ${said?.message ?? 'a later gbrain wrote it, or a file in its folder is damaged. Nothing was changed'}.`, config.bin ? `If a later gbrain used it, use the program of that release or a later one, not ${config.bin}.` : 'If a later gbrain used it, update gbrain to that release or a later one.');
  throw opError('config_error', `The rust-next engine didn't start${said?.message ? `: ${said.message}` : '.'}`, `Read ${log}, and check that ${bin} is a gbrain-engine program of this release.`);
}

function exchange(socket: Socket, request: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const ended = (e?: Error) => reject(e ?? new Error('the engine closed the connection'));
    socket.on('data', (part: Buffer) => {
      parts.push(part);
      if (part.at(-1) !== 10) return;
      socket.removeAllListeners();
      socket.on('error', () => {});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (e) { reject(e as Error); }
    });
    socket.once('error', ended);
    socket.once('close', () => ended());
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

/** Why a folder can't be followed, or its readers can't change, and what to do instead. */
const FOLDER: Record<string, string> = {
  source_exists: 'Choose another name. To push its commits or keep them here, stop the engine with `gbrain-engine stop <dir>` and set `push` in its sources.json to `usual` or `never`.',
  repository_shared: 'Put the pages into a repository of their own, and add that one.', push_differs: 'Add it with --push if the other one is pushed, and without it if the other one isn\'t.',
  same_source_twice: 'Choose another name.', overlapping_path: 'Name a folder that is outside of the others.',
  older_copy: 'Use `git pull` there from the lost folder or its remote, then ask the same again. If the newer commits are nowhere, copy what you need with `gbrain get` first: with --older-copy the brain goes on from this folder, and the pages and changes it lacks go from the brain.',
  limited_source: 'Nothing was changed.', no_sources: 'Make a brain with `gbrain-engine create <dir> --columns <...> --sources <file>`, or move your brain with `gbrain-engine copy`.',
  git: 'Correct that in the folder, then ask the same again.',
};

/** Why there is no backup, and what to do. */
const BACKUP: Record<string, string> = {
  no_room_for_a_backup: 'Make room on that disk, or choose a folder on another one with `gbrain config set backup.folder <folder>`.', not_a_backup_folder: 'Choose another with `gbrain config set backup.folder <folder>`.',
  backups_of_another_brain: 'Choose another with `gbrain config set backup.folder <folder>`.', folder_in_the_brain: 'Choose one outside of it with `gbrain config set backup.folder <folder>`.',
  backup_running: 'Wait until it\'s done.', backup_newer: 'Run `gbrain upgrade`, or choose another folder.', odd_name: 'Then ask the same again.',
};

function checked(reply: Record<string, unknown>): Record<string, unknown> {
  const error = reply.error as { code: string; message: string } | undefined;
  if (error?.code === 'no_such_column') throw opError('config_error', `The brain has no place for this model's embeddings: ${error.message}`, 'Set embedding_model and embedding_dimensions in config.json to the ones the brain was made with.');
  if (error?.code === 'unknown_source') throw opError('unknown_source', error.message, 'Correct source_id, or GBRAIN_SOURCE or .gbrain-source if one of them names it. Without them every source you can read is asked.');
  if (error?.code === 'source_not_found') throw opError('unknown_source', `${error.message}.`, '`gbrain sources list` shows the sources.', { reason: error.code });
  if (error && FOLDER[error.code]) throw opError('invalid_params', `${error.message}.`, FOLDER[error.code]!, { reason: error.code });
  if (error && BACKUP[error.code]) throw opError('config_error', `${error.message}.`, BACKUP[error.code]!, { reason: error.code });
  if (error?.code === 'changed_meanwhile') throw opError('internal_error', error.message, 'Ask again.', { reason: error.code, retryable: true });
  if (error) throw opError('internal_error', `The rust-next engine refused the request: ${error.message}`, 'Check that gbrain and gbrain-engine are of the same release.', { reason: error.code });
  return reply;
}

/** One request on a connection of its own, asked again if the engine stopped before it answered. A save has an id, by which the engine knows it. */
export async function ask(config: RustNextConfig, request: { op: 'query' | 'recall' | 'links' | 'knows' | 'do' | 'sources' | 'add_source' | 'change_source' | 'filled' | 'purged' | 'sync' | 'status' | 'version' | 'backup' } & Record<string, unknown>): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    // After the first attempt nobody knows any more whether the engine did it.
    const socket = await connect(config).catch(e => { throw attempt === 0 ? e : opError('internal_error', (e as Error).message, (e as { suggestion?: string }).suggestion ?? ''); });
    try {
      return checked(await exchange(socket, request));
    } catch (e) {
      if (attempt === 1 || (e as { contractVersion?: number }).contractVersion === 1) throw e;
    } finally { socket.destroy(); }
  }
}

/**
 * A connection that keeps the engine running, for as long as something here works with the brain. The engine holds the brain in memory meanwhile: about
 * 0.2 GB with 50,000 pages. If somebody stops the engine, it isn't started again for this, because its files are changed while it's off. Once another
 * request or command has started it, `again` keeps that one.
 */
class Keeper {
  private socket: Socket | null = null;
  constructor(private readonly dir: string) {}
  async again(dir = this.dir): Promise<void> {
    if (dir !== this.dir || this.socket && !this.socket.destroyed) return;
    const socket = await connectOnce(dir).catch(() => null);
    socket?.on('error', () => {}).resume();
    if (this.socket && !this.socket.destroyed) socket?.destroy(); else this.socket = socket;
  }
  letGo(): void { this.socket?.destroy(); this.socket = null; }
}
const keepers = new Set<Keeper>();
/** One that doesn't start the engine. Whoever has it calls `again` after each command that could have. */
export const keeper = (config: RustNextConfig) => new Keeper(config.dir);

/** Starts the engine and keeps it running until the function it gives is called. */
export async function hold(config: RustNextConfig, startMs?: number): Promise<() => void> {
  const kept = keeper(config);
  keepers.add(kept);
  const letGo = () => { keepers.delete(kept); kept.letGo(); };
  // `connect` keeps it before this one goes.
  try { (await connect(config, startMs)).destroy(); } catch (e) { letGo(); throw e; }
  return letGo;
}

/** Several requests on one connection, one after the other. The engine lets go of what it holds for it when it closes. */
export interface Conversation { ask: (request: { op: 'left' | 'unembedded' | 'embedded' } & Record<string, unknown>) => Promise<Record<string, unknown>>; close: () => void }
export async function converse(config: RustNextConfig): Promise<Conversation> {
  const socket = await connect(config);
  return { ask: async request => checked(await exchange(socket, request)), close: () => socket.destroy() };
}
