/**
 * `gbrain init` on a brain whose config already names an engine. Bare `init` used to route every engine that is
 * not postgres/supabase into the PGLite branch, which rewrote `engine: 'rust'` to `pglite`, and `--non-interactive`
 * skipped that branch and demanded `--url`. An explicit engine flag (`--pglite`, `--supabase`, `--url`,
 * `--prefer-postgres`) still chooses the engine; this only decides what happens when none is given.
 */
import { configPath, isThinClient, type GBrainConfig } from '../core/config.ts';
import type { readInitConfigState } from '../core/agent-install/init-state.ts';
import { exitCliError } from '../cli/cli-error.ts';
import type { RegistryCode } from '../core/error-registry.ts';
import { OperationError } from '../core/ops/contract.ts';
import { RETIRED_RUST_ENGINE_MESSAGE, rustEngineRetired } from '../core/retired-rust-engine.ts';
import { initJsonError, setInitJsonResult } from './init-json.ts';

/** The engines whose brain lives on this machine; a postgres config keeps its own preservation path in init.ts. */
const LOCAL_ENGINES: readonly string[] = ['rust', 'rust-next', 'pglite'];

/** The engine a config file selects, by `loadConfig`'s rule: a file without `engine` is PGLite when it names a path, else Postgres. Undefined when it names no brain, or only a URL while `init --path` names a local one. */
export function configuredEngine(config: Partial<GBrainConfig> | null, pathGiven = false): GBrainConfig['engine'] | undefined {
  return config?.engine || (config?.database_path ? 'pglite' : config?.database_url && !pathGiven ? 'postgres' : undefined);
}

/** #12353: `--pglite` or `--path` asks for a brain at `dir`; a plain re-run asks for nothing, so a brain that is gone from there is refused, never built again empty. */
export async function refuseReplacingGoneBrain(dir: string, jsonOutput: boolean): Promise<void> {
  try { (await import('./doctor/missing-brain.ts')).assertOpenedBrainIsThere(dir, 'init'); }
  catch (error) {
    if (!(error instanceof OperationError)) throw error;
    exitCliError(error, 'init', { json: jsonOutput, legacy: { status: 'error', reason: error.reason, message: error.message } });
  }
}

/** The existing config when it names an engine whose brain is on this machine and no engine flag overrides it, else null. */
export function keptEngineConfig(state: ReturnType<typeof readInitConfigState>, explicitEngineChoice: boolean, engines = LOCAL_ENGINES): GBrainConfig | null {
  if (explicitEngineChoice || state.kind !== 'present' || isThinClient(state.config)) return null;
  return engines.includes(configuredEngine(state.config) ?? '') ? state.config : null;
}

/**
 * A config that names the retired first Rust engine: init opens nothing, writes nothing and keeps the config, so the brain's
 * folder stays findable for the export script. An explicit engine flag sets up a new brain instead.
 */
export function refuseKeptRustBrain(jsonOutput: boolean): never {
  const err = rustEngineRetired(`${RETIRED_RUST_ENGINE_MESSAGE} ${configPath()} names that engine and was left unchanged; nothing was opened or created. To set up a new brain here, pass --pglite, --supabase or --url.`);
  if (jsonOutput) process.exit(initJsonError({ status: 'error', reason: err.code, message: err.message }, err.code as RegistryCode, err.message, err.suggestion ?? ''));
  return exitCliError(err, 'init', { json: false });
}

/** A brain on the opt-in Rust engine is set up already, and it has no database that `--migrate-only` could migrate. */
export function keepRustNextBrain(config: GBrainConfig, jsonOutput: boolean): void {
  const message = `This brain is on the opt-in Rust engine, in ${config.database_path}. It was left as it is. To set up another brain here, pass --pglite, --supabase or --url.`;
  if (jsonOutput) setInitJsonResult({ status: 'success', engine: 'rust-next', path: config.database_path, changed: false, message });
  else console.log(message);
}
