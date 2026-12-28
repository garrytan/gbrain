/**
 * BrainRegistry — connected gbrains (v0.19, PR 0).
 *
 * A registry of BrainEngine handles keyed by brainId. Supports:
 *   - 'host': the brain defined by ~/.gbrain/config.json (single-brain default).
 *   - <mount-id>: brains declared in ~/.gbrain/mounts.json.
 *
 * This is the dispatch-time lookup that makes `ctx.brainId` → `ctx.engine`
 * resolution routable per operation. Only direct-transport mounts are
 * supported in PR 0. HTTP MCP transport (team-published brains with OAuth)
 * lands in PR 2.
 *
 * Design notes:
 * - Engines are lazily created on first `getBrain(id)` and cached.
 * - `disconnectAll()` is idempotent and safe to call during shutdown.
 * - NO AsyncLocalStorage. Brain routing is explicit via OperationContext.
 * - mounts.json is validated strictly on load. Malformed entries throw with
 *   actionable messages so partial-state silent failures never happen.
 * - `DuplicateMountPathError` blocks two mounts pointing at the same local
 *   path (load-bearing identity: skills/handlers/git-sync/attestation all
 *   key off path). Same db_url is not blocked because a team can
 *   legitimately mount the same remote brain under two local clones.
 */

import { readFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import type { BrainEngine } from './engine.ts';
import type { EngineConfig } from './types.ts';
import { GBrainError } from './types.ts';
import { adoptBrainFtsLanguage } from './fts-language-stamp.ts';
import { recordSchemaVersionIfKnown } from './migrate-pending.ts';
import { assertValidPgliteDatabasePath } from './pglite-path-guard.ts';
import type { EngineKind } from './sql-engine-kind.ts';
import { RETIRED_RUST_ENGINE_MESSAGE, rustEngineRetired } from './retired-rust-engine.ts';

function isSingleWriterEngineKind(kind: EngineKind | undefined): boolean {
  if (!kind) return false;
  switch (kind) {
    case 'pglite': return true;
    case 'postgres':
    case 'rust': return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}
import { withPgliteClosingWaitCap } from './pglite-lifecycle.ts';
import { loadConfig, type GBrainConfig, gbrainPath } from './config.ts';
import { diagnoseInvalidGbrainHome } from './gbrain-home-guard.ts';

/** Host brain id. Reserved — users cannot create a mount with this id. */
export const HOST_BRAIN_ID = 'host';

/** Brain id regex. Alphanumeric + dashes, 1-32 chars. No edge dashes. */
const BRAIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/**
 * Path to mounts.json. Lazy to avoid homedir() at module scope.
 *
 * v0.40.3.0: GBRAIN_MOUNTS_PATH override exists for tests (homedir() is
 * cached at startup by libuv on some platforms, so withFakeHome's HOME
 * mutation isn't always picked up). Production callers don't set this.
 */
function mountsPathOverride(): string | undefined {
  return process.env.GBRAIN_MOUNTS_PATH || undefined;
}

export function getMountsPath(): string {
  const override = mountsPathOverride();
  if (override) return override;
  return gbrainPath('mounts.json');
}

/**
 * A single entry in ~/.gbrain/mounts.json.
 *
 * PR 0: only direct-transport mounts are supported. PR 2 will add
 * `transport: "mcp"` with `mcp_url` + OAuth credential references.
 */
export interface MountEntry {
  /** Unique mount id. Becomes the namespace in `yc-media::skill` form. */
  id: string;
  /** Optional shorthand for CLI display. Must pass BRAIN_ID_RE if present. */
  alias?: string;
  /** Absolute local path to the mount's git clone (for skills + handlers). */
  path: string;
  /** Engine kind. Required for direct transport. */
  engine: 'postgres' | 'pglite';
  /** Postgres connection URL (if engine=postgres). */
  database_url?: string;
  /** PGLite data-directory path (if engine=pglite). */
  database_path?: string;
  /** Default true. Disabled mounts are not loaded. */
  enabled?: boolean;
  /** Managed by `gbrain mounts sync` (PR 1). */
  expected_sha?: string;
  /** Managed by `gbrain mounts sync` (PR 1). */
  last_synced_at?: string;
  /**
   * v0.40.3.0: per-mount frontmatter-override trust gate (D15). Default
   * FALSE — mounts must explicitly opt into honoring frontmatter
   * `contextual_retrieval_mode` overrides via
   * `gbrain mounts trust-frontmatter <id>`. The host source (id='default')
   * is always trusted regardless of this field. Set/cleared via the
   * dedicated `trust-frontmatter` / `untrust-frontmatter` verbs (D4).
   */
  trust_frontmatter_overrides?: boolean;
}

/** Top-level shape of ~/.gbrain/mounts.json. */
export interface MountsFile {
  version: 1;
  mounts: MountEntry[];
}

/** Handle returned by the registry for a given brain id. */
export interface BrainHandle {
  /** 'host' for the default brain, else the mount id. */
  id: string;
  /** Connected BrainEngine. Only valid for the lifetime of this registry. */
  engine: BrainEngine;
  /** GBrainConfig used to create the engine. */
  config: GBrainConfig;
  /** Absolute local path to the mount's clone. `null` for the host brain. */
  path: string | null;
}

/** Error thrown when two mounts resolve to the same local path. */
export class DuplicateMountPathError extends GBrainError {
  constructor(path: string, existingId: string, attemptedId: string, reason?: string) {
    super(
      `Duplicate mount path: "${path}"`,
      `Mount "${existingId}" already uses this path. Cannot register "${attemptedId}" at the same location.`,
      'Use a different local clone path, or remove the existing mount first: ' +
        `gbrain mounts remove ${existingId}`,
      undefined,
      reason,
    );
  }
}

/** Error thrown when a caller requests an unknown or disabled brain id. */
export class UnknownBrainError extends GBrainError {
  constructor(id: string, available: string[]) {
    const list = available.length > 0 ? available.join(', ') : '(none registered)';
    super(
      `Unknown brain: "${id}"`,
      `No enabled mount with id "${id}" found. Available brain ids: ${list}`,
      `Run 'gbrain mounts list' to see registered mounts. Add a new mount with 'gbrain mounts add ${id} --path <path> --db-url <url>'.`,
      undefined,
      'unknown_brain',
    );
  }
}

/** Validate a mount id (and optionally the alias). Throws with actionable msg. */
export function validateMountId(id: unknown, fieldLabel = 'mount id', reason?: string): string {
  if (typeof id !== 'string' || id.length === 0) {
    throw new GBrainError(
      `Invalid ${fieldLabel}`,
      `${fieldLabel} must be a non-empty string`,
      'Use a kebab-case id like "yc-media" or "garrys-list"',
      undefined,
      reason,
    );
  }
  if (id === HOST_BRAIN_ID) {
    throw new GBrainError(
      `Reserved ${fieldLabel}: "${HOST_BRAIN_ID}"`,
      `"${HOST_BRAIN_ID}" is the host brain id and cannot be used for a mount`,
      'Choose a different id',
      undefined,
      reason,
    );
  }
  if (!BRAIN_ID_RE.test(id)) {
    throw new GBrainError(
      `Invalid ${fieldLabel}: "${id}"`,
      `${fieldLabel} must match [a-z0-9-]{1,32}, start+end alphanumeric, interior dashes allowed`,
      'Use a kebab-case id like "yc-media"',
      undefined,
      reason,
    );
  }
  return id;
}

/**
 * Parse + validate mounts.json. Returns an empty list if the file is absent.
 * Throws a structured error on any malformed entry (never a silent skip).
 */
export function loadMounts(mountsPath?: string): MountEntry[] {
  if (mountsPath === undefined && !mountsPathOverride()) {
    const badHome = diagnoseInvalidGbrainHome();
    if (badHome) {
      throw new GBrainError(badHome.message, 'Invalid GBRAIN_HOME configuration', badHome.suggestion, undefined, badHome.reason);
    }
  }
  const resolvedMountsPath = mountsPath ?? getMountsPath();
  if (!existsSync(resolvedMountsPath)) return [];

  let raw: string;
  try {
    raw = readFileSync(resolvedMountsPath, 'utf-8');
  } catch (e) {
    throw new GBrainError(
      `Cannot read ${resolvedMountsPath}`,
      e instanceof Error ? e.message : String(e),
      `Check file permissions (expected 0600) and re-run`,
      undefined,
      'config_unreadable',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GBrainError(
      `Malformed mounts.json`,
      'Malformed gbrain mounts.json',
      `Fix the JSON syntax at ${resolvedMountsPath} or remove it and re-add mounts via 'gbrain mounts add'`,
      undefined,
      'config_unreadable',
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GBrainError(
      `mounts.json must be a JSON object`,
      `Got: ${Array.isArray(parsed) ? 'array' : typeof parsed}`,
      `Expected { version: 1, mounts: [...] }`,
      undefined,
      'config_unreadable',
    );
  }

  const file = parsed as Partial<MountsFile>;
  if (file.version !== 1) {
    throw new GBrainError(
      `Unsupported mounts.json version: ${file.version}`,
      `This gbrain binary supports version 1`,
      `Upgrade gbrain or regenerate mounts.json`,
      undefined,
      'config_unreadable',
    );
  }

  if (!Array.isArray(file.mounts)) {
    throw new GBrainError(
      `mounts.json: "mounts" must be an array`,
      `Got: ${typeof file.mounts}`,
      `Expected { version: 1, mounts: [...] }`,
      undefined,
      'config_unreadable',
    );
  }

  const seenIds = new Set<string>();
  const seenPaths = new Map<string, string>(); // resolved path → id
  const out: MountEntry[] = [];

  for (let i = 0; i < file.mounts.length; i++) {
    const entry = file.mounts[i] as Partial<MountEntry> | undefined;
    if (!entry || typeof entry !== 'object') {
      throw new GBrainError(
        `mounts.json: entry ${i} must be an object`,
        `Got: ${typeof entry}`,
        `Each entry shape: { id, path, engine, db_url|database_path, enabled? }`,
        undefined,
        'config_unreadable',
      );
    }
    const id = validateMountId(entry.id, `mounts[${i}].id`, 'config_unreadable');
    if (seenIds.has(id)) {
      throw new GBrainError(
        `mounts.json: duplicate id "${id}"`,
        `Two mounts share the id "${id}" (only one entry permitted per id)`,
        `Remove one of the entries or rename it`,
        undefined,
        'config_unreadable',
      );
    }
    seenIds.add(id);

    if (typeof entry.path !== 'string' || entry.path.length === 0) {
      throw new GBrainError(
        `mounts[${i}] "${id}": path is required`,
        `path must be a non-empty absolute filesystem path`,
        `Add "path": "/absolute/path/to/${id}" to this mount entry`,
        undefined,
        'config_unreadable',
      );
    }
    const resolvedPath = resolve(entry.path);
    const existingAtPath = seenPaths.get(resolvedPath);
    if (existingAtPath) {
      throw new DuplicateMountPathError(resolvedPath, existingAtPath, id, 'config_unreadable');
    }
    seenPaths.set(resolvedPath, id);

    if ((entry.engine as string) === 'rust') throw rustEngineRetired(`mounts[${i}] "${id}" names the first Rust engine. ${RETIRED_RUST_ENGINE_MESSAGE}`);
    if (entry.engine !== 'postgres' && entry.engine !== 'pglite') {
      throw new GBrainError(
        `mounts[${i}] "${id}": engine must be "postgres" or "pglite"`,
        `Got: ${JSON.stringify(entry.engine)}`,
        `Set "engine": "pglite" for a local embedded DB or "postgres" for Supabase/self-hosted`,
        undefined,
        'config_unreadable',
      );
    }

    let normalizedDbUrl: string | undefined;
    let normalizedDbPath: string | undefined;
    if (entry.engine === 'postgres') {
      if (typeof entry.database_url !== 'string' || entry.database_url.trim().length === 0) {
        throw new GBrainError(
          `mounts[${i}] "${id}": postgres mount requires database_url`,
          `database_url must be a non-empty string`,
          `Add "database_url": "postgresql://..." (and remove any "database_path") or use engine: "pglite"`,
          undefined,
          'config_unreadable',
        );
      }
      normalizedDbUrl = entry.database_url;
    }
    if (entry.engine === 'pglite') {
      const hasPath = typeof entry.database_path === 'string' && entry.database_path.trim().length > 0;
      const hasLegacyUrl = typeof entry.database_url === 'string' && entry.database_url.trim().length > 0;
      if (!hasPath && !hasLegacyUrl) {
        throw new GBrainError(
          `mounts[${i}] "${id}": pglite mount requires database_path`,
          `database_path must be a non-empty string`,
          `Add "database_path": "/path/to/${id}/.pglite" (and remove any "database_url")`,
          undefined,
          'config_unreadable',
        );
      }
      normalizedDbPath = hasPath ? entry.database_path : undefined;
      normalizedDbUrl = !hasPath && hasLegacyUrl ? entry.database_url : undefined;
    }
    if (entry.alias !== undefined) {
      validateMountId(entry.alias, `mounts[${i}].alias`, 'config_unreadable');
    }

    out.push({
      id,
      alias: entry.alias,
      path: resolvedPath,
      engine: entry.engine,
      database_url: normalizedDbUrl,
      database_path: normalizedDbPath,
      enabled: entry.enabled ?? true,
      expected_sha: entry.expected_sha,
      last_synced_at: entry.last_synced_at,
      // v0.40.3.0 (D4): per-mount frontmatter-override trust gate.
      // Threaded through the projection so trust-frontmatter / untrust-frontmatter
      // verbs round-trip cleanly. Default false: mounts opt in explicitly.
      trust_frontmatter_overrides: entry.trust_frontmatter_overrides ?? false,
    });
  }

  return out;
}

/** Convert a MountEntry to an EngineConfig suitable for createEngine. */
export function mountToEngineConfig(mount: MountEntry): EngineConfig {
  const isPglite = (mount.engine ?? 'pglite') === 'pglite';
  if (isPglite && !mount.database_path) {
    throw new GBrainError(
      `Mount "${mount.id}" uses engine "pglite" with a legacy database_url instead of database_path.`,
      'PGLite mounts require a local filesystem database_path (not database_url).',
      `Remove and re-add the mount with --db-path: gbrain mounts remove ${mount.id}`,
      undefined,
      'config_unreadable',
    );
  }
  return {
    engine: mount.engine,
    database_url: mount.database_url,
    database_path: isPglite && mount.database_path !== undefined
      ? assertValidPgliteDatabasePath(mount.database_path as string)
      : mount.database_path,
    mounted: true,
  };
}

/** Convert a MountEntry to a GBrainConfig (for OperationContext). */
function mountToGBrainConfig(mount: MountEntry): GBrainConfig {
  return {
    engine: mount.engine,
    database_url: mount.database_url,
    database_path: mount.database_path,
    mounted: true,
  };
}

/** What a new connection reads about its brain. The handle is not in the registry yet, so a failure closes the engine here. */
async function readBrainFacts(engine: BrainEngine): Promise<void> {
  try { await Promise.all([recordSchemaVersionIfKnown(engine), adoptBrainFtsLanguage(engine)]); }
  catch (error) { await engine.disconnect().catch(() => undefined); throw error; }
}

/**
 * Keyed registry of BrainHandles. Lazy-initialized; engines are constructed
 * on first `getBrain(id)` call and cached.
 */
export class BrainRegistry {
  private readonly mounts: Map<string, MountEntry>;
  private readonly handles = new Map<string, BrainHandle>();
  private readonly readOnlyHandles = new Map<string, BrainHandle>();
  private readonly pending = new Map<string, Promise<BrainHandle>>();
  private readonly pendingReadOnly = new Map<string, Promise<BrainHandle>>();
  private hostHandle: BrainHandle | null = null;
  private readOnlyHostHandle: BrainHandle | null = null;
  private pendingHost: Promise<BrainHandle> | null = null;
  private pendingReadOnlyHost: Promise<BrainHandle> | null = null;

  constructor(mounts: MountEntry[]) {
    this.mounts = new Map();
    for (const m of mounts) {
      if (m.enabled !== false) this.mounts.set(m.id, m);
    }
  }

  /**
   * Resolve a brain id to a connected handle. Returns the host brain for
   * `id === 'host'` (or undefined). Throws UnknownBrainError for unknown ids.
   */
  private async wrapReadOnlyHandle(handle: BrainHandle, opts?: { readOnly?: boolean; allowPreviewApprovalWrite?: boolean; allowAuditLog?: boolean; ownedDisconnect?: boolean }, shared = true): Promise<BrainHandle> {
    if (opts?.readOnly !== true) return handle;
    const roOpts = {
      ...(shared || !opts.ownedDisconnect ? { noDisconnect: true } : {}),
      ...(opts.allowPreviewApprovalWrite ? { allowPreviewApprovalWrite: true } : {}),
      ...(opts.allowAuditLog ? { allowAuditLog: true } : {}),
    };
    const { createReadOnlyEngine } = await import('./read-only-engine.ts');
    return { ...handle, engine: createReadOnlyEngine(handle.engine, 'registry:read_only', Object.keys(roOpts).length > 0 ? roOpts : undefined) };
  }

  async getBrain(id: string | undefined | null, opts?: { closingWaitCapMs?: number; readOnly?: boolean; allowPreviewApprovalWrite?: boolean; allowAuditLog?: boolean; ownedDisconnect?: boolean }): Promise<BrainHandle> {
    const resolved = id && id.length > 0 ? id : HOST_BRAIN_ID;
    if (resolved === HOST_BRAIN_ID) return this.getDefaultBrain(opts);

    const ro = opts?.readOnly === true;
    if (ro) {
      const existingRw = this.handles.get(resolved);
      if (existingRw) return this.wrapReadOnlyHandle(existingRw, opts);
      const inflightRw = this.pending.get(resolved);
      if (inflightRw) return this.wrapReadOnlyHandle(await inflightRw, opts);
    }
    const cache = ro ? this.readOnlyHandles : this.handles;
    const inflightMap = ro ? this.pendingReadOnly : this.pending;
    const cached = cache.get(resolved);
    if (cached) return this.wrapReadOnlyHandle(cached, opts);

    // Dedup concurrent init: if two callers race on the same id, only one
    // engine construction fires per access mode.
    const inflight = inflightMap.get(resolved);
    if (inflight) return this.wrapReadOnlyHandle(await inflight, opts);

    const mount = this.mounts.get(resolved);
    if (!mount) throw new UnknownBrainError(resolved, this.listBrainIds());

    const promise = (async () => {
      if (!ro && isSingleWriterEngineKind(mount.engine)) {
        const inflightRo = this.pendingReadOnly.get(resolved);
        if (inflightRo) await inflightRo.catch(() => undefined);
        const existingRo = this.readOnlyHandles.get(resolved);
        if (existingRo) {
          this.readOnlyHandles.delete(resolved);
          await existingRo.engine.disconnect().catch(() => undefined);
        }
      }
      return this.initMountBrain(mount, opts);
    })();
    if (ro && opts?.ownedDisconnect) {
      const handle = await promise;
      return this.wrapReadOnlyHandle(handle, opts, false);
    }
    inflightMap.set(resolved, promise);
    try {
      const handle = await promise;
      cache.set(resolved, handle);
      return this.wrapReadOnlyHandle(handle, opts, true);
    } finally {
      inflightMap.delete(resolved);
    }
  }

  /**
   * Return the host brain handle (from ~/.gbrain/config.json). Lazy-
   * initialized so callers that only touch mounts don't require host config.
   */
  async getDefaultBrain(opts?: { closingWaitCapMs?: number; readOnly?: boolean; allowPreviewApprovalWrite?: boolean; allowAuditLog?: boolean; ownedDisconnect?: boolean }): Promise<BrainHandle> {
    if (opts?.readOnly === true) {
      if (this.hostHandle) return this.wrapReadOnlyHandle(this.hostHandle, opts);
      if (this.pendingHost) return this.wrapReadOnlyHandle(await this.pendingHost, opts);
      if (this.readOnlyHostHandle) return this.wrapReadOnlyHandle(this.readOnlyHostHandle, opts);
      if (this.pendingReadOnlyHost) return this.wrapReadOnlyHandle(await this.pendingReadOnlyHost, opts);
      if (opts?.ownedDisconnect) {
        const handle = await this.initHostBrain(opts);
        return this.wrapReadOnlyHandle(handle, opts, false);
      }
      this.pendingReadOnlyHost = this.initHostBrain(opts);
      try {
        this.readOnlyHostHandle = await this.pendingReadOnlyHost;
        return this.wrapReadOnlyHandle(this.readOnlyHostHandle, opts, true);
      } finally {
        this.pendingReadOnlyHost = null;
      }
    }
    if (this.hostHandle) return this.hostHandle;
    if (this.pendingHost) return this.pendingHost;

    this.pendingHost = (async () => {
      if (this.pendingReadOnlyHost) await this.pendingReadOnlyHost.catch(() => undefined);
      if (this.readOnlyHostHandle && isSingleWriterEngineKind(this.readOnlyHostHandle.config.engine)) {
        const oldRo = this.readOnlyHostHandle;
        this.readOnlyHostHandle = null;
        await oldRo.engine.disconnect().catch(() => undefined);
      }
      return this.initHostBrain(opts);
    })();
    try {
      this.hostHandle = await this.pendingHost;
      return this.hostHandle;
    } finally {
      this.pendingHost = null;
    }
  }

  /** Return every known brain id (host + enabled mounts). */
  listBrainIds(): string[] {
    return [HOST_BRAIN_ID, ...Array.from(this.mounts.keys()).sort()];
  }

  /** Return the underlying mount entries (host excluded). */
  listMounts(): MountEntry[] {
    return Array.from(this.mounts.values());
  }

  /** Disconnect every initialized engine. Safe to call repeatedly. */
  async disconnectAll(): Promise<void> {
    const handles = [this.hostHandle, this.readOnlyHostHandle, ...Array.from(this.handles.values()), ...Array.from(this.readOnlyHandles.values())].filter(
      (h): h is BrainHandle => h != null,
    );
    this.hostHandle = null;
    this.readOnlyHostHandle = null;
    this.handles.clear();
    this.readOnlyHandles.clear();
    await Promise.allSettled(handles.map(h => h.engine.disconnect()));
  }

  private async initHostBrain(opts?: { closingWaitCapMs?: number; readOnly?: boolean }): Promise<BrainHandle> {
    const config = loadConfig();
    if (!config) {
      throw new GBrainError(
        'No host brain configured',
        '~/.gbrain/config.json is missing and GBRAIN_DATABASE_URL is unset',
        "Run 'gbrain init' to configure the host brain",
      );
    }
    const isHostPglite = (config.engine ?? (config.database_path ? 'pglite' : 'postgres')) === 'pglite';
    if (isHostPglite && !config.database_path && config.database_url) {
      throw new GBrainError('PGLite configuration requires database_path (not database_url).', 'Missing PGLite database_path', 'Set database_path to a local filesystem directory or switch engine to postgres.', undefined, 'config_unreadable');
    }
    const engineConfig: EngineConfig = {
      engine: config.engine,
      database_url: config.database_url,
      database_path: isHostPglite && config.database_path !== undefined
        ? assertValidPgliteDatabasePath(config.database_path as string)
        : config.database_path,
    };
    const engine = opts?.readOnly
      ? await (await import('./engine-construct.ts')).constructEngine(engineConfig)
      : await (await import('./engine-factory.ts')).createEngine(engineConfig);
    if (opts?.closingWaitCapMs !== undefined) withPgliteClosingWaitCap(engine, opts.closingWaitCapMs);
    try { await engine.connect(engineConfig); }
    finally { if (opts?.closingWaitCapMs !== undefined) withPgliteClosingWaitCap(engine, undefined); }
    await readBrainFacts(engine);
    return { id: HOST_BRAIN_ID, engine, config, path: null };
  }

  private async initMountBrain(mount: MountEntry, opts?: { closingWaitCapMs?: number; readOnly?: boolean }): Promise<BrainHandle> {
    mountOpened = true;
    const engineConfig = mountToEngineConfig(mount);
    const engine = opts?.readOnly
      ? await (await import('./engine-construct.ts')).constructEngine(engineConfig)
      : await (await import('./engine-factory.ts')).createEngine(engineConfig);
    // Mounts MUST use per-instance connection pools, never the module
    // singleton in db.ts. Passing poolSize forces postgres-engine onto the
    // instance path (postgres-engine.ts:33-60). Without this, two mounts
    // with different Postgres URLs silently share whichever singleton was
    // connected first (Codex finding #1). PGLite ignores poolSize — it has
    // no pool. Hard-coded 5: conservative cap for mounts given N brains
    // can be mounted at once. Override per-mount is PR 1.
    if (opts?.closingWaitCapMs !== undefined) withPgliteClosingWaitCap(engine, opts.closingWaitCapMs);
    try { await engine.connect({ ...engineConfig, poolSize: 5 } as EngineConfig & { poolSize: number }); }
    finally { if (opts?.closingWaitCapMs !== undefined) withPgliteClosingWaitCap(engine, undefined); }
    await readBrainFacts(engine);
    return {
      id: mount.id,
      engine,
      config: mountToGBrainConfig(mount),
      path: mount.path,
    };
  }
}

let mountOpened = false;
/** True once this process opened a mounted brain: its calls can then be for that brain, whatever the options say. */
export const mountedBrainOpened = (): boolean => mountOpened;
export const __resetMountedBrainForTests = (): void => { mountOpened = false; };

/** Convenience: build a registry from the default mounts.json location. */
export function loadRegistry(mountsPath?: string): BrainRegistry {
  return new BrainRegistry(loadMounts(mountsPath));
}

/** Exposed for tests. */
export const __testing = {
  BRAIN_ID_RE,
  getMountsPath,
  mountToEngineConfig,
  mountToGBrainConfig,
};
