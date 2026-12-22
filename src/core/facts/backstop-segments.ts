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

/** `ids`: the facts the window wrote or found again; absent on a row written before they were recorded. */
interface WindowRecord { ordinal: number; sha: string; facts: number; ids?: number[] }

const records = (row: SegmentDerivationRow | undefined): WindowRecord[] => {
  const windows = (row?.output as { windows?: unknown } | null)?.windows;
  return Array.isArray(windows) ? windows as WindowRecord[] : [];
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

/** An edited connector page is read again whole when it takes at most this many extractions, else its first window and the newest ones. */
export const FULL_READ_WINDOW_LIMIT = 16;

export function fullReadWindows(body: string): { windows: string[]; skipped: number } {
  const all = lineWindows(body, MAX_TURN_TEXT_CHARS).filter(text => text.trim());
  const skipped = Math.max(0, all.length - FULL_READ_WINDOW_LIMIT);
  return { windows: skipped ? [all[0]!, ...all.slice(1 + skipped)] : all, skipped };
}

/** The facts of a segmented page that windows still on it, word for word, gave. */
export async function supportedSegmentFacts(engine: BrainEngine, pageId: number): Promise<number[]> {
  const { body, occurrences } = await readConversationOccurrences(engine, pageId);
  const ids = new Map<string, number[]>();
  for (const row of await engine.readSegmentDerivations(pageId, { kind: KIND })) for (const w of records(row)) if (w.ids) ids.set(w.sha, [...ids.get(w.sha) ?? [], ...w.ids]);
  const supported = new Set<number>();
  for (const occurrence of occurrences) {
    for (const text of lineWindows(await readOccurrenceExtractableText(engine, body, occurrence), MAX_TURN_TEXT_CHARS)) for (const id of ids.get(sha(text)) ?? []) supported.add(id);
  }
  return [...supported];
}

export interface SegmentedWindowMeta {
  windowKey: string;
  occurrenceId: number;
  ordinal: number;
  windowSha256: string;
}

export interface SegmentedBackstopRun<R extends { inserted: number; fact_ids?: number[]; skipped_reason?: unknown }> {
  engine: BrainEngine;
  page: { id: number; body_storage: 'segmented'; body_bytes?: number | null };
  model: string;
  /** Observation date the extractor is told (part of the context: a change re-extracts). */
  observation: string | null;
  signal?: AbortSignal;
  /** The page was edited and its facts retired but those of the windows that record them: the others are read again. */
  edited?: boolean;
  /** One window through the backstop pipeline. A result with \`skipped_reason\` stops the run; that window stays unextracted. */
  extract(text: string, meta: SegmentedWindowMeta): Promise<R>;
}

/**
 * The backstop's windows of every new or changed occurrence of a segmented page, newest first, until the cap refuses
 * or a window is skipped. Returns each window's pipeline result, in call order, and why the run stopped (null: done).
 */
export async function runSegmentedBackstop<R extends { inserted: number; fact_ids?: number[]; skipped_reason?: unknown }>(run: SegmentedBackstopRun<R>):
  Promise<{ results: R[]; stop: 'cap_reached' | 'purge_sweep_pending' | 'skipped' | null }> {
  // PR 4 (Wave B incremental derivation, transcripts)
  const { engine, page } = run;
  const { body, occurrences } = await readConversationOccurrences(engine, page.id);
  const context = { model: run.model, cap: MAX_TURN_TEXT_CHARS, observation: run.observation };
  const live = occurrences.map(o => ({ occurrenceId: o.row.occurrenceId, sha256: o.row.sha256,
    contextHash: segmentDerivationContextHash(KIND, { entryState: { region: o.row.region }, page: context }) }));
  const prior = (await engine.readSegmentDerivations(page.id, { kind: KIND })).filter(row => !run.edited || records(row).every(w => w.ids));
  const plan = planSegmentDerivations(KIND, FACTS_BACKSTOP_DERIVATION_VERSION, live, prior);
  const priorRow = new Map(prior.map(row => [row.occurrenceId, row]));
  const extracted = new Map<string, number[]>();
  for (const row of [...plan.retired, ...prior]) {
    if (row.version === FACTS_BACKSTOP_DERIVATION_VERSION) for (const w of records(row)) extracted.set(`${hex(row.contextHash)}:${w.sha}`, w.ids ?? []);
  }
  const maxTokens = await getFactsExtractionMaxTokens(engine);
  const pricingOverrides = plan.todo.length ? await loadPricingOverrides(engine) : undefined;
  const results: R[] = [];
  const touched: Array<{ segment: (typeof plan.todo)[number]; windows: string[]; done: Map<number, WindowRecord> }> = [];
  let stop: 'cap_reached' | 'purge_sweep_pending' | 'skipped' | 'interrupted' | null = null;
  let unpricedModel: string | null = null;
  const rowsOf = (): SegmentDerivationInput[] => touched.map(({ segment, windows, done }) => {
    const kept = windows.flatMap((text, ordinal) => done.get(ordinal)?.sha === sha(text) ? [done.get(ordinal)!] : []);
    const finished = kept.length === windows.length;
    return { pageId: page.id, kind: KIND, occurrenceId: segment.occurrenceId, version: FACTS_BACKSTOP_DERIVATION_VERSION,
      segmentSha256: segment.sha256, contextHash: segment.contextHash, state: finished ? 'done' : 'partial', output: { windows: kept },
      receipt: unpricedModelReceipt(KIND, unpricedModel, stop, finished ? null : { windows_read: kept.length, windows_total: windows.length }) };
  });
  const todo = new Map(plan.todo.map(segment => [segment.occurrenceId, segment]));
  try {
    for (const occurrence of [...occurrences].reverse()) {
      const segment = todo.get(occurrence.row.occurrenceId);
      if (!segment || stop) continue;
      const old = priorRow.get(segment.occurrenceId);
      const done = new Map((old && old.version === FACTS_BACKSTOP_DERIVATION_VERSION && hex(old.contextHash) === hex(segment.contextHash) ? records(old) : [])
        .map(w => [w.ordinal, w]));
      const windows = lineWindows(await readOccurrenceExtractableText(engine, body, occurrence), MAX_TURN_TEXT_CHARS);
      touched.push({ segment, windows, done });
      for (let ordinal = windows.length - 1; ordinal >= 0; ordinal--) {
        const text = windows[ordinal]!;
        const key = sha(text);
        if (done.get(ordinal)?.sha === key) continue;
        const known = text.trim() ? extracted.get(`${hex(segment.contextHash)}:${key}`) : [];
        if (known) { done.set(ordinal, { ordinal, sha: key, facts: 0, ids: known }); continue; }
        if (run.signal?.aborted) { stop = 'skipped'; break; }
        const windowMeta: SegmentedWindowMeta = {
          windowKey: `${hex(segment.contextHash).slice(0, 16)}:${ordinal}:${key.slice(0, 16)}`,
          occurrenceId: segment.occurrenceId,
          ordinal,
          windowSha256: key,
        };
        const metered = await meterPaidCall(engine, page, `facts:${run.model}`, estimateFactsExtractionUsd(run.model, text.length, maxTokens, pricingOverrides),
          () => run.extract(text, windowMeta), { pricingOverrides });
        unpricedModel = metered.unpricedModel ?? unpricedModel;
        if ('refused' in metered) { stop = metered.refused.reason === 'purge_sweep_pending' ? 'purge_sweep_pending' : 'cap_reached'; break; }
        const result = metered.value;
        results.push(result);
        if (result.skipped_reason || run.signal?.aborted) { stop = 'skipped'; break; }
        const ids = [...new Set(result.fact_ids ?? [])];
        done.set(ordinal, { ordinal, sha: key, facts: result.inserted, ids });
        extracted.set(`${hex(segment.contextHash)}:${key}`, ids);
      }
    }
  } catch (error) {
    stop = 'interrupted';
    if (touched.length) await engine.upsertSegmentDerivations(rowsOf()).catch(() => {});
    throw error;
  }
  if (touched.length) await engine.upsertSegmentDerivations(rowsOf());
  await engine.retireSegmentDerivations(page.id, live.map(segment => segment.occurrenceId), { kind: KIND });
  if (!run.edited || !stop) await setExtractionReceipt(engine, page.id, KIND, null);
  return { results, stop };
}
