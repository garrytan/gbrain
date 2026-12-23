/**
 * Where one `gbrain sync` run prints and leaves its exit code. A CLI run uses its own process (`PROCESS_SYNC_IO`); a run
 * the resident owner hosts for a CLI (#13297, persistence/source-sync-run.ts) records them for that CLI to replay,
 * so the owner's stdout stays JSON-RPC and nothing in the run can end the owner's process.
 */
import { setCliExitVerdict, writeJsonDocument } from './cli-force-exit.ts';

export interface SyncRunIo {
  stdout: { write(text: string): unknown };
  /** The one `--json` document. */
  json(text: string): void;
  /** The exit code the run leaves; the run goes on. */
  verdict(code: number): void;
  /** Ends the run with an exit code. */
  exit(code: number): never;
  /** Set for a hosted run: the CLI's Ctrl-C, stop and disconnect. The run then leaves the process's signals alone. */
  signal?: AbortSignal;
  /** Set for a hosted run: asks the CLI's terminal, or null when it has none. */
  ask?: ((question: string) => Promise<boolean>) | null;
  /** Set for a hosted run: the CLI's `--brain`, for the commands the run prints. */
  brain?: string | null;
}

export const PROCESS_SYNC_IO: SyncRunIo = {
  get stdout() { return process.stdout; },
  json: text => { void writeJsonDocument(text); },
  verdict: setCliExitVerdict,
  exit: code => process.exit(code),
};

/** A hosted run's `exit`: thrown through the run, never an error to report. */
export class SyncRunExit extends Error {
  constructor(readonly code: number) { super(`sync run ended with exit code ${code}`); this.name = 'SyncRunExit'; }
}
