/**
 * Two provider faults that used to be paid for again on every run (#12110).
 *
 * A vector of another width than the brain's cannot be stored, and no other text gets a better one: `EmbeddingWidthError`
 * tells a bulk run to stop, and the gateway remembers it, so the next file, page or batch of claims is not sent. A model
 * that has answered with the right width is not that case: an odd answer from it fails only its own request.
 *
 * A vector with a NaN or infinite coordinate arrives as `null` (or as a bare `NaN` token, or `1e999`), because JSON has no
 * such number. The AI SDK then rejects the whole answer. `recoverEmbeddingAnswer` reads it again, so only that input is
 * refused (`embedding-guard.ts`) and the other vectors of the request are kept.
 */
import { AIConfigError } from './errors.ts';
import { orderEmbeddingRowsByIndex } from './embedding-response-order.ts';

/** The provider answered with vectors of another width than the brain's column. */
export class EmbeddingWidthError extends AIConfigError {
  constructor(message: string, fix: string) {
    super(message, fix);
    this.name = 'EmbeddingWidthError';
  }
}

export function isEmbeddingWidthError(error: unknown): error is EmbeddingWidthError {
  return error instanceof EmbeddingWidthError;
}

/** `run.reason` of a bulk run that stopped because no page can get a storable vector. */
export const WRONG_WIDTH_STOP = 'wrong_width';

/** Whether `error` ends the whole bulk run: marks it stopped, saying why the first time. */
export function stopAtWrongWidth(run: { reason?: string }, error: unknown, say: (line: string) => void): boolean {
  if (!isEmbeddingWidthError(error)) return false;
  if (run.reason !== WRONG_WIDTH_STOP) say(`\n  [embed] stopped: ${error.message} ${error.fix} Nothing more is sent in this run; the chunks left stay queued for \`gbrain embed --stale\`.`);
  run.reason = WRONG_WIDTH_STOP;
  return true;
}

/** Long enough that an import or a nightly run pays once, short enough that a long-lived process notices a repaired provider. */
const WRONG_WIDTH_PAUSE_MS = 5 * 60_000;
/** How long the first request holds the others back: one that hangs must not stop every embedding of the process. */
const FIRST_ANSWER_WAIT_MS = 5_000;

/** What is known about the width one `provider:model:requested width` answers with. */
interface WidthCheck {
  right?: boolean;
  wrong?: { error: EmbeddingWidthError; until: number };
  /** Settles with the request that finds out, sent at `since`. */
  asking?: { answered: Promise<void>; since: number };
}
export type WidthChecks = Map<string, WidthCheck>;

/**
 * Send one document request that is already admitted. While the model's width is unknown, it goes out alone and the
 * requests beside it wait for its answer, `FIRST_ANSWER_WAIT_MS` at most; after an answer with no vector of the right width from a model that never
 * gave one, the next ones are refused here without being sent until the pause is over. A query is always sent: it is one input.
 */
export async function askWidthFirst<T>(checks: WidthChecks, key: string, inputType: string | undefined, signal: AbortSignal | undefined,
  send: () => Promise<T>, widths: (answer: T) => { fits: boolean; error?: EmbeddingWidthError }): Promise<T> {
  if (inputType === 'query') return send();
  const check = checks.get(key) ?? {};
  checks.set(key, check);
  if (check.asking) await answeredOrGivenUp(check.asking, signal);
  if (check.wrong && Date.now() < check.wrong.until) throw new EmbeddingWidthError(check.wrong.error.message, check.wrong.error.fix!);
  let settled: (() => void) | undefined;
  if (!check.right && !check.asking) check.asking = { answered: new Promise<void>(resolve => { settled = resolve; }), since: Date.now() };
  try {
    const answer = await send();
    let seen: { fits: boolean; error?: EmbeddingWidthError };
    // An answer that can't be read says nothing about the width; the caller refuses it with its own message.
    try { seen = widths(answer); } catch { return answer; }
    check.right ||= seen.fits;
    check.wrong = seen.error && !check.right ? { error: seen.error, until: Date.now() + WRONG_WIDTH_PAUSE_MS } : undefined;
    return answer;
  } finally {
    if (settled) { check.asking = undefined; settled(); }
  }
}

/** What a wrong-width answer is thrown as: it ends a bulk run only while the model has never fitted. */
export function widthFailure(checks: WidthChecks, key: string, error: EmbeddingWidthError): AIConfigError {
  return checks.get(key)?.right ? new AIConfigError(error.message, error.fix) : error;
}

/** A new configuration may have repaired a wrong width, so that is asked again. That a model has fitted is kept. */
export function forgetWrongWidths(checks: WidthChecks): void {
  for (const [key, check] of checks) if (!check.right) checks.delete(key);
}

function answeredOrGivenUp(asking: { answered: Promise<void>; since: number }, signal: AbortSignal | undefined): Promise<void> {
  const left = asking.since + FIRST_ANSWER_WAIT_MS - Date.now();
  if (left <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, left);
    signal?.addEventListener('abort', done, { once: true });
    void asking.answered.then(done);
  });
}

const NON_FINITE_TOKEN = /([[,:]\s*)-?(?:NaN|Infinity)(?=\s*[,\]}])/g;
const NON_FINITE_TEXT = new Set(['NaN', 'Infinity', '-Infinity']);

function coordinates(row: unknown): number[] | null {
  const raw = (row as { embedding?: unknown } | null)?.embedding ?? (row as { values?: unknown } | null)?.values;
  if (!Array.isArray(raw)) return null;
  const out: number[] = [];
  for (const value of raw) {
    if (typeof value === 'number') out.push(value);
    else if (value === null || NON_FINITE_TEXT.has(value)) out.push(NaN);
    else return null;
  }
  return out;
}

/**
 * The vectors of a success answer the SDK rejected because a coordinate is not a finite number, with NaN in its place.
 * Any other failure, and an answer that does not hold one vector per input, is thrown unchanged.
 */
export function recoverEmbeddingAnswer(error: unknown, inputs: number): { embeddings: number[][]; usage?: { tokens: number } } {
  const call = ((error as { lastError?: unknown } | null)?.lastError ?? error) as { statusCode?: unknown; responseBody?: unknown } | null;
  if (typeof call?.statusCode !== 'number' || call.statusCode < 200 || call.statusCode > 299 || typeof call.responseBody !== 'string') throw error;
  let embeddings: (number[] | null)[];
  let tokens: unknown;
  try {
    const body = JSON.parse(call.responseBody.replace(NON_FINITE_TOKEN, '$1null'));
    embeddings = orderEmbeddingRowsByIndex<unknown>(body.data ?? body.embeddings, inputs, 'Embedding provider').rows.map(coordinates);
    tokens = body.usage?.prompt_tokens ?? body.usage?.total_tokens;
  } catch {
    throw error;
  }
  if (embeddings.some(vector => vector === null) || !embeddings.some(vector => vector!.some(value => !Number.isFinite(value)))) throw error;
  return { embeddings: embeddings as number[][], ...(typeof tokens === 'number' ? { usage: { tokens } } : {}) };
}
