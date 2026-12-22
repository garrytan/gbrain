/**
 * The facts backstop over a segmented page (wave-b spec 8.2 "Facts backstop", 8.3; PR 4 lane 4b): new occurrences
 * only, in MAX_TURN_TEXT_CHARS windows cut at line starts, newest first, each window metered against the page's facts
 * cap (meterPaidCall, facts:<model>: every attempt reserved, the provider-reported cost booked) around its extraction.
 *
 * Per occurrence a page_segment_derivations row (kind facts_backstop) records the segment sha, a context hash (region,
 * model, window cap, observation date) and the windows extracted (ordinal, text sha, facts inserted). A window an
 * earlier run extracted under the same context is never extracted again: in the same occurrence (a partial run), or
 * verbatim in a retired one (a rewritten tail keeps its earlier windows), so an append pays for its new text plus the
 * one window it grew. Replaces planSegmentedExtraction's whole-body pass and its watermark for segmented pages; the
 * page_extraction_state receipt is cleared, a stopped occurrence's receipt lives on its row. The rows are written when a
 * window throws or the run aborts too, so the windows already extracted (their facts are written per window) are never
 * extracted again.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { loadPricingOverrides } from '../budget/budget-tracker.ts';
import { estimateFactsExtractionUsd, meterPaidCall, unpricedModelReceipt } from '../page-embedding-budget.ts';
import { setExtractionReceipt } from '../extraction-watermark.ts';
import { planSegmentDerivations, segmentDerivationContextHash, type SegmentDerivationInput, type SegmentDerivationRow } from '../page-body/derivations.ts';
import { readConversationOccurrences, readOccurrenceExtractableText } from '../page-body/segment-conversation.ts';
import { MAX_TURN_TEXT_CHARS, getFactsExtractionMaxTokens } from './extract.ts';

const KIND = 'facts_backstop';
/** Bump when the windowing or the row output changes shape: every occurrence is extracted again once. */
export const FACTS_BACKSTOP_DERIVATION_VERSION = 1;

interface WindowRecord { ordinal: number; sha: string; facts: number }

/** `windows`, and what a later run needs to tell added text from text read before (#13259). Rows written before it have only `windows`. */
interface OccurrenceRecord {
  windows?: WindowRecord[];
  /** The occurrence's whole extractable text: its length and SHA-256. */
  text?: { chars: number; sha: string };
  /** Text added since the page was first read, in order: what starts at `from` was on the page at `at`. Text before it counts as read before. */
  added?: Array<{ from: number; at: string }>;
  /** The retired occurrence this one grew from. */
  grew?: number;
  /** Occurrences without a row that the run did not reach and that may hold text read before. Any other one without a row came later. */
  left?: number[];
}

const recordOf = (row: SegmentDerivationRow | undefined) => (row?.output ?? {}) as OccurrenceRecord;
const records = (row: SegmentDerivationRow | undefined): WindowRecord[] => {
  const { windows } = recordOf(row);
  return Array.isArray(windows) ? windows : [];
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** Consecutive windows of at most \`cap\` characters covering \`text\`, cut after a newline when one falls in the window, never inside a surrogate pair. */
export function lineWindows(text: string, cap: number): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + cap);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start) end = newline + 1;
      else if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    }
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

type Addition = Required<Pick<OccurrenceRecord, 'text' | 'added'>> & Pick<OccurrenceRecord, 'grew'>;

/**
 * The new occurrences that hold only text added since the last run, on its own or after the whole text of a retired one
 * (#13259). None when the page may have been edited instead: a retired text no new occurrence starts with, or one no row
 * records.
 */
async function readAdditions(prior: readonly SegmentDerivationRow[], retired: readonly SegmentDerivationRow[], live: ReadonlySet<number>, at: string | null | undefined,
  read: (occurrenceId: number) => Promise<string>): Promise<Map<number, Addition>> {
  const found = new Map<number, Addition>();
  const rows = new Set(prior.map(row => row.occurrenceId)), left = new Set(prior.flatMap(row => recordOf(row).left ?? []));
  const followed = new Set(prior.map(row => recordOf(row).grew));
  let open = retired.filter(row => !followed.has(row.occurrenceId)).map(row => ({ id: row.occurrenceId, ...recordOf(row) }));
  if (!at || !prior.some(row => recordOf(row).left) || open.some(row => !row.text) || [...left].some(id => !live.has(id) && !rows.has(id))) return found;
  open.sort((a, b) => b.text!.chars - a.text!.chars);
  for (const occurrenceId of [...live].filter(id => !rows.has(id) && !left.has(id))) {
    const text = await read(occurrenceId);
    const from = open.find(({ text: was }) => was!.chars <= text.length && sha(text.slice(0, was!.chars)) === was!.sha);
    open = open.filter(row => row !== from);
    found.set(occurrenceId, { text: { chars: text.length, sha: sha(text) }, added: [...from?.added ?? [], { from: from?.text!.chars ?? 0, at }], ...(from ? { grew: from.id } : {}) });
  }
  return open.length ? new Map() : found;
}

export interface SegmentedWindowMeta {
  windowKey: string;
  occurrenceId: number;
  ordinal: number;
  windowSha256: string;
  /** When the window's text was added to the page; absent when some of it may have been read before. */
  addedAt?: string;
}

export interface SegmentedBackstopRun<R extends { inserted: number; skipped_reason?: unknown }> {
  engine: BrainEngine;
  page: { id: number; body_storage: 'segmented'; body_bytes?: number | null };
  model: string;
  /** Observation date the extractor is told (part of the context: a change re-extracts). */
  observation: string | null;
  /** When the page was last written; without it no text counts as added. */
  writtenAt?: string | null;
  signal?: AbortSignal;
  /** One window through the backstop pipeline. A result with \`skipped_reason\` stops the run; that window stays unextracted. */
  extract(text: string, meta: SegmentedWindowMeta): Promise<R>;
}

/**
 * The backstop's windows of every new or changed occurrence of a segmented page, newest first, until the cap refuses
 * or a window is skipped. Returns each window's pipeline result, in call order, and why the run stopped (null: done).
 */
export async function runSegmentedBackstop<R extends { inserted: number; skipped_reason?: unknown }>(run: SegmentedBackstopRun<R>):
  Promise<{ results: R[]; stop: 'cap_reached' | 'purge_sweep_pending' | 'skipped' | null }> {
  // PR 4 (Wave B incremental derivation, transcripts)
  const { engine, page } = run;
  const { body, occurrences } = await readConversationOccurrences(engine, page.id);
  const context = { model: run.model, cap: MAX_TURN_TEXT_CHARS, observation: run.observation };
  const live = occurrences.map(o => ({ occurrenceId: o.row.occurrenceId, sha256: o.row.sha256,
    contextHash: segmentDerivationContextHash(KIND, { entryState: { region: o.row.region }, page: context }) }));
  const prior = await engine.readSegmentDerivations(page.id, { kind: KIND });
  const plan = planSegmentDerivations(KIND, FACTS_BACKSTOP_DERIVATION_VERSION, live, prior);
  const priorRow = new Map(prior.map(row => [row.occurrenceId, row]));
  const extracted = new Set<string>();
  for (const row of [...plan.retired, ...prior]) {
    if (row.version === FACTS_BACKSTOP_DERIVATION_VERSION) for (const w of records(row)) extracted.add(`${hex(row.contextHash)}:${w.sha}`);
  }
  const maxTokens = await getFactsExtractionMaxTokens(engine);
  const pricingOverrides = plan.todo.length ? await loadPricingOverrides(engine) : undefined;
  const results: R[] = [];
  const touched: Array<{ segment: (typeof plan.todo)[number]; windows: string[]; done: Map<number, WindowRecord>; starts: number[]; record: OccurrenceRecord }> = [];
  let stop: 'cap_reached' | 'purge_sweep_pending' | 'skipped' | 'interrupted' | null = null;
  let unpricedModel: string | null = null;
  const byId = new Map(occurrences.map(occurrence => [occurrence.row.occurrenceId, occurrence]));
  const textOf = (occurrenceId: number) => readOccurrenceExtractableText(engine, body, byId.get(occurrenceId)!);
  const additions = await readAdditions(prior, plan.retired, new Set(byId.keys()), run.writtenAt, textOf);
  const rowOf = (segment: (typeof plan.todo)[number], state: 'done' | 'partial', output: OccurrenceRecord, receipt: unknown): SegmentDerivationInput => ({
    pageId: page.id, kind: KIND, occurrenceId: segment.occurrenceId, version: FACTS_BACKSTOP_DERIVATION_VERSION,
    segmentSha256: segment.sha256, contextHash: segment.contextHash, state, output: { left: [], ...output }, receipt });
  const rowsOf = (): SegmentDerivationInput[] => {
    const unreached = plan.todo.filter(segment => !touched.some(t => t.segment === segment) && !priorRow.has(segment.occurrenceId));
    const left = unreached.flatMap(({ occurrenceId }) => additions.has(occurrenceId) ? [] : [occurrenceId]);
    return [...touched.map(({ segment, windows, done, starts, record }, at) => {
      const kept = windows.flatMap((text, ordinal) => done.get(ordinal)?.sha === sha(text) ? [done.get(ordinal)!] : []);
      const finished = kept.length === windows.length;
      // A finished occurrence is read again only where it grows: its last window.
      const added = finished ? record.added?.filter((_, i, all) => (all[i + 1]?.from ?? Infinity) > (starts.at(-1) ?? 0)) : record.added;
      return rowOf(segment, finished ? 'done' : 'partial', { ...record, ...(added ? { added } : {}), windows: kept, left: at ? [] : left },
        unpricedModelReceipt(KIND, unpricedModel, stop, finished ? null : { windows_read: kept.length, windows_total: windows.length }));
    }), ...unreached.flatMap(segment => {
      const addition = additions.get(segment.occurrenceId);
      return addition ? [rowOf(segment, 'partial', { windows: [], ...addition }, null)] : [];
    }), ...prior.filter(row => byId.has(row.occurrenceId) && recordOf(row).left?.length && !touched.some(t => t.segment.occurrenceId === row.occurrenceId))
      .map(row => ({ ...row, output: { ...recordOf(row), left: [] } }))];
  };
  const todo = new Map(plan.todo.map(segment => [segment.occurrenceId, segment]));
  try {
    for (const occurrence of [...occurrences].reverse()) {
      const segment = todo.get(occurrence.row.occurrenceId);
      if (!segment || stop) continue;
      const old = priorRow.get(segment.occurrenceId);
      const done = new Map((old && old.version === FACTS_BACKSTOP_DERIVATION_VERSION && hex(old.contextHash) === hex(segment.contextHash) ? records(old) : [])
        .map(w => [w.ordinal, w]));
      const text = await textOf(segment.occurrenceId);
      const windows = lineWindows(text, MAX_TURN_TEXT_CHARS);
      const starts = windows.map((_, ordinal) => windows.slice(0, ordinal).reduce((n, w) => n + w.length, 0));
      const { added, grew } = old ? recordOf(old) : additions.get(segment.occurrenceId) ?? {};
      touched.push({ segment, windows, done, starts, record: { text: { chars: text.length, sha: sha(text) }, ...(added ? { added } : {}), ...(grew ? { grew } : {}) } });
      for (let ordinal = windows.length - 1; ordinal >= 0; ordinal--) {
        const text = windows[ordinal]!;
        const key = sha(text);
        if (done.get(ordinal)?.sha === key) continue;
        if (extracted.has(`${hex(segment.contextHash)}:${key}`) || !text.trim()) { done.set(ordinal, { ordinal, sha: key, facts: 0 }); continue; }
        if (run.signal?.aborted) { stop = 'skipped'; break; }
        const windowMeta: SegmentedWindowMeta = {
          windowKey: `${hex(segment.contextHash).slice(0, 16)}:${ordinal}:${key.slice(0, 16)}`,
          occurrenceId: segment.occurrenceId,
          ordinal,
          windowSha256: key,
          addedAt: added?.findLast(addition => addition.from <= starts[ordinal]!)?.at,
        };
        const metered = await meterPaidCall(engine, page, `facts:${run.model}`, estimateFactsExtractionUsd(run.model, text.length, maxTokens, pricingOverrides),
          () => run.extract(text, windowMeta), { pricingOverrides });
        unpricedModel = metered.unpricedModel ?? unpricedModel;
        if ('refused' in metered) { stop = metered.refused.reason === 'purge_sweep_pending' ? 'purge_sweep_pending' : 'cap_reached'; break; }
        const result = metered.value;
        results.push(result);
        if (result.skipped_reason || run.signal?.aborted) { stop = 'skipped'; break; }
        done.set(ordinal, { ordinal, sha: key, facts: result.inserted });
        extracted.add(`${hex(segment.contextHash)}:${key}`);
      }
    }
  } catch (error) {
    stop = 'interrupted';
    if (touched.length) await engine.upsertSegmentDerivations(rowsOf()).catch(() => {});
    throw error;
  }
  const rows = rowsOf();
  if (rows.length) await engine.upsertSegmentDerivations(rows);
  await engine.retireSegmentDerivations(page.id, live.map(segment => segment.occurrenceId), { kind: KIND });
  await setExtractionReceipt(engine, page.id, KIND, null);
  return { results, stop };
}
