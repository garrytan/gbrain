/**
 * Which brain sources still hold a Google account's synced data.
 *
 * `gbrain google disconnect` removes the account's tokens, but the pages its
 * linked sources imported (mail, calendar, contacts), their chunks, embeddings
 * and the facts drawn from them stay in the brain. This module finds those
 * sources so disconnect can say so and name the command that removes them.
 */
import type { BrainEngine } from '../engine.ts';

interface SourceRow {
  id: string;
  config: unknown;
}

function parseConfig(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
}

/** Ids of the non-archived Google sources bound to `account`, sorted. */
export async function linkedGoogleSourceIds(
  engine: Pick<BrainEngine, 'executeRaw'>,
  account: string,
): Promise<string[]> {
  const wanted = account.trim().toLowerCase();
  if (!wanted) return [];
  const rows = await engine.executeRaw<SourceRow>(
    `SELECT id, config FROM sources WHERE archived IS NOT TRUE`,
    [],
  );
  const ids: string[] = [];
  for (const row of rows) {
    const config = parseConfig(row.config);
    if (config.kind !== 'google') continue;
    const bound = typeof config.g_account === 'string' ? config.g_account.trim().toLowerCase() : '';
    if (bound === wanted) ids.push(row.id);
  }
  return ids.sort();
}

/**
 * Best-effort lookup with the brain's own engine. `checked` is false when no
 * brain is configured or it could not be opened, so callers never report
 * "nothing retained" on a lookup that did not run.
 */
export async function findLinkedGoogleSources(account: string): Promise<{ checked: boolean; ids: string[] }> {
  try {
    const { loadConfig, toEngineConfig } = await import('../config.ts');
    const cfg = loadConfig();
    if (!cfg) return { checked: false, ids: [] };
    const { createEngine } = await import('../engine-factory.ts');
    const engineConfig = toEngineConfig(cfg);
    const engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    try {
      return { checked: true, ids: await linkedGoogleSourceIds(engine, account) };
    } finally {
      await engine.disconnect();
    }
  } catch {
    return { checked: false, ids: [] };
  }
}

/** The command that removes one linked source and everything it imported. */
export function removeSourceCommand(id: string): string {
  return `gbrain sources remove ${id} --confirm-destructive`;
}

/** Human lines for a disconnect that left synced data behind (empty when none). */
export function retainedDataLines(account: string, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  const which = ids.length === 1 ? `Source ${ids[0]} still holds` : `Sources ${ids.join(', ')} still hold`;
  return [
    `${which} the mail, calendar and contact pages synced from ${account}, with their embeddings and extracted facts.`,
    'Disconnecting stops syncing; it does not delete them. To delete them too:',
    ...ids.map((id) => `  ${removeSourceCommand(id)}`),
  ];
}
