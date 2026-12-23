/**
 * `gbrain repair atom-fence-rows`: atoms, timeline events, open loops, syntheses and drift reports that other readers
 * get and that carry a row they don't: a facts row whose visibility is not world, or a takes row whose holder is not
 * world.
 *
 * - A world atom, a world timeline event (`life/events/…`) or an extracted open loop is listed when its text contains
 *   (case and whitespace folded) the claim of such a fence row of its source page, unless the page's world text
 *   (`publicBody`) holds the claim too; a loop also when its quote is a part of the claim. Claims under
 *   MIN_CLAIM_CHARS are not matched. Saved versions count as text of their page: a remote reader of the page reads them
 *   too. A source page stored in segments is not read; what came from it is counted as `origin_unread`. An event's
 *   source page (`event.depth`) also counts when it is deleted, since the event stays readable.
 * - A synthesis or drift report is listed when a recorded input (`derivation_inputs`) is a row other readers don't get
 *   (`hiddenInputSql`), or when it repeats such a fence row of a page it was written from. A page the dream cycle made from a
 *   conversation page is listed when other readers don't get that conversation or a fence row in it, repeated or not: the
 *   same rule a new one is saved with (`limitToOrigins`). A note the cycle only added to is reported and not changed: its
 *   readers had it before, so the owner decides.
 * - Unmatched: events and loops whose page holds such rows but that repeat none word for word, since a model may have
 *   reworded one, and syntheses whose inputs are gone or were not recorded.
 * - A deleted event that carries a row is listed as deleted: it stays readable with `include_deleted` until its purge,
 *   and can be narrowed after a restore.
 *
 * Explicit-only and preview-bound: the preview lists each one with its source page and the row kinds and numbers it
 * carries, never the row text, and changes nothing; `--apply --expect <hash>` hides exactly that set: a page gets
 * `visibility: private` through a revision-bound put_page (re-chunked and re-embedded by its publication), a loop is
 * kept from remote readers (`gbrain loops share <id>` undoes it). One whose revision, source page or matched rows
 * changed since reports `changed_since_preview` and is kept. The same scan backs doctor's `atom_fence_rows` check.
 */
import type { BrainEngine } from '../engine.ts';
import { CONVERSATION_PAGE_URI_PREFIX } from '../cycle/transcript-discovery.ts';
import { publicBody } from '../mentions/aliases.ts';
import { loopRevisionSql, ownerOnlyLoopSql, setLoopOwnerOnly } from '../loops/loops-store.ts';
import { privateSnapshotFilterFragment } from '../search/private-visibility.ts';
import { asOtherReader, foldClaim as fold, hiddenFenceRows, hiddenInputSql, hiddenLines, namesFenceSql, type HiddenFenceRow } from '../trust/hidden-inputs.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { OperationError } from '../ops/contract.ts';
import { submitPageMutation } from '../persistence/page-mutations.ts';
import { clearApprovedSet, loadApprovedSet, previewChangedError, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { afterCursor, repairRequestId, type RepairHandler, type RepairItem, type RepairItemOutcome, type RepairPlan, type RepairScope } from './core.ts';

export const MIN_CLAIM_CHARS = 12;
const BATCH = 500;

/** A fence row by its number, or (`input`) a stored row by its id that a page was written from. */
export interface HiddenRowMatch { kind: 'facts' | 'takes' | 'pages' | 'timeline_entries'; row: number; input?: true }

export interface AtomFenceRow {
  /** What carries the rows: an atom or event page, an open loop, or a page a model wrote from gathered rows. */
  target: 'page' | 'loop' | 'written';
  id: number;
  source_id: string;
  slug: string;
  revision: string;
  origin_slug: string;
  origin_id: number;
  origin_hash: string | null;
  rows: HiddenRowMatch[];
}

/** An event the repair reports and doesn't change, with the page it came from. */
export interface ReportedEvent { event: string; source_page: string }

export interface AtomFenceScan { atoms: AtomFenceRow[]; origin_unread: number; unmatched: ReportedEvent[]; deleted: ReportedEvent[];
  /** Notes the dream cycle only added to from a conversation other readers don't get. The owner decides about each one. */
  notes: ReportedEvent[] }

interface ScanOptions { only?: Pick<AtomFenceRow, 'target' | 'id'>; timeoutMs?: number }

/** `hides`: the page has such a row at all, a short one or one its world text repeats included; `any`: anything of its fences that other readers don't get. */
interface HiddenRows { slug?: string; rows: HiddenFenceRow[]; world: string; hides?: boolean; any?: boolean; unread?: true }

/** The page's hidden fence rows whose claim is long enough to match and absent from its world text. */
function hiddenRows(body: string): HiddenRows {
  const world = fold(publicBody(body));
  const rows = hiddenFenceRows(body).map(row => ({ ...row, claim: fold(row.claim) }));
  return { rows: rows.filter(r => r.claim.length >= MIN_CLAIM_CHARS && !world.includes(r.claim)), world, hides: rows.some(r => !world.includes(r.claim)), any: hiddenLines(body).length > 0 };
}

/** Page `conversation` is the one `page` names as the conversation it was written from, also after a rename and after another page took its old name. */
function conversationOfSql(page: string, conversation: string): string {
  const rest = `substr(${page}.frontmatter->>'raw_source', ${CONVERSATION_PAGE_URI_PREFIX.length + 1})`;
  const source = `split_part(${rest}, '/', 1)`;
  const slug = `substr(${rest}, length(${source}) + 2)`;
  return `starts_with(${page}.frontmatter->>'raw_source', '${CONVERSATION_PAGE_URI_PREFIX}') AND ${conversation}.source_id=${source}
    AND ${conversation}.slug=ANY(ARRAY(SELECT ${slug} UNION ALL SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id=${source} AND a.alias_slug=${slug} AND a.notes='rename'
      UNION ALL SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id=${source} AND h.old_slug=${slug}))`;
}

/** Page `p` is an answer gbrain saved: a think synthesis, a drift report or a brainstorm page. */
const SAVED_ANSWER_SQL = `(p.type='synthesis' AND p.frontmatter ? 'takes_gathered' OR p.frontmatter->>'report_type'='drift' OR p.frontmatter ?& array['close_slugs', 'far_slugs'])`;

/**
 * What the dream cycle did with page `p` from a conversation page: `made` it, or `added` to a note that was there before,
 * which only the recorded input shows. Null for any other page: a saved answer, an atom, an event and an entity stub
 * follow their own rules, and a page of the cycle with a readers list of its own was shared by the owner.
 */
const FROM_CONVERSATION_SQL = `(CASE WHEN ${SAVED_ANSWER_SQL} THEN NULL
  WHEN p.frontmatter->>'dream_generated'='true' AND p.page_readers IS NOT NULL THEN NULL
  WHEN p.frontmatter->>'dream_generated'='true' AND starts_with(p.frontmatter->>'raw_source', '${CONVERSATION_PAGE_URI_PREFIX}') THEN 'made'
  WHEN p.type NOT IN ('atom', 'event') AND COALESCE(p.write_origin->>'channel', '')<>'derive:enrichment'
    AND EXISTS (SELECT 1 FROM derivation_inputs di JOIN pages c ON c.id=(CASE WHEN di.input_id ~ '^[0-9]{1,18}$' THEN di.input_id::bigint END) AND c.type='conversation'
                 WHERE di.derived_table='pages' AND di.derived_id=p.id::text AND di.input_table='pages')
    THEN CASE WHEN p.frontmatter->>'dream_generated'='true' THEN 'made' ELSE 'added' END END)`;

const slugArray = (key: string) => `(CASE WHEN jsonb_typeof(p.frontmatter->'${key}')='array' THEN p.frontmatter->'${key}' ELSE '[]'::jsonb END)`;

/**
 * World atoms and timeline events of these sources that carry a hidden row of their source page, the open loops that
 * do, and the syntheses and drift reports written from rows other readers don't get, in id order per kind; the number
 * of those whose source page is stored in segments (not read), the ones only a person can compare, and the deleted
 * events that carry a row. One keyset-paged pass per kind, plus one read of each page that names a facts or takes fence.
 */
export function findAtomFenceRows(engine: BrainEngine, sourceIds: string[], opts: ScanOptions = {}): Promise<AtomFenceScan> {
  return asOtherReader(engine, () => scanFenceRows(engine, sourceIds, opts));
}

async function scanFenceRows(engine: BrainEngine, sourceIds: string[], opts: ScanOptions): Promise<AtomFenceScan> {
  const atoms: AtomFenceRow[] = [];
  const origins = new Map<number, HiddenRows>();
  let originUnread = 0;
  const unmatched: ReportedEvent[] = [];
  const deleted: ReportedEvent[] = [];
  const notes: ReportedEvent[] = [];
  const bound = { jitOff: true, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) };
  const readOrigins = async (ids: number[]) => {
    const unseen = [...new Set(ids)].filter(id => !origins.has(id));
    if (!unseen.length) return;
    for (const page of await engine.executeRaw<{ id: number; slug: string; body: string | null }>('SELECT id, slug, compiled_truth AS body FROM pages WHERE id=ANY($1::int[])', [unseen], bound)) {
      origins.set(Number(page.id), { slug: page.slug, ...(page.body === null ? { rows: [], world: '', unread: true as const } : hiddenRows(page.body)) });
    }
  };
  /** Runs `sql` ($1 sources, $2 one id or null, $3 after, $4 batch) to its end; `read` takes each page of rows. */
  const scan = async <T extends { id: number }>(target: AtomFenceRow['target'], sql: string, read: (rows: T[]) => Promise<void>) => {
    if (opts.only && opts.only.target !== target) return;
    for (let after = 0; ;) {
      const rows = await engine.executeRaw<T>(sql, [sourceIds, opts.only?.id ?? null, after, BATCH], bound);
      if (rows.length) await read(rows);
      if (rows.length < BATCH) break;
      after = Number(rows.at(-1)!.id);
    }
  };

  interface Origin { source_id: string; revision: string; origin_id: number; origin_slug: string; origin_hash: string | null; origin_unread: boolean }
  const found = (target: AtomFenceRow['target'], row: Origin & { id: number }, slug: string, rows: HiddenRowMatch[]): AtomFenceRow =>
    ({ target, id: Number(row.id), source_id: row.source_id, slug, revision: row.revision, origin_slug: row.origin_slug, origin_id: Number(row.origin_id), origin_hash: row.origin_hash, rows });

  await scan<Origin & { id: number; slug: string; text: string; event: boolean; deleted: boolean }>('page',
    `SELECT a.id, a.source_id, a.slug, a.knowledge_revision::text AS revision, a.type='event' AS event, a.deleted_at IS NOT NULL AS deleted,
            concat_ws(E'\\n', a.title, a.compiled_truth, a.frontmatter->>'source_quote', a.frontmatter->'event'->>'what', a.frontmatter->'event'->>'where',
              (SELECT string_agg(concat_ws(E'\\n', v.title, v.compiled_truth, v.frontmatter->>'source_quote', v.frontmatter->'event'->>'what', v.frontmatter->'event'->>'where'), E'\\n')
                 FROM page_versions v WHERE v.page_id=a.id AND ${privateSnapshotFilterFragment('v')})) AS text,
            o.id AS origin_id, o.slug AS origin_slug, o.content_hash AS origin_hash, o.compiled_truth IS NULL AS origin_unread
       FROM pages a
       JOIN pages o ON o.source_id=a.source_id AND o.slug=CASE a.type WHEN 'event' THEN a.frontmatter->'event'->>'depth' ELSE a.frontmatter->>'source_slug' END AND (o.deleted_at IS NULL OR a.type='event')
      WHERE a.source_id=ANY($1::text[])
        AND (a.type='atom' AND a.deleted_at IS NULL AND COALESCE(a.frontmatter->>'visibility', 'private')<>'private'
          OR a.type='event' AND a.frontmatter->>'captured_via' LIKE 'life-chronicle:%'
            AND COALESCE(a.frontmatter->>'visibility', o.frontmatter->>'visibility', 'world')<>'private')
        AND ($2::int IS NULL OR a.id=$2::int) AND a.id>$3
        AND (o.compiled_truth IS NULL OR ${namesFenceSql('o.compiled_truth')})
      ORDER BY a.id LIMIT $4`, async rows => {
      await readOrigins(rows.filter(r => !r.origin_unread).map(r => Number(r.origin_id)));
      for (const row of rows) {
        if (row.origin_unread) { originUnread++; continue; }
        const text = fold(row.text ?? '');
        const hidden = origins.get(Number(row.origin_id))?.rows ?? [];
        const matched = hidden.filter(h => text.includes(h.claim)).map(({ kind, row: n }) => ({ kind, row: n }));
        if (row.deleted) {
          if (matched.length) deleted.push({ event: `${row.source_id}:${row.slug}`, source_page: row.origin_slug });
        } else if (matched.length) atoms.push(found('page', row, row.slug, matched));
        else if (row.event && hidden.length) unmatched.push({ event: `${row.source_id}:${row.slug}`, source_page: row.origin_slug });
      }
    });

  await scan<Origin & { id: number; summary: string; quotes: string[] | string | null }>('loop',
    `SELECT l.id::int AS id, l.source_id, l.summary, ${loopRevisionSql('l')} AS revision, o.id AS origin_id, o.slug AS origin_slug, o.content_hash AS origin_hash,
            o.compiled_truth IS NULL AS origin_unread, jsonb_path_query_array(l.evidence, '$[*].quote') AS quotes
       FROM open_loops l JOIN pages o ON o.source_id=l.source_id AND o.slug=l.page_slug
      WHERE l.source_id=ANY($1::text[]) AND l.detector='llm_extract' AND NOT ${ownerOnlyLoopSql('l')}
        AND ($2::int IS NULL OR l.id=$2::int) AND l.id>$3
        AND (o.compiled_truth IS NULL OR ${namesFenceSql('o.compiled_truth')})
      ORDER BY l.id LIMIT $4`, async rows => {
      await readOrigins(rows.filter(r => !r.origin_unread).map(r => Number(r.origin_id)));
      for (const row of rows) {
        if (row.origin_unread) { originUnread++; continue; }
        const { rows: hidden, world } = origins.get(Number(row.origin_id)) ?? { rows: [], world: '' };
        const quotes = (typeof row.quotes === 'string' ? JSON.parse(row.quotes) as unknown[] : row.quotes ?? []).flatMap(q => typeof q === 'string' ? [fold(q)] : []);
        const text = [fold(row.summary), ...quotes].join('\n');
        const part = quotes.filter(q => q.length >= MIN_CLAIM_CHARS && !world.includes(q));
        const matched = hidden.filter(h => text.includes(h.claim) || part.some(q => h.claim.includes(q))).map(({ kind, row: n }) => ({ kind, row: n }));
        if (matched.length) atoms.push(found('loop', row, `loop#${row.id}`, matched));
        else if (hidden.length) unmatched.push({ event: `${row.source_id}:loop#${row.id}`, source_page: row.origin_slug });
      }
    });

  await scan<{ id: number; source_id: string; slug: string; revision: string; text: string; inputs: Array<{ kind: HiddenRowMatch['kind']; row: number | null; gone: boolean }> | string | null; fenced: number[] | null; from_conversation: 'made' | 'added' | null }>('written',
    `SELECT p.id, p.source_id, p.slug, p.knowledge_revision::text AS revision, concat_ws(E'\\n', p.title, p.compiled_truth,
              (SELECT string_agg(concat_ws(E'\\n', v.title, v.compiled_truth), E'\\n') FROM page_versions v WHERE v.page_id=p.id AND ${privateSnapshotFilterFragment('v')})) AS text, i.inputs, i.fenced, ${FROM_CONVERSATION_SQL} AS from_conversation
       FROM pages p LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('kind', e.input_table, 'row', e.row_id, 'gone', e.gone) ORDER BY e.input_table, e.row_id) FILTER (WHERE e.hidden OR e.gone) AS inputs,
                array_agg(e.row_id::int ORDER BY e.row_id) FILTER (WHERE e.fenced) AS fenced, count(*) AS edges
           FROM (SELECT d.input_table, k.row_id, ${hiddenInputSql('d', 'p.source_id')} AS hidden,
                        NOT CASE d.input_table WHEN 'pages' THEN EXISTS (SELECT 1 FROM pages x WHERE x.id=k.row_id) WHEN 'facts' THEN EXISTS (SELECT 1 FROM facts x WHERE x.id=k.row_id)
                          WHEN 'takes' THEN EXISTS (SELECT 1 FROM takes x WHERE x.id=k.row_id) WHEN 'timeline_entries' THEN EXISTS (SELECT 1 FROM timeline_entries x WHERE x.id=k.row_id) ELSE false END AS gone,
                        d.input_table='pages' AND EXISTS (SELECT 1 FROM pages x WHERE x.id=k.row_id AND (x.compiled_truth IS NULL OR ${namesFenceSql('x.compiled_truth')})) AS fenced
                   FROM (SELECT di.input_table, di.input_id FROM derivation_inputs di WHERE di.derived_table='pages' AND di.derived_id=p.id::text
                         UNION SELECT 'pages', COALESCE(n.id::text, 'gone') FROM jsonb_array_elements_text(${slugArray('close_slugs')} || ${slugArray('far_slugs')}) AS s(slug)
                           LEFT JOIN pages n ON n.source_id=p.source_id AND n.slug=s.slug
                         UNION SELECT 'pages', n.id::text FROM pages n WHERE ${conversationOfSql('p', 'n')}) d,
                        LATERAL (SELECT CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END AS row_id) k) e) i ON true
      WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND COALESCE(p.frontmatter->>'visibility', 'world')<>'private'
        AND (${SAVED_ANSWER_SQL} OR ${FROM_CONVERSATION_SQL} IS NOT NULL)
        AND ($2::int IS NULL OR p.id=$2::int) AND p.id>$3
        AND (i.inputs IS NOT NULL OR i.fenced IS NOT NULL OR i.edges=0)
      ORDER BY p.id LIMIT $4`, async rows => {
      await readOrigins(rows.flatMap(r => (r.fenced ?? []).map(Number)));
      for (const row of rows) {
        const inputs = typeof row.inputs === 'string' ? JSON.parse(row.inputs) as Exclude<typeof row.inputs, string | null> : row.inputs ?? [];
        const text = fold(row.text ?? '');
        const matched: HiddenRowMatch[] = inputs.filter(i => !i.gone && i.row !== null).map(i => ({ kind: i.kind, row: Number(i.row), input: true as const }));
        for (const id of (row.fenced ?? []).map(Number)) {
          if (!matched.some(m => m.kind === 'pages' && m.row === id) && (row.from_conversation ? origins.get(id)?.any : origins.get(id)?.rows.some(h => text.includes(h.claim)))) matched.push({ kind: 'pages', row: id, input: true });
        }
        if (matched.length && row.from_conversation === 'added') {
          const from = matched.filter(m => m.kind === 'pages').map(m => m.row);
          await readOrigins(from);
          notes.push({ event: `${row.source_id}:${row.slug}`, source_page: from.map(id => origins.get(id)?.slug ?? '').join(', ') });
        } else if (matched.length) atoms.push({ target: 'written', id: Number(row.id), source_id: row.source_id, slug: row.slug, revision: row.revision, origin_slug: '', origin_id: 0, origin_hash: null, rows: matched });
        else if ((row.fenced ?? []).some(id => origins.get(Number(id))?.unread)) originUnread++;
        else if (inputs.length || !row.fenced) unmatched.push({ event: `${row.source_id}:${row.slug}`, source_page: 'rows that are gone or were not recorded' });
        else if (row.fenced.some(id => origins.get(Number(id))?.hides)) unmatched.push({ event: `${row.source_id}:${row.slug}`, source_page: 'pages with rows other readers do not see' });
      }
    });
  return { atoms, origin_unread: originUnread, unmatched, deleted, notes };
}

export function atomFenceRowsPreviewCommand(sourceIds: string[]): string {
  return `gbrain repair atom-fence-rows${sourceIds.length === 1 ? ` --source ${sourceIds[0]}` : ''}`;
}

interface AtomFenceRowItem extends RepairItem { atom: AtomFenceRow; hash: string; last: boolean }

interface ApprovedAtom extends AtomFenceRow { selection: string[] }

const rowLabels = (atom: Pick<AtomFenceRow, 'rows'>) => atom.rows.map(r => r.input ? `${r.kind} #${r.row}` : `${r.kind} row ${r.row}`);
const rowLabel = (atom: AtomFenceRow) => rowLabels(atom).join(', ');

/** A written page may have gained rows: hiding an approved event or page adds it to what other readers don't get. */
const sameAtom = (live: AtomFenceRow | undefined, approved: AtomFenceRow) => !!live
  && (['target', 'id', 'source_id', 'slug', 'revision', 'origin_slug', 'origin_id', 'origin_hash'] as const).every(field => live[field] === approved[field])
  && (approved.target === 'written' ? approved.rows.every(row => rowLabels(live).includes(rowLabels({ rows: [row] })[0]!)) : rowLabel(live) === rowLabel(approved));

function item(atom: AtomFenceRow, hash: string, last: boolean): AtomFenceRowItem {
  return { cursor: { phase: { page: 1, loop: 2, written: 3 }[atom.target], id: atom.id }, source_id: atom.source_id, slug: atom.slug, chars: 0,
    action: 'narrow:private', change: { from: 'world', to: 'private' }, atom, hash, last };
}

async function hashParts(engine: BrainEngine, scope: RepairScope, atoms: AtomFenceRow[]) {
  const sources = await engine.executeRaw<{ id: string; incarnation: string }>(
    'SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id', [scope.source_ids]);
  return { kind: 'atom-fence-rows-v1', brain_id: scope.brain_id, sources, selection: { source_ids: scope.source_ids }, atoms };
}

export const atomFenceRowsRepair: RepairHandler = {
  kind: 'atom-fence-rows',
  render: details => [
    ...(details.events_deleted as ReportedEvent[]).map(e => `  deleted, carries a row: ${e.event} (source page ${e.source_page})`),
    ...(details.notes_added_to as ReportedEvent[] | undefined ?? []).map(e => `  not changed, decide yourself: ${e.event} (the dream cycle added to it from ${e.source_page})`),
    ...(details.events_unmatched as ReportedEvent[]).map(e => `  not word for word, read it yourself: ${e.event} (source page ${e.source_page})`),
  ],
  async plan(engine, scope, after, opts): Promise<RepairPlan> {
    const command = atomFenceRowsPreviewCommand(scope.source_ids);
    if (!opts?.apply) {
      const { atoms, origin_unread, unmatched, deleted, notes } = await findAtomFenceRows(engine, scope.source_ids);
      const hash = previewHash(await hashParts(engine, scope, atoms));
      if (atoms.length) await saveApprovedSet<ApprovedAtom>(engine, { command: 'atom-fence-rows', hash }, atoms.map(atom => ({ ...atom, selection: scope.source_ids })));
      return { items: atoms.map((atom, index) => item(atom, hash, index === atoms.length - 1)), preview_hash: hash,
        residuals: { origin_unread, ...(unmatched.length ? { events_unmatched: unmatched.length } : {}), ...(deleted.length ? { events_deleted: deleted.length } : {}), ...(notes.length ? { notes_added_to: notes.length } : {}) },
        ...(unmatched.length || deleted.length || notes.length ? { details: { events_unmatched: unmatched, events_deleted: deleted, ...(notes.length ? { notes_added_to: notes } : {}) } } : {}),
        listing: atoms.map(atom => ({ item: `${atom.source_id}:${atom.slug}`, class: [...new Set(atom.rows.map(r => r.kind))].join('+'),
          detail: `${atom.target === 'written' ? 'written from' : `source page ${atom.origin_slug}:`} ${rowLabel(atom)}` })) };
    }
    if (!opts.expect) {
      throw new OperationError('invalid_params', 'gbrain repair atom-fence-rows --apply narrows only the set a preview printed.',
        `Preview first: ${command} — then run the apply command it prints: ${command} --apply --expect <preview-hash>`,
        'docs/guides/repair.md#atom-fence-rows');
    }
    const approved = await loadApprovedSet<ApprovedAtom>(engine, { command: 'atom-fence-rows', hash: opts.expect, previewCommand: command,
      emptyHash: async () => previewHash(await hashParts(engine, scope, [])) });
    if (approved.items.some(atom => JSON.stringify(atom.selection) !== JSON.stringify(scope.source_ids))) throw previewChangedError(opts.expect, command);
    const items = approved.items.map(({ selection: _selection, ...atom }, index) => item(atom, opts.expect!, index === approved.items.length - 1));
    return { items: items.filter(entry => afterCursor(entry.cursor, after)), preview_hash: opts.expect, residuals: {} };
  },
  async apply(ctx, entry): Promise<RepairItemOutcome> {
    const { atom, hash, last } = entry as AtomFenceRowItem;
    try {
      const changed = (reason: string): RepairItemOutcome => ({ applied: false, outcome: 'changed_since_preview', reason });
      if (!sameAtom((await findAtomFenceRows(ctx.engine, [atom.source_id], { only: atom })).atoms[0], atom)) return changed('it, its source page or the rows it carries changed');
      if (atom.target === 'loop') {
        return await setLoopOwnerOnly(ctx.engine, atom.id, true, atom.revision) ? { applied: true, outcome: 'narrowed', detail: { undo_command: `gbrain loops share ${atom.id}` } } : changed('the loop changed');
      }
      const snapshot = await ctx.engine.readPageSnapshot(atom.slug, { sourceId: atom.source_id });
      if (!snapshot || Number(snapshot.page.id) !== atom.id || snapshot.revision !== atom.revision) return changed('the atom changed');
      const page = { ...snapshot.page, frontmatter: { ...snapshot.page.frontmatter, visibility: 'private' } };
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: atom.slug, source_id: atom.source_id,
        content: serializePageToMarkdown(page, snapshot.tags), expected_revision: snapshot.revision,
        request_id: await repairRequestId(ctx, 'atom-fence-rows', entry, snapshot.revision) } });
      return { applied: true, outcome: 'narrowed' };
    } catch (error) {
      if (error instanceof OperationError && ['revision_conflict', 'page_not_found', 'page_identity_changed'].includes(error.code)) {
        return { applied: false, outcome: 'changed_since_preview', reason: error.message };
      }
      throw error;
    } finally {
      if (last) await clearApprovedSet(ctx.engine, { command: 'atom-fence-rows', hash });
    }
  },
};
