/**
 * The first Rust engine (`engine: "rust"`, its addon and shadow mode) is retired: releases after
 * LAST_RUST_ENGINE_RELEASE ship no addon for it. This module holds the one refusal that says so. It imports nothing of
 * the engine, so it stays when the engine's code goes.
 */
import { loadConfig } from './config.ts';
import { CODES } from './error-registry.ts';
import { opError } from './ops/contract.ts';
import type { OperationError } from './ops/contract.ts';

/** The last release that carries the Rust engine addon, so the last one that can open a brain on that engine. */
export const LAST_RUST_ENGINE_RELEASE = '0.60.881.0';

/** The tag that keeps the engine's whole source, and the script that exports such a brain without it. */
export const RUST_ENGINE_ARCHIVE_TAG = 'archive/legacy-rust-engine';
export const RUST_BRAIN_EXPORT_SCRIPT = 'scripts/recover-rust-brain.ts';

/** What a brain whose config names the retired engine is told. */
export const RETIRED_RUST_ENGINE_MESSAGE = `The first Rust engine is retired and this gbrain release ships no addon for it. gbrain v${LAST_RUST_ENGINE_RELEASE} is the last release that can open a brain on it, and the engine's source is kept under the tag ${RUST_ENGINE_ARCHIVE_TAG}. To get everything out of such a brain without that release, run ${RUST_BRAIN_EXPORT_SCRIPT} from a checkout of the gbrain repository (docs/guides/recover-old-rust-brain.md).`;

/** The refusal `gbrain engine install rust` answers with. Nothing was opened, downloaded or changed. Its way back through `init` is for a config that names the engine. */
export function rustEngineRetired(message = `${RETIRED_RUST_ENGINE_MESSAGE} Nothing was opened, downloaded or changed.`): OperationError {
  return opError('rust_engine_retired', message, CODES.rust_engine_retired.suggestion);
}

/** The same for someone whose brain is PGLite or Postgres. That brain works, so nothing here names `init`, which would point the config at another one. */
export function rustEngineRetiredBesideBrain(): OperationError {
  return opError('rust_engine_retired',
    'The first Rust engine and its shadow mode are retired. Your PGLite or Postgres brain is the real one and works as before; shadow mode only kept a copy beside it. Nothing was opened, downloaded or changed.',
    'Keep your brain as it is. If shadow mode was ever on, turn it off with gbrain engine shadow stop; with --delete it also removes the copy on this machine. To get the content out of an old Rust brain or its backup, follow docs/guides/recover-old-rust-brain.md.');
}

/** Whichever of the two fits the brain configured here. */
export function rustEngineRetiredHere(): OperationError {
  let engine: string | undefined;
  try {
    const config = loadConfig();
    engine = config ? config.engine ?? 'postgres' : undefined;
  } catch {
    return rustEngineRetiredBesideBrain(); // silent-read-ok: a config that can't be read may still name a working brain
  }
  return engine === undefined || engine === 'rust' ? rustEngineRetired() : rustEngineRetiredBesideBrain();
}
