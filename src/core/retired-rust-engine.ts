/**
 * The first Rust engine (`engine: "rust"`, its addon and shadow mode) is retired: releases after
 * LAST_RUST_ENGINE_RELEASE ship no addon for it. This module holds the one refusal that says so. It imports nothing of
 * the engine, so it stays when the engine's code goes.
 */
import { CODES } from './error-registry.ts';
import { opError } from './ops/contract.ts';
import type { OperationError } from './ops/contract.ts';

/** The last release that carries the Rust engine addon, so the last one that can open a brain on that engine. */
export const LAST_RUST_ENGINE_RELEASE = '0.60.881.0';

/** The tag that keeps the engine's whole source, and the script that exports such a brain without it. */
export const RUST_ENGINE_ARCHIVE_TAG = 'archive/legacy-rust-engine';
export const RUST_BRAIN_EXPORT_SCRIPT = 'scripts/recover-rust-brain.ts';

/** What a brain whose config names the retired engine, or has its shadow mode on, is told. */
export const RETIRED_RUST_ENGINE_MESSAGE = `The first Rust engine is retired and this gbrain release ships no addon for it. gbrain v${LAST_RUST_ENGINE_RELEASE} is the last release that can open a brain on it, and the engine's source is kept under the tag ${RUST_ENGINE_ARCHIVE_TAG}. To get everything out of such a brain without that release, run ${RUST_BRAIN_EXPORT_SCRIPT} from a checkout of the gbrain repository (docs/guides/recover-old-rust-brain.md).`;

/** The refusal `gbrain engine install rust` answers with. Nothing was opened, downloaded or changed. */
export function rustEngineRetired(message = `${RETIRED_RUST_ENGINE_MESSAGE} Nothing was opened, downloaded or changed.`): OperationError {
  return opError('rust_engine_retired', message, CODES.rust_engine_retired.suggestion);
}
