/**
 * `gbrain engine install rust-next [--json]`: fetches the program of the opt-in Rust engine for this release, if it isn't here yet. The first
 * command that needs it does the same. Opens and changes no brain.
 * `gbrain engine install rust [--json]`: refuses with `rust_engine_retired`. Releases no longer carry the first Rust
 * engine's addon, and the refusal names the last one that does. Opens no brain and uses no network.
 * Exit 1 on a refusal or if it can't be fetched, 0 for `--help`, 2 on a usage error.
 */
import { loadConfigFileOnly } from '../core/config.ts';
import { OperationError } from '../core/ops/contract.ts';
import { configuredEngine, engineProgram, type FetchDeps } from '../core/rust-next/program.ts';
import { VERSION } from '../version.ts';
import { LAST_RUST_ENGINE_RELEASE, rustEngineRetiredHere } from '../core/retired-rust-engine.ts';

const USAGE = [
  'Usage: gbrain engine install rust-next [--json]',
  '',
  'Fetches the program of the opt-in Rust engine that goes with this release, about 3 MB, checks that it is the one we built, and keeps it in ~/.gbrain/engines.',
  'No brain changes. A brain on that engine gets it by itself, after an upgrade too.',
  '',
  '`gbrain engine install rust` means the first Rust engine. That one is retired, and the command refuses.',
  `gbrain v${LAST_RUST_ENGINE_RELEASE} is the last release that ships one. PGLite and Postgres brains need no addon.`,
].join('\n');

export interface EngineInstallIo {
  out(line: string): void;
  err(line: string): void;
}

/** Prints the `rust_engine_retired` refusal for a command that only the first Rust engine had. Exit 1. */
export function refuseRetiredEngineCommand(command: string, args: string[], io: EngineInstallIo): 1 {
  const err = rustEngineRetiredHere();
  if (args.includes('--json')) {
    io.out(JSON.stringify({ schema_version: 1, status: 'refused', code: err.code, reason: null, message: err.message, suggestion: err.suggestion ?? null }, null, 2));
  } else {
    io.err(`${command}: ${err.code}: ${err.message}`);
    if (err.suggestion) io.err(err.suggestion);
  }
  return 1;
}

export async function runEngineInstall(args: string[], io: EngineInstallIo = { out: console.log, err: console.error }, deps: FetchDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE);
    return 0;
  }
  const which = args.find((a) => !a.startsWith('-'));
  if (which === 'rust-next') return installRustNext(args.includes('--json'), io, deps);
  if (which !== 'rust') {
    io.err(USAGE);
    return 2;
  }
  return refuseRetiredEngineCommand('engine install', args, io);
}

async function installRustNext(json: boolean, io: EngineInstallIo, deps: FetchDeps): Promise<number> {
  try {
    const config = loadConfigFileOnly();
    const program = await engineProgram(config, deps);
    const chosen = configuredEngine(config) !== null;
    if (json) io.out(JSON.stringify({ schema_version: 1, status: 'ok', program, chosen, release: chosen ? null : VERSION }, null, 2));
    else io.out(chosen ? `You chose the program yourself, so none was fetched: ${program}` : `The Rust engine of gbrain ${VERSION} is here: ${program}`);
    return 0;
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    if (json) io.out(JSON.stringify({ schema_version: 1, status: 'failed', code: e.code, message: e.message, suggestion: e.suggestion ?? null }, null, 2));
    else { io.err(e.message); if (e.suggestion) io.err(e.suggestion); }
    return 1;
  }
}
