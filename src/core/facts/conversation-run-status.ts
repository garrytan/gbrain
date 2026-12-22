/**
 * Run status and exit semantics for `gbrain extract-conversation-facts`:
 * a partial run (some pages extracted, some failed) is a success that lists
 * its failed pages; only a run where every attempted page failed, or a model
 * without pricing, exits nonzero.
 */
import type { ParseResult, UnclearDateOrder } from '../conversation-parser/types.ts';

interface RunCounts { pages_failed: number; pages_processed: number }
interface FailedPages { failed_pages: Array<{ slug: string; error: string }> }

const FAILED_PAGES_LISTED = 50;

/** ok: nothing failed; partial: some pages extracted and some failed; failed: every attempted page failed. */
export function extractRunStatus(r: RunCounts): 'ok' | 'partial' | 'failed' {
  return r.pages_failed === 0 ? 'ok' : r.pages_processed > 0 ? 'partial' : 'failed';
}

/** CLI exit status: 0 for ok and partial runs; 1 when every attempted page failed or a model has no pricing. */
export function extractExitCode(r: RunCounts, unpricedModels: number): 0 | 1 {
  return extractRunStatus(r) === 'failed' || unpricedModels > 0 ? 1 : 0;
}

/** Keep the first 50 failed pages with their error for the summary and the JSON envelope. */
export function recordFailedPage(result: FailedPages, slug: string, error: string): void {
  listRunPage(result.failed_pages, { slug, error: error.slice(0, 300) });
}

/** Keep the first 50 entries of a per-page list in the summary and the JSON envelope. */
export function listRunPage<T>(list: T[], entry: T): void {
  if (list.length < FAILED_PAGES_LISTED) list.push(entry);
}

/** #13249: a page whose dates fit two orders, with one of them as written and both readings. */
export interface UnclearDatePage extends UnclearDateOrder { slug: string }

/** Lists such a page in the run's result and says how to choose, once, when the page is read. */
export function noteUnclearDates(result: { unclear_date_pages?: UnclearDatePage[] }, sourceId: string, slug: string, date: UnclearDateOrder | undefined): void {
  if (!date) return;
  listRunPage(result.unclear_date_pages ??= [], { slug, ...date });
  const order = date.other.slice(8) === date.text.split(/[/.-]/)[0]!.padStart(2, '0') ? 'day_first' : 'month_first';
  process.stderr.write(`[extract-conversation-facts] ${slug}: the dates of this chat fit two orders; ${date.text} was read as ${date.read} and could be ${date.other}. `
    + `If that is wrong: gbrain config set brain.date_order ${order}, then gbrain extract-conversation-facts --source-id ${sourceId} --slug ${slug} --force\n`);
}

/** GST-3347: the code of an unparsed page's cause, so a caller can count causes without reading the prose. */
export type UnparsedReason = 'label_list' | 'no_format_line' | 'below_floor' | 'no_formats' | 'no_message_lines';

/** GST-3251: why a page's parse produced no speaker turns, for unparsed_pages and the SKIP line. */
export function unparsedCause(parse: ParseResult, llmFallback: boolean): { reason: UnparsedReason; cause: string } {
  const fallback = llmFallback && parse.phase === 'no_match' ? '; the LLM fallback found none either' : '';
  const nm = parse.no_match;
  if (nm?.reason === 'label_list') return { reason: 'label_list', cause: `the best format, ${nm.pattern_id}, gave turns with no repeated speaker (a list of labels, not a conversation)${fallback}` };
  if (nm && nm.score === 0) return { reason: 'no_format_line', cause: `no line matched any conversation format${fallback}` };
  if (nm) return { reason: 'below_floor', cause: `no conversation format matched: the closest, ${nm.pattern_id}, matched ${(nm.score * 100).toFixed(1)}% of lines, under the 5% floor${fallback}` };
  if (parse.phase === 'no_match') return { reason: 'no_formats', cause: `the page body is empty or every built-in format is disabled${fallback}` };
  return { reason: 'no_message_lines', cause: `the ${parse.matched_pattern_id ?? parse.phase} format matched no message lines` };
}
