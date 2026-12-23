/**
 * Source resolution for CLI commands (v0.18.0).
 *
 * Resolution priority (highest first):
 *   1. Explicit --source <id> flag (caller passes this as `explicit`)
 *   2. GBRAIN_SOURCE env var
 *   3. .gbrain-source dotfile in CWD or any ancestor directory
 *   4. Registered source whose local_path contains CWD
 *   5. Brain-level default via `gbrain sources default <id>`
 *   6. Literal 'default' (backward compat for pre-v0.17 brains)
 *
 * This helper is shared by the sources CLI, future sync/extract/query
 * commands (Steps 4/5), and the operation layer (Step 2+).
 */

import { existsSync, readFileSync, lstatSync, type Stats } from 'fs';
import { syncDispatchRow } from './sync-dispatch-read.ts';
import { join, dirname, isAbsolute, resolve } from 'path';
import type { BrainEngine } from './engine.ts';
import { requestSnapshotRead } from './config-snapshot.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { opError, type ExplicitReadBinding, type OperationError } from './ops/contract.ts';
import { isSourceFederated, parseSourceConfig } from './sources-load.ts';
import { SOURCE_ID_RE, isValidSourceId, ALL_SOURCES } from './source-id.ts';
import { isTrustedDotfile, realpathOrResolve, realpathOrResolveAsync } from './path-confine.ts';
import { noteResolvedSource } from './fix-routing.ts';
import { hookSessionCwd } from './session-cwd.ts';
import { sortSourcesById } from './source-rows.ts';
import { STORAGE_ROLE } from './storage-manifest/door.ts';
import { isConnectorSourceKind } from './persistence/connector-kinds.ts';
import { countDefaultSourceSplit } from './engine-sql/sources.ts';
import { isMissingSchemaObject } from './utils.ts';

// Re-export so scope-resolution call sites can import the sentinel from
// either module (#1712).
export { ALL_SOURCES };

const DOTFILE = '.gbrain-source';

/** A caller-selected source id is invalid, missing, or archived. */
export class SourceTargetError extends Error {
  /** #13509: set when a setting, not the caller, named the source: what the user can do about that setting. */
  constructor(message: string, readonly pinned?: string) {
    super(message);
    this.name = 'SourceTargetError';
  }
}

/** What names an unavailable source when the caller didn't, and both ways out. */
function pinnedSourceAdvice(id: string, tier: 'dotfile' | 'local_path' | 'brain_default'): string {
  const restore = `If it was archived, \`gbrain sources restore ${id}\` brings it back.`;
  if (tier === 'brain_default') {
    return `It is this brain's default source, set as sources.default. ${restore} Otherwise choose another with \`gbrain sources default\` and an id from \`gbrain sources list\`, or clear the setting with \`gbrain config unset sources.default\`.`;
  }
  return tier === 'dotfile'
    ? `A ${DOTFILE} file in this folder or above it names it. ${restore} Otherwise change or delete that file.`
    : `This folder belongs to it. ${restore} Otherwise work from another folder.`;
}

// Canonical SOURCE_ID_RE imported from `source-id.ts` (single source of truth).
// Re-exported below as `__testing.SOURCE_ID_RE` for legacy test imports.
// Two validator shapes per codex r2 P1-F:
//   - `isValidSourceId(s)`: boolean — used by tiers that silently fall through
//     on invalid input (dotfile tier 3, brain_default tier 5)
//   - explicit throw — used by tiers that must reject loudly with a tailored
//     message (explicit `--source` flag tier 1, GBRAIN_SOURCE env tier 2).
//     Tier-specific messages are clearer than the generic assertValidSourceId
//     error, so the throws stay inline.

/** GBRAIN_SOURCE for this resolution: a caller-supplied value (even unset) wins over this process's env. */
function ambientSourceEnv(opts: { env?: string }): string | undefined {
  return Object.hasOwn(opts, 'env') ? opts.env : process.env.GBRAIN_SOURCE;
}

export function readDotfileWalk(startDir: string): string | null {
  let dir = resolve(startDir);
  // Guard against infinite loops on malformed paths.
  for (let i = 0; i < 50; i++) {
    const candidate = join(dir, DOTFILE);
    // lstatSync (NOT statSync) so a planted symlink is seen here, not silently
    // followed-then-trusted. Any stat error (ENOENT / permission) → skip this
    // candidate and keep walking (fail-closed). On a multi-user host an
    // attacker who can write a shared ancestor dir could otherwise plant a
    // forged `.gbrain-source`; `isTrustedDotfile` refuses symlinks,
    // foreign-owned, and world-writable files (#418).
    let st: Stats | null = null;
    try { st = lstatSync(candidate); } catch { st = null; }
    if (st && isTrustedDotfile(st)) {
      try {
        const content = readFileSync(candidate, 'utf8').trim().split('\n')[0].trim();
        // Silent-fallback tier per codex P1-F: invalid dotfile content
        // (legacy ids with underscores, hand-edits with whitespace, etc.)
        // falls through to the next tier instead of throwing. The CLI's
        // explicit/env tiers throw; dotfiles are operator-edited and the
        // forgiving behavior preserves the resolver's existing semantics.
        if (isValidSourceId(content)) return content;
      } catch {
        // Unreadable dotfile — skip and keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  return null;
}

/**
 * Resolve the source id for a CLI command.
 *
 * @param engine  Connected brain engine (for sources table lookups).
 * @param explicit  The --source <id> flag value, if the caller parsed one.
 * @param cwd  The working directory to walk for .gbrain-source. Defaults
 *             to process.cwd(). Exposed for testability.
 * @returns  The resolved source id. Falls back to 'default' if no other
 *           signal is present. Never returns null — every command must
 *           target exactly one default source.
 * @throws  If the resolved id doesn't correspond to a registered source
 *          (prevents silently writing to a nonexistent source and bloating
 *          pages with a dead FK).
 */
/**
 * Tier-4 shared core: "registered source whose local_path contains CWD",
 * longest-prefix-wins. Realpaths BOTH sides (not bare resolve) so a
 * symlinked CWD can't forge a prefix match against a registered local_path
 * it doesn't really live under (codex #9); `realpathOrResolveAsync` falls
 * back to lexical resolve() for a stale registration whose path no longer
 * exists.
 *
 * All N `local_path` realpaths (plus cwd's) resolve via `Promise.all`
 * (#4091-class fix): a synchronous `realpathSync` loop blocks the event
 * loop for the FULL duration of every call in sequence, so wrapping the
 * sync calls in `Promise.all` doesn't parallelize anything — a single slow
 * or interrupted filesystem path (network mount, macOS on-access security
 * scan, degraded disk) still serializes the whole tier behind itself times
 * the registered-source count. The async realpath here truly overlaps I/O
 * across sources, so the tier's cost is bounded by the SLOWEST single
 * source, not their sum.
 *
 * Shared by `resolveSourceId` and `resolveSourceWithTier` so the two
 * resolution-chain entry points can't drift on this tier (mirrors how
 * `pickSoleNonDefaultSource` is already shared for tier 5.5).
 */
async function resolveRegisteredPathMatch(
  registered: RegisteredSource[],
  cwd: string,
): Promise<{ id: string; path: string; pathLen: number } | null> {
  registered = registered.filter(r => isAbsolute(r.local_path));
  if (registered.length === 0) return null;
  const [cwdResolved, resolvedPaths] = await Promise.all([
    realpathOrResolveAsync(cwd),
    Promise.all(registered.map(r => realpathOrResolveAsync(r.local_path))),
  ]);
  // #3880: ACTIVE sources win the prefix match — an archived (deeper)
  // registration must not shadow an active parent source. When cwd lands
  // ONLY in archived trees, the caller's assertSourceExists still throws
  // (explicit unavailable target — never silent continuation). The paths
  // are already resolved above, so the tiering is a pure in-memory pass.
  for (const archivedTier of [false, true]) {
    let best: { id: string; path: string; pathLen: number } | null = null;
    for (let i = 0; i < registered.length; i++) {
      if ((registered[i].archived === true) !== archivedTier) continue;
      const p = resolvedPaths[i];
      if (cwdResolved === p || cwdResolved.startsWith(p + '/')) {
        if (!best || p.length > best.pathLen) {
          best = { id: registered[i].id, path: p, pathLen: p.length };
        }
      }
    }
    if (best) return best;
  }
  return null;
}

/**
 * Tier 4 alone: the active registered source whose local_path contains `cwd` (deepest wins, an archived registration
 * never shadows an active parent), or null. The deferred corpus-session resolution accepts only this evidence (#7868).
 */
export async function resolveRegisteredLocalPathSource(engine: BrainEngine, cwd: string): Promise<string | null> {
  const registered = await listRegisteredLocalPathSources(engine);
  const best = await resolveRegisteredPathMatch(registered, cwd);
  return best && registered.find(r => r.id === best.id)?.archived !== true ? best.id : null;
}

export async function resolveSourceId(
  engine: BrainEngine,
  explicit: string | null | undefined,
  cwd: string = hookSessionCwd(),
  // Local IPC already evaluated the client's flag/env/dotfile tiers. The
  // owner's environment must never redirect that client's unscoped request.
  // `env` stands in for GBRAIN_SOURCE when a resident serve resolves for a
  // CLI caller (the warm CLI socket): the caller's value, never the serve's.
  opts: { skipLocalSignals?: boolean; env?: string } = {},
): Promise<string> {
  const id = await resolveSourceIdChain(engine, explicit, cwd, opts);
  if (!opts.skipLocalSignals) noteResolvedSource(id);
  return id;
}

/** GBRA-133: `seen.registered` receives the tier-4 listing when the chain reached it, so a caller needs no second read of it. */
async function resolveSourceIdChain(
  engine: BrainEngine,
  explicit: string | null | undefined,
  cwd: string,
  opts: { skipLocalSignals?: boolean; env?: string },
  seen: { registered?: RegisteredSource[] } = {},
): Promise<string> {
  // 1. Explicit flag wins. The __all__ sentinel passes through verbatim
  //    (#1712) — it is not a source id, so it skips both the regex and
  //    assertSourceExists; sourceScopeOpts gives it span-everything semantics.
  if (explicit) {
    if (explicit === ALL_SOURCES) return ALL_SOURCES;
    if (!SOURCE_ID_RE.test(explicit)) {
      throw new SourceTargetError(`Invalid --source value "${explicit}". Must match [a-z0-9-]{1,32}.`);
    }
    await assertSourceExists(engine, explicit);
    return explicit;
  }

  // 2. Env var. Same __all__ pass-through (#2140).
  const env = opts.skipLocalSignals ? undefined : ambientSourceEnv(opts);
  if (env && env.length > 0) {
    if (env === ALL_SOURCES) return ALL_SOURCES;
    if (!SOURCE_ID_RE.test(env)) {
      throw new SourceTargetError(`Invalid GBRAIN_SOURCE value "${env}". Must match [a-z0-9-]{1,32}.`);
    }
    await assertSourceExists(engine, env);
    return env;
  }

  // 3. .gbrain-source dotfile walk-up.
  const dotfile = opts.skipLocalSignals ? null : readDotfileWalk(cwd);
  if (dotfile) {
    await assertSourceExists(engine, dotfile, 'dotfile');
    return dotfile;
  }

  // 4. Registered source whose local_path contains CWD.
  //    Uses longest-prefix match so nested-path configurations (e.g.
  //    gstack at ~/gstack + plans at ~/gstack/plans) pick the deepest.
  //    #3880 active-over-archived tiering + parallel realpath both live in
  //    the shared resolveRegisteredPathMatch helper.
  // GBRA-133: tier 5's config read is independent of the listing, so it is sent with it (unused when tier 4 wins).
  const defaultRead = engine.getConfig('sources.default');
  defaultRead.catch(() => {});
  const registered = seen.registered = await listRegisteredLocalPathSources(engine);
  const best = await resolveRegisteredPathMatch(registered, cwd);
  if (best) {
    // A local_path registration can outlive source archival. Treat landing in
    // that tree as an explicit unavailable target, never as permission to
    // continue writing through an archived source id.
    await assertSourceExists(engine, best.id, 'local_path');
    return best.id;
  }

  // 5. Brain-level default.
  // Silent-fallback tier per codex P1-F: an invalid `sources.default` config
  // value (operator hand-edit gone wrong, legacy underscore id) falls through
  // to tier 6 rather than throwing. Resolver stays robust to bad config.
  const globalDefault = await defaultRead;
  if (globalDefault && isValidSourceId(globalDefault)) {
    await assertSourceExists(engine, globalDefault, 'brain_default');
    return globalDefault;
  }

  // 5.5. Single-non-default-source convenience (v0.41.13, #1434).
  //      When NO brain_default is set AND exactly one registered source has
  //      local_path set AND it isn't 'default', route there. This closes
  //      the "532 silent edit failures" bug class where users with a single
  //      Vault-mounted source ran `gbrain sync` without --source and routed
  //      to source_id='default' (which held 0 pages). Conservative: fires
  //      only when there's literally one option AND 'default' is empty
  //      (#3070) — multi-source brains and established default corpora
  //      still require explicit --source or sources.default.
  //
  //      Placed AFTER brain_default per codex review: a user who explicitly
  //      set sources.default has stated intent, that wins over auto-routing.
  const soleNonDefault = await pickSoleNonDefaultSource(engine);
  if (soleNonDefault) return soleNonDefault;

  // 6. Fallback: the seeded 'default' source. Always exists post-migration
  //    v16 so this is a safe terminal.
  return 'default';
}

/**
 * Engine-free tiers (1-3) of the resolution chain: explicit flag →
 * GBRAIN_SOURCE env → .gbrain-source dotfile walk. Used by the thin-client
 * CLI path (#2098), which has no local engine to run tiers 4-6 or
 * assertSourceExists against — the remote server enforces existence + grant.
 * Returns null when no engine-free tier fires.
 */
export function resolveSourceIdEngineFree(
  explicit: string | null | undefined,
  cwd: string = hookSessionCwd(),
  opts: { env?: string } = {},
): string | null {
  if (explicit) {
    if (explicit === ALL_SOURCES) return ALL_SOURCES; // #1712 sentinel pass-through
    if (!SOURCE_ID_RE.test(explicit)) {
      throw new Error(`Invalid --source value "${explicit}". Must match [a-z0-9-]{1,32}.`);
    }
    return explicit;
  }
  const env = ambientSourceEnv(opts);
  if (env && env.length > 0) {
    if (env === ALL_SOURCES) return ALL_SOURCES; // #2140 sentinel pass-through
    if (!SOURCE_ID_RE.test(env)) {
      throw new Error(`Invalid GBRAIN_SOURCE value "${env}". Must match [a-z0-9-]{1,32}.`);
    }
    return env;
  }
  return readDotfileWalk(cwd);
}

/**
 * Returns the id of the SINGLE registered non-default source with a
 * local_path, when exactly one such row exists. Returns null when:
 *   - zero non-default sources are registered (fresh install)
 *   - 2+ non-default sources are registered (ambiguous — user must pick)
 *   - the only non-default source has a NULL local_path (no on-disk shape)
 *   - the only registered source IS 'default'
 *   - 'default' holds any page, live or soft-deleted (#3070 / #11856): the
 *     tier's charter is rescuing brains whose 'default' is EMPTY (#1434's
 *     "532 silent edit failures"); when 'default' is actively used,
 *     auto-routing would hijack every bare `put`/`capture`/`sync` into the
 *     sole side-source, so the resolver falls through to seed_default and
 *     the user must pick via --source / sources.default. The flip prints a
 *     one-line stderr warning naming both sides (suppressed by
 *     GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE=1) so the reroute is diagnosable.
 *
 * Excludes archived sources (`archived = false`) so a soft-deleted source
 * doesn't auto-resolve, and auxiliary/non-knowledge sources via
 * `isAuxiliaryNonKnowledgeSourceConfig` (storage manifest, dedicated
 * personal_skills/shared_skills sources, API connector archives, guest
 * sources, and qm_scope sources). Code-strategy repos and read-only mirrors
 * stay eligible so single-code-repo (`code-*`, `sync`) and single-mirror
 * (`sync`) brains keep auto-routing. Shared by `resolveSourceId` and
 * `resolveSourceWithTier` so the heuristic can't drift between the two entry
 * points.
 *
 * NOTE (#2928): this tier deliberately does NOT consult config.federated —
 * `--no-federated` governs READ mixing, not write routing, and unqualified
 * `sync`/`import` on a single-vault brain must keep landing in the vault
 * (#1434, pinned by test/sync-sole-non-default-routing.test.ts). The
 * unfederate read fix lives in `localFederatedSourceIds` below.
 */
/**
 * #3880: list registered local_path sources WITH their archived flag so the
 * tier-4 cwd prefix match can prefer active sources. The archived column is
 * v34+ — fall back to the column-less query on older brains (rows then carry
 * no `archived` key and are treated as active, the pre-v34 behavior).
 */
type RegisteredSource = { id: string; local_path: string; archived?: boolean };

async function listRegisteredLocalPathSources(
  engine: BrainEngine,
): Promise<RegisteredSource[]> {
  const pending = requestSourceRows(engine);
  const request = pending && await pending;
  if (request) return request.filter(row => row.local_path !== null).map(({ id, local_path, archived }) => ({ id, local_path: local_path!, archived }));
  try {
    return await engine.listLocalPathSources();
  } catch (err) {
    rethrowCapabilityRefusal(err);
    // A brain older than the `archived` column: every source with a path, without the flag (all treated as active).
    return (await legacySourceRows(engine)).filter(row => row.local_path !== null).map(({ id, local_path, archived }) => ({ id, local_path: local_path!, archived }));
  }
}

/**
 * Every source row through `listSourceRecords`, which re-reads a brain older than the `archived` column with the
 * columns it has. The resolver's fallback after the routing read fails (an old schema, or any other failure such as a
 * timeout): rows carry the archived flag whenever the brain has the column, and every caller drops an archived source.
 */
async function legacySourceRows(engine: BrainEngine): Promise<Array<{ id: string; local_path: string | null; config: unknown; archived?: boolean }>> {
  return (await engine.listSourceRecords()).map(({ id, local_path, config, archived }) => ({ id, local_path, config, archived }));
}

/**
 * Every source row in one statement, once per request config snapshot (#7147): a CLI read or an MCP request resolves
 * its source through tier 4, tier 5.5 and the federated set, three reads of a table that does not change under one
 * read. Each row also carries tier 5.5's emptiness guard (`default_has_pages`), so the request pays one round trip.
 * Undefined without an open snapshot (no await, so a live read keeps its timing) and null on a brain older than
 * the `archived` column; the callers then read live.
 */
function isAbortOrDeadlineError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown };
  return e.name === 'AbortError' || e.name === 'StatementDeadlineError' || e.name === 'ReadDeadlineError';
}

function isLegacyPagesProbeFailure(err: unknown): boolean {
  if (isMissingSchemaObject(err, 'table', 'pages')) return true;
  if (isMissingSchemaObject(err, 'column', ['source_id', 'deleted_at'])) return true;
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code !== undefined && e.code !== null && String(e.code) !== '') return false;
  const message = typeof e.message === 'string' ? e.message : '';
  return /\b(?:relation\s+"?pages"?|no such table:\s*pages|no such column:\s*(?:source_id|deleted_at))\b/i.test(message);
}

function requestSourceRows(
  engine: BrainEngine,
): Promise<Array<{ id: string; local_path: string | null; archived: boolean; config: unknown; default_has_pages: boolean }> | null> | undefined {
  // A capability refusal or cancelled/expired deadline is not an old brain: it propagates instead of turning into a silent live-read fallback.
  return requestSnapshotRead(engine, 'sources', () => engine.listSourceRoutingRows().catch((err: unknown) => {
    rethrowCapabilityRefusal(err);
    if (isAbortOrDeadlineError(err)) throw err;
    return null;
  }));
}

const AUXILIARY_SKILL_SOURCE_KINDS: ReadonlySet<unknown> = new Set([
  'personal_skills',
  'shared_skills',
]);

/**
 * True when a source's config marks an auxiliary or non-knowledge source that
 * must never act as the brain's implicit `sole_non_default` target (nor crowd
 * out a real sole knowledge source or false-trigger `sourceGuardBlocksWrite`
 * on `seed_default`):
 *   - `role === 'storage_manifest'` (storage shelf — written only by storage verbs)
 *   - `kind === 'personal_skills' | 'shared_skills'` (skills-only sources — hold
 *     skill bundles, not knowledge pages; #13025)
 *   - `isConnectorSourceKind(kind)` (external API connector archives)
 *   - `guest === true | 'true'` (untrusted external guest sources)
 *   - `qm_scope === true | 'true'` (isolated attestation scope sources)
 *
 * Deliberately excludes `strategy === 'code'` and `mirror_read_only` so
 * single-code-repo brains (bare `gbrain code-*` and `gbrain sync`) and
 * single-mirror brains (bare `gbrain sync`) keep auto-routing via
 * `sole_non_default`; those stay filtered only in
 * `isNonWritableCodeOrMirrorSource` for `detectNonCanonicalDuplicateCheckout`.
 */
export function isAuxiliaryNonKnowledgeSourceConfig(config: unknown): boolean {
  if (!config) return false;
  const cfg = parseSourceConfig(config);
  return cfg.role === STORAGE_ROLE
    || AUXILIARY_SKILL_SOURCE_KINDS.has(cfg.kind)
    || isConnectorSourceKind(cfg.kind)
    || cfg.guest === true
    || cfg.guest === 'true'
    || cfg.qm_scope === true
    || cfg.qm_scope === 'true';
}

async function pickSoleNonDefaultSource(
  engine: BrainEngine,
  opts: { quiet?: boolean } = {},
): Promise<string | null> {
  // GBRA-133: one statement lists the sources and carries the emptiness guard's answer (`default_has_pages`), from the
  // request snapshot when one is open, else read live. A brain older than the `archived` column (v34, v0.26.5) falls
  // back to every source with a path, as the pre-v34 query did, and reads the guard from the page split.
  const pending = requestSourceRows(engine);
  let routing = pending && await pending;
  if (!pending) {
    try {
      routing = await engine.listSourceRoutingRows();
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (isAbortOrDeadlineError(err)) throw err;
    }
  }
  const rows: Array<{ id: string; config?: unknown }> = routing
    ? routing.filter(row => row.local_path !== null && row.id !== 'default' && row.archived === false
      && !isAuxiliaryNonKnowledgeSourceConfig(row.config))
    : (await legacySourceRows(engine)).filter(row => row.local_path !== null && row.id !== 'default' && row.archived !== true
      && !isAuxiliaryNonKnowledgeSourceConfig(row.config)).map(({ id, config }) => ({ id, config }));
  const listed = routing;
  const defaultHasPages = (): Promise<boolean> => listed
    ? Promise.resolve(listed.some(row => row.default_has_pages))
    : typeof engine.countSourcePages === 'function'
      ? engine.countSourcePages('default', { includeDeleted: true }).then(count => count > 0)
      : engine.countDefaultSourceSplit().then(split => split.defaultPages > 0);
  if (rows.length !== 1) return null;
  // #3070 / #11856 emptiness guard: fire only when 'default' holds no pages (live or soft-deleted).
  try {
    if (await defaultHasPages()) {
      // The flip must not be silent: one stray page in 'default' reroutes
      // every bare command away from the sole side-source, and the user
      // hunts for "lost" writes. One stderr line names both sides so the
      // misroute is diagnosable; same suppression knob as the routing nudge.
      // GST-2732: a federated side source is in default search already, so the routing loses nothing and stays quiet.
      const federated = (parseSourceConfig(rows[0].config) as { federated?: unknown }).federated === true;
      const flip = formatSoleNonDefaultFlip(rows[0].id);
      if (!opts.quiet && !federated && flip !== null) console.error(flip);
      return null;
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isAbortOrDeadlineError(err) || !isLegacyPagesProbeFailure(err)) throw err;
    // An exotic/legacy brain missing `pages` or its columns — keep the
    // pre-guard routing rather than breaking resolution outright.
  }
  return rows[0].id;
}

/**
 * Once-per-process (per stale id) latch for the stale `sources.default`
 * warning below, so bulk callers don't spam stderr. Reset seam exported via
 * `__testing.resetStaleImplicitDefaultWarnings`.
 */
const warnedStaleImplicitDefaults = new Set<string>();

/**
 * Source id that represents the brain's implicit default target for a bare
 * local command (#4700). Unlike resolveSourceWithTier(), this deliberately
 * ignores env, dotfile, cwd, and local_path tiers so callers can distinguish
 * the canonical default-like source from an explicit/path-scoped source cycle.
 *
 * Fail-open on a STALE `sources.default` (the configured source was deleted
 * or archived after the config row was set): tier-5 posture, same as
 * resolveSourceId's brain_default tier being silent-fallback and
 * resolveLinkFallbackDefault never throwing. The stale value is treated as
 * absent — one stderr warning names it — and resolution falls through to the
 * legacy sole-non-default routing. Genuine engine failures still propagate.
 */
export async function resolveImplicitDefaultSourceId(engine: BrainEngine): Promise<string | null> {
  const globalDefault = await engine.getConfig('sources.default');
  if (globalDefault && isValidSourceId(globalDefault)) {
    try {
      await assertSourceExists(engine, globalDefault);
      return globalDefault;
    } catch (e) {
      if (!(e instanceof SourceTargetError)) throw e;
      if (!warnedStaleImplicitDefaults.has(globalDefault)) {
        warnedStaleImplicitDefaults.add(globalDefault);
        console.error(
          `[gbrain] config sources.default points at '${globalDefault}', which is not an active source — ` +
          `ignoring it for this run. Fix with \`gbrain config set sources.default <id>\` ` +
          `(see \`gbrain sources list\`) or restore it: \`gbrain sources restore ${globalDefault}\`.`,
        );
      }
    }
  }
  return pickSoleNonDefaultSource(engine, { quiet: true });
}

/**
 * The one-line stderr notice for the #3070 flip: the sole non-default source
 * exists, but 'default' holds pages, so an unsourced command goes to 'default'.
 * Null under GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE=1. Printed by the resolver, and
 * by an unsourced put_page when the resolver stayed quiet (a federated source).
 */
export function formatSoleNonDefaultFlip(sourceId: string): string | null {
  if (process.env.GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE === '1') return null;
  return `[gbrain] sole non-default source '${sourceId}' exists, but 'default' is non-empty — routing to 'default' (#3070 emptiness guard). Pass --source ${sourceId} or set sources.default to target it.`;
}

/**
 * Format the one-line stderr nudge that fires when source resolution falls
 * through to the `sole_non_default` tier. Returns null when suppressed via
 * `GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE=1` (CI / scripted-pipeline ergonomics).
 *
 * Single source of truth so the wording stays consistent across every CLI
 * dispatch site that fires the nudge (sync, import, extract, etc.). Callers
 * print to stderr; this helper just builds the line.
 */
export function formatSoleNonDefaultNudge(sourceId: string): string | null {
  if (process.env.GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE === '1') return null;
  return `[gbrain] routing to source '${sourceId}' (sole non-default source registered; pass --source to override).`;
}

// ---------------------------------------------------------------------------
// #4583 (fixes #4564's misrouted-write symptom) — write-time guard for the
// seed_default tier.
//
// `sole_non_default` (tier 5.5) only auto-routes when EXACTLY one non-default
// source with a local_path is registered. On a brain with 2+ non-default
// sources (or a sole one whose local_path is NULL), an unscoped mutating op
// still falls through to `seed_default` and silently lands in source_id
// 'default' — re-opening the cross-source duplicate-slug class (#1434 /
// PR #707), which can silently produce thousands of duplicates.
//
// The guard fires only when the brain's real content lives OUTSIDE 'default'
// (non-default sources hold the bulk of pages). A fresh brain, or a legacy
// brain whose content legitimately still sits in 'default', is left untouched.
// This is the ADVISORY sibling of the opt-in fail-closed serve-time guard
// (`sourceGuardBlocksWrite` / WRITE_SAFE_SOURCE_TIERS below).
// ---------------------------------------------------------------------------

/** Env escape hatch: scripted pipelines that intend to write to 'default'. */
export const GBRAIN_ALLOW_DEFAULT_WRITE_ENV = 'GBRAIN_ALLOW_DEFAULT_WRITE';

export interface DefaultWriteAssessment {
  /** True when an unscoped write to 'default' should be guarded (refused/warned). */
  shouldGuard: boolean;
  /** Pages currently held by source_id = 'default'. */
  defaultPages: number;
  /** Pages held across all non-default sources. */
  nonDefaultPages: number;
  /** Count of distinct non-default source_ids with at least one page. */
  nonDefaultSources: number;
  /**
   * True when the page-distribution aggregate FAILED and the verdict above is
   * the fail-open default rather than a measurement. A caller that caches or
   * latches on an assessment must not treat a failed one as settled.
   */
  failed?: true;
}

/**
 * Assess whether an unscoped write that resolved to source 'default' should be
 * guarded. Call ONLY after resolution returned tier `seed_default` (explicit /
 * env / dotfile / local_path / brain_default / sole_non_default writers have
 * stated intent and must never be guarded).
 *
 * Fires when non-default sources hold the bulk of the brain's pages, i.e.
 * `nonDefaultPages > defaultPages` with at least one non-default source.
 *
 * Fail-open: any query error (e.g. a half-migrated brain with no `pages`
 * table) returns `shouldGuard=false`. A guard must never be the reason a
 * legitimate write fails.
 */
export async function assessDefaultWriteGuard(
  engine: BrainEngine,
): Promise<DefaultWriteAssessment> {
  const empty: DefaultWriteAssessment = {
    shouldGuard: false,
    defaultPages: 0,
    nonDefaultPages: 0,
    nonDefaultSources: 0,
  };
  try {
    // Live pages only (review fix): soft-deleted pages skewed the
    // distribution both directions — a graveyard outside 'default' could
    // fire the guard on a live default-dominant brain, and a graveyard in
    // 'default' could mask a live non-default-dominant one. Every sibling
    // predicate in this module filters live rows; so does this.
    // An engine object with no typed member (a hermetic stub, an out-of-tree engine) is read the way master read it, through executeRaw.
    const { defaultPages, nonDefaultPages, nonDefaultSources } = typeof engine.countDefaultSourceSplit === 'function'
      ? await engine.countDefaultSourceSplit()
      : await countDefaultSourceSplit(engine);
    // Strict `>` keeps a default-dominant (fresh / legacy) brain un-guarded:
    // with nonDefaultPages 0, the condition is false and 'default' stays valid.
    const shouldGuard = nonDefaultSources >= 1 && nonDefaultPages > defaultPages;
    return { shouldGuard, defaultPages, nonDefaultPages, nonDefaultSources };
  } catch {
    return { ...empty, failed: true };
  }
}

/**
 * Once-per-process memo of assessDefaultWriteGuard, keyed on the engine.
 * The assessment is an unindexed full-`pages` aggregate whose inputs are
 * process-stable (the brain's page distribution, the env escape hatch), so
 * in-process callers that run many unscoped writes — runImport under the
 * sync_brain MCP op, the autopilot daemon, minion sync — pay for it ONCE per
 * engine rather than on every call. Mirrors the stdio advisory latch
 * (createDefaultWriteAdvisory in mcp/server.ts): the memo arms on the first
 * SUCCESSFUL assessment, whatever its verdict. A FAILED assessment (the
 * fail-open `failed: true` shape) is returned to its caller but forgotten,
 * so one transient query error cannot pin "no guard" for the rest of the
 * process — the next caller retries. Concurrent callers share the in-flight
 * attempt. A WeakMap so a disconnected engine never pins its entry.
 */
let defaultWriteAssessments = new WeakMap<BrainEngine, Promise<DefaultWriteAssessment>>();

export function assessDefaultWriteGuardOnce(engine: BrainEngine): Promise<DefaultWriteAssessment> {
  const memo = defaultWriteAssessments;
  let pending = memo.get(engine);
  if (!pending) {
    const attempt: Promise<DefaultWriteAssessment> = assessDefaultWriteGuard(engine).then(a => {
      if (a.failed && memo.get(engine) === attempt) memo.delete(engine);
      return a;
    });
    pending = attempt;
    memo.set(engine, attempt);
  }
  return pending;
}

/** Test seam: forget every memoized assessment (e.g. after reseeding a shared engine). */
export function __resetDefaultWriteGuardMemo(): void {
  defaultWriteAssessments = new WeakMap();
}

/** True when the operator opted into unscoped 'default' writes for this process. */
export function defaultWriteAllowedByEnv(): boolean {
  return process.env[GBRAIN_ALLOW_DEFAULT_WRITE_ENV] === '1';
}

/**
 * Multi-line refusal shown when a CLI mutating op (sync / import) would write
 * to 'default' on a bulk-non-default brain. `command` is the bare subcommand
 * (e.g. `sync`, `import <dir>`). `sourceFlag` is the flag that scopes THIS
 * command (source for sync, source-id for import). Escape hatches are spelled
 * out inline.
 *
 * NOTE: never spell a NEW CLI flag with its leading double dash anywhere in
 * this file. scripts/generate-flag-registry.ts scans this module one level
 * deep from nearly every command and harvests such literals, which would
 * grant that flag to all ~90 commands in the generated registry — they would
 * then accept and silently ignore it. The `sourceFlag` default below is the
 * UNIVERSAL source flag (already legal everywhere); callers with a different
 * flag pass it in from their own module.
 */
export function formatDefaultWriteRefusal(
  command: string,
  a: DefaultWriteAssessment,
  sourceFlag: string = '--source',
): string {
  return [
    `[gbrain] Refusing unscoped ${command}: it would write to source 'default'.`,
    `  This brain keeps its content in ${a.nonDefaultSources} non-default source(s) ` +
      `(${a.nonDefaultPages} pages); 'default' holds ${a.defaultPages}.`,
    `  An unscoped write to 'default' re-creates cross-source duplicate slugs.`,
    `  Choose a target:`,
    `    gbrain ${command} ${sourceFlag} <id>      route to a real source (see: gbrain sources list)`,
    `    gbrain ${command} ${sourceFlag} default   write to 'default' on purpose (escape hatch)`,
    `    ${GBRAIN_ALLOW_DEFAULT_WRITE_ENV}=1 gbrain ${command}  allow, for scripted pipelines`,
  ].join('\n');
}

/**
 * One-line warning for surfaces where refusing would be worse than writing
 * (the tokenless MCP stdio pipe; in-process import callers). Non-fatal: the
 * write proceeds, but the operator is told how to scope future writes.
 */
export function formatDefaultWriteWarning(a: DefaultWriteAssessment, sourceFlag?: string): string {
  const escape = sourceFlag
    ? `Pass ${sourceFlag} <id>`
    : `Set ${'GBRAIN_SOURCE'}=<id>`;
  return (
    `[gbrain] WARNING: writing to source 'default' on a multi-source brain ` +
    `(${a.nonDefaultSources} non-default source(s), ${a.nonDefaultPages} pages). ` +
    `${escape} to scope writes and avoid cross-source duplicate slugs.` +
    (sourceFlag ? ` GBRAIN_SOURCE=<id> works too; GBRAIN_ALLOW_DEFAULT_WRITE=1 keeps 'default' on purpose.` : '')
  );
}

/**
 * #4583 rework for the stdio MCP lane: decide the once-per-process advisory
 * warning from the ALREADY-RESOLVED source tier, not from raw env presence.
 * Master's stdio dispatch runs the full ambient chain
 * (resolveMcpStdioSourceScope), so a dotfile / local_path / brain_default pin
 * resolves a REAL source — warning there would be a false positive. Only the
 * `seed_default` tier actually lands the write in 'default'. Returns the
 * warning line (null when nothing should be printed) plus `assessed`: true
 * when the decision is settled for the process (a successful assessment, a
 * non-writing tier, or the process-stable env escape hatch), false when the
 * aggregate FAILED — the null is fail-open for this write only and the caller
 * must not latch on it. Never throws.
 */
export async function assessUnscopedDefaultWrite(
  engine: BrainEngine,
  tier: SourceTier,
  mutating: boolean,
): Promise<{ warning: string | null; assessed: boolean }> {
  if (!mutating || tier !== 'seed_default') return { warning: null, assessed: true };
  if (defaultWriteAllowedByEnv()) return { warning: null, assessed: true };
  const assessment = await assessDefaultWriteGuard(engine);
  if (assessment.failed) return { warning: null, assessed: false };
  return { warning: assessment.shouldGuard ? formatDefaultWriteWarning(assessment) : null, assessed: true };
}

async function assertSourceExists(engine: BrainEngine, id: string, tier?: Parameters<typeof pinnedSourceAdvice>[1]): Promise<void> {
  // GBRA-133: inside a CLI sync's routing scope the source's routing row answers this (sync-dispatch-read.ts).
  const routing = await syncDispatchRow(engine, id);
  // GBRA-156: inside a request snapshot the request's source rows answer it.
  const pending = routing ? undefined : requestSourceRows(engine);
  const request = pending && await pending;
  const rows = routing ? (routing.id !== null && routing.archived === false ? [routing] : [])
    : request ? request.filter(row => row.id === id && row.archived === false)
    : await engine.readSourceRow(id).then(row => (row && !row.archived ? [row] : []));
  if (rows.length === 0) {
    if (tier) { const advice = pinnedSourceAdvice(id, tier); throw new SourceTargetError(`Source "${id}" not found or is archived. ${advice}`, advice); }
    const nearest = await nearestSourceId(engine, id);
    throw new SourceTargetError(
      `Source "${id}" not found or is archived. Available active sources: ` +
      `run \`gbrain sources list\` to see registered sources, ` +
      `or create/restore "${id}" before retrying.${nearest ? ` Did you mean "${nearest}"?` : ''}`,
    );
  }
}

/**
 * #7193: the active source an unknown id most likely meant: the one whose id or name it names exactly or is the only
 * prefix of (`notes` for `notes-brain`), else the nearest id by edit distance (levenshtein.ts). Never throws.
 */
async function nearestSourceId(engine: BrainEngine, id: string): Promise<string | null> {
  try {
    // listSourceRecords is a bounded typed read (statement-deadline.ts): inside a doctor check it ends at the deadline, as master's statement did.
    const sources = sortSourcesById((await engine.listSourceRecords()).filter(row => row.archived === false))
      .map(({ id: sourceId, name }) => ({ id: sourceId, name: name as string | null }));
    const named = sources.filter(s => s.name === id);
    if (named.length === 1) return named[0]!.id;
    const prefixed = sources.filter(s => s.id.startsWith(id) || (s.name ?? '').startsWith(id));
    if (prefixed.length === 1) return prefixed[0]!.id;
    const { suggestNearest } = await import('./levenshtein.ts');
    return suggestNearest(id, sources.map(s => s.id));
  } catch {
    return null;
  }
}

/**
 * Predicate: is this error one of THIS module's user-facing throws (an
 * unknown / archived source from `assertSourceExists`, or an invalid
 * `--source` / `GBRAIN_SOURCE` value from the resolve chain) that a CLI
 * command should surface as a clean stderr line + exit 1?
 *
 * Lives next to the messages it matches so the wordings cannot drift apart
 * again — three commands (dream, agent, the code-* scope resolver) once
 * carried their own copies, and one of them missed the fail-closed
 * ` not found or is archived.` wording, so an archived source escaped as a
 * stack trace. Anything else (TypeError / connection failures / genuine
 * bugs) is deliberately NOT matched and keeps propagating.
 */
export function isResolverUserError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const m = e.message;
  return (m.startsWith('Source "')
      && (m.includes(' not found.') || m.includes(' not found or is archived.')))
    || m.startsWith('Invalid --source value')
    || m.startsWith('Invalid GBRAIN_SOURCE value');
}

/**
 * #3765 — resolve the source id for an EXPLICIT repo path (`sync --repo <dir>`
 * / the sync_brain op's `repo` param), anchored at the REPO DIR instead of
 * process.cwd(). Without this, `gbrain sync --repo ~/other-vault` parsed the
 * path but resolved the SOURCE from the caller's cwd — anchors, page writes,
 * and the per-source sync lock all routed to whatever source the cwd implied.
 *
 * Two tiers, mirroring resolveSourceId's dotfile + local_path tiers but
 * rooted at `dir`:
 *   1. `.gbrain-source` dotfile walk up from the repo dir (same trust rules)
 *   2. registered source whose local_path contains the repo dir
 *      (longest-prefix match; realpath both sides — codex #9 rationale)
 *
 * Returns null when neither tier fires — the caller falls back to its ambient
 * resolution (cwd chain / ctx.sourceId). Never consults env/cwd: an explicit
 * repo path is a statement of intent about THAT tree.
 */
export async function resolveSourceForRepoPath(
  engine: BrainEngine,
  dir: string,
): Promise<{ source_id: string; tier: 'dotfile' | 'local_path'; detail: string } | null> {
  // 1. Dotfile pinned in (or above) the repo tree.
  const dotfile = readDotfileWalk(dir);
  if (dotfile) {
    await assertSourceExists(engine, dotfile);
    return { source_id: dotfile, tier: 'dotfile', detail: `.gbrain-source under ${dir}` };
  }

  // 2. Registered local_path containing the repo dir (longest prefix wins).
  const registered = await listRegisteredLocalPathSources(engine);
  const dirResolved = realpathOrResolve(dir);
  let best: { id: string; path: string; pathLen: number } | null = null;
  for (const r of registered) {
    if (!isAbsolute(r.local_path)) continue;
    const p = realpathOrResolve(r.local_path);
    if (dirResolved === p || dirResolved.startsWith(p + '/')) {
      if (!best || p.length > best.pathLen) {
        best = { id: r.id, path: p, pathLen: p.length };
      }
    }
  }
  if (best) {
    await assertSourceExists(engine, best.id);
    return { source_id: best.id, tier: 'local_path', detail: best.path };
  }
  return null;
}

/**
 * Get the local_path of the resolved source (per the resolveSourceId chain).
 *
 * Returns the on-disk brain repo path for the source the user is currently
 * operating against. Used by `gbrain storage status` and `gbrain export
 * --restore-only` to find the brain repo without raw SQL or bare try/catch.
 *
 * Resolution order:
 *   1. `sources.local_path` for the resolved source id (multi-source v0.18+ path)
 *   2. Legacy global `sync.repo_path` config key (pre-v0.18 default-source brains)
 *   3. null
 *
 * @returns local_path string, or null if no path is configured anywhere.
 * @throws  If DB error occurs (does NOT silently swallow). Callers handle
 *          the null case to provide their own fallback (typically a hard error
 *          telling the user to pass --repo).
 */
export async function getDefaultSourcePath(
  engine: BrainEngine,
  cwd: string = hookSessionCwd(),
): Promise<string | null> {
  const seen: { registered?: RegisteredSource[] } = {};
  const sourceId = await resolveSourceIdChain(engine, null, cwd, {}, seen);
  noteResolvedSource(sourceId);
  // GBRA-133: when the chain listed every source with a local_path, the resolved source's path is in that listing
  // (absent means NULL), so it is not read again.
  const localPath = seen.registered
    ? seen.registered.find(r => r.id === sourceId)?.local_path ?? null
    : (await engine.readSourceRow(sourceId))?.local_path ?? null; // the row the source checks read: `getSource` also selects columns a brain older than v90 lacks
  if (localPath) return localPath;

  // Legacy fallback: pre-v0.18 brains stored the repo path in the global
  // config table under sync.repo_path. The sources table exists but its
  // local_path is NULL for the seeded 'default' row. Fall back so storage
  // tiering works without forcing a `gbrain sources add . --path .` migration.
  const legacyPath = await engine.getConfig('sync.repo_path');
  return legacyPath ?? null;
}

/**
 * v0.37.7.0 — tier labels for `resolveSourceWithTier()`. Exported so
 * `gbrain sources current --json` and downstream consumers share a
 * canonical vocabulary instead of redefining strings inline.
 *
 * Order matches the 1-6 priority of `resolveSourceId()`.
 */
export const SOURCE_TIER_NAMES = [
  'flag',
  'env',
  'dotfile',
  'local_path',
  'brain_default',
  'sole_non_default',
  'seed_default',
] as const;
export type SourceTier = typeof SOURCE_TIER_NAMES[number];

/**
 * Same resolution chain as `resolveSourceId()`, but also returns
 * WHICH tier won. Additive — does not duplicate the logic; runs the
 * same six steps in the same order. Used by `gbrain sources current`
 * so users can verify the resolved source AND the reason it resolved
 * before destructive ops.
 *
 * @returns `{ source_id, tier, detail? }` where `detail` is an
 *          optional human-readable extra (e.g. the env-var name or
 *          the matched dotfile / local_path).
 */
export async function resolveSourceWithTier(
  engine: BrainEngine,
  explicit: string | null | undefined,
  cwd: string = hookSessionCwd(),
  opts: { env?: string } = {},
): Promise<{ source_id: string; tier: SourceTier; detail?: string }> {
  const resolved = await resolveSourceWithTierChain(engine, explicit, cwd, opts);
  noteResolvedSource(resolved.source_id);
  return resolved;
}

/**
 * True when `err` is an engine capability refusal (a Rust store answering no raw SQL) and the lookup it stopped could
 * have chosen a source other than `default`: the user selected one (GBRAIN_SOURCE, a .gbrain-source dotfile, the
 * sources.default config) or the brain holds any other source (a registered local_path, the sole-non-default tier).
 * The caller must then refuse rather than fall back to the cross-source view, which would read the wrong source.
 */
export async function refusedSourceTarget(engine: BrainEngine, err: unknown, cwd: string = hookSessionCwd()): Promise<boolean> {
  if ((err as { code?: unknown } | null)?.code !== 'engine_capability_missing') return false;
  if (ambientSourceEnv({}) || readDotfileWalk(cwd)) return true;
  if (await engine.getConfig('sources.default').catch(() => 'unreadable')) return true;
  const sources = await engine.listAllSources({ includeArchived: true }).catch(() => null);
  return sources === null || sources.some((s) => s.id !== 'default');
}

async function resolveSourceWithTierChain(
  engine: BrainEngine,
  explicit: string | null | undefined,
  cwd: string,
  opts: { env?: string },
): Promise<{ source_id: string; tier: SourceTier; detail?: string }> {
  // 1. Explicit flag wins. __all__ sentinel passes through verbatim (#1712).
  if (explicit) {
    if (explicit === ALL_SOURCES) {
      return { source_id: ALL_SOURCES, tier: 'flag', detail: `--source ${ALL_SOURCES} (spans all sources)` };
    }
    if (!SOURCE_ID_RE.test(explicit)) {
      throw new SourceTargetError(`Invalid --source value "${explicit}". Must match [a-z0-9-]{1,32}.`);
    }
    await assertSourceExists(engine, explicit);
    return { source_id: explicit, tier: 'flag', detail: `--source ${explicit}` };
  }

  // 2. Env var. Same __all__ pass-through (#2140).
  const env = ambientSourceEnv(opts);
  if (env && env.length > 0) {
    if (env === ALL_SOURCES) {
      return { source_id: ALL_SOURCES, tier: 'env', detail: `GBRAIN_SOURCE=${ALL_SOURCES} (spans all sources)` };
    }
    if (!SOURCE_ID_RE.test(env)) {
      throw new SourceTargetError(`Invalid GBRAIN_SOURCE value "${env}". Must match [a-z0-9-]{1,32}.`);
    }
    await assertSourceExists(engine, env);
    return { source_id: env, tier: 'env', detail: `GBRAIN_SOURCE=${env}` };
  }

  // 3. .gbrain-source dotfile walk-up.
  const dotfile = readDotfileWalk(cwd);
  if (dotfile) {
    await assertSourceExists(engine, dotfile, 'dotfile');
    return { source_id: dotfile, tier: 'dotfile', detail: `.gbrain-source` };
  }

  // 4. Registered source whose local_path contains CWD.
  //    #3880 active-over-archived tiering + parallel realpath both live in
  //    the shared resolveRegisteredPathMatch helper.
  // GBRA-156: tier 5's config read is sent with the listing, as in resolveSourceIdChain.
  const defaultRead = engine.getConfig('sources.default');
  defaultRead.catch(() => {});
  const best = await resolveRegisteredPathMatch(await listRegisteredLocalPathSources(engine), cwd);
  if (best) {
    await assertSourceExists(engine, best.id, 'local_path');
    return { source_id: best.id, tier: 'local_path', detail: best.path };
  }

  // 5. Brain-level default. Silent-fallback (P1-F) like tier 5 in resolveSourceId.
  const globalDefault = await defaultRead;
  if (globalDefault && isValidSourceId(globalDefault)) {
    await assertSourceExists(engine, globalDefault, 'brain_default');
    return { source_id: globalDefault, tier: 'brain_default', detail: 'sources.default config' };
  }

  // 5.5. Single-non-default-source convenience (v0.41.13, #1434).
  //      See resolveSourceId for the design rationale. Same helper, same
  //      precedence (AFTER brain_default).
  const soleNonDefault = await pickSoleNonDefaultSource(engine);
  if (soleNonDefault) {
    return {
      source_id: soleNonDefault,
      tier: 'sole_non_default',
      detail: `only non-default registered source with local_path`,
    };
  }

  // 6. Fallback: seeded 'default' source.
  return { source_id: 'default', tier: 'seed_default' };
}

/**
 * #3242 parity: the widening set a TRANSPORT should attach for a caller that
 * carries no operator source grant, or `undefined` when the caller must keep
 * its scalar scope.
 *
 * The gate is deliberately `hasSourceGrant === false` rather than falsy.
 * `false` is set only for a legacy bearer token whose
 * `access_tokens.permissions.source_id` is absent — the historical no-grant
 * floor. `true` is an operator-set scope and `undefined` is an OAuth client,
 * and neither may widen, so a falsy check would hand OAuth clients the
 * federated set.
 *
 * Resolution is best-effort by design: a source table that cannot be read
 * leaves the scalar scope standing rather than failing the request, matching
 * the surrounding transport behaviour.
 */
export async function noGrantFederatedScope(
  engine: BrainEngine,
  hasSourceGrant: boolean | undefined,
  sourceId: string | undefined,
): Promise<string[] | undefined> {
  if (hasSourceGrant !== false || !sourceId) return undefined;
  try {
    return await localFederatedSourceIds(engine, sourceId, 'seed_default');
  } catch {
    return undefined;
  }
}

/**
 * #8982: whether a caller with no source grant reads `sourceId` unqualified: `default`, or a source in the federated
 * set noGrantFederatedScope threads for that floor. Throws when the sources cannot be read, so a write policy keyed on
 * it fails closed instead of treating an unreadable table as "not shared".
 */
export async function noGrantFloorReads(engine: BrainEngine, sourceId: string): Promise<boolean> {
  return sourceId === 'default' || ((await localFederatedSourceIds(engine, 'default', 'seed_default'))?.includes(sourceId) ?? false);
}

/**
 * #2561 — compute the federated read scope for an UNQUALIFIED local CLI call.
 *
 * `sources add --federated` promises that a `config.federated = true` source
 * "participates in unqualified `gbrain search` results"
 * (docs/guides/multi-source-brains.md). This helper turns that promise into a
 * scope: given the resolved source and WHICH tier resolved it, return
 * `[resolvedSource, ...other federated source ids]` — or `undefined` when the
 * expansion must not apply:
 *
 *   - explicit tiers (`flag` / `env` / `dotfile`): the user named a source;
 *     scalar scope stands (that IS the qualified case);
 *   - no other federated source exists: keep the scalar fast path unchanged;
 *   - #2928: the resolved source is explicitly isolated (config.federated =
 *     false): it must not be mixed into a cross-source read in EITHER
 *     direction, so the scalar scope stands.
 *
 * Archived sources are excluded (same rationale as pickSoleNonDefaultSource);
 * the archived column is v34+, so fall back to the un-archived query on older
 * brains. Callers put the result on `OperationContext.localFederatedSourceIds`,
 * consumed by `federatedSearchScope`. Two caller classes exist: local CLI/MCP
 * stdio (`remote === false`, the original #2561 path) and — via
 * `noGrantFederatedScope` below — remote transports for a legacy no-grant
 * bearer token (#3242 parity), where the transport itself decides the caller
 * may see the federated floor.
 */
export async function localFederatedSourceIds(
  engine: BrainEngine,
  sourceId: string,
  tier: SourceTier,
): Promise<string[] | undefined> {
  if (tier === 'flag' || tier === 'env' || tier === 'dotfile') return undefined;
  return federatedSetFor(await liveSourceRows(engine), sourceId);
}

/**
 * #5081 — explicit-read admission for a stdio connection bound by
 * `GBRAIN_SOURCE` (tier `env`) or a `.gbrain-source` pin (tier `dotfile`).
 * The admitted set is exactly what `localFederatedSourceIds` would compute for
 * the same source on a non-explicit tier (one shared `federatedSetFor`), so a
 * bound connection may NAME the sources an unbound one reads unqualified. The
 * #2928 isolated anchor (`config.federated === false`) admits only itself.
 * Unqualified reads of a bound connection stay scalar: the result goes on
 * `OperationContext.explicitReadBinding`, never `localFederatedSourceIds`.
 * Returns undefined for every other tier (no extra query).
 */
export async function explicitReadBinding(
  engine: BrainEngine,
  sourceId: string,
  tier: SourceTier,
): Promise<ExplicitReadBinding | undefined> {
  if (tier !== 'env' && tier !== 'dotfile') return undefined;
  const rows = await liveSourceRows(engine);
  return {
    sourceId,
    via: tier === 'env' ? 'GBRAIN_SOURCE' : '.gbrain-source',
    sourceIds: federatedSetFor(rows, sourceId) ?? [sourceId],
    optedOut: rows.filter((row) => parseSourceConfig(row.config).federated === false).map((row) => row.id),
  };
}

async function liveSourceRows(engine: BrainEngine): Promise<Array<{ id: string; config: unknown; archived?: boolean }>> {
  const pending = requestSourceRows(engine);
  const request = pending && await pending;
  if (request) return request.filter(row => row.archived === false).map(({ id, config, archived }) => ({ id, config, archived }));
  try {
    return sortSourcesById(await engine.listActiveSourceConfigs()).map(({ id, config }) => ({ id, config, archived: false }));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    // Only a brain older than the `archived` column falls back; any other failure (a timeout, an unreadable table) is the caller's to see.
    if (!isMissingSchemaObject(err, 'column', 'archived')) throw err;
    return sortSourcesById((await legacySourceRows(engine)).filter(row => row.archived !== true)).map(({ id, config }) => ({ id, config }));
  }
}

function federatedSetFor(
  rows: Array<{ id: string; config: unknown; archived?: boolean }>,
  sourceId: string,
): string[] | undefined {
  // #2928: an EXPLICITLY isolated anchor (`sources unfederate` /
  // `--no-federated` → config.federated = false) opted out of cross-source
  // read mixing — never widen it into the federated set (which would drag
  // other sources' pages into its unqualified reads and vice versa). Scalar
  // scope stands. UNSET federated keeps the pre-#2928 widening behavior;
  // write routing (tier 5.5 above) is deliberately untouched.
  const resolvedRow = rows.find((row) => row.id === sourceId);
  if (resolvedRow && parseSourceConfig(resolvedRow.config).federated === false) {
    return undefined;
  }
  const ids = [
    sourceId,
    ...rows
      .filter((row) => row.archived !== true && isSourceFederated(row.config))
      .map((row) => row.id)
      .filter((id) => id !== sourceId),
  ];
  return ids.length > 1 ? ids : undefined;
}

/**
 * Source-guard write policy (`gbrain serve --source-guard`) — the plugin
 * lanes' fail-closed routing rule.
 *
 * A plugin-managed MCP server is user-global and runs with the plugin
 * snapshot as its cwd, so two ambient resolution tiers lose their meaning:
 * `dotfile` never finds the user's project pin, and `local_path` can match a
 * registered source whose local_path happens to CONTAIN the snapshot dir
 * (e.g. a source registered at $HOME) — the exact silent-wrong-source write
 * the guard exists to prevent. Under the guard, write/admin ops are allowed
 * only when the binding is deliberate or unambiguous:
 *
 *   flag / env / dotfile   deliberate binding (dotfile still counts: if it
 *                          resolved, someone placed a pin on the cwd path —
 *                          a hand-run from a real project, not the snapshot)
 *   brain_default          the operator configured sources.default
 *   sole_non_default       exactly one candidate — unambiguous
 *   seed_default           unambiguous ONLY while 'default' is the sole
 *                          source; ambiguous the moment others exist
 *   local_path             blocked — cwd-derived intent is invalid under a
 *                          plugin-managed serve
 *
 * Reads stay unrestricted on every tier (within-brain, and the federated
 * read scope is transport-computed) — the guard is a WRITE guard.
 */
export const WRITE_SAFE_SOURCE_TIERS: ReadonlySet<SourceTier> = new Set([
  'flag',
  'env',
  'dotfile',
  'brain_default',
  'sole_non_default',
]);

/**
 * Decide whether a write/admin op must be blocked under `--source-guard`
 * for the given resolution tier. Engine is consulted only on the
 * `seed_default` tier (source count decides ambiguity); errors fail CLOSED
 * — if the guard cannot prove the write is unambiguous, it blocks.
 */
/**
 * Which sources-query shape this engine's schema supports. Cached at module
 * level after the first successful probe so a pre-`archived`-column schema
 * pays the fallback exception ONCE, not on every guarded write (the guard
 * runs on the seed_default tier of every write/admin MCP call).
 */
let sourcesQueryShape: 'archived' | 'legacy' | null = null;

/** True iff a source other than the seeded 'default' exists. Bounded single-
 *  row probe (the verdict needs existence, not the list) with the
 *  pre-`archived`-column fallback. The `legacy` shape is memoized ONLY when
 *  the archived query fails with a missing-column error — a transient error
 *  (pool blip, connection reset) must NOT poison the shape for the process
 *  lifetime (which would make archived-capable brains block forever). Errors
 *  propagate to the caller, which decides the fail-closed verdict. */
async function otherSourceExists(engine: BrainEngine, includeAuxiliary: boolean): Promise<boolean> {
  const isOther = (row: { id: string; config?: unknown }) =>
    row.id !== 'default' && (includeAuxiliary || !isAuxiliaryNonKnowledgeSourceConfig(row.config));
  if (sourcesQueryShape !== 'legacy') {
    try {
      const rows = await engine.listAllSources().catch(async (err: unknown) => {
        // listAllSources parses every config; one source whose config is not JSON must not decide this existence check, so ask for the rows with their config as stored.
        if (!(err instanceof SyntaxError)) throw err;
        return (await engine.listSourceRoutingRows()).filter(row => row.archived === false);
      });
      sourcesQueryShape = 'archived';
      return rows.some(isOther);
    } catch (err) {
      // Cache 'legacy' ONLY for a genuine missing-column error; re-throw
      // anything else so a transient failure doesn't permanently degrade.
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      const missingColumn = msg.includes('archived') && (msg.includes('column') || msg.includes('does not exist') || msg.includes('no such column'));
      if (!missingColumn) throw err;
      sourcesQueryShape = 'legacy';
    }
  }
  return (await legacySourceRows(engine)).some(isOther);
}

export async function sourceGuardBlocksWrite(
  engine: BrainEngine,
  tier: SourceTier,
): Promise<boolean> {
  if (WRITE_SAFE_SOURCE_TIERS.has(tier)) return false;
  // local_path AND seed_default are cwd-derived / seed-fallback tiers under a
  // plugin serve — block ONLY when the binding is genuinely ambiguous. On
  // seed_default (target is 'default'), auxiliary non-knowledge sources such as
  // personal_skills/shared_skills/storage_manifest do not create knowledge-write
  // ambiguity; on local_path (cwd may have landed inside any source's folder),
  // any non-default source still fails closed. Engine failure fails CLOSED.
  try {
    return await otherSourceExists(engine, tier === 'local_path');
  } catch {
    return true;
  }
}

/** Test seam: reset the cached sources-query shape (module-level memo). */
export function __resetSourceGuardQueryShape(): void {
  sourcesQueryShape = null;
}

export interface NonCanonicalCheckoutConflict {
  cwdRoot: string;
  canonicalSourceId: string;
  canonicalRoot: string;
  origin: string;
  sparse: boolean;
}

function hasGitAncestor(startDir: string): boolean {
  let cur = realpathOrResolve(startDir);
  for (;;) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- cursor only walks UP (dirname) from cwd joined with the literal '.git' segment; existsSync boolean probe, no file content read or served
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function isNonWritableCodeOrMirrorSource(config: unknown): boolean {
  if (!config) return false;
  const cfg = parseSourceConfig(config);
  return cfg.mirror_read_only === true
    || cfg.mirror_read_only === 'true'
    || cfg.role === STORAGE_ROLE
    || cfg.strategy === 'code';
}

async function listLocalPathSourcesWithConfig(
  engine: BrainEngine,
): Promise<Array<RegisteredSource & { config?: unknown }>> {
  const pending = requestSourceRows(engine);
  const request = pending && await pending;
  if (request) {
    return request
      .filter(row => row.local_path !== null)
      .map(({ id, local_path, archived, config }) => ({ id, local_path: local_path!, archived, config }));
  }
  if (typeof engine.listAllSources === 'function') {
    try {
      const rows = await engine.listAllSources({ localPathOnly: true });
      return rows
        .filter(row => row.local_path !== null)
        .map(row => ({ id: row.id, local_path: row.local_path!, archived: false, config: row.config }));
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (isAbortOrDeadlineError(err)) throw err;
    }
  }
  return listRegisteredLocalPathSources(engine);
}

/**
 * GST-7048: detects when a local CLI write runs from a non-canonical Git clone
 * (often a sparse checkout) that shares its normalized `origin` URL with an active
 * registered source's canonical `local_path` (or legacy `sync.repo_path`).
 * In `ambient_cwd` mode (default), ordinary non-sparse linked Git worktrees,
 * non-brain code-repo clones, and read-only/code/manifest mirror sources stay
 * unblocked so working in a code-repo worktree never blocks ambient brain writes.
 * Fast-exits with zero git spawns when `cwd` is not inside any Git checkout.
 */
export async function detectNonCanonicalDuplicateCheckout(
  engine: BrainEngine,
  cwd: string = hookSessionCwd(),
  opts: { allowedSourceIds?: ReadonlySet<string> | null; async?: boolean; mode?: 'ambient_cwd' | 'explicit_checkout' } = {},
): Promise<NonCanonicalCheckoutConflict | null> {
  if (!hasGitAncestor(cwd)) return null;
  const mode = opts.mode ?? 'ambient_cwd';
  let registered: Array<RegisteredSource & { config?: unknown }>;
  try {
    registered = (await listLocalPathSourcesWithConfig(engine)).filter(r => r.archived !== true && isAbsolute(r.local_path));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isAbortOrDeadlineError(err)) throw err;
    return null;
  }
  const allowed = opts.allowedSourceIds ?? null;
  const allowSource = (id: string) => allowed === null || allowed.has('*') || allowed.has(id);
  const candidates: Array<{ root: string; source_id: string; isLegacySyncRepo?: boolean; isManagedClone?: boolean }> = registered
    .filter(r => allowSource(r.id) && existsSync(r.local_path) && (mode === 'explicit_checkout' || !isNonWritableCodeOrMirrorSource(r.config)))
    .map(r => ({ root: r.local_path, source_id: r.id, isManagedClone: Boolean(r.config && parseSourceConfig(r.config).managed_clone === true) }));
  try {
    const legacyRoot = await engine.getConfig('sync.repo_path');
    if (legacyRoot && isAbsolute(legacyRoot) && allowSource('default') && existsSync(legacyRoot)) {
      const canonicalLegacy = realpathOrResolve(legacyRoot);
      const existing = candidates.find(c => realpathOrResolve(c.root) === canonicalLegacy);
      if (existing) existing.isLegacySyncRepo = true;
      else candidates.push({ root: legacyRoot, source_id: 'default', isLegacySyncRepo: true });
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isAbortOrDeadlineError(err)) throw err;
  }
  if (!candidates.length) return null;
  try {
    const remoteOrigin = await import('./git/remote-origin.ts');
    const top = opts.async ? await remoteOrigin.gitWorktreeTopLevelAsync(cwd) : remoteOrigin.gitWorktreeTopLevel(cwd);
    if (!top) return null;
    const match = opts.async
      ? await remoteOrigin.findCanonicalDuplicateOriginAsync(top, candidates)
      : remoteOrigin.findCanonicalDuplicateOrigin(top, candidates);
    if (!match) return null;
    if (mode === 'ambient_cwd' && !match.sparse) {
      if (match.linkedWorktree) return null;
      const matchedCandidate = candidates.find(c => realpathOrResolve(c.root) === match.root);
      if (matchedCandidate?.isManagedClone) {
        let managed = true;
        if (typeof engine.readManagedModeRows === 'function') {
          try {
            const { readManagedModeTyped } = await import('./persistence/managed-mode.ts');
            managed = await readManagedModeTyped(engine);
          } catch (err) {
            rethrowCapabilityRefusal(err);
            managed = true;
          }
        }
        if (!managed) return null;
      }
      const isLegacySyncRepo = candidates.some(c => c.isLegacySyncRepo && realpathOrResolve(c.root) === match.root);
      const hasFsMarker = (dir: string) => (
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is a canonicalized Git toplevel joined with fixed constant marker filenames; existsSync boolean probe only
        existsSync(join(dir, 'scripts', 'brain-commit-push.sh'))
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is a canonicalized Git toplevel joined with fixed constant marker filename; existsSync boolean probe only
        || existsSync(join(dir, '.gbrain-source'))
      );
      let isBrain = isLegacySyncRepo || hasFsMarker(match.root) || hasFsMarker(top);
      if (!isBrain) {
        const { canonicalFilesystemPath, managedRootMarkerFor, registeredManagedRootRecords } = await import('./persistence/root-registry.ts');
        try {
          isBrain = managedRootMarkerFor(match.root) !== null || managedRootMarkerFor(top) !== null
            // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- string equality comparison against registered managed root records only; no fs read or write
            || registeredManagedRootRecords().some(r => { try { return canonicalFilesystemPath(r.root) === match.root; } catch { return resolve(r.root) === match.root; } });
        } catch (err) { // silent-read-ok: unreadable managed-root registry falls back to git config markers
          rethrowCapabilityRefusal(err);
        }
      }
      if (!isBrain) {
        isBrain = opts.async
          ? await remoteOrigin.hasBrainGitConfigAsync(match.root, top)
          : remoteOrigin.hasBrainGitConfig(match.root, top);
      }
      if (!isBrain) return null;
    }
    return {
      cwdRoot: realpathOrResolve(top),
      canonicalSourceId: match.source_id ?? 'default',
      canonicalRoot: match.root,
      origin: match.origin,
      sparse: match.sparse,
    };
  } catch (err) { // silent-read-ok: fail-open if git probe times out or is unavailable (#4091)
    rethrowCapabilityRefusal(err);
    return null;
  }
}

/**
 * GST-7048: structured preflight refusal when a local mutating CLI command runs
 * from a non-canonical duplicate-origin checkout. Callers with a command-specific
 * override flag pass it in as `overrideFlag` (never spell non-universal flags in
 * this module: scripts/generate-flag-registry.ts scans it one level deep).
 */
export function nonCanonicalCheckoutError(
  command: string,
  conflict: NonCanonicalCheckoutConflict,
  overrideFlag?: string,
  opts: { suggestSourceFlag?: boolean; sourceScopeViaEnv?: boolean } = {},
): OperationError {
  const suggestSource = opts.suggestSourceFlag !== false;
  const sourceSelector = opts.sourceScopeViaEnv ? `GBRAIN_SOURCE=${conflict.canonicalSourceId}` : `--source ${conflict.canonicalSourceId}`;
  const fixText = suggestSource
    ? `Run from the canonical checkout ${conflict.canonicalRoot}, or target the source explicitly with ${sourceSelector}${overrideFlag ? ` (or pass ${overrideFlag} to override deliberately)` : ''}.`
    : `Run from the canonical checkout ${conflict.canonicalRoot}${overrideFlag ? `, or pass ${overrideFlag} to override deliberately` : ''}.`;
  return opError(
    'invalid_params',
    `Refusing ${command} from non-canonical checkout ${conflict.cwdRoot}${conflict.sparse ? ' (sparse checkout)' : ''}: it shares Git origin ${conflict.origin} with registered canonical source '${conflict.canonicalSourceId}' at ${conflict.canonicalRoot}.`,
    fixText,
    {
      detail: JSON.stringify({
        reason: conflict.sparse ? 'noncanonical_sparse_checkout' : 'noncanonical_duplicate_checkout',
        cwd_root: conflict.cwdRoot,
        canonical_source_id: conflict.canonicalSourceId,
        canonical_root: conflict.canonicalRoot,
        origin: conflict.origin,
        sparse: conflict.sparse,
      }),
      why: `This checkout is a separate clone of ${conflict.origin}, not the registered canonical checkout ${conflict.canonicalRoot}${conflict.sparse ? ', and Git sparse-checkout is enabled here' : ''}; writing from here risks misrouted source selection or uncommitted out-of-cone files.`,
      fix: {
        argv: ['gbrain', 'sources', 'status', conflict.canonicalSourceId, '--json'],
        consent: [],
        actor: 'agent',
        requires_exclusive: false,
        why: 'Read-only: inspects the canonical source checkout and sync state.',
        verify: { argv: ['gbrain', 'sources', 'status', conflict.canonicalSourceId, '--json'] },
      },
    },
  );
}

/** GST-7048: preflight guard for CLI mutating ops when source resolution fell through to an ambient tier. */
export async function assertCanonicalCheckoutForWrite(
  engine: BrainEngine,
  op: { name?: string; mutating?: boolean; cliHints?: { name?: string }; params?: Record<string, unknown> } | undefined,
  params: Record<string, unknown>,
  sourceImplicit: boolean,
  sourceFromCheckout: boolean,
  enforced = false,
  allowedSourceIds: ReadonlySet<string> | null = null,
): Promise<void> {
  if (enforced || op?.mutating !== true || !sourceImplicit || sourceFromCheckout || params.source_id !== undefined) return;
  const conflict = await detectNonCanonicalDuplicateCheckout(engine, undefined, { allowedSourceIds });
  if (conflict) {
    const sourceScopeViaEnv = Boolean(op.params && 'source' in op.params);
    throw nonCanonicalCheckoutError(op.cliHints?.name ?? op.name ?? 'write', conflict, undefined, { sourceScopeViaEnv });
  }
}

/** Exposed for tests. */
export const __testing = {
  readDotfileWalk,
  SOURCE_ID_RE,
  resetStaleImplicitDefaultWarnings(): void {
    warnedStaleImplicitDefaults.clear();
  },
};
