/**
 * config-keys.ts — connector config-table keys + the pure staleness gate.
 *
 * All connector knobs live in the `config` table under the `connectors.` prefix
 * (registered in KNOWN_CONFIG_KEY_PREFIXES). No secrets here — credentials are
 * file-plane only. Sync progress (watermark, last sync, per-conversation
 * ledger) is keyed by (provider, source); see sync.ts for why it is NOT
 * op_checkpoint. The auth-error stamp stays per sign-in: it describes the
 * shared credential, not a source.
 */

import type { BrainEngine } from '../engine.ts';
import type { ConnectorProviderName } from './types.ts';

/** One chat sign-in in config keys, locks and messages: `chatgpt`, or `chatgpt:work` for one with a name of its own. */
export type ConnectorRef = ConnectorProviderName | `${ConnectorProviderName}:${string}`;
export const connectorRef = (provider: ConnectorProviderName, account?: string): ConnectorRef =>
  account === undefined || account === 'default' ? provider : `${provider}:${account}`;
/** How a command names that sign-in. */
export const connectorRefArgs = (ref: ConnectorRef): string[] => {
  const at = ref.indexOf(':');
  return at === -1 ? [ref] : [ref.slice(0, at), '--account', ref.slice(at + 1)];
};

/** Trailing gap-heal window behind the watermark, in days. */
export const DEFAULT_WINDOW_DAYS = 7;
/** Daily default cadence (OV#4): scheduled auto-sync floor, in minutes. */
export const DEFAULT_SYNC_FLOOR_MIN = 1440;
/** Doctor flags a stalled sync past this many hours (NOT the dispatch floor). */
export const DEFAULT_DOCTOR_STALE_HOURS = 72;
/** Kick off an embed backfill after a run imports at least this many pages. */
export const DEFAULT_EMBED_KICKOFF_MIN_PAGES = 25;

export const CONNECTORS_CONFIG_PREFIX = 'connectors.';

export const sourceIdKey = () => 'connectors.source_id';
export const syncFloorMinKey = () => 'connectors.sync_floor_min';
export const embedKickoffMinPagesKey = () => 'connectors.embed_kickoff_min_pages';
export const doctorStaleHoursKey = () => 'connectors.doctor_stale_hours';

/** One switch per service, for all its sign-ins; one with a name of its own joins with its first sync (`unattendedSource`). */
export const autoSyncKey = (p: ConnectorProviderName) => `connectors.${p}.auto_sync`;
export const authErrorAtKey = (p: ConnectorRef) => `connectors.${p}.auth_error_at`;

export type ConnectorSourceField = 'watermark_iso' | 'last_sync_at' | 'synced' | 'failed' | 'list_error';
/** Per-(provider, source) sync state. */
export const connectorSourceKey = (p: ConnectorRef, sourceId: string, field: ConnectorSourceField) =>
  `connectors.${p}.source.${sourceId}.${field}`;
export const lastSyncAtKey = (p: ConnectorRef, sourceId: string) => connectorSourceKey(p, sourceId, 'last_sync_at');
export const watermarkKey = (p: ConnectorRef, sourceId: string) => connectorSourceKey(p, sourceId, 'watermark_iso');
/** Why the last sync could not read the whole conversation list; empty once a listing completes. */
export const listErrorKey = (p: ConnectorRef, sourceId: string) => connectorSourceKey(p, sourceId, 'list_error');
/** Pre-per-source scalar; it can only have described the scheduled source. */
const legacyProviderKey = (p: ConnectorRef, field: 'watermark_iso' | 'last_sync_at') => `connectors.${p}.${field}`;

/**
 * Read a per-source watermark / last-sync stamp. A legacy per-provider value
 * is honored only for the scheduled source (`connectors.source_id`, default
 * 'default') and only until that source writes its own key.
 */
export async function readConnectorState(
  engine: BrainEngine, p: ConnectorRef, sourceId: string, field: 'watermark_iso' | 'last_sync_at',
): Promise<string | null> {
  const own = await engine.getConfig(connectorSourceKey(p, sourceId, field));
  if (own) return own;
  if (own !== null) return null;
  const scheduled = (await engine.getConfig(sourceIdKey())) || 'default';
  if (sourceId !== scheduled) return null;
  return (await engine.getConfig(legacyProviderKey(p, field))) || null;
}

/**
 * The source an unattended sync of this sign-in writes to. One with a name of its own goes on where its last sync went,
 * because the scheduled source can have other readers than this account's owner wants. Null: it was never synced, so its
 * owner hasn't chosen yet.
 */
export async function unattendedSource(engine: BrainEngine, ref: ConnectorRef): Promise<string | null> {
  if (!ref.includes(':')) return (await engine.getConfig(sourceIdKey())) || 'default';
  const start = connectorSourceKey(ref, '', 'last_sync_at').slice(0, -'.last_sync_at'.length);
  let last: { source: string; at: string } | null = null;
  for (const key of await engine.listConfigKeys(start)) {
    if (!key.endsWith('.last_sync_at')) continue;
    const at = await engine.getConfig(key), source = key.slice(start.length, -'.last_sync_at'.length);
    if (at && (!last || at > last.at)) last = { source, at };
  }
  return last?.source ?? null;
}
/** Said where an unattended sync leaves out a sign-in whose source isn't chosen yet. */
export const sourceNotChosen = (ref: ConnectorRef): string => `it has no source yet. Sync it once, and later syncs go to the same source: gbrain connectors sync ${connectorRefArgs(ref).join(' ')} --source <id>`;

/** Write a per-source stamp; the scheduled source retires the legacy scalar. */
export async function writeConnectorState(
  engine: BrainEngine, p: ConnectorRef, sourceId: string, field: 'watermark_iso' | 'last_sync_at', value: string,
): Promise<void> {
  await engine.setConfig(connectorSourceKey(p, sourceId, field), value);
  const scheduled = (await engine.getConfig(sourceIdKey())) || 'default';
  if (sourceId === scheduled && await engine.getConfig(legacyProviderKey(p, field))) {
    await engine.setConfig(legacyProviderKey(p, field), '');
  }
}

/** The canonical truthiness parser for `auto_sync`-style flags. */
export function isTruthy(v: string | null | undefined): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

/**
 * Pure staleness gate — never reads the clock (caller injects `nowMs`).
 * Returns true when a scheduled sync is due: no prior sync, or the last one is
 * older than `floorMin` minutes.
 */
export function isConnectorSyncStale(
  lastSyncAtIso: string | null | undefined,
  nowMs: number,
  floorMin: number,
): boolean {
  if (!lastSyncAtIso) return true;
  const last = Date.parse(lastSyncAtIso);
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= floorMin * 60_000;
}
