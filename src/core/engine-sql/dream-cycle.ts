/**
 * Dream-cycle statements: the retriage pre-cancel job status re-check and the config map the dream breaker and the
 * write deferrals share. Each function runs the statement its caller runs through `executeRaw` on master, with the
 * same text and parameters (commands/dream-retriage.ts, cycle/dream-breaker.ts, cycle/dream-write-deferral.ts), on
 * the engine's own `executeRaw`; only its home moved. SQL once for both engines, so a store that is not SQL serves
 * the same members.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';

export type { EngineRawRead } from './cli-reads-ops.ts';

export async function readDreamJobStatus(raw: EngineRawRead, id: number): Promise<{ status: string } | null> {
  const [row] = await raw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [id]);
  return row ?? null;
}

export async function ensureDreamMapConfigRow(raw: EngineRawRead, key: string): Promise<void> {
  await raw("INSERT INTO config (key, value) VALUES ($1, '{}') ON CONFLICT (key) DO NOTHING", [key]);
}

export interface DreamMapConfigRow { value: string; now: string }

export async function lockDreamMapConfigRow(raw: EngineRawRead, key: string): Promise<DreamMapConfigRow | null> {
  const [row] = await raw<DreamMapConfigRow>(
    `SELECT value, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now FROM config WHERE key=$1 FOR UPDATE`,
    [key]);
  return row ?? null;
}

export async function writeDreamMapConfigRow(raw: EngineRawRead, key: string, value: string): Promise<void> {
  await raw('UPDATE config SET value=$2 WHERE key=$1', [key, value]);
}
