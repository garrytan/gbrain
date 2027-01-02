/**
 * backup/coverage.ts — engine-side compute for the monthly backup-coverage
 * check. Answers "if this disk died right now, could the user recreate their
 * agent?" across every asset class gbrain knows about, and persists the
 * verdict to the engine-free cache in backup/status-file.ts.
 *
 * Trust boundary (D4, extraction-sync.ts:870): git subprocesses against
 * DB-supplied local_path values run ONLY when the caller passes
 * `localGitProbes: true` — trusted-local contexts (CLI, local doctor/advisor,
 * sync completion, the detached spawn) and the STDIO serve refresher (see
 * maybeRefreshBackupStatusInProcess below). Probe-less computes are NEVER
 * persisted: a probe-less write would clobber a probed verdict (reset
 * checked_at, mutate the nag fingerprint, silence a real warn).
 *
 */

import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { VERSION } from '../../version.ts';
import type { BrainEngine } from '../engine.ts';
import { loadAllSources, parseSourceConfig, type SourceRow } from '../sources-load.ts';
import { connectorAuthorities, type ConnectorAuthority } from '../persistence/connector-authority.ts';
import { discoverGitRoot } from '../sync-git.ts';
import { realpathOrResolve } from '../path-confine.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { readReceiptState, receiptPath } from '../bootstrap/format.ts';
import { resolveGbrainHome } from '../gbrain-home.ts';
import { loadBridgeState } from '../skillpack/bridge-state.ts';
import { loadStorageConfig } from '../storage-config.ts';
import {
  BACKUP_INTERVAL_DAYS_DEFAULT,
  BACKUP_STATUS_SCHEMA_VERSION,
  backupCheckDisabled,
  backupIntervalMs,
  isBackupStatusStale,
  loadBackupStatus,
  recentFullBackup,
  saveBackupStatus,
  currentBackupEvidence,
  isVerifiedRecoverable,
  isRemoteTimeout,
  isRepoAsset,
  assetBlocksRecovery,
  backupCoachingDue,
  BACKUP_VERIFICATION_MAX_AGE_MS,
  BACKUP_RECOVERY_SCOPE,
  type BackupAssetVerdict,
  type BackupComputedBy,
  type BackupStatus,
  type FullBackupRecord,
} from './status-file.ts';
import { assessBackupRepository, BACKUP_REMOTE_PROBE_CAP, BACKUP_REMOTE_TIMEOUT_KEY, budgetAllowsProbe, resolveBackupRemoteTimeoutMs, type RemoteProbeBudget } from './repository.ts';

/** No silent caps: at most this many deduped git roots are probed per run;
 * anything beyond is logged as skipped. */
export const BACKUP_PROBE_ROOT_CAP = 500;

export interface BackupCoverageOpts {
  now?: Date;
  /**
   * Trust gate (D4): true only in trusted-local contexts. When false, source
   * repos come back 'unknown' and the result is NEVER persisted.
   */
  localGitProbes: boolean;
  verifyRemoteRefs?: boolean;
  previousStatus?: BackupStatus;
  /** Provenance stamp for the status file (default 'cli'). */
  computedBy?: BackupComputedBy;
}

function pushAsset(assets: BackupAssetVerdict[], a: BackupAssetVerdict): void {
  assets.push(a);
}

/**
 * #5505: an API connector's pages come from the provider, not from Git. A
 * connector_database source (managed, unbound) has no canonical files at all;
 * an unmanaged connector's non-Git (or missing) directory is a Markdown cache.
 * Both are recovered by a full re-sync from the provider, so they are an info
 * row and never an unrecoverable repository that keeps the check in warn.
 * `gbrain export` is not offered: `gbrain sync --source <id>` on a Google or
 * GitHub source runs the connector sync, which rebuilds pages from the provider
 * and never reads a Markdown dump, so an export is an archive for that source,
 * not a restore path.
 */
function connectorAsset(id: string, connectorDatabase: boolean): BackupAssetVerdict {
  return {
    kind: 'connector',
    id,
    state: 'info',
    detail: (connectorDatabase
      ? 'API connector source (connector_database): pages are imported from the provider API straight into the database. '
      : 'API connector source: its local directory only caches the provider API as Markdown and is not a git repository. ') +
      "Recover by re-syncing from the provider (within the source's configured history window).",
    fix_argv: ['gbrain', 'sync', '--source', id, '--full'],
  };
}

/**
 * The recent full archive of this brain, or null. The record belongs to the home, so a mounted brain never reads it, and
 * to a PGLite database: a copy on Postgres keeps the brain's id, but no such archive holds what is saved there.
 */
async function coveringFullBackup(engine: BrainEngine, nowMs: number): Promise<FullBackupRecord | null> {
  const record = engine.kind === 'pglite' && operatingOnHostBrain() ? recentFullBackup(nowMs) : null;
  return record && record.brain_id === await engine.readPersistenceBrainId() ? record : null;
}

/** Content with no Git repository that a recent full archive holds: the archive is the fix doctor names for it. */
function fullBackupAsset(id: string, full: FullBackupRecord): BackupAssetVerdict {
  return { kind: 'db_content', id, state: 'info',
    detail: `no git repo; the full backup of ${full.created_at.slice(0, 10)} (${basename(full.archive)}) holds its pages and facts. Keep a copy on another disk` };
}

/** A bound connector's root must be a canonical checkout, so it stays a repo verdict. */
function notARepoAsset(row: SourceRow, authority: ConnectorAuthority | undefined, full: FullBackupRecord | null): BackupAssetVerdict {
  return authority === 'unmanaged' ? connectorAsset(row.id, false)
    : full ? fullBackupAsset(row.id, full)
    : { kind: 'source_repo', id: row.id, state: 'unknown', detail: 'not_a_git_repo', fix_argv: null };
}

/** The bootstrap receipt exists (or its home does) but cannot be read: the workspace's backup is unknown. */
function receiptUnreadableAsset(): BackupAssetVerdict {
  return { kind: 'bootstrap_workspace', id: 'install receipt', state: 'unknown', detail: 'receipt_unreadable' };
}

/**
 * `readReceiptState` answers `absent` through existsSync, which is also false when a parent directory cannot be
 * searched (EACCES). Only ENOENT / ENOTDIR mean nothing was ever bootstrapped; any other stat error means the
 * receipt may exist but cannot be read.
 */
function receiptTrulyAbsent(home: string): boolean {
  try {
    statSync(receiptPath(home));
    return false; // it exists after all (raced into place): not an all-clear
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * Whether the source's gbrain.yml declares db_only dirs. Only ENOENT means "no config": loadStorageConfig's
 * existsSync also answers false for EACCES/ELOOP (a denied parent, a symlink loop), which would read as no
 * tiering, so the path is stat'ed first and every other error throws for the caller to report as unknown.
 */
function readDbOnlyDeclared(localPath: string): boolean {
  try {
    statSync(join(localPath, 'gbrain.yml'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return (loadStorageConfig(localPath)?.db_only?.length ?? 0) > 0;
}

/** The cached verdict for a failed refresh: degraded, and without a count the failed read can no longer vouch for. */
function degradedFromCache(cached: BackupStatus, nowMs: number): BackupStatus {
  const { maturity: _stale, ...unaged } = cached;
  return currentBackupEvidence({ ...unaged, degraded: true }, nowMs);
}

function yieldLoop(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

/**
 * E7: live pages + active facts, and the brain's first source/page timestamp.
 * `null` = the read FAILED (threw, or returned no row): the caller marks the verdict degraded, because an
 * unreadable count must never read as a young, empty brain (coaching waits for
 * a mature brain, so a young answer would silence a real backup warning).
 */
async function brainMaturity(engine: BrainEngine): Promise<NonNullable<BackupStatus['maturity']> | null | undefined> {
  try {
    const [row] = await engine.executeRaw<{ pages: number; facts: number; since: string | Date | null }>(
      `SELECT (SELECT COUNT(*)::int FROM pages WHERE deleted_at IS NULL) AS pages,
              (SELECT COUNT(*)::int FROM facts WHERE expired_at IS NULL) AS facts,
              LEAST((SELECT MIN(created_at) FROM sources), (SELECT MIN(created_at) FROM pages)) AS since`,
    );
    if (!row) return null; // an aggregate SELECT always yields one row: none means the read did not happen
    const items = Number(row.pages) + Number(row.facts);
    if (!Number.isFinite(items)) return undefined; // a row without numeric counts: coaching treats it as mature (pre-E7 default)
    const sinceMs = row.since ? new Date(row.since).getTime() : NaN;
    return { items, since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null };
  } catch (err) {
    process.stderr.write(`[backup] could not read the brain's page+fact count: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}

/** null = the count could not be established (engine down / schema quirk). */
async function countLivePages(engine: BrainEngine): Promise<number | null> {
  try {
    const n = await engine.countBrainLivePages();
    // An empty rowset / non-numeric n is UNESTABLISHED, not zero — returning 0
    // would fabricate a "no pages at risk" all-clear and skip the degraded flag.
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export async function computeBackupCoverage(
  engine: BrainEngine,
  opts: BackupCoverageOpts,
): Promise<BackupStatus> {
  const now = opts.now ?? new Date();
  const assets: BackupAssetVerdict[] = [];
  // An unreadable timeout setting falls back to the default slot, which can only
  // report a slow remote as "check timed out" (unconfirmed), never as verified.
  const remoteBudget: RemoteProbeBudget | undefined = opts.localGitProbes === true && opts.verifyRemoteRefs === true
    ? { remaining: BACKUP_REMOTE_PROBE_CAP, timeoutMs: resolveBackupRemoteTimeoutMs(await Promise.resolve().then(() => engine.getConfig(BACKUP_REMOTE_TIMEOUT_KEY)).catch(() => null)) } : undefined;
  const previousAge = now.getTime() - Date.parse(opts.previousStatus?.checked_at ?? '');
  const previous = opts.localGitProbes === true && opts.previousStatus && !opts.previousStatus.degraded
    && Number.isFinite(previousAge) && previousAge >= 0 && !isBackupStatusStale(opts.previousStatus, now.getTime())
    ? currentBackupEvidence(opts.previousStatus, now.getTime()) : undefined;
  const previousAssets = new Map(previous?.assets.map(a => [`${a.kind}:${a.id}`, a]));
  const repositories: { root: string; index: number }[] = [];

  // ── Bootstrap workspace (carries skills/, memory/, brain/, identity) ──────
  let workspaceRoot: string | null = null;
  let receiptHasRepo = false;
  try {
    const home = resolveGbrainHome();
    const state = readReceiptState(home);
    // A MISSING receipt is legitimately empty (nothing was bootstrapped). A receipt
    // that exists but cannot be read (corrupt, or written by a newer gbrain) is an
    // unknown workspace: reading it as "no receipt" would turn a healthy-looking
    // source sweep into an ok verdict while the bootstrap repo goes unchecked.
    if (state.state === 'invalid' || state.state === 'newer' || (state.state === 'absent' && !receiptTrulyAbsent(home))) {
      pushAsset(assets, receiptUnreadableAsset());
    }
    const receipt = state.state === 'ok' ? state.receipt : null;
    if (receipt) {
      // Normalized for the source-root dedup compare below — git prints a
      // resolved toplevel, so a symlinked/trailing-slash receipt path must
      // not double-count the workspace as a second asset.
      workspaceRoot = realpathOrResolve(receipt.workspace_dir);
      receiptHasRepo = typeof receipt.repo_url === 'string' && receipt.repo_url.length > 0;
      if (!receiptHasRepo) {
        pushAsset(assets, {
          kind: 'bootstrap_workspace',
          id: receipt.workspace_dir,
          state: 'no_remote',
          detail:
            'bootstrap workspace has no private repo yet — run `gbrain bootstrap repo` to create one ' +
            '(this is the right command for a truly empty/unconfigured origin). If this workspace was ' +
            'already pushed to an existing repo out-of-band, `bootstrap repo` will refuse — run ' +
            '`gbrain bootstrap attach` instead to reconcile the receipt.',
          // No single command is correct here without a git subprocess (coverage.ts is deliberately
          // file-plane only): an empty/unconfigured origin needs `bootstrap repo`, an already-pushed
          // one needs `bootstrap attach`, and this check can't tell which case it's in. Leave fix_argv
          // null rather than advertise a command that's wrong in the out-of-band-adopted case.
          fix_argv: null,
        });
      } else {
        if (opts.localGitProbes === true) repositories.push({ root: workspaceRoot, index: assets.length });
        pushAsset(assets, opts.localGitProbes === true
          ? await assessBackupRepository(workspaceRoot, 'bootstrap_workspace', receipt.workspace_dir, now, undefined, previousAssets.get(`bootstrap_workspace:${receipt.workspace_dir}`))
          : { kind: 'bootstrap_workspace', id: receipt.workspace_dir, state: 'unknown', configured_remote: true, detail: 'probes_skipped' });
      }
    }
  } catch {
    // The home directory or the workspace could not be read: unknown, not "no receipt".
    pushAsset(assets, receiptUnreadableAsset());
  }

  // ── Source repos (deduped by git root) ────────────────────────────────────
  let sourceRootCount = 0;
  let degraded = false;
  let full: FullBackupRecord | null = null;
  try {
    full = opts.localGitProbes ? await coveringFullBackup(engine, now.getTime()) : null;
    const rows = await loadAllSources(engine);
    const authorities = await connectorAuthorities(
      engine,
      rows.filter((r) => !r.archived).map((r) => ({ id: r.id, kind: parseSourceConfig(r.config).kind })),
    );
    const byRoot = new Map<string, { ids: string[]; dbOnly: boolean }>();
    let skippedOverCap = 0;
    // Root discovery is itself a git subprocess — memoize per local_path, count
    // it against the probe cap, skip it entirely on probe-less runs (their
    // assets are 'unknown' either way and probe-less results never persist).
    const rootByPath = new Map<string, string | null>();
    let discoveries = 0;
    for (const row of rows) {
      if (row.archived) continue;
      if (authorities.get(row.id) === 'connector_database') {
        pushAsset(assets, connectorAsset(row.id, true)); // local_path, if any, is not canonical
        continue;
      }
      if (!row.local_path) continue;
      if (!existsSync(row.local_path)) {
        // The most disk-loss-adjacent state of all: a registered path that is
        // GONE. Surface it (unknown — it may live on another machine or have
        // moved) instead of silently skipping. An unmanaged connector's cache
        // is rebuilt by its next sweep, so it takes the connector verdict.
        pushAsset(assets, authorities.get(row.id) === 'unmanaged' ? connectorAsset(row.id, false) : {
          kind: 'source_repo',
          id: row.id,
          state: 'unknown',
          detail: 'local_path not found on this machine',
          fix_argv: null,
        });
        continue;
      }
      let root: string;
      if (!opts.localGitProbes) {
        root = row.local_path; // group by raw path — no subprocess on untrusted paths
      } else if (rootByPath.has(row.local_path)) {
        const memo = rootByPath.get(row.local_path)!;
        if (memo === null) {
          // Every source at a known non-repo path gets its own asset row.
          pushAsset(assets, notARepoAsset(row, authorities.get(row.id), full));
          continue;
        }
        root = memo;
      } else if (discoveries >= BACKUP_PROBE_ROOT_CAP) {
        skippedOverCap++;
        pushAsset(assets, { kind: 'source_repo', id: row.id, state: 'unknown', detail: 'probe_cap', fix_argv: null });
        continue;
      } else {
        discoveries++;
        await yieldLoop();
        try {
          root = discoverGitRoot(row.local_path);
          rootByPath.set(row.local_path, root);
        } catch {
          rootByPath.set(row.local_path, null);
          pushAsset(assets, notARepoAsset(row, authorities.get(row.id), full));
          continue;
        }
      }
      // Read gbrain.yml BEFORE the workspace dedup below: a source in the workspace root still owes this answer.
      let dbOnly = false;
      try {
        dbOnly = readDbOnlyDeclared(row.local_path);
      } catch {
        // gbrain.yml cannot be read: db_only tiering is UNKNOWN, not absent.
        pushAsset(assets, { kind: 'db_only', id: row.id, state: 'unknown', detail: 'storage_config_unreadable' });
      }
      if (root === workspaceRoot) continue; // the workspace asset above owns it
      const entry = byRoot.get(root);
      if (entry) {
        entry.ids.push(row.id);
        entry.dbOnly = entry.dbOnly || dbOnly;
      } else {
        byRoot.set(root, { ids: [row.id], dbOnly });
      }
      // db_only exposure rides as its own info asset (per source repo).
      if (dbOnly) {
        pushAsset(assets, {
          kind: 'db_only',
          id: row.id,
          state: 'info',
          detail:
            'db_only dirs configured: those pages are not in git and the DB file is deliberately not backed up. ' +
            'Dump them somewhere OUTSIDE the gitignored dirs (--restore-only is the wrong direction for a backup); ' +
            'run gbrain doctor (undeclared_db_only_pages) for the page-level audit.',
          // One source per dump directory: an unscoped export refuses when two
          // sources share a slug, and a second dump refuses an occupied dir.
          // BACKUP_DIR is a placeholder with no shell metacharacters, so a
          // verbatim paste cannot redirect (`<dir>/x` would truncate `/x`).
          fix_argv: ['gbrain', 'export', '--source', row.id, '--dir', `BACKUP_DIR/${row.id}`],
        });
      }
    }

    sourceRootCount = byRoot.size;
    let probed = 0;
    for (const [root, { ids }] of byRoot) {
      const id = ids.join(', ');
      if (!opts.localGitProbes) {
        pushAsset(assets, { kind: 'source_repo', id, state: 'unknown', detail: 'probes_skipped', fix_argv: null });
        continue;
      }
      if (probed >= BACKUP_PROBE_ROOT_CAP) {
        skippedOverCap++;
        pushAsset(assets, { kind: 'source_repo', id, state: 'unknown', detail: 'probe_cap', fix_argv: null });
        continue;
      }
      probed++;
      await yieldLoop();
      repositories.push({ root, index: assets.length });
      pushAsset(assets, await assessBackupRepository(root, 'source_repo', id, now, undefined, previousAssets.get(`source_repo:${id}`)));
    }
    if (skippedOverCap > 0) {
      process.stderr.write(
        `[backup] probe cap: ${skippedOverCap} git root(s) beyond ${BACKUP_PROBE_ROOT_CAP} were not probed this run\n`,
      );
    }
  } catch {
    // Sources unreadable (engine down / legacy schema): the verdict is
    // DEGRADED — it must never overwrite a probed cache (getBackupStatus).
    degraded = true;
  }

  if (remoteBudget) {
    const ordered = repositories.filter(({ index }) => assets[index].configured_remote === true).sort((a, b) => {
      const left = assets[a.index].verification;
      const right = assets[b.index].verification;
      return Number(left?.state === 'verified') - Number(right?.state === 'verified')
        || (Date.parse(left?.checked_at ?? '') || 0) - (Date.parse(right?.checked_at ?? '') || 0);
    });
    for (const { root, index } of ordered) {
      const asset = assets[index];
      if (!budgetAllowsProbe(remoteBudget)) {
        if (asset.verification?.state !== 'verified') {
          asset.verification = { ...asset.verification, state: 'budget_exhausted' };
        }
        continue;
      }
      await yieldLoop();
      const probed = await assessBackupRepository(root, asset.kind as 'source_repo' | 'bootstrap_workspace', asset.id, now, remoteBudget);
      // A deferred probe (the slot closed between the pre-check and the call) keeps first-pass verified evidence; a real transport failure still supersedes it.
      assets[index] = probed.verification?.state === 'budget_exhausted' && asset.verification?.state === 'verified' ? asset : probed;
    }
  }

  // ── Harness-native skill dirs (installed COPIES — info only) ──────────────
  try {
    const bridge = loadBridgeState();
    if (bridge.entries.length > 0) {
      pushAsset(assets, {
        kind: 'harness_skills',
        id: `${bridge.entries.length} harness skill dir(s)`,
        state: 'info',
        detail: 'installed copies; the originals live in brain/skill repos and are covered above',
        fix_argv: null,
      });
    }
  } catch {
    /* Correct empty: this info row only lists installed COPIES (the originals are covered above); it never changes the verdict. */
  }

  // ── DB-only brain (the worst-case user) ───────────────────────────────────
  const pageCountRaw = await countLivePages(engine);
  if (pageCountRaw === null) degraded = true;
  const pageCount = pageCountRaw ?? 0;
  const hasGitBackedAsset = assets.some(
    (a) => a.kind === 'source_repo' || (a.kind === 'bootstrap_workspace' && a.state !== 'no_remote' && a.detail !== 'receipt_unreadable'),
  );
  let pagesAtRisk = 0;
  if (!degraded && pageCount > 0 && sourceRootCount === 0 && !hasGitBackedAsset && workspaceRoot === null) {
    if (engine.kind === 'postgres') {
      pushAsset(assets, {
        kind: 'db_content',
        id: 'brain database',
        state: 'info',
        detail:
          `Postgres contains ${pageCount} pages; database placement and external backups were not verified — ` +
          'add a source repo (gbrain sources add) and back up the database with pg_dump (gbrain export is not a backup)',
        fix_argv: ['gbrain', 'bootstrap', 'repo'],
      });
    } else if (full) {
      if (!assets.some(a => a.kind === 'db_content')) pushAsset(assets, fullBackupAsset('brain database', full));
    } else {
      pagesAtRisk = pageCount;
      pushAsset(assets, {
        kind: 'db_content',
        id: 'brain database',
        state: 'no_remote',
        detail: `${pageCount} pages live ONLY in the local DB — a disk loss loses all of them (gbrain sources add / gbrain bootstrap repo)`,
        fix_argv: ['gbrain', 'bootstrap', 'repo'],
      });
    }
  }

  const totals = {
    assets: assets.length,
    no_remote: assets.filter((a) => a.state === 'no_remote').length,
    unpushed: assets.filter((a) => a.state === 'unpushed').length,
    failing: assets.filter((a) => a.state === 'failing').length,
    configured_repos: assets.filter(a => a.configured_remote === true).length,
    recoverable_repos: assets.filter(isVerifiedRecoverable).length,
    remote_timeouts: assets.filter(isRemoteTimeout).length,
    pages_at_risk: pagesAtRisk,
  };
  const maturity = assets.some(assetBlocksRecovery) ? await brainMaturity(engine) : undefined;
  if (maturity === null) degraded = true;

  return currentBackupEvidence({
    schema_version: BACKUP_STATUS_SCHEMA_VERSION,
    checked_at: now.toISOString(),
    gbrain_version: VERSION,
    interval_days: Math.round(backupIntervalMs() / (24 * 60 * 60 * 1000)) || BACKUP_INTERVAL_DAYS_DEFAULT,
    computed_by: opts.computedBy ?? 'cli',
    overall: totals.no_remote > 0 ? 'warn' : 'ok',
    totals,
    assets,
    ...(degraded ? { degraded: true } : {}),
    ...(remoteBudget ? { remote_check_at: now.toISOString() } : {}),
    recovery_scope: BACKUP_RECOVERY_SCOPE,
    ...(maturity ? { maturity } : {}),
  }, now.getTime());
}

/**
 * True when this process is operating on the HOST brain. The status cache is
 * host-scoped (~/.gbrain/backup-status.json has no brain dimension), so a
 * compute against a mounted brain (--brain flag threaded by the caller, or
 * GBRAIN_BRAIN_ID / a .gbrain-mount dotfile picked up by a detached spawn)
 * must neither read nor write the host cache — an empty mounted brain's `ok`
 * silencing a real host warn is cache poisoning.
 */
function operatingOnHostBrain(): boolean {
  try {
    return resolveBrainId(undefined) === 'host';
  } catch {
    // Correct as host: the resolver throws only for a malformed id, and mount ids are validated
    // when a mount is created, so an id that fails validation cannot name a mounted brain (a typo
    // in the env var). Treating it as host keeps what the owner reads today; it changes no verdict.
    return true; // resolver default is host; fail toward normal behavior
  }
}

/** Minimum gap between two continuation sweeps, so a burst of doctor calls shares one probe pass. */
export const BACKUP_CONTINUATION_THROTTLE_MS = 60_000;

/**
 * #6614/#6687: a cached verdict still owes remote probes when a configured
 * repository was cut off by the per-call budget or holds verified evidence
 * older than the evidence window. Real failures (unavailable, mismatch,
 * missing_ref) are not pending, so they are not retried on every check.
 */
function hasPendingRepoEvidence(cached: BackupStatus | null, nowMs: number): boolean {
  return (cached?.assets ?? []).some((a) => {
    if (!isRepoAsset(a) || a.configured_remote !== true) return false;
    const state = a.verification?.state;
    if (state === 'budget_exhausted' || state === 'stale') return true;
    if (state !== 'verified') return false;
    const age = nowMs - Date.parse(a.verification?.checked_at ?? '');
    return !Number.isFinite(age) || age < 0 || age > BACKUP_VERIFICATION_MAX_AGE_MS;
  });
}

export async function getBackupStatus(
  engine: BrainEngine,
  opts: BackupCoverageOpts & { forceRefresh?: boolean },
): Promise<BackupStatus> {
  const hostBrain = operatingOnHostBrain();
  const cached = hostBrain ? loadBackupStatus() : null;
  const nowMs = (opts.now ?? new Date()).getTime();
  const remoteAge = nowMs - Date.parse(cached?.remote_check_at ?? '');
  const remoteDue = opts.localGitProbes === true && opts.verifyRemoteRefs === true
    && (!Number.isFinite(remoteAge) || remoteAge < 0 || remoteAge > BACKUP_VERIFICATION_MAX_AGE_MS
      || (remoteAge >= BACKUP_CONTINUATION_THROTTLE_MS && hasPendingRepoEvidence(cached, nowMs)));
  if (!opts.forceRefresh && cached && !isBackupStatusStale(cached, nowMs) && !remoteDue) {
    const current = currentBackupEvidence(cached, nowMs);
    // The cache keeps git evidence for its interval, but the page+fact count it
    // took (often at init, on an empty brain) decides whether coaching is due:
    // re-read it while the cached count still says "too young to coach".
    if (!current.maturity || backupCoachingDue(current, nowMs)) return current;
    const maturity = await brainMaturity(engine);
    if (maturity) return { ...current, maturity };
    // Unreadable recount: drop the stale "young" count (coaching is due again) and say so.
    return degradedFromCache(current, nowMs);
  }
  try {
    const fresh = await computeBackupCoverage(engine, { ...opts, previousStatus: cached ?? undefined });
    if (fresh.degraded && cached) return degradedFromCache(cached, nowMs);
    if (opts.localGitProbes && !fresh.degraded && hostBrain) {
      // The save gets its own guard: a failed WRITE (disk full) must not
      // discard the fresh verdict the caller just probed for.
      try {
        saveBackupStatus(fresh);
      } catch {
        process.stderr.write('[backup] could not persist the verdict cache (continuing with the fresh result)\n');
      }
      process.stderr.write(
        `[backup] checked ${fresh.totals.assets} asset(s): ${fresh.totals.no_remote} without a git remote (computed_by=${fresh.computed_by})\n`,
      );
    }
    return fresh;
  } catch (err) {
    if (cached) return degradedFromCache(cached, nowMs);
    throw err;
  }
}

// ── Serve-side in-process refresher (stdio transport ONLY) ──────────────────
//
// For the primary cohort (Claude Code + PGLite + a long-running stdio serve
// holding the single-writer lock) this is the ONLY automatic compute path —
// the detached CLI spawn dies on the lock. Trust defense (D4 + WP1/D7): the
// caller (mcp/dispatch.ts) gates this on `opts.transport === 'stdio'` — the
// same transport-LOCALITY axis localOnly ops use; 'http' or UNSET never
// reaches here. The refresher is NOT caller-parameterized: it takes no
// request arguments, runs fixed read-only git subcommands via execFile array
// args, and only writes a machine-owned file under ~/.gbrain.

let refreshInFlight = false;
let lastRefreshAttemptMs = 0;
/** Failure/attempt throttle so a broken compute can't retry per dispatch. */
const REFRESH_ATTEMPT_FLOOR_MS = 60 * 60 * 1000;

export function __resetBackupRefreshForTests(): void {
  refreshInFlight = false;
  lastRefreshAttemptMs = 0;
}

/**
 * Fire-and-forget, module-level single-flight. Recomputes when the cache is
 * stale-or-absent OR when the cached verdict is `warn` and the cache is >24h
 * old (so a raw-git fix surfaces within a day in the serve cohort). Never
 * throws.
 */
export function maybeRefreshBackupStatusInProcess(engine: BrainEngine): void {
  try {
    if (refreshInFlight) return;
    if (backupCheckDisabled()) return;
    const now = Date.now();
    if (now - lastRefreshAttemptMs < REFRESH_ATTEMPT_FLOOR_MS) return;
    const cached = loadBackupStatus();
    const warnAging =
      cached?.overall === 'warn' && now - Date.parse(cached.checked_at) > 24 * 60 * 60 * 1000;
    if (cached && !isBackupStatusStale(cached, now) && !warnAging) {
      // Arm the attempt floor on the healthy path too: steady-state dispatch
      // must not pay three file reads per tool call — recheck at most hourly
      // (a <=1h detection delay is noise against the 30-day interval).
      lastRefreshAttemptMs = now;
      return;
    }
    refreshInFlight = true;
    lastRefreshAttemptMs = now;
    void getBackupStatus(engine, { localGitProbes: true, computedBy: 'serve', forceRefresh: true })
      // Correct to drop: getBackupStatus already keeps the cache on failure, and the hourly attempt floor stops a retry loop.
      .catch(() => {})
      .finally(() => {
        refreshInFlight = false;
      });
  } catch {
    /* never break dispatch over a refresher */
  }
}
