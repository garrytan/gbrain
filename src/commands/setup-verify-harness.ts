/**
 * Harness registration, MCP surface, wiring smoke, and turn-hook verification
 * helpers for `gbrain setup verify` (split out of `setup-verify.ts` for clarity
 * and strict module/function size limits).
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { GBrainConfig } from '../core/config.ts';
import { loadConfigFileOnly } from '../core/config.ts';
import { resolveGbrainBin } from '../core/gbrain-bin.ts';
import { msysToNativePath, realpathOrResolve } from '../core/path-confine.ts';
import { registeredAdvertise, registeredSurface } from '../core/mcp-registration.ts';
import { claudeUserMcpConfigPath, codexConfigPath } from '../core/bootstrap/host-specs.ts';
import { enabledPluginLanes } from '../core/bootstrap/plugin-lanes.ts';
import type { VerifyCheck } from '../core/bootstrap/verify.ts';
import type { LocalSetupRecord } from '../core/setup/local-receipts.ts';
import { hookLauncherPath, hookLauncherState, launcherStdioCommand } from '../core/setup/hook-launcher.ts';
import { brainFirstTarget, readBrainFirstLedger } from '../core/setup/brain-first.ts';
import { hookEnv, verifyTurnHook } from '../core/setup/turn-hook-check.ts';
import {
  HARNESS_SMOKE_TIMEOUT_MS,
  parseCodexRegistration,
  probeHttpRegistration,
  redactRegistrationUrl,
  smokeStdioRegistration,
  type HarnessRegistration,
} from './doctor/checks/harness-wiring.ts';

export interface ReceiptExtras {
  source_id?: string | null;
  brain_id?: string | null;
  config_path?: string;
  launcher?: string;
  mcp_plugin?: string;
  consent?: { wiring_scope?: { value?: { hooks?: string } } };
}

export interface TaggedRegistration {
  name: string;
  reg: HarnessRegistration;
  expectedLauncher?: string;
}

export interface ResolvedReceiptTarget {
  receipt: LocalSetupRecord;
  extras: ReceiptExtras | null;
  reg: HarnessRegistration | null;
}

export interface ResolvedHarnessTargets {
  receiptTargets: ResolvedReceiptTarget[];
  bareRegistrations: TaggedRegistration[];
}

const MAX_STDIO_PROBES = 4;
/** The only registration env vars setup writes; nothing else from a harness config reaches the smoke child. */
const SAFE_REG_ENV_KEYS = new Set(['GBRAIN_HOME', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_HOOK_LANE']);

export function readReceiptExtras(path: string): ReceiptExtras | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ReceiptExtras;
  } catch { // silent-read-ok: receipt was already validated by localSetupRecords; unreadable extras fall back to defaults
    return null;
  }
}

function readJsonObj(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, '')) as Record<string, unknown>;
  } catch { // silent-read-ok: malformed harness JSON is reported as missing/unreadable by caller
    return null;
  }
}

function toStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
}

function toStringMap(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string') out[k] = val;
  return out;
}

function entryToClaudeReg(entry: unknown, source: string): HarnessRegistration | null {
  if (!entry || typeof entry !== 'object') return null;
  const obj = entry as Record<string, unknown>;
  if (typeof obj.url === 'string') return { harness: 'claude-code', source, kind: 'http', url: obj.url };
  if (typeof obj.command !== 'string') return null;
  return { harness: 'claude-code', source, kind: 'stdio', command: obj.command, args: toStringArray(obj.args) ?? [], env: toStringMap(obj.env) };
}

function readClaudeRegAt(configPath: string, name: string, scope?: 'user' | 'project', projectDir?: string): HarnessRegistration | null {
  const cfg = readJsonObj(configPath) as { mcpServers?: Record<string, unknown>; projects?: Record<string, { mcpServers?: Record<string, unknown> }> } | null;
  // Setup writes a project-scope entry only under projects[<dir>] in the Claude config, never <dir>/.mcp.json.
  if (scope === 'project' && projectDir) return entryToClaudeReg(cfg?.projects?.[projectDir]?.mcpServers?.[name], configPath);
  return entryToClaudeReg(cfg?.mcpServers?.[name], configPath);
}

function readCodexRegAt(configPath: string, name: string): HarnessRegistration | null {
  if (!existsSync(configPath)) return null;
  try {
    return parseCodexRegistration(readFileSync(configPath, 'utf8'), name, configPath);
  } catch { // silent-read-ok: unreadable codex config.toml treated as absent registration
    return null;
  }
}

function readOpencodeUserReg(name: string): HarnessRegistration | null {
  const homeDir = process.env.HOME || homedir();
  const path = join(process.env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'opencode', 'opencode.json');
  const cfg = readJsonObj(path) as { mcp?: Record<string, Record<string, unknown>> } | null;
  const entry = cfg?.mcp?.[name];
  if (!entry) return null;
  if (typeof entry.url === 'string') return { harness: 'opencode', source: path, kind: 'http', url: entry.url };
  const argv = toStringArray(entry.command);
  if (!argv?.length) return null;
  return { harness: 'opencode', source: path, kind: 'stdio', command: argv[0], args: argv.slice(1), env: toStringMap(entry.environment) };
}

export function resolveSetupRegistrations(
  receipts: LocalSetupRecord[],
  extrasByPath: Map<string, ReceiptExtras | null>,
): ResolvedHarnessTargets {
  const receiptTargets: ResolvedReceiptTarget[] = receipts.map((receipt) => {
    const extras = extrasByPath.get(receipt.path) ?? null;
    let reg: HarnessRegistration | null = null;
    if (receipt.harness === 'claude-code') {
      reg = readClaudeRegAt(extras?.config_path ?? claudeUserMcpConfigPath(), receipt.name, receipt.scope, receipt.projectDir);
    } else if (receipt.harness === 'codex') {
      reg = readCodexRegAt(extras?.config_path ?? codexConfigPath(), receipt.name);
    }
    return { receipt, extras, reg };
  });

  if (receipts.length > 0) return { receiptTargets, bareRegistrations: [] };

  const bareRegistrations: TaggedRegistration[] = [];
  for (const reg of [
    readClaudeRegAt(claudeUserMcpConfigPath(), 'gbrain', 'user'),
    readCodexRegAt(codexConfigPath(), 'gbrain'),
    readOpencodeUserReg('gbrain'),
  ]) {
    if (reg) bareRegistrations.push({ name: 'gbrain', reg });
  }
  return { receiptTargets, bareRegistrations };
}

/** A registered command or path argument as this platform's file calls read it: on Windows a Git Bash `/c/...` path becomes `C:\...`. */
export function launcherArgPath(arg: string, platform: NodeJS.Platform = process.platform): string {
  return msysToNativePath(arg, platform);
}

function resolveExecutable(cmd: string): string | null {
  if (!cmd) return null;
  const native = launcherArgPath(cmd);
  if (isAbsolute(native)) return existsSync(native) ? realpathOrResolve(native) : null;
  const found = Bun.which(native, { PATH: process.env.PATH ?? '' });
  return found ? realpathOrResolve(found) : null;
}

/** The directory the stdio smoke child starts in: the user's home, else the gbrain home; never the caller's working directory, whose bunfig.toml and .env Bun would load. */
export function trustedSmokeCwd(gbrainHomeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return [env.HOME, homedir(), gbrainHomeDir].find((dir) => !!dir && isAbsolute(dir) && existsSync(dir)) ?? gbrainHomeDir;
}

/**
 * Confirm a stdio MCP registration invokes a verified gbrain launcher with
 * `serve` before spawning it — refuses arbitrary/tampered commands. The hook
 * launcher script is trusted only while its text is the one gbrain writes.
 */
export function isTrustedGbrainStdio(
  reg: HarnessRegistration,
  expectedLauncher: string | undefined,
  gbrainHomeDir: string,
): boolean {
  if (reg.kind !== 'stdio' || !reg.command) return false;
  const cmdReal = resolveExecutable(reg.command);
  if (!cmdReal) return false;
  const args = reg.args ?? [];
  const trustedBins = new Set<string>();
  for (const cand of [expectedLauncher, resolveGbrainBin()]) {
    const native = cand ? launcherArgPath(cand) : '';
    if (native && existsSync(native)) trustedBins.add(realpathOrResolve(native));
  }
  if (trustedBins.size === 0) return false;

  // A stale or tampered script at the hook launcher path is never run, whichever way the registration names it.
  const hookPath = hookLauncherPath(gbrainHomeDir);
  const hookReal = existsSync(hookPath) ? realpathOrResolve(hookPath) : null;
  const hookCurrent = hookReal !== null && hookLauncherState(hookPath).state === 'current';
  if (hookReal !== null && !hookCurrent) trustedBins.delete(hookReal);

  // Direct invocation: <gbrain-bin> serve ...
  if (trustedBins.has(cmdReal) && args[0] === 'serve') return true;
  if (!hookCurrent) return false;

  // Hook launcher invocation: <gbrain-hook> <gbrain-bin> serve ...
  if (cmdReal === hookReal && args.length >= 2) {
    const innerReal = resolveExecutable(args[0]!);
    return !!innerReal && trustedBins.has(innerReal) && args[1] === 'serve';
  }
  // Windows Git Bash wrapper: <bash.exe> <gbrain-hook> <gbrain-bin> serve ...
  let winStart: { command: string; args: string[] };
  try {
    winStart = launcherStdioCommand(hookPath);
  } catch { // silent-read-ok: no Git Bash on Windows means no wrapper form to trust
    return false;
  }
  if (winStart.args.length !== 1 || args.length < 3) return false;
  const startCmdReal = resolveExecutable(winStart.command);
  const innerReal = resolveExecutable(args[1]!);
  return !!startCmdReal && cmdReal === startCmdReal && resolveExecutable(args[0]!) === hookReal
    && !!innerReal && trustedBins.has(innerReal) && args[2] === 'serve';
}

function safeRegEnv(env?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [k, v] of Object.entries(env)) {
    if (SAFE_REG_ENV_KEYS.has(k)) out[k] = v;
  }
  return out;
}

function allActiveRegistrations(resolved: ResolvedHarnessTargets): TaggedRegistration[] {
  const out: TaggedRegistration[] = [...resolved.bareRegistrations];
  for (const t of resolved.receiptTargets) {
    if (t.receipt.status === 'installed' && t.reg) {
      out.push({ name: t.receipt.name, reg: t.reg, expectedLauncher: t.extras?.launcher });
    }
  }
  return out;
}

export function checkSetupMcpSurface(resolved: ResolvedHarnessTargets): VerifyCheck {
  const id = 'mcp_surface';
  let cfgSurface: string | undefined;
  try {
    cfgSurface = loadConfigFileOnly()?.mcp_surface;
  } catch (e) {
    return { id, ok: true, warn: true, detail: `mcp_surface config unreadable: ${(e as Error).message}` };
  }
  const regs = allActiveRegistrations(resolved);
  if (regs.length === 0) {
    const plugins = resolved.receiptTargets
      .filter((t) => t.receipt.status === 'installed' && t.extras?.mcp_plugin)
      .map((t) => `${t.receipt.harness}: plugin '${t.extras!.mcp_plugin}' (surface managed by plugin)`);
    if (plugins.length > 0) return { id, ok: true, detail: [...new Set(plugins)].join('; ') };
    return { id, ok: true, detail: `no harness registered (config mcp_surface: ${cfgSurface ?? 'full (default)'})` };
  }
  const parts = regs.map(({ reg }) => {
    if (reg.kind === 'http') return `${reg.harness}: http (${redactRegistrationUrl(reg.url)})`;
    const cmd = [reg.command ?? '', ...(reg.args ?? [])].join(' ');
    const surf = registeredSurface(cmd);
    const adv = registeredAdvertise(cmd);
    if (!surf) return `${reg.harness}: ${cfgSurface ?? 'full (default)'} (bare serve)`;
    return `${reg.harness}: ${surf}${adv && adv !== surf ? ` (advertises ${adv})` : ''}`;
  });
  return { id, ok: true, detail: [...new Set(parts)].join('; ') };
}

export async function checkSetupHarnessWiring(
  resolved: ResolvedHarnessTargets,
  cfg: GBrainConfig,
  liveServePid: number | null,
  gbrainHomeDir: string,
): Promise<VerifyCheck> {
  const id = 'harness_wiring';
  const failures: string[] = [];
  const details: string[] = [];
  const toProbe: TaggedRegistration[] = [...resolved.bareRegistrations];

  for (const { receipt, extras, reg } of resolved.receiptTargets) {
    if (receipt.status === 'prepared') {
      failures.push(`setup for ${receipt.harness} ('${receipt.name}') is incomplete (status: prepared) — re-run \`gbrain setup ${receipt.harness}\``);
      continue;
    }
    if (extras?.mcp_plugin) {
      const liveLane = enabledPluginLanes(receipt.name).find((l) => l.harness === receipt.harness);
      if (liveLane) {
        details.push(`${receipt.harness}: plugin '${liveLane.plugin}' enabled (config verified; start a session to check /mcp)`);
        continue;
      }
      if (!reg) {
        failures.push(`plugin '${extras.mcp_plugin}' recorded for ${receipt.harness} ('${receipt.name}') is no longer enabled — re-enable it or re-run \`gbrain setup ${receipt.harness}\``);
        continue;
      }
    }
    if (!reg) {
      const scopeHint = receipt.scope === 'project' && receipt.projectDir ? ` in project ${receipt.projectDir}` : '';
      failures.push(`setup receipt for ${receipt.harness} ('${receipt.name}'${scopeHint}) exists, but no MCP entry was found — re-run \`gbrain setup ${receipt.harness}\``);
      continue;
    }
    toProbe.push({ name: receipt.name, reg, expectedLauncher: extras?.launcher });
  }

  if (failures.length > 0) return { id, ok: false, detail: failures.join('; ') };
  if (toProbe.length === 0) {
    if (details.length > 0) return { id, ok: true, detail: details.join('; ') };
    return { id, ok: true, detail: 'no harness wired yet — run `gbrain setup claude-code` or `gbrain setup codex` to connect one' };
  }

  let allOk = true;
  const seenStdio = new Set<string>();
  let stdioProbed = 0;
  for (const { reg, expectedLauncher } of toProbe) {
    if (reg.kind === 'http') {
      const outcome = await probeHttpRegistration(reg, { remote: Boolean(cfg.remote_mcp) });
      if (!outcome.ok) allOk = false;
      details.push(`${reg.harness}: ${outcome.message}`);
      continue;
    }
    if (!isTrustedGbrainStdio(reg, expectedLauncher, gbrainHomeDir)) {
      allOk = false;
      details.push(`${reg.harness}: refusing to spawn unverified stdio command '${reg.command ?? ''}' — re-run \`gbrain setup ${reg.harness}\``);
      continue;
    }
    if (liveServePid !== null) {
      details.push(`${reg.harness}: live gbrain serve (PID ${liveServePid}) holds the brain`);
      continue;
    }
    const filteredEnv = safeRegEnv(reg.env);
    const sig = JSON.stringify([reg.command, reg.args ?? [], filteredEnv]);
    if (seenStdio.has(sig)) continue;
    seenStdio.add(sig);
    if (stdioProbed >= MAX_STDIO_PROBES) {
      details.push(`${reg.harness}: skipped stdio smoke (cap of ${MAX_STDIO_PROBES} distinct registrations reached)`);
      continue;
    }
    stdioProbed++;
    const outcome = await smokeStdioRegistration(
      { ...reg, env: filteredEnv },
      HARNESS_SMOKE_TIMEOUT_MS,
      { envBase: hookEnv(), recallArgs: { entity: '__gbrain_install_check__' }, cwd: trustedSmokeCwd(gbrainHomeDir) },
    );
    if (!outcome.ok) allOk = false;
    details.push(`${reg.harness}: ${outcome.message}`);
  }
  return { id, ok: allOk, detail: details.join('; ') };
}

function isInstructionsDeclined(harness: 'claude-code' | 'codex', scope?: 'user' | 'project', projectDir?: string): boolean {
  if (process.env.GBRAIN_AGENT_INSTRUCTIONS === '0') return true;
  const target = brainFirstTarget(harness, scope === 'project' && projectDir ? { scope: 'project', projectDir } : {});
  if ('error' in target) return false;
  const ledger = readBrainFirstLedger();
  return ledger.some((e) => e.harness === harness && e.path === target.path && e.status === 'declined');
}

export function checkSetupTurnHooks(resolved: ResolvedHarnessTargets): VerifyCheck {
  const id = 'turn_hook';
  if (process.env.GBRAIN_HOOKS === '0') {
    return { id, ok: true, warn: true, detail: 'GBRAIN_HOOKS=0 is set — per-turn hooks are disabled' };
  }
  type HookTarget = { harness: 'claude-code' | 'codex'; scope?: 'user' | 'project'; projectDir?: string; hooksDeclined: boolean };
  const targets: HookTarget[] = [];
  const seen = new Set<string>();
  for (const { receipt, extras } of resolved.receiptTargets) {
    if (receipt.status !== 'installed') continue;
    if (receipt.harness !== 'claude-code' && receipt.harness !== 'codex') continue;
    const key = `${receipt.harness}:${receipt.scope ?? 'user'}:${receipt.projectDir ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      harness: receipt.harness,
      scope: receipt.scope,
      projectDir: receipt.projectDir,
      hooksDeclined: extras?.consent?.wiring_scope?.value?.hooks === 'none',
    });
  }
  for (const { reg } of resolved.bareRegistrations) {
    if (reg.harness !== 'claude-code' && reg.harness !== 'codex') continue;
    const key = `${reg.harness}:user:`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ harness: reg.harness, scope: 'user', hooksDeclined: false });
  }
  if (targets.length === 0) return { id, ok: true, detail: 'no harness hooks installed' };

  const details: string[] = [];
  let allOk = true;
  for (const t of targets) {
    if (t.hooksDeclined) {
      details.push(`${t.harness}: hooks declined (--no-hooks)`);
      continue;
    }
    if (isInstructionsDeclined(t.harness, t.scope, t.projectDir)) {
      details.push(`${t.harness}: brain-first instructions declined (--no-instructions)`);
      continue;
    }
    const verdict = verifyTurnHook(t.harness, t.scope === 'project' && t.projectDir ? { projectDir: t.projectDir } : {});
    if (!verdict.ok) allOk = false;
    details.push(`${t.harness}: ${verdict.message}`);
  }
  return { id, ok: allOk, detail: details.join('; ') };
}
