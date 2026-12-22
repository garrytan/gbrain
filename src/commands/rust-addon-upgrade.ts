/**
 * What an upgrade tells a brain that uses the retired first Rust engine (the engine, or shadow mode).
 * Kept apart from `engine-install.ts` so the upgrade module that imports it does not take on the install command's flags.
 */
import { loadConfig } from '../core/config.ts';
import type { EngineConfig } from '../core/types.ts';
import { rustEngineRetired } from '../core/retired-rust-engine.ts';
import { shadowMarkedOn } from '../core/shadow-home.ts';

/** True when the configured brain names the first Rust engine or was left with its shadow mode on. Reads files only. */
export function configuredBrainUsesRust(config: EngineConfig | null = loadConfig() as EngineConfig | null): boolean {
  return !!config && (config.engine === 'rust' || shadowMarkedOn(config));
}

/**
 * What `gbrain post-upgrade` runs: for a brain that uses Rust, prints and returns the retirement warning. Any other
 * brain gets null. Never throws and changes nothing, so an upgrade never fails over it.
 */
export function warnRustEngineRetiredAfterUpgrade(
  usesRust: () => boolean = () => configuredBrainUsesRust(),
  log: (line: string) => void = (line) => console.error(line),
): string | null {
  try {
    if (!usesRust()) return null;
  } catch {
    return null; // silent-read-ok: no readable config means no Rust brain to warn about
  }
  const err = rustEngineRetired();
  const warning = `${err.message} ${err.suggestion}`;
  log(warning);
  return warning;
}
