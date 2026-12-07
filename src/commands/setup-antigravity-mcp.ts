/**
 * setup-antigravity-mcp.ts — `gbrain setup antigravity` registers gbrain's stdio
 * MCP server through the Antigravity CLI's own command, `agy mcp add`, which
 * writes `~/.gemini/config/mcp_config.json` (observed against agy 1.5.16).
 *
 * `agy mcp add` asks nothing and replaces an entry of the same name, so setup
 * reads the file first: an `mcpServers.<name>` entry gbrain did not write (a
 * URL, another command) is left alone, as is a gbrain entry with settings
 * setup would drop. After the call setup reads the file back; agy has no
 * `mcp test`, so the handshake is left to the session. An update keeps the
 * entry's member binding and its GBRAIN_HOME. Without an agy command, setup
 * prints the one command to run.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { registeredAdvertise, registeredSurface, stdioServeArgv, type RegistrationProfile } from '../core/mcp-registration.ts';
import type { McpSurface } from '../mcp/surface.ts';
import { bunSpawnSync } from '../core/spawn.ts';
import { ensureHookLauncher, HOOK_LAUNCHER_NAME, hookLauncherPath } from '../core/setup/hook-launcher.ts';
import { STDIO_MEMBER_FLAG } from '../core/stdio-member-flag.ts';
import type { HermesMcpOutcome } from './setup-hermes-mcp.ts';
export { antigravityTurnHookStep } from '../core/setup/antigravity-turn-hook.ts';

export type AntigravityRun = (argv: string[]) => { ok: boolean; output: string };

export interface AntigravityMcpOptions {
  /** The directory that holds Antigravity's global rules (GEMINI.md) and config/. */
  geminiHome: string;
  name: string;
  /** The command Antigravity starts: the hook launcher, which execs gbrain from a directory that holds only itself. */
  command: string;
  /** The absolute gbrain binary the launcher execs. */
  gbrainBin: string;
  surface: McpSurface | null;
  advertise: McpSurface | null;
  /** The brain Antigravity serves; null keeps the existing entry's, else none is pinned. */
  gbrainHome: string | null;
  dryRun: boolean;
  bin?: string | null;
  run?: AntigravityRun;
}

export const antigravityHome = () => join(process.env.HOME?.trim() || homedir(), '.gemini');
export const antigravityMcpConfigPath = (geminiHome: string) => join(geminiHome, 'config', 'mcp_config.json');

function defaultRun(argv: string[]): { ok: boolean; output: string } {
  const r = bunSpawnSync(argv, { stdout: 'pipe', stderr: 'pipe', env: process.env, timeout: 60_000 });
  return { ok: r.exitCode === 0, output: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
}

/** `agy` on PATH (the Antigravity CLI binary; never falls back to `antigravity`, which may be the IDE launcher). */
export function findAntigravityBin(): string | null {
  try {
    return Bun.which('agy', { PATH: process.env.PATH ?? '' }) ?? null;
  } catch {
    return null;
  }
}

const quote = (w: string) => (/^[A-Za-z0-9_./:=@+-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

function readEntry(path: string, name: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  const doc = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, unknown> } | null;
  const entry = doc && typeof doc === 'object' ? doc.mcpServers?.[name] : undefined;
  return entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
}

/** An entry gbrain wrote: its command is gbrain or gbrain's launcher. A URL or another command is the user's. */
function ours(entry: Record<string, unknown>): boolean {
  return typeof entry.command === 'string' && (basename(entry.command) === 'gbrain' || basename(entry.command) === HOOK_LAUNCHER_NAME);
}

const MANAGED_KEYS = new Set(['command', 'args', 'env', 'disabled']);
const SERVE_FLAGS = new Set(['--surface', '--advertise', STDIO_MEMBER_FLAG]);
const canon = (v: unknown) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));

/** What gbrain's entry holds that setup does not carry over: keys beyond command/args/env, env beyond GBRAIN_HOME, and serve flags setup does not write. */
function unmanaged(entry: Record<string, unknown>): string[] {
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const serveAt = args.indexOf('serve');
  const pre = serveAt > 0 ? args.slice(typeof entry.command === 'string' && basename(entry.command) === HOOK_LAUNCHER_NAME ? 1 : 0, serveAt) : [];
  const rest = serveAt >= 0 ? args.slice(serveAt + 1) : args;
  const flags = rest.filter((a, i) => !SERVE_FLAGS.has(a) && !SERVE_FLAGS.has(rest[i - 1] ?? ''));
  const env = entry.env && typeof entry.env === 'object' ? Object.keys(entry.env).filter((k) => k !== 'GBRAIN_HOME').map((k) => `env ${k}`) : [];
  return [...Object.keys(entry).filter((k) => !MANAGED_KEYS.has(k)), ...env, ...pre, ...flags, ...(SERVE_FLAGS.has(rest.at(-1) ?? '') ? [rest.at(-1)!] : [])];
}

const tail = (s: string) => s.split('\n').filter(Boolean).slice(-3).join(' / ');

/** Register (or update) gbrain's entry with `agy mcp add`. Never throws. */
export function syncAntigravityMcp(o: AntigravityMcpOptions): HermesMcpOutcome {
  const path = antigravityMcpConfigPath(o.geminiHome);
  const bin = o.bin !== undefined ? o.bin : findAntigravityBin();
  let command: string | undefined;
  try {
    const entry = readEntry(path, o.name);
    if (entry && !ours(entry)) {
      return { action: 'skip', path, detail: `mcpServers.${o.name} in ${path} is not gbrain's (${String(entry.serverUrl ?? entry.url ?? entry.command)}), so setup left it; pass --name <other> to register gbrain beside it` };
    }
    const prior = entry?.env && typeof entry.env === 'object' ? entry.env as Record<string, unknown> : {};
    const gbrainHome = o.gbrainHome ?? (typeof prior.GBRAIN_HOME === 'string' ? prior.GBRAIN_HOME : null);
    const priorArgs = Array.isArray(entry?.args) ? (entry.args as unknown[]).map(String) : [];
    const member = priorArgs.includes(STDIO_MEMBER_FLAG) ? priorArgs[priorArgs.indexOf(STDIO_MEMBER_FLAG) + 1] : undefined;
    const wanted = { command: o.command, args: stdioServeArgv(o.gbrainBin, o.surface, o.advertise, member), env: gbrainHome ? { GBRAIN_HOME: gbrainHome } : {} };
    const matches = (e: Record<string, unknown> | null) => !!e && e.disabled !== true && e.command === wanted.command && canon(e.args) === canon(wanted.args) && canon(e.env ?? {}) === canon(wanted.env);
    const argv = [bin ?? 'agy', 'mcp', 'add', ...(gbrainHome ? ['--env', `GBRAIN_HOME=${gbrainHome}`] : []), o.name, '--', o.command, ...wanted.args];
    command = argv.map(quote).join(' ');
    if (matches(entry)) return { action: 'keep', path, detail: `MCP server ${o.name} in ${path}` };
    const extra = entry ? unmanaged(entry) : [];
    if (extra.length) return { action: 'skip', path, detail: `gbrain's MCP server ${o.name} in ${path} has settings setup would drop (${extra.join(', ')}), so setup left it; edit it with agy mcp, or remove it and run setup again` };
    if (!bin) return { action: 'print', path, detail: 'no agy command found, so the MCP server was not registered; run this where the Antigravity CLI is installed', command };
    if (o.dryRun) return { action: 'write', path, detail: `would register MCP server ${o.name} with Antigravity's own CLI: ${command}`, command };
    const added = (o.run ?? defaultRun)(argv);
    if (!matches(readEntry(path, o.name))) {
      return { action: 'error', path, detail: `agy mcp add did not save the requested ${o.name} entry (${tail(added.output) || 'no output'}); run \`agy mcp list\` to see what is registered`, command };
    }
    return { action: 'write', path, detail: `MCP server ${o.name} registered with agy mcp add in ${path}` };
  } catch (e) {
    return { action: 'error', path, detail: `the MCP server was not registered (${(e as Error).message})`, command };
  }
}

/**
 * The MCP step of `gbrain setup antigravity`: a surface the user chose is listed in full, else gbrain's existing
 * entry keeps its own surface and listing, else Antigravity gets the default profile (starter listing the memory
 * verbs). Antigravity starts the server through the hook launcher, as Codex and Hermes do, so a script-mode gbrain
 * never starts Bun next to a cloned repository's bunfig.toml.
 */
export function antigravityMcpStep(o: { geminiHome: string; name: string; surface?: McpSurface; defaults: RegistrationProfile; gbrainBin: string | null; remove: boolean; dryRun: boolean }): HermesMcpOutcome {
  if (o.remove) return removeAntigravityMcp(o);
  const path = antigravityMcpConfigPath(o.geminiHome);
  if (!o.gbrainBin?.startsWith('/')) return { action: 'print', path, detail: 'cannot resolve an absolute gbrain path for the MCP server, so it was not registered; run setup by its full path (~/.local/bin/gbrain setup antigravity) or pass --gbrain-bin <absolute path>' };
  let existingEntry: Record<string, unknown> | null = null;
  try { existingEntry = readEntry(path, o.name); } catch { /* silent-read-ok: syncAntigravityMcp reads the same file inside its own handler and reports the error */ }
  const envGbrainHome = process.env.GBRAIN_HOME?.trim() || null;
  const priorHome = existingEntry && ours(existingEntry) && existingEntry.env && typeof existingEntry.env === 'object' && typeof (existingEntry.env as Record<string, unknown>).GBRAIN_HOME === 'string'
    ? (existingEntry.env as Record<string, unknown>).GBRAIN_HOME as string
    : null;
  const launcherConfigDir = !envGbrainHome && priorHome && existingEntry?.command === hookLauncherPath(join(priorHome, '.gbrain')) ? join(priorHome, '.gbrain') : undefined;
  let command: string;
  try { const lp = hookLauncherPath(launcherConfigDir); command = o.dryRun ? lp : ensureHookLauncher(lp); } catch (e) {
    return { action: 'error', path, detail: `the MCP server was not registered (${(e as Error).message})` };
  }
  let surface: McpSurface | null = o.surface ?? o.defaults.surface;
  let advertise: McpSurface | null = o.surface ? null : o.defaults.advertise;
  if (!o.surface && existingEntry && ours(existingEntry)) {
    const text = Array.isArray(existingEntry.args) ? existingEntry.args.map(String).join(' ') : '';
    const existingSurface = registeredSurface(text);
    if (existingSurface !== undefined) { surface = existingSurface; advertise = existingSurface ? registeredAdvertise(text) : null; }
  }
  const outcome = syncAntigravityMcp({ geminiHome: o.geminiHome, name: o.name, command, gbrainBin: o.gbrainBin, surface,
    advertise, gbrainHome: envGbrainHome, dryRun: o.dryRun });
  return (outcome.action === 'write' || outcome.action === 'keep') && surface ? { ...outcome, surface } : outcome;
}

/** Remove gbrain's entry with `agy mcp remove`. Never throws. */
export function removeAntigravityMcp(o: Pick<AntigravityMcpOptions, 'geminiHome' | 'name' | 'dryRun' | 'bin' | 'run'>): HermesMcpOutcome {
  const path = antigravityMcpConfigPath(o.geminiHome);
  try {
    const entry = readEntry(path, o.name);
    if (!entry || !ours(entry)) return { action: 'skip', path, detail: `no gbrain MCP server ${o.name} in ${path}` };
    const bin = o.bin !== undefined ? o.bin : findAntigravityBin();
    const command = `${quote(bin ?? 'agy')} mcp remove ${quote(o.name)}`;
    if (!bin) return { action: 'print', path, detail: 'no agy command found, so the MCP server was left; remove it where the Antigravity CLI is installed', command };
    if (o.dryRun) return { action: 'remove', path, detail: `would remove MCP server ${o.name}`, command };
    const out = (o.run ?? defaultRun)([bin, 'mcp', 'remove', o.name]);
    if (readEntry(path, o.name)) return { action: 'error', path, detail: `agy mcp remove left ${o.name} in ${path} (${tail(out.output) || 'no output'})`, command };
    return { action: 'remove', path, detail: `MCP server ${o.name} removed with agy mcp remove` };
  } catch (e) {
    return { action: 'error', path, detail: `the MCP server was left (${(e as Error).message})` };
  }
}
