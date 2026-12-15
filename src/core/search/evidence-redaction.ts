/**
 * A remote reader's view of a fetched page's text, for evidence delivery (search/evidence-delivery.ts).
 *
 * Delivery cuts each page that is not stored in segments to this view before it plans or pays for any block, so the
 * delivered text, the budget spent on it and the delivery's token counts never depend on citation text the reader
 * cannot read. The view itself comes from ops/timeline-quote.ts through search/evidence.ts hiddenCitationRedactor;
 * this module takes it as a callback because timeline-quote.ts imports evidence-delivery.ts.
 */
import type { ChunkWindowPage } from './chunk-windows.ts';

/** How a remote reader may see a page's body: its canonical visible body, and one chunk's text against it (ops/timeline-quote.ts). */
export interface HiddenCitationRedactor {
  canon(sourceId: string, compiledTruth: string, timeline: string): Promise<string[]>;
  chunk(sourceId: string, text: string, canon: string[]): Promise<string>;
}

/**
 * Cut `page` (body columns and chunk texts) to what the redactor lets the reader see. True when anything changed: the
 * page's line numbers then no longer match the stored page, so its blocks carry no line range.
 */
export async function redactPageText(page: ChunkWindowPage, redactor: HiddenCitationRedactor): Promise<boolean> {
  const truth = page.compiled_truth ?? '', timeline = page.timeline ?? '';
  const canon = await redactor.canon(page.source_id, truth, timeline);
  if (canon[0] === truth && canon[1] === timeline) return false;
  page.compiled_truth = canon[0];
  page.timeline = canon[1];
  for (const c of page.chunks) c.chunk_text = await redactor.chunk(page.source_id, c.chunk_text, canon);
  return true;
}
