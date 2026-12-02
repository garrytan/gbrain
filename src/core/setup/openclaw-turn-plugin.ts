/**
 * openclaw-turn-plugin.ts — OpenClaw's native per-turn hook for the
 * brain-first rule: a hook-only OpenClaw plugin whose `before_prompt_build`
 * handler returns the rule as `prependContext`, so it reaches the model next
 * to each user turn (without its reply sentence on `internal_system` turns).
 * The workspace AGENTS.md block reaches the system prompt only, and bots read
 * it as identity, not as an instruction to call a tool.
 *
 * The plugin is self-contained (the rule text is written into its code; it
 * reads nothing and calls nothing) and lives in <OpenClaw state dir>/gbrain/.
 * Setup installs it with OpenClaw's own CLI, the supported path: a linked
 * install with capability consent, enabled, and
 * `plugins.entries.gbrain-turn-rule.hooks.allowConversationAccess`, which
 * OpenClaw requires of a non-bundled plugin's `before_prompt_build`. With no
 * `openclaw` on PATH, setup writes the plugin and prints those commands.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { bunSpawnSync } from '../spawn.ts';
import { canonicalizePath, openclawConfigPath, openclawPath, openclawStateDir, parseJson5ish, renderBrainFirstTurnRule, type BrainFirstAccess } from './brain-first.ts';

export const OPENCLAW_TURN_PLUGIN_ID = 'gbrain-turn-rule';

export interface OpenclawTurnPluginOutcome { action: 'write' | 'keep' | 'print' | 'remove' | 'skip'; path: string; detail: string; commands?: string[]; unchanged?: true }

const canonicalOpenclawEntry = (entry: string): string => canonicalizePath(openclawPath(entry.trim()));

/**
 * Deduplicate OpenClaw's `plugins.load.paths` by canonical realpath. When
 * `targetDir` is provided, only entries resolving to `targetDir` are
 * canonicalized and deduplicated so unrelated plugins' entries stay untouched.
 * Without `targetDir`, all duplicate canonical paths collapse to one canonical
 * entry while leaving unrelated single entries untouched in order.
 */
export function dedupeOpenclawPluginLoadPaths(paths: readonly unknown[], targetDir?: string): { paths: unknown[]; changed: boolean } {
  const canonicalTarget = targetDir ? canonicalOpenclawEntry(targetDir) : null;
  const resolved = paths.map((entry) => ({
    entry,
    canon: typeof entry === 'string' && entry.trim() !== '' ? canonicalOpenclawEntry(entry) : null,
  }));
  const counts = canonicalTarget === null ? new Map<string, number>() : null;
  if (counts) {
    for (const r of resolved) {
      if (r.canon !== null) counts.set(r.canon, (counts.get(r.canon) ?? 0) + 1);
    }
  }
  const out: unknown[] = [];
  const seen = new Set<string>();
  let changed = false;
  for (const { entry, canon } of resolved) {
    if (canon === null || (canonicalTarget !== null && canon !== canonicalTarget)) {
      out.push(entry);
      continue;
    }
    if (seen.has(canon)) {
      changed = true;
      continue;
    }
    seen.add(canon);
    const keep = canonicalTarget !== null || (counts!.get(canon) ?? 0) > 1 ? canon : entry;
    if (keep !== entry) changed = true;
    out.push(keep);
  }
  return { paths: out, changed };
}

/**
 * Return the `openclaw config set plugins.load.paths ... --strict-json` argv
 * needed to collapse symlink-alias duplicates or canonicalize `dir` in
 * openclaw.json, or null when `plugins.load.paths` is already clean for `dir`.
 */
export function openclawPluginLoadPathsCleanupArgv(bin: string, dir: string): string[] | null {
  try {
    const cfg = parseJson5ish(readFileSync(openclawConfigPath(), 'utf8')) as { plugins?: { load?: { paths?: unknown } } } | undefined;
    const paths = cfg?.plugins?.load?.paths;
    if (!Array.isArray(paths)) return null;
    const deduped = dedupeOpenclawPluginLoadPaths(paths, dir);
    if (!deduped.changed) return null;
    return [bin, 'config', 'set', 'plugins.load.paths', JSON.stringify(deduped.paths), '--strict-json'];
  } catch { return null; } // silent-read-ok: an absent or unreadable openclaw.json holds no existing plugins.load.paths array to deduplicate
}

/**
 * Whether OpenClaw's `plugins.installs.<id>` record still stores a symlink
 * alias of `dir` as `sourcePath` or `installPath`. OpenClaw's `plugins uninstall`
 * matches `plugins.load.paths` against `sourcePath` by exact string, so a
 * symlink-alias install record needs `plugins install --link <dir>` to keep
 * future uninstalls from leaving a dangling canonical entry behind.
 */
export function openclawPluginInstallRecordNeedsCanonicalize(id: string, dir: string): boolean {
  try {
    const cfg = parseJson5ish(readFileSync(openclawConfigPath(), 'utf8')) as {
      plugins?: { installs?: Record<string, { sourcePath?: unknown; installPath?: unknown }> };
    } | undefined;
    const rec = cfg?.plugins?.installs?.[id];
    if (!rec) return false;
    const canonicalDir = canonicalOpenclawEntry(dir);
    const isAlias = (raw: unknown): boolean =>
      typeof raw === 'string' && raw.trim() !== '' && canonicalOpenclawEntry(raw) === canonicalDir && openclawPath(raw.trim()) !== canonicalDir;
    return isAlias(rec.sourcePath) || isAlias(rec.installPath);
  } catch { return false; } // silent-read-ok: an absent or unreadable openclaw.json holds no install record needing canonicalization
}

/** Whether OpenClaw's config already loads the plugin at dir, enables it, lets its plugin policy (plugins.enabled, allow, deny) load it and allows it conversation access (so no CLI call is needed). */
export function openclawPluginRegistered(id: string, dir: string): boolean {
  try {
    const cfg = parseJson5ish(readFileSync(openclawConfigPath(), 'utf8')) as { plugins?: { enabled?: unknown; allow?: unknown; deny?: unknown; load?: { paths?: unknown }; entries?: Record<string, { enabled?: unknown; hooks?: { allowConversationAccess?: unknown } }> } } | undefined;
    const plugins = cfg?.plugins;
    const entry = plugins?.entries?.[id];
    const paths = Array.isArray(plugins?.load?.paths) ? plugins!.load!.paths as unknown[] : [];
    const allowed = plugins?.enabled !== false && !(Array.isArray(plugins?.deny) && plugins!.deny.includes(id)) && !(Array.isArray(plugins?.allow) && plugins!.allow.length > 0 && !plugins!.allow.includes(id));
    const target = canonicalOpenclawEntry(dir);
    const hasPath = paths.some((p) => typeof p === 'string' && p.trim() !== '' && canonicalOpenclawEntry(p) === target);
    return allowed && !!entry && entry.enabled !== false && entry.hooks?.allowConversationAccess === true && hasPath;
  } catch { return false; }
}

export function openclawTurnPluginDir(): string {
  return canonicalizePath(join(openclawStateDir(), 'gbrain', OPENCLAW_TURN_PLUGIN_ID));
}

const DESCRIPTION = 'Puts the GBrain brain-first rule next to every user turn (managed by gbrain setup openclaw).';

export function openclawTurnPluginFiles(access: BrainFirstAccess): Record<string, string> {
  const rule = renderBrainFirstTurnRule(access, 'openclaw');
  return {
    'package.json': `${JSON.stringify({ name: OPENCLAW_TURN_PLUGIN_ID, version: '1.0.0', private: true, type: 'module', openclaw: { extensions: ['./index.js'] }, gbrain: { access } }, null, 2)}\n`,
    'openclaw.plugin.json': `${JSON.stringify({ id: OPENCLAW_TURN_PLUGIN_ID, name: 'GBrain turn rule', description: DESCRIPTION, configSchema: { type: 'object', additionalProperties: false } }, null, 2)}\n`,
    'index.js': [
      '// Managed by gbrain setup openclaw; a re-run rewrites this file. Remove: gbrain setup openclaw --remove',
      `const RULE = ${JSON.stringify(rule)};`,
      `const INTERNAL_RULE = ${JSON.stringify(renderBrainFirstTurnRule(access, 'openclaw', { reply: false }))};`,
      'export default {',
      `  id: ${JSON.stringify(OPENCLAW_TURN_PLUGIN_ID)},`,
      "  name: 'GBrain turn rule',",
      `  description: ${JSON.stringify(DESCRIPTION)},`,
      '  register(api) {',
      "    api.on('before_prompt_build', (_event, ctx) => ({ prependContext: ctx?.inputProvenance?.kind === 'internal_system' ? INTERNAL_RULE : RULE }));",
      '  },',
      '};',
      '',
    ].join('\n'),
  };
}

type Run = (argv: string[]) => { ok: boolean; output: string };

/** One openclaw CLI call; a call killed at its timeout ends its output with "timed out after N s", so the failure line names the stall instead of the last thing it printed. */
export function runOpenclawCli(argv: string[], timeout = 120_000): { ok: boolean; output: string; stdout: string } {
  const r = bunSpawnSync(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: process.env, timeout });
  const output = `${r.stdout.toString()}${r.stderr.toString()}`.trim();
  return { ok: r.exitCode === 0, output: r.exitedDueToTimeout ? `${output}
timed out after ${timeout / 1000} s`.trim() : output, stdout: r.stdout.toString() };
}

function findOpenclaw(): string | null {
  try { return Bun.which('openclaw', { PATH: process.env.PATH ?? '' }); } catch { return null; }
}

const installArgv = (bin: string, dir: string): string[][] => [
  [bin, 'plugins', 'install', '--link', dir, '--force', '--accept-capabilities'],
  [bin, 'plugins', 'enable', OPENCLAW_TURN_PLUGIN_ID],
  [bin, 'config', 'set', `plugins.entries.${OPENCLAW_TURN_PLUGIN_ID}.hooks.allowConversationAccess`, 'true'],
];

const shown = (argv: string[]) => argv.map((a) => (/^[\w./:=@-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');

/**
 * What an installed plugin was written for: the access its package.json records, else (an older gbrain recorded
 * none) the server or launcher its RULE literal names. undefined with no plugin, null when neither can be read.
 */
function installedAccess(dir: string): { access: BrainFirstAccess; recorded: boolean } | null | undefined {
  if (!existsSync(join(dir, 'index.js'))) return undefined;
  try {
    const recorded = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { gbrain?: { access?: BrainFirstAccess } }).gbrain?.access;
    if (recorded) return { access: recorded, recorded: true };
    const literal = /^const RULE = (".*");$/m.exec(readFileSync(join(dir, 'index.js'), 'utf8'))?.[1];
    const rule = literal ? JSON.parse(literal) as string : '';
    const server = /on the `([^`]+)` MCP server/.exec(rule)?.[1];
    const launcher = /check GBrain first \(`(.+?) search "<names>"`/.exec(rule)?.[1];
    return server ? { access: { kind: 'mcp', server }, recorded: false } : launcher ? { access: { kind: 'cli', launcher }, recorded: false } : null;
  } catch { return null; }
}

const named = (a: BrainFirstAccess) => (a.kind === 'mcp' ? `the \`${a.server}\` MCP server` : `\`${a.launcher}\``);

/**
 * Write the plugin and install it with OpenClaw's CLI (accepted decision). Never throws. Every agent on the gateway gets
 * the plugin's rule, so a `workspace`-scoped run leaves an installed plugin whose rule would name another server (or
 * one it cannot read) and prints, unverified, the command that changes it for every agent.
 */
export function syncOpenclawTurnPlugin(opts: { access: BrainFirstAccess; dryRun: boolean; workspace?: string; openclawBin?: string | null; run?: Run }): OpenclawTurnPluginOutcome {
  const dir = openclawTurnPluginDir();
  const installed = opts.workspace ? installedAccess(dir) : undefined;
  const same = installed && (installed.recorded
    ? renderBrainFirstTurnRule(installed.access, 'openclaw') === renderBrainFirstTurnRule(opts.access, 'openclaw')
    : named(installed.access) === named(opts.access));
  if (installed !== undefined && !same) {
    return { action: 'print', path: dir, detail: `${dir} left as it is: every agent on this OpenClaw gateway gets its rule, which ${installed ? `names ${named(installed.access)}` : 'gbrain cannot read'}, so a --workspace run does not rewrite it. To change it for every agent, run this, then this setup again`, commands: [`gbrain setup openclaw --remove --workspace ${opts.workspace}`] };
  }
  const files = openclawTurnPluginFiles(opts.access);
  const bin = opts.openclawBin !== undefined ? opts.openclawBin : findOpenclaw();
  const changed = Object.entries(files).some(([name, text]) => {
    try { return readFileSync(join(dir, name), 'utf8') !== text; } catch { return true; }
  });
  if (opts.dryRun) {
    const registered = openclawPluginRegistered(OPENCLAW_TURN_PLUGIN_ID, dir);
    const cleanup = openclawPluginLoadPathsCleanupArgv(bin ?? 'openclaw', dir);
    const relink = openclawPluginInstallRecordNeedsCanonicalize(OPENCLAW_TURN_PLUGIN_ID, dir);
    const needsCanonicalize = Boolean(cleanup || relink);
    const suffix = !changed && registered && !needsCanonicalize ? ', already installed, enabled and allowed in OpenClaw'
      : !changed && registered && needsCanonicalize ? (bin ? ', canonicalizing plugins.load.paths with the openclaw CLI' : ', already installed, enabled and allowed in OpenClaw (canonicalization needs openclaw on PATH)')
        : bin ? ', installed with the openclaw CLI' : '';
    return { action: changed ? 'write' : 'keep', path: dir, detail: `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} (before_prompt_build) at ${dir}${suffix}` };
  }
  try {
    if (changed) {
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files)) atomicWriteTextFile(join(dir, name), text, { freshMode: 0o644 });
    }
  } catch (e) {
    return { action: 'print', path: dir, detail: `the plugin could not be written to ${dir} (${(e as Error).message})` };
  }
  const registered = openclawPluginRegistered(OPENCLAW_TURN_PLUGIN_ID, dir);
  const cleanup = openclawPluginLoadPathsCleanupArgv(bin ?? 'openclaw', dir);
  const relink = openclawPluginInstallRecordNeedsCanonicalize(OPENCLAW_TURN_PLUGIN_ID, dir);
  const cleanupOnly = !changed && registered;
  const commands = cleanupOnly
    ? (cleanup || relink ? [...(cleanup ? [cleanup] : []), ...installArgv(bin ?? 'openclaw', dir)] : [])
    : [...(cleanup ? [cleanup] : []), ...installArgv(bin ?? 'openclaw', dir)];
  if (commands.length === 0) return { action: 'keep', path: dir, detail: `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} (before_prompt_build) at ${dir}, already installed, enabled and allowed in OpenClaw, so no openclaw command ran`, unchanged: true };
  if (!bin) {
    if (cleanupOnly) return { action: 'keep', path: dir, detail: `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} (before_prompt_build) at ${dir}, already installed, enabled and allowed in OpenClaw; no openclaw on PATH to canonicalize plugins.load.paths, so run these on the OpenClaw host`, commands: commands.map(shown), unchanged: true };
    return { action: 'print', path: dir, detail: `plugin written to ${dir}; no openclaw on PATH, so run these on the OpenClaw host, then restart the gateway`, commands: commands.map(shown) };
  }
  const run = opts.run ?? runOpenclawCli;
  for (const [i, argv] of commands.entries()) {
    const r = run(argv);
    if (!r.ok) return { action: 'print', path: dir, detail: `\`${shown(argv)}\` failed (${r.output.split('\n').at(-1) ?? 'no output'}); run the rest yourself`, commands: commands.slice(i).map(shown) };
  }
  const detail = cleanupOnly
    ? `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} (before_prompt_build) at ${dir}, canonicalized plugins.load.paths in OpenClaw; restart the gateway if it is running`
    : `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} (before_prompt_build) at ${dir}, installed and enabled; restart the gateway if it is running`;
  return { action: changed ? 'write' : 'keep', path: dir, detail };
}

/**
 * Uninstall the plugin, then delete its directory (decline or --remove). Never throws. The directory stays
 * until the uninstall succeeds: `install --link` put it in plugins.load.paths, and OpenClaw refuses a config
 * whose load path is missing.
 */
export function removeOpenclawTurnPlugin(opts: { dryRun: boolean; workspace?: string; openclawBin?: string | null; run?: Run }): OpenclawTurnPluginOutcome {
  const dir = openclawTurnPluginDir();
  if (!existsSync(dir)) return { action: 'skip', path: dir, detail: `no per-turn rule plugin at ${dir}` };
  if (opts.workspace) return { action: 'skip', path: dir, detail: `${dir} left in place: every agent on this OpenClaw gateway gets its rule, so opting out one workspace does not remove it. Remove it for every agent with gbrain setup openclaw --remove --workspace ${opts.workspace}` };
  if (opts.dryRun) return { action: 'remove', path: dir, detail: `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} at ${dir}` };
  const bin = opts.openclawBin !== undefined ? opts.openclawBin : findOpenclaw();
  const uninstall = [bin ?? 'openclaw', 'plugins', 'uninstall', OPENCLAW_TURN_PLUGIN_ID, '--force'];
  const r = bin ? (opts.run ?? runOpenclawCli)(uninstall) : { ok: false, output: 'no openclaw on PATH' };
  if (!r.ok) return { action: 'print', path: dir, detail: `${dir} left in place (OpenClaw still loads it); ${r.output.split('\n').at(-1)}, so run this on the OpenClaw host, then delete ${dir}`, commands: [shown(uninstall)] };
  try {
    rmSync(dir, { recursive: true, force: true });
    if (readdirSync(dirname(dir)).length === 0) rmdirSync(dirname(dir));
  } catch { /* uninstalled; a leftover directory is no longer loaded */ }
  return { action: 'remove', path: dir, detail: `per-turn rule plugin ${OPENCLAW_TURN_PLUGIN_ID} uninstalled and ${dir} removed` };
}
