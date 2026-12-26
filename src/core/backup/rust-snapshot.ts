/**
 * `gbrain backup create` and `backup restore` of a Rust brain (PR 21b). The PGLite bodies stay in snapshot.ts; this file
 * is the Rust half and the two entry points that choose between them (`createBackup`, `restoreBackup`).
 *
 * create: output checks -> `rustBackupPreflight` (layout, 8 GiB cap) -> bootstrap lock -> engine as owner or client of the
 *   brain's owner -> `snapshotStore` (one committed generation, writers keep going) -> `verifyStoreDir` against the
 *   manifest -> the restore census on a scratch copy, retaking the snapshot while work is unfinished (3 times, 60 s) ->
 *   file and config inventory before/after -> archive v1 with `store/{records.redb,FORMAT,SNAPSHOT.json}`.
 * restore: addon and mode checks (before any folder is reserved) -> absent-root reservation -> extraction -> phase 1: the
 *   restored bytes equal the snapshot (`verifyStoreDir`, read-only) -> purge check by request id -> census refusals ->
 *   phase 2: `restoreQuarantine` (one transaction) -> clean-close check -> publish.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { VERSION } from '../../version.ts';
import { acquireBootstrapLock } from '../bootstrap/lock.ts';
import { configDir, type GBrainConfig } from '../config.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { AgentInstallError, checkedManagedPaths, checkedRoot, confinedPath, privateWrite, readFileConfigState, readInstallReceipt, syncDirectory, type AgentInstallReceipt } from '../agent-install/state.ts';
import { openRustEngine, type RustEngine } from '../rust-engine.ts';
import { loadRustAddon, type RustAddon } from '../rust-engine/addon-loader.ts';
import { forwardWholeOperation } from '../rust-engine/owner-ipc/whole-op.ts';
import { snapshotStore, type SnapshotStatus } from '../rust-engine/store-snapshot.ts';
import { openRustStore, verifyStoreDir, type StoreSnapshotManifest, type StoreVerifyReport } from '../rust-engine/store.ts';
import type { RestoreCensus } from '../rust-engine/restore-types.ts';
import { namesPurge, PURGE_MIRROR_FILE, purgeReplayNotes, readPurgeRecord, replayState, lacksOnlyMarker, startPurgeRecord, type PurgeMirrorIntent, type PurgeMirrorLine, type PurgeReplayResult, type ReplayRecord } from '../belief/purge-mirror.ts';
import { validateSharedSkillRestoreMode, type SharedSkillRestoreOptions } from '../shared-skills/restore.ts';
import { hashFile, readBackupArchive, readBackupManifest, writeBackupArchive, type ArchiveManifest } from './archive.ts';
import { protectNewBackupPath } from './private-path.ts';
import { rebaseManagedConfig, sanitizedConfig, syncRestoredTree, walkFiles, createPgliteBackup, restorePgliteBackup } from './snapshot.ts';
import { relativeBackupPath, type RestoredSource } from './quarantine.ts';
import { settingsKeptOnRestore } from './restored-sources.ts';
import { actingSetting, recordedValue, removedSettingNotice, withoutActingSettings } from './acting-settings.ts';
import { leaveOutActingFiles } from './restored-files.ts';
import { checkedSourceNames, collectOutsideFiles, giveBackNames, publishWithOutside, recordRestoredSources, restoredSourceLines, type ArchivedSource, type SourceFileOptions } from './source-files.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { rustBackupPreflight, RUST_STORE_FILES } from './preflight.ts';
import { RESTORE_REFUSAL_DOCS, buildQuarantinePlan, checkStoreIdentity, restoreAddonSupportsSafety, restoreRefusal, restoreRefusalFor } from './rust-restore-safety.ts';

/** The snapshot is retaken while it holds unfinished work: this many snapshots, over this long. */
export const SNAPSHOT_ATTEMPTS = 3;
export const SNAPSHOT_BUDGET_MS = 60_000;
const STORE_ENTRIES = ['store/records.redb', 'store/FORMAT', 'store/SNAPSHOT.json'] as const;

interface RustSourceInventory extends ArchivedSource { incarnation: string }
interface RustBackupMetadata {
  kind: 'gbrain-rust';
  created_at: string;
  gbrain_version: string;
  schema_version: number;
  original_root: string;
  classification: 'sensitive-full-database-state';
  /** The store's own identity: a different namespace from the container's `format_version` (always 1). */
  store: { engine_format_version: number; generation: number; brain_id: string; schema_version: number; snapshot_manifest_sha256: string };
  sources: RustSourceInventory[];
  /** Archived path -> the name a file gets back (source-files.ts). */
  source_names?: Record<string, string>;
  source_files_left_out?: Record<string, string[]>;
  omitted: string[];
  credential_references: string[];
  managed_paths: string[];
  installation: AgentInstallReceipt | null;
}

export interface RustBackupOptions extends SourceFileOptions {
  output: string; root?: string;
  /** The addon to use instead of the one gbrain's loader finds (tests). */
  addon?: RustAddon;
  /**
   * Seams for the unfinished-work retake: attempts, the wait between them, and the whole budget (milliseconds); `onWait`
   * runs before each wait with the work that was found (a test lets the work finish there).
   */
  retake?: { attempts?: number; waitMs?: number; budgetMs?: number; onWait?: (attempt: number, pending: string[]) => Promise<void> | void };
}
export interface RustBackupResult { archive: string; manifest: ArchiveManifest; restore_blockers: string[] }

/** Adds the versions and the restore id to a refusal's `detail`, so a report of it can be matched to a build and a staging folder. */
function withRuntime<E extends { detail?: string }>(error: E, addon: RustAddon, restoreId?: string): E {
  error.detail = `${error.detail ?? ''} gbrain=${VERSION} addon_build=${addon.engineBuild}${restoreId ? ` diagnostic=${restoreId}` : ''}`.trim();
  return error;
}

const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));
const sha256Of = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const isRustConfig = (config: unknown): boolean => (config as { engine?: unknown } | null)?.engine === 'rust';

/** Runs `read` on a store opened from a scratch copy of the snapshot: a normal open commits (builder, format repair), so the snapshot itself stays as taken. */
async function withCopy<T>(addon: RustAddon, dir: string, read: (store: Awaited<ReturnType<typeof openRustStore>>) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(dirname(dir), 'census-'));
  try {
    for (const name of RUST_STORE_FILES) copyFileSync(join(dir, name), join(scratch, name), constants.COPYFILE_FICLONE);
    const store = await openRustStore(addon, scratch);
    try { return await read(store); } finally { await store.close(); }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

type SnapshotSource = { id: string; incarnation?: unknown; local_path: string | null };

/** The census and the source rows of one snapshot, read from the same copy, so the incarnations the purge check uses belong to the snapshot that is archived. */
const readOfCopy = (addon: RustAddon, dir: string): Promise<{ census: RestoreCensus; rows: SnapshotSource[] }> =>
  withCopy(addon, dir, async store => ({ census: await store.restoreCensus([]), rows: await store.brain.listAllSources({ includeArchived: true }) as SnapshotSource[] }));

const pendingWork = (census: RestoreCensus): string[] => census.blockers
  .filter(b => b.reason === 'pending_requests' || b.reason === 'recovery_required').map(b => `${b.reason} ${b.count}`);

/** One snapshot of the brain `engine` owns (or reaches through its owner), verified against its own manifest. */
async function takeSnapshot(engine: RustEngine, addon: RustAddon, target: string, opId: string): Promise<StoreSnapshotManifest> {
  const sent = forwardWholeOperation<SnapshotStatus>(engine, 'snapshotStore', [target, { opId }]);
  const status = sent ? await sent : await snapshotStore(engine, target, { opId });
  if (!status.manifest) throw new AgentInstallError('snapshot_failed', 'The brain owner returned no snapshot manifest.');
  const report = await verifyStoreDir(addon, target, status.manifest);
  if (report.verdict !== 'ok') throw new AgentInstallError('snapshot_verify_failed', `The snapshot did not verify against its manifest (${report.verdict}: ${report.mismatches.join(', ') || report.integrity || 'no detail'}). Nothing was archived.`);
  return status.manifest;
}

export async function createRustBackup(options: RustBackupOptions): Promise<RustBackupResult> {
  const root = checkedRoot(options.root ?? dirname(configDir()));
  if (!isAbsolute(options.output)) throw new AgentInstallError('absolute_output_required', 'Backup output must be an absolute path.');
  const output = resolve(options.output);
  if (existsSync(output)) throw new AgentInstallError('backup_exists', 'Backup destination already exists; select a new filename.');
  if (!existsSync(dirname(output))) throw new AgentInstallError('output_parent_missing', 'Create a private backup destination directory first.');
  const state = readFileConfigState(join(root, '.gbrain', 'config.json'));
  if (state.kind !== 'present' || !isRustConfig(state.config) || state.config.remote_mcp || state.config.database_url) {
    throw new AgentInstallError('rust_required', 'A Rust backup needs an existing file-configured Rust brain.');
  }
  const dbPath = state.config.database_path;
  if (typeof dbPath !== 'string' || !existsSync(dbPath)) throw new AgentInstallError('unmanaged_database_path', 'This recovery format requires .gbrain/brain.rust within the selected root.');
  const managedFiles = (): string[] => checkedManagedPaths(root, readInstallReceipt(root, 'brain.rust')?.managed_paths ?? []).flatMap(path => walkFiles(root, path));
  const refusal = rustBackupPreflight(root, dbPath, () => managedFiles().reduce((sum, path) => sum + lstatSync(confinedPath(root, path)).size, 0));
  if (refusal) throw refusal;
  confinedPath(root, '.gbrain/brain.rust');
  const addon = options.addon ?? await loadRustAddon();
  const proto = (addon as { Brain?: { prototype?: Record<string, unknown> } }).Brain?.prototype;
  if (typeof proto?.snapshotTo !== 'function' || typeof proto?.restoreCensus !== 'function') {
    throw new AgentInstallError('backup_addon_too_old', 'This gbrain\'s Rust addon is older than the snapshot step, so it cannot back up a Rust brain. Install the current gbrain and its Rust addon, then run the backup again.');
  }
  const lock = await acquireBootstrapLock(root);
  let work: string | undefined;
  const engine = openRustEngine({ addon, databasePath: dbPath });
  try {
    work = mkdtempSync(join(dirname(output), '.gbrain-backup-')); chmodSync(work, 0o700);
    await protectNewBackupPath(work, 'directory');
    const receipt = readInstallReceipt(root, 'brain.rust');
    // As owner the engine holds the brain's lock until publication completes; as a client it asks the owner for the copy.
    await engine.connect({ engine: 'rust', database_path: dbPath } as never);
    const managedPaths = checkedManagedPaths(root, receipt?.managed_paths ?? []);
    const excludedPaths: string[] = [];
    const originals = [...new Set(managedPaths.flatMap(path => walkFiles(root, path, excludedPaths)))].sort();
    const inventoryBefore = originals.map(path => ({ path, ...hashFile(confinedPath(root, path)) }));

    // The snapshot is retaken while it holds unfinished write work: a restore refuses such an archive (pending_requests).
    const attempts = options.retake?.attempts ?? SNAPSHOT_ATTEMPTS;
    const waitMs = options.retake?.waitMs ?? Math.floor(SNAPSHOT_BUDGET_MS / SNAPSHOT_ATTEMPTS);
    const deadline = Date.now() + (options.retake?.budgetMs ?? SNAPSHOT_BUDGET_MS);
    let snapshotDir = '';
    let manifest: StoreSnapshotManifest | undefined;
    let census: RestoreCensus | undefined;
    let rows: SnapshotSource[] = [];
    const stillPending: string[] = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
      snapshotDir = join(work, `snapshot-${attempt}`);
      manifest = await takeSnapshot(engine, addon, snapshotDir, `backup-${randomUUID()}`);
      ({ census, rows } = await readOfCopy(addon, snapshotDir));
      stillPending.splice(0, stillPending.length, ...pendingWork(census));
      if (!stillPending.length) break;
      rmSync(snapshotDir, { recursive: true, force: true });
      if (attempt < attempts) { if (Date.now() + waitMs > deadline) break; await options.retake?.onWait?.(attempt, [...stillPending]); await sleep(waitMs); }
    }
    if (stillPending.length || !manifest || !census) {
      throw new AgentInstallError('writers_active', `The brain kept unfinished write work (${stillPending.join(', ')}) in every snapshot taken over ${Math.round((options.retake?.budgetMs ?? SNAPSHOT_BUDGET_MS) / 1000)} s, and a restore would refuse such an archive. Pause writers (gbrain serve, jobs and autopilot, agent sessions) and retry.`);
    }
    // The inventory comes from the snapshot that is archived. A source without an incarnation would let the purge check skip every purge of it, so it refuses the backup.
    const sources: RustSourceInventory[] = rows.map(row => {
      if (typeof row.incarnation !== 'string' || !row.incarnation) {
        throw new AgentInstallError('source_incarnation_missing', `Source ${row.id} has no incarnation in the snapshot, so a restore could not tell which purges are its own. Nothing was archived.`);
      }
      const rel = row.local_path ? relativeBackupPath(root, row.local_path) : null;
      return { id: row.id, incarnation: row.incarnation, local_path: row.local_path,
        managed_relative_path: rel && managedPaths.some(p => rel === p || rel.startsWith(p + '/')) ? rel : null };
    });
    const snapshotJson = join(snapshotDir, 'SNAPSHOT.json');
    const inventoryAfter = [...new Set(managedPaths.flatMap(path => walkFiles(root, path)))].sort().map(path => ({ path, ...hashFile(confinedPath(root, path)) }));
    if (JSON.stringify(inventoryBefore) !== JSON.stringify(inventoryAfter) || JSON.stringify(readFileConfigState(join(root, '.gbrain', 'config.json'))) !== JSON.stringify(state)) {
      throw new AgentInstallError('writers_active', 'Managed files or configuration changed during backup. Pause writers and retry.');
    }
    const snapshot = manifest;
    const outside = collectOutsideFiles({ root, work, sources, managedPaths, config: state.config,
      used: [...STORE_ENTRIES.map(path => ({ path, size: statSync(join(snapshotDir, path.slice(6))).size })), ...inventoryBefore], skip: options.skipSources, onSize: options.onSize });
    const archive = await publishWithOutside(outside, work, state.config, async outside => {
      const archivedPaths = [...managedPaths, ...outside.managed];
      const credentialReferences: string[] = [], externalPaths: string[] = [];
      privateWrite(join(work!, 'config.json'), JSON.stringify(sanitizedConfig(outside.config, credentialReferences), null, 2) + '\n');
      rebaseManagedConfig(outside.config, root, root, archivedPaths, externalPaths);
      const metadata: RustBackupMetadata = {
        kind: 'gbrain-rust', created_at: new Date().toISOString(), gbrain_version: VERSION, schema_version: snapshot.schema_version,
        original_root: root, classification: 'sensitive-full-database-state',
        store: { engine_format_version: snapshot.engine_format_version, generation: snapshot.generation, brain_id: snapshot.brain_id,
          schema_version: snapshot.schema_version, snapshot_manifest_sha256: sha256Of(readFileSync(snapshotJson)) },
        sources: sources.map(source => ({ ...source, archived_files: outside.sources[source.id] })), managed_paths: archivedPaths, source_names: outside.names, source_files_left_out: outside.leftOut, installation: receipt, credential_references: credentialReferences,
        omitted: [
          'Runtime packages and Bun; reinstall with gbrain-setup.',
          'Known standalone credential/environment filenames and cache/browser/backup directories are excluded from managed trees; their paths are inventoried. Other memory files may contain secrets.',
          'Unmanaged files, including .gbrain/credential-deliveries, browser sessions, git metadata, caches and prior backups outside managed data paths, are not included.',
          'The owner socket and lock file of the brain directory are never archived.',
          ...excludedPaths, ...externalPaths,
          ...(state.config.storage && (state.config.storage as { backend?: string }).backend !== 'local' ? ['Remote object storage content is not included; reconnect and verify the configured storage backend.'] : []),
          ...outside.omitted,
          'Native harness skills/routines must be reattached and verified; no platform account state is included.',
        ],
      };
      return writeBackupArchive(output, { ...metadata }, [
        ...STORE_ENTRIES.map(path => ({ path, file: join(snapshotDir, path.slice(6)) })),
        { path: 'config.json', file: join(work!, 'config.json') },
        ...inventoryBefore.map(entry => ({ path: `files/${entry.path}`, file: confinedPath(root, entry.path), expected: entry })),
        ...outside.files,
      ]);
    });
    const restore_blockers = census.blockers.map(b => `This archive would not restore on this build yet: ${b.reason} (${b.count}${b.detail ? `, ${b.detail}` : ''}). See ${RESTORE_REFUSAL_DOCS}.`);
    return { archive: output, manifest: archive, restore_blockers };
  } finally {
    try { await engine.disconnect(); } finally {
      try { if (work) rmSync(work, { recursive: true, force: true }); } finally { lock.release(); }
    }
  }
}

function rustMetadataOf(manifest: ArchiveManifest): RustBackupMetadata {
  const value = manifest as unknown as RustBackupMetadata;
  const bad = (what: string): never => { throw new AgentInstallError('invalid_backup', `Invalid Rust backup metadata: ${what}.`); };
  if (value.kind !== 'gbrain-rust' || value.classification !== 'sensitive-full-database-state' || typeof value.original_root !== 'string') bad('kind');
  if (!Number.isInteger(value.schema_version) || value.schema_version < 1 || !Array.isArray(value.sources) || !Array.isArray(value.managed_paths) || !Array.isArray(value.credential_references) || !Array.isArray(value.omitted)) bad('shape');
  const store = value.store;
  if (!store || !Number.isInteger(store.engine_format_version) || !Number.isInteger(store.generation) || typeof store.brain_id !== 'string' || !Number.isInteger(store.schema_version) || !/^[a-f0-9]{64}$/.test(store.snapshot_manifest_sha256)) bad('store identity');
  if (store.schema_version !== value.schema_version) bad('schema version');
  if (relativeBackupPath(value.original_root, value.original_root) !== '') bad('archived root');
  if (value.schema_version > LATEST_VERSION) throw new AgentInstallError('newer_backup_schema', 'Upgrade GBrain before restoring this newer database schema.');
  checkedManagedPaths(null, value.managed_paths);
  checkedSourceNames(value.source_names);
  if ([...value.credential_references, ...value.omitted].some(v => typeof v !== 'string')) bad('reconnect inventory');
  for (const source of value.sources) {
    if (!source || typeof source.id !== 'string' || (source.local_path !== null && typeof source.local_path !== 'string') || typeof source.incarnation !== 'string' || !source.incarnation) bad('source inventory');
  }
  if (value.installation && (!['grok-bot', 'muse'].includes(value.installation.harness) || typeof value.installation.source_id !== 'string' || !value.sources.some(s => s.id === value.installation!.source_id))) bad('installer identity');
  return value;
}

/** True only when the path is not there (ENOENT). A permission or I/O error is thrown: a mirror that cannot be searched is not a mirror that never existed. */
function isAbsentFile(path: string): boolean {
  try { statSync(path); return false; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
}

/** The archive's source inventory against the sources of the verified restored store: an omitted, duplicated or different source is an archive that was not made from this store. */
function bindSourceInventory(archived: RustSourceInventory[], actual: SnapshotSource[]): void {
  const key = (s: { id: string; incarnation?: unknown; local_path?: string | null }): string => JSON.stringify([s.id, s.incarnation, s.local_path ?? null]);
  const want = actual.map(key).sort();
  const have = archived.map(key).sort();
  if (want.length !== have.length || want.some((k, i) => k !== have[i]) || new Set(archived.map(s => s.id)).size !== archived.length) {
    throw new AgentInstallError('invalid_backup', 'The archive\'s source inventory does not match the sources of its verified store. Preserve the archive and use a verified backup.');
  }
}

type MirrorRead = { state: 'ok'; lines: PurgeMirrorLine[] } | { state: 'unavailable' } | { state: 'corrupt' };

/** The purge mirror, with the three outcomes kept apart: absent (the root is gone), readable, or damaged. */
export function readMirrorForRestore(path: string): MirrorRead {
  try {
    if (isAbsentFile(path)) return isAbsentFile(join(dirname(path), 'config.json')) ? { state: 'unavailable' } : { state: 'ok', lines: [] };
    const lines = readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as PurgeMirrorLine);
    const intents = new Set(lines.filter(l => l && l.kind === 'intent').map(l => (l as PurgeMirrorIntent).request));
    const named = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
    const whole = lines.every(l => l && typeof l === 'object' && named(l.request)
      && ((l.kind === 'committed' && intents.has(l.request)) || (l.kind === 'intent' && named((l as PurgeMirrorIntent).source_id) && named((l as PurgeMirrorIntent).source_incarnation))));
    const back = readPurgeRecord(path).taken_back;
    return whole ? { state: 'ok', lines: back ? lines.filter(l => !back.includes(l.request)) : lines } : { state: 'corrupt' };
  } catch { return { state: 'corrupt' }; }
}

/** The mirror's intents for the source incarnations this archive holds, split by whether the purge committed. */
function purgesToCheck(lines: PurgeMirrorLine[], sources: RustSourceInventory[]): { committed: PurgeMirrorIntent[]; intentOnly: PurgeMirrorIntent[] } {
  const done = new Set(lines.filter(l => l.kind === 'committed').map(l => l.request));
  const seen = new Set<string>();
  const mine = lines.filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && sources.some(s => s.id === l.source_id && s.incarnation === l.source_incarnation))
    .filter(l => !seen.has(l.request) && !!seen.add(l.request));
  return { committed: mine.filter(l => done.has(l.request)), intentOnly: mine.filter(l => !done.has(l.request)) };
}

const record = (intent: PurgeMirrorIntent, outcome: ReplayRecord['outcome']): ReplayRecord => ({ request: intent.request, request_id: intent.request_id, scope: intent.scope, outcome });

/** The restore keeps the installation's receipt (a later backup reads its managed paths) but not its launcher: setup-in-agent.sh reads a PGLite install only, so a Rust root is never sent to it. */
const launcherNotRestored = (root: string): string => `The agent launcher and runtime are not recreated for a Rust brain, and setup-in-agent.sh does not support one yet, so do not run it on this root. The restored store and memory files are in place: run gbrain with GBRAIN_HOME=${root} to use them, and reattach the agent harness by hand.`;

/** A restore that publishes holds no OAuth client or local writer (an archive that has one is refused, `archived_authority`), so access is set up again on the restored brain. */
const REISSUE_ACCESS = 'Set up access again on the restored brain: run gbrain auth register-client <name> for each OAuth client and gbrain auth create <name> for each token, and have MCP users sign in again.';

export interface RustRestoreResult {
  root: string; quarantined_jobs: number; reconnect_required: string[]; shared_skills: null; purge_replay: PurgeReplayResult;
  /** The brain id the archive held and the fresh one the restored brain has: the two are never equal. */
  brain_id: { archived: string; restored: string };
  /** False when the brain was published but the ready receipt could not be written: the restore is committed, not failed. */
  receipt_finalized?: false;
  /** Set when the brain is published but its staging directory could not be removed: the restore is committed, and the retained path is named here. */
  cleanup_warning?: string;
}

export async function restoreRustBackup(options: { archive: string; into: string; purgeMirror?: string; recordConfirmed?: boolean; addon?: RustAddon } & SharedSkillRestoreOptions): Promise<RustRestoreResult> {
  const mode = validateSharedSkillRestoreMode(options);
  const root = checkedRoot(options.into);
  if (!existsSync(dirname(root))) throw new AgentInstallError('parent_missing', 'Restore parent directory must already exist.');
  // Both refusals come before a folder is reserved, so a retry needs no new --into.
  const addon = options.addon ?? await loadRustAddon();
  const hasVerify = typeof (addon as { Pool?: { prototype?: Record<string, unknown> } }).Pool?.prototype?.verifyStoreDir === 'function';
  if (!restoreAddonSupportsSafety(addon) || !hasVerify) throw withRuntime(restoreRefusal('restore_addon_too_old'), addon);
  if (mode === 'recovery') throw withRuntime(restoreRefusal('recovery_mode'), addon);
  try { mkdirSync(root, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AgentInstallError('restore_target_exists', 'Restore only into a new, absent root. Existing state is never overwritten.');
    throw error;
  }
  await protectNewBackupPath(root, 'directory');
  const restoreId = randomUUID();
  const receiptPath = join(root, 'restore-receipt.json');
  privateWrite(receiptPath, JSON.stringify({ format_version: 1, restore_id: restoreId, state: 'restoring', mode }) + '\n');
  const stage = mkdtempSync(join(root, '.restore-')); chmodSync(stage, 0o700);
  let published = false;
  let stageDone = false;
  /** Removes the staging directory once the brain is published; a failure is returned as a warning, never thrown. */
  const removeStage = (): string | null => {
    stageDone = true;
    try { rmSync(stage, { recursive: true, force: true }); return null; }
    catch (cause) { return `The restore is complete, but its staging directory ${stage} could not be removed (${(cause as NodeJS.ErrnoException).code ?? (cause as Error).message}). It holds a copy of the archive's extracted files: delete it once you have verified the brain.`; }
  };
  try {
    const payload = join(stage, 'payload'); mkdirSync(payload, { mode: 0o700 });
    const manifest = readBackupArchive(resolve(options.archive), payload);
    const metadata = rustMetadataOf(manifest);
    const paths = manifest.entries.map(e => e.path);
    if (STORE_ENTRIES.some(p => !paths.includes(p)) || !paths.includes('config.json') || paths.some(p => !(STORE_ENTRIES as readonly string[]).includes(p) && p !== 'config.json' && !p.startsWith('files/'))) {
      throw new AgentInstallError('invalid_backup', 'Unexpected backup payload.');
    }
    for (const rel of paths.filter(p => p.startsWith('files/')).map(p => p.slice(6))) {
      if (!metadata.managed_paths.some(p => rel === p || rel.startsWith(p + '/'))) throw new AgentInstallError('invalid_backup', 'Payload is outside the declared managed paths.');
    }
    const state = readFileConfigState(join(payload, 'config.json'));
    if (state.kind !== 'present' || !isRustConfig(state.config) || state.config.remote_mcp) throw new AgentInstallError('invalid_backup', 'Backup configuration is not a local Rust brain.');
    const named = giveBackNames(join(payload, 'files'), paths.filter(p => p.startsWith('files/')).map(p => p.slice(6)), metadata.managed_paths, checkedSourceNames(metadata.source_names));
    const keptFiles = leaveOutActingFiles(join(payload, 'files'), named.paths, named.managed);
    const snapshotEntry = manifest.entries.find(e => e.path === 'store/SNAPSHOT.json')!;
    if (snapshotEntry.sha256 !== metadata.store.snapshot_manifest_sha256) throw new AgentInstallError('invalid_backup', 'The archived store manifest does not match the backup inventory. Preserve the archive and use a verified backup.');
    const expected = JSON.parse(readFileSync(join(payload, 'store', 'SNAPSHOT.json'), 'utf8')) as StoreSnapshotManifest;
    for (const key of ['brain_id', 'generation', 'engine_format_version', 'schema_version'] as const) {
      if (expected[key] !== metadata.store[key]) throw new AgentInstallError('invalid_backup', `The archived store ${key.replace(/_/g, ' ')} does not match the backup inventory. Preserve the archive and use a verified backup.`);
    }
    const restored = join(stage, 'restored'); mkdirSync(restored, { mode: 0o700 });
    const home = join(restored, '.gbrain'); mkdirSync(home, { mode: 0o700 });
    const dbPath = join(home, 'brain.rust'); mkdirSync(dbPath, { mode: 0o700 });
    for (const name of RUST_STORE_FILES) renameSync(join(payload, 'store', name), join(dbPath, name));
    renameSync(join(payload, 'store', 'SNAPSHOT.json'), join(home, 'restore-snapshot.json'));

    // Phase 1: the restored bytes are the snapshot, checked without opening the store the normal way.
    const phase1 = await verifyStoreDir(addon, dbPath, expected);
    if (phase1.verdict !== 'ok') throw new AgentInstallError('restore_verify_failed', `The restored store does not equal the archived snapshot (${phase1.verdict}: ${phase1.mismatches.join(', ') || phase1.integrity || 'no detail'}). Preserve the archive and use a verified backup.`);

    // Purges, by request id: a committed purge the snapshot lacks would come back (F2).
    const mirrorPath = options.purgeMirror ?? join(metadata.original_root, '.gbrain', PURGE_MIRROR_FILE);
    const mirror = readMirrorForRestore(mirrorPath), kept = readPurgeRecord(mirrorPath), { lost, state: mirrorState } = kept;
    const unmarked = kept.last === undefined && namesPurge(kept), confirmed = unmarked && options.recordConfirmed === true && lacksOnlyMarker(kept), gap = kept.gap === true;
    // Phase 2: one writable open for the census and the quarantine. The quarantine moves the generation once; a kept source setting or a removed acting one moves it again.
    const store = await openRustStore(addon, dbPath);
    const settingNotices: string[] = [];
    const removedSettings: Array<{ key: string; value: string }> = [];
    let census: RestoreCensus, quarantine, unverified: PurgeMirrorIntent[] = [], lostNow: string[] = [];
    try {
      // The purge check trusts source identities only from the verified store: the archive's own inventory must say the same, source for source.
      const archived = await store.brain.listAllSources({ includeArchived: true }) as Array<SnapshotSource & { config: unknown }>;
      bindSourceInventory(metadata.sources, archived);
      const toCheck = mirror.state === 'ok' ? purgesToCheck(mirror.lines, metadata.sources) : { committed: [], intentOnly: [] };
      census = await store.restoreCensus(toCheck.committed.map(i => i.request));
      if (mirror.state !== 'corrupt' && lost.length) {
        const missing = new Set((await store.restoreCensus(lost.map(p => p.request))).purges_missing.map(id => id.toLowerCase()));
        lostNow = lost.filter(p => missing.has(p.request.toLowerCase())).map(p => p.request_id ?? p.request);
      }
      // The generation and the format are the ones phase 1 verified against the archive: this open moves the generation (the
      // quarantine) and moves a validated seeded store from an older format to 28, so the census reads the numbers after the open.
      checkStoreIdentity(metadata, { ...census.store, generation: phase1.generation ?? census.store.generation,
        engine_format_version: phase1.engine_format_version ?? census.store.engine_format_version });
      const refusal = restoreRefusalFor({ census, mode, mirror: mirror.state === 'corrupt' ? 'corrupt' : mirror.state === 'unavailable' ? 'unavailable' : 'ok' });
      if (refusal) throw withRuntime(refusal, addon, restoreId);
      if (toCheck.intentOnly.length) {
        const missing = new Set((await store.restoreCensus(toCheck.intentOnly.map(i => i.request))).purges_missing.map(id => id.toLowerCase()));
        unverified = toCheck.intentOnly.filter(i => missing.has(i.request.toLowerCase()));
      }
      const sources: RestoredSource[] = census.sources.map(s => {
        const rel = s.local_path ? relativeBackupPath(metadata.original_root, s.local_path) : null;
        return { id: s.id, local_path: s.local_path, managed_relative_path: rel && metadata.managed_paths.some(p => rel === p || rel.startsWith(p + '/')) ? rel : null };
      });
      quarantine = await store.restoreQuarantine(buildQuarantinePlan({ restoreId, census, sources, originalRoot: metadata.original_root, root, managedPaths: metadata.managed_paths }));
      // The store's quarantine keeps display settings only; these go back in before the brain is published.
      let keptSettings = false;
      for (const { id, config } of archived) {
        const kept = settingsKeptOnRestore(parseSourceConfig(config));
        if (!quarantine.detached_sources.includes(id) || !Object.keys(kept).length) continue;
        if (!await store.brain.updateSourceConfig(id, kept)) throw new AgentInstallError('restore_verify_failed', `The restore could not keep the settings of source ${id}. Staging is preserved; no usable root was published.`);
        keptSettings = true;
      }
      // The store's quarantine turns automation off and leaves every other setting, so the acting ones are removed here.
      for (const [key, value] of Object.entries(await store.brain.getAllConfig() as Record<string, string>)) {
        const acting = actingSetting(key, value);
        if (!acting) continue;
        const limits = acting.limits?.(value);
        if (limits === undefined) await store.brain.unsetConfig(key); else await store.brain.setConfig(key, limits);
        removedSettings.push({ key, value: recordedValue(acting, value) });
        settingNotices.push(removedSettingNotice(acting, key, value));
      }
      // Added to the text: parsing the record would round an integer of a source config that JavaScript cannot hold.
      // settings_kept, as in quarantine.ts, tells this restore from the earlier ones that dropped these settings.
      const added = [...(keptSettings ? ['"settings_kept":true'] : []), ...(removedSettings.length ? [`"removed_settings":${JSON.stringify(removedSettings)}`] : [])];
      if (added.length) {
        const record = (await store.brain.getConfig(quarantine.inventory_key))!;
        await store.brain.setConfig(quarantine.inventory_key, `{${added.join(',')},${record.slice(1)}`);
      }
    } finally { await store.close(); }
    // A read-only look at the closed store: it refuses a file that was not closed cleanly.
    const phase2 = await verifyStoreDir(addon, dbPath).catch(cause => { throw new AgentInstallError('restore_close_incomplete', `The restored store did not close cleanly (${(cause as { code?: string }).code ?? 'unreadable'}). Staging is preserved; no usable root was published.`); });
    // The restore gave the store a fresh brain id: the closed store must carry exactly the one the quarantine reported, and not the archived one.
    if (phase2.verdict !== 'ok' || quarantine.previous_brain_id !== metadata.store.brain_id || quarantine.brain_id === quarantine.previous_brain_id || phase2.brain_id !== quarantine.brain_id) throw new AgentInstallError('restore_close_incomplete', 'The restored store did not verify after the restore. Staging is preserved; no usable root was published.');

    const detachedConfig: string[] = [];
    const config = { ...rebaseManagedConfig(withoutActingSettings(state.config, detachedConfig), metadata.original_root, root, metadata.managed_paths, detachedConfig), engine: 'rust', database_path: join(root, '.gbrain', 'brain.rust') } as unknown as GBrainConfig;
    delete config.database_url;
    privateWrite(join(home, 'config.json'), JSON.stringify(config, null, 2) + '\n');
    privateWrite(join(home, 'restore-detached.json'), JSON.stringify({ restore_id: restoreId, ...quarantine, removed_settings: removedSettings, generation: { snapshot: phase1.generation, restored: phase2.generation } }, null, 2) + '\n');
    recordRestoredSources(home, metadata.sources, keptFiles.managed);
    startPurgeRecord(home);
    privateWrite(join(home, 'autopilot-paused'), `Paused by backup restore ${restoreId}. Review the reconnect inventory before explicitly resuming automation.\n`);
    for (const path of keptFiles.managed) {
      const from = confinedPath(join(payload, 'files'), path);
      const to = confinedPath(restored, path);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      if (existsSync(from)) renameSync(from, to);
      else mkdirSync(to, { recursive: true, mode: 0o700 });
    }
    if (metadata.installation) {
      const old = metadata.installation;
      const next: AgentInstallReceipt = {
        format_version: 1, installation_id: randomUUID(), root, harness: old.harness,
        source_id: old.source_id, database_path: config.database_path!, state: 'installing',
        initialized: true, adopted: old.adopted, managed_paths: keptFiles.managed.filter(path => old.managed_paths.includes(path)),
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        owned_files: Object.fromEntries(Object.entries(old.owned_files ?? {}).filter(([path]) => !keptFiles.leftOut(path) && metadata.managed_paths.some(p => path === p || path.startsWith(p + '/')))),
        native: { skill_id: `gbrain-${restoreId}`, routine_id: `gbrain-maintenance-${restoreId}`, verification: 'unverified' },
        search_mode_confirmation_required: old.search_mode_confirmation_required,
      };
      privateWrite(join(home, 'agent-install', 'receipt.json'), JSON.stringify(next, null, 2) + '\n');
    }
    syncRestoredTree(restored);
    // `.gbrain` (the config and the store) moves last, in one rename: an interruption before it leaves no brain at the target.
    for (const name of readdirSync(restored).sort((a, b) => Number(a === '.gbrain') - Number(b === '.gbrain'))) {
      if (existsSync(join(root, name))) throw new AgentInstallError('restore_collision', 'New content appeared in the reserved restore root.');
      renameSync(join(restored, name), join(root, name));
    }
    // From here the brain is published: staging goes, and nothing below reports this restore as failed.
    published = true;
    // As on PGLite, a purge the snapshot already holds is not a replay; one it lacks and never confirmed is `unverified`.
    const replays = unverified.map(i => record(i, 'unverified'));
    const short = lostNow.length > 0 || gap || unmarked && !confirmed;
    const purgeReplay: PurgeReplayResult = short ? { state: 'incomplete', replays, record: { state: 'incomplete', ...(lostNow.length ? { lost_requests: lostNow } : {}), ...(unmarked ? { unmarked: true } : {}), ...(gap ? { gap: true } : {}) } }
      : { state: mirror.state === 'unavailable' ? 'unavailable' : replayState(replays), replays, ...(mirrorState === 'missing' || mirrorState === 'empty' ? { record: { state: 'missing' as const } } : { as_of: kept.as_of ?? kept.lines.at(-1)?.recorded_at ?? metadata.created_at }), ...(confirmed ? { record_confirmed: true as const } : {}) };
    const replayWarning = short ? purgeReplayNotes(purgeReplay, metadata.created_at) : purgeReplay.state === 'unavailable' || purgeReplay.record
      ? [`This backup can't show what was purged after it was made. Purges made after the archive (${metadata.created_at}) could not be checked: no purge mirror could be read under ${metadata.original_root}, so GBrain cannot tell whether there were any. Restore again into a new root with the original brain's .gbrain/${PURGE_MIRROR_FILE} in place, or name a copy of it with gbrain backup restore --purge-mirror <absolute path>; otherwise purge the content again.`]
      : unverified.length ? [`Purge(s) ${unverified.map(i => i.request).join(', ')} were recorded but never confirmed committed, and the snapshot does not hold them: review them and run those purges again if the content is still present.`, ...purgeReplayNotes({ ...purgeReplay, replays: [] })] : purgeReplayNotes(purgeReplay);
    const reconnect = [...new Set([...metadata.credential_references.map(key => `Configure credential: ${key}`), ...metadata.omitted, ...named.notices, ...keptFiles.notices, ...detachedConfig, ...settingNotices, ...quarantine.reconnect,
      ...restoredSourceLines(metadata.sources, keptFiles.managed, root, replays.length > 0),
      `Brain id changed by this restore: ${quarantine.previous_brain_id} (the original) -> ${quarantine.brain_id} (this restored brain). Anything that names the old id (a shared-skills member, a receipt) does not reach this brain.`,
      ...(metadata.installation ? [launcherNotRestored(root)] : []), REISSUE_ACCESS, ...replayWarning, 'Autopilot is paused; review .gbrain/restore-detached.json before explicitly resuming automation.'])];
    const result: RustRestoreResult = { root, quarantined_jobs: quarantine.jobs_cancelled, reconnect_required: reconnect, shared_skills: null, purge_replay: purgeReplay,
      brain_id: { archived: quarantine.previous_brain_id, restored: quarantine.brain_id } };
    try {
      privateWrite(receiptPath, JSON.stringify({ format_version: 1, restore_id: restoreId, state: 'ready', original_root: metadata.original_root, engine: 'rust', quarantined_jobs: result.quarantined_jobs,
      reconnect_required: reconnect, purge_replay: purgeReplay, store: { archived: metadata.store, generation_restored: phase2.generation }, brain_id: result.brain_id, launcher_ready: false, setup_required: false, native_automation_started: false }, null, 2) + '\n');
      syncDirectory(root);
    } catch (cause) {
      // The brain is already in place, so this is no failed restore: it is reported as a committed one whose receipt is not final.
      result.receipt_finalized = false;
      result.reconnect_required.unshift(`The restore published the brain at ${root}, but its receipt could not be finalized (${(cause as NodeJS.ErrnoException).code ?? (cause as Error).message}). restore-receipt.json may still say restoring. The brain is complete and was not rolled back: verify it before use.`);
    }
    const retained = removeStage();
    if (retained) result.cleanup_warning = retained;
    return result;
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown };
    privateWrite(receiptPath, JSON.stringify({ format_version: 1, restore_id: restoreId, state: 'failed', mode, reason: typeof e.code === 'string' ? e.code : 'restore_failed',
      ...(typeof e.reason === 'string' ? { refusal_reason: e.reason } : {}), original_preserved: true }) + '\n');
    throw error;
  } finally {
    // Failed staging is deliberately retained, privately, for inspection.
    if (published && !stageDone) removeStage();
  }
}

/** `gbrain backup create`: a Rust brain takes the Rust path, any other brain the unchanged PGLite one (which also owns the Postgres refusal). */
export async function createBackup(options: RustBackupOptions): Promise<RustBackupResult | Awaited<ReturnType<typeof createPgliteBackup>>> {
  const root = checkedRoot(options.root ?? dirname(configDir()));
  const state = readFileConfigState(join(root, '.gbrain', 'config.json'));
  return state.kind === 'present' && isRustConfig(state.config) ? createRustBackup({ ...options, root }) : createPgliteBackup(options);
}

/** `gbrain backup restore`: the archive's own `kind` chooses; an archive that cannot be read goes to the PGLite path, which reports it as before. */
export async function restoreBackup(options: Parameters<typeof restorePgliteBackup>[0] & { addon?: RustAddon }): Promise<Awaited<ReturnType<typeof restorePgliteBackup>> | RustRestoreResult> {
  let kind: unknown;
  try { kind = readBackupManifest(resolve(options.archive)).kind; }
  // silent-read-ok: an archive that cannot be read goes to the PGLite path, which reports it exactly as before; capability-refusal-ok: a file read has no engine capability to refuse
  catch { kind = undefined; }
  return kind === 'gbrain-rust' ? restoreRustBackup(options) : restorePgliteBackup(options);
}

/** What `gbrain backup verify-store` reads: the report of a copied brain directory, which nothing opens. */
export async function verifyRustStoreDir(dir: string, addon?: RustAddon): Promise<StoreVerifyReport> {
  if (!isAbsolute(dir)) throw new AgentInstallError('absolute_path_required', 'verify-store takes the absolute path of the copied brain directory.');
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new AgentInstallError('verify_target_missing', `${dir} is not a directory.`);
  return verifyStoreDir(addon ?? await loadRustAddon(), dir);
}
