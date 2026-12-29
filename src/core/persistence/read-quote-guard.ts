/**
 * #13054: what a remote write of text read from a page must not store in place of the page's own: the quote fences and
 * tool-call summaries reads add (search/transcript-quote.ts). commit_page_upload and edit_page call these at
 * preparation, on a body of any size, so every body is read in chunks and none is held whole.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { readSegmentedBody } from '../page-body/ingest.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { BodyReplacement } from '../page-body/splice.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { isQuotedPageType, readToolCalls, summarizedToolCall } from '../search/transcript-quote.ts';
import type { Page } from '../types.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import type { WriteRequest } from './model.ts';

/** `chunks` of UTF-8 as text, a character cut between two of them kept whole. */
export async function* decoded(chunks: AsyncIterable<Uint8Array | string>): AsyncIterable<string> {
  const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
  for await (const chunk of chunks) yield typeof chunk === 'string' ? utf8.decode() + chunk : utf8.decode(chunk, { stream: true });
  yield utf8.decode();
}

/** A stored page's body, `between` its two sections, with `replacements` (in stored bytes, in order) applied for a segmented one. */
export async function* storedBodyChunks(engine: BrainEngine, page: Page, replacements: readonly BodyReplacement[] = [], between = '\n\n', generation?: number): AsyncIterable<string> {
  if (!isSegmentedPage(page)) { yield `${page.compiled_truth ?? ''}${between}${page.timeline ?? ''}`; return; }
  yield* decoded(splicedBytes(readSegmentedBody(engine, Number(page.id), page.source_id, { generation }), replacements, between));
}

async function* splicedBytes(body: AsyncIterable<{ region: string; bytes: Uint8Array }>, replacements: readonly BodyReplacement[], between: string): AsyncIterable<Uint8Array | string> {
  let next = 0;
  let at = 0;
  let region = 'truth';
  for await (const part of body) {
    if (part.region !== region) {
      region = part.region;
      for (; next < replacements.length && replacements[next]!.start === at && replacements[next]!.end === at; next++) yield replacements[next]!.bytes;
      yield between;
    }
    const start = at;
    const end = start + part.bytes.length;
    for (; next < replacements.length && replacements[next]!.start < end; next++) {
      const r = replacements[next]!;
      if (r.start >= at) { yield part.bytes.subarray(at - start, r.start - start); yield r.bytes; }
      at = Math.max(at, Math.min(end, r.end));
      if (r.end > end) break;
    }
    yield part.bytes.subarray(at - start);
    at = end;
  }
  for (; next < replacements.length; next++) if (replacements[next]!.start >= at) yield replacements[next]!.bytes;
}

/**
 * Refuses a remote write whose body (`sent`, read again for each pass) puts a tool call's summary where the page stores
 * the call. Only pages whose calls reads summarize are compared, and a body with no summary costs no stored read.
 */
export async function assertToolCallsKept(engine: BrainEngine, row: WriteRequest, page: Page | null | undefined, tool: 'commit_page_upload' | 'edit_page',
  sent: () => AsyncIterable<string>, stored: () => AsyncIterable<string> = () => storedBodyChunks(engine, page!)): Promise<void> {
  if (!row.authority.remote || !page || page.deleted_at || !isQuotedPageType(page.type)) return;
  const written = await readToolCalls(sent(), PAGE_MAX_BYTES);
  if (!written.summaries.size) return;
  const before = await readToolCalls(stored(), PAGE_MAX_BYTES);
  const over = written.over || before.over;
  const lost = over ? null : summarizedToolCall(before, written);
  if (!over && !lost) return;
  await authorizePageVisibility(engine, row.authority, row.slug);
  if (!lost) {
    throw opError('invalid_params', `${tool}: this content has a tool-call summary, and it or ${row.slug} is too large to check that no stored call is replaced by one: it has too many different tool calls, or more than 12 MiB in one call or with no line to divide it at. Nothing was written. Take the summaries out of the text, or split the page into smaller pages.`,
      'Take the summaries out of the text, or split the page into smaller pages.');
  }
  const call = lost.tools.length ? `the stored tool call ${lost.tools.map(name => `"${name}"`).join(', ')}` : 'a stored tool call that names no tool';
  throw opError('invalid_params', `${tool}: this content has tool calls that a read of ${row.slug} summarized; writing it would replace ${call} with a summary, so nothing was written. To change that call on purpose, save in two steps: ${lost.insideCall
    ? 'first the page without the call and its summary, then the page with the new text' : 'first the text with the summary next to the unchanged call, then the change to the call'}.`,
    `Keep each stored call as it is and use edit_page with edits for the text around it, or read the page with get_page include_content: true (its content keeps the stored text) and write that back.`);
}
