/** The source a message app's pages go into: no folder, one per app, read only by the owner until he grants it to someone. */
import type { BrainEngine } from '../engine.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { assertTopologyCommitted } from '../persistence/managed-sources.ts';
import { runManagedSourceLifecycle } from '../persistence/source-lifecycle.ts';
import type { MessageApp } from './types.ts';

const NAMES: Record<MessageApp, string> = { whatsapp: 'WhatsApp', signal: 'Signal', imessage: 'iMessage' };
export const messageAppName = (app: MessageApp): string => NAMES[app];

/**
 * Returns the ID of the app's source, adding it the first time. When the owner already uses the app's name for a source
 * of something else, the messages go into `<app>-messages` and that source is left alone.
 */
export async function ensureMessageSource(engine: BrainEngine, app: MessageApp): Promise<string> {
  const [mine] = await engine.executeRaw<{ id: string; archived: boolean }>("SELECT id, archived FROM sources WHERE config->>'kind'=$1 ORDER BY created_at, id LIMIT 1", [app]);
  if (mine?.archived) {
    throw new Error(`The source "${mine.id}" with your ${NAMES[app]} messages is archived, so new ones wait. Restore it: gbrain sources restore ${mine.id}`);
  }
  if (mine) return mine.id;
  const id = await engine.getSource(app) ? `${app}-messages` : app;
  const config = { kind: app, federated: false };
  if (await managedPersistenceEnabled(engine)) {
    assertTopologyCommitted(await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: id, name: NAMES[app], config }));
    return id;
  }
  await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, NULL, $3::text::jsonb) ON CONFLICT (id) DO NOTHING',
    [id, NAMES[app], JSON.stringify(config)]);
  return id;
}
