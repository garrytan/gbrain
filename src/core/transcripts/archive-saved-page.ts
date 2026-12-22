/**
 * How a day reads depends on its whole conversation, so a day is only written again from what its tool still has if that
 * reads at least as the saved page does.
 */
import type { BrainEngine } from '../engine.ts';
import type { ArchiveLedgerEntry, ArchiveScanEntry } from './archive.ts';
import { partsOf } from './archive-deleted.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { anchorTimestamp } from './render.ts';

const MARKER = /<REDACTED:[A-Za-z0-9_.-]+>/;
const ANCHOR = /^\*\*.*?\*\* \(\d{4}-\d\d-\d\d \d{1,2}:\d\d [AP]M\): /;

type DayMessages = ReadonlyArray<{ id: string; timestamp: string; text: string }>;

/** Whether the conversation still has every message these days of it were saved from. */
export const hasEveryMessage = (days: ArchiveLedgerEntry[], ids: Set<string>, dayIds: ArchiveScanEntry['dayIds']) =>
  days.every(day => (day.ids ? day.ids.every(id => ids.has(id)) : (dayIds?.[day.day]?.length ?? 0) >= (day.messages ?? 0)));

async function savedText(engine: BrainEngine, saved: ArchiveLedgerEntry): Promise<string> {
  const pages = await engine.executeRaw<{ id: number; slug: string; source_id: string; body_storage: BodyStorage; compiled_truth: string; timeline: string | null }>(
    'SELECT id, slug, source_id, body_storage, compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL', [saved.source_id, partsOf(saved)]);
  const texts: string[] = [];
  for (const page of pages) {
    if (!isSegmentedPage(page)) texts.push(page.compiled_truth, page.timeline ?? '');
    else {
      const blocks: string[] = [];
      for await (const block of bodyBlocks(engine, page)) blocks.push(block.text);
      texts.push(blocks.join(''));
    }
  }
  return texts.join('\n');
}

/** Whether `messages` (the day as it would be written now, each with its archiveMessageId) puts text into a saved message where the saved page has a marker. */
async function fillsMarkers(engine: BrainEngine, saved: ArchiveLedgerEntry, messages: DayMessages): Promise<boolean> {
  if (!saved.slug) return false;
  const body = await savedText(engine, saved);
  if (!MARKER.test(body)) return false;
  // The row of a write that was only accepted names messages the saved page may not have yet, so there the page's own anchors tell.
  const known = saved.hash && saved.ids ? new Set(saved.ids) : null;
  const savedAt = Map.groupBy(known ? [] : body.match(/\(\d{4}-\d\d-\d\d \d{1,2}:\d\d [AP]M\): /g) ?? [], anchor => anchor);
  const pieces = new Set(body.split('\n').flatMap(line => line.replace(ANCHOR, '').split(MARKER)).map(piece => piece.trim()));
  const anchors = new Map<string, number>();
  let last = messages.find(m => m.timestamp)?.timestamp ?? '';
  return messages.some(m => {
    last = m.timestamp || last;
    const anchor = `(${anchorTimestamp(last)}): `;
    const nth = (anchors.get(anchor) ?? 0) + 1;
    anchors.set(anchor, nth);
    if (known ? !known.has(m.id) : (savedAt.get(anchor)?.length ?? 0) < nth) return false;
    return neutralizeOutsideText(m.text).split('\n').some(line => line.split(MARKER).some(shown => !pieces.has(shown.trim()) && !body.includes(shown.trim())));
  });
}

/** Whether a day keeps its saved page. Other redaction rules may change a marker, unless the conversation lost messages: then it is not only the rules. */
export async function keepsSavedPage(engine: BrainEngine, saved: ArchiveLedgerEntry, messages: DayMessages, now: { entry: ArchiveScanEntry; ledger: Map<string, ArchiveLedgerEntry>; redaction: string }): Promise<boolean> {
  if (saved.redaction && saved.redaction !== now.redaction) {
    const days = [...now.ledger.values()].filter(day => day.harness === saved.harness && day.conversation_key_hash === saved.conversation_key_hash);
    if (hasEveryMessage(days, new Set(Object.values(now.entry.dayIds ?? {}).flat()), now.entry.dayIds)) return false;
  }
  return fillsMarkers(engine, saved, messages);
}
