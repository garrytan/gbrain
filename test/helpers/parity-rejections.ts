/**
 * The negative-case oracle the engine-parity suites share. An ordinary input rejection answers its structured code (the
 * SQLSTATE, or `null` for a plain `Error` the SQL arms throw on their own), so a case compares the code across engines,
 * never just "it rejected". These are failures of the case, not answers, whatever their message says:
 *
 *  - `internal_error`: the native panic guard (rust/crates/gbrain-napi/src/error.rs) turned a panic into an error.
 *  - `engine_capability_missing`, or an error naming REFUSAL_MARK: the engine cannot answer the member at all.
 *  - A JavaScript runtime error (TypeError, RangeError, ReferenceError, SyntaxError): the adapter threw before its own
 *    validation, so the case did not reach the engine's error contract.
 *  - A `code` that is present but not a string.
 *
 * No engine's own class code is translated into a SQLSTATE here: an engine that answers `constraint_violation` where the
 * SQL engines answer `23503` differs, and the case shows it.
 */

/** The text a suite puts in an error to say the engine refused the member with a typed capability refusal. */
export const REFUSAL_MARK = 'typed refusal is a parity failure';

export type Settled<T> = { value: T } | { rejected: true; code: string | null };

const RUNTIME_ERRORS: ReadonlyArray<new (...args: never[]) => Error> = [TypeError, RangeError, ReferenceError, SyntaxError];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The structured code of an ordinary rejection; throws (failing the case) for a panic, a capability refusal or a runtime error. */
export function rejectionOf(error: unknown): { code: string | null } {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  const message = messageOf(error);
  if (code === 'internal_error') {
    throw new Error(`a panic-derived internal_error is not an input rejection: ${message}`, { cause: error });
  }
  if (code === 'engine_capability_missing' || message.includes(REFUSAL_MARK)) {
    throw new Error(`${REFUSAL_MARK}: ${message}`, { cause: error });
  }
  const runtime = RUNTIME_ERRORS.find(kind => error instanceof kind);
  if (runtime) throw new Error(`a JavaScript ${runtime.name} is not an input rejection: ${message}`, { cause: error });
  if (code !== undefined && typeof code !== 'string') {
    throw new Error(`a rejection whose code is not a string (${typeof code}): ${message}`, { cause: error });
  }
  return { code: code ?? null };
}

/** Runs one call: its value, or the structured code of an ordinary rejection (see rejectionOf for what fails the case). */
export async function settleRejection<T>(run: () => Promise<T>): Promise<Settled<T>> {
  let value: T;
  try {
    value = await run();
  } catch (error) {
    return { rejected: true, ...rejectionOf(error) };
  }
  return { value };
}

export type SettledExact<T> = { value: T } | { rejected: true; code: string | null; message: string };

/**
 * Like settleRejection, but a rejection also answers its message, so a case compares the whole error (the SQLSTATE and the
 * text Postgres gives, for example which integer type a cast named) across engines, not just that the call failed.
 */
export async function settleRejectionExact<T>(run: () => Promise<T>): Promise<SettledExact<T>> {
  let value: T;
  try {
    value = await run();
  } catch (error) {
    return { rejected: true, ...rejectionOf(error), message: messageOf(error) };
  }
  return { value };
}
