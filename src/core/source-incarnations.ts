import type { BrainEngine } from './engine.ts';
import { sortSourcesById } from './source-rows.ts';

/** The (id, incarnation) of each named source that exists, by id: the sources a repair preview hash binds. */
export async function sourceIncarnations(engine: Pick<BrainEngine, 'readSourceIncarnation'>, ids: readonly string[]): Promise<Array<{ id: string; incarnation: string }>> {
  const rows: Array<{ id: string; incarnation: string }> = [];
  for (const id of new Set(ids)) {
    const source = await engine.readSourceIncarnation(id);
    if (source) rows.push({ id, incarnation: source.incarnation });
  }
  return sortSourcesById(rows);
}
