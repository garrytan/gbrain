/**
 * Opens text in an editor so that it is only ever in memory. A process of its own makes the folder, runs the editor and
 * takes both down again, however the edit ends: when the editor closes, when either process is asked to stop, and when the
 * command that started it is killed, which it sees because their pipe closes. It first ends the editor and everything that
 * the editor started, waits until they are gone, and then deletes the folder.
 *
 * It stops only what the editor started and deletes only what gbrain and the editor made. Anything else is named.
 *
 * When this process is killed, nothing can delete the folder safely any more. The command that started it ends the editor
 * and names the folder, and so does every later command.
 */
import { spawn, spawnSync, type ChildProcess } from '../spawn.ts';
import { closeSync, constants, createReadStream, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { registerSignalOwner } from '../process-cleanup.ts';
import { systemCall } from './libc.ts';
import { EDITOR_HOME, EDITOR_TEMP, makeMemoryFolder, usersOf, type Removed } from './memory-folder.ts';
import { whileEditing } from './stop.ts';

/** The word that makes a `gbrain custody` process the one beside the editor. */
export const BESIDE_EDITOR = '--beside-editor';
interface Start { argv: string[]; name: string; rescue: boolean; text_b64: string }
export interface Edited {
  /** `failed`: the editor ended with an error. `stopped`: the edit was ended from outside. `unsafe`: it was never opened. */
  end: 'closed' | 'failed' | 'stopped' | 'unsafe';
  text: Buffer | null;
  why: 'no_memory_folder' | 'no_supervisor' | 'not_readable' | null;
  /** What is still there. `kept`: files in the folder that neither gbrain nor the editor made. */
  left: { folder: string | null; processes: number[]; kept?: string[] };
}
type Answer = Omit<Edited, 'text'> & { text_b64: string | null };

const MAC = process.platform === 'darwin';
const alive = (id: number): boolean => { try { process.kill(id, 0); return true; } catch { return false; } }; // silent-read-ok: no such process, or not ours
const kill = (id: number): void => { try { process.kill(id, 'SIGKILL'); } catch { /* silent-read-ok: it is gone already */ } };

interface Seen { id: number; parent: number; since: string }
/** Every process, without those that only wait to be taken off the list. */
function processes(): Seen[] {
  const list = MAC ? spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,stat=,lstart='], { encoding: 'utf8' }) : null;
  if (list) return list.stdout.split('\n').flatMap(line => { const [, id, parent, state, since] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line) ?? []; return id && Number(id) !== list.pid && !state!.startsWith('Z') ? [{ id: Number(id), parent: Number(parent), since: since! }] : []; });
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1'), rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return rest[0] === 'Z' || rest[0] === 'X' ? [] : [{ id: Number(name), parent: Number(rest[1]), since: rest[19]! }];
    } catch { return []; } // silent-read-ok: it ended meanwhile
  });
}
const keyOf = ({ id, since }: Seen): string => `${id} ${since}`;
/** What this process started, and what those started. On Linux orphans come back to it. macOS has nothing like that, so it remembers everything that it saw. `from: null` counts only those that are known already and what they started. */
function mine(known: Set<string>, from: number | null = process.pid): Seen[] {
  const all = processes(), found = new Set<number>(from === null ? [] : [from]);
  for (let size = -1; size !== found.size;) { size = found.size; for (const item of all) if (found.has(item.parent) || known.has(keyOf(item))) found.add(item.id); }
  const list = all.filter(item => item.id !== process.pid && found.has(item.id));
  for (const item of list) known.add(keyOf(item));
  return list;
}

/** On Linux a process shows the environment that it was started with, and only an editor of gbrain's has this folder as its home. */
const startedFor = (folder: string): number[] => MAC ? [] : processes().map(item => item.id).filter(id => { try { return readFileSync(`/proc/${id}/environ`, 'latin1').split('\0').includes(`HOME=${homeIn(folder)}`); } catch { return false; } }); // silent-read-ok: gone meanwhile, or of another user

const coreLimit = (bytes: bigint): boolean => systemCall('setrlimit', ['i32', 'ptr'])?.(4, new Uint8Array(new BigUint64Array([bytes, bytes]).buffer)).result === 0;
const handsCoreOn = (): boolean => { try { return !MAC && readFileSync('/proc/sys/kernel/core_pattern', 'latin1').startsWith('|'); } catch { return true; } }; // silent-read-ok: then it counts as if a program got them
/** No core dump, because it would hold the text. A limit of 1 byte also stops systems that hand it to a program. Where the limit is fixed at 0 already, that only does when no program gets them. */
const noCoreDumps = (): boolean => coreLimit(1n) || coreLimit(0n) && !handsCoreOn();
const adoptOrphans = (): boolean => MAC || systemCall('prctl', ['i32', 'u64', 'u64', 'u64', 'u64'])?.(36, 1, 0, 0, 0).result === 0;

const terminal = (...args: string[]): string => spawnSync('stty', args, { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).stdout?.trim() ?? '';
/** An editor that was ended leaves the terminal as it had set it. */
function giveTerminalBack(settings: string): void {
  if (settings) terminal(settings);
  try { writeSync(2, '\x1b[?1049l\x1b[?2004l\x1b[?25h\x1b[0m\r\n'); } catch { /* silent-read-ok: the terminal is gone */ }
}
const homeIn = (folder: string): string => join(folder, EDITOR_HOME);
/** Only what an editor needs to draw, so that no setting of the owner reaches it. Temporary files go to memory too. */
const quietEnv = (folder: string, given: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(given).filter(([name]) => /^(?:PATH|TERM|COLORTERM|TERMINFO|TERMINFO_DIRS|LANG|LC_[A-Z]+)$/.test(name))),
  ...Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME'].map(name => [name, homeIn(folder)])),
  TMPDIR: join(folder, EDITOR_TEMP), XDG_RUNTIME_DIR: join(folder, EDITOR_TEMP), NVIM_LOG_FILE: '/dev/null', EMACS_INHIBIT_AUTOMATIC_NATIVE_COMPILATION: '1', SHELL: '/bin/false',
});
/** More than any credential takes as text. */
const MAX_TEXT_BYTES = 3 * 1024 * 1024;
/** What the editor saved, or null when that isn't one ordinary file of this user. */
function savedText(path: string): Buffer | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { const stat = fstatSync(fd); return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!() && stat.size <= MAX_TEXT_BYTES ? readFileSync(fd) : null; } finally { closeSync(fd); }
  } catch { return null; } // silent-read-ok: the answer says that it could not be read
}
const pause = (ms: number): Promise<void> => new Promise(resume => { setTimeout(resume, ms); });

/** The process beside the editor. It reads one line on handle 3 and answers in lines on handle 4. */
export async function runBesideEditor(env: NodeJS.ProcessEnv): Promise<number> {
  let stop = false, wake = (): void => {};
  const end = (): void => { stop = true; wake(); };
  // gbrain's own answer to a signal would end this process before it has cleaned up. Ctrl-C belongs to the editor.
  registerSignalOwner('gbrain custody edit', signal => { if (signal === 'SIGTERM' || signal === 'SIGHUP') end(); });
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, end);
  for (const signal of ['SIGINT', 'SIGQUIT', 'SIGPIPE'] as const) process.on(signal, () => {});
  const start = await new Promise<Start | null>(resolve => {
    let text = '';
    createReadStream('', { fd: 3, encoding: 'utf8' }).on('data', part => { text += part; const line = text.indexOf('\n'); if (line >= 0) resolve(JSON.parse(text.slice(0, line)) as Start); })
      .on('error', () => { resolve(null); end(); }).on('close', () => { resolve(null); end(); });
  });
  const tell = (line: object): void => { try { const bytes = Buffer.from(`${JSON.stringify(line)}\n`); for (let at = 0; at < bytes.length;) at += writeSync(4, bytes, at); } catch { /* silent-read-ok: the command that asked is gone */ } };
  const answer = (item: Partial<Answer> & Pick<Answer, 'end'>): number => { tell({ text_b64: null, why: null, left: { folder: null, processes: [] }, ...item }); return 0; };
  if (!start || stop) return answer({ end: 'stopped' });
  if (!noCoreDumps() || !adoptOrphans()) return answer({ end: 'unsafe', why: 'no_supervisor' });
  const folder = makeMemoryFolder();
  if (!folder) return answer({ end: 'unsafe', why: 'no_memory_folder' });
  tell({ folder: folder.root });
  const settings = terminal('-g'), known = new Set<string>(), file = join(folder.path, start.name);
  let editor: ChildProcess | null = null, code: number | null = null, result: Pick<Answer, 'end' | 'text_b64' | 'why'> = { end: 'stopped', text_b64: null, why: null };
  try {
    try { writeFileSync(homeIn(folder.path), '', { mode: 0o400, flag: 'wx' }); mkdirSync(join(folder.path, EDITOR_TEMP), { mode: 0o700 }); writeFileSync(file, Buffer.from(start.text_b64, 'base64'), { mode: 0o600, flag: 'wx' }); }
    catch { result = { end: 'unsafe', text_b64: null, why: 'no_memory_folder' }; } // silent-read-ok: it is said in the answer
    if (!stop && result.end !== 'unsafe') {
      editor = spawn(start.argv[0]!, [...start.argv.slice(1), start.name], { cwd: folder.path, env: quietEnv(folder.path, env), stdio: ['inherit', 'inherit', 'inherit'] });
      const first = processes().find(item => item.id === editor!.pid);
      if (first) tell({ editor: keyOf(first) });
      const closed = new Promise<void>(resolve => { editor!.on('error', () => { code = 127; resolve(); }).on('exit', value => { code = value ?? 1; resolve(); }); });
      const watch = MAC ? setInterval(() => mine(known), 500) : null;
      await Promise.race([closed, new Promise<void>(resolve => { wake = resolve; if (stop) resolve(); })]);
      if (watch) clearInterval(watch);
    }
  } finally {
    for (let tries = 0; tries < 60; tries++) {
      const list = mine(known).map(item => item.id);
      // On macOS nothing of the editor may be on its way out while the disk is taken off.
      if (list.length === 0 && (!MAC || tries >= 20 || usersOf(folder.path).length === 0)) break;
      list.forEach(kill);
      await pause(50);
    }
  }
  if (editor) {
    if (code === null || code > 128 || stop) giveTerminalBack(settings);
    const text = savedText(file);
    result = { end: stop ? 'stopped' : code === 0 ? 'closed' : 'failed', text_b64: text?.toString('base64') ?? null, why: text ? null : 'not_readable' };
  }
  const processesLeft = [...new Set([...mine(known).map(item => item.id), ...(MAC ? usersOf(folder.path) : [])])], { gone, kept }: Removed = folder.remove(start);
  return answer({ ...result, left: { folder: gone ? null : folder.root, processes: processesLeft, ...(kept.length ? { kept } : {}) } });
}

/** Shows text in the editor and gives back what was saved. `self` starts this program again. */
export async function openInEditor(self: readonly string[], editor: { argv: readonly string[]; rescue: boolean }, name: string, text: Buffer): Promise<Edited> {
  const settings = terminal('-g');
  const child = spawn(self[0]!, [...self.slice(1), 'custody', BESIDE_EDITOR], { stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'] });
  const to = child.stdio[3] as NodeJS.WritableStream & { destroy(): void }, from = child.stdio[4] as NodeJS.ReadableStream;
  let said = '';
  const lines = (): Array<Partial<Answer> & { folder?: string; editor?: string }> => said.split('\n').filter(line => line.endsWith('}')).map(line => JSON.parse(line) as Partial<Answer>);
  to.on('error', () => {}); // It is gone, and its end says so.
  const done = await whileEditing(() => { child.kill('SIGTERM'); }, async () => {
    const closed = new Promise<void>(resolve => { child.on('error', () => resolve()).on('close', () => resolve()); });
    from.setEncoding('utf8'); from.on('data', part => { said += String(part); });
    to.write(`${JSON.stringify({ argv: [...editor.argv], name, rescue: editor.rescue, text_b64: text.toString('base64') } satisfies Start)}\n`);
    await closed;
    to.destroy();
    return lines().find((line): line is Answer => line.end !== undefined);
  });
  if (done) { const { text_b64, ...rest } = done; return { ...rest, text: text_b64 === null ? null : Buffer.from(text_b64, 'base64') }; }
  // It was killed. What it made can't be deleted safely by another process, but no editor may go on without it. A program that only uses the folder is named and left alone.
  const folder = lines().find(line => line.folder !== undefined)?.folder ?? null, known = new Set(lines().flatMap(line => line.editor ?? [])), inside = folder && MAC ? join(folder, 'disk') : folder;
  let processesLeft: number[] = [];
  if (folder) for (let tries = 0; tries < 60; tries++) {
    const list = [...new Set([...mine(known, null).map(item => item.id), ...startedFor(inside!)])];
    processesLeft = [...new Set([...list, ...usersOf(inside!)])].filter(alive);
    if (list.length === 0) break;
    list.forEach(kill);
    await pause(50);
  }
  giveTerminalBack(settings);
  return { end: folder ? 'stopped' : 'unsafe', text: null, why: folder ? null : 'no_supervisor', left: { folder, processes: processesLeft } };
}
