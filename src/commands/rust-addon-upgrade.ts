/**
 * What an upgrade tells a brain that uses the retired first Rust engine (the engine, or shadow mode).
 * Kept apart from `engine-install.ts` so the upgrade module that imports it does not take on the install command's flags.
 */
import { loadConfig } from '../core/config.ts';
import type { EngineConfig } from '../core/types.ts';
import { rustEngineRetired, rustEngineRetiredBesideBrain } from '../core/retired-rust-engine.ts';
import { shadowMarkedOn } from './shadow-home.ts';

/** `engine` when the configured brain names the first Rust engine, `shadow` when a PGLite or Postgres brain was left with its shadow mode on. Reads files only. */
export function configuredRustUse(config: EngineConfig | null = loadConfig() as EngineConfig | null): 'engine' | 'shadow' | null {
  if (!config) return null;
  return config.engine === 'rust' ? 'engine' : shadowMarkedOn(config) ? 'shadow' : null;
}

/**
 * What `gbrain post-upgrade` runs: for a brain that uses Rust, prints and returns the retirement warning. Any other
 * brain gets null. Never throws and changes nothing, so an upgrade never fails over it.
 */
export function warnRustEngineRetiredAfterUpgrade(
  rustUse: () => ReturnType<typeof configuredRustUse> = () => configuredRustUse(),
  log: (line: string) => void = (line) => console.error(line),
): string | null {
  let use: ReturnType<typeof configuredRustUse>;
  try {
    use = rustUse();
  } catch {
    return null; // silent-read-ok: no readable config means no Rust brain to warn about
  }
  if (!use) return null;
  const err = use === 'engine' ? rustEngineRetired() : rustEngineRetiredBesideBrain();
  const warning = `${err.message} ${err.suggestion}`;
  log(warning);
  return warning;
}
