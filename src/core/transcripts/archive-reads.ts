/** archive-reads.ts — what the last run that read each reader found (transcripts.archive.last_read.<source>). */

import type { Action } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import type { ArchiveRunResult } from './archive.ts';
import { thisMachine } from './archive-day-pages.ts';
import { SESSIONS_UNLISTED } from './openclaw-gateway.ts';

/** What the last run that read each reader found, per source: status and doctor report it without reading again. */
export const LAST_READ_PREFIX = 'transcripts.archive.last_read.';

/** One reader as the last run that read it found it: the newest message any run saw, and the last run's error until a later read succeeds. */
export interface ArchiveReadRecord {
  harness: string;
  at?: string;
  mode?: 'run' | 'backfill';
  conversations?: number;
  newest?: string;
  error?: { at: string; code: string; message: string; fix?: Action };
  /** By machine (thisMachine), when a run last archived everything this reader has for it: what was said before then needs no second look. */
  clean_at?: Record<string, string>;
}

export async function readArchiveReads(engine: BrainEngine, sourceId: string): Promise<Record<string, ArchiveReadRecord>> {
  const raw = await engine.getConfig(`${LAST_READ_PREFIX}${sourceId}`);
  try {
    const doc = raw ? JSON.parse(raw) as unknown : null;
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as Record<string, ArchiveReadRecord> : {};
  } catch {
    return {};
  }
}

/** Notes that this run archived everything the OpenClaw Gateway has for it. OpenClaw lists only the newest messages of a session, so a later run asks only about what was said since. A backfill reads other days, and a write that waits to be published is not archived yet, so neither says so. */
export async function recordCleanRead(engine: BrainEngine, result: ArchiveRunResult, now: Date): Promise<void> {
  if (result.mode !== 'run' || result.stopped_at_deadline || result.info.includes(SESSIONS_UNLISTED) || result.errors.some(e => e.harness === 'openclaw' || e.harness === '*') || result.days.some(d => d.harness === 'openclaw' && (d.status === 'held' || d.status === 'accepted'))) return;
  const record = await readArchiveReads(engine, result.source_id);
  const read = record['openclaw-gateway'];
  if (read?.at !== now.toISOString()) return;
  await engine.setConfig(LAST_READ_PREFIX + result.source_id, JSON.stringify({ ...record, 'openclaw-gateway': { ...read, clean_at: { ...read.clean_at, [thisMachine()]: read.at } } }));
}
