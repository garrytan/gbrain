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

import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { loadCredential } from './credentials.ts';
import type { ConnectorCredential, ConnectorProviderName } from './types.ts';

/** One chat sign-in in config keys, locks and messages: `chatgpt`, or `chatgpt:work` for one with a name of its own. */
export type ConnectorRef = ConnectorProviderName | `${ConnectorProviderName}:${string}`;
export const connectorRef = (provider: ConnectorProviderName, account?: string): ConnectorRef => {
  const name = account?.trim().toLowerCase(); // as signInAccount saves it
  return name === undefined || name === 'default' ? provider : `${provider}:${name}`;
};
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

/** The job that syncs one sign-in. One with a name of its own has another job name: a worker that doesn't know such sign-ins leaves it alone instead of syncing the one without a name. */
export const syncJobOf = (ref: ConnectorRef): string => ref.includes(':') ? 'connector-sync-account' : 'connector-sync';

export const sourceIdKey = () => 'connectors.source_id';
export const syncFloorMinKey = () => 'connectors.sync_floor_min';
export const embedKickoffMinPagesKey = () => 'connectors.embed_kickoff_min_pages';
export const doctorStaleHoursKey = () => 'connectors.doctor_stale_hours';

/** One switch per service, for all its sign-ins; one with a name of its own joins once its owner named a source (`sourceOfSignIn`). */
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
 * Where the conversations under one name go: one choice for the whole brain, the source and an id of that choice. Every
 * computer has its own sign-in under the name, and each keeps a copy of the choice its owner named there. A copy that isn't
 * the brain's choice any more counts for nothing, so after a move no other computer goes on writing into the source that was left.
 */
const choiceKey = (ref: ConnectorRef) => `connectors.${ref}.last_source`;
const confirmedKey = (ref: ConnectorRef, signIn: string) => `connectors.${ref}.source_id.${signIn}`;
const sourceOfChoice = (choice: string) => choice.split(' ')[0]!;

/** Which saved sign-in this is: another one under the same name, also the same account signed in again, has another mark. */
export const signInMark = (cred: ConnectorCredential): string => `${cred.savedAt}.${cred.grantGeneration ?? 0}`;
/** The mark of what is saved under that name now, or null. */
function savedMark(ref: ConnectorRef): string | null {
  const [provider, account] = ref.split(/:(.*)/s) as [ConnectorProviderName, string | undefined], cred = loadCredential(provider, undefined, account);
  return cred && signInMark(cred);
}

/** The source of a sign-in, and for one with a name of its own the sign-in that source was named for. */
export interface ChosenSource { sourceId: string; signIn?: string }
/**
 * Where a sign-in's conversations go when the command names no source. Null for one with a name of its own whose owner
 * hasn't named a source since it was saved: nobody but the owner knows who may read that account, so nothing of it is
 * brought in. Whoever syncs gives `signIn` along, and the sync refuses when it finds another one saved.
 */
export async function chosenSource(engine: BrainEngine, ref: ConnectorRef): Promise<ChosenSource | null> {
  if (!ref.includes(':')) return { sourceId: (await engine.getConfig(sourceIdKey())) || 'default' };
  const signIn = savedMark(ref), confirmed = signIn && await engine.getConfig(confirmedKey(ref, signIn));
  return signIn && confirmed && confirmed === await engine.getConfig(choiceKey(ref)) ? { sourceId: sourceOfChoice(confirmed), signIn } : null;
}
/** Where the conversations under that name go on this brain now, whichever computer its owner named it on. Only said, never used. */
export async function sourceOfName(engine: BrainEngine, ref: ConnectorRef): Promise<string | null> {
  const choice = ref.includes(':') ? await engine.getConfig(choiceKey(ref)) : null;
  return choice ? sourceOfChoice(choice) : null;
}
export async function sourceOfSignIn(engine: BrainEngine, ref: ConnectorRef): Promise<string | null> {
  return (await chosenSource(engine, ref))?.sourceId ?? null;
}
/**
 * Keeps the source its owner named, for the sign-in that is saved now. Another one than before is a new choice, which every
 * other computer waits for its owner to name there too: true then. A name that no source has is not kept.
 */
export async function chooseSourceOfSignIn(engine: BrainEngine, ref: ConnectorRef, sourceId: string): Promise<boolean> {
  const signIn = ref.includes(':') ? savedMark(ref) : null;
  if (signIn === null || !(await engine.executeRaw('SELECT 1 FROM sources WHERE id=$1', [sourceId])).length) return false;
  const before = await engine.getConfig(choiceKey(ref)), moved = !!before && sourceOfChoice(before) !== sourceId;
  const choice = before && !moved ? before : `${sourceId} ${randomUUID()}`;
  // The progress in that source can be another account's, so what this sign-in brings in there first is its whole list.
  if (await engine.getConfig(confirmedKey(ref, signIn)) !== choice) await engine.setConfig(connectorSourceKey(ref, sourceId, 'watermark_iso'), '');
  if (choice !== before) await engine.setConfig(choiceKey(ref), choice);
  await engine.setConfig(confirmedKey(ref, signIn), choice);
  return moved;
}
/** Said where a sync leaves out a sign-in whose source isn't chosen yet. */
export const sourceNotChosen = (ref: ConnectorRef): string => `its source isn't chosen yet. Name it once, and every later sync uses it: gbrain connectors sync ${connectorRefArgs(ref).join(' ')} --source <id>`;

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
