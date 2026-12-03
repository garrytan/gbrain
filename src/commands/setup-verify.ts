/**
 * `gbrain setup verify` — install verification for standard `gbrain setup` and
 * `gbrain init` brains (repo-less or repo-backed, keyless or keyed, works from
 * `$HOME` or any directory).
 *
 * Reuses the real write → sweep → graph → read → search → magic-moment → cleanup
 * round-trip from `core/bootstrap/verify.ts` without requiring bootstrap identity
 * files (`SOUL.md`/`USER.md`/`AGENTS.md`) or `brain/` write-through on repo-less
 * sources, then closes the engine and smoke-tests the registered MCP server and
 * per-turn hook. Leaves no probes and writes no `bootstrap/verify-*.json` files.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gbrainPath, loadConfig, loadConfigFileOnly, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { createEngine } from '../core/engine-factory.ts';
import { resolveGbrainHome } from '../core/gbrain-home.ts';
import { realpathOrResolve } from '../core/path-confine.ts';
import { peekLock } from '../core/pglite-lock.ts';
import { resolveSourceId } from '../core/source-resolver.ts';
import { detectCapabilities, renderCapabilityReport, type CapabilityReport } from '../core/capability.ts';
import { registeredAdvertise, registeredSurface } from '../core/mcp-registration.ts';
import { localSetupRecords, providerDeclineRecord, type LocalSetupRecord } from '../core/setup/local-receipts.ts';
import { verifyTurnHook } from '../core/setup/turn-hook-check.ts';
import { readManifest, readReceipt } from '../core/bootstrap/format.ts';
import { checkDoctorGreen, checkEmbeddingPlane, runRoundtrip, type VerifyCheck } from '../core/bootstrap/verify.ts';
import {
  probeHttpRegistration,
  readHarnessRegistrations,
  redactRegistrationUrl,
  smokeStdioRegistration,
  type HarnessRegistration,
} from './doctor/checks/harness-wiring.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';

export const SETUP_VERIFY_HELP = `gbrain setup verify — verify a gbrain setup or init install

Usage: gbrain setup verify [--json] [--source <id>]

Checks the configured brain from any directory (including $HOME): engine health,
active embedding plane, real write/sweep/graph/recall/magic-moment round-trip
(repo-less or repo-backed, probes removed afterwards), actual registered MCP
surface, MCP stdio/HTTP wiring smoke, and the per-turn hook.

Flags:
  --json         One JSON document on stdout (ok, mode, checks, capability).
  --source ID    Source to exercise for the round-trip (default: receipt source, else default).
  --help, -h     Print this help.
`;

export interface SetupVerifyOpts {
  sourceId?: string;
  gbrainHomeDir?: string;
  capabilities?: CapabilityReport;
  sweepBudgetMs?: number;
}

export interface SetupVerifyReport {
  ok: boolean;
  mode: 'setup';
  checks: VerifyCheck[];
  capability: CapabilityReport;
  report: string;
}

interface ReceiptExtras {
  source_id?: string | null;
  mcp_plugin?: string;
  consent?: { wiring_scope?: { value?: { hooks?: string } } };
}

interface TaggedRegistration {
  name: string;
  reg: HarnessRegistration;
}

const BOOTSTRAP_WORKSPACE_MARKERS = ['SOUL.md', 'USER.md', 'brain', join('state', 'interview.json')];

function readReceiptExtras(path: string): ReceiptExtras | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ReceiptExtras;
  } catch { // silent-read-ok: receipt was already validated by localSetupRecords; unreadable extras fall back to defaults
    return null;
  }
}

/**
 * True when this install has setup connection receipt(s) and `ws` is not a
 * bootstrap workspace — lets `gbrain bootstrap verify` (with no explicit
 * `--workspace`) delegate cleanly to `gbrain setup verify` instead of refusing
 * `$HOME` or failing on missing bootstrap identity files.
 */
export function isSetupOnlyInstall(ws: string, gbrainHomeDir: string = resolveGbrainHome()): boolean {
  if (localSetupRecords(gbrainHomeDir).length === 0) return false;
  if (readManifest(ws).state !== 'absent') return false;
  const resolvedWs = realpathOrResolve(ws);
  try {
    const boot = readReceipt(gbrainHomeDir);
    if (boot && realpathOrResolve(boot.workspace_dir) === resolvedWs) return false;
  } catch { // silent-read-ok: unreadable bootstrap receipt is treated as absent for setup-only detection
  }
  return !BOOTSTRAP_WORKSPACE_MARKERS.some((rel) => existsSync(join(ws, rel)));
}

function pgliteLockFor(cfg: GBrainConfig): ReturnType<typeof peekLock> | null {
  if (cfg.database_url) return null;
  const kind = cfg.engine;
  switch (kind) {
    case 'pglite': return peekLock(cfg.database_path ?? gbrainPath('brain.pglite'));
    case 'postgres':
    case 'rust':
      return null;
    default: { const unreachable: never = kind; return unreachable; }
  }
}

function collectRegistrations(receipts: LocalSetupRecord[]): TaggedRegistration[] {
  const names = [...new Set(['gbrain', ...receipts.map((r) => r.name)])];
  const seen = new Set<string>();
  const out: TaggedRegistration[] = [];
  for (const name of names) {
    for (const reg of readHarnessRegistrations(name)) {
      const key = `${reg.harness}:${name}:${reg.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, reg });
    }
  }
  return out;
}

function checkSetupMcpSurface(regs: TaggedRegistration[]): VerifyCheck {
  const id = 'mcp_surface';
  let cfgSurface: string | undefined;
  try {
    cfgSurface = loadConfigFileOnly()?.mcp_surface;
  } catch (e) {
    return { id, ok: true, warn: true, detail: `mcp_surface config unreadable: ${(e as Error).message}` };
  }
  if (regs.length === 0) {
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
  return { id, ok: true, detail: parts.join('; ') };
}

async function checkSetupHarnessWiring(
  receipts: LocalSetupRecord[],
  extrasByPath: Map<string, ReceiptExtras | null>,
  regs: TaggedRegistration[],
  cfg: GBrainConfig | null,
  liveServePid: number | null,
): Promise<VerifyCheck> {
  const id = 'harness_wiring';
  const missingReceipts: string[] = [];
  const pluginLanes: string[] = [];
  for (const r of receipts) {
    if (r.status !== 'installed') continue;
    const extras = extrasByPath.get(r.path);
    if (extras?.mcp_plugin) {
      pluginLanes.push(`${r.harness}: served by plugin '${extras.mcp_plugin}'`);
      continue;
    }
    const matched = regs.some((entry) => entry.reg.harness === r.harness && entry.name === r.name);
    if (!matched) {
      missingReceipts.push(`setup receipt for ${r.harness} ('${r.name}') exists, but no MCP entry was found — re-run \`gbrain setup ${r.harness}\``);
    }
  }
  if (missingReceipts.length > 0) {
    return { id, ok: false, detail: missingReceipts.join('; ') };
  }
  if (regs.length === 0) {
    if (pluginLanes.length > 0) return { id, ok: true, detail: pluginLanes.join('; ') };
    return { id, ok: true, detail: 'no harness wired yet — run `gbrain setup claude-code` or `gbrain setup codex` to connect one' };
  }
  const details: string[] = [...pluginLanes];
  let allOk = true;
  for (const { reg } of regs) {
    if (reg.kind === 'stdio') {
      if (liveServePid !== null) {
        details.push(`${reg.harness}: live gbrain serve (PID ${liveServePid}) holds the brain`);
        continue;
      }
      const outcome = await smokeStdioRegistration(reg);
      if (!outcome.ok) allOk = false;
      details.push(`${reg.harness}: ${outcome.message}`);
    } else {
      const outcome = await probeHttpRegistration(reg, { remote: Boolean(cfg?.remote_mcp) });
      if (!outcome.ok) allOk = false;
      details.push(`${reg.harness}: ${outcome.message}`);
    }
  }
  return { id, ok: allOk, detail: details.join('; ') };
}

function checkSetupTurnHooks(
  receipts: LocalSetupRecord[],
  extrasByPath: Map<string, ReceiptExtras | null>,
  regs: TaggedRegistration[],
): VerifyCheck {
  const id = 'turn_hook';
  if (process.env.GBRAIN_HOOKS === '0') {
    return { id, ok: true, warn: true, detail: 'GBRAIN_HOOKS=0 is set — per-turn hooks are disabled' };
  }
  const harnesses = [...new Set([
    ...receipts.filter((r) => r.status === 'installed').map((r) => r.harness),
    ...regs.map((r) => r.reg.harness),
  ])].filter((h) => h === 'claude-code' || h === 'codex');

  if (harnesses.length === 0) {
    return { id, ok: true, detail: 'no harness hooks installed' };
  }
  const details: string[] = [];
  let allOk = true;
  for (const harness of harnesses) {
    const rec = receipts.find((r) => r.harness === harness && r.status === 'installed');
    const extras = rec ? extrasByPath.get(rec.path) : null;
    if (extras?.consent?.wiring_scope?.value?.hooks === 'none') {
      details.push(`${harness}: hooks declined (--no-hooks)`);
      continue;
    }
    const verdict = verifyTurnHook(harness, rec?.scope === 'project' && rec.projectDir ? { projectDir: rec.projectDir } : {});
    if (!verdict.ok) allOk = false;
    details.push(`${harness}: ${verdict.message}`);
  }
  return { id, ok: allOk, detail: details.join('; ') };
}

export async function verifySetupInstall(opts: SetupVerifyOpts = {}): Promise<SetupVerifyReport> {
  const gbrainHomeDir = opts.gbrainHomeDir ?? resolveGbrainHome();
  const checks: VerifyCheck[] = [];
  let cfg: GBrainConfig | null = null;
  let configError: string | null = null;
  try {
    cfg = loadConfig();
  } catch (e) {
    configError = (e as Error).message;
  }

  const declinedProviders = providerDeclineRecord(gbrainHomeDir) !== null;
  const caps = opts.capabilities ?? detectCapabilities({ config: cfg, env: declinedProviders ? {} : process.env });
  const receipts = localSetupRecords(gbrainHomeDir);
  const extrasByPath = new Map<string, ReceiptExtras | null>(receipts.map((r) => [r.path, readReceiptExtras(r.path)]));
  const regs = collectRegistrations(receipts);

  let liveServePid: number | null = null;

  if (configError) {
    checks.push({ id: 'doctor_green', ok: false, detail: `config unreadable: ${configError}` });
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — config unreadable' });
  } else if (!cfg) {
    checks.push({
      id: 'doctor_green',
      ok: false,
      detail: 'no brain configured — run `gbrain setup claude-code`, `gbrain setup codex`, or `gbrain init --pglite --no-embedding` first',
    });
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — no brain configured' });
  } else if (cfg.remote_mcp) {
    checks.push({
      id: 'doctor_green',
      ok: true,
      detail: `thin-client mode (${redactRegistrationUrl(cfg.remote_mcp.mcp_url)}) — local DB round-trip skipped; run \`gbrain mcp verify\` for remote checks`,
    });
  } else {
    const pgliteLock = pgliteLockFor(cfg);
    if (pgliteLock?.held && pgliteLock.isServe && pgliteLock.pid !== undefined) {
      liveServePid = pgliteLock.pid;
      checks.push({
        id: 'doctor_green',
        ok: true,
        warn: true,
        detail: `live gbrain serve (PID ${liveServePid}) holds the PGLite lock — close agent sessions to run the direct DB round-trip`,
      });
      checks.push({
        id: 'roundtrip',
        ok: false,
        detail: `skipped — live gbrain serve (PID ${liveServePid}) holds the PGLite lock; close agent sessions and re-run \`gbrain setup verify\``,
      });
    } else {
      const engineConfig = toEngineConfig(cfg);
      const engine = await createEngine(engineConfig);
      let connected = false;
      try {
        await engine.connect(engineConfig);
        connected = true;
        const doctor = await checkDoctorGreen(engine);
        checks.push(doctor);
        if (doctor.ok) {
          const receiptSource = receipts
            .map((r) => extrasByPath.get(r.path)?.source_id)
            .find((s): s is string => typeof s === 'string' && s.length > 0);
          let sourceId = opts.sourceId ?? receiptSource ?? 'default';
          if (!opts.sourceId && !receiptSource) {
            try {
              sourceId = await resolveSourceId(engine, null);
            } catch {
              // silent-read-ok: default source fallback when source resolver finds no explicit binding
              sourceId = 'default';
            }
          }
          checks.push(await checkEmbeddingPlane(engine, caps));
          const sourceRow = await engine.getSource(sourceId);
          if (!sourceRow) {
            checks.push({
              id: 'roundtrip',
              ok: false,
              detail: `source '${sourceId}' is not registered in this brain — pass --source <id> or register it with \`gbrain sources add\``,
            });
          } else {
            const localPath = sourceRow.local_path ?? null;
            const rt = await runRoundtrip(engine, localPath ?? '', sourceId, {
              gbrainHomeDir,
              capabilities: caps,
              repoLess: !localPath,
              brainDir: localPath,
              sweepBudgetMs: opts.sweepBudgetMs,
            });
            checks.push(...rt.checks);
          }
        } else {
          checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — engine probe failed (see doctor_green)' });
        }
      } catch (e) {
        checks.push({ id: 'doctor_green', ok: false, detail: `engine connect failed: ${(e as Error).message}` });
        checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — engine connect failed' });
      } finally {
        if (connected) {
          try {
            await engine.disconnect();
          } catch {
            /* best effort disconnect before MCP stdio smoke */
          }
        }
      }
    }
  }

  checks.push({ id: 'capability_report', ok: true, detail: `${caps.mode} mode / ${caps.search} search` });
  checks.push(checkSetupMcpSurface(regs));
  if (cfg) {
    checks.push(await checkSetupHarnessWiring(receipts, extrasByPath, regs, cfg, liveServePid));
    checks.push(checkSetupTurnHooks(receipts, extrasByPath, regs));
  }

  const ok = checks.every((c) => c.ok || c.warn === true);
  const ts = new Date().toISOString();
  const lines: string[] = [`gbrain setup verify — ${ok ? 'PASS' : 'FAIL'} (${ts})`];
  for (const c of checks) {
    const mark = c.ok && !c.warn ? 'ok  ' : c.warn ? 'warn' : 'FAIL';
    lines.push(`  [${mark}] ${c.id}: ${c.detail}`);
  }
  lines.push('');
  lines.push(renderCapabilityReport(caps));
  if (!ok) {
    lines.push('');
    lines.push('Fix the FAIL checks above and re-run `gbrain setup verify`.');
  }

  return { ok, mode: 'setup', checks, capability: caps, report: lines.join('\n') };
}

function parseVerifyArgs(args: string[]): { help: boolean; json: boolean; sourceId?: string } | string {
  let help = false;
  let json = false;
  let sourceId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h' || a === 'help') {
      help = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--source') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) return '--source requires a value';
      sourceId = next;
      i++;
    } else {
      return `unknown argument '${a}' (usage: gbrain setup verify [--json] [--source <id>])`;
    }
  }
  return { help, json, sourceId };
}

export async function runSetupVerify(
  args: string[],
  opts: { delegatedFromBootstrap?: boolean } = {},
): Promise<number> {
  const parsed = parseVerifyArgs(args);
  if (typeof parsed === 'string') {
    process.stderr.write(`gbrain setup verify: ${parsed}\n`);
    return 2;
  }
  if (parsed.help) {
    console.log(SETUP_VERIFY_HELP);
    return 0;
  }
  const result = await verifySetupInstall({ sourceId: parsed.sourceId });
  if (parsed.json) {
    await writeJsonDocument(
      `${JSON.stringify({ ok: result.ok, mode: result.mode, checks: result.checks, capability: result.capability }, null, 2)}\n`,
      (t) => process.stdout.write(t),
    );
  } else {
    if (opts.delegatedFromBootstrap) {
      console.log('Setup install detected (no bootstrap workspace) — running `gbrain setup verify`.');
    }
    console.log(result.report);
  }
  return result.ok ? 0 : 1;
}
