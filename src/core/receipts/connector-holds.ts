/**
 * What a connector knows it has not brought in. A connector keeps the items that failed in its own cursor state, not among
 * the sync holds, and the page such an item belongs to still shows the text from before the failure.
 */
import { readConnectorCursorState } from '../connectors/item-holds-store.ts';
import type { ItemHoldRecord } from '../connectors/item-holds.ts';
import type { BrainEngine } from '../engine.ts';
import { readHeldSlugReachSql, UNBOUND_HOLD_PATH, type SourceReceiptRow, type SyncHoldRecordRow } from '../engine-sql/revision-receipt.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';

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

/** The source's failing and held connector items; one that no page can be ruled out for when the connector's state cannot be read here. */
export async function readConnectorHolds(engine: BrainEngine, source: SourceReceiptRow): Promise<SyncHoldRecordRow[]> {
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
