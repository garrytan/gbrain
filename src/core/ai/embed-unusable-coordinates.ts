/**
 * JSON has no NaN or Infinity, so a provider whose vector holds one answers with `null` in that position (a server
 * serializing with Python's json writes a bare `NaN`, an overflowing one `1e999`). The AI SDK rejects the whole
 * response for it, so one bad coordinate discarded every paid vector of the request and, because the same text
 * returns the same vector, did so again on every run.
 *
 * For such a response this returns the `embedMany` result it stands for, with each affected row as all-NaN, so the
 * gateway's per-item screen (#4616) refuses those inputs alone. Any other failure is rethrown unchanged.
 */
const BARE_NON_FINITE = /(?<=[[,]\s*)-?(?:NaN|Infinity)(?=\s*[,\]])/g;

function answeredBody(error: unknown): unknown {
  for (const layer of [error, (error as { lastError?: unknown } | null)?.lastError]) {
    const { statusCode, responseBody } = (layer ?? {}) as { statusCode?: unknown; responseBody?: unknown };
    if (typeof statusCode !== 'number' || statusCode < 200 || statusCode > 299 || typeof responseBody !== 'string') continue;
    try {
      return JSON.parse(responseBody);
    } catch {
      try { return JSON.parse(responseBody.replace(BARE_NON_FINITE, 'null')); } catch { return undefined; }
    }
  }
  return undefined;
}

export function resultWithUnusableCoordinates(error: unknown, inputs: number) {
  const body = answeredBody(error) as { data?: unknown; usage?: { total_tokens?: unknown; prompt_tokens?: unknown } } | null | undefined;
  const data = body?.data;
  if (!Array.isArray(data) || data.length !== inputs) throw error;
  let unusable = 0;
  const embeddings = data.map(row => {
    const vector = (row as { embedding?: unknown } | null)?.embedding;
    if (!Array.isArray(vector) || !vector.length || !vector.every(x => x === null || typeof x === 'number')) throw error;
    if (vector.every(x => Number.isFinite(x))) return vector as number[];
    unusable++;
    return new Array<number>(vector.length).fill(Number.NaN);
  });
  if (!unusable) throw error;
  const reported = body!.usage?.total_tokens ?? body!.usage?.prompt_tokens;
  return { embeddings, usage: { tokens: typeof reported === 'number' ? reported : Number.NaN }, responses: [{ body }] };
}
