/** The facts filed on a page: which are automatic, which someone added, and which lost the text they were extracted from. */
import type { BrainEngine } from '../engine.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { stripManagedFencesForExtraction } from './durable-coverage.ts';
import { PAGE_EXTRACTION_SOURCE_LIST } from './gone-page-facts.ts';

export type Body = { compiled_truth?: string | null; timeline?: string | null; body_storage?: 'inline' | 'segmented' | null };
export interface FiledFact { id: number; row_num: number; fact: string; visibility: string; source: string; /** Extracted by gbrain and touched by nobody since. */ automatic: boolean;
  /** Extracted from this page's own text. */ own_text: boolean; /** Written by something other than a whole-page save: remember, a file edit, a row edit. */ added: boolean }

/** The page's live, numbered facts and where each came from. */
export async function filedFacts(engine: BrainEngine, sourceId: string, slug: string): Promise<FiledFact[]> {
  return (await engine.executeRaw<FiledFact>(`SELECT f.id, f.row_num, f.fact, f.visibility, COALESCE(f.source, '') AS source,
      f.source = ANY($3::text[]) AND COALESCE(f.source_session, '') ~ '^(put_page|sync|connector):'
        AND NOT COALESCE(f.write_origin ? 'owner_decision', false)
        AND NOT EXISTS (SELECT 1 FROM persistence_requests w WHERE w.id = f.last_write_request_id AND w.operation NOT IN ('extract_facts', 'submit_job'))
        AND NOT EXISTS (SELECT 1 FROM persistence_requests m WHERE m.source_id = f.source_id AND m.slug = $2 AND m.operation = 'remember'
          AND m.state = 'committed' AND m.outcome->>'id' = f.id::text) AS automatic,
      COALESCE(f.source_session, '') = ANY($4::text[]) AS own_text,
      EXISTS (SELECT 1 FROM persistence_requests a WHERE a.id = f.write_request_id AND (a.operation NOT IN ('put_page', 'capture')
        OR starts_with(COALESCE(a.intent->>'kind', ''), 'managed_file_'))) AS added
    FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
      AND COALESCE(f.source, '') NOT LIKE 'cli:extract-conversation-facts%' ORDER BY f.row_num`,
  [sourceId, slug, [...PAGE_EXTRACTION_SOURCE_LIST], [`put_page:${slug}`, `sync:${slug}`]]))
    .map(row => ({ ...row, id: Number(row.id), row_num: Number(row.row_num) }));
}

/** Those of `ids` that someone added: every fact but an automatic one. */
export async function addedFactIds(engine: BrainEngine, sourceId: string, slug: string, ids: readonly number[]): Promise<number[]> {
  return (await filedFacts(engine, sourceId, slug)).filter(row => !row.automatic && ids.includes(row.id)).map(row => row.id);
}

const WORD = /\d+(?:[.,:/-]\d+)*|\p{L}[\p{L}\p{M}]*/gu;
const COMMON = new Set(['the', 'and', 'for', 'was', 'were', 'with', 'that', 'this', 'from', 'has', 'have', 'had', 'are', 'its', 'his', 'her', 'their', 'not', 'but', 'you', 'who']);
const words = (text: string) => new Set((text.normalize('NFKC').toLowerCase().match(WORD) ?? [])
  .map(word => /^\d/.test(word) ? word.replace(/,(?=\d{3}(?:\D|$))/g, '') : word).filter(word => /^\d/.test(word) || word.length > 2 && !COMMON.has(word)));
const sentences = (text: string) => text.split(/\n+|(?<=[.!?])\s+/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);

/**
 * True when `after` no longer has the text of `before` that states `fact`: a number of the fact that `before` had is
 * nowhere in `after`, or none of the sentences that share most words with the fact is left. A fact that shares no word
 * with `before` cannot be placed, so it is not judged gone.
 */
export function factTextGone(fact: string, before: string, after: string): boolean {
  const claim = [...words(fact)], had = words(before), has = words(after);
  if (claim.some(word => /^\d/.test(word) && had.has(word) && !has.has(word))) return true;
  let best = 0, support: string[] = [];
  for (const sentence of sentences(before)) {
    const own = words(sentence), score = claim.filter(word => own.has(word)).length;
    if (score > best) { best = score; support = [sentence]; } else if (score && score === best) support.push(sentence);
  }
  if (!best) return false;
  const left = new Set(sentences(after));
  return !support.some(sentence => left.has(sentence));
}

const prose = (page: Body) => stripManagedFencesForExtraction(page.compiled_truth ?? '');

/** The automatic facts extracted from this page whose text the new body no longer has; none when a body was not read whole. */
export async function goneAutomaticFacts(engine: BrainEngine, input: { sourceId: string; slug: string; before: Body | null; after: Body }): Promise<Array<{ id: number; row_num: number }>> {
  if (!input.before || bodyUnread(input.before) || bodyUnread(input.after)) return [];
  const before = prose(input.before), after = prose(input.after);
  if (before === after) return [];
  return (await filedFacts(engine, input.sourceId, input.slug)).filter(row => row.automatic && row.own_text && factTextGone(row.fact, before, after))
    .map(({ id, row_num }) => ({ id, row_num }));
}
