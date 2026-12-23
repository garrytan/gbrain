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
import { firstTextWrite, replaceableFile } from '../facts/file-body-guard.ts';
import { parseMarkdown, parseMarkdownHead, serializeMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { OperationError } from '../ops/contract.ts';
import { HASH_EPHEMERAL_FRONTMATTER_KEYS } from '../utils.ts';
import { withStoredFactsFence } from './fence-carry.ts';

export interface PageFileSource { engine: BrainEngine; sourceId: string; dir: string; tag: string; log: (line: string) => void }

/**
 * Whether the frontmatter is as a connector or gbrain writes it: it opens the file with a bare `---`, it has no
 * `# comment`, and it names no other page as its `slug`. The parser takes other openings too and drops the other two, so
 * no comparison with a stored page would show them. A `#` inside a quoted value is no comment, and neither is one in a
 * block that is exactly what gbrain's own serializer makes of its values.
 *
 * The comparison also drops a `tags` item that is no plain value, and it skips the fields gbrain stamps (`captured_at`,
 * ...). Those may differ from the stored page only by another stamp, which has no spaces, never by words.
 */
function plainFrontmatter(text: string, slug: string, stored: Record<string, unknown>): boolean {
  const head = /^---\r?\n([^]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text)?.[1];
  if (head === undefined) return false;
  const { type, title, tags, ...rest } = parseMarkdownHead(text).frontmatter;
  if (rest.slug !== undefined && rest.slug !== slug) return false;
  const isObject = (value: unknown) => typeof value === 'object' && value !== null && !(value instanceof Date);
  if (Array.isArray(tags) ? tags.some(isObject) : isObject(tags)) return false;
  if (HASH_EPHEMERAL_FRONTMATTER_KEYS.some(key => (isObject(rest[key]) || typeof rest[key] === 'string' && /\s/.test(rest[key]))
    && JSON.stringify(rest[key]) !== JSON.stringify(stored[key]))) return false;
  const value = /((?:^|:|-|\[|,)\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=\s*(?:$|[\],:]|\s#))/g;
  if (!head.split(/\r?\n/).some(line => /(?:^|\s)#/.test(line.replace(value, '$1""')))) return true;
  return serializeMarkdown(rest, '', '', { type: String(type), title: String(title), tags: Array.isArray(tags) ? tags.map(String) : [] }).startsWith(`---\n${head}\n---\n`);
}

const FOREIGN = 'it holds text that did not come from the sync';

/** Null when the file holds nothing but what the sync or gbrain stored; otherwise why it stays. */
async function reasonToKeep(source: PageFileSource, slug: string, file: string, bytes: Buffer): Promise<string | null> {
  const { engine, sourceId } = source;
  const text = bytes.toString('utf8');
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot) return 'the brain has no page left to compare it with';
  try {
    parseMarkdown(text, `${slug}.md`);
    if (!plainFrontmatter(text, slug, snapshot.page.frontmatter ?? {})) return FOREIGN;
  } catch { return FOREIGN; }
  const before = await firstTextWrite(engine, sourceId, slug);
  const kept = before === null ? FOREIGN : 'someone changed the text of the page with gbrain, and the file may hold their words';
  if (isSegmentedPage(snapshot.page)) {
    if (before !== null) return kept;
    const { segmentedFileMatches } = await import('../persistence/page-prepare.ts');
    return await segmentedFileMatches(engine, slug, bytes, snapshot, async () => `${slug}.md`) ? null : kept;
  }
  const check = await replaceableFile(engine, sourceId, slug, file, withStoredFactsFence, { leaving: { textWrite: before } });
  return check.ok && check.expectedFileBytes === text ? null : kept;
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
  const reasons: Array<string | null> = [];
  for (const slug of slugs) reasons.push(await reasonToKeep(source, slug, file, bytes));
  if (!reasons.includes(null)) return stays(reasons[0] ?? FOREIGN);
  const compared = digest(bytes);
  return () => {
    try {
      if (digest(readFileSync(file)) !== compared) return stays('it changed during the sync')();
      rmSync(file);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT') stays(`it could not be deleted (${code})`)();
    }
  };
}

/** An item came back, or is new, and a file of the user's is at its path: the sync leaves the file and says what to do. */
export const fileWithoutPage = (slug: string, file: string, sourceId: string) => new OperationError('file_database_drift',
  `${slug}: the brain has no such page, but its file ${file} is already there, and it may hold text of the user's own. The page was not created. Move or delete the file, then run gbrain sync --source ${sourceId}.`,
  'Ask the user what to do with the file; only they know whether they still need it.');
