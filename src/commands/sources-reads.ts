/**
 * The source reads the `gbrain sources` subcommands share: the source row, its live page count and the Google
 * duplicate-account check. PGLite and Postgres send master's statements byte for byte; the Rust engine, which has no
 * SQL, answers through the typed reads (getSource, countSourcePages, listAllSources).
 */
import type { BrainEngine } from '../core/engine.ts';
import { lacksRawSql } from '../core/engine-capabilities.ts';
import { DEFAULT_CALENDAR_ID } from '../core/google/types.ts';

export interface SourceRow {
  id: string;
  name: string;
  local_path: string | null;
  last_commit: string | null;
  last_sync_at: Date | null;
  config: Record<string, unknown> | string;
  created_at: Date;
}

export async function fetchSource(engine: BrainEngine, id: string): Promise<SourceRow | null> {
  if (lacksRawSql(engine)) {
    // The Rust engine has no SQL: getSource also returns the retrieval and trust columns; only these seven reach the
    // subcommands' output.
    const row = await engine.getSource(id);
    if (!row) return null;
    const { name, local_path, last_commit, last_sync_at, config, created_at } = row;
    return { id: row.id, name, local_path, last_commit, last_sync_at, config, created_at };
  }
  const rows = await engine.executeRaw<SourceRow>(
    `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at
       FROM sources WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function countPages(engine: BrainEngine, sourceId: string): Promise<number> {
  if (lacksRawSql(engine)) return engine.countSourcePages(sourceId);
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`,
    [sourceId],
  );
  return rows[0]?.n ?? 0;
}

/**
 * The active source that already syncs `account` for an overlapping slice of `services` (and `overlap`, the shared
 * services in order), or null. Two calendar sources pointing at DIFFERENT calendars never collide — one calendar per
 * source is how secondary calendars are ingested. PGLite and Postgres send master's statement; the Rust engine, which
 * has no SQL, reads the same active rows through the typed listAllSources.
 */
export async function findDuplicateGoogleSource(
  engine: BrainEngine,
  account: string,
  services: readonly string[],
  calendarId: string,
): Promise<{ id: string; overlap: string } | null> {
  const rows: Array<{ id: string; config: unknown }> = lacksRawSql(engine)
    ? await engine.listAllSources()
    : await engine.executeRaw<{ id: string; config: unknown }>(`SELECT id, config FROM sources WHERE archived IS NOT TRUE`, []);
  for (const row of rows) {
    const c = typeof row.config === 'string' ? (JSON.parse(row.config) as Record<string, unknown>) : ((row.config ?? {}) as Record<string, unknown>);
    if (c.kind !== 'google' || c.g_account !== account) continue;
    const existingServices =
      typeof c.g_services === 'string'
        ? c.g_services.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : ['gmail', 'calendar', 'contacts'];
    let overlap = services.filter((s) => existingServices.includes(s));
    const existingCal =
      typeof c.g_calendar_id === 'string' && c.g_calendar_id.trim() ? c.g_calendar_id.trim() : DEFAULT_CALENDAR_ID;
    if (existingCal !== calendarId) overlap = overlap.filter((s) => s !== 'calendar');
    if (overlap.length === 0) continue;
    return { id: row.id, overlap: overlap.join(', ') };
  }
  return null;
}
