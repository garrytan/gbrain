/**
 * The pointers `gbrain files redirect` leaves behind, and `gbrain files clean`, which removes them.
 *
 * Both commands delete files for good. `redirect` removes a file only when storage holds a second copy, not that same
 * file under another name. `clean` removes a file only when it is a pointer gbrain wrote and its stored file can be read.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'fs';
import { join, relative } from 'path';
import { assertManagedFilesystemWrite } from '../core/persistence/filesystem-guard.ts';
import { hashStoredObject, type StorageBackend } from '../core/storage.ts';
import { parse as parseYaml } from '../core/yaml-lite.ts';
import { firstPositionalArg, hasExplicitDryRunOrPreviewFlag } from './dry-run-args.ts';

const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const POINTER_MAX_BYTES = 64 * 1024;
const POINTER_KEYS = new Set([
  'target', 'bucket', 'storage_path', 'size', 'size_human', 'hash', 'mime', 'uploaded', 'source_url', 'type',
  'moved_to', 'path', 'moved_at', 'original_hash',
]);

export function isRedirectBreadcrumb(filePath: string): boolean {
  return filePath.endsWith('.redirect.yaml') || filePath.endsWith('.redirect');
}

export function validateRestoreStoragePath(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || /[\x00-\x1f\x7f\\]/.test(trimmed)
    || trimmed.split('/').some(s => s === '' || s === '.' || s === '..')
  ) {
    throw new Error(`Blocked: invalid or unsafe storage_path "${raw}"`);
  }
  return trimmed;
}

export function parseRecordedSha256(
  raw: string | undefined,
): { state: 'absent' } | { state: 'valid'; hex: string } | { state: 'invalid'; raw: string } {
  if (raw === undefined || raw === null) return { state: 'absent' };
  const trimmed = String(raw).trim();
  if (!trimmed) return { state: 'absent' };
  const match = SHA256_HEX_RE.exec(trimmed);
  if (!match) return { state: 'invalid', raw: trimmed };
  return { state: 'valid', hex: match[1]!.toLowerCase() };
}

/** A pointer's fields, or null when the content is anything else. gbrain writes nothing but its own fields into a pointer. */
export function parseRedirectPointer(content: string): Record<string, string> | null {
  const lines = content.split('\n').filter(line => line.trim());
  if (!lines.every(line => POINTER_KEYS.has(/^([a-z_]+):(?:\s|$)/.exec(line)?.[1] ?? ''))) return null;
  const fields = parseYaml(content);
  return (fields.storage_path && fields.target) || (fields.path && fields.moved_to) ? fields : null;
}

export function readRedirectPointer(filePath: string): { content: string; fields: Record<string, string> } | null {
  if (statSync(filePath).size > POINTER_MAX_BYTES) return null;
  const content = readFileSync(filePath, 'utf-8');
  const fields = parseRedirectPointer(content);
  return fields && { content, fields };
}

/** True when a local storage folder holds this very file under `storagePath`, so there is no second copy. */
export async function isTheStoredFile(storage: StorageBackend, backend: string, storagePath: string, filePath: string): Promise<boolean> {
  if (backend !== 'local') return false;
  const storedPath = (await storage.getUrl(storagePath)).slice('file://'.length);
  const stored = statSync(storedPath, { bigint: true });
  const local = statSync(filePath, { bigint: true });
  return (stored.dev === local.dev && stored.ino === local.ino) || realpathSync(storedPath) === realpathSync(filePath);
}

/** Why a pointer has to stay, or null when its stored file is there and readable. */
async function whyPointerStays(
  open: { storage: StorageBackend; backend: string } | null, filePath: string, fields: Record<string, string>,
): Promise<string | null> {
  if (!open) return 'no storage is configured, so the stored file cannot be checked';
  try {
    const storagePath = validateRestoreStoragePath(fields.storage_path || fields.path!);
    const recorded = parseRecordedSha256(fields.hash || fields.original_hash);
    if (recorded.state === 'invalid') return `its recorded hash "${recorded.raw}" is invalid`;
    if (!(await open.storage.exists(storagePath))) return `${storagePath} is not in storage`;
    if (await isTheStoredFile(open.storage, open.backend, storagePath, filePath)) return 'storage holds this same file';
    const stored = await hashStoredObject(open.storage, storagePath);
    if (recorded.state === 'valid' && stored.sha256 !== recorded.hex) return `${storagePath} in storage is not the file it points to`;
    return null;
  } catch (error) {
    return `its stored file could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function cleanFiles(
  args: string[],
  openStorage: () => Promise<{ storage: StorageBackend; backend: string } | null>,
) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args, '--dry-run');
  const dir = firstPositionalArg(args, new Set(['--source']));
  const confirmed = args.includes('--yes');
  if (!dir || !existsSync(dir)) { console.error('Usage: gbrain files clean <dir> [--yes]'); process.exit(1); }

  if (!dryRun && !confirmed) {
    console.error('WARNING: This permanently removes redirect pointers.');
    console.error('After this, files are only accessible from cloud storage.');
    console.error('Git history still has the originals if you need them.');
    console.error('Run with --yes to confirm.');
    process.exit(1);
  }

  const candidates: string[] = [];
  function findCandidates(d: string) {
    for (const entry of readdirSync(d)) {
      if (entry.startsWith('.')) continue;
      const full = join(d, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue; // Broken symlink or permission error
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) findCandidates(full);
      else if (stat.isFile() && isRedirectBreadcrumb(entry)) candidates.push(full);
    }
  }
  findCandidates(dir);

  let cleaned = 0;
  let ordinary = 0;
  let unchecked = 0;
  let open: { storage: StorageBackend; backend: string } | null | undefined;
  for (const filePath of candidates.sort()) {
    const name = relative(dir, filePath);
    const pointer = readRedirectPointer(filePath);
    if (!pointer) {
      console.error(`  Keeping ${name}: not a gbrain pointer`);
      ordinary++;
      continue;
    }
    if (open === undefined) open = await openStorage();
    const reason = await whyPointerStays(open, filePath, pointer.fields)
      ?? (readFileSync(filePath, 'utf-8') === pointer.content ? null : 'it changed while its stored file was checked');
    if (reason) {
      console.error(`  Keeping ${name}: ${reason}`);
      unchecked++;
      continue;
    }
    if (!dryRun) {
      assertManagedFilesystemWrite(filePath);
      unlinkSync(filePath);
    }
    cleaned++;
  }

  const kept = ordinary + unchecked > 0 ? ` ${ordinary + unchecked} other file(s) kept.` : '';
  if (dryRun) {
    console.log(`Dry run: ${cleaned} redirect breadcrumb(s) would be cleaned in ${dir}.${kept} (no side effects)`);
    return;
  }
  console.log(`Cleaned ${cleaned} redirect breadcrumbs.${cleaned > 0 ? ' Cloud storage is now their only source.' : ''}${kept}`);
  if (unchecked > 0) process.exit(1);
}
