/**
 * session-speaker.ts: who wrote a captured session's user turns (#8064).
 *
 * An orchestrator that launches headless workers (`claude -p`, `codex exec`)
 * on the owner's account renders each worker's first user turn from a
 * template. Without a marker the capture lanes save that brief as the
 * owner's own preferences. ENGINE-FREE (pure fs + process reads), usable from
 * the hook command.
 *
 * `GBRAIN_SESSION_AGENT`, set by the launcher on the worker's environment:
 *   - a label (seat-label charset): the user turns are agent <label>'s. The
 *     session is banked; extraction attributes them to that agent, never to
 *     the owner.
 *   - `off`: nothing from the session is banked.
 *   - `owner`: the turns are the owner's; detection still runs, only to note
 *     (`speaker_owner_override_detected`) a session it finds agent-launched.
 *   - anything else: agent `agent`, reported as `speaker_label_invalid`.
 * Unset: a Codex thread another program opened through the app-server (its rollout names the client,
 * `openedByOtherClient`, #12725) is agent-launched. Otherwise detection (`detectAgentLaunched`) — a headless harness process
 * (claude `-p`/`--print`, codex `exec`) with a claude or codex process
 * among its ancestors. Headless alone is not enough: the owner scripting
 * `claude -p` is still the owner. A `claude remote-control` server is not such
 * an ancestor: each session it hosts is headless but typed by the owner, and
 * neither is the npm `codex` wrapper that runs the native binary as its child.
 * Codex's SessionEnd hook detaches the gbrain process, which then has no
 * harness above it, so the hook's shell records the ancestry first and names
 * the file in `GBRAIN_HOOK_ANCESTRY` (`hookAncestry`, GST-3216).
 *
 * Sidecar `<sessionId>.speaker.json` (0600, tmp+rename) beside the corpus
 * files, written BEFORE any corpus file of the session; the first record is
 * kept. Its absence means the owner. A resolved speaker that differs from the
 * record is noted as `speaker_mismatch` (#8080), never rewritten; an agent in
 * a session the owner already banked banks nothing (`speaker_mismatch`), since
 * a sidecar would re-attribute the owner's banked turns.
 */

import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from 'node:fs';
import { spawnSync } from '../spawn.ts';
import { basename, dirname, join } from 'node:path';
import { isOwnMark, replaceFile } from './corpus-marks.ts';
import { isOtherCodexClient } from '../transcripts/codex.ts';
import { terminalHost } from './terminal-host.ts';
import { corpusFileSessionId, SPEAKER_SIDECAR_SUFFIX, speakerFileName } from './corpus-segments.ts';

export const SESSION_AGENT_ENV = 'GBRAIN_SESSION_AGENT';
/** Principal recorded for a session detection marked as agent-launched. */
export const DETECTED_PRINCIPAL = 'agent-launched';
const LABEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED = new Set(['off', 'owner']);
const ANCESTRY_MAX_DEPTH = 12;
const ANCESTRY_BUDGET_MS = 300;
/**
 * Set by Codex's detached SessionEnd command: a file of `<pid> <p|s> <hex>` lines, nearest first, recorded before it
 * detached. `p` is /proc's NUL-separated argv, `s` a ps `ppid args` line; hex keeps an argument's newlines from
 * forging a record. Records are whole, as the live read is; past the cap only whole records are read.
 */
export const HOOK_ANCESTRY_ENV = 'GBRAIN_HOOK_ANCESTRY';
/**
 * Set by Codex CLI on shell tool executions and inherited by child `codex exec` workers; top-level human Codex sessions
 * do not set it and Codex does not inject it into `SessionEnd` hooks. When a detached or external hook loses process
 * ancestry under PID 1 (no `GBRAIN_HOOK_ANCESTRY`), an inherited value differing from the current session id proves a
 * parent Codex thread launched this worker.
 */
export const CODEX_THREAD_ID_ENV = 'CODEX_THREAD_ID';
const ANCESTRY_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;

export type SpeakerSource = 'env' | 'detected';
export type SessionSpeaker =
  | { kind: 'owner' }
  | { kind: 'skip' }
  | { kind: 'agent'; principal: string; source: SpeakerSource; invalid?: boolean };

export interface SpeakerSidecar {
  version: 1;
  principal: string;
  source: SpeakerSource;
  harness: string;
  first_seen: string;
}

/** One process in the hook's ancestry, nearest first: its pid, its argv and whether it writes to a terminal. */
export interface AncestorProcess { pid: number; args: string[]; terminal?: boolean; /** The init process of a container whose own programs aren't below it: the walk left the container instead. */ entered?: true }

type Env = Record<string, string | undefined>;

const base = (s: string) => s.split(/[\\/]/).pop() ?? s;

/** Which harness an argv belongs to (claude-code native binary or node entry; codex), or null. */
export function harnessOfArgs(args: readonly string[]): 'claude' | 'codex' | null {
  for (const a of args.slice(0, 2)) {
    const b = base(a).toLowerCase();
    if (/^claude(\.exe)?$/.test(b) || a.includes('@anthropic-ai/claude-code')) return 'claude';
    if (/^codex(\.exe)?$/.test(b) || a.includes('@openai/codex')) return 'codex';
  }
  return null;
}

function headless(harness: 'claude' | 'codex', args: readonly string[]): boolean {
  if (harness === 'claude') return args.some((a) => a === '-p' || a === '--print' || a.startsWith('--print='));
  return args.slice(1).some((a) => a === 'exec' || a === 'e');
}

/** The arguments after the native binary or the node entry script. */
const argsAfterEntry = (args: readonly string[]) => args.slice(harnessOfArgs(args.slice(0, 1)) ? 1 : 2);

/** `claude remote-control` and its aliases, read only right after the native binary or the node entry script. */
const REMOTE_CONTROL_SUBCOMMANDS = new Set(['remote-control', 'rc', 'remote', 'sync', 'bridge']);

function remoteControlHost(args: readonly string[]): boolean {
  if (harnessOfArgs(args) !== 'claude') return false;
  const entry = harnessOfArgs(args.slice(0, 1)) === 'claude' ? 0 : 1;
  return REMOTE_CONTROL_SUBCOMMANDS.has(args[entry + 1] ?? '');
}

/** Where the process that started the harness at `at` sits: its parent, past the package's entry script when that started the native binary. */
function starterAt(ancestry: readonly AncestorProcess[], at: number): number {
  const { args } = ancestry[at]!;
  const parent = ancestry[at + 1];
  const wrapper = !!parent && harnessOfArgs(parent.args.slice(0, 1)) === null && harnessOfArgs(parent.args) === harnessOfArgs(args)
    && argsAfterEntry(parent.args).join('\0') === argsAfterEntry(args).join('\0');
  return at + (wrapper ? 2 : 1);
}

/**
 * True when the nearest harness process in `ancestry` (nearest first) runs
 * headless and another claude or codex process sits above it, unless that
 * process is a `claude remote-control` server hosting it (`--sdk-url`).
 */
export function detectAgentLaunched(ancestry: readonly AncestorProcess[]): boolean {
  const at = ancestry.findIndex((p) => harnessOfArgs(p.args) !== null);
  if (at < 0) return false;
  const harness = harnessOfArgs(ancestry[at].args)!;
  if (!headless(harness, ancestry[at].args)) return false;
  const launcher = ancestry.slice(starterAt(ancestry, at)).find((p) => harnessOfArgs(p.args) !== null);
  if (!launcher) return false;
  const hosted = ancestry[at].args.some((a) => a === '--sdk-url' || a.startsWith('--sdk-url='));
  return !(hosted && remoteControlHost(launcher.args));
}

function linuxParent(pid: number): AncestorProcess & { ppid: number } | null {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  if (!Number.isInteger(ppid)) return null;
  let stdout = '';
  try { stdout = readlinkSync(`/proc/${pid}/fd/1`); } catch { stdout = 'unreadable'; }
  return { pid, ppid, args, terminal: /^\/dev\/(pts\/|tty|console)/.test(stdout) };
}

function psParent(pid: number, timeout: number): AncestorProcess & { ppid: number } | null {
  const r = spawnSync('ps', ['-ww', '-o', 'ppid=,tty=,args=', '-p', String(pid)], { encoding: 'utf8', timeout });
  const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec((r.stdout ?? '').trim());
  return m ? { pid, ppid: Number(m[1]), args: m[3].split(/\s+/), terminal: /^[a-z]/i.test(m[2]) } : null;
}

/** The hook's ancestors, nearest first, bounded in depth and time; a read failure ends the walk. */
export function readProcessAncestry(startPid: number = process.ppid): AncestorProcess[] {
  return walkAncestry(startPid).out;
}

/** `whole` is true only when the walk read every ancestor up to the init process. */
function walkAncestry(startPid: number): { out: AncestorProcess[]; whole: boolean; entered: boolean } {
  const out: AncestorProcess[] = [];
  const deadline = Date.now() + ANCESTRY_BUDGET_MS;
  const procfs = existsSync('/proc/self/stat');
  let pid = startPid;
  try {
    while (pid > 1 && out.length < ANCESTRY_MAX_DEPTH && Date.now() < deadline) {
      const p = procfs ? linuxParent(pid) : psParent(pid, Math.max(1, deadline - Date.now()));
      if (!p) break;
      out.push({ pid: p.pid, args: p.args, terminal: p.terminal });
      pid = p.ppid;
    }
  } catch { /* unreadable: what was read stands */ }
  return { out, whole: pid <= 1, entered: pid === 0 };
}

/** Every ancestor, the init process included (a container may run its agent there), or null when one could not be read. */
function wholeAncestry(): AncestorProcess[] | null {
  const { out, whole, entered } = walkAncestry(process.ppid);
  if (!whole) return null;
  try {
    const init = existsSync('/proc/self/stat') ? linuxParent(1) : psParent(1, ANCESTRY_BUDGET_MS);
    return init ? [...out, { pid: 1, args: init.args, ...(entered ? { entered: true as const } : {}) }] : null;
  } catch { // silent-read-ok: an ancestor that cannot be read is not known to be the owner's
    return null;
  }
}

/** Set by OpenClaw on the processes it starts; other people can read along in its chats. */
export const startedByOpenClaw = (env: Env): boolean => ['OPENCLAW_CLI', 'OPENCLAW_SHELL', 'OPENCLAW_SESSION_KEY', 'OPENCLAW_CHANNEL_CONTEXT'].some((k) => env[k]);

/**
 * The apps whose piped Claude Code sessions the owner types in, by the value they set in CLAUDE_CODE_ENTRYPOINT and the
 * process that starts `claude`. A program the owner starts from such a session inherits the value, never the parent.
 */
const OWNER_TYPED_HOSTS: Record<string, RegExp> = {
  'claude-vscode': /--type=extensionHost|--utility-sub-type=node\.mojom\.NodeService/,
  'claude-desktop': /\/Claude\.app\/Contents\//,
};
/** A program that stands between a harness and the hook it runs: a shell, or gbrain's own launcher. */
const startsHook = (args: readonly string[]) => /^-?(ba|da|z|fi|k)?sh$/.test(base(args[0] ?? '')) || /^gbrain/.test(base(args[0] ?? '')) || (/^(bun|node)$/.test(base(args[0] ?? '')) && /gbrain/.test(args[1] ?? ''));
const flagged = (args: readonly string[], ...flags: string[]) => args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));

/** Whether someone is attached to the tmux or screen session the hook runs in; false when that cannot be read. */
function multiplexerAttached(env: Env): boolean {
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: ANCESTRY_BUDGET_MS }).stdout ?? '';
  if (env.TMUX && env.TMUX_PANE) return Number(run('tmux', ['-S', env.TMUX.split(',')[0]!, 'display-message', '-p', '-t', env.TMUX_PANE, '#{session_attached}']).trim()) > 0;
  return !!env.STY && run('screen', ['-ls', env.STY]).split('\n').some((line) => line.includes(env.STY!) && /attached\)/i.test(line));
}

/** Whose Claude Code or Codex session a hook runs in: one the brain owner types in, somebody or something else's, or nobody GBrain can tell. */
export type SessionOwner = 'owner' | 'other' | 'unsure';

interface SessionOwnerQuery {
  env: Env;
  ancestry?: () => readonly AncestorProcess[];
  attached?: (env: Env) => boolean;
  transcript?: string;
  terminals?: () => readonly CodexTerminal[];
}

/**
 * Whose session the hook runs in; only `owner` brings private notes into its context (own-session.ts). `owner`: it runs in
 * a terminal, in the editor or desktop app, or is hosted by remote control. `other`: a program started it, a chat channel
 * feeds it, it is a named agent, under OpenClaw, or an enforced member runs it. `unsure`: the ancestry cannot be read or
 * holds a program GBrain doesn't know, no terminal, editor or login GBrain knows opened the terminal (terminal-host.ts), or
 * nobody is attached to its tmux or screen. A Codex session that an app-server runs goes by the client its rollout
 * (`transcript`) names (appServerSession). A script that logs in with a terminal of its own (`ssh -tt`) or types into a container's
 * shell (`docker exec -it`) looks like the owner: its author names it with GBRAIN_SESSION_AGENT.
 */
export function whoseSession(opts: SessionOwnerQuery): SessionOwner {
  const { env } = opts;
  const speaker = env[SESSION_AGENT_ENV]?.trim().toLowerCase();
  if ((speaker && speaker !== 'owner') || env.GBRAIN_ENFORCED_MEMBER !== undefined || startedByOpenClaw(env)) return 'other';
  const ancestry = (opts.ancestry ?? wholeAncestry)();
  if (!ancestry) return 'unsure';
  // A harness's own arguments may be a prompt that only mentions OpenClaw, so there the program path alone counts.
  const program = (args: readonly string[]) => args.slice(0, harnessOfArgs(args) === null ? 3 : harnessOfArgs(args.slice(0, 1)) ? 1 : 2);
  if (ancestry.some((p) => program(p.args).some((a) => /openclaw/i.test(a)))) return 'other';
  const sdk = (args: readonly string[]) => args.slice(0, 2).some((a) => a.includes('claude-agent-sdk'));
  const at = ancestry.findIndex((p) => harnessOfArgs(p.args) !== null || sdk(p.args));
  // Another program below the first known harness may be one under a name GBrain doesn't know, started by a bot.
  if (at < 0 || !ancestry.slice(0, at).every((p) => startsHook(p.args))) return 'unsure';
  const { args, terminal } = ancestry[at]!;
  if (sdk(args)) return 'other';
  // Connections named on the command line may be bound to someone else than the ones in the config files.
  if (args.some((a) => /^--mcp-config(=|$)|mcp_servers/.test(a))) return 'unsure';
  const starter = starterAt(ancestry, at);
  if (harnessOfArgs(args) === 'codex') {
    if (args.slice(1).includes('app-server')) return appServerSession(opts);
    if (NO_TERMINAL_CODEX(args)) return 'other';
    return terminal === true ? typedInto(ancestry.slice(starter), opts) : 'unsure';
  }
  if (flagged(args, '--channels', '--dangerously-load-development-channels')) return 'other';
  if (flagged(args, '--sdk-url')) return remoteControlHost(ancestry[starter]?.args ?? []) ? 'owner' : 'other';
  if (headless('claude', args)) return 'other';
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  // Claude Code sets `cli` only when its output is a terminal, and `sdk-cli` when it is piped.
  if (entrypoint === 'cli') return terminal === true && !flagged(args, '--input-format') ? typedInto(ancestry.slice(starter), opts) : 'unsure';
  if (entrypoint.startsWith('sdk-')) return 'other';
  return OWNER_TYPED_HOSTS[entrypoint]?.test(ancestry[at + 1]?.args.join(' ') ?? '') ? 'owner' : 'unsure';
}

const NO_TERMINAL_CODEX = (args: readonly string[]) => args.slice(1).some((a) => ['exec', 'e', 'app-server', 'mcp-server'].includes(a));

/** The client that opened a Codex session, from the first line of its rollout; `thread` when another session or an automation did. */
function codexClient(transcript: string | undefined): { name?: string; thread?: true } {
  if (!transcript) return {};
  let fd: number | undefined;
  try {
    fd = openSync(transcript, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const text = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    const header = text.split('\n')[0]!;
    if (header === text || !header.includes('"session_meta"')) return {}; // a line cut short may hide who opened it
    const thread = /"thread_source"\s*:\s*"([^"\\]*)"/.exec(header)?.[1] ?? 'user';
    return { name: /"originator"\s*:\s*"([^"\\]*)"/.exec(header)?.[1], ...(/"source"\s*:\s*\{/.test(header) || thread !== 'user' ? { thread: true } : {}) };
  } catch { // silent-read-ok: a rollout that cannot be read names no client
    return {};
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** A Codex a terminal runs: its ancestors, itself first, and its environment, null when that cannot be read. */
export interface CodexTerminal { ancestry: AncestorProcess[]; env: Env | null }

/** Every terminal Codex this user runs. */
function codexTerminals(): CodexTerminal[] {
  const linux = existsSync('/proc/self/stat');
  const uid = process.getuid?.();
  const processes = new Map<number, AncestorProcess & { ppid: number; uid?: number; line?: string }>();
  if (linux) {
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number)) {
      try { processes.set(pid, { ...linuxParent(pid)!, uid: statSync(`/proc/${pid}`).uid }); } catch { /* it ended */ }
    }
  } else {
    for (const row of (spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,uid=,tty=,args='], { encoding: 'utf8', timeout: ANCESTRY_BUDGET_MS }).stdout ?? '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(row);
      if (m) processes.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), args: m[5]!.split(/\s+/), terminal: /^[a-z]/i.test(m[4]!), line: m[5]! });
    }
  }
  const environment = (pid: number, line = ''): Env | null => {
    try {
      const text = linux ? readFileSync(`/proc/${pid}/environ`, 'utf8') : (spawnSync('ps', ['-Eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: ANCESTRY_BUDGET_MS }).stdout ?? '').trim().slice(line.length);
      const env = Object.fromEntries(text.split(linux ? '\0' : /\s+/).filter((v) => /^\w+=/.test(v)).map((v) => [v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1)]));
      return env.PATH ? env : null;
    } catch { // silent-read-ok: a terminal whose environment cannot be read is not known to be the owner's
      return null;
    }
  };
  return [...processes.values()].filter((p) => p.uid === uid && harnessOfArgs(p.args.slice(0, 1)) === 'codex' && !NO_TERMINAL_CODEX(p.args)).map((p) => {
    const ancestry: AncestorProcess[] = [];
    for (let at: typeof p | undefined = p; at && ancestry.length < 64; at = processes.get(at.ppid)) ancestry.push(at);
    // One that can't be followed up to the init process, or out of its container, can't be placed.
    const top = ancestry.at(-1)! as typeof p;
    return { ancestry, env: top.pid === 1 || top.ppid <= 1 ? environment(p.pid, p.line) : null };
  });
}

/**
 * Whose Codex session an app-server runs. From 0.180 on one background app-server runs every terminal session of the
 * user, so the hook's own ancestry and environment say nothing about this one: the rollout names the client that opened
 * it. For Codex's terminal it is the owner's when each terminal Codex running now is one a person types in, since the
 * hook can't tell which of them this session is. Codex's own editor, desktop and phone apps are `unsure`: their
 * sessions can be scheduled ones.
 */
function appServerSession(opts: SessionOwnerQuery): SessionOwner {
  const { name, thread } = codexClient(opts.transcript);
  if (thread || isOtherCodexClient(name)) return 'other';
  if (name !== 'codex-tui') return 'unsure';
  const terminals = (opts.terminals ?? codexTerminals)();
  return terminals.length && terminals.every((t) => t.env && whoseSession({ env: t.env, ancestry: () => t.ancestry, attached: opts.attached }) === 'owner') ? 'owner' : 'unsure';
}

/** `owner` when a person can be typing into the terminal the harness runs in, by the program that opened it. */
function typedInto(above: readonly AncestorProcess[], opts: { env: Env; attached?: (env: Env) => boolean }): SessionOwner {
  const host = terminalHost(above);
  // A person who names himself the owner vouches for a terminal GBrain doesn't know.
  if (host === 'unknown') return opts.env[SESSION_AGENT_ENV]?.trim().toLowerCase() === 'owner' ? 'owner' : 'unsure';
  return host === 'typed' || (host === 'multiplexer' && (opts.attached ?? multiplexerAttached)(opts.env)) ? 'owner' : 'unsure';
}

/** The ancestry the hook's shell recorded in `GBRAIN_HOOK_ANCESTRY` before it detached, else the live one. */
export function hookAncestry(env: Env): AncestorProcess[] {
  const file = env[HOOK_ANCESTRY_ENV];
  if (!file) return readProcessAncestry();
  let text = '';
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    const size = stat.isFile() ? stat.size : 0;
    const buf = Buffer.alloc(Math.min(size, ANCESTRY_SNAPSHOT_MAX_BYTES));
    text = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    if (size > buf.length) text = text.slice(0, text.lastIndexOf('\n') + 1);
  } catch { text = ''; } finally { if (fd !== undefined) closeSync(fd); }
  const recorded = text.split('\n').flatMap((line) => {
    const [pid, kind, hex = ''] = line.trim().split(' ');
    if (!(Number(pid) > 1) || hex.length % 2 || !/^[0-9a-f]*$/.test(hex)) return [];
    const raw = Buffer.from(hex, 'hex').toString('utf8');
    const args = kind === 'p' ? raw.split('\0').filter(Boolean) : kind === 's' ? raw.trim().split(/\s+/).slice(1) : [];
    return args.length ? [{ pid: Number(pid), args }] : [];
  }).slice(0, ANCESTRY_MAX_DEPTH);
  return recorded.length ? recorded : readProcessAncestry();
}

function inheritedCodexThread(env: Env, sessionId?: string): boolean {
  const threadId = env[CODEX_THREAD_ID_ENV]?.trim();
  if (!threadId) return false;
  const current = sessionId?.trim();
  if (!current || current.toLowerCase() === 'unknown') return false;
  return current.toLowerCase() !== threadId.toLowerCase();
}

function isAgentLaunchedSession(ancestry: readonly AncestorProcess[], env: Env, sessionId?: string): boolean {
  if (detectAgentLaunched(ancestry)) return true;
  if (!inheritedCodexThread(env, sessionId)) return false;
  const at = ancestry.findIndex((p) => harnessOfArgs(p.args) !== null);
  if (at < 0) return true;
  const harness = harnessOfArgs(ancestry[at]!.args)!;
  if (!headless(harness, ancestry[at]!.args)) return false;
  const hosted = ancestry[at]!.args.some((a) => a === '--sdk-url' || a.startsWith('--sdk-url='));
  return !(hosted && ancestry.slice(at + 1).some((p) => remoteControlHost(p.args)));
}

/** The session's speaker from the launcher env, else detection over the (lazily read) ancestry and inherited Codex thread id. */
export function resolveSessionSpeaker(opts: { env: Env; ancestry?: () => readonly AncestorProcess[]; sessionId?: string; openedByOtherClient?: boolean }): SessionSpeaker {
  const raw = opts.env[SESSION_AGENT_ENV]?.trim().toLowerCase();
  if (raw) {
    if (raw === 'off') return { kind: 'skip' };
    if (raw === 'owner') return { kind: 'owner' };
    return LABEL_RE.test(raw) && !RESERVED.has(raw)
      ? { kind: 'agent', principal: raw, source: 'env' }
      : { kind: 'agent', principal: 'agent', source: 'env', invalid: true };
  }
  if (opts.openedByOtherClient) return { kind: 'agent', principal: DETECTED_PRINCIPAL, source: 'detected' };
  const ancestry = (opts.ancestry ?? (() => hookAncestry(opts.env)))();
  return isAgentLaunchedSession(ancestry, opts.env, opts.sessionId)
    ? { kind: 'agent', principal: DETECTED_PRINCIPAL, source: 'detected' }
    : { kind: 'owner' };
}

/** The recorded sidecar, or null when absent or not a valid v1 record (absent means the owner). */
export function readSpeakerSidecar(dir: string, sessionId: string): SpeakerSidecar | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, speakerFileName(sessionId)), 'utf8')) as Partial<SpeakerSidecar>;
    return parsed?.version === 1 && typeof parsed.principal === 'string' && LABEL_RE.test(parsed.principal)
      && (parsed.source === 'env' || parsed.source === 'detected') ? (parsed as SpeakerSidecar) : null;
  } catch {
    return null;
  }
}

/** Record an agent speaker unless one is recorded. Throws on a write failure (the caller then banks nothing). */
export function writeSpeakerSidecar(dir: string, sessionId: string, speaker: { principal: string; source: SpeakerSource }, harness: string): void {
  if (readSpeakerSidecar(dir, sessionId)) return;
  const record: SpeakerSidecar = { version: 1, principal: speaker.principal, source: speaker.source, harness, first_seen: new Date().toISOString() };
  const file = join(dir, speakerFileName(sessionId));
  if (!isOwnMark(file)) throw new Error('the user has a file with this name'); // #13401
  replaceFile(file, JSON.stringify(record) + '\n');
}

/** The agent speaker of a corpus file's session (the sidecar beside the file); undefined means the owner. */
export function corpusFileSpeaker(full: string): { principal: string } | undefined {
  const sidecar = readSpeakerSidecar(dirname(full), corpusFileSessionId(basename(full)));
  return sidecar ? { principal: sidecar.principal } : undefined;
}

/** `corpusFileSpeaker` as a pipeline-context spread (`{ speaker }` or nothing). */
export function speakerOf(full: string): { speaker?: { principal: string } } {
  const speaker = corpusFileSpeaker(full);
  return speaker ? { speaker } : {};
}

/** The context note a fact from an agent session carries. */
export function speakerContextNote(principal: string): string {
  return `speaker: agent ${principal}, not the owner`;
}

/** True when the session already has corpus files in `dir` (banked as the owner's when no sidecar exists). */
function sessionHasCorpusFiles(dir: string, sessionId: string): boolean {
  const id = speakerFileName(sessionId).slice(0, -SPEAKER_SIDECAR_SUFFIX.length);
  try {
    return readdirSync(dir).some((name) => name.endsWith('.txt') && corpusFileSessionId(name) === id);
  } catch {
    return false;
  }
}

type BankDecision =
  { bank: true; reasons: string[] } | { bank: 'skip' | 'failed'; reason: 'capture_opt_out' | 'speaker_write_failed' | 'speaker_mismatch'; reasons: string[] };

/**
 * The hook's banking decision for one event: `bank: true` (an agent speaker
 * is recorded first), `'skip'` (the launcher opted out) or `'failed'` (the
 * marker could not be written, or an agent continues a session already banked
 * as the owner's, so nothing is banked rather than mixing the two). `reasons`
 * are heartbeat notes; a speaker that differs from the recorded one adds
 * `speaker_mismatch` (#8080).
 */
export function bankAsSpeaker(dir: string, sessionId: string, speaker: SessionSpeaker, harness: string): BankDecision {
  if (speaker.kind === 'skip') return { bank: 'skip', reason: 'capture_opt_out', reasons: [] };
  const recorded = readSpeakerSidecar(dir, sessionId);
  if (speaker.kind === 'owner') return { bank: true, reasons: recorded ? ['speaker_mismatch'] : [] };
  const reasons = speaker.invalid ? ['speaker_label_invalid'] : [];
  if (!recorded && sessionHasCorpusFiles(dir, sessionId)) return { bank: 'failed', reason: 'speaker_mismatch', reasons };
  if (recorded && recorded.principal !== speaker.principal) reasons.push('speaker_mismatch');
  try {
    writeSpeakerSidecar(dir, sessionId, speaker, harness);
  } catch {
    return { bank: 'failed', reason: 'speaker_write_failed', reasons };
  }
  return { bank: true, reasons };
}

/**
 * The hook's speaker and banking decision for one event. `owner` from the env
 * still runs detection, so an inherited override that hides an agent-launched
 * session is noted (`speaker_owner_override_detected`, #8080).
 */
export function hookSpeakerDecision(dir: string, sessionId: string, opts: { env: Env; ancestry?: () => readonly AncestorProcess[]; sessionId?: string; openedByOtherClient?: boolean }, harness: string): BankDecision {
  const speakerOpts = { ...opts, sessionId: opts.sessionId ?? sessionId };
  const decision = bankAsSpeaker(dir, sessionId, resolveSessionSpeaker(speakerOpts), harness);
  const overridden = opts.env[SESSION_AGENT_ENV]?.trim().toLowerCase() === 'owner'
    && (opts.openedByOtherClient || isAgentLaunchedSession((opts.ancestry ?? (() => hookAncestry(opts.env)))(), opts.env, speakerOpts.sessionId));
  return overridden ? { ...decision, reasons: [...decision.reasons, 'speaker_owner_override_detected'] } : decision;
}
