/**
 * Retrieval Reflex — per-turn orchestrator (issue #1981, Layer 1).
 *
 * Glues the pure extractor to the engine-aware resolver ladder and returns the
 * context markdown to append to `systemPromptAddition`. Called from the context
 * engine's `assemble()` on every turn, so it is:
 *   - zero-candidate fast path: no brain touched when nothing is salient
 *   - fully fail-open: any error returns null (the turn never breaks)
 *   - time-bounded: a hard timeout caps the per-turn cost
 *
 * Two arms (2026-08 fix wave — parity with turn-context's Arm A):
 *
 *   window/turn ─ extract ──▶ Arm 1: resolve pointers ── withTimeout(1500ms)
 *        │                        │ (maxPointers budget, precision-biased)
 *        │                        ▼
 *        └──(windowed only)──▶ Arm 2: volunteerStage ── withTimeout(remaining)
 *                                 │ (wide probe resolve → 0.7 confidence gate,
 *                                 │  excludeSlugs = Arm 1's pointers; expiry
 *                                 ▼  falls back to the pointer-only block)
 *                        pointers text + volunteered section
 *
 * Arm 2 never wraps Arm 1's timeout: a slow volunteer resolve degrades to
 * pointers-only (today's behavior is the fail-open floor — a volunteer stall
 * must never discard already-resolved pointers).
 *
 * Resolver ladder (engine-aware — see plan D1/D9), shared by both arms:
 *   1. host-injected resolveEntities (ctx.brainQuery)   — any engine
 *   2. PGLite → serve resolve IPC socket                 — through the lock holder
 *   3. Postgres → cached direct connection              — multi-connection, safe
 *   4. else → disabled (policy skill carries; doctor reports it)
 */

import { proactiveEligibility } from '../eligibility/registry.ts';
import { renderTrustedInline } from '../eligibility/labels.ts';
import { PROACTIVE_CANONICAL_COMPLETENESS_CUE } from './turn-context-envelope.ts';
import { join } from 'node:path';
import { mkdirSync, appendFileSync } from 'node:fs';
import { gbrainPath, loadConfig, isEnvDisabled, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { OWNER_ONLY_READ_MODE_SINCE } from '../access/owner-only.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { withReadDeadline } from '../read-deadline.ts';
import {
  extractCandidates,
  extractCandidatesFromWindow,
  type EntityCandidate,
  type WindowTurn,
} from './entity-salience.ts';
import {
  resolveEntitiesToPointers,
  resolveKnownPages,
  DEFAULT_MAX_POINTERS,
  type PointerBlock,
} from './retrieval-reflex.ts';
import {
  volunteerStage,
  VOLUNTEER_DEFAULT_MAX_PAGES,
  VOLUNTEER_MAX_PAGES_CAP,
  type VolunteeredPage,
} from './volunteer.ts';
import { resolveViaIpc, resolveSocketPathForConfig, IPC_UNAVAILABLE } from './resolve-ipc.ts';
import type { ShownPage } from './kept-turns.ts';
import { loadContextModule } from './load-warning.ts';

/** Per-turn resolver options shared by every rung of the ladder. */
export interface ResolveEntitiesOpts {
  priorContextText?: string;
  maxPointers?: number;
  /** v0.43 (#2095): 'slug-only' under windowing — see ResolvePointersOpts. */
  suppression?: 'slug-and-title' | 'slug-only';
  /** v0.46.15: lexical-arms kill switch — see ResolvePointersOpts.lexicalArms. */
  lexicalArms?: boolean;
  /**
   * 2026-08 fix wave: marks the volunteer stage's WIDE UNGATED pool resolve.
   * Delivery-point loggers (the resolve-ipc binding's onDelivered) must skip
   * probe resolves — counting the pool as injected pointers would corrupt the
   * reflex channel's precision stats; gated survivors log once through the
   * volunteer-events sink instead. Host resolvers may ignore it (extra field);
   * an older serve ignores it too (accepted mixed-version stat noise, minor).
   */
  probe?: 'volunteer';
  /** Pages to read by exact slug; the resolvers gbrain runs itself then ignore the candidates. */
  slugs?: string[];
  /** Hears about a read the resolver answered without; only the direct Postgres path calls it. */
  onDegraded?: (stage: string, error: unknown) => void;
}

/**
 * Host capability shape (D1=A): candidates in, pointers out. Narrow by design.
 *
 * CONTRACT (red-team): a host resolver MUST honor `opts.suppression`. Under
 * windowing the orchestrator passes 'slug-only' — a resolver that keeps
 * applying the legacy title-whole-word rule will suppress every entity merely
 * mentioned in a prior window turn and silently disable the feature. Hosts
 * built against the pre-window contract should be upgraded or pinned to
 * `retrieval_reflex_window_turns: 1`. (A capability/version gate so the
 * orchestrator can detect a stale host is a filed TODO.)
 */
export type ResolveEntitiesFn = (
  candidates: EntityCandidate[],
  opts: ResolveEntitiesOpts,
) => Promise<PointerBlock | null>;

export interface ReflexParams {
  workspaceDir: string;
  /** The current turn's user text (drives extraction when no window is given). */
  currentUserText: string;
  /** Joined PRIOR turns + loaded page bodies — EXCLUDES the current turn (suppression). */
  priorContextText: string;
  /**
   * v0.43 (#2095): recent turns (oldest → newest, current turn last). When
   * present and the configured window is > 1, extraction widens to the last
   * N turns (assistant-introduced entities + named-antecedent follow-ups now
   * resolve) and suppression switches to slug-only (codex D7 — the title rule
   * would suppress every entity merely mentioned in a prior window turn).
   */
  windowTurns?: WindowTurn[];
  /** Host-provided resolver, if the OpenClaw plugin contract supplied one. */
  resolveEntities?: ResolveEntitiesFn;
}

/** Default extraction window (turns). 1 = legacy current-turn-only. */
export const DEFAULT_WINDOW_TURNS = 4;

export function windowTurnCount(cfg: GBrainConfig | null): number {
  // Env plane is read DIRECTLY here (mirroring reflexEnabled's direct
  // process.env read), not just via loadConfig's env→config mapping. When
  // there's no config file AND no DATABASE_URL, loadConfig() returns null and
  // drops that mapping entirely — so without this, the documented
  // GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS escape hatch would be silently
  // ignored and the window would fall back to the default of 4 (a real
  // config-less-environment bug, e.g. a clean CI shard with no brain).
  const env = process.env.GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS;
  if (env != null && env !== '') {
    const e = Number(env);
    if (Number.isFinite(e) && e >= 1) return Math.floor(e);
  }
  const n = cfg?.retrieval_reflex_window_turns;
  if (typeof n === 'number' && Number.isFinite(n) && n >= 1) return Math.floor(n);
  return DEFAULT_WINDOW_TURNS;
}

const TIMEOUT_MS = 1500; // generous per-turn ceiling; the work is usually <100ms
/**
 * Minimum remaining budget (ms) worth spending on the Arm 2 volunteer probe.
 * Below this, a resolve round-trip cannot realistically complete — skip the
 * arm rather than start work the timeout will immediately discard.
 */
const MIN_VOLUNTEER_BUDGET_MS = 50;

/**
 * File-plane + env gate. Default ON. DB-plane does NOT gate (assemble() is sync).
 *
 * 2026-08 fix wave (red-team): widened from the strict legacy parse
 * ('false'|'0' only) to the same robust negative family the child switches
 * (volunteer, lexical arms) honor — an operator disabling the WHOLE reflex
 * mid-incident with GBRAIN_RETRIEVAL_REFLEX=off used to get a silent no-op
 * while the same value worked on the children. Widening a disable-parse is
 * safe: no enabled-today value becomes disabled except intended negatives.
 */
export function reflexEnabled(cfg: GBrainConfig | null): boolean {
  const env = process.env.GBRAIN_RETRIEVAL_REFLEX;
  if (env != null && env !== '') return !isEnvDisabled(env);
  return cfg?.retrieval_reflex !== false;
}

/**
 * 2026-08 fix wave — kill switch for the volunteer arm (Arm 2). Default ON:
 * the volunteer layer has been default-on in the shipped claude-code
 * turn-context lane since v0.43; this is harness parity for the OpenClaw
 * lane, with the switch as the incident lever. Env above config (an operator
 * mid-incident may not be able to reach config), same robust negative parse
 * as lexicalArmsEnabled.
 */
export function volunteerEnabled(cfg: GBrainConfig | null): boolean {
  const env = process.env.GBRAIN_RETRIEVAL_REFLEX_VOLUNTEER;
  if (env != null && env !== '') return !isEnvDisabled(env);
  return cfg?.retrieval_reflex_volunteer !== false;
}

/**
 * v0.46.15 identity wave — kill switch for the lexical recall arms
 * (weak-candidate alias arm + surname arm). Default ON; same env-direct
 * pattern as reflexEnabled/windowTurnCount so a config-less environment
 * still honors the escape hatch.
 */
export function lexicalArmsEnabled(cfg: GBrainConfig | null): boolean {
  const env = process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS;
  // Shared isEnvDisabled parse (adversarial F11): the incident escape hatch —
  // an operator typing FALSE/off/no mid-incident must not get a silent no-op.
  // (reflexEnabled/windowTurnCount keep the stricter legacy parse.)
  if (env != null && env !== '') return !isEnvDisabled(env);
  return cfg?.retrieval_reflex_lexical_arms !== false;
}

function maxPointers(cfg: GBrainConfig | null): number {
  const n = cfg?.retrieval_reflex_max_pointers;
  return typeof n === 'number' && n > 0 ? n : DEFAULT_MAX_POINTERS;
}

export interface ReflexBuildResult {
  text: string | null;
  /** True when a timeout, IPC/engine unavailability, or error prevented a complete build. */
  degraded: boolean;
  /** The pages the text names. */
  pages?: ShownPage[];
}

const TIMEOUT_SENTINEL = Symbol('reflex_timeout');

async function withTimeoutSentinel<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT_SENTINEL> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof TIMEOUT_SENTINEL>((r) => {
        timer = setTimeout(() => r(TIMEOUT_SENTINEL), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Build the pointer-block markdown with completeness metadata so same-turn
 * memoizers never cache timed-out, partial, or failed builds. Never throws.
 */
export async function buildReflexAdditionWithMeta(params: ReflexParams): Promise<ReflexBuildResult> {
  try {
    const cfg = loadConfig();
    if (!reflexEnabled(cfg)) return { text: null, degraded: false };

    const windowN = windowTurnCount(cfg);
    const windowed = windowN > 1 && (params.windowTurns?.length ?? 0) > 0;
    const windowSlice = windowed ? params.windowTurns!.slice(-windowN) : null;
    const windowCandidates = windowSlice ? extractCandidatesFromWindow(windowSlice) : null;
    const candidates: EntityCandidate[] = windowCandidates ?? extractCandidates(params.currentUserText);
    if (!candidates.length) return { text: null, degraded: false };

    const opts: ResolveEntitiesOpts = {
      priorContextText: params.priorContextText,
      maxPointers: maxPointers(cfg),
      suppression: windowed ? 'slug-only' : 'slug-and-title',
      lexicalArms: lexicalArmsEnabled(cfg),
    };
    // The deadline goes to the database too: a lookup this turn stops waiting for must not keep a connection.
    const deadlineAt = Date.now() + TIMEOUT_MS;
    let degraded = false;
    const arm1 = await withTimeoutSentinel(
      withReadDeadline(deadlineAt, () => resolveWithStatus(params, cfg, candidates, opts)),
      TIMEOUT_MS,
    );
    // Past the deadline a read may have been ended or refused, and the resolver carries on without its rows.
    if (arm1 === TIMEOUT_SENTINEL || Date.now() >= deadlineAt) {
      return { text: null, degraded: true };
    }
    if (arm1.degraded) degraded = true;
    const block = arm1.block;
    const pointers = block?.pointers ?? [];

    let volunteered: VolunteeredPage[] = [];
    if (windowCandidates && windowSlice && volunteerEnabled(cfg)) {
      const remaining = deadlineAt - Date.now();
      if (remaining > MIN_VOLUNTEER_BUDGET_MS) {
        try {
          const v = await withTimeoutSentinel(
            withReadDeadline(deadlineAt, () => volunteerStage(
              (cands, ropts) => resolve(params, cfg, cands, ropts),
              windowCandidates,
              windowSlice.length,
              {
                excludeSlugs: new Set(pointers.map((p) => p.slug)),
                priorContextText: params.priorContextText,
                lexicalArms: opts.lexicalArms,
                maxPages: VOLUNTEER_DEFAULT_MAX_PAGES,
              },
            )),
            remaining,
          );
          if (v === TIMEOUT_SENTINEL || Date.now() >= deadlineAt) {
            degraded = true;
            volunteered = [];
          } else {
            volunteered = v ?? [];
          }
        } catch {
          // Arm 2 fails open to Arm 1 pointers while marking build degraded for caching.
          degraded = true;
          volunteered = [];
        }
      } else {
        degraded = true;
      }
    }

    if (!pointers.length && !volunteered.length) return { text: null, degraded };

    if (!params.resolveEntities && isPostgres(cfg)) {
      const engine = await getPostgresEngine(cfg);
      if (engine) {
        if (pointers.length) {
          const { logDeliveredReflexPointers } = await loadContextModule('src/core/context/retrieval-reflex.ts', () => import('./retrieval-reflex.ts'));
          logDeliveredReflexPointers(engine, pointers);
        }
        if (volunteered.length) {
          const { volunteerEventRowsFrom, logVolunteerEventsFireAndForget } = await loadContextModule('src/core/context/volunteer-events.ts', () => import('./volunteer-events.ts'));
          logVolunteerEventsFireAndForget(
            engine,
            volunteerEventRowsFrom(volunteered, { channel: 'openclaw' }),
          );
        }
      }
    }

    writeHeartbeat(cfg, pointers.length + volunteered.length);
    return { text: renderReflexAddition(block?.text ?? null, volunteered), degraded, pages: [...pointers, ...volunteered].map(shownPage) };
  } catch {
    return { text: null, degraded: true }; // fail-open: the live-context block still ships
  }
}

const PAGE_CHECK_TIMEOUT_MS = 2500;

export const shownPageKey = (p: { source_id: string; slug: string }): string => `${p.source_id}\u0000${p.slug}`;

function shownPage(p: { slug: string; source_id: string; display: string; synopsis: string; matchedNorm?: string; trust_tier?: string }): ShownPage {
  return { slug: p.slug, source_id: p.source_id, display: p.display, synopsis: p.synopsis,
    ...(p.matchedNorm ? { matchedNorm: p.matchedNorm } : {}), ...(p.trust_tier ? { trust_tier: p.trust_tier } : {}) };
}

/**
 * Which of these pages gbrain would still show now, read through the same ladder and
 * gates that showed them. A page missing from the map is deleted, private, withheld or
 * no longer resolvable. Null when the brain could not be asked. Through a serve the
 * requests keep the volunteer probe's shape, so it logs no delivery; a direct Postgres
 * connection logs elsewhere and asks for every page at once to save round trips.
 */
export async function pagesStillShown(params: Pick<ReflexParams, 'workspaceDir' | 'resolveEntities'>, pages: readonly ShownPage[]): Promise<Map<string, ShownPage> | null> {
  const wanted = [...new Map(pages.map((p) => [shownPageKey(p), p])).values()];
  const found = new Map<string, ShownPage>();
  if (!wanted.length) return found;
  try {
    const cfg = loadConfig();
    const direct = !params.resolveEntities && isPostgres(cfg);
    let failed = false;
    const ask = async (group: readonly ShownPage[], queries: (p: ShownPage) => string[], slugs?: string[]): Promise<void> => {
      const candidates = slugs ? [] : group.flatMap(queries).filter(Boolean).map((query) => ({ display: query, query }));
      if (!candidates.length && !slugs) return;
      const r = await resolveWithStatus({ ...params, currentUserText: '', priorContextText: '' }, cfg, candidates, {
        maxPointers: direct ? candidates.length * 10 : VOLUNTEER_MAX_PAGES_CAP * 2,
        suppression: 'slug-only', lexicalArms: false, probe: 'volunteer', ...(slugs ? { slugs } : {}), onDegraded: () => { failed = true; },
      }, PAGE_CHECK_TIMEOUT_MS);
      if (r.degraded || failed) throw new Error('page check unavailable');
      for (const p of r.block?.pointers ?? []) found.set(shownPageKey(p), shownPage(p));
    };
    const askAll = async (list: readonly ShownPage[], size: number, queries: (p: ShownPage) => string[]) => {
      for (let i = 0; i < list.length; i += size) await ask(list.slice(i, i + size), queries);
    };
    const done = await withTimeoutSentinel((async () => {
      if (!params.resolveEntities) await ask(wanted, () => [], wanted.map((p) => p.slug));
      // An older serve finds nothing by slug, and a host's own resolver only knows names, so what is missing is asked for by name.
      await askAll(wanted.filter((p) => !found.has(shownPageKey(p))), direct ? wanted.length : VOLUNTEER_MAX_PAGES_CAP, (p) => [p.slug.slice(p.slug.lastIndexOf('/') + 1)]);
      // A slug the resolver cannot match by its tail (accents, dots, another script) is asked for by the names that found it.
      const missing = wanted.filter((p) => !found.has(shownPageKey(p)));
      await askAll(missing, direct ? wanted.length : 1, (p) => [p.display, p.matchedNorm ?? '']);
    })(), PAGE_CHECK_TIMEOUT_MS);
    return done === TIMEOUT_SENTINEL ? null : found;
  } catch { // silent-read-ok: null tells the caller the pages could not be confirmed, so their text is left out this turn
    return null;
  }
}

/**
 * Build the pointer-block markdown for this turn, or null to inject nothing.
 * Never throws.
 */
export async function buildReflexAddition(params: ReflexParams): Promise<string | null> {
  return (await buildReflexAdditionWithMeta(params)).text;
}

/**
 * Compose the final markdown: Arm 1's pointer block (pre-rendered) plus the
 * volunteered section in turn-context's exact idiom (the two lanes must not
 * drift in wire shape).
 */
export function renderReflexAddition(
  pointerText: string | null,
  volunteered: VolunteeredPage[],
): string | null {
  if (!volunteered.length) return pointerText;
  const lines: string[] = pointerText ? [pointerText, ''] : [];
  lines.push('## Brain pages the brain volunteers');
  if (!pointerText?.includes(PROACTIVE_CANONICAL_COMPLETENESS_CUE)) {
    lines.push(PROACTIVE_CANONICAL_COMPLETENESS_CUE);
  }
  for (const v of volunteered) {
    const syn = v.trust_tier ? ` — ${renderTrustedInline(v.synopsis, { trust_tier: v.trust_tier, origin: v.origin ?? 'legacy' })}` : v.synopsis ? ` — ${v.synopsis}` : '';
    lines.push(`- **${v.display}** → \`${v.slug}\` (${v.confidence.toFixed(2)}, ${v.rationale})${syn}`);
  }
  return lines.join('\n');
}

async function resolveWithStatus(
  params: ReflexParams,
  cfg: GBrainConfig | null,
  candidates: EntityCandidate[],
  opts: ResolveEntitiesOpts,
  ipcTimeoutMs?: number,
): Promise<{ block: PointerBlock | null; degraded: boolean }> {
  if (params.resolveEntities) {
    return { block: await params.resolveEntities(candidates, opts), degraded: false };
  }
  if (cfg?.engine === 'pglite' && cfg.database_path) {
    const sock = resolveSocketPathForConfig(cfg);
    if (!sock) return { block: null, degraded: true };
    const r = await resolveViaIpc(sock, { candidates, ...opts }, ipcTimeoutMs ? { timeoutMs: ipcTimeoutMs } : {});
    return r === IPC_UNAVAILABLE ? { block: null, degraded: true } : { block: r, degraded: false };
  }
  if (isPostgres(cfg)) {
    const engine = await getPostgresEngine(cfg);
    if (!engine) return { block: null, degraded: true };
    const { resolveSourceId } = await loadContextModule('src/core/source-resolver.ts', () => import('../source-resolver.ts'));
    const sourceId = await resolveSourceId(engine, null, params.workspaceDir);
    const eligibility = await proactiveEligibility({ engine }, 'context_engine');
    return {
      block: opts.slugs ? await resolveKnownPages(engine, sourceId, opts.slugs, { eligibility }) : await resolveEntitiesToPointers(engine, sourceId, candidates, { ...opts, eligibility }),
      degraded: false,
    };
  }
  return { block: null, degraded: false };
}

async function resolve(
  params: ReflexParams,
  cfg: GBrainConfig | null,
  candidates: EntityCandidate[],
  opts: ResolveEntitiesOpts,
): Promise<PointerBlock | null> {
  return (await resolveWithStatus(params, cfg, candidates, opts)).block;
}

export function isPostgres(cfg: GBrainConfig | null): boolean {
  if (cfg?.engine === 'postgres') return true;
  // engine unset but a database_url present → postgres (createEngine default).
  return !cfg?.engine && !!cfg?.database_url;
}

/**
 * Cathedral 5 — narrow EXPORTED accessor for the ladder's rung-3 cached
 * direct-Postgres connection (the checkpoint step in context-engine.ts's
 * compact() shares the SAME process-singleton — never a second connection,
 * never a duplicated cache). Returns null off-Postgres or during the
 * connect-failure cooldown.
 */
export async function getDirectPostgresEngine(cfg: GBrainConfig | null): Promise<BrainEngine | null> {
  if (!isPostgres(cfg)) return null;
  return getPostgresEngine(cfg);
}

// ── Postgres process-singleton ──────────────────────────────────────────
// One connection per process, reused across sessions/turns. Avoids the
// connection-multiplication a per-session open would cause (Codex finding).
/** One database's connection: the engine, the one still connecting, and a cooldown so a transient connect failure doesn't storm. */
interface PgConnection { url: string | undefined; engine: BrainEngine | null; pending: Promise<BrainEngine | null> | null; failedUntil: number }
let _pg: PgConnection | null = null;

/**
 * The connection with its schema version recorded: connectEngine records it for every other command, and without it a
 * brain that has held an owner-only source shows no page at all. This connection never migrates the brain, and before
 * OWNER_ONLY_READ_MODE_SINCE the brain's own functions miss some pages made from owner-only ones, so an older version
 * counts as unknown. An unknown version is read again on the next turn.
 */
async function getPostgresEngine(cfg: GBrainConfig | null): Promise<BrainEngine | null> {
  const engine = await connectPostgresEngine(cfg);
  if (engine && schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine, OWNER_ONLY_READ_MODE_SINCE);
  return engine;
}

/** The connection to the database the settings name. One for another database is closed, and a caller still waiting for it gets null. */
async function connectPostgresEngine(cfg: GBrainConfig | null): Promise<BrainEngine | null> {
  const url = cfg?.database_url;
  if (_pg?.url !== url) void disposeReflex();
  const conn = _pg ??= { url, engine: null, pending: null, failedUntil: 0 };
  if (conn.engine) return conn.engine;
  if (Date.now() < conn.failedUntil) return null;
  return conn.pending ??= (async () => {
    try {
      const { createEngine } = await loadContextModule('src/core/engine-factory.ts', () => import('../engine-factory.ts'));
      const engineConfig = {
        engine: 'postgres' as const,
        database_url: url,
        database_path: cfg?.database_path,
        // A pool of its own: db.ts's shared one would move a turn still reading this brain to the next brain. The plugin's
        // adapter sizes its own (GBRAIN_POOL_SIZE, else 4).
        poolSize: 4,
      };
      const { readFtsLanguageStamp } = await loadContextModule('src/core/fts-language-stamp.ts', () => import('../fts-language-stamp.ts'));
      const { setBrainFtsLanguage } = await loadContextModule('src/core/fts-language.ts', () => import('../fts-language.ts'));
      const engine = await createEngine(engineConfig);
      await engine.connect(engineConfig);
      const lang = await readFtsLanguageStamp(engine).catch(async e => { await engine.disconnect().catch(() => {}); throw e; });
      if (_pg !== conn) { await engine.disconnect(); return null; }
      if (lang) setBrainFtsLanguage(lang);
      conn.engine = engine;
      return engine;
    } catch {
      conn.failedUntil = Date.now() + 60_000; // 60s cooldown
      return null;
    } finally {
      conn.pending = null;
    }
  })();
}

/**
 * Warm the Postgres connection ahead of the first salient turn (called by the
 * context-engine factory). No-op for PGLite/host paths. Fire-and-forget.
 */
export function warmReflex(): void {
  try {
    const cfg = loadConfig();
    if (reflexEnabled(cfg) && isPostgres(cfg)) void getPostgresEngine(cfg);
  } catch {
    /* best effort */
  }
}

/** Dispose the cached Postgres connection (tests + clean shutdown). */
export async function disposeReflex(): Promise<void> {
  const old = _pg;
  _pg = null;
  try { await old?.engine?.disconnect(); } catch { /* noop */ } // one still connecting closes itself
}

function writeHeartbeat(cfg: GBrainConfig | null, count: number): void {
  try {
    const dir = gbrainPath('integrations', 'retrieval-reflex');
    mkdirSync(dir, { recursive: true });
    const engine = cfg?.engine ?? 'unknown';
    appendFileSync(
      join(dir, 'heartbeat.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), event: 'inject', pointers: count, engine }) + '\n',
    );
  } catch {
    /* heartbeat is advisory; never block the turn */
  }
}


