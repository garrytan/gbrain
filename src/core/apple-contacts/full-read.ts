/**
 * How often an apple-contacts source reads every contact (apple-contacts-source.ts). Each run does, unless the last
 * complete read was slow: then the next one waits until reading takes no more of the Mac's time than a read of
 * READ_BUDGET_MS every 15 minutes would, at most a day.
 */
import type { BrainEngine } from '../engine.ts';
import { readConnectorCursorState, type ConnectorSourceRow } from '../connectors/item-holds-store.ts';
import { APPLE_CONTACTS_DEFAULT_SYNC_INTERVAL_MIN, APPLE_CONTACTS_KIND } from './types.ts';

export interface FullRead { /** When it ended. */ at: string; ms: number }

export const READ_BUDGET_MS = 5_000;
const SHARE = (APPLE_CONTACTS_DEFAULT_SYNC_INTERVAL_MIN * 60_000) / READ_BUDGET_MS;
const DAY_MS = 86_400_000;

/** When the next read is due (epoch ms); 0 when any run may make it. */
export function nextReadAt(last: FullRead | undefined): number {
  return last && last.ms > READ_BUDGET_MS ? Date.parse(last.at) + Math.min(last.ms * SHARE, DAY_MS) : 0;
}

/** The last complete read of each apple-contacts source that has one. */
export async function readFullReads(engine: Pick<BrainEngine, 'executeRaw'>, sourceIds?: string[]): Promise<Array<FullRead & { source_id: string }>> {
  const sources = await engine.executeRaw<ConnectorSourceRow>(
    'SELECT id, incarnation::text AS incarnation, local_path, config FROM sources WHERE archived IS NOT TRUE AND config->>\'kind\'=$1 ORDER BY id', [APPLE_CONTACTS_KIND]);
  const found: Array<FullRead & { source_id: string }> = [];
  for (const source of sources) {
    if (sourceIds && !sourceIds.includes(source.id)) continue;
    const last = (await readConnectorCursorState(engine, source))?.full_read as FullRead | undefined;
    if (last && typeof last.ms === 'number') found.push({ source_id: source.id, at: last.at, ms: last.ms });
  }
  return found;
}
