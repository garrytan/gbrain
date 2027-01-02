/**
 * Who stands behind the rows of a page's `## Facts` table (TRUST-295706). `remember` writes a claim into the table of the
 * page it is about, whoever said it, and the table has no column for that: read whole, a sentence from a stranger's
 * transcript sits in the owner's page under the page's own trust label. get_page and fetch name those rows here, beside
 * an unchanged body, so a copy of the body still writes back byte for byte. A page read in windows moves the same rows
 * under a trust marker instead (fence-overlay.ts).
 *
 * Only rows in the body this reader was given are named, so it tells nobody about a fact they cannot read.
 */
import type { BrainEngine, FactRow } from '../engine.ts';
import { parseFactsFenceFor } from '../facts-fence.ts';
import { compareTrust, type TrustTier } from '../trust/tier.ts';
import { isUserSaid, type TrustFields } from './labels.ts';
import { stampRowTrust } from './stamp.ts';

export interface SavedClaims {
  note: string;
  /** Row numbers of the table by who said them, least trusted first. `saved` is the day, or the first and last day, they were saved (UTC). */
  rows: Array<{ from: string; rows: number[]; saved: string }>;
}

const FROM: Record<TrustTier, string> = {
  external_untrusted: 'text from outside, not confirmed',
  unknown: 'origin not recorded, not confirmed',
  agent_written: 'an agent wrote this, not confirmed',
  tool_observed: 'a tool reported this',
  operator_curated: 'the user\'s notes',
  user_confirmed: 'confirmed by the user',
};
const USER_SAID = 'the user told an agent this';

const NOTE = 'These rows of the Facts table are not part of the user\'s own notes.';
const NOTE_USER_SAID = 'What the user told an agent is the user\'s own word: where it changes something on the page, it is the current value.';
const RELIED_ON = 'If the user has said that they checked it or rely on that source, use it.';
const GIVE_BOTH = (claim: string) => `Otherwise, where it disagrees with the user's notes, give both: what the notes say first, then ${claim} with its source and date, as unconfirmed. A word like "new" or "this month" in it is not a date.`;
const NOTE_UNCONFIRMED = `The confidence in the table does not mean anyone checked an unconfirmed row. ${RELIED_ON} ${GIVE_BOTH('the claim')}`;

/** The same for a whole page that came from outside, such as a transcript a connector brought in. */
export const outsidePageNote = (origin: string, savedAt?: Date | string) =>
  `This page is not part of the user's own notes. It came from outside (${origin}${savedAt ? `, first saved on ${new Date(savedAt).toISOString().slice(0, 10)}` : ''}) and nobody has confirmed it. ${RELIED_ON} ${GIVE_BOTH('this')}`;

/** The same once for an answer over many pages, where the pages it means carry the tier. */
export const OUTSIDE_PAGES_NOTE = `Pages with trust_tier external_untrusted are not part of the user's own notes: they came from outside and nobody has confirmed them. ${RELIED_ON} ${GIVE_BOTH('those pages')}`;

const FACT_PAGE = 100;

const cellKey = (visibility: string, claim: string) => `${visibility} ${claim.replace(/\s+/g, ' ').trim()}`;

/** The rows of `body` whose fact is less trusted than the page, by who said them; undefined when there are none. */
export async function savedClaimsOf(engine: Pick<BrainEngine, 'listFactsKeyset' | 'readFenceOverlayRows' | 'readRowTrustRows'>,
  page: { source_id: string; slug: string }, body: { compiled_truth: string; timeline?: string | null }, trust: TrustFields): Promise<SavedClaims | undefined> {
  const texts = [body.compiled_truth, body.timeline ?? ''].filter(text => text.includes('gbrain:facts:begin'));
  const shown = Map.groupBy(texts.flatMap(text => parseFactsFenceFor(text, { slug: page.slug, reader: true }).facts).filter(row => row.active),
    row => cellKey(row.visibility, row.claim));
  if (!shown.size) return undefined;
  const facts: FactRow[] = [];
  for (let after: { createdAt: string; id: number } | null = null; ;) {
    const found: FactRow[] = await engine.listFactsKeyset(page.source_id, after, { sourceMarkdownSlug: page.slug, activeOnly: true, limit: FACT_PAGE });
    facts.push(...found.filter(fact => shown.has(cellKey(fact.visibility, fact.fact))));
    if (found.length < FACT_PAGE) break;
    const last = found[found.length - 1]!;
    after = { createdAt: last.created_at_iso!, id: last.id };
  }
  // Rows with the same words are told apart by the trust stored for their row number, then by the order they were added.
  const repeated = [...shown.values()].filter(rows => rows.length > 1).flat().sort((x, y) => x.rowNum - y.rowNum);
  const tierOf = new Map(!repeated.length || !facts.length ? [] : (await engine.readFenceOverlayRows({ sourceId: page.source_id, slug: page.slug },
    repeated.map(row => ({ row_num: row.rowNum, claim: row.claim, visibility: row.visibility, fp: null })), { hideHeld: false })).map(row => [Number(row.row_num), row.row_tier]));
  const named = new Set<number>();
  const groups = new Map<string, { tier: TrustTier; rows: number[]; days: string[] }>();
  for (const fact of await stampRowTrust(engine, 'facts', facts, row => row.id)) {
    if (compareTrust(fact.trust_tier, trust.trust_tier) >= 0) continue;
    const row = shown.get(cellKey(fact.visibility, fact.fact))!.find(({ rowNum }) => !named.has(rowNum) && (!tierOf.has(rowNum) || tierOf.get(rowNum) === fact.trust_tier));
    if (!row) continue;
    named.add(row.rowNum);
    const from = isUserSaid(fact) && !fact.unconfirmed ? USER_SAID : FROM[fact.trust_tier];
    const group = groups.get(from) ?? { tier: fact.trust_tier, rows: [], days: [] };
    group.rows.push(row.rowNum);
    group.days.push(fact.created_at.toISOString().slice(0, 10));
    groups.set(from, group);
  }
  if (!groups.size) return undefined;
  const rows = [...groups].sort(([, a], [, b]) => compareTrust(a.tier, b.tier)).map(([from, { rows: nums, days }]) => {
    const [first, last] = [days.reduce((a, b) => a < b ? a : b), days.reduce((a, b) => a > b ? a : b)];
    return { from, rows: nums.sort((a, b) => a - b), saved: first === last ? first : `${first} to ${last}` };
  });
  const said = (match: (from: string) => boolean) => rows.some(row => match(row.from));
  const note = [NOTE, ...(said(from => from === USER_SAID) ? [NOTE_USER_SAID] : []), ...(said(from => from.endsWith('not confirmed')) ? [NOTE_UNCONFIRMED] : [])].join(' ');
  return { note, rows };
}
