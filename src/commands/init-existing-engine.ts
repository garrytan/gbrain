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
import { RETIRED_RUST_ENGINE_MESSAGE, rustEngineRetired } from '../core/retired-rust-engine.ts';
import { initJsonError } from './init-json.ts';

/** The engines whose brain lives on this machine; a postgres config keeps its own preservation path in init.ts. */
const LOCAL_ENGINES: readonly string[] = ['rust', 'pglite'];

/** The existing config when it names the rust or pglite engine and no engine flag overrides it, else null. */
export function keptEngineConfig(state: ReturnType<typeof readInitConfigState>, explicitEngineChoice: boolean): GBrainConfig | null {
  if (explicitEngineChoice || state.kind !== 'present' || isThinClient(state.config)) return null;
  return LOCAL_ENGINES.includes(state.config.engine) ? state.config : null;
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
