/**
 * A remote reader's view of a fetched page's text, for evidence delivery (search/evidence-delivery.ts).
 *
 * Delivery cuts each page that is not stored in segments to this view before it plans or pays for any block, so the
 * delivered text, the budget spent on it and the delivery's token counts never depend on citation text the reader
 * cannot read. The view itself comes from ops/timeline-quote.ts through search/evidence.ts hiddenCitationRedactor;
 * this module takes it as a callback because timeline-quote.ts imports evidence-delivery.ts.
 */

/** How a remote reader may see a page's body: its canonical visible body, and one chunk's text against it (ops/timeline-quote.ts). */
export interface HiddenCitationRedactor {
  canon(sourceId: string, compiledTruth: string, timeline: string): Promise<string[]>;
  chunk(sourceId: string, text: string, canon: string[]): Promise<string>;
}

/**
 * The reader's view of one inline page body (`truth`, `timeline`), or null when the reader sees all of it. The page's
 * chunk texts are cut to the same view in place. The caller (evidence-delivery.ts deliverEvidence, the reviewed body
 * reader) passes the body and stores the view; the page's line numbers then no longer match the stored page, so its
 * blocks carry no line range.
 */
export async function redactedBody(sourceId: string, truth: string, timeline: string, chunks: Array<{ chunk_text: string }>,
  redactor: HiddenCitationRedactor): Promise<[string, string] | null> {
  const canon = await redactor.canon(sourceId, truth, timeline);
  if (canon[0] === truth && canon[1] === timeline) return null;
  for (const c of chunks) c.chunk_text = await redactor.chunk(sourceId, c.chunk_text, canon);
  return [canon[0] ?? '', canon[1] ?? ''];
}
