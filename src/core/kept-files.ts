/** Tells the person or their agent about text that came into a replaced page file late and could not go back by itself (replace-file.ts). */
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Notice } from './agent-output.ts';
import type { BrainEngine } from './engine.ts';
import { isManagedFilesystemPath } from './persistence/filesystem-guard.ts';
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
/** The page files of saves that recovery still has to finish, and of those it has put back and that run again now: late text would make such a save a conflict. */
const unfinishedIn = async (engine: BrainEngine): Promise<ReadonlySet<string>> => new Set((await engine.executeRaw<{ path: string }>(`WITH unfinished AS (
    SELECT recovery FROM persistence_requests WHERE recovery IS NOT NULL AND state IN ('queued','deferred','running','recovering')
    UNION ALL SELECT recovery FROM persistence_effects WHERE recovery IS NOT NULL)
  SELECT recovery->>'path' AS path FROM unfinished WHERE recovery->>'path' IS NOT NULL
  UNION SELECT file->>'path' FROM unfinished, jsonb_array_elements(CASE WHEN jsonb_typeof(recovery->'files')='array' THEN recovery->'files' ELSE '[]'::jsonb END) file
    WHERE file->>'path' IS NOT NULL
  UNION SELECT s.local_path || '/' || COALESCE(p.source_path, r.slug || '.md') FROM persistence_requests r JOIN sources s ON s.id=r.source_id
    LEFT JOIN pages p ON p.source_id=r.source_id AND p.slug=r.slug
    WHERE r.recovery IS NULL AND r.claim_phase IS NOT NULL AND r.state IN ('queued','deferred','running') AND s.local_path IS NOT NULL`)).map(row => placeOf(row.path)));
/** For a process that saves pages: late text waits while recovery may still have to finish a save of the same page file. */
export const lateTextWaitsFor = (engine: BrainEngine): void => askUnfinished(engine, async () => { const names = await unfinishedIn(engine); return path => names.has(path); });
export const lateTextWaitsNoMore = (engine: BrainEngine): void => askUnfinished(engine, null);
/**
 * `sweepReplacedFiles` with the same rule. All brains of this home hold their files in one folder, and only a page's own brain knows
 * whether a save of it is unfinished. So a file in a managed folder that isn't this brain's is left to the others for a day.
 */
export const sweepKeptFiles = (engine: BrainEngine, repoPath?: string): Promise<void> => sweepReplacedFiles(async (): Promise<Leave> => {
  const names = await unfinishedIn(engine), roots = [...await engine.listSourceLocalPaths(), await engine.getConfig('sync.repo_path'), repoPath];
  const pages = roots.filter((root): root is string => !!root && isAbsolute(root)).map(root => placeOf(join(root, 'page')));
  return (path, at) => names.has(path) || Date.now() - at < ANOTHER_BRAINS_MS && !pages.some(page => isInside(page, path)) && isManagedFilesystemPath(path);
});

/** The same for a brain on the rust-next engine, which has no such saves of its own: only files in a folder that another brain here manages wait. */
export const sweepKeptFilesOfRustNext = (): Promise<void> => sweepReplacedFiles(async () => (path, at) => Date.now() - at < ANOTHER_BRAINS_MS && isManagedFilesystemPath(path));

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
