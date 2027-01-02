/**
 * archive-maintenance.ts — the conversation archive's step in the maintenance pass (GST-2768 PR 3).
 *
 * Unattended upkeep (the serve's idle tick, gbrain maintain --unattended and its schedule) and the autopilot tick
 * call runArchiveMaintenance. A brain archived while personal that has become shared is re-scoped to its owner first,
 * even though the unset switch now resolves off. Otherwise it does nothing unless the archive resolves on
 * (archive-default.ts), runs at most once
 * per transcripts.archive.maintenance_floor_min, and holds the gbrain-transcript-archive lock so two runners never
 * archive at once (a repository write still takes the checkout's writer lock through gbrain git commit-push). One
 * pass archives the forward window (archive run) and then one bounded backfill run over older days
 * (transcripts.archive.backfill_days_per_run, newest first, embedding held as archive_backfill) until backfill has
 * nothing left. The backfill state then records how far complete passes reached (ArchiveBackfillState), and a pass whose
 * window starts later than that (the machine was off for longer than the window) runs the same backfill over the days
 * in between (#12354). The same backfill archives the older days where a Grok session's turns are missing
 * (daysMissingTurns): the first pass after an upgrade reads every Grok log for them, later ones when a run finds one. One pass is bounded by a count (the run window, transcripts.archive.run_window_days, and
 * backfill_days_per_run) and by time (ARCHIVE_MAINTENANCE_BUDGET_MS: no further reader or conversation starts after
 * it once one conversation has been written, so a slow reader still moves forward every pass).
 * On a managed brain each day page is a put_page write request through the write coordinator (submitPageMutation),
 * under the same local_cli identity as gbrain transcripts archive run; the wait for it counts against the budget, and a
 * write the coordinator accepted but has not published yet keeps the backfill open, as a held day does. Later runs leave that
 * day alone until the whole write has settled, and then add what the chat has gained since.
 *
 * Never throws: every outcome, an archive error included, is recorded in transcripts.archive.last_maintenance, which
 * the transcript_archive_freshness doctor check reads. No fact extraction, no Dream synthesis, and no embedding call
 * here: new days are embedded like any new page (unattended upkeep caps that at maintenance.embed_daily_usd; autopilot
 * and a managed brain's write coordinator embed new pages as they arrive), and backfilled days stay held.
 */

import { hostname } from 'node:os';
import type { BrainEngine } from '../engine.ts';
import { tryAcquireDbLock } from '../db-lock.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { GBrainConfig } from '../config.ts';
import { persistenceConsumerConfig } from '../persistence/service.ts';
import { resolveCliWriteWaitMs } from '../persistence/write-wait.ts';
import { insideCoordinatedWrite } from '../persistence/context.ts';
import { resolveArchiveEnabled } from './archive-default.ts';
import { addDays, localDay } from './archive-day.ts';
import { isReadInPieces } from './byte-cap.ts';
import type { ArchiveReader, ArchiveRunResult, runTranscriptArchive } from './archive.ts';

export const ARCHIVE_MAINTENANCE_KEY = 'transcripts.archive.last_maintenance';
export const ARCHIVE_BACKFILL_STATE_KEY = 'transcripts.archive.backfill_state';
export const ARCHIVE_MAINTENANCE_FLOOR_KEY = 'transcripts.archive.maintenance_floor_min';
export const DEFAULT_ARCHIVE_MAINTENANCE_FLOOR_MIN = 360;
export const ARCHIVE_STALE_DAYS_KEY = 'transcripts.archive.stale_days';
export const DEFAULT_ARCHIVE_STALE_DAYS = 2;
/** The automatic backfill reads every session the readers hold; this is only the lower bound of its range. */
export const ARCHIVE_BACKFILL_EARLIEST = '2000-01-01';
export const ARCHIVE_MAINTENANCE_LOCK_ID = 'gbrain-transcript-archive';
const LOCK_TTL_MIN = 30;
/** Wall-clock budget of one pass's archive work (forward run plus backfill); conversations not reached wait for the next pass. */
export const ARCHIVE_MAINTENANCE_BUDGET_MS = 120_000;
/** Run refusals that end this pass's archive step as a recorded skip the next pass retries (the floor ignores a skip). */
export const ARCHIVE_RETRYABLE_CODES: readonly string[] = ['archive_run_busy', 'archive_audience_unproven', 'archive_audience_changed'];

/** Every day before `through` was archived after it closed, or while a later pass still had it in its window. `owed`: a catch-up began and has not finished. `long_files`: the machines whose sessions over 50 MiB were all read. `long_messages`: those that also read OpenClaw's long messages, which a release with only `long_files` did not. */
interface ArchiveBackfillState { done: true; at: string; through?: string; owed?: true; long_files?: string[]; long_messages?: string[] }

const validDay = (day: unknown): day is string => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day));

function parseBackfillState(raw: string | null): ArchiveBackfillState | null {
  try {
    const parsed = raw ? JSON.parse(raw) as Partial<ArchiveBackfillState> | null : null;
    return parsed?.done === true ? { done: true, at: String(parsed.at ?? ''), ...(validDay(parsed.through) ? { through: parsed.through } : {}), ...(parsed.owed ? { owed: true } : {}), ...(Array.isArray(parsed.long_files) ? { long_files: parsed.long_files } : {}), ...(Array.isArray(parsed.long_messages) ? { long_messages: parsed.long_messages } : {}) } : null;
  } catch {
    return null;
  }
}

/**
 * The first day a backfill still has to look at: all of them until the first one finished, then the day complete
 * passes reached. A state written before `through` existed, or a `through` from a clock that was ahead, counts from
 * the day before the first backfill finished (`at` is UTC, days are local), unless that clock was ahead too.
 */
function backfillFrom(state: ArchiveBackfillState | null, today: string, now: string): string {
  if (!state) return ARCHIVE_BACKFILL_EARLIEST;
  if (state.through && state.through <= today) return state.through;
  const finished = state.at.slice(0, 10);
  return validDay(finished) && state.at <= now ? addDays(finished, -1) : ARCHIVE_BACKFILL_EARLIEST;
}

/** The day from which another engine goes on with this brain's chats, or undefined while the first backfill isn't done. */
export async function savedUpTo(engine: Pick<BrainEngine, 'getConfig'>, timeZone: string): Promise<string | undefined> {
  const state = parseBackfillState(await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY)), now = new Date().toISOString();
  return state ? backfillFrom(state, localDay(now, timeZone), now) : undefined;
}

/** A deleted day the user takes back: the next pass's catch-up starts there, since the days after it may have passed while it was left out. */
export async function catchUpFrom(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>, day: string): Promise<void> {
  const state = parseBackfillState(await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY));
  if (state && day < backfillFrom(state, state.through ?? day, new Date().toISOString())) await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ ...state, through: day }));
}

/** How far a forward run reached: its earliest day not settled yet, today when all are, null when a reader or the clock cut it short. */
function forwardReach(forward: ArchiveRunResult): string | null {
  if (!forward.to || forward.stopped_at_deadline || forward.errors.some(e => e.reader)) return null;
  return forward.days.filter(d => d.day >= forward.from && (d.status === 'error' || d.status === 'held' || d.status === 'accepted')).map(d => d.day).sort()[0] ?? forward.to;
}

export interface ArchiveMaintenanceError { code: string; message: string }

export interface ArchiveMaintenanceRecord {
  at: string;
  runner: string;
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  code?: string;
  message?: string;
  written: number;
  /** Day writes the coordinator accepted and publishes later (a managed brain); recorded, not written again. */
  accepted?: number;
  held: number;
  errors: ArchiveMaintenanceError[];
  backfill?: { written: number; deferred: number; done: boolean };
  /** The pass reached ARCHIVE_MAINTENANCE_BUDGET_MS and left the rest for the next pass. */
  stopped_at_deadline?: boolean;
}

export interface ArchiveMaintenanceOutcome {
  status: 'ran' | 'skipped' | 'not_due';
  code?: string;
  message: string;
  record?: ArchiveMaintenanceRecord;
}

export interface ArchiveMaintenanceOpts {
  runner: string;
  now?: Date;
  /** Test seams. */
  readers?: ArchiveReader[];
  run?: typeof runTranscriptArchive;
  budgetMs?: number;
}

export async function readArchiveMaintenance(engine: Pick<BrainEngine, 'getConfig'>): Promise<ArchiveMaintenanceRecord | null> {
  const raw = await engine.getConfig(ARCHIVE_MAINTENANCE_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ArchiveMaintenanceRecord;
    return parsed && typeof parsed.at === 'string' ? { ...parsed, errors: Array.isArray(parsed.errors) ? parsed.errors : [] } : null;
  } catch {
    return null;
  }
}

function nonNegative(value: string | null | undefined, fallback: number): number {
  const raw = value?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : fallback;
}

function resultErrors(result: ArchiveRunResult): ArchiveMaintenanceError[] {
  return [
    ...result.errors.filter(e => e.reader).map(e => ({ code: e.code, message: (e.reader + ': ' + e.message).slice(0, 300) })),
    ...result.days.filter(d => d.status === 'error').map(d => ({ code: d.code ?? 'archive_day_failed', message: (d.harness + ' ' + d.day + ': ' + (d.message ?? 'no detail')).slice(0, 300) })),
  ];
}

async function save(engine: BrainEngine, record: ArchiveMaintenanceRecord): Promise<void> {
  await engine.setConfig(ARCHIVE_MAINTENANCE_KEY, JSON.stringify(record)).catch(() => undefined);
}

/** One archive step of a maintenance pass (module comment). Never throws. */
export async function runArchiveMaintenance(engine: BrainEngine, opts: ArchiveMaintenanceOpts): Promise<ArchiveMaintenanceOutcome> {
  const now = opts.now ?? new Date();
  const at = now.toISOString();
  try {
    const { reconcileArchiveAudience } = await import('./archive.ts');
    await reconcileArchiveAudience(engine);
    const enablement = await resolveArchiveEnabled(engine);
    if (!enablement.enabled) return { status: 'skipped', code: 'archive_off', message: 'The conversation archive is off on this brain (' + enablement.reason + '); nothing ran.' };
    const prior = await readArchiveMaintenance(engine);
    const floorMs = nonNegative(await engine.getConfig(ARCHIVE_MAINTENANCE_FLOOR_KEY).catch(() => null), DEFAULT_ARCHIVE_MAINTENANCE_FLOOR_MIN) * 60_000;
    if (prior && prior.status !== 'skipped' && now.getTime() - Date.parse(prior.at) < floorMs) {
      return { status: 'not_due', message: 'The archive last ran at ' + prior.at + '; the next pass runs it after ' + ARCHIVE_MAINTENANCE_FLOOR_KEY + '.' };
    }
    if (insideCoordinatedWrite()) {
      const record: ArchiveMaintenanceRecord = { at, runner: opts.runner, status: 'skipped', code: 'archive_inside_publication', written: 0, held: 0, errors: [],
        message: 'The pass was called inside a coordinated write, where submitting to the coordinator would wait on itself; the next pass archives.' };
      await save(engine, record);
      return { status: 'skipped', code: record.code, message: record.message!, record };
    }
    const lock = await tryAcquireDbLock(engine, ARCHIVE_MAINTENANCE_LOCK_ID, LOCK_TTL_MIN);
    if (!lock) return { status: 'skipped', code: 'archive_running', message: 'Another runner is archiving conversations right now; this pass left it alone.' };
    try {
      const run = opts.run ?? (await import('./archive.ts')).runTranscriptArchive;
      const readers = opts.readers;
      const makeContext = async (sourceId: string): Promise<OperationContext> => {
        const config = persistenceConsumerConfig(engine) ?? ({ engine: engine.kind } as GBrainConfig);
        return { engine, config, remote: false, admissionOrigin: 'background', sourceId, dryRun: false,
          logger: { info() {}, warn() {}, error() {} }, writeWaitMs: resolveCliWriteWaitMs({ config }) };
      };
      const record: ArchiveMaintenanceRecord = { at, runner: opts.runner, status: 'ok', written: 0, held: 0, errors: [] };
      try {
        const deadlineAtMs = Date.now() + (opts.budgetMs ?? ARCHIVE_MAINTENANCE_BUDGET_MS);
        const forward = await run(engine, { mode: 'run', now, deadlineAtMs, makeContext, ...(readers ? { readers } : {}) });
        record.written += forward.written;
        if (forward.accepted) record.accepted = (record.accepted ?? 0) + forward.accepted;
        record.held += forward.held;
        record.errors.push(...resultErrors(forward));
        const state = parseBackfillState(await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY).catch(() => null));
        const from = forward.from && backfillFrom(state, forward.to, at);
        const behind = !state?.through || state.owed || from < forward.from || forward.deferred_days.length > 0;
        // A backfill that finished on a release that skipped or cut sessions over 50 MiB, and OpenClaw messages over 8,000
        // characters, is followed by one over those only, on every machine (each has its own session files), until each of them could be read.
        const machine = hostname();
        const longDue = !!state && !(state.long_files?.includes(machine) && state.long_messages?.includes(machine));
        let next: ArchiveBackfillState | null = state;
        const saveState = async (value: ArchiveBackfillState) => {
          // A day taken back while this pass ran (catchUpFrom) is left for the next one.
          const through = parseBackfillState(await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))?.through;
          next = through && next?.through && through < next.through ? { ...value, through } : value;
          await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify(next));
        };
        if (state && forward.from && behind && !state.owed) await saveState({ ...state, owed: true });
        if (forward.stopped_at_deadline) record.stopped_at_deadline = true;
        // After two passes in a row without time left, old days get their turn anyway: a backfill saves at least one conversation.
        const hasTurn = () => prior?.stopped_at_deadline || (!record.stopped_at_deadline && Date.now() < deadlineAtMs);
        const backfillOnce = async (scope: { from: string; catchUp?: true; longFilesOnly?: true }) => {
          const backfill = await run(engine, { mode: 'backfill', ...scope, to: addDays(forward.from, -1), now, deadlineAtMs, makeContext, ...(readers ? { readers } : {}) });
          if (backfill.stopped_at_deadline) record.stopped_at_deadline = true;
          const errors = resultErrors(backfill);
          record.written += backfill.written;
          if (backfill.accepted) record.accepted = (record.accepted ?? 0) + backfill.accepted;
          record.held += backfill.held;
          record.errors.push(...errors);
          const done = backfill.enabled && backfill.deferred_days.length === 0 && errors.length === 0 && !backfill.stopped_at_deadline && backfill.held === 0 && !backfill.accepted;
          record.backfill = { written: (record.backfill?.written ?? 0) + backfill.written, deferred: (record.backfill?.deferred ?? 0) + backfill.deferred_days.length, done: done && record.backfill?.done !== false };
          return { done, unread: Object.entries(backfill.unread ?? {}).some(([harness, u]) => isReadInPieces(harness) && u.skipped + u.cut > 0) };
        };
        const caughtUp = behind && forward.from && hasTurn() ? await backfillOnce({ catchUp: true, from: from < forward.from ? from : forward.from }) : null;
        if (forward.from && (!behind || caughtUp?.done)) {
          // Nothing older than this window is missing, so even a forward run cut short reached the window's first day.
          const through = forwardReach(forward) ?? (behind ? forward.from : from);
          const fresh = caughtUp?.unread ? [] : [machine];
          const { long_files, long_messages } = state ?? { long_files: fresh, long_messages: fresh };
          if (behind || through !== state?.through) await saveState({ done: true, at: state?.at || at, through, ...(long_files ? { long_files } : {}), ...(long_messages ? { long_messages } : {}) });
        }
        if (longDue && forward.from && hasTurn()) {
          const long = await backfillOnce({ longFilesOnly: true, from: ARCHIVE_BACKFILL_EARLIEST });
          const withMachine = (done: string[] = []) => [...new Set([...done, machine])];
          if (long.done && !long.unread) await saveState({ ...next!, long_files: withMachine(state.long_files), long_messages: withMachine(state.long_messages) });
        }
        if (record.errors.length) {
          record.status = 'partial';
          record.code = record.errors[0]!.code;
        }
      } catch (error) {
        const e = error as { code?: string; message?: string };
        if (e.code && ARCHIVE_RETRYABLE_CODES.includes(e.code)) {
          const skipped: ArchiveMaintenanceRecord = { ...record, status: 'skipped', code: e.code, message: (e.message ?? String(error)).slice(0, 300) };
          await save(engine, skipped);
          return { status: 'skipped', code: e.code, message: 'The archive step did not run this pass (' + e.code + '); the next pass tries again.', record: skipped };
        }
        record.status = 'failed';
        record.code = e.code ?? 'archive_maintenance_failed';
        record.errors.push({ code: record.code, message: (e.message ?? String(error)).slice(0, 300) });
      }
      await save(engine, record);
      return {
        status: 'ran', ...(record.code ? { code: record.code } : {}), record,
        message: record.status === 'failed'
          ? 'The archive step failed with ' + record.code + '; the pass went on and doctor shows it.'
          : 'The archive step wrote ' + record.written + ' day page(s)' + (record.held ? ', ' + record.held + ' held' : '') + (record.errors.length ? ', ' + record.errors.length + ' error(s)' : '') + '.',
      };
    } finally {
      await lock.release();
    }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? 'archive_maintenance_failed';
    return { status: 'skipped', code, message: 'The archive step could not start: ' + (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}
