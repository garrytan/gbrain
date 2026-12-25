/**
 * Host/filesystem/process delivery wrapper for retired-feature post-upgrade warnings.
 *
 * Keeps filesystem, env, and per-process dedupe out of src/core/ (GBRA-248) while
 * coordinating delivery across post-upgrade, CLI startup, MCP stdio/HTTP, and doctor.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { Notice } from '../core/agent-output.ts';
import { configDir, gbrainPath, loadConfigFileOnly, type GBrainConfig } from '../core/config.ts';
import {
  behaviorBrainKey,
  currentBrainId,
  takeHttpBehaviorNotice,
  takeLocalBehaviorNotice,
} from '../core/behavior-change-notice.ts';
import {
  CLIENT_ID_MAX,
  RETIRED_FEATURE_WARNINGS,
  RETIRED_HTTP_SHOWN_KEY,
  detectActiveRetiredFeaturesFromContext,
  formatRetiredFeatureLine,
  readRetiredHttpShown,
  recordRetiredHttpShown,
  retiredFeatureSignature,
  retiredFeaturesNotice,
  type ActiveRetiredFeature,
  type RetiredFeatureContext,
  type RetiredFeatureSpec,
} from '../core/retired-feature-warnings.ts';

type ConfigReadableEngine = Pick<BrainEngine, 'getConfig'> & Partial<Pick<BrainEngine, 'getAllConfig'>>;

function readSkillLoadingLedgerSafe(ledgerPath?: string): ReadonlyArray<{ mode?: unknown; status?: unknown; harness?: unknown }> | null {
  try {
    const file = ledgerPath ?? join(configDir(), 'skill-loading.json');
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries)) {
      return (parsed as { entries: Array<{ mode?: unknown; status?: unknown; harness?: unknown }> }).entries;
    }
    return null;
  } catch { // silent-read-ok: optional skill-loading ledger is absent on most hosts and unreadable files must not break startup
    return null;
  }
}

export interface DetectRetiredOpts {
  cfg?: GBrainConfig | null;
  env?: Readonly<Record<string, string | undefined>>;
  skillLoadingLedgerPath?: string;
  specs?: readonly RetiredFeatureSpec[];
}

async function loadBulkConfigSnapshot(engine: ConfigReadableEngine | null): Promise<Record<string, string> | null> {
  if (!engine || typeof engine.getAllConfig !== 'function') return null;
  // silent-read-ok: advisory retired-feature probe degrades to unset when a bulk config read fails
  return Promise.resolve(engine.getAllConfig()).catch(() => null);
}

async function detectWithSnapshot(
  engine: ConfigReadableEngine | null,
  opts: DetectRetiredOpts = {},
): Promise<{ active: ActiveRetiredFeature[]; snapshot: Record<string, string> | null }> {
  const snapshot = await loadBulkConfigSnapshot(engine);
  const dbCache = new Map<string, Promise<string | null>>();
  const getDb = (key: string): Promise<string | null> => {
    if (snapshot) return Promise.resolve(Object.prototype.hasOwnProperty.call(snapshot, key) ? snapshot[key]! : null);
    if (!engine) return Promise.resolve(null);
    let p = dbCache.get(key);
    if (!p) {
      // silent-read-ok: advisory retired-feature probe degrades to unset when a config read fails
      p = Promise.resolve(engine.getConfig(key)).catch(() => null);
      dbCache.set(key, p);
    }
    return p;
  };
  let hostCfg = opts.cfg;
  if (hostCfg === undefined) {
    try {
      hostCfg = loadConfigFileOnly();
    } catch { // silent-read-ok: missing or unreadable host config.json degrades to null during advisory notice check
      hostCfg = null;
    }
  }
  const ctx: RetiredFeatureContext = {
    getDb,
    hostCfg: hostCfg ?? null,
    env: opts.env ?? process.env,
    skillLoadingLedger: readSkillLoadingLedgerSafe(opts.skillLoadingLedgerPath),
  };
  const active = await detectActiveRetiredFeaturesFromContext(ctx, opts.specs ?? RETIRED_FEATURE_WARNINGS);
  return { active, snapshot };
}

/** Read-only, best-effort detection of every retired/retiring setting currently switched on for this brain. */
export async function detectActiveRetiredFeatures(
  engine: ConfigReadableEngine | null,
  opts: DetectRetiredOpts = {},
): Promise<ActiveRetiredFeature[]> {
  return (await detectWithSnapshot(engine, opts)).active;
}

/** Post-upgrade CLI banner: silent when no retired settings are active. */
export async function printRetiredFeaturesUpgradeNotice(
  engine: ConfigReadableEngine | null,
  cfg?: GBrainConfig | null,
  opts: { json?: boolean; warnings?: string[]; env?: Readonly<Record<string, string | undefined>>; log?: (line: string) => void } = {},
): Promise<ActiveRetiredFeature[]> {
  try {
    const active = await detectActiveRetiredFeatures(engine, { cfg, env: opts.env });
    if (active.length === 0) return [];
    const lines = active.map(item => `  - ${formatRetiredFeatureLine(item)}`);
    if (opts.warnings) {
      for (const item of active) opts.warnings.push(formatRetiredFeatureLine(item));
    }
    if (!opts.json) {
      const write = opts.log ?? ((line: string) => console.log(line));
      write('');
      write(`⚠ [gbrain] ${active.length} retired or retiring setting${active.length === 1 ? ' is' : 's are'} switched on on this brain:`);
      for (const line of lines) write(line);
      write('');
    }
    return active;
  } catch { // silent-read-ok: post-upgrade banner is advisory and never fails an upgrade
    return [];
  }
}

const handled = new Set<string>();
const HANDLED_MAX = 10_000;

function markHandled(key: string): boolean {
  if (handled.has(key)) return false;
  if (handled.size >= HANDLED_MAX) handled.delete(handled.values().next().value as string);
  handled.add(key);
  return true;
}

function specsCacheKey(specs?: readonly RetiredFeatureSpec[]): string {
  if (!specs || specs === RETIRED_FEATURE_WARNINGS) return 'default';
  return retiredFeatureSignature(specs);
}

/** Test seam: clear this process's delivery cache. */
export function __resetRetiredFeaturesNoticeForTests(): void {
  handled.clear();
}

function noticeDir(): string {
  return gbrainPath('notices', 'retired-features');
}

function claimLocalMarker(brainKey: string, channel: 'cli' | 'stdio', sig: string): 'claimed' | 'shown' | 'unwritable' {
  const path = join(noticeDir(), `${brainKey}.${channel}.${sig}.shown`);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${new Date().toISOString()}\n`, { mode: 0o600, flag: 'wx' });
    return 'claimed';
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'shown' : 'unwritable';
  }
}

export async function takeLocalRetiredFeaturesNotice(
  engine: ConfigReadableEngine,
  channel: 'cli' | 'stdio',
  opts: { cfg: GBrainConfig | null; brainKey?: string; env?: Readonly<Record<string, string | undefined>>; specs?: readonly RetiredFeatureSpec[] },
): Promise<Notice | null> {
  let key = '';
  try {
    const brainKey = opts.brainKey ?? behaviorBrainKey(opts.cfg, await currentBrainId());
    key = `${brainKey}|${channel}|${specsCacheKey(opts.specs)}`;
    if (!markHandled(key)) return null;
    const active = await detectActiveRetiredFeatures(engine, { cfg: opts.cfg, env: opts.env, specs: opts.specs });
    if (active.length === 0) return null;
    const sig = retiredFeatureSignature(active);
    if (claimLocalMarker(brainKey, channel, sig) === 'shown') return null;
    return retiredFeaturesNotice(active, { remote: false });
  } catch { // silent-read-ok: one-time notice delivery never fails a CLI or MCP call
    if (key) handled.delete(key);
    return null;
  }
}

export async function takeHttpRetiredFeaturesNotice(
  engine: ConfigReadableEngine & Pick<BrainEngine, 'setConfig'>,
  clientId: string | undefined,
  opts: { cfg: GBrainConfig | null; brainKey?: string; now?: number; env?: Readonly<Record<string, string | undefined>>; specs?: readonly RetiredFeatureSpec[] },
): Promise<Notice | null> {
  if (!clientId) return null;
  const client = clientId.slice(0, CLIENT_ID_MAX);
  let key = '';
  try {
    const brainKey = opts.brainKey ?? behaviorBrainKey(opts.cfg, await currentBrainId());
    key = `${brainKey}|http|${client}|${specsCacheKey(opts.specs)}`;
    if (!markHandled(key)) return null;
    const { active, snapshot } = await detectWithSnapshot(engine, { cfg: opts.cfg, env: opts.env, specs: opts.specs });
    if (active.length === 0) return null;
    const sig = retiredFeatureSignature(active);
    const raw = snapshot
      ? (Object.prototype.hasOwnProperty.call(snapshot, RETIRED_HTTP_SHOWN_KEY) ? snapshot[RETIRED_HTTP_SHOWN_KEY]! : null)
      // silent-read-ok: missing/unreadable delivery ledger treats this client as unseen and delivers once
      : await engine.getConfig(RETIRED_HTTP_SHOWN_KEY).catch(() => null);
    if (readRetiredHttpShown(raw)[client]?.sig === sig) return null;
    try {
      await engine.setConfig(RETIRED_HTTP_SHOWN_KEY, recordRetiredHttpShown(raw, client, sig, new Date(opts.now ?? Date.now()).toISOString()));
    } catch { /* deliver anyway */ }
    return retiredFeaturesNotice(active, { remote: true });
  } catch { // silent-read-ok: one-time remote notice delivery never fails an MCP tool call
    if (key) handled.delete(key);
    return null;
  }
}

/** Emit one-time behavior-change and retired-feature notices on CLI startup. */
export async function emitCliStartupNotices(
  engine: BrainEngine,
  cfg: GBrainConfig | null,
  write: (notice: Notice) => void,
): Promise<void> {
  const behavior = await takeLocalBehaviorNotice(engine, 'cli', { cfg });
  if (behavior) write(behavior);
  const retired = await takeLocalRetiredFeaturesNotice(engine, 'cli', { cfg });
  if (retired) write(retired);
}

/** Collect one-time behavior-change and retired-feature notices for an MCP session. */
export async function takeMcpSessionBehaviorAndRetiredNotices(
  engine: BrainEngine,
  transport: string | undefined,
  remote: boolean | undefined,
  clientId: string | undefined,
  cfg: GBrainConfig | null,
): Promise<Notice[]> {
  const out: Notice[] = [];
  if (transport === 'stdio' && remote !== false) {
    const behavior = await takeLocalBehaviorNotice(engine, 'stdio', { cfg });
    if (behavior) out.push(behavior);
    const retired = await takeLocalRetiredFeaturesNotice(engine, 'stdio', { cfg });
    if (retired) out.push(retired);
  } else if (transport === 'http') {
    const behavior = await takeHttpBehaviorNotice(engine, clientId, { cfg });
    if (behavior) out.push(behavior);
    const retired = await takeHttpRetiredFeaturesNotice(engine, clientId, { cfg });
    if (retired) out.push(retired);
  }
  return out;
}
