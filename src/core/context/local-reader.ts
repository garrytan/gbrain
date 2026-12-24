/**
 * Page pointers on a PGLite brain from a chat's first question on.
 *
 * Only a process that has the brain open can answer, and OpenClaw starts gbrain's MCP server at the first tool call. So
 * before a question goes out, `ensure` looks whether anything answers on the brain's socket. If nothing does, it starts
 * `gbrain context-reader` (src/commands/context-reader.ts) and waits for it once. The reader serves every later question
 * and every other chat, gives the brain up to any other gbrain process, and ends with this one.
 */
import { homedir } from 'node:os';
import { delimiter, join, resolve as resolvePath } from 'node:path';
import { loadConfig } from '../config.ts';
import { spawn } from '../spawn.ts';
import { reflexEnabled } from './reflex.ts';
import { resolveSocketPathForConfig, socketHasLiveListener } from './resolve-ipc.ts';

/** A question never waits longer than this for the reader; it then goes out without pointers. */
const START_WAIT_MS = 5_000;
/** After a refusal: another gbrain process has the brain for now, or the reader cannot run here at all. */
const RETRY_BUSY_MS = 10_000;
const RETRY_CLOSED_MS = 120_000;

/** OpenClaw's `mcp.servers.<name>` entry for a stdio server. */
export interface McpServerEntry { command?: unknown; args?: unknown; env?: unknown }

const homeOf = (env: Record<string, unknown>): string => resolvePath((typeof env.GBRAIN_HOME === 'string' && env.GBRAIN_HOME.trim()) || homedir());

/**
 * The gbrain that OpenClaw's own server entry runs, with its environment; `gbrain` on the PATH without an entry. Null
 * when that entry serves another brain than the plugin reads: its tools could not open the pages a pointer names.
 */
export function readerCommand(entry: McpServerEntry | undefined, base: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; env: NodeJS.ProcessEnv } | null {
  const args = Array.isArray(entry?.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [];
  const serve = args.indexOf('serve');
  const known = typeof entry?.command === 'string' && entry.command.trim() !== '' && serve >= 0;
  const own = known && entry.env && typeof entry.env === 'object' ? Object.entries(entry.env).filter((e): e is [string, string] => typeof e[1] === 'string') : [];
  const env: NodeJS.ProcessEnv = { ...base, ...Object.fromEntries(own) };
  const pinned = ['GBRAIN_BRAIN_ID', 'GBRAIN_DATABASE_URL', 'DATABASE_URL'].some(name => (env[name] ?? '') !== (base[name] ?? ''));
  if (known && (pinned || homeOf(env) !== homeOf(base) || args.some(a => a === '--brain' || a.startsWith('--brain=')))) return null;
  // A gateway that runs as a service rarely has the user's own folders on its PATH: gbrain's, and Bun's, which starts it.
  env.PATH = [env.PATH, join(homedir(), '.local', 'bin'), join(homedir(), '.bun', 'bin')].filter(Boolean).join(delimiter);
  return known ? { file: entry.command as string, args: [...args.slice(0, serve), 'context-reader'], env } : { file: 'gbrain', args: ['context-reader'], env };
}

export interface LocalReader { ensure(): Promise<void> }

export function createLocalReader(opts: { entry?: McpServerEntry; warn?: (message: string) => void; startWaitMs?: number }): LocalReader {
  let starting: Promise<void> | null = null;
  let retryAt = 0;
  const warned = new Set<string>();
  const waitMs = opts.startWaitMs ?? START_WAIT_MS;

  const refused = (word: string, why: string): void => {
    retryAt = Date.now() + (word === 'busy' ? RETRY_BUSY_MS : RETRY_CLOSED_MS);
    if (word === 'busy' || warned.has(why)) return;
    warned.add(why);
    opts.warn?.(`GBrain page pointers are off until a gbrain server runs: ${why}`);
  };

  /** Resolves when the reader answers, refuses or dies. */
  const start = ({ file, args, env }: NonNullable<ReturnType<typeof readerCommand>>): Promise<void> => new Promise(resolve => {
    const child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let said = '', why = '', settled = false;
    const settle = (word: string): void => {
      if (settled) return;
      settled = true;
      if (word !== 'ready') refused(word, why.trim().split('\n').at(-1) || `${file} context-reader ended without an answer`);
      resolve();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
      if (said.includes('\n')) settle(said.trim());
    });
    child.stderr.on('data', (chunk: Buffer) => { if (!settled) why = (why + chunk.toString()).slice(-2_000); });
    child.stdin.on('error', () => { /* it ended first */ });
    child.on('error', error => { why = error.message; settle('closed'); });
    child.on('close', () => settle(said.trim() || 'closed'));
    // The reader ends when this process does (its stdin closes); it never keeps this process running.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?(): void }).unref?.();
  });

  return {
    async ensure() {
      try {
        const cfg = loadConfig();
        if (cfg?.engine !== 'pglite' || !cfg.database_path || !reflexEnabled(cfg)) return;
        const socket = resolveSocketPathForConfig(cfg);
        if (!socket || await socketHasLiveListener(socket) || (!starting && Date.now() < retryAt)) return;
        const command = readerCommand(opts.entry);
        if (!command) return;
        starting ??= start(command).finally(() => { starting = null; });
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([starting, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
        clearTimeout(timer);
      } catch { // silent-read-ok: without a reader the question goes out without pointers, as before
      }
    },
  };
}
