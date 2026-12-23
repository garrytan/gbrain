import type { BrainEngine } from '../engine.ts';
import { collapseFactReads, type CollapsedFactRead, type CollapseReadScope, type FactReadRow } from '../facts/capture-dedup.ts';

/**
 * One row per learned fact and its copies, grouped as recall groups them (collapseFactReads) but only when the text is
 * identical: `-5ms` and `5ms` share a fact fingerprint and are two things learned.
 */
export async function collapseCopies<R extends FactReadRow>(engine: BrainEngine, rows: R[], scope?: CollapseReadScope): Promise<CollapsedFactRead<R>[]> {
  return collapseFactReads(engine, rows.map(row => ({ ...row, fact_fingerprint: row.fact })), scope);
}
