/**
 * carbon 2: think and synthesize are remote-callable, and the gather's page text goes into the model prompt and the
 * extractive digest. A citation bullet whose cited page the reader cannot read (and its indented detail lines, and the
 * chunks cut from inside such a block) must reach neither. These helpers are the one place the think pipeline applies
 * the same filters search does: only a strictly trusted local caller (remote === false) keeps the text unchanged.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { SearchResult } from '../types.ts';
import { withoutHiddenCitationHits } from '../search/evidence.ts';
import { withoutHiddenSourceBullets } from '../ops/timeline-quote.ts';

/** The reader as the citation filters see it: untrusted, on this engine (page visibility is the world-only reader's). */
const readerCtx = (engine: BrainEngine): OperationContext => ({ engine, remote: true }) as unknown as OperationContext;

/**
 * Search hits (a hybrid gather, delivered evidence) as an untrusted reader may see them: a hit that is only hidden
 * citation text drops, a hit that holds a hidden bullet keeps its visible text. `call` keys the per-call caches and
 * carries the query the keyword re-check uses. An error throws (the caller drops the stream: fail closed).
 */
export async function readableThinkHits<T extends SearchResult>(engine: BrainEngine, remote: boolean | undefined, call: Record<string, unknown>, rows: T[]): Promise<T[]> {
  if (remote === false) return rows;
  return await withoutHiddenCitationHits(readerCtx(engine), call, rows) as T[];
}

/** A page's lead text as an untrusted reader may see it: each citation block whose cited page they cannot read is cut. */
export async function readableThinkLead(engine: BrainEngine, remote: boolean | undefined, sourceId: string, text: string): Promise<string> {
  if (remote === false || !text) return text;
  return withoutHiddenSourceBullets({ engine }, sourceId, text);
}
