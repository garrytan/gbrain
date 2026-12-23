/** The source a message app's pages go into: no folder, one per app, read only by the owner until he grants it to someone. */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../ops/contract.ts';
import { isValidTimeZone } from '../cycle/cycle-date.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { assertTopologyCommitted } from '../persistence/managed-sources.ts';
import { runManagedSourceLifecycle } from '../persistence/source-lifecycle.ts';
import { brainPageWriter, type PageWriter } from './save.ts';
import { MESSAGES_BRAIN_KEY, type MessageApp } from './types.ts';

const NAMES: Record<MessageApp, string> = { whatsapp: 'WhatsApp', signal: 'Signal', imessage: 'iMessage' };
export const messageAppName = (app: MessageApp): string => NAMES[app];

/** A source as it is now; one removed and added again under the same ID has another incarnation. */
export interface MessageSource { id: string; incarnation: string }
type SourceRow = MessageSource & { archived: boolean; config: Record<string, unknown> | string | null };

const configOf = (row: SourceRow): Record<string, unknown> => (typeof row.config === 'string' ? JSON.parse(row.config) : row.config ?? {});

/**
 * Returns the app's own source, adding it the first time. `messages_app` marks it. A source of any other use, also one
 * another connector fills and rebuilds, is never taken: the next free name is used.
 */
export async function ensureMessageSource(engine: BrainEngine, app: MessageApp): Promise<MessageSource> {
  const mine = async () => (await engine.executeRaw<SourceRow>("SELECT id, incarnation::text AS incarnation, archived, config FROM sources WHERE config->>'messages_app'=$1 AND config->>'kind' IS NULL ORDER BY created_at, id LIMIT 1", [app]))[0];
  const known = await mine();
  if (known?.archived) {
    throw new Error(`The source "${known.id}" with your ${NAMES[app]} messages is archived, so new ones wait. Restore it: gbrain sources restore ${known.id}`);
  }
  if (known) return { id: known.id, incarnation: known.incarnation };
  const config = { messages_app: app, federated: false };
  for (let n = 1; ; n++) {
    const id = n === 1 ? app : n === 2 ? `${app}-messages` : `${app}-messages-${n - 1}`;
    const name = n === 1 ? NAMES[app] : n === 2 ? `${NAMES[app]} messages` : `${NAMES[app]} messages ${n - 1}`;
    if ((await engine.executeRaw('SELECT 1 FROM sources WHERE id=$1 OR name=$2', [id, name])).length) continue;
    if (await managedPersistenceEnabled(engine)) {
      assertTopologyCommitted(await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: id, name, config }));
    } else {
      await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, NULL, $3::text::jsonb) ON CONFLICT DO NOTHING',
        [id, name, JSON.stringify(config)]);
    }
    // Somebody may have taken the name in the meantime; only a source that carries the mark is ours.
    const added = await mine();
    if (added) return { id: added.id, incarnation: added.incarnation };
  }
}

/**
 * The config key that names the source an app's new pages go into. Unset: a source of its own (`ensureMessageSource`).
 * The first use writes the source's incarnation behind the ID (`archive@<incarnation>`): if it is removed and another one
 * takes the ID, messages wait until the owner sets the key again.
 */
export const messageSourceKey = (app: MessageApp): string => `messages.${app}.source`;

export async function targetSource(engine: BrainEngine, app: MessageApp): Promise<MessageSource> {
  const key = messageSourceKey(app);
  const setting = (await engine.executeRaw<{ value: string }>('SELECT value FROM config WHERE key=$1', [key]))[0]?.value;
  if (!setting?.trim()) return ensureMessageSource(engine, app);
  const [chosen, bound] = setting.trim().split('@') as [string, string | undefined];
  const [source] = await engine.executeRaw<SourceRow>('SELECT id, incarnation::text AS incarnation, archived, config FROM sources WHERE id=$1', [chosen]);
  if (!source || source.archived) throw new Error(`${key} names "${chosen}", which is not a source in use, so new ${NAMES[app]} messages wait.`);
  if (bound !== undefined && bound !== source.incarnation) {
    throw new Error(`The source "${chosen}" was removed and another one has its name now, so new ${NAMES[app]} messages wait. To save them there: gbrain config set ${key} ${chosen}`);
  }
  if (isConnectorSourceKind(configOf(source).kind)) throw new Error(`${key} names "${chosen}", which another connector fills and may rebuild, so new ${NAMES[app]} messages wait. Name another source.`);
  if (bound === undefined) {
    const [won] = await engine.executeRaw('UPDATE config SET value=$1 WHERE key=$2 AND value=$3 RETURNING key', [`${chosen}@${source.incarnation}`, key, setting]);
    // Somebody else has written the key since it was read, so what it says now counts.
    if (!won) return targetSource(engine, app);
  }
  return { id: source.id, incarnation: source.incarnation };
}

/** The brain's name for the chat apps' folder, made the first time. It moves along when the brain is copied to another database. */
export async function messagesBrain(engine: BrainEngine): Promise<string> {
  const saved = await engine.getConfig(MESSAGES_BRAIN_KEY);
  if (saved?.trim()) return saved.trim();
  await engine.insertConfigIfAbsent(MESSAGES_BRAIN_KEY, randomUUID());
  return (await engine.getConfig(MESSAGES_BRAIN_KEY))!.trim();
}

/** Where the brain keeps the time of each app's last good report (gap.ts). */
export function messageReports(engine: BrainEngine): { get(app: MessageApp): Promise<number | null>; set(app: MessageApp, at: number): Promise<void> } {
  const key = (app: MessageApp) => `messages.${app}.last_report`;
  return { get: async app => Date.parse(await engine.getConfig(key(app)) ?? '') || null, set: (app, at) => engine.setConfig(key(app), new Date(at).toISOString()) };
}

/** The config key for the groups an app saves: `joined`, the ones the owner has written in, or `all`. */
export const messageGroupsKey = (app: MessageApp): string => `messages.${app}.groups`;
/** WhatsApp groups are often large and only read, so they wait until the owner takes part. */
const GROUPS: Readonly<Record<MessageApp, 'joined' | 'all'>> = { whatsapp: 'joined', signal: 'all', imessage: 'all' };

/** Where an app's messages go now, which groups are among them, and the timezone its pages are split into days by. */
export async function messageWriter(engine: BrainEngine, config: GBrainConfig, app: MessageApp): Promise<{ writer: PageWriter; timezone: string; allGroups: boolean }> {
  const source = await targetSource(engine, app);
  const zone = (await engine.getConfig('brain.timezone'))?.trim();
  const logger = { info: () => {}, warn: console.error, error: console.error };
  const ctx: OperationContext = { engine, config, logger, dryRun: false, remote: false, sourceId: source.id };
  const groups = (await engine.getConfig(messageGroupsKey(app)))?.trim() || GROUPS[app];
  return { writer: brainPageWriter(ctx, source), allGroups: groups === 'all', timezone: zone && isValidTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' };
}
