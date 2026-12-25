/**
 * `gbrain setup verify` — install verification for standard `gbrain setup` and
 * `gbrain init` brains (repo-less or repo-backed, keyless or keyed, works from
 * `$HOME` or any directory).
 *
 * Reuses the real write → sweep → graph → read → search → magic-moment → cleanup
 * round-trip from `core/bootstrap/verify.ts` without requiring bootstrap identity
 * files (`SOUL.md`/`USER.md`/`AGENTS.md`) or `brain/` write-through on repo-less
 * sources, then closes the engine and smoke-tests verified MCP registrations and
 * per-turn hooks. Leaves no probes and writes no `bootstrap/verify-*.json` files.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { gbrainPath, loadConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { adoptBrainFtsLanguage } from '../core/fts-language-stamp.ts';
import { createEngine } from '../core/engine-factory.ts';
import { resolveGbrainHome } from '../core/gbrain-home.ts';
import { peekLock } from '../core/pglite-lock.ts';
import { resolveSourceId } from '../core/source-resolver.ts';
import { detectCapabilities, renderCapabilityReport, type CapabilityReport } from '../core/capability.ts';
import { localSetupRecords, providerDeclineRecord, type LocalSetupRecord } from '../core/setup/local-receipts.ts';
import { readManifest, readReceiptState } from '../core/bootstrap/format.ts';
import { checkDoctorGreen, checkEmbeddingPlane, runRoundtrip, type VerifyCheck } from '../core/bootstrap/verify.ts';
import { chosenBrainEnv } from './setup-brain-layout.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';
import { probeHttpRegistration, redactRegistrationUrl } from './doctor/checks/harness-wiring.ts';
import {
  checkSetupHarnessWiring,
  checkSetupMcpSurface,
  checkSetupTurnHooks,
  readReceiptExtras,
  resolveSetupRegistrations,
  type ReceiptExtras,
} from './setup-verify-harness.ts';

export const SETUP_VERIFY_HELP = `gbrain setup verify — verify a gbrain setup or init install

Usage: gbrain setup verify [--json] [--source <id>] [--brain <id>]

Checks the configured brain from any directory (including $HOME): engine health,
active embedding plane, real write/sweep/graph/recall/magic-moment round-trip
(repo-less or repo-backed, probes removed afterwards), actual registered MCP
surface, verified MCP stdio/HTTP wiring smoke, and the per-turn hook.

Flags:
  --json         One JSON document on stdout (ok, mode, checks, capability).
  --source ID    Source to exercise for the round-trip (default: receipt source, else active source).
  --brain ID     Mounted brain id to verify (default: GBRAIN_BRAIN_ID, receipt brain_id, else host).
  --help, -h     Print this help.
`;

export interface SetupVerifyOpts {
  sourceId?: string;
  brainId?: string;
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

const BOOTSTRAP_WORKSPACE_MARKERS = ['SOUL.md', 'USER.md', 'brain', join('state', 'interview.json')];

/**
 * True when this install has setup connection receipt(s), NO bootstrap receipt
 * (including unreadable/newer receipts), and `ws` is not a bootstrap workspace.
 */
export function isSetupOnlyInstall(ws: string, gbrainHomeDir: string = resolveGbrainHome()): boolean {
  if (localSetupRecords(gbrainHomeDir).length === 0) return false;
  if (readManifest(ws).state !== 'absent') return false;
  if (readReceiptState(gbrainHomeDir).state !== 'absent') return false;
  return !BOOTSTRAP_WORKSPACE_MARKERS.some((rel) => existsSync(join(ws, rel)));
}

function pgliteLockFor(cfg: Pick<GBrainConfig, 'engine' | 'database_url' | 'database_path'>): ReturnType<typeof peekLock> | null {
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

/** The brain an installed receipt targets: its recorded brain_id, or the host brain (setup records no brain_id for the host). */
function receiptBrainPin(extras: ReceiptExtras | null | undefined): string {
  const pin = typeof extras?.brain_id === 'string' ? extras.brain_id.trim() : '';
  return pin || HOST_BRAIN_ID;
}

/** The brain to verify (null = host): an explicit choice, else the one brain every installed receipt pins; receipts that pin different brains, the host included, are a conflict. */
export function resolveRequestedBrainId(
  opts: SetupVerifyOpts,
  receipts: LocalSetupRecord[],
  extrasByPath: Map<string, ReceiptExtras | null>,
): { brainId: string | null; conflict: string | null } {
  const explicit = opts.brainId ?? chosenBrainEnv().GBRAIN_BRAIN_ID ?? process.env.GBRAIN_BRAIN_ID?.trim() ?? null;
  if (explicit) return { brainId: explicit === HOST_BRAIN_ID ? null : explicit, conflict: null };
  const pins = [...new Set(receipts.filter((r) => r.status === 'installed').map((r) => receiptBrainPin(extrasByPath.get(r.path))))];
  if (pins.length > 1) {
    return {
      brainId: null,
      conflict: `installed setup receipts pin different brains (${pins.join(', ')}) — pass --brain <id> to choose which one to verify`,
    };
  }
  return { brainId: !pins[0] || pins[0] === HOST_BRAIN_ID ? null : pins[0], conflict: null };
}

/** The source an installed receipt recorded for the brain being verified (null = host); a receipt for another brain never lends its source. */
export function receiptSourceForBrain(
  receipts: LocalSetupRecord[],
  extrasByPath: Map<string, ReceiptExtras | null>,
  brainId: string | null,
): string | undefined {
  return receipts
    .filter((r) => r.status === 'installed' && receiptBrainPin(extrasByPath.get(r.path)) === (brainId ?? HOST_BRAIN_ID))
    .map((r) => extrasByPath.get(r.path)?.source_id)
    .find((s): s is string => typeof s === 'string' && s.length > 0);
}

async function runEngineChecks(
  engine: BrainEngine,
  cfg: GBrainConfig | null,
  caps: CapabilityReport,
  declinedProviders: boolean,
  receiptSource: string | undefined,
  opts: SetupVerifyOpts,
  gbrainHomeDir: string,
  checks: VerifyCheck[],
): Promise<void> {
  const doctor = await checkDoctorGreen(engine);
  checks.push(doctor);
  if (!doctor.ok) {
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — engine probe failed (see doctor_green)' });
    return;
  }
  if (cfg && !declinedProviders) {
    const { configureGateway } = await import('../core/ai/gateway.ts');
    const { buildGatewayConfig } = await import('../core/ai/build-gateway-config.ts');
    configureGateway(buildGatewayConfig(cfg));
  }
  checks.push(await checkEmbeddingPlane(engine, caps));

  let sourceId = opts.sourceId ?? receiptSource ?? '';
  if (!sourceId) {
    try {
      sourceId = await resolveSourceId(engine, null);
    } catch (e) {
      checks.push({ id: 'roundtrip', ok: false, detail: `source resolution refused: ${(e as Error).message}` });
      return;
    }
  }
  const sourceRow = await engine.readSourceRow(sourceId);
  if (!sourceRow) {
    checks.push({
      id: 'roundtrip',
      ok: false,
      detail: `source '${sourceId}' is not registered in this brain — pass --source <id> or register it with \`gbrain sources add\``,
    });
    return;
  }
  if (sourceRow.archived) {
    checks.push({
      id: 'roundtrip',
      ok: false,
      detail: `source '${sourceId}' is archived — pass --source <active-id> or unarchive it before verifying`,
    });
    return;
  }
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

async function probeLocalOrMountedEngine(
  cfg: GBrainConfig,
  brainId: string | null,
  caps: CapabilityReport,
  declinedProviders: boolean,
  receiptSource: string | undefined,
  opts: SetupVerifyOpts,
  gbrainHomeDir: string,
  checks: VerifyCheck[],
): Promise<number | null> {
  if (brainId) {
    let registry: Awaited<ReturnType<typeof import('../core/brain-registry.ts').loadRegistry>> | null = null;
    try {
      const { loadRegistry } = await import('../core/brain-registry.ts');
      registry = loadRegistry();
      const mount = registry.listMounts().find((m) => m.id === brainId);
      if (mount) {
        const lock = pgliteLockFor({ engine: mount.engine, database_url: mount.database_url, database_path: mount.database_path });
        if (lock?.held && lock.isServe && lock.pid !== undefined) {
          checks.push({ id: 'doctor_green', ok: true, warn: true, detail: `live gbrain serve (PID ${lock.pid}) holds mounted brain '${brainId}'` });
          checks.push({ id: 'roundtrip', ok: false, detail: `skipped — live gbrain serve (PID ${lock.pid}) holds the PGLite lock on '${brainId}'; close agent sessions and re-run \`gbrain setup verify --brain ${brainId}\`` });
          return lock.pid;
        }
      }
      const handle = await registry.getBrain(brainId);
      await runEngineChecks(handle.engine, cfg, caps, declinedProviders, receiptSource, opts, gbrainHomeDir, checks);
    } catch (e) {
      checks.push({ id: 'doctor_green', ok: false, detail: `mounted brain '${brainId}' connect failed: ${(e as Error).message}` });
      checks.push({ id: 'roundtrip', ok: false, detail: `skipped — mounted brain '${brainId}' connect failed` });
    } finally {
      if (registry) {
        try { await registry.disconnectAll(); } catch { /* best effort disconnect before MCP smoke */ }
      }
    }
    return null;
  }

  const pgliteLock = pgliteLockFor(cfg);
  if (pgliteLock?.held && pgliteLock.isServe && pgliteLock.pid !== undefined) {
    checks.push({
      id: 'doctor_green',
      ok: true,
      warn: true,
      detail: `live gbrain serve (PID ${pgliteLock.pid}) holds the PGLite lock — close agent sessions to run the direct DB round-trip`,
    });
    checks.push({
      id: 'roundtrip',
      ok: false,
      detail: `skipped — live gbrain serve (PID ${pgliteLock.pid}) holds the PGLite lock; close agent sessions and re-run \`gbrain setup verify\``,
    });
    return pgliteLock.pid;
  }

  let engine: BrainEngine | null = null;
  let connected = false;
  try {
    const engineConfig = toEngineConfig(cfg);
    engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    connected = true;
    await adoptBrainFtsLanguage(engine);
    await runEngineChecks(engine, cfg, caps, declinedProviders, receiptSource, opts, gbrainHomeDir, checks);
  } catch (e) {
    checks.push({ id: 'doctor_green', ok: false, detail: `engine connect failed: ${(e as Error).message}` });
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — engine connect failed' });
  } finally {
    if (connected && engine) {
      try { await engine.disconnect(); } catch { /* best effort disconnect before MCP stdio smoke */ }
    }
  }
  return null;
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
  const resolved = resolveSetupRegistrations(receipts, extrasByPath);
  const { brainId, conflict: brainConflict } = resolveRequestedBrainId(opts, receipts, extrasByPath);

  let liveServePid: number | null = null;

  if (configError) {
    checks.push({ id: 'doctor_green', ok: false, detail: `config unreadable: ${configError}` });
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — config unreadable' });
  } else if (brainConflict) {
    checks.push({ id: 'doctor_green', ok: false, detail: brainConflict });
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — ambiguous brain mount' });
  } else if (!cfg) {
    checks.push({
      id: 'doctor_green',
      ok: false,
      detail: 'no brain configured — run `gbrain setup claude-code`, `gbrain setup codex`, or `gbrain init --pglite --no-embedding` first',
    });
    checks.push({ id: 'roundtrip', ok: false, detail: 'skipped — no brain configured' });
  } else if (cfg.remote_mcp && !brainId) {
    const probe = await probeHttpRegistration(
      { harness: 'claude-code', source: 'config.json', kind: 'http', url: cfg.remote_mcp.mcp_url },
      { remote: true },
    );
    checks.push({
      id: 'doctor_green',
      ok: probe.ok,
      detail: probe.ok
        ? `thin-client endpoint reachable (${redactRegistrationUrl(cfg.remote_mcp.mcp_url)}) — ${probe.message}`
        : `thin-client endpoint unreachable (${redactRegistrationUrl(cfg.remote_mcp.mcp_url)}): ${probe.message}`,
    });
  } else {
    const receiptSource = receiptSourceForBrain(receipts, extrasByPath, brainId);
    liveServePid = await probeLocalOrMountedEngine(cfg, brainId, caps, declinedProviders, receiptSource, opts, gbrainHomeDir, checks);
  }

  checks.push({ id: 'capability_report', ok: true, detail: `${caps.mode} mode / ${caps.search} search` });
  checks.push(checkSetupMcpSurface(resolved));
  if (cfg) {
    checks.push(await checkSetupHarnessWiring(resolved, cfg, liveServePid, gbrainHomeDir));
    checks.push(checkSetupTurnHooks(resolved));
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

function parseVerifyArgs(args: string[]): { help: boolean; json: boolean; sourceId?: string; brainId?: string } | string {
  let help = false;
  let json = false;
  let sourceId: string | undefined;
  let brainId: string | undefined;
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
    } else if (a === '--brain') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) return '--brain requires a value';
      brainId = next;
      i++;
    } else {
      return `unknown argument '${a}' (usage: gbrain setup verify [--json] [--source <id>] [--brain <id>])`;
    }
  }
  return { help, json, sourceId, brainId };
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
  const result = await verifySetupInstall({ sourceId: parsed.sourceId, brainId: parsed.brainId });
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
