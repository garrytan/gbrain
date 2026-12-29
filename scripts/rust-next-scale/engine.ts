/** Starts, watches and asks a `gbrain-engine`, for the measurements in this folder. */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, openSync, closeSync, mkdirSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { DIMS, MEMBERS, OWNER, SOURCES } from './brain.ts';

export const ENGINE = resolve(process.env.GBRAIN_RUST_NEXT_BIN ?? join(import.meta.dir, '../../rust-next/stage1-integrated/target/release/gbrain-engine'));
export const MODEL = 'llama-server:made';
export const COLUMN = `llama_server_made_${DIMS}`;
/** Who saves where, for the engine's `load`. */
export const SETTINGS = [
  { PutSettings: { owner: OWNER } }, ...MEMBERS.map(id => ({ PutMember: { id, email: `${id}@example.com` } })),
  { PutSource: { id: 'default' } }, { PutSource: { id: 'team' } }, { PutSource: { id: 'archive' } }, { PutSource: { id: 'alice', owners: ['alice'] } }, { PutSource: { id: 'vault', private_to: 'owner' } },
];

export const seconds = (since: number) => Math.round((performance.now() - since) / 10) / 100;
/** In milliseconds: the middle one, and what 95 and 99 of 100 stay under. */
export function spread(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b), at = (q: number) => Math.round((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? NaN) * 10) / 10;
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}
export function sizeOf(path: string): number {
  if (!existsSync(path)) return 0;
  const s = statSync(path);
  return s.isDirectory() ? readdirSync(path).reduce((n, f) => { try { return n + sizeOf(join(path, f)); } catch { return n; } }, 0) : s.blocks * 512;
}
export const mb = (bytes: number) => Math.round(bytes / 1e6);

/** The most memory a program had, its own and with the files it has open, in MB. */
export function watch(pid: number) {
  let own = 0, whole = 0;
  const look = () => {
    try {
      const s = readFileSync(`/proc/${pid}/status`, 'utf8'), kb = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(s)?.[1] ?? 0);
      own = Math.max(own, kb('RssAnon')); whole = Math.max(whole, kb('VmHWM'));
    } catch { /* it has ended */ }
  };
  look();
  const timer = setInterval(look, 100);
  return { now: look, most: () => { look(); return { own_mb: Math.round(own / 1000), with_files_mb: Math.round(whole / 1000) }; }, end: () => clearInterval(timer) };
}

export type Reply = Record<string, any>;
/** One connection, one question at a time. */
export class Connection {
  private parts: Buffer[] = [];
  private waits: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private constructor(private readonly socket: Socket) {
    socket.on('data', (d: Buffer) => {
      this.parts.push(d);
      if (d.at(-1) !== 10) return;
      const w = this.waits, all = Buffer.concat(this.parts).toString();
      this.waits = null; this.parts = [];
      w?.resolve(JSON.parse(all));
    });
    const ended = () => { this.waits?.reject(new Error('the engine closed the connection')); this.waits = null; };
    socket.on('error', ended); socket.on('close', ended);
  }
  static open(dir: string): Promise<Connection> {
    return new Promise((ok, no) => {
      const s = createConnection({ path: join(dir, 'engine.sock') });
      s.once('error', no); s.once('connect', () => { s.off('error', no); ok(new Connection(s)); });
    });
  }
  ask(request: object): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.socket.destroyed) return reject(new Error('the engine closed the connection'));
      this.waits = { resolve, reject };
      this.socket.write(`${JSON.stringify(request)}\n`);
    });
  }
  /** The same, and an error if the engine says no. */
  async must(request: object): Promise<Reply> {
    const r = await this.ask(request);
    if (r.error || r.refused) throw new Error(JSON.stringify(r.error ?? r.refused).slice(0, 500));
    return r;
  }
  do(member: string, source: string, name: string, params: object): Promise<Reply> { return this.ask({ op: 'do', caller: { member }, key: { name: `${member}-key`, source }, name, params }); }
  close() { this.socket.destroy(); }
}

export async function run(args: string[], log?: string) {
  const began = performance.now(), p = spawn(ENGINE, args, { stdio: ['ignore', 'pipe', 'pipe'] }), memory = watch(p.pid!);
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
  const code = await new Promise<number>(r => p.once('close', c => r(c ?? -1)));
  memory.end();
  if (log) writeFileSync(log, out + err);
  return { code, out, err, seconds: seconds(began), ...memory.most() };
}

export async function start(dir: string): Promise<{ child: ChildProcess; pid: number; seconds: number }> {
  // One that `gbrain serve` started goes on for a minute after it.
  await run(['stop', dir]);
  rmSync(join(dir, 'engine.sock'), { force: true });
  const began = performance.now(), log = openSync(join(dir, 'engine.log'), 'a'), child = spawn(ENGINE, ['serve', dir], { stdio: ['ignore', 'ignore', log] });
  closeSync(log);
  let ended = false;
  child.once('exit', () => { ended = true; });
  process.once('exit', () => child.kill('SIGKILL'));
  for (;;) {
    try { const c = await Connection.open(dir); await c.must({ op: 'knows', caller: { member: OWNER } }); c.close(); break; } catch { if (ended) throw new Error(`the engine didn't start: ${readFileSync(join(dir, 'engine.log'), 'utf8').slice(-1000)}`); }
    await Bun.sleep(5);
  }
  return { child, pid: child.pid!, seconds: seconds(began) };
}
export async function stop(e: { child: ChildProcess }, how?: NodeJS.Signals): Promise<number> {
  const began = performance.now(), gone = new Promise(r => e.child.once('exit', r));
  e.child.kill(how ?? 'SIGKILL');
  await gone;
  return seconds(began);
}
export async function stopWell(dir: string, e: { child: ChildProcess }): Promise<number> {
  const began = performance.now(), gone = new Promise(r => e.child.once('exit', r));
  await run(['stop', dir]);
  await gone;
  return seconds(began);
}

/** Everything the system has kept of files in memory goes. Needs sudo, and says whether it worked. */
export function forgetFiles(): boolean {
  return Bun.spawnSync(['sudo', '-n', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches']).exitCode === 0;
}

export function prepare(pages: string, work: string): { dir: string; sources: string } {
  mkdirSync(work, { recursive: true });
  const sources = join(work, 'sources.json');
  writeFileSync(sources, JSON.stringify(SOURCES.map(source => ({ source, root: resolve(pages, source), branch: 'main' }))));
  writeFileSync(join(work, 'settings.jsonl'), SETTINGS.map(change => `${JSON.stringify({ change })}\n`).join(''));
  writeFileSync(join(work, 'none.jsonl'), '');
  mkdirSync(join(work, 'home', '.gbrain'), { recursive: true });
  const dir = resolve(work, 'b');
  writeFileSync(join(work, 'home', '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: ENGINE, embedding_model: MODEL, embedding_dimensions: DIMS }));
  return { dir, sources };
}

/** `gbrain embed --yes` as a person runs it, with the made-up model. */
export async function embed(work: string, modelUrl: string): Promise<Reply & { seconds: number }> {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, ...rest } = process.env;
  const began = performance.now();
  const p = Bun.spawn(['bun', '--no-env-file', join(import.meta.dir, '../../src/cli.ts'), 'embed', '--yes', '--json'], { env: { ...rest, GBRAIN_HOME: resolve(work, 'home'), GBRAIN_RUST_NEXT_BIN: ENGINE, LLAMA_SERVER_BASE_URL: modelUrl }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`gbrain embed: ${err.slice(-1500)}`);
  return { ...JSON.parse(out), seconds: seconds(began) };
}
