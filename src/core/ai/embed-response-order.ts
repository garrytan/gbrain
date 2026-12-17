/**
 * OpenAI-shaped embedding responses tag each vector with the `index` of the input it belongs to, and `data` is not
 * required to come in input order (batching proxies and parallel backends answer out of order). The AI SDK returns
 * `data` in array order without reading `index`, so a reordered answer would store each vector under another text.
 *
 * Rows are reordered only when their indexes are exactly 0..n-1, each once. A response with no `index`, or with
 * indexes that are not a permutation (some servers answer `index: 0` on every row), keeps its array order.
 */
function inputPositions(data: unknown): number[] | null {
  if (!Array.isArray(data)) return null;
  const seen = new Set<number>();
  for (const row of data) {
    const index = (row as { index?: unknown } | null)?.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= data.length || seen.has(index)) return null;
    seen.add(index);
  }
  return [...seen];
}

function place<T>(items: readonly T[], positions: readonly number[]): T[] {
  const out = new Array<T>(items.length);
  items.forEach((item, i) => { out[positions[i]!] = item; });
  return out;
}

/** The rows of one response's `data`, in input order. */
export function rowsInInputOrder<T>(data: T[]): T[] {
  const positions = inputPositions(data);
  return positions ? place(data, positions) : data;
}

/** An `embedMany` result's vectors in input order. `embedMany` concatenates one response per provider request. */
export function embeddingsInInputOrder<T>(result: { embeddings: T[]; responses?: ReadonlyArray<{ body?: unknown } | undefined> }): T[] {
  const bodies = (result.responses ?? []).map(response => (response?.body as { data?: unknown } | null | undefined)?.data);
  if (!bodies.length || !bodies.every(Array.isArray)) return result.embeddings;
  if (bodies.reduce((n: number, data) => n + (data as unknown[]).length, 0) !== result.embeddings.length) return result.embeddings;
  const out: T[] = [];
  let offset = 0;
  for (const data of bodies as unknown[][]) {
    const slice = result.embeddings.slice(offset, offset + data.length);
    const positions = inputPositions(data);
    out.push(...(positions ? place(slice, positions) : slice));
    offset += data.length;
  }
  return out;
}
