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

/** What a brain whose config names the retired engine, or has its shadow mode on, is told. */
export const RETIRED_RUST_ENGINE_MESSAGE = `The first Rust engine is retired and this gbrain release ships no addon for it. gbrain v${LAST_RUST_ENGINE_RELEASE} is the last release that can open a brain on it.`;

/** The refusal `gbrain engine install rust` answers with. Nothing was opened, downloaded or changed. */
export function rustEngineRetired(message = `${RETIRED_RUST_ENGINE_MESSAGE} Nothing was opened, downloaded or changed.`): OperationError {
  return opError('rust_engine_retired', message, CODES.rust_engine_retired.suggestion);
}
