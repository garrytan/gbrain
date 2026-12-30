/**
 * openai-latest — never pin an OpenAI default: discover the newest usable
 * models from the account itself.
 *
 * Why this exists: any hardcoded OpenAI model id goes stale in months (the
 * repo pinned gpt-5.2 in April 2026; by August the current family was 5.6
 * with a DIFFERENT tier-naming scheme — sol/terra/luna instead of mini/nano —
 * so even hardcoded filters rot, not just pins). The account's own
 * `GET /v1/models` is ground truth for what this key can use.
 *
 * Design constraints (all load-bearing):
 *   - SYNC read path. `resolveTierDefault` (src/core/model-config.ts) and the
 *     capability probe are synchronous — discovery WRITES a cache file that
 *     sync callers read. Stale cache beats static fallback (TTL only gates
 *     refresh, never use).
 *   - PRICED models only. BudgetTracker fails closed (`no_pricing`) when a
 *     cost cap is set and the model has no canonical pricing row — selecting
 *     an unpriced model as a DEFAULT would brick every budget-capped backfill
 *     the day a new family ships. Selection filters to canonicalLookup hits;
 *     a newer-but-unpriced id is surfaced once on stderr so a release can add
 *     the one pricing row that unlocks it.
 *   - Conservative id grammar. Only bare family aliases (`gpt-5.6` — OpenAI's
 *     own rolling alias for the family flagship) and known tier suffixes
 *     rank; dated snapshots, `-chat`/`chat-latest` (ChatGPT-Instant class,
 *     weaker at strict JSON — same posture as think/index.ts's
 *     OPENAI_CHAT_SNAPSHOT_RE), realtime/image/transcribe/audio and unknown
 *     future suffixes are ignored. Unknown-suffix rot degrades to "newest
 *     KNOWN shape", never to a wrong pick; the static recipe list remains the
 *     floor.
 *   - Fail-open everywhere. No key / offline / 4xx / malformed body / cache
 *     unwritable → keep whatever we had (stale cache, else static fallback).
 *     Discovery must never break a connect.
 *   - Kill switch: GBRAIN_MODEL_DISCOVERY=off|0 disables refresh (the test
 *     preload sets it — no network in test lanes; incident escape hatch in
 *     prod).
 *
 * Tier mapping mirrors the Anthropic ladder in TIER_DEFAULTS:
 *   utility → cheapest class (luna | nano | mini), reasoning/subagent → mid
 *   class (terra, else the flagship), deep → top class (sol | pro, else the
 *   bare family alias). A family with no bare alias names each tier on its
 *   own release (gpt-6-luna, gpt-6.2-sol), so a tier it lacks comes from the
 *   newest family of the same generation that has it.
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { configDir } from '../config.ts';
import { frontierModel } from '../eval/frontier-models.ts';
import { canonicalLookup } from '../model-pricing.ts';
import { providerDeclineRecord } from '../setup/local-receipts.ts';
// Type-only import — erased at compile, so no runtime cycle with
// model-config.ts (which imports this module for the sync overlay).
import type { ModelTier } from '../model-config.ts';

export interface OpenAITierPick {
  utility: string;
  reasoning: string;
  deep: string;
  subagent: string;
}

interface ModelCacheFile {
  version: 1;
  openai?: {
    tiers?: OpenAITierPick;
    /**
     * Frontier Astra model confirmed on the account's /v1/models list, or null
     * when discovery succeeded without listing it. Undefined in older cache
     * files or before discovery runs.
     */
    frontier_astra?: string | null;
    fetched_at: string;
    /** Newest family seen on the account with NO canonical pricing row (informational). */
    newest_unpriced?: string;
    /**
     * Non-secret identity fingerprint (sha256 of endpoint + key, truncated).
     * A key/endpoint change within the TTL must trigger an immediate refresh
     * — the cached tiers belong to the PREVIOUS account and may be
     * inaccessible to the new one. The sync reader can't check this (no env
     * in scope), so staleness after an identity switch is bounded by the
     * first reconfigure, not the 24h TTL.
     */
    fingerprint?: string;
  };
  /**
   * Last refresh ATTEMPT (success or fail). Persisted so the failure backoff
   * survives process boundaries: short-lived CLI invocations on a blackholed
   * network (captive portal, VPN down) would otherwise each re-pay the full
   * FETCH_TIMEOUT_MS — module-state backoff only protects long-lived workers.
   * Scoped by fingerprint: a failed attempt under one identity never
   * suppresses another identity's first attempt.
   */
  last_attempt_at?: string;
  last_attempt_fingerprint?: string;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3_000;

function cachePath(): string {
  return join(configDir(), 'model-cache.json');
}

/* ── id grammar + ranking (pure; exported for tests) ─────────────────────── */

const TOP_SUFFIXES = ['sol', 'pro'] as const;
const MID_SUFFIXES = ['terra'] as const;
const CHEAP_SUFFIXES = ['luna', 'nano', 'mini'] as const;
const KNOWN_SUFFIXES = new Set<string>([...TOP_SUFFIXES, ...MID_SUFFIXES, ...CHEAP_SUFFIXES]);
/** Priced for metering/budgeting only — excluded from automatic default-tier discovery so adding a pricing row never flips defaults without an explicit opt-in. */
const METERED_ONLY: ReadonlySet<string> = new Set(['gpt-6.1-terra']);

export interface ParsedOpenAIChatId {
  id: string;
  family: [number, number];
  /** '' = the bare family alias (OpenAI's rolling flagship alias). */
  suffix: string;
}

/** Parse a chat-shaped GPT id; null for anything outside the known grammar. */
export function parseOpenAIChatId(id: string): ParsedOpenAIChatId | null {
  const m = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z]+))?$/.exec(id);
  if (!m) return null;
  const suffix = m[3] ?? '';
  if (suffix !== '' && !KNOWN_SUFFIXES.has(suffix)) return null;
  return { id, family: [Number(m[1]), Number(m[2] ?? 0)], suffix };
}

function familyCmp(a: [number, number], b: [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

function pickBySuffix(members: ParsedOpenAIChatId[], order: readonly string[]): string | undefined {
  for (const s of order) {
    const hit = members.find((p) => p.suffix === s);
    if (hit) return hit.id;
  }
  return undefined;
}

/**
 * Rank the account's model ids into per-tier defaults. Only ids with a
 * canonical pricing row are eligible (see module header); returns null when
 * nothing usable matched. `newestUnpriced` reports the newest in-grammar id
 * that lost eligibility to a missing pricing row.
 */
export function rankOpenAIChatModels(
  ids: string[],
  priced: (id: string) => boolean = (id) => canonicalLookup(`openai:${id}`) !== undefined,
): { tiers: OpenAITierPick | null; newestUnpriced?: string } {
  const parsed = ids
    .map(parseOpenAIChatId)
    .filter((p): p is ParsedOpenAIChatId => p !== null && !METERED_ONLY.has(p.id));
  if (parsed.length === 0) return { tiers: null };

  const eligible = parsed.filter((p) => priced(p.id));
  const skipped = parsed.filter((p) => !priced(p.id));
  const newestSkipped = skipped.sort((a, b) => familyCmp(b.family, a.family))[0];

  if (eligible.length === 0) return { tiers: null, newestUnpriced: newestSkipped?.id };

  const newestFamily = eligible.reduce((best, p) =>
    familyCmp(p.family, best) > 0 ? p.family : best, eligible[0].family);
  const newest = eligible.filter((p) => familyCmp(p.family, newestFamily) === 0);
  const members = newest.some((p) => p.suffix === '')
    ? newest
    : [...newest, ...eligible.filter((p) => p.family[0] === newestFamily[0] && familyCmp(p.family, newestFamily) < 0
        && !newest.some((n) => n.suffix === p.suffix)).sort((a, b) => familyCmp(b.family, a.family))];
  // Only surface an unpriced id when its family is strictly NEWER than the
  // newest priced family — accounts often still list obsolete unpriced ids
  // (legacy families), and warning about those tells a release engineer to
  // add a pricing row for a model nobody should adopt.
  const newestUnpriced = newestSkipped && familyCmp(newestSkipped.family, newestFamily) > 0
    ? newestSkipped.id
    : undefined;

  // Tier picks degrade WITHIN the newest priced family — an account exposing
  // only a partial family (e.g. terra/luna without sol or the bare alias)
  // still gets usable tiers rather than tiers:null and a static fallback the
  // account may not serve. Since `members` is non-empty, every tier resolves.
  // Top: named top tier, else the bare family alias, else the best remaining.
  const top = pickBySuffix(members, TOP_SUFFIXES) ?? pickBySuffix(members, [''])
    ?? pickBySuffix(members, MID_SUFFIXES) ?? pickBySuffix(members, CHEAP_SUFFIXES);
  // Mid: named mid tier, else the bare alias, else top.
  const mid = pickBySuffix(members, MID_SUFFIXES) ?? pickBySuffix(members, ['']) ?? top;
  // Cheap: named cheap tier, else mid.
  const cheap = pickBySuffix(members, CHEAP_SUFFIXES) ?? mid;
  if (!top || !mid || !cheap) return { tiers: null, newestUnpriced };

  return {
    tiers: {
      utility: `openai:${cheap}`,
      reasoning: `openai:${mid}`,
      deep: `openai:${top}`,
      subagent: `openai:${mid}`,
    },
    newestUnpriced,
  };
}

/* ── sync cache read (the resolveTierDefault overlay) ─────────────────────── */

// File-identity-keyed memo: the sync read fires per model resolution on OpenAI-keyed
// installs — statSync is far cheaper than read+parse, and staleness is
// already tolerated by design. Keyed on path too (GBRAIN_HOME can change in
// tests). mtime alone is insufficient: two fast writes can share an observed
// timestamp, while an external atomic rename can preserve it deliberately.
// ino changes across atomic replacement, whether the write comes from this
// process or a concurrent one (readCacheFile() always re-stats and re-reads
// on a mismatch — writeCacheFile() deliberately does not memo its own write,
// since statting post-rename can race a peer process's own atomic replace).
let _cacheMemo: {
  path: string;
  mtimeMs: number;
  ino: number;
  value: ModelCacheFile | null;
} | null = null;

function readCacheFile(): ModelCacheFile | null {
  const path = cachePath();
  try {
    const { mtimeMs, ino } = statSync(path);
    if (
      _cacheMemo &&
      _cacheMemo.path === path &&
      _cacheMemo.mtimeMs === mtimeMs &&
      _cacheMemo.ino === ino
    ) {
      return _cacheMemo.value;
    }
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ModelCacheFile;
    const value = parsed?.version === 1 ? parsed : null;
    _cacheMemo = { path, mtimeMs, ino, value };
    return value;
  } catch {
    _cacheMemo = null;
    return null;
  }
}

/**
 * Sync read of the discovered per-tier defaults. STALE ENTRIES ARE USED —
 * yesterday's discovery beats a months-old static pin; the TTL only gates
 * refresh. Returns null when never discovered (fresh install, keyless,
 * discovery disabled) — callers fall back to the recipe-derived static tiers.
 */
export function latestOpenAITiers(tier?: ModelTier): OpenAITierPick | string | null {
  const cached = readCacheFile()?.openai?.tiers ?? null;
  if (!cached) return null;
  return tier ? cached[tier] : cached;
}

/**
 * Sync read of whether the account lists the eval list's OpenAI frontier model (Astra today):
 * - undefined when discovery has not recorded frontier_astra yet (fresh/offline/legacy cache)
 * - its `openai:` id when discovery saw it on the account and it is priced
 * - null when discovery succeeded on this account without listing it
 */
export function latestOpenAIFrontierAstra(): string | null | undefined {
  const openaiCache = readCacheFile()?.openai;
  if (!openaiCache || typeof openaiCache !== 'object' || !('frontier_astra' in openaiCache)) return undefined;
  const val = openaiCache.frontier_astra;
  if (val === null) return null;
  return typeof val === 'string' && canonicalLookup(val) !== undefined ? val : null;
}

/* ── refresh (async, throttled, fail-open) ────────────────────────────────── */

let _refreshInFlight: Promise<void> | null = null;
let _refreshInFlightFp = '';
let _warnedUnpriced: string | null = null;
// Failure backoff: a persistently-failing refresh (blackholed network,
// revoked key, unwritable config dir — nothing lands in the cache, so the
// TTL throttle never engages) must not re-pay the FETCH_TIMEOUT_MS bound on
// every engine connect and every gateway-refresh job. One attempt per
// backoff window, success or fail. The attempt stamp is BOTH module state
// (fast path) and persisted in the cache file (short-lived CLI processes —
// each `gbrain <cmd>` is a fresh process, so module state alone would re-pay
// the timeout per invocation on an offline shell).
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
let _lastAttemptAt = 0;
let _lastAttemptFp = '';

/** Non-secret identity fingerprint: truncated sha256 of endpoint + key. */
function accountFingerprint(base: string, apiKey: string): string {
  return createHash('sha256').update(`${base}|${apiKey}`).digest('hex').slice(0, 16);
}

/**
 * Atomic cache write (tmp + rename) so a concurrent sync reader never sees a
 * torn file. Deliberately does NOT refresh `_cacheMemo` here: statting `path`
 * post-rename can observe a DIFFERENT process's file if that process wins an
 * atomic replace in the same window (measured ~167µs), which would poison
 * this process's memo with someone else's (mtimeMs, ino) pair keyed to a
 * value that isn't what's actually on disk long-term. The next `readCacheFile()`
 * call re-stats and self-heals through the normal cache-miss path instead.
 */
function writeCacheFile(next: ModelCacheFile): void {
  const path = cachePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2));
  renameSync(tmp, path);
}

/**
 * Best-effort: persist the attempt stamp WITHOUT touching the (possibly
 * stale, still-useful) discovered tiers — UNLESS those tiers belong to a
 * different identity (fingerprint mismatch), in which case they're another
 * account's models and honesty is the static floor, so drop them. Its own
 * try/catch — an unwritable config dir must stay fail-open.
 */
function stampAttempt(fp: string): void {
  try {
    const prior = readCacheFile();
    const keepTiers = prior?.openai && typeof prior.openai === 'object' && prior.openai.fingerprint === fp ? prior.openai : undefined;
    const priorFetchedAt = keepTiers ? Date.parse(keepTiers.fetched_at) || 0 : 0;
    const attemptAt = new Date(Math.max(Date.now(), priorFetchedAt + 1)).toISOString();
    writeCacheFile({
      version: 1,
      ...(keepTiers ? { openai: keepTiers } : {}),
      last_attempt_at: attemptAt,
      last_attempt_fingerprint: fp,
    });
  } catch {
    // Module-state backoff still covers this process.
  }
}

export function _resetOpenAILatestForTests(): void {
  _refreshInFlight = null;
  _refreshInFlightFp = '';
  _warnedUnpriced = null;
  _lastAttemptAt = 0;
  _lastAttemptFp = '';
  _cacheMemo = null;
}

export interface RefreshOpts {
  env?: Record<string, string | undefined>;
  /** provider_base_urls.openai override; defaults to the official endpoint. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Test seam: bypass the TTL throttle. */
  force?: boolean;
}

/**
 * Refresh the discovery cache from `GET /v1/models`, at most once per TTL.
 * Best-effort by contract: never throws, never blocks longer than
 * FETCH_TIMEOUT_MS, no-ops without a key, with GBRAIN_MODEL_DISCOVERY=off, or
 * when a `gbrain setup` receipt recorded provider use as declined.
 * Call site: the gateway's discoverBeforeOpenAICall, once per reconfigure,
 * when an OpenAI-routed call is about to go out (#6607: never on engine
 * connect, so a brain that never calls OpenAI sends nothing).
 */
export async function refreshLatestOpenAIModels(opts: RefreshOpts = {}): Promise<void> {
  const disc = process.env.GBRAIN_MODEL_DISCOVERY;
  if (disc === 'off' || disc === '0') return;
  const env = opts.env ?? process.env;
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) return;

  const base = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  const fp = accountFingerprint(base, apiKey);
  const cacheFile = readCacheFile();
  const cached = cacheFile?.openai;
  const cachedObj = cached && typeof cached === 'object' ? cached : undefined;
  const hasFrontierField = !!(cachedObj && 'frontier_astra' in cachedObj);
  // TTL and backoff are per-identity: a key/endpoint switch within either
  // window must refresh immediately (the cached tiers/attempt belong to the
  // previous account). Pre-upgrade v1 entries without frontier_astra refresh
  // once so Sol-only accounts do not wait up to 24h for Astra discovery.
  if (!opts.force && cachedObj && cachedObj.fingerprint === fp && hasFrontierField
    && Date.now() - Date.parse(cachedObj.fetched_at) < CACHE_TTL_MS) return;
  const persistedAttempt = cacheFile?.last_attempt_fingerprint === fp
    ? Date.parse(cacheFile?.last_attempt_at ?? '') || 0 : 0;
  const moduleAttempt = _lastAttemptFp === fp ? _lastAttemptAt : 0;
  const legacyPreUpgradeStamp = !!(
    cachedObj && cachedObj.fingerprint === fp && !hasFrontierField
    && persistedAttempt > 0
    && persistedAttempt <= (Date.parse(cachedObj.fetched_at) || 0)
  );
  const effectivePersistedAttempt = legacyPreUpgradeStamp ? 0 : persistedAttempt;
  if (!opts.force && Date.now() - Math.max(moduleAttempt, effectivePersistedAttempt) < FAILURE_BACKOFF_MS) return;
  // A key in the environment is not consent: `gbrain setup` recorded provider
  // use as declined for this install, so discovery never contacts the account.
  // An unreadable record fails closed (no request).
  try { if (providerDeclineRecord()) return; } catch { return; }

  if (_refreshInFlight) {
    if (_refreshInFlightFp === fp) return _refreshInFlight;
    await _refreshInFlight;
    return refreshLatestOpenAIModels(opts);
  }
  _lastAttemptAt = Date.now();
  _lastAttemptFp = fp;
  _refreshInFlightFp = fp;
  _refreshInFlight = (async () => {
    try {
      const doFetch = opts.fetchImpl ?? fetch;
      const res = await doFetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) { stampAttempt(fp); return; }
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      const ids = (body.data ?? []).map((m) => m.id).filter((x): x is string => typeof x === 'string');
      if (ids.length === 0) { stampAttempt(fp); return; }
      const { tiers, newestUnpriced } = rankOpenAIChatModels(ids);
      if (newestUnpriced && _warnedUnpriced !== newestUnpriced) {
        _warnedUnpriced = newestUnpriced;
        process.stderr.write(
          `[models] OpenAI account offers ${newestUnpriced} but src/core/model-pricing.ts has no row for it — ` +
          `staying on the newest PRICED family so budget caps keep working. Add the pricing row to adopt it.\n`,
        );
      }
      const frontier = frontierModel('openai/frontier');
      const frontierAstra = ids.includes(frontier.slice('openai:'.length)) && canonicalLookup(frontier) !== undefined ? frontier : null;
      if (!tiers && frontierAstra === null) {
        // Non-empty model list with neither rankable priced chat tiers nor
        // frontier Astra: preserve same-account prior tiers and retry on the
        // normal failure backoff rather than overwriting the cache for 24h.
        stampAttempt(fp);
        return;
      }
      const nextTiers = tiers ?? (cachedObj && cachedObj.fingerprint === fp ? cachedObj.tiers : undefined);
      writeCacheFile({
        version: 1,
        openai: {
          ...(nextTiers ? { tiers: nextTiers } : {}),
          frontier_astra: frontierAstra,
          fetched_at: new Date().toISOString(),
          fingerprint: fp,
          ...(newestUnpriced ? { newest_unpriced: newestUnpriced } : {}),
        },
        last_attempt_at: new Date().toISOString(),
        last_attempt_fingerprint: fp,
      });
    } catch {
      // Fail-open: offline / 401 / abort / unwritable dir all keep the prior
      // state (stale cache or static fallback). Discovery never breaks a
      // connect. Persist the attempt stamp (best-effort) so the NEXT process
      // honors the backoff too.
      stampAttempt(fp);
    } finally {
      _refreshInFlight = null;
      _refreshInFlightFp = '';
    }
  })();
  return _refreshInFlight;
}
