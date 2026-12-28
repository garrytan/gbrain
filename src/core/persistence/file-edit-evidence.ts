/**
 * Which lines a person took out of a page's file, for a managed sync that finds rows of the page missing from it.
 *
 * Git is the record: a line the owner deletes or rewrites in the file goes from the database too, whoever saved it and
 * whoever wrote the page last. But a file can also lack a line because it is behind the database: a save that never
 * reached it, a checkout moved back to before a save, a half-written file. The file's history since the version the page
 * was last imported from tells them apart, line by line, and the newest commit that changed the line decides. `removed`:
 * a person's commit took it out (on a working-tree import, the uncommitted edit) and the page still had it from there: it
 * was in the version last imported, or gbrain had committed it since, or had left it in the file and the person's commit
 * was made from that (`savedInFile`). `own`: one of gbrain's did (an agent's write on another computer), and the trust rules decide as they do for any agent write.
 * `unclear`, and a line in none of them, stays, and a proposal tells the owner: a commit put it in and none took it out
 * after that, only a merge did, or Git can't answer (null: no import record, a history or a file too large to read, a
 * failed read).
 */
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { hardenedGitStream, HISTORY_LOG_MESSAGE_OPTIONS, NulRecordSplitter } from '../hardened-git.ts';
import { parseMarkdown, serializePageToMarkdown, type ParseOpts } from '../markdown.ts';
import type { Notice } from '../agent-output.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ParsedPage } from '../import-file.ts';
import { emptyLines, fileLines, type FileLines } from './canonical-projections.ts';
import { ADOPTED_TRAILER_KEY } from './effect-model.ts';
import { readTreeBlobs, SYNC_READ_BOUND } from './sync-blobs.ts';
import { readBlobs } from './sync-git-stream.ts';
import { readSyncImportProvenance, type SyncImportProvenance } from './sync-holds.ts';

export interface FileEdit { removed: FileLines; own: FileLines; unclear: FileLines }
const noEdit = (): FileEdit => ({ removed: emptyLines(), own: emptyLines(), unclear: emptyLines() });

/** Commits to the path read since the last import, and versions of the file compared, before the read gives up. */
const COMMITS_MAX = 200;
/** File changes kept of the range a pass covers; of a longer one each page reads its own part. */
const RANGE_CHANGES_MAX = 100_000;
/** Changed files whose versions one `cat-file --batch` reads together, and the bytes it keeps. */
const BLOCK_FILES = 64, BLOCK_BYTES = 16 * 1024 ** 2;
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const LOG_TIMEOUT_MS = 60_000;
const OWN_SUBJECT = /^gbrain: /;

interface Change { commit: string; path: string; old: string | null; new: string | null }
/** Changes per path, newest first, the commits that made them (`own`: the message of one gbrain made; `time`: in seconds, the earlier of written and committed), and every commit's place, 0 the newest, with its parents; `seen`: what a commit has behind it. `start`: files at the commit the range starts from. `left`: what only the start's side has, after a rewritten history. */
interface History { changes: Map<string, Change[]>; commits: Map<string, { merge: boolean; own: string | null; time: number }>; order: Map<string, { at: number; parents: string[] }>; seen: Map<string, Set<string>>; blocks: Map<number, Promise<Map<string, Buffer>>>; start: Map<string, string | null>; left?: Promise<History | null> }
const noHistory = (): History => ({ changes: new Map(), commits: new Map(), order: new Map(), seen: new Map(), blocks: new Map(), start: new Map() });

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

/** `ends_early`: the uncommitted file stops before the end of its committed version, as one that is still being written does. */
export async function readFileEdit(engine: BrainEngine, input: FileEditInput): Promise<FileEdit | 'ends_early' | null> {
  if (bodyUnread(input.base.page)) return null;
  const record = await readSyncImportProvenance(engine, input.sourceId, input.incarnation, Number(input.base.page.id));
  const imported = new Set([record?.disk_blob_oid, record?.blob_oid].filter((oid): oid is string => !!oid));
  const published = await lastPublished(engine, input);
  const prefix = relative(realpathSync(input.gitRoot), realpathSync(input.root)).split(sep).join('/');
  const gitPath = (path: string) => prefix ? `${prefix}/${path}` : path;
  const path = gitPath(input.path), old = input.renamedFrom ? gitPath(input.renamedFrom) : null, paths = old && old !== path ? [path, old] : [path];
  try {
    const at = input.working ? readTreeBlobs(input.gitRoot, input.target, paths) : new Map<string, never>();
    // A file moved without a commit is still at its older path in Git; what is at the new one there was another file.
    const moving = !!old && at.has(old);
    const since = await changesSinceImport(input, paths, record?.commit ?? null, imported, published);
    const steps = since ? fileSteps(since.history, since.changes, moving ? old : path, old) : [];
    const committed = moving ? at.get(old)!.oid : old && old !== path && !steps.length ? null : at.get(path)?.oid ?? null;
    const texts = await blobTexts(input.gitRoot, since?.history ?? noHistory(), paths, [committed, ...steps.flatMap(step => [step.before, step.after])]);
    if (committed && texts?.has(committed) && endsEarly(input.content, texts.get(committed)!)) return 'ends_early';
    if (!since || !texts) return null;
    const parsed = new Map<string, FileLines>();
    const linesOf = (oid: string | null) => {
      if (!oid) return emptyLines();
      const known = parsed.get(oid) ?? readLines(texts.get(oid)!, input);
      parsed.set(oid, known);
      return known;
    };
    const edit = noEdit(), atImport = await importedText(input, record, texts, steps.length ? steps.at(-1)!.before : committed), saved = savedInFile(input, published);
    const unwritten = record?.revision === input.base.revision, stated = atImport !== null ? readLines(atImport, input) : unwritten ? pageLines(input.base, input.sourceId) : emptyLines();
    const step = (by: 'removed' | 'own', before: string | null, after: string | null, time: number, older: ReadonlyArray<{ before: string | null }>) => {
      const text = after ? texts.get(after)! : input.content, now = after ? linesOf(after) : readLines(text, input);
      const seen = () => new Set([atImport ?? '', ...[before, ...older.map(one => one.before)].map(oid => oid ? texts.get(oid)! : '')].flatMap(textLines));
      const fromSave = by === 'removed' && !!saved && time >= saved.at && atImport !== null && hasNew(textLines(text).filter(line => saved.entries.has(line)), seen);
      const had = emptyLines(), whole = [...(before ? [texts.get(before)!] : []), ...(fromSave ? [saved.whole] : [])];
      for (const version of whole) addLines(had, after ? readLines(version, input) : linesBeforeCut(text, version, input));
      addChange(edit, by, had, now, linesOf(before));
      if (fromSave) addLines(stated, readLines(saved.whole, input));
      if (by === 'own') addLines(stated, now, linesOf(before));
    };
    if (input.working) step('removed', committed, null, Infinity, steps);
    steps.forEach(({ commit, before, after }, i) => step(byPerson(since.history, commit, paths) ? 'removed' : 'own', before, after, since.history.commits.get(commit)!.time, steps.slice(i + 1)));
    for (const kind of KINDS) for (const lines of [edit.removed[kind], edit.own[kind]]) for (const line of lines) if (!stated[kind].has(line)) lines.delete(line);
    // A line the page no longer had went with an agent's write before the file was committed: that commit is no one's answer about it.
    const had = pageLines(input.base, input.sourceId);
    for (const kind of KINDS) for (const line of edit.removed[kind]) if (!had[kind].has(line)) edit.removed[kind].delete(line);
    return edit;
  } catch (error) { // silent-read-ok: null is the typed "Git can't answer", and every line the file lacks then stays
    rethrowCapabilityRefusal(error);
    return null;
  }
}

/**
 * The versions of the page's file each commit replaced, newest first. A merge is left out: the commits it brings speak for
 * themselves. The file's older path counts from the commit that moved it to `path`; without that commit in sight, what
 * `path` held may have been another file, and nothing is known.
 */
function fileSteps(history: History, changes: readonly Change[], path: string, old: string | null): Array<{ commit: string; before: string | null; after: string }> {
  const steps: Array<{ commit: string; before: string | null; after: string }> = [];
  for (const [commit, of] of Map.groupBy(changes, change => change.commit)) {
    const change = of.find(one => one.path === path);
    if (!change?.new || history.commits.get(commit)!.merge) continue;
    const moved = path !== old ? of.find(one => one.path === old && one.old && !one.new) : undefined;
    steps.push({ commit, before: moved?.old ?? change.old, after: change.new });
    if (moved) path = old!;
  }
  return !old || path === old ? steps : [];
}

/**
 * The file as it was last imported: any line the page has beyond it was saved to the page alone, whatever happened to the
 * same line in the file before. `oldest`: the version the first change since then replaced. '' of no file, and null of an
 * uncommitted version, which is in no commit: then the page itself has its lines, unless something wrote to it since.
 */
async function importedText(input: FileEditInput, record: SyncImportProvenance | null, texts: ReadonlyMap<string, string>, oldest: string | null): Promise<string | null> {
  const oid = record?.blob_oid ?? record?.disk_blob_oid ?? oldest;
  if (!oid) return '';
  return texts.get(oid) ?? (await readBlobs(input.gitRoot, [oid], SYNC_READ_BOUND)).get(oid)?.toString('utf8') ?? null;
}

/** A row of a facts or takes table, or a dated line. */
const ENTRY = /^(\|\s*\d+\s*\||-\s+\*\*\d{4}-)/;

/**
 * The page as gbrain's last write left it in the file, when it did: `whole`, its `entries`, and when. A person's commit
 * after that with an entry no version before had was made from it, so what else of it the commit lacks they took out,
 * though no commit ever held it. Without one the file may have been put back to before the write.
 */
function savedInFile({ base }: FileEditInput, published: Published | null): { whole: string; entries: ReadonlySet<string>; at: number } | null {
  const whole = published && serializePageToMarkdown(base.page, base.tags);
  return whole && sha256(whole) === published.hash ? { whole, entries: new Set(textLines(whole).filter(line => ENTRY.test(line))), at: published.at } : null;
}

function hasNew(lines: readonly string[], seen: () => ReadonlySet<string>): boolean {
  if (!lines.length) return false;
  const known = seen();
  return lines.some(line => !known.has(line));
}

const KINDS = ['facts', 'takes', 'timeline', 'tags'] as const;
const textLines = (text: string) => text.replace(/^\uFEFF/, '').split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);

/** Whether `text` lacks the last line of `whole` and stops at or inside an earlier one, or inside any line. */
function endsEarly(text: string, whole: string): boolean {
  const part = textLines(text), all = textLines(whole), end = all.at(-1), last = part.at(-1) ?? '';
  const count = (lines: string[]) => lines.filter(line => line === end).length;
  return end !== undefined && count(part) < count(all) && (all.some(line => line.startsWith(last)) || /\n\s*$/.test(whole) && !/\n\s*$/.test(text));
}

/** The lines of `whole` up to the last one an uncommitted `text` still has: what stands after it may be cut off rather than deleted, which only a commit tells. */
function linesBeforeCut(text: string, whole: string, input: Parameters<typeof readLines>[1]): FileLines {
  const left = new Map<string, number>(), all = whole.split(/\r\n?|\n/), before = readLines(whole, input);
  for (const line of textLines(text)) left.set(line, (left.get(line) ?? 0) + 1);
  let shared = -1;
  // A line of signs alone (the end of a code block, a rule) can be another one.
  const says = (line: string) => /[\p{L}\p{N}]/u.test(line);
  all.forEach((line, i) => { const n = left.get(line.trim()) ?? 0; if (n > 0 && says(line)) { left.set(line.trim(), n - 1); shared = i; } });
  if (!all.slice(shared + 1).some(says)) return before;
  const start = readLines(all.slice(0, shared + 1).join('\n'), input);
  for (const kind of KINDS) for (const line of before[kind]) if (!start[kind].has(line)) before[kind].delete(line);
  return before;
}

function readLines(text: string, input: Pick<FileEditInput, 'slug' | 'sourceId' | 'activePack'>): FileLines {
  return fileLines(parseMarkdown(text, `${input.slug}.md`, { activePack: input.activePack }), input.slug, input.sourceId);
}

function addLines(to: FileLines, from: FileLines, except = emptyLines()): void {
  for (const kind of KINDS) for (const line of from[kind]) if (!except[kind].has(line)) to[kind].add(line);
}

/** Files under `by` what the change took out, and as unclear what it put in; called newest change first, so the newest that touched a line stands. `had`: what it was made from, when that is more than the version it replaced. */
function addChange(edit: FileEdit, by: 'removed' | 'own', had: FileLines, after: FileLines, before = had): void {
  for (const kind of KINDS) {
    const known = (line: string) => edit.removed[kind].has(line) || edit.own[kind].has(line) || edit.unclear[kind].has(line);
    for (const line of had[kind]) if (!after[kind].has(line) && !known(line)) edit[by][kind].add(line);
    for (const line of after[kind]) if (!before[kind].has(line) && !known(line)) edit.unclear[kind].add(line);
  }
}

const pageLines = ({ page, tags }: PageSnapshot, sourceId: string) => fileLines({ ...page, timeline: page.timeline ?? '', tags } as ParsedPage, page.slug, sourceId);

const bodyLines = (body: { compiled_truth: string; timeline?: string | null }) => `${body.compiled_truth}\n${body.timeline ?? ''}`.split('\n').map(line => line.trim()).filter(Boolean);

/** The lines a person changed in a file whose committed version is the page itself: what the page had and the edited file has not. */
export function editOverPage(base: PageSnapshot, edited: ParsedPage, sourceId: string): FileEdit | null {
  if (bodyUnread(base.page) || halfWritten(base.page, edited)) return null;
  const edit = noEdit();
  addChange(edit, 'removed', pageLines(base, sourceId), fileLines(edited, base.page.slug, sourceId));
  return edit;
}

/**
 * Whether an uncommitted file holds only the beginning of its page, as one that is still being written does. The owner may
 * also have deleted the end of his note, which the file alone can't tell: a commit does. A page whose body is not read
 * answers no; its rows stay (`readFileEdit`).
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
      if (bytes && sha256(bytes) === asks.get(change.path)) reverted.add(change.path);
    }
  } catch (error) { // silent-read-ok: without an answer the database stays ahead of the file, which sync status and doctor report
    rethrowCapabilityRefusal(error);
    return new Set();
  }
  return reverted;
}

interface Published { hash: string; at: number }
/** The sha256 of the bytes gbrain's own last write left in the file, and the second it was done. */
async function lastPublished(engine: BrainEngine, { sourceId, incarnation, path, base }: FileEditInput): Promise<Published | null> {
  const [page] = await engine.executeRaw<{ request_id: string; source_path: string | null; at: string | null }>(`SELECT r.id::text AS request_id, p.source_path, floor(extract(epoch FROM r.completed_at))::text AS at
    FROM pages p JOIN persistence_requests r ON r.id=p.revision_write_request_id WHERE p.id=$1 AND p.knowledge_revision::text=$2`, [base.page.id, base.revision]);
  if (!page?.at) return null;
  const { readRevisionAttestations } = await import('./sync-pass.ts');
  const [hit] = await readRevisionAttestations(engine, sourceId, incarnation, [{ pageId: Number(base.page.id), requestId: page.request_id, revision: base.revision, sourcePath: page.source_path ?? path }]);
  return hit?.attested_hash ? { hash: hit.attested_hash, at: Number(page.at) } : null;
}

/**
 * The changes of `paths`, newest first, that the page has not seen: those after `read`, the commit its last import covered.
 * An import recorded without its commit is found by the version it read: the range the pass covers starts at it, or a
 * commit of the range left it, as one of gbrain's, or a later one, can have left the version it `published`. Null: nothing tells them.
 */
async function changesSinceImport(input: FileEditInput, paths: string[], read: string | null, imported: ReadonlySet<string>, published: Published | null): Promise<{ history: History; changes: Change[] } | null> {
  const { gitRoot, from, target } = input;
  if (!from) return null;
  const whole = await rangeHistory(gitRoot, from, target), history = whole ?? await readHistory(gitRoot, `${from}..${target}`, paths);
  if (!history) return null;
  // After a rewritten history the range tells what happened to the file only when the side that was left had not changed it.
  const left = from === target ? history : await (history.left ??= readHistory(gitRoot, `${target}..${from}`));
  if (!left || from !== target && paths.some(path => left.changes.has(path))) return null;
  const place = (change: Change) => history.order.get(change.commit)!.at;
  const changes = paths.flatMap(path => history.changes.get(path) ?? []).sort((a, b) => place(a) - place(b));
  const upTo = (end: number) => end <= COMMITS_MAX ? { history, changes: changes.slice(0, end) } : null;
  if (read && whole && whole.order.has(read)) {
    const seen = seenBy(whole, read), unseen = changes.filter(change => !seen.has(change.commit));
    return unseen.length <= COMMITS_MAX ? { history, changes: unseen } : null;
  }
  if (read === from || startsImported(gitRoot, from, history, paths, imported)) return upTo(changes.length);
  if (read) {
    const since = await readHistory(gitRoot, `${read}..${target}`, paths), gone = since && await readHistory(gitRoot, `${target}..${read}`, paths);
    const own = paths.flatMap(path => since?.changes.get(path) ?? []).sort((a, b) => since!.order.get(a.commit)!.at - since!.order.get(b.commit)!.at);
    return gone && !gone.changes.size && own.length <= COMMITS_MAX ? { history: since, changes: own } : null;
  }
  let known = (change: Change) => change.new !== null && imported.has(change.new);
  if (!imported.size && published) {
    const blobs = await readBlobs(gitRoot, [...new Set(changes.slice(0, COMMITS_MAX).flatMap(change => change.new ?? []))], SYNC_READ_BOUND);
    known = change => { const bytes = change.new && (!byPerson(history, change.commit, paths) || history.commits.get(change.commit)!.time >= published.at) && blobs.get(change.new); return !!bytes && sha256(bytes) === published.hash; };
  }
  const end = changes.findIndex(known);
  return end < 0 ? null : upTo(end);
}

/** `read` and the commits of the range behind it: a side branch merged later is not, whatever its commits' dates. */
function seenBy(history: History, read: string): Set<string> {
  const known = history.seen.get(read);
  if (known) return known;
  const seen = new Set([read]);
  for (const commit of seen) for (const parent of history.order.get(commit)?.parents ?? []) seen.add(parent);
  history.seen.set(read, seen);
  return seen;
}

/** Whether one of `paths` held an imported version at `from`; the neighbouring changed files are listed along with it. */
function startsImported(gitRoot: string, from: string, history: History, paths: string[], imported: ReadonlySet<string>): boolean {
  if (paths.some(path => !history.start.has(path))) {
    const asked = [...new Set([...paths, ...blockOf(history, paths).files])], found = readTreeBlobs(gitRoot, from, asked);
    for (const path of asked) history.start.set(path, found.get(path)?.oid ?? null);
  }
  return paths.some(path => imported.has(history.start.get(path) ?? ''));
}

/** Every page of a pass asks about the same range, so its history is read once: two full commit ids name the same commits for good. */
let ranged: { key: string; history: Promise<History | null> } | null = null;

function rangeHistory(gitRoot: string, from: string, target: string): Promise<History | null> {
  const key = JSON.stringify([gitRoot, from, target]);
  if (ranged?.key === key) return ranged.history;
  const history = from === target ? Promise.resolve(noHistory()) : readHistory(gitRoot, `${from}..${target}`);
  const mine = ranged = { key, history };
  // A failed read isn't kept: the next page asks again.
  history.catch(() => { if (ranged === mine) ranged = null; });
  return history;
}

/** The changes `revisions` made (to `paths`, or to every file); null when there are too many. */
async function readHistory(gitRoot: string, revisions: string, paths?: readonly string[]): Promise<History | null> {
  if (paths?.some(path => /[\r\n\0]/.test(path))) return null;
  const history = noHistory(), splitter = new NulRecordSplitter(), stop = new AbortController();
  let commit = '', made = { merge: false, own: null as string | null, time: 0 }, raw: string | null = null, kept = 0;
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
          const [oid = '', parents = '', times = '', ...message] = token.slice(1).split('\x1f'), text = message.join('\x1f');
          commit = oid;
          history.order.set(oid, { at: history.order.size, parents: parents.split(' ').filter(Boolean) });
          made = { merge: parents.includes(' '), own: OWN_SUBJECT.test(text) ? text : null, time: Math.min(...times.split(' ').map(Number)) };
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

/** The Markdown files changed next to `paths` in the range: a pass over many edited notes reads them together, in few Git processes. */
function blockOf(history: History, paths: string[]): { block: number; files: string[] } {
  const files = [...history.changes.keys()], block = Math.floor(Math.max(0, ...paths.map(path => files.indexOf(path))) / BLOCK_FILES);
  return { block, files: files.slice(block * BLOCK_FILES, (block + 1) * BLOCK_FILES).filter(path => path.endsWith('.md')) };
}

/** The texts of `asked` by blob id, read along with the versions of the block's other files. */
async function blobTexts(gitRoot: string, history: History, paths: string[], asked: Array<string | null>): Promise<Map<string, string> | null> {
  const oids = [...new Set(asked.filter((oid): oid is string => !!oid))];
  if (!oids.length) return new Map();
  const { block, files } = blockOf(history, paths);
  const near = () => files.flatMap(path => history.changes.get(path)!.slice(0, 4).flatMap(change => [change.old, change.new])).filter((oid): oid is string => !!oid);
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
