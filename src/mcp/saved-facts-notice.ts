/** The saved-facts notice search and query print after their rows, on MCP and on the CLI (GST-2714). */

/**
 * Whole items after `head` while the block stays within `max` characters;
 * an item is never cut, so its provenance stays intact. The first item is
 * always shown, even alone over the ceiling. `more` counts the items left out.
 */
export function wholeItemsWithin(head: string, items: string[], sep: string, max: number): { text: string; more: number } {
  let text = head + items[0];
  let shown = 1;
  while (shown < items.length && text.length + sep.length + items[shown].length <= max) text += sep + items[shown++];
  return { text, more: items.length - shown };
}

/** The saved facts are often the answer: at 1,500 characters the fact that matched the question was among those left out. */
export const SAVED_FACTS_NOTICE_MAX_CHARS = 4_000;
/** Entities named in the calls that read the facts left out. */
const NAMED_RECALLS = 3;

export type SavedFactNotice = { fact: string; entity_slug: string | null; valid_from: string | null; saved_at?: string; source: string; linked_from?: string; corrected_by?: number; challenged_by?: number; quoted?: string; room_access?: { readable: unknown; reason?: string } };

/** When a fact was true from, or else when it was saved: an agent holding two facts that disagree must see which is newer. */
function savedOn(f: SavedFactNotice): string {
  if (f.valid_from != null) return `saved ${String(f.valid_from).slice(0, 10)}`;
  return f.saved_at ? `saved ${f.saved_at.slice(0, 16).replace('T', ' ')} UTC` : 'date unknown';
}

/** The calls that return the facts left out: each entity's own, or the same question when a fact names no entity. */
function recallCalls(left: SavedFactNotice[], question: string | undefined): string {
  const entities = [...new Set(left.map(f => f.entity_slug))];
  const named = entities.filter(e => e !== null).slice(0, NAMED_RECALLS).map(entity => `recall ${JSON.stringify({ entity })}`);
  if (question && (named.length === 0 || entities.includes(null))) named.push(`recall ${JSON.stringify({ query: question })}`);
  return named.length ? named.join(' or ') : 'recall';
}

/** The saved facts (remember) a search or query matched, as the block MCP and the CLI print after the rows; null when there are none. */
export function savedFactsNoticeBlock(savedFacts: SavedFactNotice[] | undefined, question?: string): string | null {
  if (!savedFacts?.length) return null;
  const { text, more } = wholeItemsWithin('Saved facts (remember): matches for this query\'s words, then the entity it names, then facts those point to; newest first in each. Where two disagree, compare the dates:\n',
    savedFacts.map(f => `- ${f.fact}${f.quoted ? '\n' : ''} [entity: ${f.entity_slug ?? 'none'}; ${savedOn(f)}; provenance: ${f.source}${f.linked_from ? `; named in a saved fact about ${f.linked_from}` : ''}${f.corrected_by ? '; corrected by a newer saved fact above' : ''}${f.challenged_by ? '; a newer saved fact in this list may replace it (not settled yet)' : ''}${f.room_access ? `; room: ${f.room_access.readable === true ? 'readable' : f.room_access.readable === false ? `not readable (${f.room_access.reason})` : `unknown (${f.room_access.reason})`}` : ''}]`),
    '\n', SAVED_FACTS_NOTICE_MAX_CHARS);
  return more ? `${text}\n(+${more} more, not shown: ${recallCalls(savedFacts.slice(-more), question)})` : text;
}

/** The CLI's saved-facts text for search and query: printed after the rows, or on stderr under --json so stdout stays the row array. */
export function cliSavedFacts(meta: { saved_facts?: unknown } | null | undefined, json: boolean): string {
  const block = Array.isArray(meta?.saved_facts) ? savedFactsNoticeBlock(meta.saved_facts as SavedFactNotice[]) : null;
  if (!block) return '';
  if (!json) return block + '\n';
  process.stderr.write(block + '\n');
  return '';
}
