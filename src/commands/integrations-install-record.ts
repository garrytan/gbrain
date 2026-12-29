/**
 * The install record of `gbrain integrations install` (`.gbrain-source.json`): what gbrain wrote into the host repository,
 * so a refresh can tell the operator's edits from its own files (#13403).
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname as pathDirname, isAbsolute, relative, resolve as pathResolve, sep } from 'node:path';

export interface InstalledFileRecord {
  src: string;
  target: string;
  sha256: string;
  mode: string;
}

/** Records carrying this hold hashes of gbrain's files only; see repairFromJournal for the ones before it. */
export const INSTALL_RECORD_FORMAT = 2;

export interface GbrainSourceJson {
  record_format?: number;
  recipe: string;
  gbrain_version: string;
  install_kind: 'local-managed' | 'copy-into-host-repo';
  copied_at: string;
  files: InstalledFileRecord[];
}

/**
 * A record of an older release, corrected as far as its journal goes. Before INSTALL_RECORD_FORMAT, a refresh that kept
 * an edit recorded the edit's own hash, and one that left a file deleted dropped its entry. A kept edit gets an empty
 * hash (no file matches it) and a deleted file its entry back. The journal can be missing, damaged or another branch's,
 * so the other hashes stay unproven: see settledRecord and backUpBeforeUpdate.
 */
export function repairFromJournal(
  recorded: GbrainSourceJson,
  manifestEntries: Array<{ src: string; target: string; mode?: string }>,
  journalPath: string,
): GbrainSourceJson {
  const keptEdits = new Set<string>();
  const leftDeleted = new Set<string>();
  for (const line of existsSync(journalPath) ? readFileSync(journalPath, 'utf8').split('\n') : []) {
    let e: { event?: string; target?: string };
    try { e = JSON.parse(line) ?? {}; } catch { continue; }
    if (!e.target) continue;
    if (e.event === 'preserved_local') keptEdits.add(e.target);
    else if (e.event === 'host_deleted_left_alone') leftDeleted.add(e.target);
    else if (['updated', 'overwrote_local', 'restored', 'added_new'].includes(e.event ?? '')) {
      keptEdits.delete(e.target);
      leftDeleted.delete(e.target);
    }
  }
  const files = recorded.files.map((f) => (keptEdits.has(f.target) ? { ...f, sha256: '' } : f));
  const known = new Set(files.map((f) => f.target));
  for (const e of manifestEntries) {
    if (leftDeleted.has(e.target) && !known.has(e.target)) files.push({ src: e.src, target: e.target, sha256: '', mode: e.mode || '0644' });
  }
  return { ...recorded, files };
}

/**
 * An older release's record once this refresh has classified the files. Its hash survives only for a file about to be
 * updated, after the backup; for any other file it could be an edit that comes back later.
 */
export function settledRecord(record: GbrainSourceJson, updating: Set<string>): GbrainSourceJson {
  const files = record.files.map((f) => (updating.has(f.target) ? f : { ...f, sha256: '' }));
  return { ...record, record_format: INSTALL_RECORD_FORMAT, files };
}

/**
 * Copies every file this refresh would update to a new `.gbrain-source.backup/`: any of them may be an edit an older
 * release kept. Returns the ones whose copy has the hash the refresh saw; only those may be updated.
 */
export function backUpBeforeUpdate(stale: Array<{ target: string; hash: string }>, resolvedTarget: string, targetVoiceAgentDir: string): Set<string> {
  const saved = new Set<string>();
  if (stale.length === 0) return saved;
  let backupRoot = pathResolve(targetVoiceAgentDir, '.gbrain-source.backup');
  for (let n = 2; existsSync(backupRoot); n++) backupRoot = pathResolve(targetVoiceAgentDir, `.gbrain-source.backup-${n}`);
  for (const { target, hash } of stale) {
    const backup = pathResolve(backupRoot, target);
    mkdirSync(pathDirname(backup), { recursive: true });
    copyFileSync(pathResolve(resolvedTarget, target), backup);
    if (regularFileHash(backup) === hash) saved.add(target);
  }
  console.log(`  ${stale.length} file(s) about to be updated were copied to ${backupRoot}: an older gbrain wrote this install's record, and it could store your edit as if it were gbrain's file. Compare them if you edited any.`);
  return saved;
}

/** Replaces the record in one step. A link at that path is replaced too; the file it points at stays as it is. */
export function writeInstallRecord(path: string, record: GbrainSourceJson): void {
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  renameSync(tmp, path);
}

/** The hash of a regular file; none for a link, a folder, or a file that is missing or unreadable, so those match nothing. */
export function regularFileHash(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch { // silent-read-ok: no hash matches nothing, so the file counts as the operator's and is kept
    return undefined;
  }
}

/** Whether a path from the manifest or the record leaves the host repository, by its text or through a linked folder. */
export function leavesRepo(resolvedTarget: string, target: string): boolean {
  const outside = (path: string) => {
    const rel = relative(resolvedTarget, path);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  const path = pathResolve(resolvedTarget, target);
  if (isAbsolute(target) || outside(path)) return true;
  let dir = pathDirname(path);
  while (!lstatSync(dir, { throwIfNoEntry: false })) dir = pathDirname(dir);
  try {
    return outside(realpathSync(dir));
  } catch {
    return true;
  }
}

/**
 * Copies gbrain's file into place if what is there is still what the refresh saw when it classified the files: a given
 * hash, or nothing. Otherwise returns false and leaves it. 'anything' replaces it, and replaces a link instead of
 * writing through it.
 */
export function placeFile(src: string, target: string, mode: string | undefined, seen: { hash: string } | 'nothing' | 'anything'): boolean {
  if (typeof seen === 'object' && regularFileHash(target) !== seen.hash) return false;
  if (seen === 'anything' && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(target);
  mkdirSync(pathDirname(target), { recursive: true });
  try {
    copyFileSync(src, target, seen === 'nothing' ? constants.COPYFILE_EXCL : 0);
  } catch (err) {
    if (seen === 'nothing' && (err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  if (mode) {
    try { chmodSync(target, parseInt(mode, 8)); } catch { /* ignore */ }
  }
  return true;
}
