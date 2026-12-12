/**
 * `gbrain init`'s Rust engine opt-in. It lives in its own module because the
 * flag registry generator (scripts/generate-flag-registry.ts) legalises every
 * flag literal in a module for each command that imports it: creds, google
 * and reinit-pglite import one helper from init.ts and must not accept --rust.
 */
export const RUST_ENGINE_FLAG = '--rust';

/**
 * `--rust` is the database-only init on the Rust engine (set up as `--pglite --db-only`): it is refused with another
 * engine or init mode, and a content root or Git setup is refused by name instead of half set up. A managed Rust brain
 * is set up by `gbrain sources writer claim`, not by init. Nothing is created before these checks.
 */
export function refuseRustInitCombination(fail: (message: string) => never, flags: { otherMode: boolean; contentRoot: boolean }): void {
  if (flags.otherMode) fail(`${RUST_ENGINE_FLAG} cannot be combined with another engine or init mode.`);
  if (flags.contentRoot) fail(`${RUST_ENGINE_FLAG} sets up a database-only brain (as --db-only), so --content-root and --git cannot be combined with it.`);
}
