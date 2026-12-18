import type { BrainEngine } from './engine.ts';

/**
 * One read of a source row for everything a file import's preparation asks of it
 * (configured root, owner trust default, contextual-retrieval mode). Make one per
 * file. A failed read is not kept.
 */
export function sourceRowReader(engine: Pick<BrainEngine, 'getSource'>): BrainEngine['getSource'] {
  const rows = new Map<string, ReturnType<BrainEngine['getSource']>>();
  return id => {
    let row = rows.get(id);
    if (!row) { rows.set(id, row = engine.getSource(id)); row.catch(() => rows.delete(id)); }
    return row;
  };
}
