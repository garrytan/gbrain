/**
 * `gbrain init` on a brain whose config already names an engine. Bare `init` used to route every engine that is
 * not postgres/supabase into the PGLite branch, which rewrote `engine: 'rust'` to `pglite`, and `--non-interactive`
 * skipped that branch and demanded `--url`. An explicit engine flag (`--pglite`, `--supabase`, `--url`,
 * `--prefer-postgres`) still chooses the engine; this only decides what happens when none is given.
 */
import { configPath, isThinClient, type GBrainConfig } from '../core/config.ts';
import type { readInitConfigState } from '../core/agent-install/init-state.ts';
import { RUST_EMBEDDING_UPGRADE_UNAVAILABLE } from '../core/readiness.ts';
import { initJsonError, setInitJsonResult } from './init-json.ts';

/** The engines whose brain lives on this machine; a postgres config keeps its own preservation path in init.ts. */
const LOCAL_ENGINES: readonly string[] = ['rust', 'pglite'];

/** The existing config when it names the rust or pglite engine and no engine flag overrides it, else null. */
export function keptEngineConfig(state: ReturnType<typeof readInitConfigState>, explicitEngineChoice: boolean): GBrainConfig | null {
  if (explicitEngineChoice || state.kind !== 'present' || isThinClient(state.config)) return null;
  return LOCAL_ENGINES.includes(state.config.engine) ? state.config : null;
}

/** True when argv asks init to pick or change the embedding model or width (the flags an in-place upgrade would use). */
export function requestsEmbeddingUpgrade(args: string[]): boolean {
  return ['--embedding-model', '--model', '--embedding-dimensions'].some(f => args.includes(f));
}

/** A refusal that changed nothing: one structured document under --json (exit code from the registry), else stderr and exit 1. */
function refuseRustInit(jsonOutput: boolean, reason: string, code: 'engine_capability_missing' | 'config_error', message: string, suggestion: string): never {
  if (jsonOutput) process.exit(initJsonError({ status: 'error', reason, message }, code, message, suggestion));
  console.error(message);
  console.error(suggestion);
  process.exit(1);
}

/** An embedding model or width was requested for a Rust brain that already exists: there is no in-place upgrade, so nothing runs. */
export function refuseRustEmbeddingUpgrade(databasePath: string | undefined, jsonOutput: boolean): never {
  refuseRustInit(jsonOutput, 'rust_embedding_upgrade_unavailable', 'engine_capability_missing',
    `${RUST_EMBEDDING_UPGRADE_UNAVAILABLE}: the Rust brain at ${databasePath ?? '(default location)'} and its config were left unchanged.`,
    'Keyword search keeps working. To use embeddings now, create a new Rust store with gbrain init --rust --force --path <new-directory> --embedding-model <id> and re-import your notes; the existing store stays where it is.');
}

/** `init --rust` over a store directory that exists: init only creates stores, so it refuses before touching anything. */
export function refuseExistingRustStore(databasePath: string, jsonOutput: boolean): never {
  refuseRustInit(jsonOutput, 'rust_store_exists', 'config_error',
    `Rust init requires a new store directory; the existing store at ${databasePath} and its config were left unchanged.`,
    'Pass --path <new-directory> to create another Rust store, or keep using the existing brain.');
}

/** A configured Rust brain is reported and left alone: init never opens the Rust store or rewrites its config. */
export function reportKeptRustBrain(config: GBrainConfig, jsonOutput: boolean, args: string[]): void {
  if (requestsEmbeddingUpgrade(args)) refuseRustEmbeddingUpgrade(config.database_path, jsonOutput);
  if (jsonOutput) {
    setInitJsonResult({ status: 'success', engine: 'rust', path: config.database_path, mode: 'existing', config_unchanged: true });
    return;
  }
  console.log(`Existing rust brain at ${config.database_path ?? '(default location)'} kept; ${configPath()} is unchanged.`);
  console.log('To switch engines, pass --pglite, --supabase or --url.');
}

/**
 * The config a local-engine init writes over an existing file: every independent setting of the old file stays
 * (publication and upgrade preferences, install stamp, API keys, explicit opt-outs); only the routing fields of
 * the previous topology are cleared, so a conversion never silently drops an unrelated choice.
 */
export function convertedLocalConfig(existing: GBrainConfig | null, next: GBrainConfig): GBrainConfig {
  const config: GBrainConfig = { ...(existing ?? {}), ...next };
  delete config.remote_mcp;
  delete config.database_url;
  return config;
}
