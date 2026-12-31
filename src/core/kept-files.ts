/** Tells the person or their agent about text that came into a replaced page file late and could not go back by itself (replace-file.ts). */
import { dirname, relative, sep } from 'node:path';
import type { Notice } from './agent-output.ts';
import type { BrainEngine } from './engine.ts';
import { keptFiles, type KeptFile } from './replace-file.ts';

const DOCS = 'docs/guides/repair.md#text-kept-while-a-file-was-replaced';
const WHY: Record<KeptFile['why'], string> = {
  page_changed: 'the file was changed again since',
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

/** On a save: says it once. A caller on another machine hears it only about the source it writes to. */
export async function emitKeptFilesNotice(ctx: { engine: BrainEngine; remote?: boolean; emitNotice?: (notice: Notice) => void }, sourceId: string): Promise<void> {
  if (!ctx.emitNotice) return;
  let kept = keptFiles();
  if (!kept.length) return;
  if (ctx.remote !== false) {
    const [source] = await ctx.engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', [sourceId]);
    kept = source?.local_path ? kept.filter(file => isInside(source.local_path!, file.path)) : [];
  }
  const notice = keptFilesNotice(kept, ctx.remote === false);
  if (notice) ctx.emitNotice(notice);
}
const isInside = (root: string, path: string): boolean => { const from = relative(root, dirname(path)); return from !== '..' && !from.startsWith(`..${sep}`) && !from.startsWith(sep); };
