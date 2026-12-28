/**
 * Shared source-table loader (v0.40 Federated Sync v2 — D7).
 *
 * Before v0.40, the only caller that enumerated `sources` was `runList` in
 * src/commands/sources.ts. v0.40 adds four more enumerators: `gbrain sync --all`
 * fan-out, autopilot per-source dispatch, `gbrain sources status`, and the
 * `federation_health` doctor check. Going from 1→5 inline SELECTs invites
 * silent drift the next time someone adds a column to `sources`.
 *
 * This module is the single source of truth for that read path. Adding a
 * column means updating exactly one projection.
 *
 * Engine-agnostic: works on both Postgres and PGLite (same SQL surface).
 *
 * Why no engine method: BrainEngine parity would force PGLite + Postgres
 * implementations even though both run identical SQL through `executeRaw`.
 * A shared helper hits the bar at lower cost.
 */
import { existsSync } from 'fs';
import { isAbsolute } from 'path';
import { gbrainPath } from './config.ts';
import { isStrictlyContainedNoSymlinks } from './path-confine.ts';
import type { BrainEngine } from './engine.ts';
import { privateSourceOwner } from './access/private-source.ts';

export interface SourceRow {
  id: string;
  name: string;
  local_path: string | null;
  last_commit: string | null;
  last_sync_at: Date | null;
  /** Postgres returns object; PGLite returns JSON string. Parse via `parseSourceConfig`. */
  config: Record<string, unknown> | string;
  created_at: Date;
  archived?: boolean;
  /**
   * v0.41.32.0: newest COMMIT timestamp observed at last sync (HEAD committer
   * time). The REMOTE staleness path reads this column so it never shells out
   * to git on a DB-supplied local_path. Optional because the forward-reference
   * fallback SELECT below omits it on pre-v109 brains; null/undefined → the
   * reader falls back to wall-clock.
   */
  newest_content_at?: Date | null;
}

export interface LoadAllSourcesOpts {
  /** Include soft-archived rows (default false). */
  includeArchived?: boolean;
  /** Only return sources with config.federated === true (default false). */
  federatedOnly?: boolean;
}

/**
 * #2829: max JSON.parse passes when unwrapping a possibly multiply-stringified
 * `sources.config`. A re-wrapping bug could store config as a JSON *string
 * scalar* ("{}", "\"{}\"", ...) that grows one layer per read→write cycle; the
 * bound keeps a pathological value from spinning forever.
 */
const MAX_CONFIG_UNWRAP_DEPTH = 10;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Unwrap a value that may be JSON-stringified 0..N times. Bounded; never throws. */
function unwrapConfigLayers(config: unknown): { value: unknown; layers: number } {
  let value = config;
  let layers = 0;
  while (typeof value === 'string' && layers < MAX_CONFIG_UNWRAP_DEPTH) {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
    layers++;
  }
  return { value, layers };
}

/**
 * Recover the canonical object from historical config shapes.
 *
 * A naive JSONB `||` merge could turn a string-shaped config plus an object
 * patch into an array. Those arrays are an ordered sequence of config
 * fragments, so merge recoverable object fragments left-to-right. This keeps
 * the latest patch authoritative while preserving keys from older fragments.
 */
function coerceSourceConfigObject(config: unknown): {
  value: Record<string, unknown> | null;
  layers: number;
  recoveredArray: boolean;
} {
  const root = unwrapConfigLayers(config);
  if (isPlainObject(root.value)) {
    return { value: root.value, layers: root.layers, recoveredArray: false };
  }
  if (!Array.isArray(root.value)) {
    return { value: null, layers: root.layers, recoveredArray: false };
  }

  const merged: Record<string, unknown> = {};
  let objectFragments = 0;
  let layers = root.layers;
  for (const fragment of root.value) {
    const unwrapped = unwrapConfigLayers(fragment);
    layers += unwrapped.layers;
    if (!isPlainObject(unwrapped.value)) continue;
    Object.assign(merged, unwrapped.value);
    objectFragments++;
  }
  return {
    value: objectFragments > 0 ? merged : null,
    layers,
    recoveredArray: objectFragments > 0,
  };
}

/**
 * #2829: coerce a config value to the underlying plain object before it is
 * written back, fully unwrapping any accidental JSON-string nesting so a
 * re-wrapping bug can't keep growing a layer on every write. Returns {} (with a
 * warning) when the value never resolves to a plain object. Every `sources`
 * config writer runs its config through this before `JSON.stringify` + the
 * `$1::text::jsonb` cast, which converges the stored value back to a jsonb
 * object.
 */
export function normalizeSourceConfig(config: unknown): Record<string, unknown> {
  const { value } = coerceSourceConfigObject(config);
  if (value) return value;
  console.warn(
    `[gbrain] source config was not a recoverable JSON object; ` +
    `storing {} instead. Run 'gbrain doctor' to find affected sources.`,
  );
  return {};
}

/**
 * Parse `sources.config` to a plain object regardless of driver shape (Postgres
 * returns an object; PGLite returns a JSON string). #2829: also unwraps a config
 * that was accidentally stored as a nested JSON string scalar, and warns once
 * when more than one unwrap layer is needed (one layer is the normal PGLite
 * path; two or more means the value was re-wrapped and should be repaired).
 */
export function parseSourceConfig(config: unknown): Record<string, unknown> {
  const { value, layers, recoveredArray } = coerceSourceConfigObject(config);
  if (layers > 1 || recoveredArray) {
    const shape = recoveredArray ? 'historical JSON array' : `${layers}-layer nested JSON string`;
    console.warn(
      `[gbrain] source config was stored as a ${shape}; ` +
      `it will be repaired on the next config-column write (e.g. 'gbrain sources federate' / 'unfederate'). ` +
      `Run 'gbrain doctor' to find affected sources.`,
    );
  }
  return value ?? {};
}

/** True iff config declares a non-empty remote URL. */
export function sourceConfigHasRemoteUrl(config: unknown): boolean {
  const remoteUrl = parseSourceConfig(config).remote_url;
  return typeof remoteUrl === 'string' && remoteUrl.trim().length > 0;
}

function sourceHasRecoverableManagedClone(localPath: string, config: unknown): boolean {
  const cfg = parseSourceConfig(config);
  const remoteUrl = cfg.remote_url;
  if (typeof remoteUrl !== 'string' || remoteUrl.trim().length === 0) return false;
  if (cfg.managed_clone !== true) return false;
  try {
    return isStrictlyContainedNoSymlinks(localPath, gbrainPath('clones'), { excludeSubdirs: ['.tmp'] });
  } catch {
    // silent-read-ok: fail closed when managed clones root cannot be resolved
    return false;
  }
}

/**
 * Warning for a legacy source path that cannot be interpreted safely from a
 * daemon context. Relative paths are ambiguous; absent absolute paths belong to
 * another machine or an unmounted checkout unless the row is an owned remote
 * clone that sync can safely recover by re-cloning.
 */
export function sourceLocalPathSkipWarning(
  sourceId: string,
  localPath: string,
  pathExists: (path: string) => boolean = existsSync,
  config: unknown = {},
): string | null {
  const relative = relativeSourceLocalPathSkipWarning(sourceId, localPath);
  if (relative) return relative;
  if (pathExists(localPath)) return null;
  if (sourceHasRecoverableManagedClone(localPath, config)) return null;
  return (
    `[autopilot] skipping source '${sourceId}': local_path ` +
    `'${localPath}' does not exist on this machine. Clone/register this ` +
    `source locally, or let the machine that owns that checkout sync it.`
  );
}

export function relativeSourceLocalPathSkipWarning(sourceId: string, localPath: string): string | null {
  if (isAbsolute(localPath)) return null;
  return (
    `[autopilot] skipping source '${sourceId}': relative local_path ` +
    `'${localPath}' cannot be resolved from a daemon. Point it at its checkout ` +
    `with 'gbrain sources set-path ${sourceId} <absolute-directory>' (#7630: sync refuses a relative path).`
  );
}

/**
 * True iff the source's config.federated field is the literal boolean true. GST-1113: a QM scope source
 * (config.qm_scope) is never federated, whatever its federated key says, so no connection without a grant reads it. Nor is
 * someone's private source (config.private_to, access/private-source.ts).
 */
export function isSourceFederated(config: unknown): boolean {
  const parsed = parseSourceConfig(config);
  return parsed.federated === true && parsed.qm_scope !== true && privateSourceOwner(parsed) === null;
}

/**
 * True iff a page of this source may link to a page that only the default source has (#3478: the fallback of
 * resolveCandidateSources). A federated source may, and so may someone's private source (#295631): its pages are about the
 * people and projects the shared source describes. Nothing resolves the other way round, into a private source.
 */
export function linksToDefaultSource(config: unknown): boolean {
  return isSourceFederated(config) || privateSourceOwner(parseSourceConfig(config)) !== null;
}

/** GST-1113: whether a source is a QM scope source (config.qm_scope, set when a credential first lists it in attest_sources). */
export function isScopeSourceConfig(config: unknown): boolean {
  return parseSourceConfig(config).qm_scope === true;
}

/**
 * Three-way federation state for display (CLI `sources list`, etc.).
 *
 * `isSourceFederated` collapses to a boolean for the inclusion check (does
 * this source show up in OTHER anchors' unqualified reads?), which is
 * correctly strict — 'unset' behaves like 'isolated' there. But 'unset' and
 * 'isolated' are NOT interchangeable for display: only an explicit
 * `federated: false` (`sources unfederate` / `--no-federated`) opts a source
 * out of cross-source read mixing in both directions. A source that has
 * simply never set the flag still widens its OWN unqualified reads to
 * include the federated set (the #1434 sole-source convenience, pinned
 * behavior — see test/local-federated-search-scope.test.ts and
 * test/unfederate-read-scope-2928.test.ts). Labeling it "isolated" overstates
 * what the flag actually does.
 */
export function sourceFederationState(config: unknown): 'federated' | 'isolated' | 'unset' {
  const raw = parseSourceConfig(config).federated;
  if (raw === true) return 'federated';
  if (raw === false) return 'isolated';
  return 'unset';
}

/**
 * Enumerate every source. Order: 'default' first, then alphabetical by id.
 *
 * Caller filters in-process when the predicate is cheap (federatedOnly,
 * includeArchived). For source-id targeted reads use `fetchSource` instead
 * (single-row SELECT).
 */
export async function loadAllSources(
  engine: BrainEngine,
  opts: LoadAllSourcesOpts = {},
): Promise<SourceRow[]> {
  // Defensive on legacy brains pre-v0.26.5 that lack the archived column.
  let rows: SourceRow[];
  try {
    rows = await engine.executeRaw<SourceRow>(
      `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at, archived, newest_content_at
         FROM sources
       ORDER BY (id = 'default') DESC, id`,
    );
  } catch (err) {
    // Forward-reference safety: pre-v0.26.5 brains lack `archived`; pre-v109
    // brains lack `newest_content_at`. Re-issue with the historical minimal
    // set; archived defaults false, newest_content_at undefined → wall-clock.
    if (isUndefinedColumnError(err)) {
      rows = await engine.executeRaw<SourceRow>(
        `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at
           FROM sources
         ORDER BY (id = 'default') DESC, id`,
      );
    } else {
      throw err;
    }
  }

  let filtered = rows;
  if (!opts.includeArchived) {
    filtered = filtered.filter((r) => r.archived !== true);
  }
  if (opts.federatedOnly) {
    filtered = filtered.filter((r) => isSourceFederated(r.config));
  }
  return filtered;
}

/** Single-row fetch — kept here so callers don't grow yet-another SELECT. */
export async function fetchSource(
  engine: BrainEngine,
  id: string,
): Promise<SourceRow | null> {
  try {
    const rows = await engine.executeRaw<SourceRow>(
      `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at, archived, newest_content_at
         FROM sources WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  } catch (err) {
    if (isUndefinedColumnError(err)) {
      const rows = await engine.executeRaw<SourceRow>(
        `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at
           FROM sources WHERE id = $1`,
        [id],
      );
      return rows[0] ?? null;
    }
    throw err;
  }
}

/** Driver-tolerant 42703 detector. Mirrors src/core/utils.ts pattern. */
function isUndefinedColumnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  if (e.code === '42703') return true;
  return typeof e.message === 'string' && /column .* does not exist/i.test(e.message);
}

/** The local folder of every registered source, archived ones too, for a check that keeps secrets out of all of them. */
export async function loadSourcePaths(engine: BrainEngine): Promise<string[]> {
  return (await loadAllSources(engine, { includeArchived: true })).flatMap(row => row.local_path ? [row.local_path] : []);
}
