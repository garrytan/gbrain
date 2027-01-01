/** Tells the person or their agent about text that came into a replaced page file late and could not go back by itself (replace-file.ts). */
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Notice } from './agent-output.ts';
import type { BrainEngine } from './engine.ts';
import { isManagedFilesystemPath } from './persistence/filesystem-guard.ts';
import { existingHostIdFor } from './persistence/identity.ts';
import { askUnfinished, keptFiles, placeOf, sweepReplacedFiles, type KeptFile, type Leave } from './replace-file.ts';

const DOCS = 'docs/guides/repair.md#text-kept-while-a-file-was-replaced';
const WHY: Record<KeptFile['why'], string> = {
  page_changed: 'the file was changed again since',
  maybe_added: 'gbrain was interrupted while it added the text, so the file may have it already',
  page_deleted: 'the file was deleted since',
  disk_refused: 'the disk refused it',
};

/** What to say about kept files, or null when there are none. `named` false: for a reader on another machine, who gets no paths. */
export function keptFilesNotice(kept: KeptFile[], named = true): Notice | null {
  const [first] = kept;
  if (!first) return null;
  const one = kept.length === 1, key = kept.map(file => file.id).sort().join(' ');
  const base = { code: 'late_text_kept', kind: 'degraded' as const, dedupe_key: key, escalation: { key, level: 1 } };
  const what = `Somebody wrote into ${one ? 'a page file' : `${kept.length} page files`} at the moment gbrain replaced ${one ? 'it' : 'them'}. That text is kept, but gbrain could not put it back by itself`;
  if (!named) return { ...base, why: `${what}. It is on the machine that hosts the brain.`,
    fix: { ask_user: true, argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'user', requires_exclusive: false, docs: DOCS,
      why: 'Read-only, on the machine that hosts the brain: names the kept text and the page.',
      user_message: `${what}. On the machine that hosts the brain, gbrain doctor names the place.` } };
  const places = kept.slice(0, 5).map(file => `${file.path} (${WHY[file.why]}): ${file.file}`).join('; ') + (one || kept.length <= 5 ? '' : `; and ${kept.length - 5} more`);
  const gone = first.why === 'page_deleted';
  return { ...base, why: `${what}. Page file and kept text: ${places}`,
    fix: { ask_user: true, argv: gone ? ['cat', first.file] : ['diff', '-u', first.path, first.file], consent: [], actor: 'agent', requires_exclusive: false, docs: DOCS,
      why: gone ? 'Shows the kept text; read-only.' : 'Shows what the kept text has that the page file does not; read-only.',
      user_message: `${what}. The page file is ${first.path}, the kept text is ${first.file}. Should what is missing go into the page? Copy it there, or not, and then delete the kept file; that ends this notice.` } };
}

const ANOTHER_BRAINS_MS = 24 * 3_600_000;
/** The folders of this brain's sources on this computer: after `gbrain sources writer transfer`, `sources.local_path` may still name the old one's. */
const foldersOf = (engine: BrainEngine): Promise<Array<{ id: string; folder: string }>> => engine.executeRaw(`SELECT id, local_path AS folder FROM sources WHERE local_path <> ''
  UNION SELECT b.source_id, h.local_path || '/' || b.relative_path FROM persistence_source_bindings b JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id
    WHERE h.host_id::text=$1`, [existingHostIdFor(engine)]);
const isInAny = (folders: Array<string | null | undefined>): ((path: string) => boolean) => {
  const pages = folders.flatMap(folder => folder && isAbsolute(folder) ? [placeOf(join(folder, 'page'))] : []);
  return path => pages.some(page => isInside(page, path));
};
/**
 * The page files of saves that recovery still has to finish, and every file of a source in which one runs again that recovery has put back:
 * late text would make such a save a conflict. That one has no recovery record any more that names its files.
 */
const unfinishedIn = async (engine: BrainEngine, folders?: Array<{ id: string; folder: string }>): Promise<(path: string) => boolean> => {
  const names = new Set((await engine.executeRaw<{ path: string }>(`WITH unfinished AS (
      SELECT recovery FROM persistence_requests WHERE recovery IS NOT NULL AND state IN ('queued','deferred','running','recovering')
      UNION ALL SELECT recovery FROM persistence_effects WHERE recovery IS NOT NULL)
    SELECT recovery->>'path' AS path FROM unfinished WHERE recovery->>'path' IS NOT NULL
    UNION SELECT file->>'path' FROM unfinished, jsonb_array_elements(CASE WHEN jsonb_typeof(recovery->'files')='array' THEN recovery->'files' ELSE '[]'::jsonb END) file
      WHERE file->>'path' IS NOT NULL`)).map(row => placeOf(row.path)));
  const again = new Set((await engine.executeRaw<{ source_id: string }>(`SELECT DISTINCT source_id FROM persistence_requests
    WHERE recovery IS NULL AND claim_phase IS NOT NULL AND state IN ('queued','deferred','running')`)).map(row => row.source_id));
  const waits = isInAny(again.size ? (folders ?? await foldersOf(engine)).filter(one => again.has(one.id)).map(one => one.folder) : []);
  return path => names.has(path) || waits(path);
};
/** For a process that saves pages: late text waits while recovery may still have to finish a save of the same page file. */
export const lateTextWaitsFor = (engine: BrainEngine): void => askUnfinished(engine, () => unfinishedIn(engine));
export const lateTextWaitsNoMore = (engine: BrainEngine): void => askUnfinished(engine, null);
/** All brains of this home hold their files in one folder, and only a page's own brain knows whether a save of it is unfinished. So a file in a managed folder that isn't this brain's is left to the others for a day. */
const leftToOthers = (own: (path: string) => boolean): Leave => (path, at) => Date.now() - at < ANOTHER_BRAINS_MS && !own(path) && isManagedFilesystemPath(path);
/** `sweepReplacedFiles` with both rules. */
export const sweepKeptFiles = (engine: BrainEngine, repoPath?: string): Promise<void> => sweepReplacedFiles(async (): Promise<Leave> => {
  const folders = await foldersOf(engine), unfinished = await unfinishedIn(engine, folders);
  const others = leftToOthers(isInAny([...folders.map(one => one.folder), await engine.getConfig('sync.repo_path'), repoPath]));
  return (path, at) => unfinished(path) || others(path, at);
});
/** The same for a brain on the rust-next engine with these folders, which has no such saves of its own. */
export const sweepKeptFilesOfRustNext = (folders: Array<string | undefined>): Promise<void> => sweepReplacedFiles(async () => leftToOthers(isInAny(folders)));

/** What a sync or a caller on another machine hears: only about the source it works in, and never where a file is. */
export async function keptFilesNoticeIn(engine: BrainEngine, sourceId: string): Promise<Notice | null> {
  const kept = keptOrNone(), root = kept.length ? await engine.readSourceLocalPath(sourceId) : null;
  return keptFilesNotice(root && isAbsolute(root) ? kept.filter(file => isInside(placeOf(join(root, 'page')), file.path)) : [], false);
}
export const isOwnerHere = (remote: boolean): boolean => !remote && process.env.GBRAIN_ENFORCED_MEMBER === undefined;
/** On a save: says it once. The owner on this machine hears about every kept file and where it is. */
export async function emitKeptFilesNotice(ctx: { engine: BrainEngine; remote?: boolean; emitNotice?: (notice: Notice) => void }, sourceId: string): Promise<void> {
  if (!ctx.emitNotice) return;
  const notice = isOwnerHere(ctx.remote !== false) ? keptFilesNotice(keptOrNone()) : await keptFilesNoticeIn(ctx.engine, sourceId);
  if (notice) ctx.emitNotice(notice);
}
export function keptOrNone(): KeptFile[] { try { return keptFiles(); } catch { return []; } } // silent-read-ok: the save or sync is done; gbrain doctor says that the folder can't be read
const isInside = (page: string, path: string): boolean => { const from = relative(dirname(page), dirname(path)); return from !== '..' && !from.startsWith(`..${sep}`) && !from.startsWith(sep); };
