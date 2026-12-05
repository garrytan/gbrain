/**
 * The Rust arm's pinned tally (test/engine-parity/rust-tally.tsv): for each parity file, how many cases the Rust arm
 * answered equal to PGLite and how many stopped on a typed refusal. A Rust parity run fails when a file has fewer equal
 * cases or more stopped cases than its pin, so a member that regresses to a typed refusal no longer passes. A file that
 * gains equal cases or loses stopped cases passes and prints the new counts to pin.
 *
 * The check runs only when every case of the file reached an outcome, so a `-t` filter or a failed case never trips it.
 *
 * A row may end in a fourth column: the reason its stopped cases stop by design, one line, kept by the regenerate
 * command while the file still has stopped cases.
 *
 * Regenerate the pin (one command; it runs every parity file with the Rust arm, one Bun process per file as CI does,
 * and writes the file only when every run passes):
 *   bun test/engine-parity/rust-tally.ts --write
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RUST_TALLY_PATH = join(import.meta.dir, 'rust-tally.tsv');
export const RUST_TALLY_REGEN = 'bun test/engine-parity/rust-tally.ts --write';
/** The lifted-hold mode's pins (GBRAIN_TEST_RUST_MANAGED=1, rust-managed.ts), kept apart from the ordinary arm's. */
export const RUST_MANAGED_TALLY_PATH = join(import.meta.dir, 'rust-managed-tally.tsv');
export const RUST_MANAGED_TALLY_REGEN = 'GBRAIN_TEST_RUST_MANAGED=1 bun test/engine-parity/rust-tally.ts --write';
const managedMode = (env: Record<string, string | undefined>) => env.GBRAIN_TEST_RUST_MANAGED === '1';
/** The pin file and its regenerate command for this run's mode. */
export function tallyTarget(env: Record<string, string | undefined> = process.env): { path: string; regen: string; name: string } {
  return managedMode(env) ? { path: RUST_MANAGED_TALLY_PATH, regen: RUST_MANAGED_TALLY_REGEN, name: 'rust-managed-tally.tsv' }
    : { path: RUST_TALLY_PATH, regen: RUST_TALLY_REGEN, name: 'rust-tally.tsv' };
}
/** Set by the regenerate command: each finished file appends its row here instead of checking its pin. */
const OUT_ENV = 'GBRAIN_TEST_PARITY_TALLY_OUT';

/** A file's pinned counts; `reason` says why its stopped cases stop by design (no tab or newline). */
export interface TallyPin { }
/** What the Rust arm did with one file's cases (harness.ts RustTally plus the cases an `n/a` capability skipped). */
export interface FileTally { }

export function parsePins(text: string): Map<string, TallyPin> {
  const pins = new Map<string, TallyPin>();
  for (const line of text.split('\n').slice(1)) {
    if (line.trim() === '') continue;
    const [file, equal, stopped, reason] = line.split('\t');
    pins.set(file!, { equal: Number(equal), stopped: Number(stopped), ...(reason ? { reason } : {}) });
  }
  return pins;
}

function readPins(env: Record<string, string | undefined> = process.env): Map<string, TallyPin> {
  try {
    return parsePins(readFileSync(tallyTarget(env).path, 'utf8'));
  } catch {
    return new Map();
  }
}

/**
 * Compare one finished file's tally with its pin. Returns the line to print when the file did better than its pin, or
 * null; throws when it did worse or has no pin. `registered` is the number of parity cases the file declared.
 */
export function checkRustTally(file: string, tally: FileTally, registered: number,
  pins?: Map<string, TallyPin>, env: Record<string, string | undefined> = process.env): string | null {
  if (tally.compared + tally.refused + tally.diverged + tally.skipped !== registered) return null;
  // The pin covers test/engine-parity/ only. A file outside it that runs the parity harness (doctor-catalog-probes,
  // rust-arm-harness) has no parity file name and no pin row.
  if (file === '') return null;
  const out = env[OUT_ENV];
  if (out) {
    appendFileSync(out, `${file}\t${tally.compared}\t${tally.refused}\n`);
    return null;
  }
  const target = tallyTarget(env);
  const pin = (pins ?? readPins(env)).get(file);
  const now = `${file}\t${tally.compared}\t${tally.refused}`;
  if (pin === undefined) throw new Error(`[rust arm] ${file} has no row in test/engine-parity/${target.name}; run ${target.regen}`);
  if (tally.compared < pin.equal || tally.refused > pin.stopped) {
    throw new Error(`[rust arm] ${file}: ${tally.compared} equal and ${tally.refused} stopped, but ${target.name} pins ` +
      `${pin.equal} equal and ${pin.stopped} stopped. A case that PGLite answers now stops on a typed refusal on Rust. ` +
      `Fix the member, or, when the change is intended, run ${target.regen}`);
  }
  if (tally.compared > pin.equal || tally.refused < pin.stopped) {
    return `[rust arm] ${file} did better than its pin; pin the new counts (${now.replaceAll('\t', ' ')}) with ${target.regen}`;
  }
  return null;
}
