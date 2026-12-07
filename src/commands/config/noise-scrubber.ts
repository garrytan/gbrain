/**
 * Dual-plane CLI handler for `facts.agent_noise_scrubber` and
 * `facts.extract_cron_jobs` (GST-5464, sb2-05: B1 + C1).
 *
 * Kept in a sibling module to avoid growing runConfig in src/commands/config.ts.
 * Mirrors writes to the host brain's file plane (`~/.gbrain/config.json`) ONLY
 * when the host brain is selected (mounted-brain isolation) and fails loudly if
 * either the file mirror or authoritative DB write fails.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { loadConfig, loadConfigFileOnly, saveConfig, type GBrainConfig } from '../../core/config.ts';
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
    console.error(`[config] ${key} must be 'none', 'all', or a comma-separated list of slugified cron job names (e.g. 'daily-digest,weekly-triage'; got '${value}'). Nothing was written.`);
    return null;
  }
  return policy.raw;
}

function cleanEmptyFactsSlot(cfg: GBrainConfig): void {
  if (cfg.facts && Object.keys(cfg.facts).length === 0) delete cfg.facts;
}

/** Sweep matching noise-scrubber keys out of the host file mirror during `config unset --pattern`. */
export async function sweepNoiseScrubberFileMirror(
  prefix: string,
  hostBrainSelected: () => Promise<boolean>,
): Promise<string[]> {
  const matches = [...NOISE_SCRUBBER_DUAL_PLANE_KEYS].filter((k) => k.startsWith(prefix));
  if (matches.length === 0 || !(await hostBrainSelected())) return [];
  const cfg = loadConfigFileOnly();
  if (!cfg?.facts) return [];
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
}

async function handleGet(engine: BrainEngine, key: string): Promise<void> {
  const dbVal = key === AGENT_NOISE_SCRUBBER_KEY
    ? await engine.getConfig(AGENT_NOISE_SCRUBBER_KEY)
    : await engine.getConfig(EXTRACT_CRON_JOBS_KEY);
  const filePlane = loadConfig();
  const fileVal = filePlane?.facts?.[leafFor(key)];
  const envRaw = key === AGENT_NOISE_SCRUBBER_KEY ? process.env[AGENT_NOISE_SCRUBBER_ENV] : undefined;
  const envMode = envRaw ? parseNoiseScrubberMode(envRaw) : null;

  if (dbVal !== null && dbVal !== undefined) {
    console.log(dbVal);
    console.error(`[config] source: db plane (authoritative for this key)${envMode ? `; overridden in this process by ${AGENT_NOISE_SCRUBBER_ENV}=${envMode}` : ''}`);
    if (fileVal !== undefined && fileVal !== null && String(fileVal) !== String(dbVal)) {
      console.error(`[config] WARN: file mirror disagrees ('${String(fileVal)}') — planes diverged; re-run: gbrain config set ${key} ${String(dbVal)}`);
    }
    return;
  }
  if (fileVal !== undefined && fileVal !== null) {
    console.log(String(fileVal));
    console.error(`[config] source: file mirror (no DB row)${envMode ? `; overridden in this process by ${AGENT_NOISE_SCRUBBER_ENV}=${envMode}` : ''}`);
    return;
  }
  const fallback = envMode ?? defaultFor(key);
  console.log(fallback);
  console.error(
    envMode
      ? `[config] source: ${AGENT_NOISE_SCRUBBER_ENV} env (process-local override; config key is unset)`
      : `[config] source: built-in default (unset; gbrain config set ${key} <value> overrides it)`,
  );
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
  const rawValue = tail.find((a) => !a.startsWith('-'));
  if (!rawValue) {
    console.error(`Usage: gbrain config set ${key} <value>`);
    process.exit(1);
  }
  const normalized = validateValue(key, rawValue);
  if (!normalized) process.exit(1);

  const hostPlane = await hostBrainSelected();
  if (hostPlane) {
    try {
      const cfg = (loadConfigFileOnly() ?? { engine: 'pglite' }) as GBrainConfig;
      cfg.facts = { ...(cfg.facts ?? {}), [leafFor(key)]: normalized };
      saveConfig(cfg);
    } catch (e) {
      console.error(`[config] ERROR: failed to write host file mirror (${e instanceof Error ? e.message : String(e)}).`);
      console.error('[config] Nothing was written to the database — re-run after fixing file permissions.');
      process.exit(1);
    }
  } else {
    console.log('[config] mounted brain selected — the machine-local mirror belongs to the host brain and is untouched (DB row only).');
  }
  try {
    await engine.setConfig(key, normalized);
  } catch (e) {
    console.error(`[config] ERROR: ${hostPlane ? 'file plane written but ' : ''}the DB-plane write failed (${e instanceof Error ? e.message : String(e)}).`);
    console.error('[config] The authoritative runtime value is UNCHANGED — re-run this command once the database is reachable.');
    process.exit(1);
  }
  console.log(`Set ${key} = ${normalized} (${hostPlane ? 'file + db planes' : 'db plane only — mounted brain'})`);
}

async function handleUnset(
  engine: BrainEngine,
  key: string,
  hostBrainSelected: () => Promise<boolean>,
): Promise<void> {
  const hostPlane = await hostBrainSelected();
  let fileHad = false;
  if (hostPlane) {
    try {
      const cfg = loadConfigFileOnly();
      const leaf = leafFor(key);
      if (cfg?.facts && leaf in cfg.facts) {
        delete cfg.facts[leaf];
        cleanEmptyFactsSlot(cfg);
        saveConfig(cfg);
        fileHad = true;
      }
    } catch (e) {
      console.error(`[config] ERROR: failed to clear host file mirror (${e instanceof Error ? e.message : String(e)}).`);
      process.exit(1);
    }
  }
  let dbDeleted = 0;
  try {
    dbDeleted = await engine.unsetConfig(key);
  } catch (e) {
    console.error(`[config] ERROR: ${fileHad ? 'file plane cleared but ' : ''}the DB-plane delete failed (${e instanceof Error ? e.message : String(e)}).`);
    console.error('[config] The authoritative runtime value is UNCHANGED — re-run this command once the database is reachable.');
    process.exit(1);
  }
  if (fileHad || dbDeleted > 0) {
    const planes = [fileHad ? 'file plane' : null, dbDeleted > 0 ? 'db plane' : null].filter(Boolean).join(' + ');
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
    await handleGet(engine, key);
    return true;
  }
  if (action === 'set') {
    await handleSet(engine, key, args, hostBrainSelected);
    return true;
  }
  await handleUnset(engine, key, hostBrainSelected);
  return true;
}
