/**
 * What gbrain knows it has not brought in. A connector keeps the items that failed in its own cursor state, and the
 * chat-history connectors and the conversation archive keep theirs in the config table, not among the sync holds. The page
 * such an item belongs to still shows the text from before the failure.
 */
import { readConnectorCursorState } from '../connectors/item-holds-store.ts';
import type { ItemHoldRecord } from '../connectors/item-holds.ts';
import type { BrainEngine } from '../engine.ts';
import { readConversationLedgersSql, readConversationPagesSql, readHeldSlugReachSql, UNBOUND_HOLD_PATH, type SourceReceiptRow, type SyncHoldRecordRow } from '../engine-sql/revision-receipt.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';
import { transcriptFullId } from '../transcripts/types.ts';

const hold = (reason_code: string, slug: string | null, reach?: { slugs: string[]; page_ids: string[] }): SyncHoldRecordRow => ({
  path: slug ? `${slug}.md` : UNBOUND_HOLD_PATH,
  other_paths: [],
  slug,
  page_ids: reach?.page_ids ?? [],
  match_name: 'always',
  reached_slugs: reach?.slugs ?? [],
  unidentified: slug === null,
  kind: 'held',
  reason_code,
  recoverable: true,
});

/** The source's failing and held connector items and conversations; one that no page can be ruled out for when a record of them cannot be read here. */
export async function readConnectorHolds(engine: BrainEngine, source: SourceReceiptRow): Promise<SyncHoldRecordRow[]> {
  return (await Promise.all([readItemHolds(engine, source), readConversationHolds(engine, source.id)])).flat();
}

const record = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // silent-read-ok: the caller reports the ledger as unreadable.
    return null;
  }
};

/**
 * Conversations a chat-history sync or the conversation archive could not save. Their pages are found by what the import
 * recorded in them. One with no page was never saved, so it counts against the whole source and not against another page.
 */
async function readConversationHolds(engine: BrainEngine, sourceId: string): Promise<SyncHoldRecordRow[]> {
  const ledgers = await readConversationLedgersSql(engine, sourceId);
  const missing: Array<{ code: string; slug: string | null; session?: string; hash?: string; stem?: string }> = [];
  for (const text of ledgers.connector) {
    const failed = record(text);
    if (!failed) return [hold('connector_state_unreadable', null)];
    for (const [id, entry] of Object.entries(failed)) {
      const code = (entry as { code?: unknown } | null)?.code;
      missing.push({ code: typeof code === 'string' && code ? code : 'conversation_not_saved', slug: null, session: id, hash: transcriptFullId(id) });
    }
  }
  for (const { key, value } of ledgers.archive) {
    const day = record(value);
    const [harness, hash, date] = key.split('.');
    if (!day || !harness || !hash || !date) return [hold('archive_state_unreadable', null)];
    const held = (day.held ?? day.unsaved) as { code?: unknown } | null | undefined;
    if (!held) continue;
    missing.push({
      code: typeof held.code === 'string' && held.code ? held.code : 'conversation_not_saved',
      slug: typeof day.slug === 'string' && day.slug ? day.slug : null,
      stem: `${harness}-${hash}-d${date.replaceAll('-', '')}`,
    });
  }
  if (missing.length === 0) return [];
  const named = <K extends 'session' | 'hash' | 'stem' | 'slug'>(key: K) => [...new Set(missing.flatMap((m) => m[key] ?? []))];
  const [pages, reach] = await Promise.all([
    readConversationPagesSql(engine, sourceId, { sessions: named('session'), hashes: named('hash'), stems: named('stem') }),
    readHeldSlugReachSql(engine, sourceId, named('slug')),
  ]);
  const by = { session: Map.groupBy(pages, (p) => p.session), hash: Map.groupBy(pages, (p) => p.hash), stem: Map.groupBy(pages, (p) => p.stem) };
  return missing.map((m) => {
    const own = [...(by.session.get(m.session ?? '') ?? []), ...(by.hash.get(m.hash ?? '') ?? []), ...(by.stem.get(m.stem ?? '') ?? [])];
    const reached = m.slug ? reach.get(m.slug) : undefined;
    const slugs = [...own.map((p) => p.slug), ...(reached?.slugs ?? [])];
    return { ...hold(m.code, m.slug ?? slugs[0] ?? null, { slugs, page_ids: [...own.map((p) => p.page_id), ...(reached?.page_ids ?? [])] }), unidentified: false, ...(m.slug || own.length ? {} : { match_name: 'never' }) };
  });
}

/** The items that a source with a connector of its own keeps in that connector's state. */
async function readItemHolds(engine: BrainEngine, source: SourceReceiptRow): Promise<SyncHoldRecordRow[]> {
  const config = source.config ?? {};
  if (!isConnectorSourceKind(config.kind)) return [];
  let state: Record<string, unknown> | null;
  try {
    state = await readConnectorCursorState(engine, { id: source.id, incarnation: source.incarnation, local_path: source.local_path, config });
  } catch {
    // silent-read-ok: the receipt says that the state could not be read.
    return [hold('connector_state_unreadable', null)];
  }
  // Not even a source that never finished a sync is excused: a sync that brought in only part of its items leaves no finish time.
  if (state === null) return [hold('connector_state_not_found', null)];
  const items = Object.values((state.item_holds as { items?: Record<string, ItemHoldRecord> } | undefined)?.items ?? {});
  const reach = await readHeldSlugReachSql(engine, source.id, [...new Set(items.flatMap(({ slug }) => slug ?? []))]);
  return items.map(({ code, slug }) => hold(code, slug, slug ? reach.get(slug) : undefined));
}
