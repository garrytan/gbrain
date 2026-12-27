/** Entity cards read facts only under the names that hold one a reader could be shown; these compare that with reading every name. */
import type { BrainEngine } from '../../src/core/engine.ts';

/** Runs `read` with every name of an entity counted as holding a fact. Throws when the card never asked which do. */
export async function readingEveryName<T>(engine: BrainEngine, read: () => Promise<T>): Promise<T> {
  const executeRaw = engine.executeRaw;
  let asked = 0;
  engine.executeRaw = (async (sql: string, params?: unknown[], ...rest: []) => {
    if (!sql.startsWith('SELECT DISTINCT entity_slug FROM facts')) return executeRaw.call(engine, sql, params, ...rest);
    asked++;
    return (params![1] as string[]).map(entity_slug => ({ entity_slug }));
  }) as typeof engine.executeRaw;
  try {
    const out = await read();
    if (!asked) throw new Error('no entity card asked which names hold a fact');
    return out;
  } finally {
    engine.executeRaw = executeRaw;
  }
}

/** An answer's text without what differs between two identical reads: how long it took. */
export const untimed = (text: string): string => text.replace(/"latency_ms":\d+/g, '"latency_ms":0');
