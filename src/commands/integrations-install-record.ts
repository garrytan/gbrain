/**
 * The install record of `gbrain integrations install` (`.gbrain-source.json`): what gbrain wrote into the host repository,
 * so a refresh can tell the operator's edits from its own files (#13403).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname as pathDirname, resolve as pathResolve } from 'node:path';

export interface InstalledFileRecord {
  src: string;
  target: string;
  sha256: string;
  mode: string;
}

/** Records carrying this hold hashes of gbrain's files only; see trustworthyRecord for the ones before it. */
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
 * The install record with every hash safe to compare against. Before INSTALL_RECORD_FORMAT, a refresh that kept an edit
 * recorded the edit's own hash, and one that left a file deleted dropped its entry; only the journal tells. A kept edit
 * gets an empty hash (no file matches it) and a deleted file its entry back. `journaled` is false when an older record
 * has no journal of a refresh, so a kept edit in it could not be recognised.
 */
export function trustworthyRecord(
  recorded: GbrainSourceJson,
  manifestEntries: Array<{ src: string; target: string; mode?: string }>,
  journalPath: string,
): { record: GbrainSourceJson; journaled: boolean } {
  if ((recorded.record_format ?? 1) >= INSTALL_RECORD_FORMAT) return { record: recorded, journaled: true };
  const keptEdits = new Set<string>();
  const leftDeleted = new Set<string>();
  let journaled = false;
  for (const line of existsSync(journalPath) ? readFileSync(journalPath, 'utf8').split('\n') : []) {
    let e: { event?: string; target?: string };
    try { e = JSON.parse(line) ?? {}; } catch { continue; }
    if (e.event === 'refresh_started') journaled = true;
    if (!e.target) continue;
    if (e.event === 'preserved_local') keptEdits.add(e.target);
    else if (e.event === 'host_deleted_left_alone') leftDeleted.add(e.target);
    else if (['updated', 'overwrote_local', 'restored', 'added_new'].includes(e.event ?? '')) {
      keptEdits.delete(e.target);
      leftDeleted.delete(e.target);
    }
  }
  const files = (recorded.files || []).map((f) => (keptEdits.has(f.target) ? { ...f, sha256: '' } : f));
  const known = new Set(files.map((f) => f.target));
  for (const e of manifestEntries) {
    if (leftDeleted.has(e.target) && !known.has(e.target)) files.push({ src: e.src, target: e.target, sha256: '', mode: e.mode || '0644' });
  }
  return { record: { ...recorded, record_format: INSTALL_RECORD_FORMAT, files }, journaled };
}

/** Copies every file this refresh would update to a new `.gbrain-source.backup/`: any of them may be an edit an older release kept. */
export function backUpBeforeUpdate(stale: string[], resolvedTarget: string, targetVoiceAgentDir: string): void {
  if (stale.length === 0) return;
  let backupRoot = pathResolve(targetVoiceAgentDir, '.gbrain-source.backup');
  for (let n = 2; existsSync(backupRoot); n++) backupRoot = pathResolve(targetVoiceAgentDir, `.gbrain-source.backup-${n}`);
  for (const target of stale) {
    const backup = pathResolve(backupRoot, target);
    mkdirSync(pathDirname(backup), { recursive: true });
    copyFileSync(pathResolve(resolvedTarget, target), backup);
  }
  console.log(`  ${stale.length} file(s) about to be updated were copied to ${backupRoot}: this install has no refresh journal, so an edit an older gbrain kept cannot be told from an old copy. Compare them if you edited any.`);
}

export function writeInstallRecord(path: string, record: GbrainSourceJson): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n');
  renameSync(tmp, path);
}
