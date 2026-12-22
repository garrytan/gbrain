/**
 * `gbrain init` on a brain whose config already names an engine. Bare `init` used to route every engine that is
 * not postgres/supabase into the PGLite branch, which rewrote `engine: 'rust'` to `pglite`, and `--non-interactive`
 * skipped that branch and demanded `--url`. An explicit engine flag (`--pglite`, `--supabase`, `--url`,
 * `--prefer-postgres`) still chooses the engine; this only decides what happens when none is given.
 */
import { dirname } from 'node:path';
import { exitCliError } from '../cli/cli-error.ts';
import { configPath, gbrainPath, isThinClient, type GBrainConfig } from '../core/config.ts';
import { OperationError } from '../core/ops/contract.ts';
import { inspectPgliteDatabasePath } from '../core/pglite-path-inspect.ts';
import { pgliteLockDirFor } from '../core/pglite-lock.ts';
import type { readInitConfigState } from '../core/agent-install/init-state.ts';
import { setInitJsonResult } from './init-json.ts';

/** The engines whose brain lives on this machine; a postgres config keeps its own preservation path in init.ts. */
const LOCAL_ENGINES: readonly string[] = ['rust', 'pglite'];

/** The engine a config file selects, by `loadConfig`'s rule: a file without `engine` is PGLite when it names a path, else Postgres. Undefined when it names no brain. */
export function configuredEngine(config: Partial<GBrainConfig> | null): GBrainConfig['engine'] | undefined {
  return config?.engine || (config?.database_path ? 'pglite' : config?.database_url ? 'postgres' : undefined);
}

/** The existing config when it names one of `engines` (rust or pglite) and no engine flag overrides it, else null. */
export function keptEngineConfig(state: ReturnType<typeof readInitConfigState>, explicitEngineChoice: boolean, engines = LOCAL_ENGINES): GBrainConfig | null {
  if (explicitEngineChoice || state.kind !== 'present' || isThinClient(state.config)) return null;
  return engines.includes(configuredEngine(state.config) ?? '') ? state.config : null;
}

/** A configured Rust brain is reported and left alone: init never opens the Rust store or rewrites its config. */
export function reportKeptRustBrain(config: GBrainConfig, jsonOutput: boolean): void {
  if (jsonOutput) {
    setInitJsonResult({ status: 'success', engine: 'rust', path: config.database_path, mode: 'existing', config_unchanged: true });
    return;
  }
  console.log(`Existing rust brain at ${config.database_path ?? '(default location)'} kept; ${configPath()} is unchanged.`);
  console.log('To switch engines, pass --pglite, --supabase or --url.');
}

/**
 * #12353: the configured PGLite brain is not at its path (a moved folder, an unmounted drive). `--pglite` or `--path`
 * asks for a brain there, so init builds a new one and says so; a plain re-run asks for nothing and is refused.
 */
export async function admitPgliteInitPath(path: string | null, explicit: boolean, jsonOutput: boolean): Promise<void> {
  const { consentToCreateDatastore, isConfiguredBrain, refuseRecreatingBrain } = await import('./doctor/missing-brain.ts');
  if (path !== null && inspectPgliteDatabasePath(path)) return; // init refuses an unusable path itself, right after this
  const dir = path?.trim() ?? gbrainPath('brain.pglite');
  const canonical = dirname(pgliteLockDirFor(dir));
  try {
    refuseRecreatingBrain(canonical, 'init', true);
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    if (!explicit) exitCliError(error, 'init', { json: jsonOutput, legacy: { status: 'error', reason: error.reason, message: error.message } });
    console.error(`[init] The brain that was at ${dir} is not there; creating a new, empty one. Notes from the old brain are not in it.`);
  }
  if (explicit || !isConfiguredBrain(canonical)) consentToCreateDatastore(dir);
}
