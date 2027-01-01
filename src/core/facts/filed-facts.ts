/** The facts filed on a page: which are automatic, which someone added, and which lost the text they were extracted from. */
import type { BrainEngine } from '../engine.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { stripManagedFencesForExtraction } from './durable-coverage.ts';
import { PAGE_EXTRACTION_SOURCE_LIST } from './gone-page-facts.ts';
import { compareTrust, guessKeepsFact, maxTrust, storedTrustTier, type TrustTier, type WriteTrust } from '../trust/tier.ts';

export type Body = { compiled_truth?: string | null; timeline?: string | null; body_storage?: 'inline' | 'segmented' | null };
export interface FiledFact { id: number; row_num: number; fact: string; visibility: string; source: string; /** Extracted by gbrain and touched by nobody since. */ automatic: boolean;
  /** Extracted from this page's own text. */ own_text: boolean; /** Written by a whole-page save, or stated by one before the fact had a page, so its program knows it without reading the page. */ by_save: boolean;
  /** Not known to come from a whole-page save (remember, a file edit, a row edit), or confirmed by the owner. */ added: boolean;
  /** Confirmed by the owner now, so no page save expires it. */ trusted: boolean;
  /** The highest trust it had. A less trusted save lowers the page and the facts taken from it before this is asked, and they stay lowered (trust/propagation.ts). */ tier: TrustTier;
  /** The `content_origin` it was saved with. */ origin: string | null }

/**
 * The page's live, numbered facts and where each came from. `write_origin` names the channel that first wrote a row and
 * outlives the receipt's intent, so a row nothing can place counts as added. A save that changes another cell of a row
 * restamps it, so the operation that created the row decides first; a compacted receipt still says `imported_file`. An
 * edit through a synced file leaves only the sync as the row's last writer, so that makes a fact added too. Before an
 * automatic one is dropped, ask `rememberedIds`. An ontology observation is no fact of the table: an older gbrain moved some into it, and
 * `gbrain repair ontology-facts` restores those, retired ones included.
 */
export async function filedFacts(engine: BrainEngine, sourceId: string, slug: string): Promise<FiledFact[]> {
  return (await engine.executeRaw<Omit<FiledFact, 'tier'> & { confirmed: boolean; now_tier: string; highest_tier: string | null }>(`SELECT * FROM (SELECT f.id, f.row_num, f.fact, f.visibility, COALESCE(f.source, '') AS source,
      f.source = ANY($3::text[]) AND COALESCE(f.source_session, '') ~ '^(put_page|sync|connector):'
        AND NOT COALESCE(f.write_origin ? 'owner_decision', false)
        AND NOT EXISTS (SELECT 1 FROM persistence_requests w WHERE w.id = f.last_write_request_id AND w.operation NOT IN ('extract_facts', 'delete_page', 'restore_page')
          AND NOT (w.operation = 'submit_job' AND COALESCE(w.intent->>'kind', 'managed_sync') NOT LIKE 'managed\\_sync%')) AS automatic,
      COALESCE(f.source_session, '') = ANY($4::text[]) AS own_text,
      (COALESCE(f.write_origin->>'channel', '') ~ ':(put_page|put_pages|capture)$' OR EXISTS (SELECT 1 FROM persistence_requests a
        WHERE a.id = f.write_request_id AND f.write_origin IS NULL AND a.operation IN ('put_page', 'capture') AND a.intent IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM persistence_requests a WHERE a.id = f.write_request_id AND (a.operation NOT IN ('put_page', 'capture')
          OR starts_with(COALESCE(a.intent->>'kind', ''), 'managed_file_') OR a.outcome->>'imported_file' = 'true'))
        OR EXISTS (SELECT 1 FROM persistence_requests a WHERE a.id = (f.write_origin->>'stated_by')::uuid AND a.operation IN ('put_page', 'capture')
          AND NOT starts_with(COALESCE(a.intent->>'kind', ''), 'managed_file_') AND a.outcome->>'imported_file' IS DISTINCT FROM 'true') AS by_save,
      COALESCE(f.write_origin ? 'owner_decision', false) AS confirmed, f.write_origin->>'content_origin' AS origin, f.trust_tier IS NOT DISTINCT FROM 'user_confirmed' AS trusted,
      f.trust_tier AS now_tier, COALESCE(f.write_origin->'input_lowered'->>'highest', f.write_origin->'input_lowered'->>'from') AS highest_tier,
      COALESCE(f.source, '') LIKE 'cli:extract-conversation-facts%' AND COALESCE(f.write_origin->>'channel', '') !~ ':remember$'
        AND NOT EXISTS (SELECT 1 FROM persistence_requests a WHERE a.id = f.write_request_id AND a.operation = 'remember') AS extractor
    FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL AND f.expired_at IS NULL AND f.dimension IS NULL) filed
    WHERE NOT extractor ORDER BY row_num`,
  [sourceId, slug, [...PAGE_EXTRACTION_SOURCE_LIST], [`put_page:${slug}`, `sync:${slug}`]]))
    .map(({ confirmed, now_tier, highest_tier, ...row }) => ({ ...row, tier: maxTrust(storedTrustTier(now_tier), storedTrustTier(highest_tier ?? now_tier)), id: Number(row.id), row_num: Number(row.row_num), added: !row.by_save || confirmed }));
}

/**
 * The facts among `ids` that a `remember` answered with: it states an existing fact again without changing its row, so
 * only its receipt shows that someone stands behind an automatic fact. Receipts have no index by page; ask only for
 * facts about to be dropped. One answered before a page save stated the fact (`stated_by`) is the save's own by now.
 */
export async function rememberedIds(engine: BrainEngine, sourceId: string, ids: readonly number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  return new Set((await engine.executeRaw<{ id: string }>(`SELECT DISTINCT r.outcome->>'id' AS id FROM persistence_requests r
    WHERE r.source_id = $1 AND r.operation = 'remember' AND r.state = 'committed' AND r.outcome->>'id' = ANY($2::text[])
      AND NOT EXISTS (SELECT 1 FROM facts f JOIN persistence_requests s ON s.id = (f.write_origin->>'stated_by')::uuid WHERE f.source_id = $1 AND f.id::text = r.outcome->>'id' AND s.created_at >= r.created_at)`, [sourceId, ids.map(String)])).map(row => Number(row.id)));
}

/** Those of `ids` that someone added: every fact but an automatic one nobody stated. */
export async function addedFactIds(engine: BrainEngine, sourceId: string, slug: string, ids: readonly number[]): Promise<number[]> {
  const filed = (await filedFacts(engine, sourceId, slug)).filter(row => ids.includes(row.id));
  const remembered = await rememberedIds(engine, sourceId, filed.filter(row => row.automatic).map(row => row.id));
  return filed.filter(row => !row.automatic || remembered.has(row.id)).map(row => row.id);
}

const WORD = /\d+(?:[.,:/-]\d+)*|\p{L}[\p{L}\p{M}]*/gu;
const COMMON = new Set(['the', 'and', 'for', 'was', 'were', 'with', 'that', 'this', 'from', 'has', 'have', 'had', 'are', 'its', 'his', 'her', 'their', 'not', 'but', 'you', 'who']);
const words = (text: string) => new Set((text.normalize('NFKC').toLowerCase().match(WORD) ?? [])
  .map(word => /^\d/.test(word) ? word.replace(/,(?=\d{3}(?:\D|$))/g, '') : word).filter(word => /^\d/.test(word) || word.length > 2 && !COMMON.has(word)));

/** Text without its layout: no quote or list marks, emphasis or link targets. A checkbox, a strike and a sign are text. An item, a heading and a table row become blocks of their own. */
const unmarked = (text: string) => text.replace(/\r\n?/g, '\n').replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
  .replace(/^[ \t]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)+|^(?=[ \t]*\|)/gm, '\n').replace(/^[ \t]*#{1,6}[ \t]+(.*)$/gm, '\n$1\n')
  .replace(/\[\[([^[\]|\n]*)(?:\|([^[\]\n]*))?\]\]/g, (_, slug: string, shown?: string) => shown ?? slug.split('#')[0]!.split('/').pop()!.replace(/-/g, ' '))
  .replace(/\[([^[\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
  .replace(/(?<![\p{L}\p{N}*_`])[*_`]+(?=[^\s*_`])|(?<=[^\s*_`])[*_`]+(?![\p{L}\p{N}*_`])/gu, '');
/** An item often has no full stop where the same words in a paragraph do; a question mark changes the statement. */
const unended = (line: string) => line.replace(/(?<![.,;:])[.,;:]+$/, '');
/** The sentences of `text`, each joined over its line breaks (`whole`), and as its separate lines (`lines`): a list of values without full stops is one sentence too. */
const sentences = (text: string) => unmarked(text).split(/\n[ \t]*\n/).flatMap(block => block.split(/(?<=[.!?])\s+/)).map(sentence => {
  const lines = sentence.split('\n').map(line => line.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean);
  return { whole: unended(lines.join(' ')), lines: lines.map(unended) };
}).filter(sentence => sentence.whole);

const NUMBER = /^\d/, DATE = /^(?:19|20)\d\d(?:-\d\d){0,2}$/;

/**
 * True when `before` states `fact` and `after` no longer does: a number of the fact is nowhere in `after`, or none of the
 * sentences closest to it is left. A sentence is left when `after` has it, however it is wrapped, listed, emphasized or
 * linked, or has those of its lines that hold the fact's words. A fact `before` does not state (a number of it is missing
 * there, or no sentence has half its words) came from an older text; it is left alone, because this write did not remove that text.
 */
export function factTextGone(fact: string, before: string, after: string): boolean {
  const claim = [...words(fact)].filter(word => !DATE.test(word)), had = words(before), has = words(after);
  const numbers = claim.filter(word => NUMBER.test(word));
  if (numbers.some(word => !had.has(word))) return false;
  if (numbers.some(word => !has.has(word))) return true;
  const held = (text: string) => { const own = words(text); return claim.filter(word => own.has(word)).length; };
  let best = 0, closest: ReturnType<typeof sentences> = [];
  for (const sentence of sentences(before)) {
    const score = held(sentence.whole);
    if (score > best) { best = score; closest = [sentence]; } else if (score && score === best) closest.push(sentence);
  }
  if (!best || (!numbers.length && best * 2 < claim.length)) return false;
  const left = new Set(sentences(after).flatMap(({ whole, lines }) => [whole, ...lines]));
  return !closest.some(({ whole, lines }) => left.has(whole) || held(lines.filter(line => left.has(line)).join('\n')) === best);
}

const prose = (page: Body) => stripManagedFencesForExtraction(page.compiled_truth ?? '');

/**
 * The automatic facts extracted from this page whose text the new body no longer has; none when a body was not read
 * whole. #5575: a writer never expires a fact more trusted than itself, so those stay. So does one the user may have said when
 * the save is an agent's guess (guessKeepsFact); what came from a tool's text was never that.
 */
export async function goneAutomaticFacts(engine: BrainEngine, input: { sourceId: string; slug: string; before: Body | null; after: Body; writer: WriteTrust | null }): Promise<Array<{ id: number; row_num: number }>> {
  if (!input.before || bodyUnread(input.before) || bodyUnread(input.after)) return [];
  const before = prose(input.before), after = prose(input.after);
  if (before === after) return [];
  const gone = (await filedFacts(engine, input.sourceId, input.slug)).filter(row => row.automatic && row.own_text && compareTrust(row.tier, input.writer?.tier ?? 'unknown') <= 0
    && !(compareTrust(row.tier, 'external_untrusted') > 0 && guessKeepsFact(input.writer?.origin?.content_origin, { content_origin: row.origin })) && factTextGone(row.fact, before, after));
  const remembered = await rememberedIds(engine, input.sourceId, gone.map(row => row.id));
  return gone.filter(row => !remembered.has(row.id)).map(({ id, row_num }) => ({ id, row_num }));
}
