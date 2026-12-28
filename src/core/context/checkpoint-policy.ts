/**
 * Checkpoint corpus-directory resolution and deferred-sweep poll policy for
 * `src/core/context-engine.ts`.
 */
import type { GBrainConfig } from '../config.ts';
import { getDirectPostgresEngine, isPostgres } from './reflex.ts';

/** Manifest polls per checkpoint before rendering whatever exists. */
export const CHECKPOINT_POLL_LIMIT = 5;
/** Re-poll interval for sweep_deferred checkpoints after the initial burst. */
export const CHECKPOINT_DEFERRED_REPOLL_MS = 60_000;
/** Upper time window for sweep_deferred checkpoint re-polling before settling. */
export const CHECKPOINT_DEFERRED_WINDOW_MS = 30 * 60_000;

const DB_CORPUS_DIR_CACHE_TTL_MS = 60_000;
const DB_CORPUS_DIR_TIMEOUT_MS = 500;

export type CheckpointLinkLite = { slug: string; title: string; at?: string; n?: number; seg?: string };

export interface CheckpointMemo {
  links: CheckpointLinkLite[];
  polls: number;
  /** Segment hash the last compact() spooled — the poll's completion key. */
  expectSeg: string | null;
  /** True once polling settled (hash matched, polls exhausted, or rehydrated). */
  settled: boolean;
  /** True when extraction was deferred to gbrain sweep (eligible for bounded time-based re-poll). */
  deferred?: boolean;
  /** Epoch ms of last manifest poll (gates deferred re-poll interval). */
  lastPollAt?: number;
  /** Epoch ms ceiling after which a deferred checkpoint settles permanently. */
  deferredUntil?: number;
}

export interface DbCorpusDirCacheEntry {
  key: string;
  dir: string | null;
  at: number;
}

/**
 * Pure precedence helper matching `src/core/sweep.ts:746`:
 * DB `dream.synthesize.session_corpus_dir` (if absolute) > file config > default.
 */
export function resolveCorpusDirValue(
  dbConfigured: string | null | undefined,
  fileConfigured: unknown,
  defaultDir: string,
  isAbs: (p: string) => boolean,
): string {
  const dbTrim = typeof dbConfigured === 'string' ? dbConfigured.trim() : '';
  if (dbTrim && isAbs(dbTrim)) return dbTrim;
  if (typeof fileConfigured === 'string' && fileConfigured && isAbs(fileConfigured)) return fileConfigured;
  return defaultDir;
}

export async function readDbCorpusDirBounded(
  cfg: GBrainConfig | null,
  cacheRef: { current: DbCorpusDirCacheEntry | null },
  nowMs: number = Date.now(),
): Promise<string | null> {
  if (!isPostgres(cfg)) return null;
  const cacheKey = typeof cfg?.database_url === 'string' ? cfg.database_url.trim() : '';
  if (!cacheKey) return null;
  const cached = cacheRef.current;
  if (cached && cached.key === cacheKey && nowMs - cached.at < DB_CORPUS_DIR_CACHE_TTL_MS) {
    return cached.dir;
  }

  const lookup = (async (): Promise<string | null> => {
    try {
      const pg = await getDirectPostgresEngine(cfg);
      if (!pg) return null;
      const val = await pg.getConfig('dream.synthesize.session_corpus_dir');
      return typeof val === 'string' && val.trim() ? val.trim() : null;
    // capability-refusal-ok: fallback to local file/default corpus dir applies on every engine
    } catch { // silent-read-ok: compact/assemble corpus-dir DB lookup fails open to file/default dir when DB is unreachable
      return null;
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    lookup,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), DB_CORPUS_DIR_TIMEOUT_MS);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });

  cacheRef.current = { key: cacheKey, dir: result, at: nowMs };
  return result;
}

/** Decide whether an unsettled checkpoint memo should poll now and update its settled flag if expired. */
export function shouldPollCheckpointMemo(memo: CheckpointMemo, nowMs: number): boolean {
  if (memo.settled) return false;
  if (memo.polls < CHECKPOINT_POLL_LIMIT) return true;
  if (
    memo.deferred
    && memo.expectSeg
    && (memo.deferredUntil === undefined || nowMs < memo.deferredUntil)
    && (memo.lastPollAt === undefined || nowMs - memo.lastPollAt >= CHECKPOINT_DEFERRED_REPOLL_MS)
  ) {
    return true;
  }
  if (!memo.deferred || (memo.deferredUntil !== undefined && nowMs >= memo.deferredUntil)) {
    memo.settled = true;
  }
  return false;
}

export function sanitizeCheckpointLinks(raw: unknown): CheckpointLinkLite[] {
  if (!Array.isArray(raw)) return [];
  const out: CheckpointLinkLite[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.slug !== 'string') continue;
    const slug = rec.slug.replace(/[\n\r\t\x00-\x1F\x7F]+/g, ' ').trim();
    if (!slug) continue;
    const title = typeof rec.title === 'string' ? rec.title.replace(/\s+/g, ' ').trim() : '';
    const link: CheckpointLinkLite = { slug, title };
    if (typeof rec.at === 'string') link.at = rec.at;
    if (typeof rec.n === 'number' && Number.isFinite(rec.n)) link.n = rec.n;
    if (typeof rec.seg === 'string') link.seg = rec.seg;
    out.push(link);
  }
  return out;
}

/** Apply a manifest poll result to a checkpoint memo. */
export function applyCheckpointPollResult(
  memo: CheckpointMemo,
  links: CheckpointLinkLite[] | null,
  nowMs: number,
): void {
  memo.lastPollAt = nowMs;
  memo.polls += 1;
  if (Array.isArray(links)) {
    const clean = sanitizeCheckpointLinks(links);
    memo.links = clean;
    if (!memo.expectSeg || clean.some((l) => l.seg === memo.expectSeg)) {
      memo.settled = true;
      memo.deferred = false;
    }
  }
  if (!memo.settled && memo.polls >= CHECKPOINT_POLL_LIMIT) {
    if (!memo.deferred || !memo.expectSeg || (memo.deferredUntil !== undefined && nowMs >= memo.deferredUntil)) {
      memo.settled = true;
    }
  }
}

export function markMemoDeferred(memo: CheckpointMemo, nowMs: number = Date.now()): void {
  memo.deferred = true;
  memo.lastPollAt = nowMs;
  memo.deferredUntil = nowMs + CHECKPOINT_DEFERRED_WINDOW_MS;
}

export function resetMemoForNewSegment(memo: CheckpointMemo, hash: string): void {
  memo.expectSeg = hash;
  memo.polls = 0;
  memo.settled = false;
  memo.deferred = false;
  memo.lastPollAt = undefined;
  memo.deferredUntil = undefined;
}
