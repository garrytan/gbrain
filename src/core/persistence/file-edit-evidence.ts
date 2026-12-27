/**
 * Which lines a person took out of a page's file, for a managed sync that finds rows of the page missing from it.
 *
 * Git is the record: a line the owner deletes or rewrites in the file goes from the database too, whoever saved it and
 * whoever wrote the page last. But a file can also lack a line because it is behind the database: a save that never
 * reached it, a checkout moved back to before a save, a half-written file. The file's history since the version the page
 * was last imported from tells them apart, line by line. `removed`: the newest commit that took the line out is a
 * person's (on a working-tree import, the uncommitted edit). `own`: it is one of gbrain's (an agent's write on another
 * computer), and the trust rules decide as they do for any agent write. A line in neither stays, and a proposal tells the
 * owner: no commit took it out, only a merge did, or Git can't answer (null: no import record, a history or a file too
 * large to read, a failed read).
 */
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { hardenedGitStream, HISTORY_LOG_MESSAGE_OPTIONS, NulRecordSplitter } from '../hardened-git.ts';
import { parseMarkdown, type ParseOpts } from '../markdown.ts';
import type { Notice } from '../agent-output.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ParsedPage } from '../import-file.ts';
import { emptyLines, fileLines, type FileLines } from './canonical-projections.ts';
import { ADOPTED_TRAILER_KEY } from './effect-model.ts';
import { readTreeBlobs, SYNC_READ_BOUND } from './sync-blobs.ts';
import { readBlobs } from './sync-git-stream.ts';
import { readSyncImportProvenance } from './sync-holds.ts';

export interface FileEdit { removed: FileLines; own: FileLines }

/** Commits to the path read since the last import, and versions of the file compared, before the read gives up. */
const COMMITS_MAX = 200;
/** File changes kept of the range a pass covers; of a longer one each page reads its own part. */
const RANGE_CHANGES_MAX = 100_000;
/** Changed files whose versions one `cat-file --batch` reads together, and the bytes it keeps. */
const BLOCK_FILES = 64, BLOCK_BYTES = 16 * 1024 ** 2;
const LOG_TIMEOUT_MS = 60_000;
const OWN_SUBJECT = /^gbrain: /;

interface Change { commit: string; path: string; old: string | null; new: string | null }
/** Changes per path, newest first, and the commits that made them; `own`: the message of one gbrain made. */
interface History { changes: Map<string, Change[]>; commits: Map<string, { merge: boolean; own: string | null }>; blocks: Map<number, Promise<Map<string, Buffer>>> }

export interface FileEditInput {
  sourceId: string; incarnation: string; root: string; gitRoot: string; slug: string;
  /** The file's path under `root`, and the path it was renamed from in this pass. */
  path: string; renamedFrom?: string;
  from: string | null; target: string;
  /** The bytes this sync imports. */
  content: string;
  working: boolean;
  base: PageSnapshot;
  activePack?: ParseOpts['activePack'];
}

export async function readFileEdit(engine: BrainEngine, input: FileEditInput): Promise<FileEdit | null> {
  const record = await readSyncImportProvenance(engine, input.sourceId, input.incarnation, Number(input.base.page.id));
  const imported = new Set([record?.disk_blob_oid, record?.blob_oid].filter((oid): oid is string => !!oid));
  const prefix = relative(realpathSync(input.gitRoot), realpathSync(input.root)).split(sep).join('/');
  const gitPath = (path: string) => prefix ? `${prefix}/${path}` : path;
  const paths = [...new Set([input.path, ...(input.renamedFrom ? [input.renamedFrom] : [])].map(gitPath))];
  try {
    const since = await changesSinceImport(input, paths, imported);
    if (!since) return null;
    const { history, changes } = since;
    // A merge is left out: the commits it brings speak for themselves. A commit that leaves none of the paths moved the file away or deleted it: it says nothing about single lines.
    const commits = [...Map.groupBy(changes, change => change.commit)].filter(([commit, of]) => !history.commits.get(commit)!.merge && of.some(change => change.new));
    const committed = input.working ? readTreeBlobs(input.gitRoot, input.target, paths).get(gitPath(input.path))?.oid ?? null : null;
    const texts = await blobTexts(input.gitRoot, history, paths, [committed, ...commits.flatMap(([, of]) => of.flatMap(change => [change.old, change.new]))]);
    if (!texts) return null;
    const parsed = new Map<string, FileLines>();
    const linesOf = (oid: string | null) => {
      if (!oid) return emptyLines();
      const known = parsed.get(oid) ?? readLines(texts.get(oid)!, input);
      parsed.set(oid, known);
      return known;
    };
    const edit: FileEdit = { removed: emptyLines(), own: emptyLines() };
    // A segmented page is not read whole (`halfWritten`): of its uncommitted file, a mere beginning of the committed one is taken as still being written.
    if (committed && !(bodyUnread(input.base.page) && beginningOf(input.content, texts.get(committed)!))) addRemoved(edit, 'removed', [linesOf(committed)], [readLines(input.content, input)]);
    for (const [commit, of] of commits) addRemoved(edit, byPerson(history, commit, paths) ? 'removed' : 'own', of.map(change => linesOf(change.old)), of.map(change => linesOf(change.new)));
    return edit;
  } catch (error) { // silent-read-ok: null is the typed "Git can't answer", and every line the file lacks then stays
    rethrowCapabilityRefusal(error);
    return null;
  }
}

const beginningOf = (text: string, whole: string) => {
  const [part, all] = [text, whole].map(side => side.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trimEnd()) as [string, string];
  return part.length < all.length && all.startsWith(part);
};

function readLines(text: string, input: Pick<FileEditInput, 'slug' | 'sourceId' | 'activePack'>): FileLines {
  return fileLines(parseMarkdown(text, `${input.slug}.md`, { activePack: input.activePack }), input.slug, input.sourceId);
}

/** Files under `by` what `after` no longer has of `before`; the newest removal of a line is added first and stands. */
function addRemoved(edit: FileEdit, by: keyof FileEdit, before: FileLines[], after: FileLines[]): void {
  for (const kind of ['facts', 'takes', 'timeline', 'tags'] as const) {
    for (const lines of before) for (const line of lines[kind]) {
      if (!after.some(next => next[kind].has(line)) && !edit.removed[kind].has(line) && !edit.own[kind].has(line)) edit[by][kind].add(line);
    }
  }
}

const bodyLines = (body: { compiled_truth: string; timeline?: string | null }) => `${body.compiled_truth}\n${body.timeline ?? ''}`.split('\n').map(line => line.trim()).filter(Boolean);

/** The lines a person changed in a file whose committed version is the page itself: what the page had and the edited file has not. */
export function editOverPage(base: PageSnapshot, edited: ParsedPage, sourceId: string): FileEdit | null {
  if (bodyUnread(base.page)) return null;
  const edit: FileEdit = { removed: emptyLines(), own: emptyLines() }, { page } = base;
  addRemoved(edit, 'removed', [fileLines({ ...page, timeline: page.timeline ?? '', tags: base.tags } as ParsedPage, page.slug, sourceId)], [fileLines(edited, page.slug, sourceId)]);
  return edit;
}

/**
 * Whether an uncommitted file holds only the beginning of its page, as one that is still being written does. The owner may
 * also have deleted the end of his note, which the file alone can't tell: a commit does. A page whose body is not read
 * answers no here, and `readFileEdit` compares the file with its committed version.
 */
export function halfWritten(page: PageSnapshot['page'], body: { compiled_truth: string; timeline?: string | null }): boolean {
  if (bodyUnread(page)) return false;
  const whole = bodyLines(page), part = bodyLines(body), last = part.length - 1;
  if (part.length > whole.length || part.some((line, i) => i < last && line !== whole[i]) || (last >= 0 && !whole[last]!.startsWith(part[last]!))) return false;
  return part.length < whole.length || (last >= 0 && part[last] !== whole[last]);
}

/**
 * Of `asks` (Git paths whose committed file is again the version last imported, with the sha256 of the bytes the page's last
 * write published), those a person brought back there: a commit of theirs in `from..target` replaced those bytes. Any other
 * such file lost the write without a commit saying so, and the database stays ahead of it.
 */
export async function revertedByHand(gitRoot: string, from: string, target: string, asks: ReadonlyMap<string, string>): Promise<Set<string>> {
  const reverted = new Set<string>();
  try {
    const history = await rangeHistory(gitRoot, from, target);
    const made = history ? [...asks.keys()].flatMap(path => history.changes.get(path) ?? []).filter(change => change.old && !history.commits.get(change.commit)!.merge && byPerson(history, change.commit, [change.path])) : [];
    const blobs = await readBlobs(gitRoot, [...new Set(made.map(change => change.old!))], SYNC_READ_BOUND);
    for (const change of made) {
      const bytes = blobs.get(change.old!);
      if (bytes && createHash('sha256').update(bytes).digest('hex') === asks.get(change.path)) reverted.add(change.path);
    }
  } catch (error) { // silent-read-ok: without an answer the database stays ahead of the file, which sync status and doctor report
    rethrowCapabilityRefusal(error);
    return new Set();
  }
  return reverted;
}

/**
 * The commits that changed `paths` since the page was imported, newest first. The range the pass covers holds them when its
 * start has the imported version (or none is known); otherwise the path's history is read back to that version.
 */
async function changesSinceImport(input: FileEditInput, paths: string[], imported: ReadonlySet<string>): Promise<{ history: History; changes: Change[] } | null> {
  const { gitRoot, from, target } = input;
  const of = (history: History) => {
    const [first = [], ...rest] = paths.map(path => history.changes.get(path) ?? []);
    if (rest.every(changes => !changes.length)) return first;
    const at = new Map([...history.commits.keys()].map((commit, index) => [commit, index]));
    return [...first, ...rest.flat()].sort((a, b) => at.get(a.commit)! - at.get(b.commit)!);
  };
  if (from) {
    const history = await rangeHistory(gitRoot, from, target) ?? await readHistory(gitRoot, `${from}..${target}`, paths);
    const changes = history && of(history);
    if (!changes) return null;
    if (!imported.size || changes.some(change => change.old && imported.has(change.old)) || [...readTreeBlobs(gitRoot, from, paths).values()].some(blob => imported.has(blob.oid))) {
      return changes.length <= COMMITS_MAX ? { history, changes } : null;
    }
  }
  const history = await readHistory(gitRoot, target, paths), changes = history ? of(history) : [];
  const at = changes.findIndex(change => change.new !== null && imported.has(change.new));
  return history && at >= 0 && at <= COMMITS_MAX ? { history, changes: changes.slice(0, at) } : null;
}

/** Every page of a pass asks about the same range, so its history is read once: two full commit ids name the same commits for good. */
let ranged: { key: string; history: Promise<History | null> } | null = null;

function rangeHistory(gitRoot: string, from: string, target: string): Promise<History | null> {
  const key = JSON.stringify([gitRoot, from, target]);
  if (ranged?.key === key) return ranged.history;
  const history = from === target ? Promise.resolve<History>({ changes: new Map(), commits: new Map(), blocks: new Map() }) : readHistory(gitRoot, `${from}..${target}`);
  const mine = ranged = { key, history };
  // A failed read isn't kept: the next page asks again.
  history.catch(() => { if (ranged === mine) ranged = null; });
  return history;
}

/** The changes `revisions` made (to `paths`, or to every file); null when there are too many. */
async function readHistory(gitRoot: string, revisions: string, paths?: readonly string[]): Promise<History | null> {
  if (paths?.some(path => /[\r\n\0]/.test(path))) return null;
  const history: History = { changes: new Map(), commits: new Map(), blocks: new Map() }, splitter = new NulRecordSplitter(), stop = new AbortController();
  let commit = '', made = { merge: false, own: null as string | null }, raw: string | null = null, kept = 0;
  const result = await hardenedGitStream(gitRoot, ['log', ...HISTORY_LOG_MESSAGE_OPTIONS, '--end-of-options', revisions, ...(paths ? ['--', ...paths.map(path => `:(literal)${path}`)] : [])], {
    timeoutMs: LOG_TIMEOUT_MS, signal: stop.signal, onChunk: chunk => {
      for (const record of splitter.push(chunk)) {
        if (raw !== null) {
          const [oldMode = '', newMode = '', old = '', next = ''] = raw.slice(1).split(' ');
          raw = null;
          const file = (mode: string) => mode === '100644' || mode === '100755', path = record.toString('utf8'), known = history.changes.get(path);
          const change = { commit, path, old: file(oldMode) ? old : null, new: file(newMode) ? next : null };
          if (known) known.push(change); else history.changes.set(path, [change]);
          history.commits.set(commit, made);
          if (++kept > RANGE_CHANGES_MAX) stop.abort();
          continue;
        }
        const token = record.toString('utf8').replace(/^\n+/, '');
        if (token.startsWith('\x1e')) {
          const [oid = '', parents = '', ...message] = token.slice(1).split('\x1f'), text = message.join('\x1f');
          commit = oid;
          made = { merge: parents.includes(' '), own: OWN_SUBJECT.test(text) ? text : null };
        } else if (token.startsWith(':')) raw = token;
      }
    } });
  if (kept > RANGE_CHANGES_MAX) return null;
  if (!result.ok || !splitter.atRecordBoundary) throw new Error('the history of the files could not be read');
  return history;
}

/** Whether a person made the commit: one of gbrain's is theirs too where it only committed their edit of one of `paths`. */
function byPerson(history: History, commit: string, paths: readonly string[]): boolean {
  const { own } = history.commits.get(commit)!;
  return own === null || paths.some(path => own.includes(`${ADOPTED_TRAILER_KEY}: ${path}: `));
}

/** The texts of `asked` by blob id. The versions of neighbouring changed files are read along, so a pass over many edited notes needs few Git processes. */
async function blobTexts(gitRoot: string, history: History, paths: string[], asked: Array<string | null>): Promise<Map<string, string> | null> {
  const oids = [...new Set(asked.filter((oid): oid is string => !!oid))], files = [...history.changes.keys()];
  if (!oids.length) return new Map();
  const block = Math.floor(Math.max(0, ...paths.map(path => files.indexOf(path))) / BLOCK_FILES);
  const near = () => files.slice(block * BLOCK_FILES, (block + 1) * BLOCK_FILES).filter(path => path.endsWith('.md')).flatMap(path => history.changes.get(path)!.slice(0, 4).flatMap(change => [change.old, change.new])).filter((oid): oid is string => !!oid);
  if (!history.blocks.has(block)) {
    const read = readBlobs(gitRoot, [...new Set([...oids, ...near()])], SYNC_READ_BOUND, BLOCK_BYTES);
    history.blocks.clear();
    history.blocks.set(block, read);
    read.catch(() => history.blocks.delete(block));
  }
  const bytes = new Map(await history.blocks.get(block)!), missing = oids.filter(oid => !bytes.has(oid));
  for (const [oid, content] of await readBlobs(gitRoot, missing, SYNC_READ_BOUND)) bytes.set(oid, content);
  return oids.every(oid => bytes.has(oid)) ? new Map(oids.map(oid => [oid, bytes.get(oid)!.toString('utf8')])) : null;
}

/** The notice of a sync that kept lines its files lack: the pages, and where the owner decides about them. */
export async function keptLinesNotice(engine: BrainEngine, sourceId: string, since: string): Promise<Notice | null> {
  try {
    const rows = await engine.executeRaw<{ slug: string; lines: number }>(`SELECT before_state->>'slug' AS slug, count(*)::int AS lines FROM trust_proposals
      WHERE source_id=$1 AND status='pending' AND action='forget' AND before_state->>'from_file'='true' AND created_at >= $2::timestamptz GROUP BY 1 ORDER BY 1`, [sourceId, since]);
    if (!rows.length) return null;
    const total = rows.reduce((sum, row) => sum + Number(row.lines), 0), named = rows.slice(0, 5).map(row => row.slug).join(', ') + (rows.length > 5 ? `, and ${rows.length - 5} more` : '');
    return { code: 'file_lines_kept', kind: 'info',
      why: `Sync kept ${total} saved line${total === 1 ? '' : 's'} of ${named} that the file no longer has: Git doesn't show a person deleting ${total === 1 ? 'it' : 'them'}, so the file may only be older than the save.`,
      fix: { argv: ['gbrain', 'trust', 'review', '--source', sourceId], consent: [], actor: 'user', requires_exclusive: false, why: 'Lists the kept lines, each with the command that removes it and the one that keeps it; read-only.' } };
  } catch (error) { // silent-read-ok: the notice only names what `gbrain trust review` lists anyway
    rethrowCapabilityRefusal(error);
    return null;
  }
}
