import type { BrainEngine } from '../engine.ts';
import { isEngineDegraded } from '../degraded-marker.ts';

export const EPISODES_SLICE_BUDGET_MS = 12_000;
export const EPISODES_STEP_NAME = 'episodes_sync';

const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const NON_WARN_CODES = new Set(['ok', 'partial', 'episodes_partial', 'nothing_due', 'not_due', 'episodes_disabled', 'aborted', 'budget_exhausted']);

export interface EpisodesSyncResult {
  more: boolean;
  code: string;
}

export interface EpisodesService {
  episodesDue(engine: BrainEngine, now: Date): Promise<boolean>;
  syncDueEpisodes(engine: BrainEngine, now: Date, deadline: number): Promise<EpisodesSyncResult>;
}

export interface EpisodesScheduleTickOpts {
  now: Date;
  wallNow?: () => number;
  budgetMs?: number;
  outerDeadlineMs?: number;
  signal?: AbortSignal;
  dueHint?: boolean;
  service?: EpisodesService;
}

export interface EpisodesScheduleTickResult {
  due: boolean;
  ran: boolean;
  more: boolean;
  code: string;
  deadline?: number;
}

export function sanitizeEpisodesCode(code: unknown, fallback = 'episodes_sync_failed'): string {
  return typeof code === 'string' && SAFE_CODE_RE.test(code) ? code : fallback;
}

export function isEpisodesWarningCode(code: string): boolean {
  return !NON_WARN_CODES.has(code);
}

export function computeEpisodesSliceDeadline(
  nowMs: number,
  opts: { budgetMs?: number; outerDeadlineMs?: number; maxSliceMs?: number } = {},
): number | null {
  const cap = opts.maxSliceMs ?? EPISODES_SLICE_BUDGET_MS;
  let remaining = cap;
  if (opts.budgetMs !== undefined) {
    if (!Number.isFinite(opts.budgetMs) || opts.budgetMs <= 0) return null;
    remaining = Math.min(remaining, opts.budgetMs);
  }
  if (opts.outerDeadlineMs !== undefined && Number.isFinite(opts.outerDeadlineMs)) {
    const outerRemaining = opts.outerDeadlineMs - nowMs;
    if (outerRemaining <= 0) return null;
    remaining = Math.min(remaining, outerRemaining);
  }
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  return Math.floor(nowMs + remaining);
}

async function loadEpisodesService(): Promise<EpisodesService | null> {
  try {
    const mod = await import('./service.ts') as Partial<EpisodesService>;
    if (typeof mod.episodesDue === 'function' && typeof mod.syncDueEpisodes === 'function') {
      return { episodesDue: mod.episodesDue, syncDueEpisodes: mod.syncDueEpisodes };
    }
    return null;
  } catch {
    return null;
  }
}

export async function isEpisodesDue(engine: BrainEngine, now: Date, service?: EpisodesService): Promise<boolean> {
  if (isEngineDegraded(engine)) return false;
  const svc = service ?? await loadEpisodesService();
  if (!svc) return false;
  try {
    return Boolean(await svc.episodesDue(engine, now));
  } catch {
    return false;
  }
}

export async function runScheduledEpisodesTick(
  engine: BrainEngine,
  opts: EpisodesScheduleTickOpts,
): Promise<EpisodesScheduleTickResult> {
  if (opts.signal?.aborted) return { due: false, ran: false, more: false, code: 'aborted' };
  if (isEngineDegraded(engine)) return { due: false, ran: false, more: false, code: 'engine_degraded' };
  const svc = opts.service ?? await loadEpisodesService();
  if (!svc) return { due: false, ran: false, more: false, code: 'episodes_disabled' };
  const due = opts.dueHint ?? await isEpisodesDue(engine, opts.now, svc);
  if (!due) return { due: false, ran: false, more: false, code: 'nothing_due' };
  if (opts.signal?.aborted) return { due: true, ran: false, more: true, code: 'aborted' };
  const wallNow = opts.wallNow ?? Date.now;
  const deadline = computeEpisodesSliceDeadline(wallNow(), {
    budgetMs: opts.budgetMs,
    outerDeadlineMs: opts.outerDeadlineMs,
  });
  if (deadline === null) return { due: true, ran: false, more: true, code: 'budget_exhausted' };
  try {
    const res = await svc.syncDueEpisodes(engine, opts.now, deadline);
    return {
      due: true,
      ran: true,
      more: Boolean(res?.more),
      code: sanitizeEpisodesCode(res?.code, 'ok'),
      deadline,
    };
  } catch (error) {
    const rawCode = (error as { code?: unknown } | null)?.code;
    return {
      due: true,
      ran: true,
      more: false,
      code: sanitizeEpisodesCode(rawCode, 'episodes_sync_failed'),
      deadline,
    };
  }
}

export function episodesStepStatus(
  result: EpisodesScheduleTickResult,
): { status: 'ok' | 'warn' | 'skipped'; code?: string; reason?: string } {
  if (!result.ran) return { status: 'skipped', reason: result.code };
  if (result.code === 'nothing_due' || result.code === 'not_due' || result.code === 'episodes_disabled') {
    return { status: 'skipped', reason: result.code };
  }
  if (isEpisodesWarningCode(result.code)) return { status: 'warn', code: result.code };
  return result.code === 'ok' ? { status: 'ok' } : { status: 'ok', code: result.code };
}
