/**
 * Dual-plane CLI handler for `facts.agent_noise_scrubber` and
 * `facts.extract_cron_jobs` (GST-5464, sb2-05: B1 + C1).
 *
 * Kept in a sibling module to avoid growing runConfig in src/commands/config.ts.
 * Writes the authoritative DB plane first, then mirrors to the selected host
 * brain's file plane (`~/.gbrain/config.json`) ONLY when the host brain is
 * selected (mounted-brain isolation). Never overwrites a corrupt/unreadable
 * host config file — initializes `{ engine: 'pglite' }` only on confirmed ENOENT.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { configPath, loadConfigFileOnly, saveConfig, type GBrainConfig } from '../../core/config.ts';
import { acquireNativeLock } from '../../core/persistence/native-lock.ts';
import {
  AGENT_NOISE_SCRUBBER_ENV,
  AGENT_NOISE_SCRUBBER_KEY,
  AGENT_NOISE_SCRUBBER_MODES,
  DEFAULT_EXTRACT_CRON_JOBS,
  DEFAULT_NOISE_SCRUBBER_MODE,
  EXTRACT_CRON_JOBS_KEY,
  NOISE_SCRUBBER_DUAL_PLANE_KEYS,
  parseExtractCronJobs,
  parseNoiseScrubberMode,
} from '../../core/facts/noise-scrubber-config.ts';

type NoiseScrubberLeaf = 'agent_noise_scrubber' | 'extract_cron_jobs';

function leafFor(key: string): NoiseScrubberLeaf {
  return key === AGENT_NOISE_SCRUBBER_KEY ? 'agent_noise_scrubber' : 'extract_cron_jobs';
}

function defaultFor(key: string): string {
  return key === AGENT_NOISE_SCRUBBER_KEY ? DEFAULT_NOISE_SCRUBBER_MODE : DEFAULT_EXTRACT_CRON_JOBS.raw;
}

function validateValue(key: string, value: string): string | null {
  if (key === AGENT_NOISE_SCRUBBER_KEY) {
    const mode = parseNoiseScrubberMode(value);
    if (!mode) {
      console.error(`[config] ${key} must be one of: ${AGENT_NOISE_SCRUBBER_MODES.join(' | ')} (got '${value}'). Nothing was written.`);
      return null;
    }
    return mode;
  }
  const policy = parseExtractCronJobs(value);
  if (!policy) {
    console.error(`[config] ${key} must be 'none', 'all', or a comma-separated list of cron job names (e.g. 'daily-digest,weekly_triage'; got '${value}'). Nothing was written.`);
    return null;
  }
  return policy.raw;
}

function cleanEmptyFactsSlot(cfg: GBrainConfig): void {
  if (cfg.facts && Object.keys(cfg.facts).length === 0) delete cfg.facts;
}

const MIRROR_LOCK_TIMEOUT_MS = 2_000;

/** Cross-process OS kernel lock (flock / LockFileEx; no unlink, no TTL takeover) serializing DB + host config.json mirror writes. */
async function withHostMirrorLock<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
  if (!enabled) return fn();
  const lockPath = resolve(dirname(configPath()), '.config-mirror.lock');
  const lock = await acquireNativeLock(lockPath, { timeoutMs: MIRROR_LOCK_TIMEOUT_MS });
  if (!lock) throw new Error(`timed out waiting for host config mirror lock (${lockPath})`);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

/**
 * Read the host config.json strictly: returns `{ cfg, existed: false }` ONLY on
 * ENOENT, and throws on any I/O or JSON parse error so a corrupt config file is
 * never silently clobbered with `{ engine: 'pglite' }`.
 */
function readHostConfigStrict(): { cfg: GBrainConfig; existed: boolean } {
  const path = configPath();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { cfg: { engine: 'pglite' } as GBrainConfig, existed: false };
    throw err;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return { cfg: parsed as GBrainConfig, existed: true };
}

/** Sweep matching noise-scrubber keys out of the host file mirror during `config unset --pattern`. */
export async function sweepNoiseScrubberFileMirror(
  prefix: string,
  hostBrainSelected: () => Promise<boolean>,
  engine?: BrainEngine,
  dbKeys?: string[],
): Promise<string[]> {
  const matches = [...NOISE_SCRUBBER_DUAL_PLANE_KEYS].filter((k) => k.startsWith(prefix));
  if (matches.length === 0) return [];
  const hostPlane = await hostBrainSelected();
  return withHostMirrorLock(hostPlane, async () => {
    if (engine) {
      for (const k of matches) {
        const deleted = await engine.unsetConfig(k);
        if (deleted > 0 && dbKeys && !dbKeys.includes(k)) dbKeys.push(k);
      }
    }
    if (!hostPlane) return [];
    const { cfg, existed } = readHostConfigStrict();
    if (!existed || !cfg.facts) return [];
    const swept: string[] = [];
    for (const k of matches) {
      const leaf = leafFor(k);
      if (leaf in cfg.facts) {
        delete cfg.facts[leaf];
        swept.push(k);
      }
    }
    if (swept.length > 0) {
      cleanEmptyFactsSlot(cfg);
      saveConfig(cfg);
    }
    return swept;
  });
}

async function handleGet(
  engine: BrainEngine,
  key: string,
  hostBrainSelected: () => Promise<boolean>,
): Promise<void> {
  const dbVal = key === AGENT_NOISE_SCRUBBER_KEY
    ? await engine.getConfig(AGENT_NOISE_SCRUBBER_KEY)
    : await engine.getConfig(EXTRACT_CRON_JOBS_KEY);
  const hostPlane = await hostBrainSelected();
  const fileVal = hostPlane ? loadConfigFileOnly()?.facts?.[leafFor(key)] : undefined;
  const envRaw = key === AGENT_NOISE_SCRUBBER_KEY ? process.env[AGENT_NOISE_SCRUBBER_ENV] : undefined;
  const envMode = envRaw ? parseNoiseScrubberMode(envRaw) : null;

  if (dbVal !== null && dbVal !== undefined) {
    console.log(dbVal);
    console.error(`[config] source: db plane (authoritative for this key)${envMode ? `; overridden in this process by ${AGENT_NOISE_SCRUBBER_ENV}=${envMode}` : ''}`);
    if (hostPlane && fileVal !== undefined && fileVal !== null && String(fileVal) !== String(dbVal)) {
      console.error(`[config] WARN: host file mirror disagrees ('${String(fileVal)}') — planes diverged; re-run: gbrain config set ${key} ${String(dbVal)}`);
    }
    return;
  }
  const fallback = envMode ?? defaultFor(key);
  console.log(fallback);
  console.error(
    envMode
      ? `[config] source: ${AGENT_NOISE_SCRUBBER_ENV} env (process-local override; DB key is unset)`
      : `[config] source: built-in default (DB key is unset; gbrain config set ${key} <value> overrides it)`,
  );
  if (hostPlane && fileVal !== undefined && fileVal !== null) {
    console.error(`[config] WARN: host file mirror has '${String(fileVal)}' while DB row is unset — planes diverged; re-run: gbrain config set ${key} ${String(fileVal)} or gbrain config unset ${key}`);
  }
}

async function handleSet(
  engine: BrainEngine,
  key: string,
  args: string[],
  hostBrainSelected: () => Promise<boolean>,
): Promise<void> {
  const tail = args.slice(2);
  const unknownFlags = tail.filter((a) => a.startsWith('-') && a !== '--force' && a !== '--yes');
  if (unknownFlags.length > 0) {
    for (const flag of unknownFlags) console.error(`[config] unknown flag: ${flag}`);
    console.error('[config] Nothing was written.');
    process.exit(1);
  }
  const values = tail.filter((a) => !a.startsWith('-'));
  if (values.length !== 1) {
    console.error(`Usage: gbrain config set ${key} <value>${values.length > 1 ? ` (unexpected extra argument: '${values[1]}')` : ''}`);
    process.exit(1);
  }
  const normalized = validateValue(key, values[0]!);
  if (!normalized) process.exit(1);

  const hostPlane = await hostBrainSelected();
  const exitCode = await withHostMirrorLock(hostPlane, async (): Promise<number> => {
    let hostCfg: GBrainConfig | null = null;
    if (hostPlane) {
      try {
        hostCfg = readHostConfigStrict().cfg;
      } catch (e) {
        console.error(`[config] ERROR: failed to read host config file (${e instanceof Error ? e.message : String(e)}).`);
        console.error('[config] Nothing was written — fix or repair config.json first.');
        return 1;
      }
    }
    try {
      await engine.setConfig(key, normalized);
    } catch (e) {
      console.error(`[config] ERROR: DB-plane write failed (${e instanceof Error ? e.message : String(e)}).`);
      console.error('[config] Nothing was written to the database or host file mirror.');
      return 1;
    }
    if (hostPlane && hostCfg) {
      try {
        const latest = readHostConfigStrict().cfg;
        latest.facts = { ...(latest.facts ?? {}), [leafFor(key)]: normalized };
        saveConfig(latest);
      } catch (e) {
        console.error(`[config] ERROR: DB plane updated to '${normalized}', but writing the host file mirror failed (${e instanceof Error ? e.message : String(e)}).`);
        console.error(`[config] Re-run: gbrain config set ${key} ${normalized} after fixing file permissions so engine-free hooks match.`);
        return 1;
      }
    } else if (!hostPlane) {
      console.log('[config] mounted brain selected — the machine-local mirror belongs to the host brain and is untouched (DB row only).');
    }
    console.log(`Set ${key} = ${normalized} (${hostPlane ? 'db + file planes' : 'db plane only — mounted brain'})`);
    return 0;
  });
  if (exitCode !== 0) process.exit(exitCode);
}

async function handleUnset(
  engine: BrainEngine,
  key: string,
  hostBrainSelected: () => Promise<boolean>,
): Promise<void> {
  const hostPlane = await hostBrainSelected();
  const outcome = await withHostMirrorLock(hostPlane, async (): Promise<{ exitCode: number; dbDeleted: number; fileHad: boolean }> => {
    let hostState: { cfg: GBrainConfig; existed: boolean } | null = null;
    if (hostPlane) {
      try {
        hostState = readHostConfigStrict();
      } catch (e) {
        console.error(`[config] ERROR: failed to read host config file (${e instanceof Error ? e.message : String(e)}).`);
        console.error('[config] Nothing was unset — fix or repair config.json first.');
        return { exitCode: 1, dbDeleted: 0, fileHad: false };
      }
    }
    let deleted = 0;
    try {
      deleted = await engine.unsetConfig(key);
    } catch (e) {
      console.error(`[config] ERROR: DB-plane delete failed (${e instanceof Error ? e.message : String(e)}).`);
      console.error('[config] Nothing was changed on the database or host file mirror.');
      return { exitCode: 1, dbDeleted: 0, fileHad: false };
    }
    let cleared = false;
    if (hostPlane && hostState?.existed) {
      const leaf = leafFor(key);
      try {
        const latest = readHostConfigStrict();
        if (latest.existed && latest.cfg.facts && leaf in latest.cfg.facts) {
          delete latest.cfg.facts[leaf];
          cleanEmptyFactsSlot(latest.cfg);
          saveConfig(latest.cfg);
          cleared = true;
        }
      } catch (e) {
        console.error(`[config] ERROR: DB row unset, but clearing host file mirror failed (${e instanceof Error ? e.message : String(e)}).`);
        return { exitCode: 1, dbDeleted: deleted, fileHad: false };
      }
    }
    return { exitCode: 0, dbDeleted: deleted, fileHad: cleared };
  });
  if (outcome.exitCode !== 0) process.exit(outcome.exitCode);
  const { dbDeleted, fileHad } = outcome;
  if (fileHad || dbDeleted > 0) {
    const planes = [dbDeleted > 0 ? 'db plane' : null, fileHad ? 'file plane' : null].filter(Boolean).join(' + ');
    console.log(`Unset ${key} (${planes})`);
    console.log(`${key} now uses its built-in default: ${defaultFor(key)}`);
    return;
  }
  console.error(`Config key not found: ${key}`);
  process.exit(1);
}

/**
 * Intercept `gbrain config get|set|unset` for the dual-plane noise-scrubber keys.
 * Returns true when handled.
 */
export async function handleNoiseScrubberConfigCli(
  engine: BrainEngine,
  args: string[],
  hostBrainSelected: () => Promise<boolean>,
): Promise<boolean> {
  const action = args[0];
  if (action !== 'get' && action !== 'set' && action !== 'unset') return false;
  if (action === 'unset' && args.includes('--pattern')) return false;
  const positionals = args.filter((a) => a !== '--raw');
  const key = positionals[1];
  if (!key || !NOISE_SCRUBBER_DUAL_PLANE_KEYS.has(key)) return false;

  if (action === 'get') {
    await handleGet(engine, key, hostBrainSelected);
    return true;
  }
  if (action === 'set') {
    await handleSet(engine, key, args, hostBrainSelected);
    return true;
  }
  await handleUnset(engine, key, hostBrainSelected);
  return true;
}
