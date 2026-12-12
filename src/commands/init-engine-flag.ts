/**
 * `gbrain init`'s Rust engine opt-in. It lives in its own module because the
 * flag registry generator (scripts/generate-flag-registry.ts) legalises every
 * flag literal in a module for each command that imports it: creds, google
 * and reinit-pglite import one helper from init.ts and must not accept --rust.
 */
export const RUST_ENGINE_FLAG = '--rust';
