/** `gbrain files remove`: deletes what a purge kept in the file storage (src/core/persistence/stored-files.ts, #13447). */
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { consentGate } from '../core/consent-cli.ts';
import type { BrainEngine } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import { blobsNoCopyNeeds } from '../core/persistence/kept-pages.ts';
import type { StorageBackend } from '../core/storage.ts';
import { hasExplicitDryRunOrPreviewFlag } from './dry-run-args.ts';

/** Deletes stored files that no page and no kept copy has any more: what a purge kept because it may be the only copy. */
export async function removeStoredFiles(engine: BrainEngine, args: string[], openStorage: (op: string) => Promise<{ storage: StorageBackend }>): Promise<void> {
  const json = args.includes('--json'), paths = [...new Set(args.filter(a => !a.startsWith('--')))];
  if (!paths.length) throw opError('invalid_params', 'Name the stored files to delete.', 'Usage: gbrain files remove <storage-path>... [--yes] [--json]');
  const { storage } = await openStorage('remove');
  const refuseUsed = async () => {
    const [row] = await engine.executeRaw<{ path: string; page: string | null }>('SELECT storage_path AS path, page_slug AS page FROM files WHERE storage_path = ANY($1::text[]) ORDER BY 1 LIMIT 1', [paths]);
    if (row) throw opError('invalid_params', `${row.path} is still listed${row.page ? ` for the page ${row.page}` : ''}, so nothing was deleted.`, 'Only files that no page has any more can be removed this way.');
    const free = await blobsNoCopyNeeds(engine, paths), kept = paths.find(path => !free.includes(path));
    if (kept) throw opError('invalid_params', `${kept} is still needed by the kept copy of a deleted page, so nothing was deleted.`, 'List the copies with gbrain pages kept. Erase that copy first if the file should go.');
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
