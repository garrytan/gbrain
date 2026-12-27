/**
 * `gbrain engine install rust [--json]`: refuses with `rust_engine_retired`. Releases no longer carry the first Rust
 * engine's addon, and the refusal names the last one that does. Opens no brain, reads no config and uses no network.
 * Exit 1 on the refusal, 0 for `--help`, 2 on a usage error.
 */
import { LAST_RUST_ENGINE_RELEASE, rustEngineRetired } from '../core/retired-rust-engine.ts';

const USAGE = [
  'Usage: gbrain engine install rust [--json]',
  '',
  'The first Rust engine is retired, so this release has no addon to install and the command refuses.',
  `gbrain v${LAST_RUST_ENGINE_RELEASE} is the last release that ships one. PGLite and Postgres brains need no addon.`,
].join('\n');

export interface EngineInstallIo {
  out(line: string): void;
  err(line: string): void;
}

/** Prints the `rust_engine_retired` refusal for a command that only the first Rust engine had. Exit 1. */
export function refuseRetiredEngineCommand(command: string, args: string[], io: EngineInstallIo): 1 {
  const err = rustEngineRetired();
  if (args.includes('--json')) {
    io.out(JSON.stringify({ schema_version: 1, status: 'refused', code: err.code, reason: null, message: err.message, suggestion: err.suggestion ?? null }, null, 2));
  } else {
    io.err(`${command}: ${err.code}: ${err.message}`);
    if (err.suggestion) io.err(err.suggestion);
  }
  return 1;
}

export async function runEngineInstall(args: string[], io: EngineInstallIo = { out: console.log, err: console.error }): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE);
    return 0;
  }
  if (args.find((a) => !a.startsWith('-')) !== 'rust') {
    io.err(USAGE);
    return 2;
  }
  return refuseRetiredEngineCommand('engine install', args, io);
}
