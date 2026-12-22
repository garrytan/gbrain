/**
 * #13395: takes a page's file off the disk when the page leaves an unmanaged Google or GitHub source (its item was
 * deleted, moved or excluded). Two steps around the deletion of the page's row. Before it, the row and its versions tell
 * the text gbrain wrote from the user's own. After it, the file goes, or it stays and the log names it. A deletion the
 * database refused leaves both, so the next sync finds the page and its file as they were and tries again.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { replaceableFile } from '../facts/file-body-guard.ts';
import { parseMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { OperationError } from '../ops/contract.ts';
import { withStoredFactsFence } from './fence-carry.ts';

export interface PageFileSource { engine: BrainEngine; sourceId: string; dir: string; tag: string; log: (line: string) => void }

/** Whether the frontmatter has a `# comment`. The parser drops those, so no comparison with a stored page shows them; the connectors quote every free text and write none. */
function frontmatterComment(text: string): boolean {
  const head = /^---\r?\n([^]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text)?.[1] ?? '';
  return head.split('\n').some(line => /(?:^|\s)#/.test(line.replace(/"(?:[^"\\]|\\.)*"/g, '""')));
}

async function onlyStoredText(source: PageFileSource, slug: string, file: string, bytes: Buffer): Promise<boolean> {
  const { engine, sourceId } = source;
  const text = bytes.toString('utf8');
  if (frontmatterComment(text)) return false;
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (snapshot && isSegmentedPage(snapshot.page)) {
    const { segmentedFileMatches } = await import('../persistence/page-prepare.ts');
    return segmentedFileMatches(engine, slug, bytes, snapshot, async () => `${slug}.md`);
  }
  try { parseMarkdown(text, `${slug}.md`); } catch { return false; }
  const check = await replaceableFile(engine, sourceId, slug, file, withStoredFactsFence, { pageLeaves: true });
  return check.ok && check.expectedFileBytes === text;
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Call it before the pages' rows are deleted, and what it returns once they are. `slugs`: the pages recorded at `relPath`. */
export async function planPageFileRemovals(source: PageFileSource, files: ReadonlyArray<{ relPath: string; slugs: readonly string[] }>): Promise<() => void> {
  const removals: Array<() => void> = [];
  for (const { relPath, slugs } of files) removals.push(await planRemoval(source, relPath, slugs));
  return () => { for (const removeFile of removals) removeFile(); };
}

async function planRemoval(source: PageFileSource, relPath: string, slugs: readonly string[]): Promise<() => void> {
  const file = join(source.dir, relPath);
  const stays = (why: string) => () => source.log(`[${source.tag}] the page of ${relPath} left the brain. Its file ${file} stays: ${why}. Delete it yourself once you no longer need it.`);
  let bytes: Buffer;
  try {
    const at = lstatSync(file);
    if (!isWriteTargetContained(file, source.dir)) return stays('it is outside the folder of this source');
    if (!at.isFile()) return stays('it is not a normal file');
    bytes = readFileSync(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? () => {} : stays(`it could not be read (${code})`);
  }
  let ours = false;
  for (const slug of slugs) ours ||= await onlyStoredText(source, slug, file, bytes);
  if (!ours) return stays('it holds text that did not come from the sync');
  const compared = digest(bytes);
  return () => {
    try {
      if (digest(readFileSync(file)) !== compared) return stays('it changed during the sync')();
      rmSync(file);
    } catch (error) {
      stays(`it could not be deleted (${(error as NodeJS.ErrnoException).code})`)();
    }
  };
}

/** An item came back, or is new, and a file of the user's is at its path: the sync leaves the file and says what to do. */
export const fileWithoutPage = (slug: string, file: string, sourceId: string) => new OperationError('file_database_drift',
  `${slug}: the brain has no such page, but its file ${file} is already there and holds text that did not come from the sync. The page was not created. Move or delete the file, then run gbrain sync --source ${sourceId}.`,
  'Ask the user what to do with the file; only they know whether they still need it.');
