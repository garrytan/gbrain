/**
 * Moving a page's records to another page row (page-state/rename-alias.ts movePageIdReferences): a rename that fell back
 * to a new page, the merge of a duplicate (persistence/twin-merge.ts), and `gbrain repair rename-identity`. The old row is soft-deleted afterwards and purged later, and the
 * purge takes every record still on it.
 *
 * `PAGE_MOVE_TABLES` names every table that points to a page and says what a move does with it: its rows move, GBrain
 * rebuilds them for the surviving page, or they stay, with the reason. test/page-move-keeps-records.test.ts compares the
 * list with the database's own tables, so a new table cannot be forgotten.
 *
 * When both pages hold a row under the same unique key only one can keep it. The other one goes when it says the same
 * thing or restates the page's text; one that differs is kept too, in its own table, so whoever may not read it there
 * does not find it anywhere else. How is each table's `otherwise` below.
 */
import type { BrainEngine } from '../engine.ts';
import { CLOSED_MARKS_SQL, unreadPageSql } from '../closed-mark.ts';
import { edgePairHash, refreshRelationships, relationshipKeysForPages } from '../link-relationships.ts';
import { onlyOwnerReadsSql } from '../link-single-value.ts';
import type { RelationshipScope } from '../link-validity.ts';
import { normalizeWeightForStorage, parseTakesFence, type ParsedTake } from '../takes-fence.ts';
import { asOtherReader } from '../trust/hidden-inputs.ts';
import { compareTrust, storedTrustTier, TRUST_TIERS } from '../trust/tier.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export type PageMoveRule = 'moves' | 'rebuilt' | 'stays';

const TEXT = 'Rebuilt from the page\'s text by the import that wrote the surviving page.';
const CURSOR = 'Progress of a background step over one version of the page\'s text; the step runs on the surviving page\'s own text.';
const SPEND = 'What a background step already spent on the old row; the surviving page keeps its own count.';
const LOG = 'A log of what happened to the old row; it has no foreign key, so the purge leaves it.';
const SEARCH_LOG = 'A log of what past searches and answers returned under the old name.';

/** Every table that names a page (a foreign key to `pages`, a page id or a page slug the purge deletes by), and what a move does with it. */
export const PAGE_MOVE_TABLES: Readonly<Record<string, { rule: PageMoveRule; why: string }>> = {
  links: { rule: 'moves', why: 'Links from, to and stated by the page.' },
  link_transitions: { rule: 'moves', why: 'Start and end dates of relationships; dates from add_link exist nowhere else.' },
  link_relationships: { rule: 'moves', why: 'When a relationship was first and last seen; the state itself is computed again after the move.' },
  link_edge_proposals: { rule: 'moves', why: 'Questions about relationships and the owner\'s answers.' },
  wanted_links: { rule: 'moves', why: 'Links to pages that do not exist yet.' },
  timeline_entries: { rule: 'moves', why: 'Dated entries of the page, and entries on other pages that this page is the event of.' },
  takes: { rule: 'moves', why: 'Takes with their outcomes; one that the surviving text replaced stays with the old text (moveTakes).' },
  synthesis_evidence: { rule: 'moves', why: 'Which takes a synthesis cites.' },
  drift_decisions: { rule: 'moves', why: 'Decisions about a take; page and row number follow the take.' },
  tags: { rule: 'moves', why: 'Tags someone added; tags from the file\'s frontmatter stay with the old text.' },
  raw_data: { rule: 'moves', why: 'Source payloads attached to the page.' },
  files: { rule: 'moves', why: 'Attachments.' },
  secret_store_occurrence: { rule: 'moves', why: 'Where a stored original belongs.' },
  page_versions: { rule: 'moves', why: 'Version history.' },
  page_body_manifest: { rule: 'moves', why: 'The parts of a large page that its moved versions refer to are copied; the old row keeps its own.' },
  entity_identities: { rule: 'moves', why: 'Which person or company the page is.' },
  page_label_guards: { rule: 'moves', why: 'That the owner set the page\'s labels.' },
  guest_marks: { rule: 'moves', why: 'Who a guest note was saved for.' },
  guest_promotions: { rule: 'moves', why: 'Guest notes the owner kept.' },
  learning_items: { rule: 'moves', why: 'What the owner was shown and answered.' },
  trust_proposals: { rule: 'moves', why: 'Trust questions and the owner\'s decisions.' },
  derivation_inputs: { rule: 'moves', why: 'What was derived from the page; forgetting a fact follows it.' },
  needs_rederive: { rule: 'moves', why: 'That the page has to be derived again.' },
  write_gate_receipts: { rule: 'moves', why: 'What the write check said about the page, and what the owner acknowledged.' },
  owner_only_marks: { rule: 'moves', why: 'That only the owner reads the page; the old row keeps its mark too.' },
  slug_aliases: { rule: 'moves', why: 'Old names of the page (recordRenameAlias).' },
  slug_rename_history: { rule: 'moves', why: 'Old names of the page (recordRenameAlias).' },
  page_aliases: { rule: 'moves', why: 'Other names of the page (moveSlugBindings).' },
  write_gate_holds: { rule: 'moves', why: 'Writes held for the owner (carryHoldsToPage).' },
  core_edit_notices: { rule: 'moves', why: 'Edits the owner has not reviewed yet.' },
  question_evidence: { rule: 'moves', why: 'What a pinned answer rests on.' },
  open_loops: { rule: 'moves', why: 'Open loops found on the page; the purge deletes them by the page\'s slug.' },
  take_proposals: { rule: 'moves', why: 'Proposed takes and the owner\'s decisions; the purge deletes them by the page\'s slug.' },
  page_retrievals: { rule: 'moves', why: 'When the page was last read.' },
  retrieval_feedback: { rule: 'moves', why: 'Ratings of the page and its links; the purge deletes them by the page\'s slug.' },
  retrieval_weights: { rule: 'moves', why: 'What those ratings add up to.' },
  people_promotion_receipts: { rule: 'moves', why: 'How to undo a person page made from chat facts; the purge clears it by the page\'s slug.' },

  content_chunks: { rule: 'rebuilt', why: TEXT },
  chunk_fts: { rule: 'rebuilt', why: TEXT },
  page_view_digests: { rule: 'rebuilt', why: TEXT },
  page_segment_derivations: { rule: 'rebuilt', why: CURSOR },
  page_mention_state: { rule: 'rebuilt', why: CURSOR },
  page_facts_reconcile: { rule: 'rebuilt', why: CURSOR },
  page_extraction_state: { rule: 'rebuilt', why: CURSOR },
  extract_atoms_page_state: { rule: 'rebuilt', why: CURSOR },
  chronicle_page_state: { rule: 'rebuilt', why: CURSOR },
  conversation_publication_clock: { rule: 'rebuilt', why: CURSOR },
  mention_gazetteer_entries: { rule: 'rebuilt', why: TEXT },

  page_derivation_spend: { rule: 'stays', why: SPEND },
  page_embedding_budget: { rule: 'stays', why: SPEND },
  chronicle_judge_reservations: { rule: 'stays', why: SPEND },
  page_body_stagings: { rule: 'stays', why: 'An upload in progress for the old slug; none is open while both page locks are held, and it expires.' },
  kept_pages: { rule: 'stays', why: 'The owner\'s copies of pages erased earlier; the delete of the old page makes them the surviving page\'s too (persistence/moved-on.ts markMovedOn).' },
  belief_page_lifetimes: { rule: 'stays', why: 'The belief ledger renames the page\'s lifetime itself, in the same transaction.' },
  page_segment_derivation_purges: { rule: 'stays', why: 'A purge in progress on the old row.' },
  page_segment_derivation_purge_pages: { rule: 'stays', why: 'A purge in progress on the old row.' },
  persistence_requests: { rule: 'stays', why: LOG },
  access_read_log: { rule: 'stays', why: LOG },
  retrieval_event_pages: { rule: 'stays', why: SEARCH_LOG },
  retrieval_event_links: { rule: 'stays', why: SEARCH_LOG },
  context_volunteer_events: { rule: 'stays', why: SEARCH_LOG },
  eval_candidates: { rule: 'stays', why: SEARCH_LOG },
};

/** One column (or pair of columns) of a table whose rows follow the page. In every SQL text `$1` is the old id, `$2` the surviving id, `r` the row. */
interface RowMove {
  table: string;
  /** The columns that name the page. */
  refs: readonly string[];
  /** The old and the new value of those columns (default: the ids). */
  value?: { from: string; to: string };
  /** Bound as `$3` in `value`: the rest of a longer name that starts or ends with the slug. */
  rest?: string;
  where?: string;
  /** The rest of the unique key; absent when the table allows any number of rows. */
  key?: readonly string[];
  /** Which row keeps a shared key: an ORDER BY list. The surviving page's row wins a tie. */
  first?: string;
  /** The row restates the page's text (or is bookkeeping), so losing it loses nothing. */
  restated?: string;
  /** Columns that do not make two rows different. */
  ignore?: readonly string[];
  /**
   * What happens to a row that differs and cannot have the key: `set` changes its key (the row's id is added, as in
   * `crm (12)`, or an open question is superseded) and it moves; it stays under the old id, which no purge deletes by; or
   * it becomes raw data of the page.
   */
  otherwise?: { set: string } | 'stays' | 'raw_data';
  /** Set for a row about a take that somebody made: a take with one is never treated as a mere copy of the page's text. */
  byHand?: string;
  /** The table refuses UPDATE: the row is written again and the old one removed. */
  rewrite?: readonly string[];
}

const WRITER = ['write_request_id', 'write_principal_kind', 'write_principal_id', 'last_write_request_id', 'last_write_principal_kind',
  'last_write_principal_id', 'last_written_at', 'trust_tier', 'write_origin', 'created_at', 'updated_at'];
const AS_TEXT = { from: '$1::bigint::text', to: '$2::bigint::text' };
const AS_SLUG = { from: '(SELECT slug FROM pages WHERE id = $1::bigint)', to: '(SELECT slug FROM pages WHERE id = $2::bigint)' };
const SAME_SOURCE = 'r.source_id = (SELECT source_id FROM pages WHERE id = $1::bigint)';
/** A row's own page column once the move is done. */
const moved = (column: string) => `CASE WHEN r.${column} = $1::bigint THEN $2::bigint ELSE r.${column} END`;
const KEY_WITH_ID = (column: string) => `${column} = ${column} || ' (' || id || ')'`;
/** An entry read from the page's text: its detail stands there. */
const IN_OWN_TEXT = "EXISTS (SELECT 1 FROM pages t WHERE t.id = r.page_id AND t.body_storage = 'inline' AND position(r.detail in t.compiled_truth || E'\\n' || t.timeline) > 0)";
/** Which of two answers about the same pair of relationships counts: the owner's, then the judge's, then an open question. */
const edgeAnswer = (row: string) => `array_position(ARRAY['applied', 'rejected', 'undone', 'reverted_by_user', 'compatible', 'proposed', 'undated_unresolved', 'ambiguous_same_date'], ${row}.status)`;
const EDGE_OPEN = "status IN ('proposed', 'undated_unresolved', 'ambiguous_same_date')";
/** The owner's confirmation counts before anything else a row says; `TRUSTED` orders the other tiers. */
const CONFIRMED_FIRST = "(to_jsonb(r)->>'trust_tier' IS DISTINCT FROM 'user_confirmed')";
const TRUSTED = `array_position(ARRAY[${TRUST_TIERS.map(tier => `'${tier}'`).join(',')}], to_jsonb(r)->>'trust_tier')`;
const PENDING_KEY = "CASE WHEN r.status = 'pending' THEN 0 ELSE r.id END";

/** Rows that point at anything by table name and id, for the ids of one table (`pages` or `takes`). */
const byName = (table: 'pages' | 'takes' | 'timeline_entries' | 'facts'): RowMove[] => [
  { table: 'learning_items', refs: ['target_id'], where: `r.target_table = '${table}'`, key: ['r.kind'], byHand: "r.state NOT IN ('pending', 'expired')",
    first: "(r.state IN ('pending', 'expired'))", restated: "r.state IN ('pending', 'expired')", otherwise: 'stays', ignore: ['run_id', 'created_at', 'shown_at', 'decided_at', 'subject_slug', 'subject_source_id', 'prior_revision'] },
  { table: 'trust_proposals', refs: ['target_id'], where: `r.target_table = '${table}'`, key: ['r.action', 'r.related_table', 'r.related_id', PENDING_KEY], byHand: 'true', otherwise: { set: "status = 'superseded'" }, ignore: [...WRITER, 'decided_at'] },
  { table: 'trust_proposals', refs: ['related_id'], where: `r.related_table = '${table}'`, key: ['r.action', 'r.target_table', 'r.target_id', PENDING_KEY], byHand: 'true', otherwise: { set: "status = 'superseded'" }, ignore: [...WRITER, 'decided_at'] },
  { table: 'derivation_inputs', refs: ['derived_id'], value: AS_TEXT, where: `r.derived_table = '${table}'`, key: ['r.input_table', 'r.input_id'], restated: 'true' },
  { table: 'derivation_inputs', refs: ['input_id'], value: AS_TEXT, where: `r.input_table = '${table}'`, key: ['r.derived_table', 'r.derived_id'], byHand: 'true', restated: 'true' },
  { table: 'needs_rederive', refs: ['derived_id'], value: AS_TEXT, where: `r.derived_table = '${table}'`, key: [], first: 'r.marked_at', restated: 'true' },
  { table: 'write_gate_receipts', refs: ['target_id'], value: AS_TEXT, where: `r.target_table = '${table}'`, key: ['r.content_hash', 'r.detector_version'],
    first: '(r.acknowledged_at IS NULL)', byHand: 'r.acknowledged_at IS NOT NULL', restated: 'true' },
];
/** Rows that point at one take, timeline entry or fact, a pinned answer's evidence included. */
export const aboutItem = (table: 'takes' | 'timeline_entries' | 'facts', kind: 'take' | 'timeline' | 'fact'): RowMove[] => [
  { table: 'question_evidence', refs: ['item_id'], where: `r.kind = '${kind}'`, byHand: 'true' }, ...byName(table)];

const LINKS: RowMove = { table: 'links', refs: ['from_page_id', 'to_page_id', 'origin_page_id'], key: ['r.link_type', 'r.link_source'], first: `(COALESCE(r.origin_field, '') IN (${CLOSED_MARKS_SQL}))` };
const TRANSITIONS: RowMove = { table: 'link_transitions', refs: ['from_page_id', 'to_page_id', 'origin_page_id'], key: ['r.link_type', 'r.link_source', 'r.kind', 'r.occurred_on', 'r.producer'] };

const PAGE_ROWS: readonly RowMove[] = [
  // mergeStatedLinks has already put what the other row says on the one that stays.
  { ...LINKS, restated: 'true' },
  { ...TRANSITIONS, restated: 'true' },
  { table: 'link_relationships', refs: ['from_page_id', 'to_page_id'], key: ['r.link_type', 'r.scope'], first: 'r.recorded_at', restated: 'true' },
  { table: 'link_edge_proposals', refs: ['ending_to_page_id'] },
  { table: 'link_edge_proposals', refs: ['from_page_id', 'a_to_page_id', 'b_to_page_id'], key: ['r.link_type', 'r.evidence_hash'],
    first: edgeAnswer('r'), otherwise: { set: KEY_WITH_ID('evidence_hash') }, ignore: ['created_at', 'updated_at', 'cost_usd'] },
  { table: 'wanted_links', refs: ['origin_page_id'], key: ['r.producer', 'r.ref_kind', 'r.target_source_id', 'r.target_ref'], restated: 'true' },
  { table: 'timeline_entries', refs: ['page_id'], key: ['r.date', 'md5(r.summary)', 'r.source'], first: `${CONFIRMED_FIRST}, (r.event_page_id IS NULL), (r.detail = ''), ${TRUSTED}`,
    restated: `(r.detail = '' OR (r.source = 'markdown' AND ${IN_OWN_TEXT}))`, otherwise: { set: KEY_WITH_ID('source') }, ignore: [...WRITER, 'event_page_id'] },
  // An event page's one entry per day restates that page.
  { table: 'timeline_entries', refs: ['event_page_id'], where: 'r.event_page_id IS NOT NULL', key: ['r.date'], restated: 'true' },
  { table: 'tags', refs: ['page_id'], where: "NOT (r.page_id = $1::bigint AND r.tag_source IS NOT DISTINCT FROM 'frontmatter')", key: ['r.tag'],
    first: "(r.tag_source IS NOT DISTINCT FROM 'frontmatter')", restated: 'true' },
  { table: 'raw_data', refs: ['page_id'], key: ['r.source'], first: 'r.fetched_at DESC', otherwise: { set: KEY_WITH_ID('source') }, ignore: ['fetched_at'] },
  { table: 'files', refs: ['page_id'] },
  { table: 'secret_store_occurrence', refs: ['page_id'] },
  { table: 'entity_identities', refs: ['page_id'], key: ['r.source_id'], first: "(r.established_by = 'dedupe:auto'), r.canonical DESC, r.established_at",
    otherwise: 'raw_data', ignore: ['confidence', 'established_by', 'established_at'] },
  { table: 'page_label_guards', refs: ['page_id'], key: [], first: `array_position(ARRAY[${TRUST_TIERS.map(tier => `'${tier}'`).join(',')}], r.tier)`, restated: 'true' },
  // A source that holds guest notes has no files, so two of these never meet in a rename.
  { table: 'guest_marks', refs: ['page_id'], key: [], restated: 'true',
    rewrite: ['source_id', 'slug_at_write', 'audience_member', 'group_slug', 'sender_label', 'saved_at', 'writer_kind', 'writer_id', 'request_id', 'created_at'] },
  { table: 'guest_promotions', refs: ['guest_page_id'], key: ['r.target_source_id', 'r.target_slug'], first: 'r.promoted_at', restated: 'true' },
  { table: 'synthesis_evidence', refs: ['synthesis_page_id'], key: ['r.take_page_id', 'r.take_row_num'], otherwise: 'raw_data', ignore: ['created_at'] },
  { table: 'core_edit_notices', refs: ['page_id'] },
  { table: 'core_edit_notices', refs: ['slug'], value: AS_SLUG, where: SAME_SOURCE },
  { table: 'question_evidence', refs: ['page_id'] },
  { table: 'question_evidence', refs: ['page_slug'], value: AS_SLUG, where: SAME_SOURCE },
  { table: 'open_loops', refs: ['page_slug'], value: AS_SLUG, where: SAME_SOURCE },
  { table: 'take_proposals', refs: ['page_slug'], value: AS_SLUG, where: SAME_SOURCE, key: ['r.content_hash', 'r.prompt_version', 'md5(r.claim_text)'],
    first: "(r.status = 'pending')", restated: "r.status = 'pending'", otherwise: { set: KEY_WITH_ID('content_hash') }, ignore: ['proposed_at', 'acted_at', 'proposal_run_id', 'wave_version'] },
  { table: 'page_retrievals', refs: ['page_id'], key: [], first: 'r.last_retrieved_at DESC', restated: 'true' },
  { table: 'retrieval_feedback', refs: ['element_key'], value: AS_SLUG, where: `r.element_kind = 'page' AND ${SAME_SOURCE}`, key: ['r.event_id', 'r.signal'], first: 'r.applied_at DESC',
    otherwise: 'raw_data', ignore: ['applied_at'] },
  { table: 'retrieval_weights', refs: ['element_key'], value: AS_SLUG, where: `r.element_kind = 'page' AND ${SAME_SOURCE}`, key: [], first: 'r.updates DESC', otherwise: 'raw_data', ignore: ['updated_at'] },
  ...byName('pages'),
];

/** What hangs on one take, for a take that is folded into an equal one. */
const TAKE_ROWS: readonly RowMove[] = [
  { table: 'drift_decisions', refs: ['take_id'], byHand: 'true' },
  { table: 'take_nudge_log', refs: ['take_id'] },
  { table: 'take_horizons', refs: ['take_id'], key: [], first: "(r.basis <> 'owner'), r.set_at DESC", byHand: "r.basis = 'owner'", restated: 'true' },
  { table: 'take_domain_assignments', refs: ['take_id'], key: ['r.domain'], first: 'r.assigned_at DESC', restated: 'true' },
  { table: 'take_grade_cache', refs: ['take_id'], key: ['r.prompt_version', 'r.judge_model_id', 'r.evidence_signature'], first: '(NOT r.applied), r.graded_at DESC', restated: 'true' },
  ...aboutItem('takes', 'take'),
];
const TIMELINE_ROWS = aboutItem('timeline_entries', 'timeline');

/** The tables among `tables` this brain has (a brain mid-upgrade can lack the newest ones). */
export async function presentTables(tx: Raw, tables: readonly string[]): Promise<Set<string>> {
  const rows = await tx.executeRaw<{ name: string }>('SELECT t.name FROM unnest($1::text[]) AS t(name) WHERE to_regclass(t.name) IS NOT NULL', [[...new Set(tables)]]);
  return new Set(rows.map(row => row.name));
}

const isPresent = async (tx: Raw, table: string) => (await presentTables(tx, [table])).has(table);

const quoted = (names: readonly string[]) => `ARRAY[${names.map(name => `'${name}'`).join(',')}]::text[]`;

const ids = (move: RowMove) => move.value ?? { from: '$1::bigint', to: '$2::bigint' };
const only = (move: RowMove) => (move.where ? ` AND (${move.where})` : '');
/** The rows either page holds, as they stand after the move: `place` 1 keeps the key, `kept` is that row as JSON. The same rows rank the same way each time. */
function ranked(move: RowMove): string {
  const { from, to } = ids(move);
  const after = move.refs.map(ref => `CASE WHEN r.${ref} = ${from} THEN ${to} ELSE r.${ref} END`);
  const moving = move.refs.map(ref => `COALESCE(r.${ref} = ${from}, false)`).join(' OR ');
  return `SELECT r.ctid AS at, to_jsonb(r) AS whole, first_value(to_jsonb(r)) OVER w AS kept, COALESCE(${move.restated ?? 'false'}, false) AS restated, row_number() OVER w AS place
      FROM ${move.table} r WHERE (${move.refs.map(ref => `r.${ref} IN (${from}, ${to})`).join(' OR ')})${only(move)}
    WINDOW w AS (PARTITION BY ${[...after, ...move.key!].join(', ')} ORDER BY ${move.first ? `${move.first}, ` : ''}(${moving}), (to_jsonb(r)->>'id')::bigint, r.ctid)`;
}

/** The surviving row gets the mark of the one it replaces; that one keeps its own. A login that may not is refused before anything moves (movePageRows). */
const copyOwnerOnlyMark = (tx: Raw, table: 'pages' | 'takes' | 'timeline_entries', from: number, to: number) => copyOwnerOnlyMarks(tx, table, [[from, to]]);
export async function copyOwnerOnlyMarks(tx: Raw, table: 'pages' | 'takes' | 'timeline_entries' | 'facts', pairs: ReadonlyArray<readonly [number, number]>): Promise<void> {
  if (!pairs.length || !await isPresent(tx, 'owner_only_marks')) return;
  const [login] = await tx.executeRaw<{ may: boolean }>("SELECT NOT (gbrain_owner_only_marks_denied('r') OR gbrain_owner_only_marks_denied('a')) AS may");
  if (login?.may) await tx.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) SELECT DISTINCT m.row_table, x.is_now::text FROM owner_only_marks m, unnest($2::bigint[], $3::bigint[]) AS x(was, is_now) WHERE m.row_table = $1 AND m.row_id = x.was::text ON CONFLICT DO NOTHING",
    [table, pairs.map(pair => pair[0]), pairs.map(pair => pair[1])]);
}

/** Moves one table's rows from id `from` to id `to`; a row that cannot have its key is settled first (file header). */
export async function moveRows(tx: Raw, move: RowMove, from: number, to: number): Promise<void> {
  const value = ids(move), params = move.rest === undefined ? [from, to] : [from, to, move.rest];
  const names = `(${move.refs.map(ref => `r.${ref} = ${value.from}`).join(' OR ')})${only(move)}`;
  let staying: number[] = [];
  if (move.key) {
    const ignored = quoted(['id', ...move.refs, ...(move.ignore ?? [])]);
    const differs = `(rows.whole - ${ignored}) IS DISTINCT FROM (rows.kept - ${ignored}) AND NOT rows.restated`;
    const stays = typeof move.otherwise === 'object' || move.otherwise === 'stays' ? 'NOT lost.differs' : 'true';
    const lost = await tx.executeRaw<{ id: string | null; kept_id: string | null; whole: Record<string, unknown>; differs: boolean }>(`WITH rows AS (${ranked(move)}), lost AS (
        SELECT rows.at, rows.whole, rows.kept, ${differs} AS differs FROM rows WHERE rows.place > 1
      ), gone AS (DELETE FROM ${move.table} d USING lost WHERE d.ctid = lost.at AND ${stays})
      SELECT whole->>'id' AS id, kept->>'id' AS kept_id, whole, differs FROM lost`, params);
    const other = lost.filter(row => row.differs), otherIds = other.map(row => Number(row.id));
    if (other.length && typeof move.otherwise === 'object') await tx.executeRaw(`UPDATE ${move.table} SET ${move.otherwise.set} WHERE id = ANY($1::bigint[])`, [otherIds]);
    else if (move.otherwise === 'stays') staying = otherIds;
    else if (move.otherwise === 'raw_data') {
      for (const row of other) await tx.executeRaw(`INSERT INTO raw_data (page_id, source, data) SELECT $2::bigint, $3 || CASE WHEN count(*) = 0 THEN '' ELSE ' ' || (count(*) + 1) END, $4::text::jsonb
        FROM raw_data r WHERE r.page_id IN ($1::bigint, $2::bigint) AND starts_with(r.source, $3)`, [from, to, `${move.table} (${row.id ?? row.whole.event_id ?? row.whole.element_key ?? `${row.whole.take_page_id}.${row.whole.take_row_num}`})`, JSON.stringify(row.whole)]);
    }
    if (move.table === 'timeline_entries') {
      for (const row of lost) {
        if (row.differs) continue;
        if (row.whole.event_page_id != null) await tx.executeRaw('UPDATE timeline_entries SET event_page_id = COALESCE(event_page_id, $2::bigint) WHERE id = $1::bigint', [Number(row.kept_id), Number(row.whole.event_page_id)]);
        for (const about of TIMELINE_ROWS) if (await isPresent(tx, about.table)) await moveRows(tx, about, Number(row.id), Number(row.kept_id));
        await copyOwnerOnlyMark(tx, 'timeline_entries', Number(row.id), Number(row.kept_id));
      }
    }
  }
  if (move.rewrite) {
    const columns = move.rewrite.join(', ');
    await tx.executeRaw(`INSERT INTO ${move.table} (${move.refs[0]}, ${columns}) SELECT $2::bigint, ${columns} FROM ${move.table} r WHERE ${names}`, [from, to]);
    await tx.executeRaw(`DELETE FROM ${move.table} r WHERE ${names}`, [from]);
    return;
  }
  await tx.executeRaw(`UPDATE ${move.table} r SET ${move.refs.map(ref => `${ref} = CASE WHEN r.${ref} = ${value.from} THEN ${value.to} ELSE r.${ref} END`).join(', ')}
    WHERE ${names}${staying.length ? ' AND NOT (r.id = ANY($3::bigint[]))' : ''}`, staying.length ? [from, to, staying] : params);
}

/** moveRows for many takes, timeline entries or facts at once, each `[from, to]`: only for those a row names. */
export async function moveRowsOfItems(tx: Raw, moves: readonly RowMove[], pairs: ReadonlyArray<readonly [number, number]>): Promise<void> {
  for (const move of moves) {
    const [column] = move.refs, text = move.value !== undefined, from = pairs.map(pair => pair[0]);
    const named = new Set((await tx.executeRaw<{ id: string }>(`SELECT DISTINCT r.${column} AS id FROM ${move.table} r WHERE r.${column} = ANY($1::${text ? 'text' : 'bigint'}[])${only(move)}`, [text ? from.map(String) : from])).map(row => Number(row.id)));
    for (const [was, is] of pairs) if (named.has(was)) await moveRows(tx, move, was, is);
  }
}

/**
 * A link both pages hold is one statement and a day both pages give it is one date, so the row that stays takes over what
 * only the other one says: a different context (added on its own line), a missing tense, and the more exact date. Links
 * that GBrain reads from page text are left out: the surviving page's text states them.
 */
async function mergeStatedLinks(tx: Raw, from: number, to: number, transitions: boolean): Promise<void> {
  const tense = "NULLIF(whole->>'assertion_tense', kept->>'assertion_tense')";
  await tx.executeRaw(`WITH rows AS (${ranked(LINKS)}), said AS (
      SELECT (kept->>'id')::bigint AS id, max(whole->>'assertion_tense') AS tense,
             string_agg(NULLIF(concat_ws(' ', NULLIF(whole->>'context', kept->>'context'), CASE WHEN kept->>'assertion_tense' IS NOT NULL THEN '(stated as ' || ${tense} || ')' END), ''), E'\n') AS more
        FROM rows WHERE place > 1 AND COALESCE(whole->>'link_source', '') <> ALL (ARRAY['markdown', 'frontmatter', 'mentions', 'wikilink-resolved', 'mcp-remote-mention'])
       GROUP BY 1
    )
    UPDATE links k SET assertion_tense = COALESCE(k.assertion_tense, said.tense), context = concat_ws(E'\n', NULLIF(k.context, ''), NULLIF(said.more, ''))
      FROM said WHERE k.id = said.id AND (said.more <> '' OR k.assertion_tense IS DISTINCT FROM COALESCE(k.assertion_tense, said.tense))`, [from, to]);
  if (!transitions) return;
  await tx.executeRaw(`WITH rows AS (${ranked(TRANSITIONS)}), said AS (
      SELECT (kept->>'id')::bigint AS id, min(array_position(ARRAY['day', 'month', 'year'], whole->>'date_precision')) AS best FROM rows WHERE place > 1 GROUP BY 1
    )
    UPDATE link_transitions k SET date_precision = (ARRAY['day', 'month', 'year'])[said.best] FROM said
     WHERE k.id = said.id AND said.best < array_position(ARRAY['day', 'month', 'year'], k.date_precision)`, [from, to]);
}

interface TakeRow {
  id: number; page_id: number; row_num: number; claim: string; kind: string; holder: string; active: boolean; superseded_by: number | null; resolved: boolean;
  weight: number; since_date: string | null; until_date: string | null; source: string | null; trust: string | null;
  /** The whole take except its place and bookkeeping, with a date the owner set for it. */
  says: string;
}

const takesSql = (horizons: boolean) => `SELECT r.id, r.page_id, r.row_num, r.claim, r.kind, r.holder, r.active, r.superseded_by, r.weight, r.since_date, r.until_date, r.source, to_jsonb(r)->>'trust_tier' AS trust,
    (r.resolved_at IS NOT NULL OR r.resolved_quality IS NOT NULL OR r.resolved_outcome IS NOT NULL) AS resolved,
    jsonb_build_array(to_jsonb(r) - ${quoted(['id', 'page_id', 'row_num', 'superseded_by', 'embedding', 'embedding_model', 'embedded_at', 'embedded_text_hash', ...WRITER])},
      ${horizons ? "(SELECT h.horizon_date::text FROM take_horizons h WHERE h.take_id = r.id AND h.basis = 'owner')" : 'NULL'})::text AS says
  FROM takes r WHERE r.page_id IN ($1::bigint, $2::bigint) ORDER BY r.row_num, r.id`;

type StatedTake = Pick<ParsedTake, 'claim' | 'kind' | 'holder' | 'active'>;

/**
 * `asStored`: the takes the text of either page states as they are stored, by id: the text brings them back. `rows`: every
 * take the surviving text (page `textPage`, or `newText` when it is about to replace that) states, by row number, stored
 * yet or not: the takes step writes it over whatever has that number. A large page's text is not read, so none of its
 * takes count as a copy; the takes step leaves its stored takes alone.
 */
async function takesInText(tx: Raw, rows: readonly TakeRow[], textPage: number, newText: string | null): Promise<{ asStored: Set<number>; rows: Map<number, StatedTake>; reserved: number[] }> {
  const asStored = new Set<number>();
  let surviving = new Map<number, StatedTake>(), reserved: number[] = [];
  const pages = await tx.executeRaw<{ id: number; text: string }>(`SELECT id, COALESCE(compiled_truth, '') || E'\\n' || COALESCE(timeline, '') AS text FROM pages WHERE id = ANY($1::bigint[]) AND body_storage = 'inline'`,
    [[...new Set([...rows.map(row => row.page_id), textPage])]]);
  for (const page of newText === null ? pages : [...pages.filter(row => Number(row.id) !== textPage), { id: textPage, text: newText }]) {
    const fence = parseTakesFence(page.text), stated = new Map(fence.takes.map(take => [take.rowNum, take]));
    if (Number(page.id) === textPage) [surviving, reserved] = [stated, fence.reservedRowNums];
    for (const row of rows) {
      const take = row.page_id === Number(page.id) ? stated.get(row.row_num) : undefined;
      if (take && take.claim === row.claim && take.kind === row.kind && take.holder === row.holder && take.active === row.active && Math.abs(normalizeWeightForStorage(take.weight).weight - Number(row.weight)) < 1e-4
        && (take.sinceDate ?? null) === row.since_date && (take.untilDate ?? null) === row.until_date && (take.source ?? null) === row.source
        && (row.superseded_by === null || Number(take.source?.match(/superseded by #(\d+)/)?.[1]) === row.superseded_by)) asStored.add(row.id);
    }
  }
  return { asStored, rows: surviving, reserved };
}

/**
 * Moves the page's takes. The page whose text survives keeps its row numbers: the surviving page after a rename, the
 * provisional page `from` in the repair, whose file is imported next. Where the text gives a number to a take that has
 * another one now, that take gets it, so the takes step finds every outcome on its own claim. A take of the other page that is
 * also a take of that page stays one take, with what refers to either: when the two are equal, or when one is only a copy
 * of its page's text (no outcome, not confirmed by the owner, and nothing refers to it). Any other take whose number is used gets the next free one,
 * and citations, decisions and supersessions follow it. Two stay behind on the old page: such a copy of its text whose row
 * the surviving text gives to another take, because an edit in place replaces it too, and a claim that was purged under
 * the surviving page's name, which the database refuses there.
 */
async function moveTakes(tx: Raw, from: number, to: number, provisional: ProvisionalPage | null, present: ReadonlySet<string>): Promise<void> {
  const rows = (await tx.executeRaw<TakeRow>(takesSql(present.has('take_horizons')), [from, to])).map(row => ({ ...row, id: Number(row.id), page_id: Number(row.page_id),
    row_num: Number(row.row_num), superseded_by: row.superseded_by == null ? null : Number(row.superseded_by) }));
  const textPage = provisional ? from : to;
  const hosts = rows.filter(row => row.page_id === textPage), guests = rows.filter(row => row.page_id !== textPage);
  // Accepted proposals name their take by page slug and row number. In the repair both pages are under one slug by now, and those are the provisional page's.
  const proposed = `r.page_slug = (SELECT COALESCE($2::text, slug) FROM pages WHERE id = $1::bigint) AND ${SAME_SOURCE}`;
  const accepted = new Map<number, number[]>();
  if (present.has('take_proposals')) for (const page of provisional ? [from] : [from, to]) {
    // An accept that a crash stopped after its take was written gets its row now: finishing it later would use the old number.
    await tx.executeRaw(`UPDATE take_proposals r SET promoted_row_num = k.row_num FROM takes k WHERE k.page_id = $1::bigint AND split_part(k.source, ' ', 1) = 'take_proposals#' || r.id
      AND r.status = 'accepted' AND r.promoted_row_num IS NULL AND ${proposed}`, [page, provisional?.slug ?? null]);
    accepted.set(page, (await tx.executeRaw<{ n: number }>(`SELECT DISTINCT r.promoted_row_num AS n FROM take_proposals r WHERE r.promoted_row_num IS NOT NULL AND ${proposed}`, [page, provisional?.slug ?? null])).map(row => Number(row.n)));
  }
  if (!guests.length && textPage === to && !accepted.get(from)?.length) return;

  // synthesis_evidence names a take by page and row number, so its rows step aside while the takes move.
  const cited = present.has('synthesis_evidence') ? await tx.executeRaw<{ synthesis_page_id: number; take_page_id: number; take_row_num: number; citation_index: number; created_at: string }>(
    `DELETE FROM synthesis_evidence e WHERE e.take_page_id IN ($1::bigint, $2::bigint) RETURNING e.synthesis_page_id, e.take_page_id, e.take_row_num, e.citation_index, e.created_at::text AS created_at`, [from, to]) : [];
  const citing = (row: TakeRow) => cited.filter(c => Number(c.take_page_id) === row.page_id && Number(c.take_row_num) === row.row_num).map(c => Number(c.synthesis_page_id));
  const byHand = new Set<number>();
  for (const move of TAKE_ROWS) {
    if (!move.byHand || !present.has(move.table)) continue;
    for (const row of await tx.executeRaw<{ id: string | number }>(`SELECT DISTINCT r.${move.refs[0]} AS id FROM ${move.table} r WHERE r.${move.refs[0]}::text = ANY($1::text[])${only(move)} AND (${move.byHand})`,
      [rows.map(row => String(row.id))])) byHand.add(Number(row.id));
  }
  const text = await takesInText(tx, rows, textPage, provisional?.text ?? null);
  const copy = (row: TakeRow) => text.asStored.has(row.id) && !row.resolved && row.trust !== 'user_confirmed' && !byHand.has(row.id) && !citing(row).length && !accepted.get(row.page_id)?.includes(row.row_num)
    && !rows.some(other => other.page_id === row.page_id && other.superseded_by === row.row_num);
  const copies = new Set(rows.filter(copy).map(row => row.id));
  const purged = present.has('take_purges') ? new Set((await tx.executeRaw<{ id: string | number }>(`SELECT r.id FROM takes r, pages p WHERE r.page_id = $1::bigint AND p.id = $2::bigint
    AND EXISTS (SELECT 1 FROM take_purges t WHERE t.source_id = p.source_id AND t.subject IN ('*', p.slug) AND t.claim_hash = gbrain_fact_fingerprint(r.claim))`, [from, to])).map(row => Number(row.id))) : new Set<number>();

  const pairs = new Map<number, TakeRow>(), paired = new Set<number>();
  const successor = (row: TakeRow) => rows.find(other => other.page_id === row.page_id && other.row_num === row.superseded_by);
  const sameSuccessor = (guest: TakeRow, host: TakeRow) => {
    const [a, b] = [successor(guest), successor(host)];
    return a && b ? pairs.get(a.id) === b : !a && !b && (guest.superseded_by === null) === (host.superseded_by === null);
  };
  const equal = (guest: TakeRow, host: TakeRow) => guest.says === host.says && sameSuccessor(guest, host);
  // A copy on the text's own page gives its place only to a take with the same successor: the text states that one.
  const same = (guest: TakeRow, host: TakeRow) => guest.claim === host.claim && guest.kind === host.kind && guest.holder === host.holder
    && ((equal(guest, host) && !citing(guest).some(page => citing(host).includes(page))) || copies.has(guest.id) || (copies.has(host.id) && sameSuccessor(guest, host)));
  // Repeated until nothing changes: two takes are the same only once what supersedes them is.
  for (let before = -1; before !== pairs.size;) {
    before = pairs.size;
    for (const sameRow of [true, false]) {
      for (const row of guests) {
        if (pairs.has(row.id) || purged.has(row.id)) continue;
        const twin = hosts.find(other => !paired.has(other.id) && !purged.has(other.id) && same(row, other) && (sameRow ? other.row_num === row.row_num : other.active === row.active));
        if (twin) { pairs.set(row.id, twin); paired.add(twin.id); }
      }
    }
  }
  /** Each take's row number on the surviving page, by id; one that stays behind has none. */
  const numbers = new Map<number, number>(), taken = new Set(text.reserved);
  const place = (row: TakeRow, number: number) => { numbers.set(row.id, number); taken.add(number); };
  const single = [...hosts, ...guests].filter(row => !pairs.has(row.id) && !purged.has(row.id));
  for (const sameRow of [true, false]) {
    for (const row of single) {
      if (numbers.has(row.id)) continue;
      const found = [...text.rows].find(([n, take]) => !taken.has(n) && (sameRow ? n === row.row_num : take.active === row.active) && take.claim === row.claim && take.kind === row.kind && take.holder === row.holder);
      if (found) place(row, found[0]);
    }
  }
  let next = Math.max(0, ...rows.map(row => row.row_num), ...text.rows.keys(), ...text.reserved) + 1;
  // Its text gives this number to a claim no stored take has: the take was edited in place.
  for (const row of hosts) if (!numbers.has(row.id) && !purged.has(row.id)) place(row, taken.has(row.row_num) ? next++ : row.row_num);
  for (const row of guests) {
    const twin = pairs.get(row.id), replaced = taken.has(row.row_num) || text.rows.has(row.row_num);
    if (numbers.has(row.id) || (row.page_id === from && (purged.has(row.id) || (!twin && copies.has(row.id) && text.rows.has(row.row_num))))) continue;
    place(row, twin ? numbers.get(twin.id)! : replaced ? next++ : row.row_num);
  }
  const numberOf = (page: number, row: number | null) => numbers.get(rows.find(other => other.page_id === page && other.row_num === row)?.id ?? -1);
  const used = new Set(numbers.values());
  /** Where a reference to a take's number points now. The number of a removed take stays on the page whose text survives until another take gets it. */
  const follow = (page: number, row: number | null) => numberOf(page, row) ?? (row !== null && page === textPage && !rows.some(take => take.page_id === page && take.row_num === row)
    && (text.rows.has(row) || !used.has(row)) ? row : null);

  const folded = new Set<number>(), takenOver: Array<{ was: number; is_now: number }> = [];
  for (const row of guests) {
    const twin = pairs.get(row.id);
    if (!twin) continue;
    // Of two equal takes the more trusted one stays, so what the owner confirmed stays confirmed.
    const trust = compareTrust(storedTrustTier(row.trust), storedTrustTier(twin.trust));
    const keepGuest = equal(row, twin) ? trust > 0 || (trust === 0 && row.id < twin.id) : copies.has(twin.id) && !copies.has(row.id);
    const [kept, dropped] = keepGuest ? [row, twin] : [twin, row];
    for (const move of TAKE_ROWS) if (present.has(move.table)) await moveRows(tx, move, dropped.id, kept.id);
    await copyOwnerOnlyMark(tx, 'takes', dropped.id, kept.id);
    await tx.executeRaw('DELETE FROM takes WHERE id = $1::bigint', [dropped.id]);
    folded.add(dropped.id);
    takenOver.push({ was: dropped.id, is_now: kept.id });
  }
  // A fact names the take it became, and forgetting the fact reaches that take.
  if (takenOver.length && present.has('facts')) await tx.executeRaw(`UPDATE facts f SET consolidated_into = x.is_now FROM jsonb_to_recordset($1::text::jsonb) AS x(was bigint, is_now bigint) WHERE f.consolidated_into = x.was`, [JSON.stringify(takenOver)]);

  const places = rows.filter(row => numbers.has(row.id) && !folded.has(row.id)).map(row => ({ id: row.id, page_id: row.page_id, was: row, row_num: numbers.get(row.id)!,
    superseded_by: follow(row.page_id, row.superseded_by) })).filter(place => place.page_id === from || place.was.row_num !== place.row_num || place.was.superseded_by !== place.superseded_by);
  // Takes already on the surviving page step aside first, so no two rows ever share a number.
  const aside = places.filter(place => place.page_id === to && place.was.row_num !== place.row_num).map(place => place.id);
  if (aside.length) await tx.executeRaw('UPDATE takes SET row_num = row_num + $2::int WHERE id = ANY($1::bigint[])', [aside, next]);
  for (const [page, set] of [[to, ''], [from, 'page_id = $2::bigint, ']] as const) {
    const those = places.filter(place => place.page_id === page).map(({ id, row_num, superseded_by }) => ({ id, row_num, superseded_by }));
    if (those.length) await tx.executeRaw(`UPDATE takes k SET ${set}row_num = m.row_num, superseded_by = m.superseded_by FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, row_num int, superseded_by int) WHERE k.id = m.id`,
      set ? [JSON.stringify(those), to] : [JSON.stringify(those)]);
  }
  if (cited.length) {
    const citations = cited.map(row => {
      const number = numberOf(Number(row.take_page_id), Number(row.take_row_num));
      return number === undefined ? row : { ...row, take_page_id: to, take_row_num: number };
    });
    await tx.executeRaw(`INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index, created_at)
      SELECT c.synthesis_page_id, c.take_page_id, c.take_row_num, c.citation_index, c.created_at
        FROM jsonb_to_recordset($1::text::jsonb) AS c(synthesis_page_id int, take_page_id int, take_row_num int, citation_index int, created_at timestamptz)`, [JSON.stringify(citations)]);
  }
  if (present.has('drift_decisions')) {
    await tx.executeRaw(`UPDATE drift_decisions d SET page_id = k.page_id, row_num = k.row_num FROM takes k WHERE k.id = d.take_id
      AND (d.page_id = $1::bigint OR k.page_id = $2::bigint) AND (d.page_id, d.row_num) IS DISTINCT FROM (k.page_id, k.row_num)`, [from, to]);
  }
  for (const [page, was] of accepted) {
    // One left without a take is closed: it must never name another claim, nor be finished again.
    const now = was.map(n => ({ was: n, is_now: follow(page, n) })).filter(row => row.was !== row.is_now);
    if (now.length) await tx.executeRaw(`UPDATE take_proposals r SET promoted_row_num = n.is_now, status = CASE WHEN n.is_now IS NULL THEN 'superseded' ELSE r.status END
      FROM jsonb_to_recordset($3::text::jsonb) AS n(was int, is_now int) WHERE r.promoted_row_num = n.was AND ${proposed}`, [page, provisional?.slug ?? null, JSON.stringify(now)]);
  }
}

/**
 * Moves the page's versions. A version of a large page only names a generation of the page's body parts, so those parts
 * are copied to the surviving page as closed generations below every one it has or will have; the old row keeps its own
 * parts, so it can still be restored until it is purged.
 */
async function moveVersions(tx: Raw, from: number, to: number): Promise<void> {
  const [shift] = await tx.executeRaw<{ by: string | number | null; top: string | number }>(`WITH old AS (
      SELECT GREATEST((SELECT body_generation FROM pages WHERE id = $1::bigint), (SELECT max(body_generation) FROM page_versions WHERE page_id = $1::bigint)) AS top
       WHERE EXISTS (SELECT 1 FROM page_versions WHERE page_id = $1::bigint AND body_storage = 'segmented')
    ), kept AS (
      SELECT LEAST(0, (SELECT min(gen_from) FROM page_body_manifest WHERE page_id = $2::bigint), (SELECT min(body_generation) FROM page_versions WHERE page_id = $2::bigint)) AS low
    ) SELECT (kept.low - old.top - 1)::text AS by, old.top::text AS top FROM old, kept`, [from, to]);
  if (shift) {
    await tx.executeRaw(`INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind,
        entry_state, protected_regions, facts_slots, static_proj_bytes, static_proj_lines, outline, date_min, date_max, hash_state)
      SELECT $2::bigint, m.occurrence_id, m.gen_from + $3::bigint, LEAST(COALESCE(m.gen_to, $4::bigint + 1), $4::bigint + 1) + $3::bigint, m.seq, m.region, m.source_id, m.sha256, m.byte_start,
             m.byte_len, m.line_start, m.line_count, m.cut_kind, m.entry_state, m.protected_regions, m.facts_slots, m.static_proj_bytes, m.static_proj_lines, m.outline, m.date_min, m.date_max, m.hash_state
        FROM page_body_manifest m WHERE m.page_id = $1::bigint AND m.staging_id IS NULL
         AND EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = $1::bigint AND v.body_storage = 'segmented' AND v.body_generation >= m.gen_from AND (m.gen_to IS NULL OR v.body_generation < m.gen_to))`,
    [from, to, String(shift.by), String(shift.top)]);
  }
  await tx.executeRaw(`UPDATE page_versions SET page_id = $2::bigint, body_generation = CASE WHEN body_storage = 'segmented' THEN body_generation + $3::bigint ELSE body_generation END
    WHERE page_id = $1::bigint`, [from, to, String(shift?.by ?? 0)]);
}

interface EdgeProposal { id: number; a: number; b: number; status: string; evidence_hash: string; owner_only: boolean; hashes: Partial<Record<RelationshipScope, [string, string]>> }

const EDGE_PROPOSALS_SQL = (which: string) => `SELECT e.id, e.a_to_page_id AS a, e.b_to_page_id AS b, e.status, e.evidence_hash, ${onlyOwnerReadsSql('f')} AS owner_only,
    COALESCE((SELECT jsonb_object_agg(la.scope, jsonb_build_array(la.evidence_hash, lb.evidence_hash)) FROM link_relationships la
      JOIN link_relationships lb ON lb.from_page_id = la.from_page_id AND lb.to_page_id = e.b_to_page_id AND lb.link_type = la.link_type AND lb.scope = la.scope
      WHERE la.from_page_id = e.from_page_id AND la.to_page_id = e.a_to_page_id AND la.link_type = e.link_type), '{}'::jsonb) AS hashes
  FROM link_edge_proposals e JOIN pages f ON f.id = e.from_page_id
  WHERE ${which}`;
const STATED_BY_EITHER = (table: string) => `EXISTS (SELECT 1 FROM ${table} o WHERE o.origin_page_id IN ($1::bigint, $2::bigint) AND o.from_page_id = e.from_page_id
  AND o.to_page_id IN (e.a_to_page_id, e.b_to_page_id) AND o.link_type = e.link_type)`;
const pairHashIn = (row: EdgeProposal, scope: RelationshipScope) => { const pair = row.hashes[scope]; return pair && edgePairHash(...pair); };
/** What the owner decided; every other question rests on the evidence it was judged on. */
const EDGE_ANSWERS: ReadonlySet<string> = new Set(['applied', 'rejected', 'undone', 'reverted_by_user']);

/** The relationship questions the move touches whose evidence is still what was judged, with the scopes that hold just that evidence. */
async function standingEdgeProposals(tx: Raw, from: number, to: number): Promise<Map<number, RelationshipScope[]>> {
  const rows = await tx.executeRaw<EdgeProposal>(EDGE_PROPOSALS_SQL(`e.from_page_id IN ($1::bigint, $2::bigint) OR e.a_to_page_id IN ($1::bigint, $2::bigint)
    OR e.b_to_page_id IN ($1::bigint, $2::bigint) OR ${STATED_BY_EITHER('links')} OR ${STATED_BY_EITHER('link_transitions')}`), [from, to]);
  return new Map(rows.map(row => [Number(row.id), (['world', 'all'] as const).filter(scope => pairHashIn(row, scope) === row.evidence_hash)] as const).filter(([, scopes]) => scopes.length));
}

/**
 * The evidence hash of a relationship names the pages that state it, so a move changes it although nothing was said anew.
 * Questions that stood before the move get the new hash (and their two pages in id order, as the dream phase looks them
 * up), so the owner's answer still counts and the pair is not judged and paid for again. The hash is that of the
 * evidence the next judgment reads (closureEvidenceSql, link-single-value.ts): all of it on a page only the owner reads,
 * else what every reader gets. There an open question keeps standing only while its hash stays the same or no evidence is
 * left out, before and after: its date may come from a page that was closed with the move. Otherwise it makes room, so
 * the pair is asked about again. An open question that another one already answers,
 * or whose two pages have become one, is closed as stale too: applying it would end a relationship the owner has
 * decided to keep.
 */
async function restampEdgeProposals(tx: Raw, standing: ReadonlyMap<number, readonly RelationshipScope[]>, to: number): Promise<void> {
  if (standing.size) for (const row of await tx.executeRaw<EdgeProposal>(EDGE_PROPOSALS_SQL(`e.id = ANY($1::bigint[]) ORDER BY ${edgeAnswer('e')}, e.id`), [[...standing.keys()]])) {
    // One that differs from the other page's question under the same key was set apart (its hash carries its id).
    if (row.evidence_hash.includes(' (')) continue;
    const scope = row.owner_only ? 'all' : 'world', judged = standing.get(Number(row.id))!;
    const hash = pairHashIn(row, scope) ?? (EDGE_ANSWERS.has(row.status) ? pairHashIn(row, 'all') : undefined);
    const same = hash === row.evidence_hash || judged.includes('all') && (row.owner_only || judged.includes('world') && hash === pairHashIn(row, 'all'));
    if (!hash || !same && !EDGE_ANSWERS.has(row.status)) {
      await tx.executeRaw(`UPDATE link_edge_proposals SET status = 'stale', evidence_hash = evidence_hash || ' (' || id || ')' WHERE id = $1::bigint AND ${EDGE_OPEN}`, [row.id]);
      continue;
    }
    const pair = [row.id, Math.min(Number(row.a), Number(row.b)), Math.max(Number(row.a), Number(row.b)), hash];
    if (pair[1] === pair[2]) continue;
    // A weaker answer that already has the pair makes room.
    await tx.executeRaw(`UPDATE link_edge_proposals o SET evidence_hash = o.evidence_hash || ' (' || o.id || ')' FROM link_edge_proposals e WHERE e.id = $1::bigint AND o.id <> e.id AND o.from_page_id = e.from_page_id
      AND o.a_to_page_id = $2::int AND o.b_to_page_id = $3::int AND o.link_type = e.link_type AND o.evidence_hash = $4 AND COALESCE(${edgeAnswer('o')}, 99) > COALESCE(${edgeAnswer('e')}, 99)`, pair);
    const answers = (await tx.executeRaw(`UPDATE link_edge_proposals e SET a_to_page_id = $2::int, b_to_page_id = $3::int, evidence_hash = $4 WHERE e.id = $1::bigint AND NOT EXISTS (SELECT 1 FROM link_edge_proposals o
      WHERE o.id <> e.id AND o.from_page_id = e.from_page_id AND o.a_to_page_id = $2::int AND o.b_to_page_id = $3::int AND o.link_type = e.link_type AND o.evidence_hash = $4) RETURNING 1`,
    pair)).length > 0;
    if (!answers) await tx.executeRaw(`UPDATE link_edge_proposals SET status = 'stale' WHERE id = $1::bigint AND ${EDGE_OPEN}`, [row.id]);
  }
  // Also a question whose evidence had changed before the move, and one that was set apart (its hash carries its id).
  await tx.executeRaw(`UPDATE link_edge_proposals SET status = 'stale' WHERE ${EDGE_OPEN} AND (from_page_id = $1::bigint OR a_to_page_id = $1::bigint OR b_to_page_id = $1::bigint)
    AND (a_to_page_id = b_to_page_id OR strpos(evidence_hash, ' (') > 0)`, [to]);
}

/** Ratings of the page's links and the undo plan of a promoted person page name the page inside a longer value. */
async function movePageNames(tx: Raw, from: number, to: number, present: ReadonlySet<string>): Promise<void> {
  const names = `(SELECT o.source_id, o.slug AS was, n.slug AS is_now FROM pages o, pages n WHERE o.id = $1::bigint AND n.id = $2::bigint AND o.slug <> n.slug) p`;
  for (const table of ['retrieval_feedback', 'retrieval_weights']) {
    if (!present.has(table)) continue;
    const page = PAGE_ROWS.find(move => move.table === table)!;
    // A link is named `from|type|to`: first the links from the page, then those to it.
    for (const [holds, rest, value] of [["starts_with(r.element_key, p.was || '|')", 'substr(r.element_key, length(p.was) + 1)', (slug: string) => `${slug} || $3::text`],
      ["right(r.element_key, length(p.was) + 1) = '|' || p.was", 'left(r.element_key, length(r.element_key) - length(p.was))', (slug: string) => `$3::text || ${slug}`]] as const) {
      const links = await tx.executeRaw<{ rest: string }>(`SELECT DISTINCT ${rest} AS rest FROM ${table} r, ${names} WHERE r.source_id = p.source_id AND r.element_kind = 'link' AND ${holds}`, [from, to]);
      for (const link of links) await moveRows(tx, { ...page, value: { from: value(AS_SLUG.from), to: value(AS_SLUG.to) }, rest: link.rest, where: `r.element_kind = 'link' AND ${SAME_SOURCE}` }, from, to);
    }
  }
  if (!present.has('people_promotion_receipts')) return;
  await tx.executeRaw(`UPDATE people_promotion_receipts r SET target_slug = CASE WHEN r.target_slug = p.was THEN p.is_now ELSE r.target_slug END,
      plan = r.plan || CASE WHEN r.plan->>'target' = p.was THEN jsonb_build_object('target', p.is_now) ELSE '{}' END
        || CASE WHEN jsonb_typeof(r.plan->'moves') = 'array' THEN jsonb_build_object('moves', (SELECT COALESCE(jsonb_agg(CASE WHEN m->>'page' = p.was THEN m || jsonb_build_object('page', p.is_now) ELSE m END ORDER BY n), '[]')
          FROM jsonb_array_elements(r.plan->'moves') WITH ORDINALITY AS x(m, n))) ELSE '{}' END
    FROM ${names} WHERE r.source_id = p.source_id AND (r.target_slug = p.was OR r.plan->'moves' @> jsonb_build_array(jsonb_build_object('page', p.was)))`, [from, to]);
}

/** The page the repair retires: the slug its records are filed under although its row has another one by now, and the file that is imported next. */
export interface ProvisionalPage { slug: string; text: string }

/**
 * Moves every record of page `fromPageId` to `toPageId` (all tables `PAGE_MOVE_TABLES` marks `moves`, except the holds,
 * which carryHoldsToPage moves), inside the caller's transaction. Runs again safely. Refuses, so that nothing moves, when this login cannot see or carry every
 * record: a record it leaves behind would go with the old page.
 */
export async function movePageRows(tx: BrainEngine, fromPageId: number, toPageId: number, provisional: ProvisionalPage | null = null): Promise<void> {
  const present = await presentTables(tx, Object.keys(PAGE_MOVE_TABLES).filter(table => PAGE_MOVE_TABLES[table]!.rule === 'moves').concat(TAKE_ROWS.map(move => move.table), 'take_purges', 'pages', 'facts'));
  const [login] = await tx.executeRaw<{ hidden: string | null }>("SELECT string_agg(t.name, ', ') AS hidden FROM unnest($1::text[]) AS t(name) WHERE t.name <> 'owner_only_marks' AND row_security_active(t.name)", [[...present]]);
  if (login?.hidden) throw new Error(`page ${fromPageId} was not moved: row-level security can hide records from this database login (${login.hidden}); run the command as the tables' owner or a role with BYPASSRLS`);
  if (present.has('owner_only_marks')) {
    // A login that may not read the marks gets an error from any statement that names their table, so it asks whether this brain has any.
    const [marks] = await tx.executeRaw<{ unread: boolean; fixed: boolean }>("SELECT gbrain_owner_only_marks_denied('r') AS unread, gbrain_owner_only_marks_denied('a') AS fixed");
    const [any] = marks?.unread || marks?.fixed ? await tx.executeRaw<{ yes: boolean }>(marks.unread ? 'SELECT gbrain_owner_only_lineage() AS yes' : 'SELECT EXISTS (SELECT 1 FROM owner_only_marks) AS yes') : [];
    if (any?.yes) throw new Error(`page ${fromPageId} was not moved: its records can be marked for the owner only, and this database login may not carry the mark; grant it SELECT and INSERT on owner_only_marks`);
  }
  const relationships = present.has('link_relationships');
  const standing = relationships ? await asOtherReader(tx, () => standingEdgeProposals(tx, fromPageId, toPageId)) : new Map<number, RelationshipScope[]>();
  if (present.has('takes')) await moveTakes(tx, fromPageId, toPageId, provisional, present);
  await moveVersions(tx, fromPageId, toPageId);
  if (relationships) {
    await tx.executeRaw(`UPDATE link_relationships k SET recorded_at = LEAST(k.recorded_at, r.recorded_at), retired_at = LEAST(k.retired_at, r.retired_at) FROM link_relationships r
      WHERE (r.from_page_id = $1::bigint OR r.to_page_id = $1::bigint) AND k.from_page_id = ${moved('from_page_id')} AND k.to_page_id = ${moved('to_page_id')}
        AND k.link_type = r.link_type AND k.scope = r.scope`, [fromPageId, toPageId]);
  }
  await mergeStatedLinks(tx, fromPageId, toPageId, present.has('link_transitions'));
  for (const move of PAGE_ROWS) if (present.has(move.table)) await moveRows(tx, move, fromPageId, toPageId);
  // Links without marks (closed-mark.ts) went over: the surviving page is read again, and until then they count by its closed rows.
  const [unread] = await tx.executeRaw<{ yes: boolean }>(`SELECT ${unreadPageSql('p')} AS yes FROM pages p WHERE p.id = $1::bigint`, [fromPageId]);
  if (unread?.yes) {
    await tx.executeRaw('UPDATE pages SET links_extracted_at = NULL WHERE id = $1::bigint', [toPageId]);
    await tx.executeRaw('UPDATE page_mention_state SET mention_version = 0 WHERE page_id = $1::bigint', [toPageId]);
  }
  await movePageNames(tx, fromPageId, toPageId, present);
  await copyOwnerOnlyMark(tx, 'pages', fromPageId, toPageId);
  // Attachments are listed under their page's slug.
  await tx.executeRaw('UPDATE files SET page_slug = (SELECT slug FROM pages WHERE id = $1::bigint) WHERE page_id = $1::bigint AND page_slug IS DISTINCT FROM (SELECT slug FROM pages WHERE id = $1::bigint)', [toPageId]);
  if (relationships) {
    await asOtherReader(tx, async () => {
      await refreshRelationships(tx, await relationshipKeysForPages(tx, [toPageId]));
      await restampEdgeProposals(tx, standing, toPageId);
    });
  }
}
