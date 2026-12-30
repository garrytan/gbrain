/** `gbrain files remove`: deletes what a purge kept in the file storage (src/core/persistence/stored-files.ts, #13447). */
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { consentGate } from '../core/consent-cli.ts';
import { keptCopyRights } from '../core/engine-sql/file-upload-guard.ts';
import type { BrainEngine } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import type { StorageBackend } from '../core/storage.ts';
import { hasExplicitDryRunOrPreviewFlag } from './dry-run-args.ts';

/** One disk file can answer to several spellings of its path: A for a, \ for /, and an accent as one character or two. */
const spelledSql = (path: string) => `lower(normalize(replace(${path}, chr(92), '/'), NFC))`;
const namesOneSql = (path: string) => `${spelledSql(path)} IN (SELECT ${spelledSql('p')} FROM unnest($1::text[]) p)`;

/** Deletes stored files that no page and no kept copy has any more: what a purge kept because it may be the only copy. */
export async function removeStoredFiles(engine: BrainEngine, args: string[], openStorage: (op: string) => Promise<{ storage: StorageBackend }>): Promise<void> {
  const json = args.includes('--json'), paths = [...new Set(args.filter(a => !a.startsWith('--')))];
  if (!paths.length) throw opError('invalid_params', 'Name the stored files to delete.', 'Usage: gbrain files remove <storage-path>... [--yes] [--json]');
  const odd = paths.find(path => path.split(/[\\/]/).some(part => part === '' || part === '.' || part === '..'));
  if (odd) throw opError('invalid_params', `${odd} is not a storage path, so nothing was deleted.`, 'Give each path exactly as the purge or gbrain files list shows it.');
  const { storage } = await openStorage('remove');
  const rights = await keptCopyRights(engine);
  if (rights && !rights.readable) throw opError('permission_denied', "This database login can't read the kept copies of deleted pages, and one of them may still need the file, so nothing was deleted.", 'Run the command with the database login that owns the brain.');
  const refuseUsed = async () => {
    const [row] = await engine.executeRaw<{ path: string; page: string | null }>(`SELECT storage_path AS path, page_slug AS page FROM files WHERE ${namesOneSql('storage_path')} ORDER BY 1 LIMIT 1`, [paths]);
    if (row) throw opError('invalid_params', `${row.path} is still listed${row.page ? ` for the page ${row.page}` : ''}, so nothing was deleted.`, 'Only files that no page has any more can be removed this way.');
    const [kept] = rights ? await engine.executeRaw<{ path: string }>(`SELECT data->>'storage_path' AS path FROM kept_page_rows WHERE tbl = 'files' AND ${namesOneSql("data->>'storage_path'")} ORDER BY 1 LIMIT 1`, [paths]) : [];
    if (kept) throw opError('invalid_params', `${kept.path} is still needed by the kept copy of a deleted page, so nothing was deleted.`, 'List the copies with gbrain pages kept. Erase that copy first if the file should go.');
  };
  await refuseUsed();
  const there = await Promise.all(paths.map(path => storage.exists(path))), missing = paths.filter((_, i) => !there[i]), stored = paths.filter((_, i) => there[i]);
  if (hasExplicitDryRunOrPreviewFlag(args)) {
    console.log(`Dry run: ${stored.length ? `would delete ${stored.join(', ')} from the file storage` : 'none of these is in the file storage'}. (no side effects)`);
    return;
  }
  if (stored.length) {
    const names = stored.join(', '), argv = ['gbrain', 'files', 'remove', ...stored, ...(json ? ['--json'] : [])];
    const authorized = await consentGate({ command: 'files remove', effects: ['destructive'], actor: 'agent', what: `Delete from the file storage: ${names}`,
      why: 'A stored file that no page has any more may be the only copy of a file from the notes folder.', risk: 'GBrain cannot bring a deleted file back. A .redirect.yaml file in the notes folder that points to it then leads nowhere.',
      user_message: `Delete ${names} from the file storage for good? It may be the only copy.`, argv: [...argv, '--yes'], preview_argv: ['gbrain', 'files', 'signed-url', stored[0]!], args }, { json });
    if (!authorized) return;
    await refuseUsed();
    for (const path of stored) await storage.delete(path);
  }
  if (missing.length) setCliExitVerdict(1);
  console.log(json ? JSON.stringify({ deleted: stored, ...(missing.length ? { not_in_storage: missing } : {}) }, null, 2)
    : [...(stored.length ? [`Deleted from the file storage: ${stored.join(', ')}`] : []), ...(missing.length ? [`Not in the file storage: ${missing.join(', ')}`] : [])].join('\n'));
}
