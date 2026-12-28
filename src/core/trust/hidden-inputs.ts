/**
 * What a model wrote from rows that not every reader of the brain sees must not be readable by all of them.
 *
 * Two rules cover every step that gives stored text to a model and saves the answer:
 * - A page's text goes to the model without its facts and takes fences (`stripProtectedFencesForLlmExtraction`) or as a
 *   world reader sees it (`publicBody`), so the answer can be as readable as the page.
 * - A step that also gathers rows (facts, takes, other pages) asks `readsHiddenInput` about the rows it placed in the
 *   prompt and saves its page with `visibility: private` when one of them is hidden from other readers.
 * `test/model-input-privacy.test.ts` lists every caller of a chat model with the rule it follows and fails for one it doesn't know.
 */
import type { BrainEngine } from '../engine.ts';
import type { ThinkResult } from '../think/index.ts';
import { derivationPrivateSql, ownerOnlyTakeAllowedSql, ownerOnlyTimelineAllowedSql, privatePagesFilterFragment, readHonorAliases, remoteProvenanceFloorSql, withoutCallerAccess } from '../search/private-visibility.ts';
import { meetingEntryReadableSql } from '../search/meeting-timeline-access.ts';
import { remoteEntityFloorSql } from '../access/member-facts.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { withEngineScope } from '../engine-scope.ts';
import { heldRowsForCaller } from '../eligibility/fence-overlay.ts';
import { PROTECTED_PAIRS, sanitizeRemoteBody } from '../remote-body.ts';
import { protectedBodyFilter } from '../search/safe-chunks.ts';
import { protectedRegions } from '../fence-scan.ts';
import { isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, parseFactsFenceFor } from '../facts-fence.ts';
import { TAKE_RESERVATION_CLAIM, TAKES_FENCE_BEGIN, TAKES_FENCE_END, parseTakesFence } from '../takes-fence.ts';
import { readTaintInputs, type TaintRef } from './taint.ts';

/**
 * Runs `fn` as the check of what a reader without further rights gets, whoever asks. `hiddenInputSql` is built and run
 * inside it: without the brain's schema version every row of a brain with an owner-only source would count as hidden.
 */
export async function asOtherReader<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<T> {
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  await readHonorAliases(engine, { onError: 'fail_closed' });
  return withoutCallerAccess(() => withEngineScope(engine, fn));
}

/** Page `alias` is one that a reader without further rights doesn't get, or whose label keeps what is made from it private (inside `asOtherReader`). */
export const hiddenPageSql = (alias: string): string => `COALESCE(${derivationPrivateSql(alias)} OR NOT ${privatePagesFilterFragment(alias)}, true)`;

/** `alias` (input_table, input_id) names a row that a reader of `source` without further rights doesn't get (inside `asOtherReader`); a row that is gone counts as hidden. */
export function hiddenInputSql(alias: string, source: string): string {
  const id = `(CASE WHEN ${alias}.input_id ~ '^[0-9]{1,18}$' THEN ${alias}.input_id::bigint END)`;
  const page = `hp.source_id=${source} AND hp.deleted_at IS NULL AND ${privatePagesFilterFragment('hp')}`;
  return `NOT COALESCE(CASE ${alias}.input_table
    WHEN 'pages' THEN EXISTS (SELECT 1 FROM pages hp WHERE hp.id=${id} AND ${page} AND NOT ${hiddenPageSql('hp')})
    WHEN 'facts' THEN EXISTS (SELECT 1 FROM facts hf WHERE hf.id=${id} AND hf.source_id=${source} AND hf.visibility='world' AND ${remoteProvenanceFloorSql('hf')} AND ${remoteEntityFloorSql('hf')})
    WHEN 'takes' THEN EXISTS (SELECT 1 FROM takes ht JOIN pages hp ON hp.id=ht.page_id WHERE ht.id=${id} AND ht.holder='world' AND ${page}${ownerOnlyTakeAllowedSql('ht')})
    WHEN 'timeline_entries' THEN EXISTS (SELECT 1 FROM timeline_entries hl JOIN pages hp ON hp.id=hl.page_id WHERE hl.id=${id} AND ${page}${ownerOnlyTimelineAllowedSql('hl')} AND ${meetingEntryReadableSql('hl', privatePagesFilterFragment, { sources: [] })}
      AND (hl.event_page_id IS NULL OR EXISTS (SELECT 1 FROM pages he WHERE he.id=hl.event_page_id AND he.deleted_at IS NULL AND ${privatePagesFilterFragment('he')}))) END, false)`;
}

export interface HiddenFenceRow { kind: 'facts' | 'takes'; row: number; claim: string }

/** Every fence publicBody removes (one quoted in a code block and an unterminated tail included), each closed for parsing. */
function fenceRegions(body: string, begin: string, end: string): string[] {
  const { regions, truncatedAt } = protectedRegions(body, [{ begin, end }]);
  const texts = regions.map(region => body.slice(region.start, region.end));
  return truncatedAt === -1 ? texts : [...texts, `${body.slice(truncatedAt)}\n${end}`];
}

/** The page's facts rows other than world and takes rows held by someone other than world: its readers don't see them. */
export function hiddenFenceRows(body: string): HiddenFenceRow[] {
  return [
    ...fenceRegions(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END).flatMap(text => parseFactsFence(text).facts)
      .filter(f => f.visibility !== 'world').map(f => ({ kind: 'facts' as const, row: f.rowNum, claim: f.claim })),
    ...fenceRegions(body, TAKES_FENCE_BEGIN, TAKES_FENCE_END).flatMap(text => parseTakesFence(text).takes)
      .filter(t => t.holder !== 'world').map(t => ({ kind: 'takes' as const, row: t.rowNum, claim: t.claim })),
  ];
}

export const namesFenceSql = (column: string): string => `(strpos(${column}, 'gbrain:facts:begin')>0 OR strpos(${column}, 'gbrain:takes:begin')>0)`;

/** Text as claims are compared in it: a table cell's escapes read back, without strike marks, case and runs of whitespace. */
export const foldClaim = (text: string): string => text.replace(/\\\|/g, '|').replace(/<br\s*\/?>/gi, ' ').replace(/~~/g, '').replace(/\|/g, ' | ').replace(/\s+/g, ' ').trim().toLowerCase();

const RUN_WORDS = 5;
const FENCE_MARKER_RE = /<!--+\s*gbrain:(?:facts|takes):(?:begin|end)\s*-->/g;

/** The runs of up to RUN_WORDS words in a row: a passage that ends inside it still holds one of them. */
function runs(row: string): string[] {
  const words = foldClaim(row).split(' ').filter(Boolean);
  return words.slice(0, Math.max(1, words.length - RUN_WORDS + 1)).map((_word, i) => words.slice(i, i + RUN_WORDS).join(' '));
}

/**
 * The lines of the page's fences that its other readers don't get: every line except a facts row that a remote read
 * shows (`sanitizeRemoteBody`) and a take held by world, and the text after a fence that doesn't end. A table row is
 * given as its number and claim, so that cells which every row has don't count, unless it has more cells than its header.
 */
function hiddenLines(body: string, held: ReadonlySet<number> | undefined): string[] {
  const lines = (text: string, open: ReadonlyArray<{ rowNum: number; claim: string }> = [], reserved: readonly number[] = []) => {
    let [claim, width] = [1, Infinity];
    return text.replace(FENCE_MARKER_RE, '').split('\n').flatMap(line => {
      const cells = parseRowCells(line);
      if (!cells) return line.trim() ? [line] : [];
      const header = cells.map(cell => cell.toLowerCase());
      if (header.includes('claim') && header.includes('kind')) { [claim, width] = [header.indexOf('claim'), cells.length]; return []; }
      if (isSeparatorRow(cells) || reserved.some(n => cells[0] === String(n)) && foldClaim(cells[1] ?? '') === TAKE_RESERVATION_CLAIM) return [];
      if (open.some(row => cells.includes(String(row.rowNum)) && cells.some(cell => foldClaim(cell) === foldClaim(row.claim)))) return [];
      return [cells[claim] === undefined || cells.length > width ? line : `| ${cells[claim - 1] ?? ''} | ${cells[claim]} |`];
    });
  };
  const { truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  return [
    ...fenceRegions(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END).flatMap(text => {
      const { facts, warnings } = parseFactsFenceFor(text, { reader: true });
      return lines(text, warnings.length ? [] : facts.filter(f => f.visibility === 'world' && !f.forgotten && !held?.has(f.rowNum)));
    }),
    ...fenceRegions(body, TAKES_FENCE_BEGIN, TAKES_FENCE_END).flatMap(text => {
      const { takes, reservedRowNums } = parseTakesFence(text);
      return lines(text, takes.filter(t => t.holder === 'world'), reservedRowNums);
    }),
    ...(truncatedAt === -1 ? [] : lines(body.slice(truncatedAt))),
  ];
}

/**
 * True when text from these pages (`true`: all of it, else the passages) held a fence row that other readers don't get
 * on the page. A page stored in segments isn't read: it counts unless its stored flag says that it has no fence.
 */
export async function quotesHiddenRows(engine: BrainEngine, pageIds: readonly number[], text: true | string): Promise<boolean> {
  if (!pageIds.length) return false;
  const passages = text === true ? null : foldClaim(text);
  return asOtherReader(engine, async () => {
    const pages = await engine.executeRaw<{ source_id: string; slug: string; body: string | null; timeline: string | null }>(
      `SELECT p.source_id, p.slug, p.compiled_truth AS body, p.timeline FROM pages p
        WHERE p.id=ANY($1::bigint[]) AND (${protectedBodyFilter('p')} OR ${namesFenceSql("COALESCE(p.compiled_truth, '')")} OR ${namesFenceSql("COALESCE(p.timeline, '')")})`, [[...pageIds]]);
    for (const page of pages) {
      if (page.body === null) return true;
      const whole = `${page.body}\n${page.timeline ?? ''}`;
      const held = await heldRowsForCaller(engine, true, { sourceId: page.source_id, slug: page.slug, compiled_truth: page.body, timeline: page.timeline });
      const hidden = hiddenLines(whole, held);
      if (!passages) { if (hidden.length) return true; continue; }
      const open = foldClaim(sanitizeRemoteBody(whole, { omitRows: held }));
      if (hidden.some(line => runs(line).some(run => passages.includes(run) && !open.includes(run)))) return true;
    }
    return false;
  });
}

/** A link a prompt named: its two pages and its type. */
export interface NamedLink { sourceId: string; from: string; toSourceId: string; to: string; type: string }

/** True when one of these links is stated only by pages that other readers of `sourceId` don't get, although both pages it joins may be open. */
export async function namesHiddenLink(engine: BrainEngine, links: readonly NamedLink[], sourceId: string): Promise<boolean> {
  if (!links.length) return false;
  const [row] = await asOtherReader(engine, () => engine.executeRaw<{ hidden: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM jsonb_to_recordset($1::text::jsonb) AS n("sourceId" text,"from" text,"toSourceId" text,"to" text,type text) WHERE NOT EXISTS (
       SELECT 1 FROM pages f JOIN links l ON l.from_page_id=f.id AND l.link_type=n.type JOIN pages t ON t.id=l.to_page_id
        WHERE f.source_id=n."sourceId" AND f.slug=n."from" AND t.source_id=n."toSourceId" AND t.slug=n."to" AND (l.origin_page_id IS NULL
          OR EXISTS (SELECT 1 FROM (SELECT 'pages'::text AS input_table, l.origin_page_id::text AS input_id) e WHERE NOT (${hiddenInputSql('e', '$2')}))))) AS hidden`,
    [JSON.stringify(links), sourceId], { jitOff: true }));
  return row?.hidden !== false;
}

/**
 * True when one of the rows a prompt held is hidden from other readers of `sourceId`. `rawPages`: the prompt held whole
 * pages with their fences, so a page with hidden rows counts too (`quotesHiddenRows`).
 */
export async function readsHiddenInput(engine: BrainEngine, refs: readonly TaintRef[], sourceId: string, opts: { rawPages?: boolean } = {}): Promise<boolean> {
  if (!refs.length) return false;
  if (refs.some(ref => 'slug' in ref && ref.hidden)) return true;
  const inputs = (await readTaintInputs(engine, refs)).map(({ table, id }) => ({ input_table: table, input_id: String(id) }));
  const [row] = await asOtherReader(engine, () => engine.executeRaw<{ hidden: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM jsonb_to_recordset($1::text::jsonb) AS e(input_table text,input_id text) WHERE ${hiddenInputSql('e', '$2')}) AS hidden`,
    [JSON.stringify(inputs), sourceId], { jitOff: true }));
  if (row?.hidden !== false) return true;
  return opts.rawPages === true && quotesHiddenRows(engine, inputs.filter(input => input.input_table === 'pages').map(input => Number(input.input_id)), true);
}

/** True when the prompt of a `think` answer held text that other readers of `sourceId` don't get, so what is saved from it must not be open to them. */
export async function answerReadsHidden(engine: BrainEngine, answer: Pick<ThinkResult, 'taint_refs' | 'room_extra' | 'quotes_hidden'>, sourceId: string): Promise<boolean> {
  const extra = answer.room_extra ?? [];
  return answer.quotes_hidden === true || extra.some(ref => ref.table === 'calibration')
    || readsHiddenInput(engine, [...answer.taint_refs ?? [], ...extra.flatMap(ref => ref.table === 'pages' ? [ref] : [])], sourceId);
}
