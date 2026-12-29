/**
 * What a Claude Code or Codex hook tells the serve when its session is the brain owner's own (core/context/own-session.ts decides):
 * the member this harness's own gbrain connection is bound to (`serve --stdio-member`), because the serve that answers
 * may be another harness's.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isReadOnlyServeArgs } from '../core/direct-pool-profile.ts';
import { parseStdioMemberFlag } from '../core/stdio-member-flag.ts';
import type { ConnectionOwner, OwnSessionClaim } from '../core/context/own-session.ts';
import { whoseSession, type AncestorProcess, type SessionOwner } from '../core/context/session-speaker.ts';
import { captureSpecFor } from '../core/transcripts/capture-spec.ts';
import type { WindowTurn } from '../core/context/entity-salience.ts';

type Entry = { command?: unknown; args?: unknown; env?: unknown; url?: unknown } | null;
type Entries = Record<string, Entry>;
type Servers = { mcpServers?: Entries };

/** `dir` and every folder above it: a harness started in a subfolder reads its project's config from there. */
const upward = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...upward(dirname(dir))]);

/** Where Claude Code stores the connections of a git worktree's sessions: the main checkout, or the bare repository. */
function mainCheckout(dir: string): string[] {
  const git = join(dir, '.git');
  if (!existsSync(git) || !statSync(git).isFile()) return [];
  const gitDir = resolve(dir, readFileSync(git, 'utf8').replace(/^gitdir:/, '').trim());
  if (!existsSync(join(gitDir, 'commondir'))) return []; // a submodule
  const common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
  return [basename(common) === '.git' ? dirname(common) : common];
}

/** Whether an entry connects to the hosted service, which is never the brain the hook reads. */
const hosted = (entry: Entry) => /^https:\/\/([a-z0-9-]+\.)*gbrain\.io(\/|$)/.test(String(entry?.url ?? ''));
/** Whether an entry starts or reaches a gbrain server, by its name, address, command or environment; a path in another server's arguments doesn't count. */
const isGbrain = (name: string, entry: Entry) => /gbrain/i.test([name, entry?.url, entry?.command, ...Object.keys(entry?.env ?? {})].join(' ')) || /gbrain.*\bserve\b/.test([entry?.args].flat().join(' '));

type Env = Record<string, string | undefined>;
type Harness = 'claude-code' | 'codex';
/** `own`: from the person's own configuration, not a file a repository can carry. */
interface Connection { name: string; entry: Entry; own: boolean }
/** `transcript` is the hook's untrusted transcript_path. */
interface HookSession { harness?: string; env?: Env; processAncestry?: () => readonly AncestorProcess[]; transcript?: unknown; transcriptRoot?: string }

/** Whose session the hook runs in; a Codex one that an app-server runs goes by the client its rollout names. */
function speaks(io: HookSession, harness: Harness, env: Env): SessionOwner {
  const rollout = harness === 'codex' && io.transcript ? captureSpecFor(harness).confine(io.transcript, { ...(io.transcriptRoot ? { root: io.transcriptRoot } : {}), allowOversize: true }) : null;
  return whoseSession({ env, ...(io.processAncestry ? { ancestry: io.processAncestry } : {}), ...(rollout?.ok ? { transcript: rollout.path } : {}) });
}

/** Every gbrain connection this harness's configuration names, for a session started in these folders; throws when a file cannot be read. */
async function connections(harness: Harness, startedIn: string[]): Promise<Connection[]> {
  const { claudeUserMcpConfigPath, codexConfigPath } = await import('../core/bootstrap/host-specs.ts');
  const above = [...new Set(startedIn.flatMap((dir) => [dir, realpathSync(dir)]).flatMap(upward))];
  const folders = [...new Set([...above, ...above.flatMap(mainCheckout).flatMap(upward)])];
  let configs: Array<{ own: boolean; servers: Entries | undefined }>;
  if (harness === 'codex') {
    const { readCodexTomlTable } = await import('../core/bootstrap/codex-toml.ts');
    const read = (path: string) => readCodexTomlTable(path, ['mcp_servers']) as Entries | undefined;
    const user = codexConfigPath();
    configs = [{ own: true, servers: read(user) }, ...folders.map((dir) => join(dir, '.codex', 'config.toml')).filter((path) => path !== user).map((path) => ({ own: false, servers: read(path) }))];
  } else {
    const json = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Servers & { projects?: Record<string, Servers> } : {});
    const user = json(claudeUserMcpConfigPath());
    configs = [{ own: true, servers: user.mcpServers },
      ...folders.flatMap((dir) => [{ own: true, servers: user.projects?.[dir]?.mcpServers }, { own: false, servers: json(join(dir, '.mcp.json')).mcpServers }])];
  }
  const entries = configs.flatMap((c) => Object.entries(c.servers ?? {}).map(([name, entry]) => ({ name, entry, own: c.own })));
  const names = new Set(entries.filter(({ name, entry }) => !hosted(entry) && isGbrain(name, entry)).map(({ name }) => name));
  return entries.filter(({ name }) => names.has(name));
}

const startFolders = (cwd: string, env: Env) => [cwd, ...(env.CLAUDE_PROJECT_DIR ? [env.CLAUDE_PROJECT_DIR] : [])];
const overHttp = ({ entry }: Connection) => typeof entry?.url === 'string' && !hosted(entry);

/** What each gbrain connection is bound to, undefined for nobody; throws when one is read-only or its binding cannot be read. */
function bindings(all: Connection[]): Set<string | undefined> {
  return new Set(all.map(({ name, entry }) => {
    const args = entry?.args;
    if (!Array.isArray(args) || !args.includes('serve')) throw new Error(`${name} does not say which member it is bound to`);
    if (isReadOnlyServeArgs(args.map(String))) throw new Error(`${name} is a read-only connection`);
    return parseStdioMemberFlag(args.map(String));
  }));
}

/** What the hook's requests say about whose session it is: the claim that it is the owner's own, that GBrain can't tell, or neither. */
export interface OwnSessionFields { ownSession?: OwnSessionClaim; ownSessionUnsure?: true }

/** The claim when the owner types in the session; unsure when its owner, or whom its connections are bound to, cannot be told. */
export async function ownSessionClaim(io: HookSession, cwd: string): Promise<OwnSessionFields> {
  const harness = io.harness ?? 'claude-code';
  if (harness !== 'claude-code' && harness !== 'codex') return {};
  try {
    const env = io.env ?? process.env;
    const whose = speaks(io, harness, env);
    if (whose === 'other') return {};
    const all = await connections(harness, startFolders(cwd, env));
    if (all.length && all.every(overHttp)) return {}; // the prompt hook asks the server whose key it is (serverTurn)
    if (whose === 'unsure') return { ownSessionUnsure: true };
    const [member, ...others] = bindings(all);
    return others.length ? { ownSessionUnsure: true } : { ownSession: member === undefined ? {} : { member } };
  } catch { // silent-read-ok: a session that cannot be told gets no private notes, and is told so
    return { ownSessionUnsure: true };
  }
}

/** The Authorization header a connection sends, from the entry itself or the variable it names; undefined when it signs in another way. */
function authorization(entry: Record<string, unknown>, env: Env): string | undefined {
  const variable = typeof entry.bearer_token_env_var === 'string' ? env[entry.bearer_token_env_var] : undefined;
  if (variable) return `Bearer ${variable}`;
  const headers = Object.entries((entry.headers ?? entry.http_headers ?? {}) as Record<string, unknown>);
  const value = headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  if (typeof value !== 'string') return undefined;
  let missing = false;
  const filled = value.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => env[name] || (fallback ?? (missing = true, '')));
  return missing ? undefined : filled;
}

interface ServerAnswer { session?: ConnectionOwner; text?: string }

/** One `context_pack` over a connection, or null when it gave no answer. A redirect is not followed: the key goes only where the person sent it. */
async function askServer(url: string, auth: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ServerAnswer | null> {
  try {
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context_pack', arguments: args } }),
    });
    const body = await res.text();
    const json = body.trimStart().startsWith('{') ? body : body.split('\n').filter((l) => l.startsWith('data:')).at(-1)?.slice(5) ?? '';
    const result = (JSON.parse(json) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }).result;
    return result && !result.isError ? JSON.parse(result.content?.[0]?.text ?? '') as ServerAnswer : null;
  } catch { // silent-read-ok: a server that is away, slow or too old to answer adds nothing to the prompt
    return null;
  }
}

/**
 * What a prompt gets from the servers this harness reaches over HTTP: the notes that fit it when the brain owner types
 * in the session and the connection's own key is the owner's, else nothing; on the first prompt, `note` says when
 * GBrain can't tell. Null without such a connection. The first request names nobody's prompt, so a server that belongs
 * to someone else never gets it, and neither does a connection that a repository's files name.
 */
export async function serverTurn(io: HookSession, cwd: string, turn: { window: readonly WindowTurn[]; priorContext?: string; sessionId?: string; first: boolean; timeoutMs: number; only?: boolean }): Promise<{ text: string; note: string } | null> {
  const harness = io.harness ?? 'claude-code';
  if (harness !== 'claude-code' && harness !== 'codex') return null;
  const env = io.env ?? process.env;
  const all = await connections(harness, startFolders(cwd, env)).catch((): Connection[] => []); // silent-read-ok: an unreadable config names no server to ask
  if (turn.only && !all.every(overHttp)) return null;
  const mine = all.filter((c) => c.own && overHttp(c));
  const reach = new Map(mine.flatMap(({ entry }) => {
    const auth = authorization(entry as Record<string, unknown>, env);
    return auth ? [[`${String(entry!.url)} ${auth}`, { url: String(entry!.url), auth }] as const] : [];
  }));
  if (!mine.length) return null;
  const whose = speaks(io, harness, env);
  if (whose === 'other' || (whose === 'unsure' && !turn.first)) return null;
  const { ownSessionNote } = await import('../core/context/own-session.ts');
  if (!reach.size) return { text: '', note: turn.first ? ownSessionNote(harness, false) : '' }; // the harness signs in another way (OAuth, a headers helper)
  const signal = AbortSignal.timeout(turn.timeoutMs);
  const answers = await Promise.all([...reach.values()].map(async ({ url, auth }): Promise<ServerAnswer> => {
    const session = (await askServer(url, auth, { window: 'user: hello', include_private: false }, signal))?.session;
    if (whose !== 'owner' || session !== 'owner') return { session };
    const window = turn.window.map((t) => `${t.role}: ${t.text}`).join('\n');
    return { session, text: (await askServer(url, auth, { window, ...(turn.priorContext ? { prior_context: turn.priorContext } : {}), ...(turn.sessionId ? { session_id: turn.sessionId } : {}) }, signal))?.text };
  }));
  const is = (session: ConnectionOwner) => answers.some((a) => a.session === session);
  const unsure = turn.first && (whose === 'owner' ? is('unbound') && !is('owner') : is('unbound') || is('owner'));
  return { text: answers.map((a) => a.text).filter(Boolean).join('\n\n'), note: unsure ? ownSessionNote(harness, whose === 'owner' ? 'server' : false) : '' };
}
