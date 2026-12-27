/**
 * Which lines a person took out of a page's file, for a managed sync that finds rows of the page missing from it.
 *
 * Git is the record: a line the owner deletes or rewrites in the file goes from the database too, whoever saved it and
 * whoever wrote the page last. But a file can also lack a line because it is behind the database: a save that never
 * reached it, a checkout moved back to before a save, a half-written file. The two are told apart by the file's history
 * since the version the page was last imported from. `removed` holds the lines a commit in that range took out of the file, where the
 * commit is not a merge and not one of gbrain's own (an agent's write keeps its trust rules); on a working-tree import
 * the uncommitted edit counts too. `behind`: the page was
 * written since that import and the file shows nothing of it, so a missing line that no commit took out may be a save
 * the file never got; it stays, and a proposal tells the owner.
 *
 * Null when Git can't answer (no repository, no import record, a rewritten history, a history or a file too large to
 * read). The import then keeps the trust rules it has without evidence (trust/fence-guard.ts).
 */
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { hardenedGitStream, HISTORY_LOG_OPTIONS, NulRecordSplitter } from '../hardened-git.ts';
import { parseMarkdown, type ParseOpts } from '../markdown.ts';
import type { Notice } from '../agent-output.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ParsedPage } from '../import-file.ts';
import { fileLines, type FileLines } from './canonical-projections.ts';
import { ADOPTED_TRAILER_KEY } from './effect-model.ts';
import { readTreeBlobs, SYNC_READ_BOUND } from './sync-blobs.ts';
import { readBlobs } from './sync-git-stream.ts';
import { readSyncImportProvenance } from './sync-holds.ts';

export interface FileEdit { removed: FileLines; behind: boolean }

/** Commits to the path read since the last import, and versions of the file compared, before the read gives up. */
const COMMITS_MAX = 200;
/** Past this many paths the range is read whole and its records filtered. */
const PATHSPECS_MAX = 200;
const LOG_TIMEOUT_MS = 60_000;
const OWN_SUBJECT = /^gbrain: /;

interface Change { commit: string; path: string; old: string | null; new: string | null }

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
  if (!record || !imported.size) return null;
  const prefix = relative(realpathSync(input.gitRoot), realpathSync(input.root)).split(sep).join('/');
  const gitPath = (path: string) => prefix ? `${prefix}/${path}` : path;
  const paths = [...new Set([input.path, ...(input.renamedFrom ? [input.renamedFrom] : [])].map(gitPath))];
  try {
    const found = await changesSinceImport(input, paths, imported);
    if (!found) return null;
    const hand = await handCommits(input.gitRoot, found.changes, paths);
    const tree = readTreeBlobs(input.gitRoot, input.target, paths);
    const committed = tree.get(gitPath(input.path))?.oid ?? null;
    const oids = [...new Set([found.imported, ...(input.working ? [committed] : []), ...found.changes.filter(c => hand.has(c.commit)).flatMap(c => [c.old, c.new])]
      .filter((oid): oid is string => !!oid))];
    const texts = await blobTexts(input.gitRoot, oids);
    if (!texts) return null;
    const parsed = new Map<string, FileLines>();
    const linesOf = (oid: string | null) => {
      if (!oid) return emptyLines();
      const known = parsed.get(oid) ?? readLines(texts.get(oid)!, input);
      parsed.set(oid, known);
      return known;
    };
    const removed = emptyLines();
    const byCommit = Map.groupBy(found.changes.filter(c => hand.has(c.commit)), change => change.commit);
    for (const changes of byCommit.values()) addRemoved(removed, changes.map(c => linesOf(c.old)), changes.map(c => linesOf(c.new)));
    // A segmented page is not read whole (`halfWritten`): of its uncommitted file, a mere beginning of the committed one is taken as still being written.
    const cut = input.working && !!committed && bodyUnread(input.base.page) && beginningOf(input.content, texts.get(committed)!);
    if (input.working && committed && !cut) addRemoved(removed, [linesOf(committed)], [readLines(input.content, input)]);
    return { removed, behind: cut || (record.revision !== input.base.revision && !showsLastWrite(input, texts.get(found.imported)!)) };
  } catch (error) { // silent-read-ok: null is the typed "Git can't answer", and the import then keeps its trust rules
    rethrowCapabilityRefusal(error);
    return null;
  }
}

const beginningOf = (text: string, whole: string) => text.trimEnd().length < whole.trimEnd().length && whole.startsWith(text.trimEnd());

const emptyLines = (): FileLines => ({ facts: new Set(), takes: new Set(), timeline: new Set(), tags: new Set() });

function readLines(text: string, input: Pick<FileEditInput, 'slug' | 'sourceId' | 'activePack'>): FileLines {
  return fileLines(parseMarkdown(text, `${input.slug}.md`, { activePack: input.activePack }), input.slug, input.sourceId);
}

function addRemoved(into: FileLines, before: FileLines[], after: FileLines[]): void {
  for (const kind of ['facts', 'takes', 'timeline', 'tags'] as const) {
    for (const lines of before) for (const line of lines[kind]) if (!after.some(next => next[kind].has(line))) into[kind].add(line);
  }
}

const bodyLines = (body: { compiled_truth: string; timeline?: string | null }) => `${body.compiled_truth}\n${body.timeline ?? ''}`.split('\n').map(line => line.trim()).filter(Boolean);

/** The lines a person changed in a file whose committed version is the page itself: what the page had and the edited file has not. */
export function editOverPage(base: PageSnapshot, edited: ParsedPage, sourceId: string): FileEdit | null {
  if (bodyUnread(base.page)) return null;
  const removed = emptyLines(), { page } = base;
  addRemoved(removed, [fileLines({ ...page, timeline: page.timeline ?? '', tags: base.tags } as ParsedPage, page.slug, sourceId)], [fileLines(edited, page.slug, sourceId)]);
  return { removed, behind: false };
}

/**
 * Whether an uncommitted file holds only the beginning of its page, as one that is still being written does: cut inside a
 * line, or at a line's end while the page holds a write no import has read back from the file.
 */
export async function halfWritten(engine: BrainEngine, input: { sourceId: string; incarnation: string; base: PageSnapshot; body: { compiled_truth: string; timeline?: string | null } }): Promise<boolean> {
  const { base } = input;
  if (bodyUnread(base.page)) return false;
  const whole = bodyLines(base.page), part = bodyLines(input.body), last = part.length - 1;
  if (part.length > whole.length || part.some((line, i) => i < last && line !== whole[i]) || (last >= 0 && !whole[last]!.startsWith(part[last]!))) return false;
  if (last >= 0 && part[last] !== whole[last]) return true;
  return part.length < whole.length && (await readSyncImportProvenance(engine, input.sourceId, input.incarnation, Number(base.page.id)))?.revision !== base.revision;
}

/**
 * Of `asks` (Git paths whose committed file is again the version last imported, with the sha256 of the bytes the page's last
 * write published), those a person brought back there: a commit of theirs in `from..target` replaced those bytes. Any other
 * such file lost the write without a commit saying so, and the database stays ahead of it.
 */
export async function revertedByHand(gitRoot: string, from: string, target: string, asks: ReadonlyMap<string, string>): Promise<Set<string>> {
  const reverted = new Set<string>();
  try {
    const paths = [...asks.keys()], changes = (await pathChanges(gitRoot, `${from}..${target}`, paths) ?? []).filter(change => change.old);
    const hand = await handCommits(gitRoot, changes, paths), made = changes.filter(change => hand.has(change.commit));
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

/** Whether the file shows anything the page's writes since the import brought. */
function showsLastWrite(input: FileEditInput, importedText: string): boolean {
  const { page } = input.base;
  const split = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);
  const before = new Set(split(importedText)), now = split(input.content);
  const marker = page.frontmatter.trust_tier;
  if (marker !== undefined && !split(importedText).some(line => line.startsWith('trust_tier:')) && now.some(line => line.startsWith('trust_tier:'))) return true;
  if (bodyUnread(page)) return false;
  const brought = new Set(split(`${page.compiled_truth}\n${page.timeline ?? ''}`).filter(line => !before.has(line)));
  return brought.size === 0 || now.some(line => brought.has(line));
}

/**
 * The commits that changed `paths` since the version the page was imported from, newest first, and that version. The
 * range the pass covers is enough when its start holds the imported version; otherwise the path's history is read back to it.
 */
async function changesSinceImport(input: FileEditInput, paths: string[], imported: ReadonlySet<string>): Promise<{ changes: Change[]; imported: string } | null> {
  const start = input.from ? [...readTreeBlobs(input.gitRoot, input.from, paths).values()].find(blob => imported.has(blob.oid))?.oid : undefined;
  if (start) {
    if (input.from === input.target) return { changes: [], imported: start };
    const changes = await pathChanges(input.gitRoot, `${input.from}..${input.target}`, paths);
    return changes && changes.length <= COMMITS_MAX ? { changes, imported: start } : null;
  }
  const changes = await pathChanges(input.gitRoot, input.target, paths);
  if (!changes) return null;
  const at = changes.findIndex((change, i) => i > 0 && change.new !== null && imported.has(change.new));
  return at > 0 && at <= COMMITS_MAX ? { changes: changes.slice(0, at), imported: changes[at]!.new! } : null;
}

async function pathChanges(gitRoot: string, revisions: string, paths: readonly string[]): Promise<Change[] | null> {
  if (paths.some(path => /[\r\n\0]/.test(path))) return null;
  const changes: Change[] = [], wanted = new Set(paths), splitter = new NulRecordSplitter();
  let commit = '', raw: string | null = null;
  const result = await hardenedGitStream(gitRoot, ['log', ...HISTORY_LOG_OPTIONS, '--end-of-options', revisions, ...(paths.length > PATHSPECS_MAX ? [] : ['--', ...paths.map(path => `:(literal)${path}`)])], {
    timeoutMs: LOG_TIMEOUT_MS, onChunk: chunk => {
      for (const record of splitter.push(chunk)) {
        if (raw !== null) {
          const [oldMode = '', newMode = '', old = '', next = ''] = raw.slice(1).split(' ');
          raw = null;
          const file = (mode: string) => mode === '100644' || mode === '100755';
          const path = record.toString('utf8');
          if (wanted.has(path)) changes.push({ commit, path, old: file(oldMode) ? old : null, new: file(newMode) ? next : null });
          continue;
        }
        const token = record.toString('utf8').replace(/^\n+/, '');
        if (token.startsWith('\x1e')) commit = token.slice(1).split('\x1f')[0]!;
        else if (token.startsWith(':')) raw = token;
      }
    } });
  return result.ok && splitter.atRecordBoundary ? changes : null;
}

/** Of the commits of `changes`, those a person made: one parent at most, and not gbrain's own unless it only committed a person's edit. */
async function handCommits(gitRoot: string, changes: readonly Change[], paths: readonly string[]): Promise<Set<string>> {
  const oids = [...new Set(changes.map(change => change.commit))], hand = new Set<string>();
  if (!oids.length) return hand;
  const pieces: Buffer[] = [];
  const result = await hardenedGitStream(gitRoot, ['cat-file', '--batch'], { stdin: `${oids.join('\n')}\n`, timeoutMs: LOG_TIMEOUT_MS, maxBytes: 32 * 1024 ** 2, onChunk: piece => { pieces.push(piece); } });
  if (!result.ok) throw new Error('the commits could not be read');
  const all = Buffer.concat(pieces);
  for (let at = 0; at < all.length;) {
    const end = all.indexOf(10, at), [oid = '', type = '', size = ''] = all.subarray(at, end).toString('utf8').split(' ');
    if (type !== 'commit') throw new Error('the commits could not be read');
    const text = all.subarray(end + 1, end + 1 + Number(size)).toString('utf8'), split = text.indexOf('\n\n');
    at = end + 2 + Number(size);
    if ((text.slice(0, split).match(/^parent /gm) ?? []).length > 1) continue;
    const message = text.slice(split + 2);
    if (!OWN_SUBJECT.test(message) || paths.some(path => message.includes(`${ADOPTED_TRAILER_KEY}: ${path}: `))) hand.add(oid);
  }
  return hand;
}

async function blobTexts(gitRoot: string, oids: string[]): Promise<Map<string, string> | null> {
  const bytes = await readBlobs(gitRoot, oids, SYNC_READ_BOUND);
  return oids.every(oid => bytes.has(oid)) ? new Map([...bytes].map(([oid, content]) => [oid, content.toString('utf8')])) : null;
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
