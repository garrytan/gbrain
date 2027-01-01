/**
 * The embedding request plan shared by `embed()` and every caller that must
 * predict it before spending (#5680: the migration worst-case authorization).
 * One home for per-input truncation, the token-budget pre-split, the hard item
 * cap, and the per-request input ceiling a guard reserves before dispatch.
 */
import type { Recipe } from './types.ts';
import { resolveRecipe } from './model-resolver.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { degenerateEmbeddingReason, EmbeddingZeroNormError, isEmbeddingZeroNormError, sendableEmbeddingInputs } from './embedding-guard.ts';
import { AIServiceError, AITransientError } from './errors.ts';
import { isAIInvocationPolicyError } from './invocation-guard.ts';
import { BudgetExhausted, type BudgetAdmission, type BudgetEstimate, type BudgetReservation, type BudgetTracker } from '../budget/budget-tracker.ts';

/** Per-input character cap applied before any embedding request. */
export const EMBED_MAX_CHARS = 8000;
/** Default chars-per-token when a recipe omits it. Matches OpenAI tiktoken on English. */
export const DEFAULT_CHARS_PER_TOKEN = 4;
/** Default safety factor when a recipe omits it. */
export const DEFAULT_SAFETY_FACTOR = 0.8;

/**
 * #3875: default per-call item cap for `no_batch_cap` recipes (Ollama,
 * LiteLLM proxy). These recipes declare no static token/item cap because the
 * backend's capacity is user-launched — but the per-SDK-call
 * AI_EMBED_TIMEOUT_MS (60s default) then bounded a whole FILE's chunks in one
 * request. A slow local model (CPU Ollama) embedding a large file timed out
 * deterministically and every retry re-sent the same oversized batch. Capping
 * items per sub-batch makes the 60s timeout a per-BATCH budget: 16 chunks per
 * call finishes comfortably even on CPU-bound local models, and a genuinely
 * wedged provider still surfaces the timeout loudly on the first sub-batch.
 * An explicit `max_batch_items` on the recipe always wins over this default.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export const NO_BATCH_CAP_SUB_BATCH_ITEMS = 16;

export function truncateEmbedInputs(texts: ReadonlyArray<string | null | undefined>): string[] {
  return texts.map(t => truncateUtf8(t ?? '', EMBED_MAX_CHARS));
}

/**
 * Split texts into sub-batches that stay under the provided budget. Pure;
 * no module state. Exported for the adaptive-embed-batch test suite.
 *
 * @param texts - The texts to partition. Each text counts as
 *   `Math.ceil(text.length / charsPerToken)` tokens for budget purposes.
 * @param budgetTokens - The token ceiling for each sub-batch. Caller is
 *   responsible for applying any safety-factor shrink before passing in.
 * @param charsPerToken - Provider-specific character density. Defaults to
 *   `DEFAULT_CHARS_PER_TOKEN` (4) when omitted, matching OpenAI tiktoken.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function splitByTokenBudget(
  texts: string[],
  budgetTokens: number,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
): string[][] {
  const ratio = charsPerToken > 0 ? charsPerToken : DEFAULT_CHARS_PER_TOKEN;
  const batches: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;

  for (const text of texts) {
    const estTokens = Math.ceil(text.length / ratio);
    if (current.length > 0 && currentTokens + estTokens > budgetTokens) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(text);
    currentTokens += estTokens;
  }
  if (current.length > 0) batches.push(current);

  return batches;
}

/**
 * Split a batch into sub-batches of at most `maxItems` inputs. Enforces a
 * hard COUNT cap that the token-budget split can't (many tiny inputs fit
 * under any token budget). Used for endpoints like llama.cpp's llama-server
 * that reject requests exceeding their launch batch size.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function capBatchItems(texts: string[], maxItems: number): string[][] {
  if (maxItems <= 0 || texts.length <= maxItems) return [texts];
  const batches: string[][] = [];
  for (let i = 0; i < texts.length; i += maxItems) {
    batches.push(texts.slice(i, i + maxItems));
  }
  return batches;
}

/**
 * The provider requests `embed()` dispatches for already-truncated texts.
 * Pre-split is gated on `max_batch_tokens` (or the operator's
 * GBRAIN_EMBED_MAX_BATCH_TOKENS cap, #3622, for recipes that ship without
 * one); recipes without either ride one request. The hard COUNT cap
 * (e.g. llama-server's 32) then re-splits any oversized batch, and
 * `no_batch_cap` recipes default to NO_BATCH_CAP_SUB_BATCH_ITEMS (#3875).
 */
export function planEmbedRequests(texts: string[], recipe: Recipe, safetyFactor: number, envMaxBatchTokens?: number): string[][] {
  const embedding = recipe.touchpoints?.embedding;
  const maxBatchTokens = embedding?.max_batch_tokens ?? envMaxBatchTokens;
  const tokenBatches = maxBatchTokens
    ? splitByTokenBudget(texts, Math.floor(maxBatchTokens * safetyFactor), embedding?.chars_per_token ?? DEFAULT_CHARS_PER_TOKEN)
    : [texts];
  const maxBatchItems = embedding?.max_batch_items ?? (embedding?.no_batch_cap === true ? NO_BATCH_CAP_SUB_BATCH_ITEMS : undefined);
  return maxBatchItems ? tokenBatches.flatMap(b => capBatchItems(b, maxBatchItems)) : tokenBatches;
}

/**
 * #5680: the most input tokens one request can bill. Every token covers at
 * least one UTF-8 byte of its input, and a declared per-input limit caps each
 * text, so the ceiling follows the request's own texts instead of the
 * recipe's whole batch cap. Additive, so it bounds any later split or retry
 * of the same texts.
 */
export function embedRequestMaxInputTokens(texts: string[], recipe: Recipe, modelId: string): number {
  const perInput = recipe.touchpoints?.embedding?.max_input_tokens?.[modelId] ?? Infinity;
  return texts.reduce((sum, text) => sum + Math.min(Math.max(1, Buffer.byteLength(text, 'utf8')), perInput), 0);
}

/** Per-request input ceilings `embed()` would reserve for these texts on `modelStr`, at the declared safety factor (empty inputs are never sent, #4616). */
export function embedRequestCeilings(texts: ReadonlyArray<string>, modelStr: string, envMaxBatchTokens?: number): number[] {
  const { parsed, recipe } = resolveRecipe(modelStr);
  const safety = recipe.touchpoints?.embedding?.safety_factor ?? DEFAULT_SAFETY_FACTOR;
  const truncated = truncateEmbedInputs(texts);
  const sent = sendableEmbeddingInputs(truncated);
  if (!sent.length) return [];
  return planEmbedRequests(sent.map(i => truncated[i]!), recipe, safety, envMaxBatchTokens)
    .map(batch => embedRequestMaxInputTokens(batch, recipe, parsed.modelId));
}

/** The vectors a call already paid for (and any degenerate-vector refusal among them), carried on the error that stopped it. */
export interface PartialEmbedProgress {
  vectors: (Float32Array | null)[];
  completed: number;
  refused?: EmbeddingZeroNormError;
}

const PARTIAL_SLICE_SYM = Symbol.for('gbrain.partialEmbedSlice');
const PARTIAL_PROGRESS_SYM = Symbol.for('gbrain.partialEmbedProgress');

/** Errors made for one call. A guard's refusal and an abort reason may be thrown to several calls at once, so they never carry vectors. */
function ownedByCall(error: unknown): error is Error {
  return (error instanceof BudgetExhausted || error instanceof AIServiceError) && !isAIInvocationPolicyError(error);
}

/** Set what `error` carries under `key`, or drop what an earlier call left there. */
function carry(error: unknown, key: symbol, value: unknown): void {
  if (!ownedByCall(error)) return;
  if (value === undefined) delete (error as unknown as Record<symbol, unknown>)[key];
  else Object.defineProperty(error, key, { value, configurable: true, writable: true });
}

function readPartialSlice<T>(error: unknown): T[] | undefined {
  return error && typeof error === 'object' ? ((error as Record<symbol, unknown>)[PARTIAL_SLICE_SYM] as T[] | undefined) : undefined;
}

export function attachPartialEmbedProgress(error: unknown, progress: PartialEmbedProgress | undefined): void {
  carry(error, PARTIAL_PROGRESS_SYM, progress && (progress.completed > 0 || progress.refused) ? progress : undefined);
}

export function readPartialEmbedProgress(error: unknown): PartialEmbedProgress | undefined {
  return error && typeof error === 'object' ? ((error as Record<symbol, unknown>)[PARTIAL_PROGRESS_SYM] as PartialEmbedProgress | undefined) : undefined;
}

/**
 * The usable vectors a failed call over `inputs` texts already paid for, null where one is missing; undefined when it
 * paid for none. Reads both the progress of a stopped call and the vectors beside a degenerate one (#4616).
 */
export function keptEmbedVectors(error: unknown, inputs: number): (Float32Array | null)[] | undefined {
  const vectors = isEmbeddingZeroNormError(error) ? error.vectors : readPartialEmbedProgress(error)?.vectors;
  return vectors?.length === inputs && vectors.some(Boolean) ? vectors : undefined;
}

/** Which of a failed call's inputs were billed: those with a vector, and those the provider answered with a degenerate one. */
export function paidEmbedInputs(error: unknown): boolean[] | undefined {
  const refused = isEmbeddingZeroNormError(error) ? error : readPartialEmbedProgress(error)?.refused;
  const vectors = refused?.vectors ?? readPartialEmbedProgress(error)?.vectors;
  if (!vectors) return undefined;
  const degenerate = new Set(refused?.failures.filter(f => f.reason !== 'empty_input').map(f => f.index));
  const paid = vectors.map((vector, i) => vector !== null || degenerate.has(i));
  return paid.some(Boolean) ? paid : undefined;
}

/** Collects what the attempts of one call answered, so a retry sends only the inputs that have no answer yet. */
export class AnsweredInputs {
  private readonly vectors: (Float32Array | null)[];
  private readonly failures: EmbeddingZeroNormError['failures'] = [];
  private model = '';
  /** Input positions still to send. */
  pending: number[];

  constructor(inputs: number) {
    this.vectors = new Array(inputs).fill(null);
    this.pending = Array.from({ length: inputs }, (_, i) => i);
  }

  /** Take over what a failed attempt on `pending` answered; `error` then carries the answers of all attempts. */
  keep(error: unknown): void {
    const progress = readPartialEmbedProgress(error);
    if (progress && progress.vectors.length === this.pending.length) this.place(progress.vectors, progress.refused);
    const completed = this.vectors.filter(Boolean).length;
    const refused = this.refusal();
    attachPartialEmbedProgress(error, { vectors: this.vectors, completed, ...(refused ? { refused } : {}) });
  }

  /** The full result once an attempt settled every input left, or the refusal of the degenerate ones. */
  finish(answer: Float32Array[] | EmbeddingZeroNormError): Float32Array[] {
    if (this.pending.length === this.vectors.length) {
      if (answer instanceof EmbeddingZeroNormError) throw answer;
      return answer;
    }
    if (answer instanceof EmbeddingZeroNormError) this.place(answer.vectors, answer);
    else this.place(answer);
    const refused = this.refusal();
    if (refused) throw refused;
    return this.vectors as Float32Array[];
  }

  private place(vectors: readonly (Float32Array | null)[], refused?: EmbeddingZeroNormError): void {
    const sent = this.pending;
    vectors.forEach((vector, j) => { if (vector) this.vectors[sent[j]!] = vector; });
    for (const failure of refused?.failures ?? []) this.failures.push({ index: sent[failure.index]!, reason: failure.reason });
    if (refused) this.model = refused.model;
    const settled = new Set(this.failures.map(failure => failure.index));
    this.pending = sent.filter(i => !this.vectors[i] && !settled.has(i));
  }

  private refusal(): EmbeddingZeroNormError | undefined {
    return this.failures.length ? new EmbeddingZeroNormError([...this.failures], [...this.vectors], this.model) : undefined;
  }
}

/** Split a sub-batch across input boundaries, preserving already-paid prefix vectors if the second half fails. */
export async function splitEmbedHalf<T>(texts: string[], runHalf: (slice: string[]) => Promise<T[]>): Promise<T[]> {
  const mid = Math.ceil(texts.length / 2);
  const first = await runHalf(texts.slice(0, mid));
  try {
    return [...first, ...await runHalf(texts.slice(mid))];
  } catch (error) {
    carry(error, PARTIAL_SLICE_SYM, [...first, ...readPartialSlice<T>(error) ?? []]);
    throw error;
  }
}

/** Run planned embedding batches in order, attaching screened partial vectors (and any earlier degenerate refusals) to the error that stops them. */
export async function runAdmittedEmbedBatches(
  batches: string[][],
  totalInputs: number,
  sent: number[],
  model: string,
  runSubBatch: (batch: string[]) => Promise<Float32Array[]>,
): Promise<Float32Array[]> {
  const allEmbeddings: Float32Array[] = [];
  for (const batch of batches) {
    try {
      allEmbeddings.push(...await runSubBatch(batch));
    } catch (error) {
      allEmbeddings.push(...readPartialSlice<Float32Array>(error) ?? []);
      carry(error, PARTIAL_SLICE_SYM, undefined);
      attachPartialEmbedProgress(error, screenedPrefix(allEmbeddings, totalInputs, sent, model));
      throw error;
    }
  }
  return allEmbeddings;
}

/** What the answered prefix of a stopped call holds, at its input positions: usable vectors, and a refusal of the rest. */
function screenedPrefix(answered: Float32Array[], totalInputs: number, sent: number[], model: string): PartialEmbedProgress | undefined {
  if (answered.length === 0) return undefined;
  const vectors: (Float32Array | null)[] = new Array(totalInputs).fill(null);
  const failures: EmbeddingZeroNormError['failures'] = [];
  const sentSet = new Set(sent);
  let completed = 0;
  const lastAttempted = sent[Math.min(answered.length, sent.length) - 1] ?? -1;
  for (let idx = 0; idx <= lastAttempted; idx++) {
    if (!sentSet.has(idx)) failures.push({ index: idx, reason: 'empty_input' });
  }
  for (let j = 0; j < answered.length && j < sent.length; j++) {
    const vec = answered[j];
    const reason = vec ? degenerateEmbeddingReason(vec) : 'zero_norm';
    if (reason === null) { vectors[sent[j]!] = vec!; completed++; }
    else failures.push({ index: sent[j]!, reason });
  }
  return { vectors, completed, ...(failures.length > 0 ? { refused: new EmbeddingZeroNormError(failures, vectors, model) } : {}) };
}

/** Admit a single (non-splittable) embedding reservation on `tracker`, waiting for in-flight settlements under a cap. */
export async function admitSingleEmbedReservation(
  tracker: BudgetTracker | null,
  hold: BudgetEstimate,
  signal?: AbortSignal,
): Promise<BudgetReservation | undefined> {
  const admission = await admitEmbedReservation(tracker, hold, { signal });
  return admission.kind === 'admitted' ? admission.reservation : undefined;
}

/** Admit an embedding reservation on `tracker`, waiting for settlements or requesting a split under a cap. */
export async function admitEmbedReservation(
  tracker: BudgetTracker | null,
  hold: BudgetEstimate,
  opts?: { allowSplit?: boolean; signal?: AbortSignal },
): Promise<BudgetAdmission> {
  if (!tracker) return { kind: 'admitted', reservation: undefined };
  return tracker.cap !== undefined ? tracker.admitReservation(hold, opts) : { kind: 'admitted', reservation: tracker.reserve(hold) };
}

/** Admit an embedding sub-batch under `tracker`, splitting recursively across input boundaries when a cap needs smaller requests. */
export async function withAdmittedEmbedBatch<T>(
  tracker: BudgetTracker | null,
  texts: string[],
  hold: BudgetEstimate,
  signal: AbortSignal | undefined,
  runHalf: (slice: string[]) => Promise<T[]>,
  runAdmitted: (reservation: BudgetReservation | undefined) => Promise<T[]>,
): Promise<T[]> {
  // The run's own limits abort with a bare symbol. An error of this call can carry the vectors its earlier batches paid for.
  const admission = await admitEmbedReservation(tracker, hold, { allowSplit: texts.length > 1, signal })
    .catch((error: unknown) => { throw typeof error === 'symbol' ? new AITransientError('The run stopped while this request waited for its turn', error) : error; });
  if (admission.kind !== 'split') return runAdmitted(admission.reservation);
  return splitEmbedHalf(texts, runHalf);
}

/** The most input tokens one rerank request can bill: the query is sent beside every document. */
export function rerankRequestMaxInputTokens(query: string, documents: ReadonlyArray<string>): number {
  return documents.reduce((sum, document) => sum + Buffer.byteLength(query, 'utf8') + Buffer.byteLength(document, 'utf8'), 0);
}
