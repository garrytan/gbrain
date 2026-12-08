/**
 * Reconcile pass errors, made safe to store and print.
 *
 * A reconcile pass can fail inside a primary read, a digest or a store call, and the exception text of those calls can
 * hold row values, key text or driver detail. The pass record (`reconcile/passes.jsonl`), `gbrain engine shadow
 * reconcile` (text and `--json`), `status` and the seed bench all read the record's `error`, so it is sanitized once,
 * where the record is appended (`appendPass`), and again where the CLI prints a pass whose append failed.
 *
 * A safe error keeps only:
 *   - the phase (`repair`, `probe`, `allocator_check`, ...),
 *   - a vetted code (an allowlisted identifier or a SQLSTATE; anything else becomes `failed`),
 *   - a relation name, only when it has the shape of a SQL identifier,
 *   - a trace id naming the raw text, which is kept in `reconcile/error-traces.jsonl` (0600, in the 0700 shadow
 *     directory), never in the record or on a terminal.
 *
 * Form: `<phase>:<code>[ relation=<name>][ trace=<12 hex>]`, or a bare marker such as `stopped` (`BARE_MARKERS`). A string
 * already in that form passes through unchanged,
 * so sanitizing twice is a no-op. The CLI's lock-error check matches the safe code (`not_owner`, `store_closed`,
 * `rust_store_locked`), which survives sanitizing.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$|^[0-9A-Z]{5}$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const SAFE = /^[a-z][a-z0-9_]{0,31}:(?:[A-Za-z][A-Za-z0-9_]{0,63}|[0-9A-Z]{5})(?: relation=[a-z_][a-z0-9_]{0,62})?(?: trace=[0-9a-f]{12})?$/;
/**
 * Fixed messages gbrain's own code throws as a plain `Error` (no code), mapped to a code: the reconciler's read after
 * `stop()` and the shadow child's RPC deadline. They hold no row value, so their meaning survives sanitizing.
 */
const OWN_MESSAGES: Readonly<Record<string, string>> = { 'reconciler stopped': 'stopped', timeout: 'timeout' };
/**
 * Whole pass errors gbrain's own code writes with no phase, which other code compares as they are: `stopped` marks a
 * full pass the process closing stopped (reconcile.ts `fullPassDue`, the status's `next_full_pass_due`), and
 * `owner_only_marks_unreadable` marks a pass whose login could not read every owner-only mark (reconcile.ts), and
 * `reads_limited` marks a pass whose login could not read every row of a relation it repairs (reconcile.ts), and
 * `exit_cap` marks an exit step that reached its cap and left relations dirty (reconcile.ts `drainDirty`), and
 * `restore_<outcome>` marks a full pass that did not restore coverage (reconcile.ts, one per `RestoreOutcome` other
 * than `valid` and `skipped`, plus `restore_displaced`). They hold no row value, so they stay unchanged.
 */
const BARE_MARKERS: ReadonlySet<string> = new Set([
  'stopped', 'owner_only_marks_unreadable', 'reads_limited', 'exit_cap',
  'restore_displaced', 'restore_failed', 'restore_invalid', 'restore_invalidated',
]);
/** The raw text kept per trace, so one huge message cannot fill the disk. */
const TRACE_RAW_MAX = 2000;

export const passTracesPath = (dir: string): string => join(dir, 'reconcile', 'error-traces.jsonl');

export interface SafePassError {
  phase: string;
  code: string;
  relation?: string;
  trace_id?: string;
}

/** True when `error` is already in the safe form. */
export function isSafePassError(error: string): boolean {
  return SAFE.test(error) || BARE_MARKERS.has(error);
}

/** Splits a raw pass error into phase, vetted code and an identifier-shaped relation, without the raw text. */
export function classifyPassError(raw: string): SafePassError {
  // `<phase>:<code>` with no space is the shape every non-repair failure already uses (`probe:57014`).
  const tagged = /^([a-z][a-z0-9_]{0,31}):(\S+)$/.exec(raw);
  if (tagged) return { phase: tagged[1]!, code: CODE.test(tagged[2]!) ? tagged[2]! : 'failed' };
  // Anything else is the repair catch's `<code or name>: <message>` (or a future raw shape): keep the code only.
  const colon = raw.indexOf(':');
  const head = (colon >= 0 ? raw.slice(0, colon) : raw).trim();
  const relation = driverRelation(colon >= 0 ? raw.slice(colon + 1) : raw);
  // A plain Error carries no code; a message gbrain itself throws with fixed text keeps its meaning as a code.
  const own = head === 'Error' && colon >= 0 ? OWN_MESSAGES[raw.slice(colon + 1).trim()] : undefined;
  return {
    phase: 'repair',
    code: own ?? (CODE.test(head) && head !== 'Error' ? head : 'failed'),
    ...(relation && IDENT.test(relation) ? { relation } : {}),
  };
}

/**
 * The relation a driver error names, from the driver's own phrases (`relation "x" does not exist`, `... already exists`,
 * `new row for relation "x" violates ...`) and nowhere else. Row and key text reaches an error message inside quotes
 * (`invalid input syntax ...: "<value>"`) or in the detail, after the first parenthesis (`Key (col)=(<value>)`), so a
 * phrase there is never read, and a phrase must sit outside any open quote. The result is still checked to be identifier-shaped.
 */
function driverRelation(message: string): string | undefined {
  const cut = message.search(/\(|\bDETAIL\b/);
  const main = cut >= 0 ? message.slice(0, cut) : message;
  for (const m of main.matchAll(/\brelation "([^"]{1,63})" (?:does not exist|already exists|violates)\b/g)) {
    const quotes = main.slice(0, m.index).split('"').length - 1;
    if (quotes % 2 === 0) return m[1];
  }
  return undefined;
}

export function formatSafePassError(e: SafePassError): string {
  return `${e.phase}:${e.code}${e.relation ? ` relation=${e.relation}` : ''}${e.trace_id ? ` trace=${e.trace_id}` : ''}`;
}

/**
 * The safe form of a pass error. When the input is not already safe, its raw text goes to the private trace file under
 * a fresh trace id; if that file cannot be written the trace id is omitted and the raw text is dropped, never printed.
 */
export function safePassError(dir: string | null, raw: string): string {
  if (isSafePassError(raw)) return raw;
  const parts = classifyPassError(raw);
  // A raw `<phase>:<code>` carries no text beyond what is kept, so it needs no trace.
  if (raw === `${parts.phase}:${parts.code}`) return formatSafePassError(parts);
  if (dir) {
    const trace_id = randomBytes(6).toString('hex');
    try {
      mkdirSync(join(dir, 'reconcile'), { recursive: true, mode: 0o700 });
      appendFileSync(passTracesPath(dir), JSON.stringify({ trace_id, at: new Date().toISOString(), raw: raw.slice(0, TRACE_RAW_MAX) }) + '\n', { mode: 0o600 });
      parts.trace_id = trace_id;
    } catch { /* no trace: the safe code and phase still stand */ }
  }
  return formatSafePassError(parts);
}

/** A copy of the pass with a safe `error`, for printing a pass whose append may have failed. */
export function safePass<T extends { error?: string }>(dir: string | null, pass: T): T {
  return pass.error ? { ...pass, error: safePassError(dir, pass.error) } : pass;
}
