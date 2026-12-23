import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

type Executor = Pick<BrainEngine, 'executeRaw'>;

/** Milliseconds until a queued capture is due again: a delayed retry, or one whose earlier process died and still holds its lock. Null when there is none. */
export async function captureRetryDelayMs(engine: Executor, stallGraceMs: number): Promise<number | null> {
  const [row] = await engine.executeRaw<{ ms: number | null }>(
    `SELECT (EXTRACT(EPOCH FROM min(CASE WHEN status = 'delayed' THEN delay_until ELSE lock_until + $1::float8 * interval '1 millisecond' END) - now()) * 1000)::float AS ms
       FROM minion_jobs WHERE name = 'ingest_capture' AND queue = 'default' AND status IN ('delayed', 'active')`, [stallGraceMs]);
  return row?.ms == null ? null : Math.max(0, Number(row.ms));
}

export async function captureAcceptedAt(engine: Executor, jobId: number): Promise<number | null> {
  const [row] = await engine.executeRaw<{ ms: number | null }>('SELECT (EXTRACT(EPOCH FROM created_at) * 1000)::float AS ms FROM minion_jobs WHERE id = $1', [jobId]);
  return row?.ms == null ? null : Number(row.ms);
}

const forPage = (jobId: number, sourceId: string, slug: string) =>
  sqlFragment`o.name = 'ingest_capture' AND o.id <> ${jobId} AND COALESCE(o.data->>'sourceId', 'default') = ${sourceId} AND lower(o.data->>'slug') = lower(${slug})`;

/** How long until the captures accepted before this one for the same page are due, or null when they are all done. */
export async function earlierCaptureDueMs(engine: Executor, jobId: number, sourceId: string, slug: string, stallGraceMs: number): Promise<number | null> {
  const { text, params } = renderFragment(sqlFragment`
    SELECT (EXTRACT(EPOCH FROM max(CASE o.status WHEN 'delayed' THEN o.delay_until WHEN 'active' THEN o.lock_until + ${stallGraceMs}::float8 * interval '1 millisecond' ELSE now() END) - now()) * 1000)::float AS ms
      FROM minion_jobs o WHERE ${forPage(jobId, sourceId, slug)} AND o.id < ${jobId} AND o.status IN ('waiting', 'delayed', 'active')`);
  const [row] = await engine.executeRaw<{ ms: number | null }>(text, params);
  return row?.ms == null ? null : Math.max(0, Number(row.ms));
}

/** Whether the page was changed after this capture was accepted by anything but another capture that wrote it. */
export async function pageChangedSinceCapture(engine: Executor, jobId: number, sourceId: string, slug: string): Promise<boolean> {
  const { text, params } = renderFragment(sqlFragment`
    SELECT 1 FROM pages p JOIN minion_jobs j ON j.id = ${jobId}
     WHERE p.source_id = ${sourceId} AND p.slug = ${slug} AND p.deleted_at IS NULL AND p.updated_at > j.created_at
       AND NOT EXISTS (SELECT 1 FROM minion_jobs o WHERE ${forPage(jobId, sourceId, slug)} AND o.status = 'completed'
         AND o.result->>'slug' = p.slug AND o.result->>'status' = 'imported' AND o.started_at <= p.updated_at AND o.finished_at >= p.updated_at)`);
  return (await engine.executeRaw(text, params)).length > 0;
}

/** The first of `base`, `base-2`, `base-3`… that no page has, deleted ones included. */
export async function freeSlug(engine: Executor, sourceId: string, base: string): Promise<string> {
  const taken = new Set((await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND starts_with(slug, $2)', [sourceId, base])).map(r => r.slug));
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(slug)) return slug;
  }
}

export async function saveCaptureAs(engine: Executor, jobId: number, slug: string): Promise<void> {
  await engine.executeRaw(`UPDATE minion_jobs SET data = data || jsonb_build_object('saved_as', $2::text) WHERE id = $1`, [jobId, slug]);
}
