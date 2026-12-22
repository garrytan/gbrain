import { AIConfigError } from './errors.ts';

/**
 * Reorder OpenAI-shaped embedding response rows by `data[].index` into input
 * order per provider request (#12106). Fails loudly on malformed, out-of-range,
 * non-integer, missing-slot, or duplicate numeric `index` values; preserves
 * positional fallback only when `index` is genuinely omitted across all rows.
 */
export function orderEmbeddingRowsByIndex<T>(
  rows: readonly T[],
  expectedCount: number,
  context: string,
): { rows: T[]; reordered: boolean } {
  if (rows.length !== expectedCount) {
    throw new AIConfigError(
      `${context} returned ${rows.length} embedding(s) for ${expectedCount} input(s).`,
      `Retry the import after checking provider health; partial embedding responses are not safe to index.`,
    );
  }
  let indexedCount = 0;
  let allZeroIndex = rows.length > 0;
  for (const row of rows) {
    if (row !== null && typeof row === 'object' && 'index' in row && (row as { index?: unknown }).index !== undefined) {
      indexedCount++;
      if ((row as { index?: unknown }).index !== 0) allZeroIndex = false;
    } else {
      allZeroIndex = false;
    }
  }
  // Preserve positional array order only when index is genuinely omitted on every
  // row or when a compat proxy emits index === 0 on every row (#12106 / #12118).
  if (indexedCount === 0 || allZeroIndex) {
    return { rows: [...rows], reordered: false };
  }
  if (indexedCount !== rows.length) {
    throw new AIConfigError(
      `${context} returned embedding rows with mixed/missing data[].index values (${indexedCount}/${rows.length} indexed).`,
      `Check provider or proxy health; refusing to guess embedding alignment when data[].index is incomplete.`,
    );
  }
  const ordered: Array<T | undefined> = new Array(expectedCount);
  let reordered = false;
  for (let pos = 0; pos < rows.length; pos++) {
    const row = rows[pos]!;
    const rawIndex = (row as { index?: unknown }).index;
    if (typeof rawIndex !== 'number' || !Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= expectedCount) {
      throw new AIConfigError(
        `${context} returned invalid data[${pos}].index (${String(rawIndex)}) for ${expectedCount} input(s).`,
        `Check provider or proxy health; refusing to align embeddings with malformed or out-of-range data[].index.`,
      );
    }
    if (ordered[rawIndex] !== undefined) {
      throw new AIConfigError(
        `${context} returned duplicate data[].index ${rawIndex} for ${expectedCount} input(s).`,
        `Check provider or proxy health; refusing to align embeddings with duplicate data[].index.`,
      );
    }
    if (rawIndex !== pos) reordered = true;
    ordered[rawIndex] = row;
  }
  if (ordered.some(row => row === undefined)) {
    throw new AIConfigError(
      `${context} returned incomplete data[].index slots for ${expectedCount} input(s).`,
      `Check provider or proxy health; refusing to align embeddings with missing data[].index slots.`,
    );
  }
  return { rows: ordered as T[], reordered };
}

function extractEmbeddingResponseUsage(json: unknown): { inputTokens: number; outputTokens: 0 } | null {
  if (!json || typeof json !== 'object') return null;
  const raw = (json as { usage?: unknown }).usage;
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  for (const key of ['prompt_tokens', 'input_tokens', 'inputTokens', 'tokens', 'total_tokens'] as const) {
    const value = u[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return { inputTokens: value, outputTokens: 0 };
    }
  }
  return null;
}

export function wrapEmbeddingResponseOrderFetch(baseFetch?: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    let expectedCount: number | undefined;
    if (typeof init?.body === 'string') {
      try {
        const reqBody = JSON.parse(init.body);
        if (reqBody && typeof reqBody === 'object') {
          if (Array.isArray(reqBody.input)) expectedCount = reqBody.input.length;
          else if (typeof reqBody.input === 'string') expectedCount = 1;
        }
      } catch {
        // Non-JSON request body; validate index bounds against returned data length.
      }
    }

    const resp = await (baseFetch ? baseFetch(input as any, init as any) : fetch(input as any, init as any));
    if (!resp.ok) return resp;

    let json: unknown;
    try {
      json = await resp.clone().json();
    } catch {
      return resp;
    }
    if (!json || typeof json !== 'object' || !Array.isArray((json as { data?: unknown }).data)) {
      return resp;
    }

    const data = (json as { data: unknown[] }).data;
    const targetCount = expectedCount ?? data.length;
    let ordered: unknown[];
    let reordered: boolean;
    try {
      ({ rows: ordered, reordered } = orderEmbeddingRowsByIndex(data, targetCount, 'Embedding provider'));
    } catch (err) {
      void resp.body?.cancel?.().catch(() => {});
      const usage = extractEmbeddingResponseUsage(json);
      if (usage && err && typeof err === 'object') {
        Object.assign(err, { usage });
      }
      throw err;
    }
    if (!reordered) return resp;

    void resp.body?.cancel?.().catch(() => {});
    const headers = new Headers(resp.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(JSON.stringify({ ...(json as Record<string, unknown>), data: ordered }), {
      status: resp.status,
      statusText: resp.statusText,
      headers,
    });
  }) as unknown as typeof fetch;
}
