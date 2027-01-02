import { countKeptPages } from '../persistence/kept-pages.ts';
/** Full PGLite state recovery for managed in-agent installations. Never starts workers. */
import { trueUpRequests } from '../persistence/receipt-true-up.ts';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { VERSION } from '../../version.ts';
import { PGLiteEngine } from '../pglite-engine.ts';
import { acquireBootstrapLock } from '../bootstrap/lock.ts';
import { RESTORE_HOLD_PREFIX } from '../autopilot-paths.ts';
import { configDir, getDbUrlSource, namesDefaultPglitePath, type GBrainConfig } from '../config.ts';
import { loadGbrainEnvFile } from '../gbrain-env-file.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { backupDumpFailed, sweepStaleRuntimeArtefacts } from './runtime-artefacts.ts';
import { AgentInstallError, checkedManagedPaths, checkedRoot, confinedPath, privateWrite, readFileConfigState, readInstallReceipt, syncDirectory, type AgentInstallReceipt, sha256 } from '../agent-install/state.ts';
import { rustEngineRetired, rustEngineRetiredHere } from '../retired-rust-engine.ts';
import { opError } from '../ops/contract.ts';
import { isRustNext } from '../rust-next/kind.ts';
import { extractPgliteDump, hashFile, isBackupArchiveFile, readBackupArchive, readBackupManifest, writeBackupArchive, type ArchiveManifest } from './archive.ts';
import { quarantineRestoredExecution, rebaseRestorePath, relativeBackupPath, savesCancelledByRestore, type RestoreQuarantine } from './quarantine.ts';
import { withoutActingSettings } from './acting-settings.ts';
import { leaveOutActingFiles } from './restored-files.ts';
import { checkedSchemaPacks, collectSchemaPacks, restoreSchemaPacks, chatMessagesLeftOut, secretStoreLeftOut, type ArchivedSchemaPack } from './beside-the-database.ts';
import { bringOverOldFolder } from '../storage/default-folder.ts';
import { checkedSourceNames, collectOutsideFiles, giveBackNames, publishWithOutside, recordRestoredSources, restoredSourceLines, type ArchivedSource, type SourceFileOptions } from './source-files.ts';
import { hasUnfinishedRecovery, holdsSharedSkillAuthority, quarantineSharedSkillRestore, validateSharedSkillRestoreMode, type SharedSkillRestore, type SharedSkillRestoreOptions } from '../shared-skills/restore.ts';
import { isPhysicalRootMetadata } from '../persistence/physical-root-record.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { suppressConnectRootRefresh } from '../persistence/filesystem-guard.ts';
import { protectNewBackupPath } from './private-path.ts';
import { recordFullBackup } from './status-file.ts';
import { relativeEscapesRoot } from '../path-confine.ts';
import { adoptSourceIncarnations } from '../engine-sql/facts-purge.ts';
import { finalizeReplayedPurgeRestore, laterIncarnations, PURGE_MIRROR_FILE, purgeReplayNotes, readPurgeMirror, readPurgeRecord, replayPurgesInRestore, purgeLinesFromDatabase, startPurgeRecord, markExistingRecord, type PurgeMirrorLine, type DeferredCoverageRestored, type PurgeReplayResult, type ReplayedPurgeSourceRebuild } from '../belief/purge-mirror.ts';
import { inspectLockHolder } from '../pglite-lock.ts';
import { sealedForBackup } from '../creds/vault-seal.ts';
import { pgliteBackupPreflight, postgresBackupRefusal } from './preflight.ts';

interface BackupMetadata {
  kind: 'gbrain-pglite';
  created_at: string;
  gbrain_version: string;
  schema_version: number;
  original_root: string;
  classification: 'sensitive-full-database-state';
  sources: ArchivedSource[];
  /** Archived path -> the name a file gets back (source-files.ts). */
  source_names?: Record<string, string>;
  source_files_left_out?: Record<string, string[]>;
  omitted: string[];
  credential_references: string[];
  managed_paths: string[];
  installation: AgentInstallReceipt | null;
  /** The encrypted `.gbrain/credentials.json`, without the part that the machine key opens. Here and not among the files, because an older gbrain refuses an archive with a file outside the managed paths. */
  saved_keys?: { file: string; sha256: string };
  /** Absent from an archive made before packs were archived. */
  schema_packs?: ArchivedSchemaPack[];
}

const MAX_SAVED_KEYS_CHARS = 4 * 1024 * 1024;
/** What goes into the backup of the saved keys, and what the inventory says about it. */
function savedKeysIn(root: string): { saved_keys?: BackupMetadata['saved_keys']; said: string[] } {
  const name = 'The saved keys (.gbrain/credentials.json)', path = join(root, '.gbrain', 'credentials.json');
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (raw.trim() === '') return { said: [] };
  let sealed: ReturnType<typeof sealedForBackup>;
  try { JSON.parse(raw); sealed = sealedForBackup(raw); } catch { return { said: [`${name} are not included, because the file is damaged. Keep every older copy of it, and run gbrain creds encrypt for the reason.`] }; }
  if (sealed === null) return { said: [`${name} are not included, because they are not encrypted here. Set up gbrain custody to include them.`] };
  const { text: file, checked } = sealed;
  if (file.length > MAX_SAVED_KEYS_CHARS) return { said: [`${name} are not included, because the encrypted file is larger than 4 MiB. Copy it yourself.`] };
  return { saved_keys: { file, sha256: sha256(file) }, said: [`${name} are included encrypted. The key that opens them is not. Make a backup of it with gbrain custody backup, and keep the recovery key.${checked ? '' : ' GBrain could not check that they open, because this computer\'s machine key does not open them. Keep every older copy until a restore has worked.'}`] };
}
function validSavedKeys(value: unknown): boolean {
  const { file, sha256: digest } = (value ?? {}) as { file?: unknown; sha256?: unknown };
  if (typeof file !== 'string' || file.length > MAX_SAVED_KEYS_CHARS || digest !== sha256(file)) return false;
  try { return sealedForBackup(file)?.text === file; } catch { return false; }
}

const EXCLUDED_DIRECTORIES = new Set([
  '.git', 'node_modules', '.cache', 'cache', 'caches', 'backup', 'backups',
  'browser-profile', 'browser-profiles', 'chrome-profile', 'chromium-profile',
  '.mozilla', '.ssh', '.aws', '.azure', 'credential-deliveries',
]);
const EXCLUDED_FILES = new Set(['.ds_store', '.netrc', '.npmrc', '.pypirc', '.pgpass', '.git-credentials', 'id_rsa', 'id_ed25519']);
const credentialFilename = /^(?:credentials?|auth|tokens?|secrets?|client[_-]secrets?|service[_-]account)(?:(?:[._-][a-z0-9_-]+)?\.(?:json|ya?ml|toml|ini|conf|txt))?$/i;
const credentialKey = /(^|[._-])(key|secret|token|password|pwd|passwd|auth)([._-]|$)/i;

export function sanitizedConfig(value: unknown, references: string[] = [], prefix = ''): unknown {
  if (Array.isArray(value)) return value.map((v, i) => sanitizedConfig(v, references, `${prefix}.${i}`));
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (credentialKey.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2')) || key === 'database_url') { references.push(path); continue; }
    result[key] = sanitizedConfig(field, references, path);
  }
  return result;
}

export function walkFiles(root: string, relativePath: string, excluded: string[] = []): string[] {
  const path = confinedPath(root, relativePath);
  if (!existsSync(path)) throw new AgentInstallError('missing_managed_path', `Managed path is missing: ${relativePath}`);
  const stat = lstatSync(path);
  const name = basename(relativePath).toLowerCase();
  const reason = stat.isFile() && (name.endsWith('.gbrain-backup') || isBackupArchiveFile(path))
    ? 'previous GBrain backup archive'
    : name.startsWith('.env') || (stat.isFile() && (EXCLUDED_FILES.has(name) || credentialFilename.test(name) || /\.(?:key|p12|pfx)$/.test(name)))
    ? 'known standalone credential/environment filename'
    : stat.isDirectory() && EXCLUDED_DIRECTORIES.has(name) ? 'cache, browser, credential, runtime or backup directory' : null;
  if (reason) { excluded.push(`Excluded managed path ${relativePath}: ${reason}.`); return []; }
  if (stat.isFile()) return [relativePath];
  if (!stat.isDirectory()) throw new AgentInstallError('unsupported_file', `Unsupported managed file: ${relativePath}`);
  const result: string[] = [];
  for (const name of readdirSync(path).sort()) {
    result.push(...walkFiles(root, `${relativePath}/${name}`, excluded));
  }
  return result;
}

/** Persist restored file contents AND directory entries before the ready receipt. */
export function syncRestoredTree(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) syncRestoredTree(join(path, name));
    syncDirectory(path);
    return;
  }
  if (!stat.isFile()) throw new AgentInstallError('unsupported_file', 'Unexpected file type in restored staging.');
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Only known filesystem config fields are paths; never rewrite remembered text. */
export function rebaseManagedConfig(config: GBrainConfig, originalRoot: string, root: string, managedPaths: string[], detached: string[]): GBrainConfig {
  const result = structuredClone(config) as GBrainConfig & Record<string, unknown>;
  if (result.autopilot) {
    for (const value of Object.values(result.autopilot)) {
      if (value && typeof value === 'object' && 'enabled' in value) value.enabled = false;
    }
    detached.push('Autopilot configuration is disabled; review schedules before explicitly resuming.');
  }
  if (result.storage && (result.storage as { backend?: string }).backend !== 'local') {
    delete result.storage;
    detached.push('External storage backend detached; explicitly reconnect and verify before using it.');
  }
  for (const parts of [
    ['storage', 'localPath'], ['mcp', 'skills_dir'],
    ['dream', 'synthesize', 'session_corpus_dir'], ['dream', 'synthesize', 'meeting_transcripts_dir'],
  ]) {
    let parent: Record<string, unknown> = result;
    for (const part of parts.slice(0, -1)) {
      // Restore only data present in the file configuration, never inherited
      // objects or accessors that could redirect writes outside this clone.
      const child = Object.getOwnPropertyDescriptor(parent, part)?.value;
      if (!child || typeof child !== 'object' || Array.isArray(child)) { parent = {}; break; }
      parent = child as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1];
    const value = Object.getOwnPropertyDescriptor(parent, leaf)?.value;
    if (typeof value !== 'string') continue;
    const rebased = rebaseRestorePath(value, originalRoot, root, managedPaths);
    if (rebased) parent[leaf] = rebased;
    else {
      detached.push(`External configuration path ${parts.join('.')}: ${value}`);
      // A local backend with no path silently defaults to /tmp; detach the
      // whole backend so restored attachment operations cannot use that fallback.
      if (parts[0] === 'storage') delete result.storage;
      else delete parent[leaf];
    }
  }
  return result;
}

const UNFINISHED_RECOVERY = 'This archive would not restore (restore_recovery_required): this brain holds a file change that was interrupted and never finished. '
  + 'Run gbrain repair stuck-recovery to see what it waits for (if that lists nothing, gbrain sources writer status does), finish it, then make a new backup.';

/** Puts back what an update of these folders that stopped left cut short or missing (#14140), and says which folders still hold such files: the backup has the text only as it is there. */
async function stillCutShort(folders: Array<string | null>): Promise<string[]> {
  const { putBackBeforeEdits } = await import('../git-remote.ts'), said: string[] = [];
  for (const folder of new Set(folders)) {
    if (!folder || !existsSync(folder)) continue;
    try { await putBackBeforeEdits(folder); } catch (error) { said.push(`Incomplete in this backup: ${(error as Error).message}`); }
  }
  return said;
}

/** What a restore would refuse this archive for. A warning only: the archive still holds every page. A schema from before the recovery columns has nothing to finish. */
async function restoreBlockers(engine: PGLiteEngine): Promise<string[]> {
  const pending = await hasUnfinishedRecovery(engine).catch((error: unknown) => {
    if (isMissingSchemaObject(error, 'table', ['persistence_requests', 'persistence_effects', 'persistence_topology_changes', 'persistence_worktrees'])
      || isMissingSchemaObject(error, 'column', ['recovery', 'recovery_bytes', 'publication_started'])) return false;
    throw error;
  });
  return pending ? [UNFINISHED_RECOVERY] : [];
}

export async function createPgliteBackup(options: { output: string; root?: string } & SourceFileOptions): Promise<{ archive: string; manifest: ArchiveManifest; restore_blockers: string[]; kept_pages?: number }> {
  if (options.root === undefined) {
    loadGbrainEnvFile(configDir);
    const from = getDbUrlSource();
    if (from?.startsWith('env:')) throw postgresBackupRefusal(from.slice('env:'.length));
  }
  const root = checkedRoot(options.root ?? dirname(configDir()));
  if (!isAbsolute(options.output)) throw new AgentInstallError('absolute_output_required', 'Backup output must be an absolute path.');
  const output = resolve(options.output);
  if (existsSync(output)) throw new AgentInstallError('backup_exists', 'Backup destination already exists; select a new filename.');
  if (!existsSync(dirname(output))) throw new AgentInstallError('output_parent_missing', 'Create a private backup destination directory first.');
  const state = readFileConfigState(join(root, '.gbrain', 'config.json'));
  if (state.kind === 'present' && state.config.engine === 'rust') throw rustEngineRetired();
  if (state.kind === 'present' && isRustNext(state.config)) throw opError('config_error', 'gbrain backup create is for PGLite brains, and this one is on the opt-in Rust engine. Nothing was written.', 'Run `gbrain engine backup`. It writes to a folder of backups; `--to <folder>` names one.', { reason: 'pglite_required' });
  if (state.kind !== 'present' || state.config.engine !== 'pglite' || state.config.remote_mcp || state.config.database_url) {
    if (state.kind === 'present' && !state.config.remote_mcp && (state.config.engine === 'postgres' || state.config.database_url)) throw postgresBackupRefusal();
    throw new AgentInstallError('pglite_required', 'Full local snapshots require an existing file-configured PGLite brain.');
  }
  const dbPath = namesDefaultPglitePath(state.config) ? join(root, '.gbrain', 'brain.pglite') : state.config.database_path;
  if (typeof dbPath !== 'string' || !existsSync(dbPath)) {
    throw new AgentInstallError('unmanaged_database_path', 'This recovery format requires .gbrain/brain.pglite within the selected root.');
  }
  // #6649: refuse a layout or a size this format cannot hold before the lock, the dump and the archive write.
  const refusal = pgliteBackupPreflight(root, dbPath, () => checkedManagedPaths(root, readInstallReceipt(root)?.managed_paths ?? [])
    .flatMap(path => walkFiles(root, path)).reduce((sum, path) => sum + lstatSync(confinedPath(root, path)).size, 0));
  if (refusal) throw refusal;
  confinedPath(root, '.gbrain/brain.pglite');
  const lock = await acquireBootstrapLock(root);
  let work: string | undefined;
  const engine = new PGLiteEngine();
  try {
    work = mkdtempSync(join(dirname(output), '.gbrain-backup-')); chmodSync(work, 0o700);
    await protectNewBackupPath(work, 'directory');
    const receipt = readInstallReceipt(root);
    // The engine holds its real PGLite writer lock until publication completes.
    await engine.connect({ engine: 'pglite', database_path: dbPath });
    const restore_blockers = await restoreBlockers(engine);
    const brainId = await engine.readPersistenceBrainId().catch(() => null); // silent-read-ok: an older schema has no brain id; the backup is whole, only the check can't count it
    // A record from before there were markers gets its own now, while the database that knows every purge is open.
    await markExistingRecord(engine, join(root, '.gbrain'));
    const rows = await engine.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id');
    const managedPaths = checkedManagedPaths(root, receipt?.managed_paths ?? []);
    const sources: ArchivedSource[] = rows.map(row => {
      const rel = row.local_path ? relativeBackupPath(root, row.local_path) : null;
      return { ...row, managed_relative_path: rel && managedPaths.some(p => rel === p || rel.startsWith(p + '/')) ? rel : null };
    });
    const cutShort = options.skipSources === 'all' ? [] : await stillCutShort([await engine.getConfig('sync.repo_path'), ...sources.filter(source => !options.skipSources?.includes(source.id)).map(source => source.local_path)]);
    const excludedPaths: string[] = [];
    const originals = [...new Set(managedPaths.flatMap(path => walkFiles(root, path, excludedPaths)))].sort();
    const inventoryBefore = originals.map(path => ({ path, ...hashFile(confinedPath(root, path)) }));
    // Under the writer lock: a dead serve's IPC socket in the data dir would fail the dump (#5312).
    const sweep = await sweepStaleRuntimeArtefacts(dbPath);
    const dump = await engine.db.dumpDataDir('none').catch(cause => { throw backupDumpFailed(cause, sweep); });
    privateWrite(join(work, 'database.tar'), new Uint8Array(await dump.arrayBuffer()));
    const inventoryAfter = [...new Set(managedPaths.flatMap(path => walkFiles(root, path)))].sort().map(path => ({ path, ...hashFile(confinedPath(root, path)) }));
    if (JSON.stringify(inventoryBefore) !== JSON.stringify(inventoryAfter) || JSON.stringify(readFileConfigState(join(root, '.gbrain', 'config.json'))) !== JSON.stringify(state)) {
      throw new AgentInstallError('writers_active', 'Managed files or configuration changed during backup. Pause writers and retry.');
    }
    const kept = await countKeptPages(engine);
    const storage = state.config.storage as { backend?: string; localPath?: string } | undefined;
    const notCopied = options.skipSources !== 'all' && storage?.backend === 'local' && !storage.localPath ? await bringOverOldFolder() : [];
    const outside = collectOutsideFiles({ root, work, sources, managedPaths, config: state.config, syncRepoPath: await engine.getConfig('sync.repo_path'), used: [{ path: 'database.tar', size: dump.size }, ...inventoryBefore], skip: options.skipSources, onSize: options.onSize });
    outside.omitted.push(...cutShort, ...notCopied.map(file => `Local attachment storage: ${file} (this file of the old folder in /tmp is not in this backup).`));
    const schemaPacks = collectSchemaPacks(join(root, '.gbrain')), secretStore = await secretStoreLeftOut(engine, join(root, '.gbrain'));
    const savedKeys = savedKeysIn(root); // one read of a file that is only ever replaced whole
    const manifest = await publishWithOutside(outside, work, state.config, async outside => {
      const archivedPaths = [...managedPaths, ...outside.managed];
      // Copy config separately after removing known file-plane credentials. The
      // database remains a complete dump and may itself contain credentials.
      const credentialReferences: string[] = [], externalPaths: string[] = [];
      privateWrite(join(work!, 'config.json'), JSON.stringify(sanitizedConfig(outside.config, credentialReferences), null, 2) + '\n');
      rebaseManagedConfig(outside.config, root, root, archivedPaths, externalPaths);
      const metadata: BackupMetadata = {
        kind: 'gbrain-pglite', created_at: new Date().toISOString(), gbrain_version: VERSION,
        schema_version: Number(await engine.getConfig('version')),
        original_root: root, classification: 'sensitive-full-database-state', sources: sources.map(source => ({ ...source, archived_files: outside.sources[source.id] })),
        managed_paths: archivedPaths, source_names: outside.names, source_files_left_out: outside.leftOut, installation: receipt,
        credential_references: credentialReferences,
        ...(savedKeys.saved_keys ? { saved_keys: savedKeys.saved_keys } : {}),
        schema_packs: schemaPacks.packs,
        omitted: [
          ...savedKeys.said, ...secretStore, ...chatMessagesLeftOut(join(root, '.gbrain')), ...schemaPacks.omitted,
          'Runtime packages and Bun; reinstall with gbrain-setup.',
          'Known standalone credential/environment filenames and cache/browser/backup directories are excluded from managed trees; their paths are inventoried. Other memory files may contain secrets.',
          'Unmanaged files, including .gbrain/credential-deliveries, browser sessions, git metadata, caches and prior backups outside managed data paths, are not included.',
          ...excludedPaths,
          ...externalPaths,
          ...sweep.removed.map(path => `Removed stale runtime socket left by an exited gbrain process: ${path}`),
          ...(state.config.storage && (state.config.storage as { backend?: string }).backend !== 'local' ? ['Remote object storage content is not included; reconnect and verify the configured storage backend.'] : []),
          ...outside.omitted,
          'Native harness skills/routines must be reattached and verified; no platform account state is included.',
        ],
      };
      return writeBackupArchive(output, { ...metadata }, [
        { path: 'database.tar', file: join(work!, 'database.tar') },
        { path: 'config.json', file: join(work!, 'config.json') },
        ...inventoryBefore.map(entry => ({ path: `files/${entry.path}`, file: confinedPath(root, entry.path), expected: entry })),
        ...outside.files,
      ]);
    });
    if (brainId && !restore_blockers.length) recordFullBackup(root, { brain_id: brainId, created_at: (manifest as unknown as BackupMetadata).created_at, archive: output });
    return { archive: output, manifest, restore_blockers, ...(kept ? { kept_pages: kept } : {}) };
  } finally {
    try { await engine.disconnect(); } finally {
      try { if (work) rmSync(work, { recursive: true, force: true }); } finally { lock.release(); }
    }
  }
}

function metadataOf(manifest: ArchiveManifest): BackupMetadata {
  const value = manifest as unknown as BackupMetadata;
  if (value.kind !== 'gbrain-pglite' || value.classification !== 'sensitive-full-database-state' || typeof value.original_root !== 'string' || !Number.isInteger(value.schema_version) || value.schema_version < 1 || !Array.isArray(value.sources) || !Array.isArray(value.managed_paths) || !Array.isArray(value.credential_references) || !Array.isArray(value.omitted)) {
    throw new AgentInstallError('invalid_backup', 'Invalid PGLite backup metadata.');
  }
  if (relativeBackupPath(value.original_root, value.original_root) !== '') throw new AgentInstallError('invalid_backup', 'Invalid archived root.');
  if (value.schema_version > LATEST_VERSION) throw new AgentInstallError('newer_backup_schema', 'Upgrade GBrain before restoring this newer database schema.');
  checkedManagedPaths(null, value.managed_paths);
  if (value.saved_keys !== undefined && !validSavedKeys(value.saved_keys)) throw new AgentInstallError('invalid_backup', 'Invalid saved keys in the backup.');
  checkedSourceNames(value.source_names);
  if ([...value.credential_references, ...value.omitted].some(v => typeof v !== 'string')) throw new AgentInstallError('invalid_backup', 'Invalid backup reconnect inventory.');
  for (const source of value.sources) {
    if (!source || typeof source.id !== 'string' || (source.local_path !== null && typeof source.local_path !== 'string')) throw new AgentInstallError('invalid_backup', 'Invalid source inventory.');
    if (source.managed_relative_path !== null && (typeof source.managed_relative_path !== 'string' || !source.local_path || relativeBackupPath(value.original_root, source.local_path) !== source.managed_relative_path || (!value.managed_paths.includes(source.managed_relative_path) && !value.managed_paths.some(p => source.managed_relative_path!.startsWith(p + '/'))))) throw new AgentInstallError('invalid_backup', 'Source path is outside the managed inventory.');
  }
  if (value.installation && (!['grok-bot', 'muse'].includes(value.installation.harness) || typeof value.installation.source_id !== 'string' || !value.sources.some(s => s.id === value.installation!.source_id))) throw new AgentInstallError('invalid_backup', 'Invalid installer identity in backup.');
  return value;
}

/** The purges the original brain's database holds, when it is still there: read from a private copy, so the original stays as it is. */
async function originalPurges(originalRoot: string, stage: string): Promise<PurgeMirrorLine[] | 'in_use' | 'unreadable' | undefined> {
  const path = join(originalRoot, '.gbrain', 'brain.pglite');
  if (!existsSync(join(path, 'PG_VERSION'))) return undefined;
  if (inspectLockHolder(path).held) return 'in_use';
  const copy = join(stage, 'original'), engine = new PGLiteEngine();
  try {
    cpSync(path, copy, { recursive: true });
    await engine.connectForRestore({ engine: 'pglite', database_path: copy });
    return await purgeLinesFromDatabase(engine);
  } catch { return 'unreadable'; // silent-read-ok: the restore says that it was not compared
  } finally { await engine.disconnect().catch(() => undefined); rmSync(copy, { recursive: true, force: true }); }
}

/** True for an archive `gbrain backup create` made of a brain on the retired first Rust engine. Reads its manifest only. */
function isRetiredRustArchive(archive: string): boolean {
  try { return readBackupManifest(archive).kind === 'gbrain-rust'; }
  // silent-read-ok: the restore below reads the same archive and reports what is wrong with it
  catch { return false; }
}

/**
 * An archive keeps the schema of the GBrain that made it, and the quarantine and the purge replay read today's tables and
 * columns, so the staged copy is upgraded first, as its first normal open would do. It still carries the original brain's
 * id and folders: nothing about them is recorded on this machine. `sources`: what a source from before sources had an
 * incarnation is called in the purges made since, which would not find it under a new one.
 */
async function upgradeStagedCopy(engine: PGLiteEngine, config: GBrainConfig, sources: ReadonlyArray<{ id: string; incarnation: string }>): Promise<void> {
  suppressConnectRootRefresh(engine);
  await adoptSourceIncarnations((sql, params) => engine.executeRaw(sql, params), sources);
  const { embedding_dimensions: dimensions, embedding_model: model } = config;
  await engine.initSchema(dimensions && model ? { embedding: { dimensions, model } } : {});
}

/** The refusal of an archive whose database could not be upgraded. Nothing is published, and the archive stays as it is. */
function schemaUpgradeFailed(metadata: BackupMetadata, cause: unknown): AgentInstallError {
  // A backup made as the first command after an update names the new version, while its database is still the old one.
  const maker = metadata.gbrain_version === VERSION ? null : metadata.gbrain_version;
  return new AgentInstallError('backup_schema_upgrade_failed', `The database in this archive has schema ${metadata.schema_version}${maker ? `, from gbrain ${maker},` : ''} and could not be upgraded to the current one: ${cause instanceof Error ? cause.message : String(cause)}. The archive is unchanged. Restore it with ${maker ? `gbrain ${maker} (bun install -g github:garrytan/gbrain#v${maker})` : 'the gbrain version you used before the last update'}, then update gbrain and open the restored brain.`);
}

/**
 * `purgeMirror` names a copy of the original brain's purge mirror when its root is gone (default:
 * `<original_root>/.gbrain/purge-events.jsonl`); the restore replays the purges recorded there after the archive.
 */
export async function restorePgliteBackup(options: { archive: string; into: string; purgeMirror?: string; recordConfirmed?: boolean } & SharedSkillRestoreOptions): Promise<{ root: string; quarantined_jobs: number;
  reconnect_required: string[]; shared_skills: SharedSkillRestore | null; purge_replay: PurgeReplayResult }> {
  const mode = validateSharedSkillRestoreMode(options);
  if (isRetiredRustArchive(resolve(options.archive))) throw rustEngineRetiredHere();
  const root = checkedRoot(options.into);
  if (!existsSync(dirname(root))) throw new AgentInstallError('parent_missing', 'Restore parent directory must already exist.');
  // Exclusive mkdir reserves an ABSENT destination. A crash leaves a private
  // incomplete receipt, never destroys the old brain or publishes a launcher.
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
  const engine = new PGLiteEngine();
  let published = false;
  try {
    const payload = join(stage, 'payload'); mkdirSync(payload, { mode: 0o700 });
    const manifest = readBackupArchive(resolve(options.archive), payload);
    const metadata = metadataOf(manifest);
    if (!manifest.entries.some(e => e.path === 'database.tar') || !manifest.entries.some(e => e.path === 'config.json') || manifest.entries.some(e => e.path !== 'database.tar' && e.path !== 'config.json' && !e.path.startsWith('files/'))) throw new AgentInstallError('invalid_backup', 'Unexpected backup payload.');
    for (const entry of manifest.entries.filter(e => e.path.startsWith('files/'))) {
      const rel = entry.path.slice(6);
      if (!metadata.managed_paths.some(p => rel === p || rel.startsWith(p + '/'))) throw new AgentInstallError('invalid_backup', 'Payload is outside the declared managed paths.');
    }
    const state = readFileConfigState(join(payload, 'config.json'));
    if (state.kind !== 'present' || state.config.engine !== 'pglite' || state.config.remote_mcp) throw new AgentInstallError('invalid_backup', 'Backup configuration is not local PGLite.');
    const named = giveBackNames(join(payload, 'files'), manifest.entries.filter(e => e.path.startsWith('files/')).map(e => e.path.slice(6)), metadata.managed_paths, checkedSourceNames(metadata.source_names));
    const keptFiles = leaveOutActingFiles(join(payload, 'files'), named.paths, named.managed);
    const restored = join(stage, 'restored'); mkdirSync(restored, { mode: 0o700 });
    const home = join(restored, '.gbrain'); mkdirSync(home, { mode: 0o700 });
    const dbPath = join(home, 'brain.pglite'); mkdirSync(dbPath, { mode: 0o700 });
    extractPgliteDump(join(payload, 'database.tar'), dbPath);
    if (readFileSync(join(dbPath, 'PG_VERSION'), 'utf8').trim() !== '17') throw new AgentInstallError('unsupported_database_version', 'This runtime only restores PostgreSQL 17 PGLite clusters.');
    await engine.connectForRestore({ engine: 'pglite', database_path: dbPath });
    const databaseSchema = Number(await engine.getConfig('version'));
    if (!Number.isInteger(databaseSchema) || databaseSchema !== metadata.schema_version) {
      throw new AgentInstallError('backup_schema_mismatch', 'The archived database schema does not match the backup inventory. Preserve the archive and use a verified backup.');
    }
    const mirror = options.purgeMirror ?? join(metadata.original_root, '.gbrain', PURGE_MIRROR_FILE);
    // A brain whose embedding model is unknown can't be upgraded before its owner migrates the embeddings: it restores as it is.
    if (databaseSchema < LATEST_VERSION && (await engine.getConfig('embedding_model'))?.trim()) {
      await holdsSharedSkillAuthority(engine, mode);
      await upgradeStagedCopy(engine, state.config, laterIncarnations(readPurgeMirror(mirror), metadata.created_at)).catch(cause => { throw schemaUpgradeFailed(metadata, cause); });
    }
    // No sync, provider request, or worker is run here.
    // Restore changes are committed in ONE database transaction.
    let quarantined = 0;
    let execution: RestoreQuarantine;
    let sharedSkills: SharedSkillRestore | null = null;
    let purgeReplay: PurgeReplayResult = { state: 'none', replays: [] };
    let rebuiltDerived: Map<string, ReplayedPurgeSourceRebuild> | undefined;
    let deferredCoverage: DeferredCoverageRestored | undefined;
    const live = await originalPurges(metadata.original_root, stage);
    let restoredAt = '';
    await engine.transaction(async tx => {
      restoredAt = (await tx.executeRaw<{ at: string }>('SELECT now()::text AS at'))[0]!.at;
      sharedSkills = await quarantineSharedSkillRestore(tx, restoreId, options);
      await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
      execution = await quarantineRestoredExecution(tx, { sources: metadata.sources, originalRoot: metadata.original_root, root, managedPaths: metadata.managed_paths, restoreId });
      const jobs = await tx.executeRaw<{ id: number }>(`UPDATE minion_jobs SET status = 'cancelled', lock_token = NULL, lock_until = NULL, finished_at = NOW(), updated_at = NOW(), error_text = 'quarantined by backup restore; inspect and explicitly resubmit', data = data || jsonb_build_object('__restore_previous_status', status, '__restore_id', $1::text) WHERE status NOT IN ('completed', 'failed', 'dead', 'cancelled') RETURNING id`, [restoreId]);
      quarantined = jobs.length;
      // W1 (BELIEF_LEDGER.md 8): purges made after the archive are replayed before the root is published; coverage.restored names the archive time.
      const mirror = options.purgeMirror ?? join(metadata.original_root, '.gbrain', PURGE_MIRROR_FILE);
      purgeReplay = await replayPurgesInRestore(tx, {
        lines: readPurgeMirror(mirror), // read again: the original brain may have purged something during the upgrade
        record: readPurgeRecord(mirror),
        confirmed: options.recordConfirmed,
        ...(live ? { live } : {}),
        archivedAt: metadata.created_at,
        restoreId,
        deferCoverageRestored: true,
        restoredFiles: (path, sourceId) => {
          const files = metadata.sources.find(s => s.id === sourceId)?.archived_files;
          if (files && keptFiles.managed.some(p => files === p || files.startsWith(`${p}/`))) return confinedPath(join(payload, 'files'), files);
          if (path === null) return null;
          const inside = relative(root, path); return relativeEscapesRoot(inside) ? path : join(payload, 'files', inside);
        },
        hasFile: (folder, path) => existsSync(join(folder, path)),
        onRebuilt: map => { rebuiltDerived = map; },
        onDeferredCoverage: deferred => { deferredCoverage = deferred; },
      });
    });
    if (rebuiltDerived?.size || deferredCoverage) {
      await finalizeReplayedPurgeRestore(engine, rebuiltDerived ?? new Map(), deferredCoverage);
    }
    // #6696 (A1): the restore failed every pending effect; their requests give back their unused reservations.
    await trueUpRequests(engine, (await engine.executeRaw<{ request_id: string }>(
      "SELECT DISTINCT request_id FROM persistence_effects WHERE error_code IN ('restore_recovery','restore_new_brain')")).map(row => row.request_id));
    const cancelled = sharedSkills ? await savesCancelledByRestore(engine, restoredAt) : { saves: [], notices: [] };
    await engine.executeRaw('CHECKPOINT');
    const restoredDatabase = engine.db;
    await engine.disconnect();
    if (!restoredDatabase.closed) throw new AgentInstallError('restore_close_incomplete', 'The restored database did not close cleanly. Staging is preserved; no usable root was published.');
    const detachedConfig: string[] = [];
    const config: GBrainConfig = { ...rebaseManagedConfig(withoutActingSettings(state.config, detachedConfig), metadata.original_root, root, metadata.managed_paths, detachedConfig), engine: 'pglite', database_path: join(root, '.gbrain', 'brain.pglite') };
    if (sharedSkills) {
      config.mcp = { ...config.mcp, publish_skills: false };
      detachedConfig.push(`${mode === 'recovery' ? 'Recovered the persistent brain identity under operator attestation; external exclusion of the old service remains operator-required and unverified' : 'Restored as a new independent brain'}: archived credentials and enrollments are revoked, publication is disabled, and canonical owners are detached. Review content and policies, claim restored paths through trusted source administration, revalidate writer quiescence, and issue new credentials before publishing. Stale backups cannot establish current revocations or withdrawals.`);
    }
    if (metadata.saved_keys !== undefined) privateWrite(join(home, 'credentials.json'), metadata.saved_keys.file);
    delete config.database_url;
    privateWrite(join(home, 'config.json'), JSON.stringify(config, null, 2) + '\n');
    privateWrite(join(home, 'restore-detached.json'), JSON.stringify({ restore_id: restoreId, ...execution!, ...(cancelled.saves.length ? { unfinished_saves: cancelled.saves } : {}) }, null, 2) + '\n');
    restoreSchemaPacks(home, checkedSchemaPacks(metadata.schema_packs));
    recordRestoredSources(home, metadata.sources, keptFiles.managed);
    startPurgeRecord(home);
    privateWrite(join(home, 'autopilot-paused'), `${RESTORE_HOLD_PREFIX}${restoreId}. Review the reconnect inventory before explicitly resuming automation.\n`);
    if (sharedSkills) for (const entry of manifest.entries) {
      if (!entry.path.startsWith('files/') || !isPhysicalRootMetadata(basename(entry.path)) || !existsSync(confinedPath(payload, entry.path))) continue;
      const destination = confinedPath(home, `restore-ownership/${entry.path.slice(6)}`);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      renameSync(confinedPath(payload, entry.path), destination);
    }
    for (const path of keptFiles.managed) {
      const from = confinedPath(join(payload, 'files'), path);
      const to = confinedPath(restored, path);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      if (existsSync(from)) renameSync(from, to);
      else mkdirSync(to, { recursive: true, mode: 0o700 });
    }
    // Recreate an ownership receipt for setup/repair, never copy old runtime
    // paths, credentials, launcher hashes or platform verification claims.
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
    // root is our exclusively reserved directory; only these staged children
    // are published. No launcher exists until a subsequent setup/repair.
    syncRestoredTree(restored);
    for (const name of readdirSync(restored)) {
      if (existsSync(join(root, name))) throw new AgentInstallError('restore_collision', 'New content appeared in the reserved restore root.');
      renameSync(join(restored, name), join(root, name));
    }
    const unlisted = purgeReplay.state === 'unavailable' || purgeReplay.record?.state === 'missing', unapplied = purgeReplay.replays.filter(r => r.outcome !== 'complete');
    const replayWarning = !unlisted && !unapplied.length ? [] : [unlisted
      ? `This backup can't show what was purged after it was made. Purges made after the archive (${metadata.created_at}) were not replayed: no purge mirror could be read under ${metadata.original_root}, so GBrain cannot tell whether there were any. Restore again into a new root with the original brain's .gbrain/${PURGE_MIRROR_FILE} in place, or name a copy of it with gbrain backup restore --purge-mirror <absolute path>; otherwise what was purged after that time may be back: purge it again (gbrain forget <id> --purge for a fact, gbrain delete <slug> --purge --dry-run for a page).`
      : `Purge replay is ${purgeReplay.state} for request(s) ${unapplied.map(r => `${r.request_id} (${r.outcome})`).join(', ')}: review them and run those purges again if the content is still present.`];
    const reconnect = [...new Set([...metadata.credential_references.map(key => `Configure credential: ${key}`), ...metadata.omitted, ...named.notices, ...keptFiles.notices, ...detachedConfig, ...execution!.reconnect, ...cancelled.notices,
      ...restoredSourceLines(metadata.sources, keptFiles.managed, root, purgeReplay.replays.length > 0), ...replayWarning, ...purgeReplayNotes(purgeReplay, metadata.created_at), 'Autopilot is paused; review .gbrain/restore-detached.json before explicitly resuming automation.'])];
    privateWrite(receiptPath, JSON.stringify({ format_version: 1, restore_id: restoreId, state: 'ready', original_root: metadata.original_root, shared_skills: sharedSkills, quarantined_jobs: quarantined, reconnect_required: reconnect, purge_replay: purgeReplay, launcher_ready: false, setup_required: true, native_automation_started: false }, null, 2) + '\n');
    syncDirectory(root);
    published = true;
    return { root, quarantined_jobs: quarantined, reconnect_required: reconnect, shared_skills: sharedSkills, purge_replay: purgeReplay };
  } catch (error) {
    privateWrite(receiptPath, JSON.stringify({ format_version: 1, restore_id: restoreId, state: 'failed', mode, reason: error instanceof AgentInstallError ? error.code : 'restore_failed', original_preserved: true }) + '\n');
    throw error;
  } finally {
    try { await engine.disconnect(); } finally {
      if (published) rmSync(stage, { recursive: true, force: true });
      // Failed staging is deliberately retained, privately, for inspection.
    }
  }
}
