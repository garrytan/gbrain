/**
 * Sources whose notes are files in a Git repository of their owner's. The Rust engine goes on in that repository: same folder, same branch, and it pushes
 * only what this brain would have pushed. So every page has to have its file there, committed, before the brain moves. This looks at both and says for each
 * page what it and its file are to each other. Nothing is written: whatever has to be committed or decided first is named, and its owner does it.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { readExportPages, readExportWithdrawals } from '../export-snapshot.ts';
import { shellQuote } from '../agent-output.ts';
import { hasWithdrawalsOf, isWithdrawalFile } from '../facts/withdrawal-files.ts';
import { git as runGit } from '../git/git-run.ts';
import { askSync, notedTips, shareNotes } from '../git/upstream-history.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { isHostAbsolutePath } from '../path-confine.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { noteSchemaVersion } from '../migrate-pending.ts';
import { opError } from '../ops/contract.ts';
import { sha256 } from '../persistence/digest.ts';
import { CONTENTION_CODES } from '../persistence/effects.ts';
import { PAGE_REMOVAL_OPERATIONS } from '../persistence/terminal-constants.ts';
import { gitDurabilityPolicy } from '../persistence/git-durability-policy.ts';
import { compareInlineExportFile, readBlobs, readHeadTree, type TreeBlob } from '../persistence/git-gap.ts';
import { sourceMirrorReadOnly } from '../persistence/mirror-read-only.ts';
import { claimWorktree, getWorktreeBinding } from '../persistence/ownership.ts';
import { readGitHoldListing, recordSyncImportProvenances } from '../persistence/sync-holds.ts';
import { foldersOnDisk, loadStorageConfig, slugFolder } from '../storage-config.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { syncContentDirectory } from '../sync-applicability.ts';
import { branchUpstream, gitRead, hasCommit, isAncestor, UPSTREAM_BASELINE_KEY, upstreamInDatabase } from '../sync-upstream-rewrite.ts';
import { isMarkdownFilePath, isNestedSkipMetafile, isSyncMetafile, slugifyPath } from '../sync.ts';
import { scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import { isPrivateSource } from '../access/private-source.ts';
import { VERSION } from '../../version.ts';
import { writeRows } from './bring-close.ts';
import { openPage } from './read-postgres.ts';
import { censusGitGap, type GitGapPage } from '../../commands/sources-git-gap.ts';

/** What counts where a page and its committed file say different things. */
export type Rule = 'page' | 'file';
export type How = 'in_git' | 'beside' | Rule;
/** A repository that its source keeps, as the other side reads it. */
export interface Checkout { source: string; root: string; branch: string; commit: string; push: 'never' | 'usual'; stay_out: string[];
  /** Files of private pages that this brain wrote there without a commit, by their hash. Such a page can be opened later, and its file takes the place of this one. */
  left: Record<string, string>;
  /** Commits that this brain knows the remote to have had. If it doesn't have them any more, somebody took them out there, and nothing may bring them back. */
  remote_had: string[];
  /** Files that Git has and this brain deleted with their pages while it was copied. The Rust engine commits that. */
  gone?: string[] }
/** `waits`: this brain wrote its file while it was copied, and nobody has committed that. */
export interface OwnPage { path: string; how: How; blob?: TreeBlob; waits?: true }
export interface OwnCheckouts {
  checkouts: Checkout[];
  /** By the page's number. One that is private or never had a file is here too. */
  pages: Map<number, OwnPage>;
  /** Files in Git that are no page of this brain, and the pages that Git never had though nobody said that it shouldn't. */
  notPages: string[];
  neverInGit: string[];
  /** Private pages that Git has a file of, from when they weren't. */
  stillInGit: string[];
  /** Pages whose file says something else, and the rule for them. */
  different: string[];
  /** What Git has under this name in the repository of a source. */
  blobAt: (source: string, path: string) => TreeBlob | undefined;
}
interface Problem { what: string; names: string[]; todo: string }

const NAMED = 20;
const git = (root: string, args: string[]) => {
  const said = hardenedGitSync(root, args, { timeoutMs: 30_000, maxBytes: 1 << 16 });
  return said.ok ? said.stdout.toString('utf8').trim() : null;
};
const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/** Every source that has its files in a folder of its own, by its name, with that folder. Refuses a folder that belongs to no source. */
export async function ownFolders(engine: BrainEngine): Promise<Map<string, string>> {
  const own = new Map<string, string>(), made: string[] = [];
  for (const { id, path, google } of await engine.executeRaw<{ id: string; path: string; google: boolean | null }>("SELECT id, local_path AS path, config->>'kind' = 'google' AS google FROM sources WHERE local_path IS NOT NULL AND local_path <> '' ORDER BY id")) {
    // A Google source has only what gbrain itself wrote there, and the way back writes it again.
    const isGoogles = google === true && !existsSync(join(path, '.git')) && (await getWorktreeBinding(engine, id))?.local_path != null;
    if (isGoogles || await syncContentDirectory(engine, { sourceId: id, repoPath: path })) made.push(path); else own.set(id, path);
  }
  const shared = await engine.getConfig('sync.repo_path');
  const same = (a: string, b: string) => { try { return realpathSync(a) === realpathSync(b); } catch { return a === b; } };
  if (shared && ![...own.values(), ...made].some(p => same(p, shared)) && !(await syncContentDirectory(engine, { sourceId: 'default', repoPath: shared }))) {
    throw opError('config_error', `The setting sync.repo_path names ${shared}, which is the folder of no source, so it isn't clear whose files are there.`, `If they are the default source's, run ${shellQuote(['gbrain', 'sources', 'set-path', 'default', shared])}. If nobody uses them any more, run gbrain config unset sync.repo_path. Nothing was changed.`);
  }
  return own;
}

/** A Google source that was only ever synced has no entry for its folder yet, as the first save makes that, and without one it would count as a folder of the owner's. */
export async function claimGoogles(engine: BrainEngine, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const [at] = await engine.executeRaw<{ path: string | null }>('SELECT local_path AS path FROM sources WHERE id = $1', [id]);
    if (at?.path && existsSync(at.path) && !existsSync(join(at.path, '.git')) && !await getWorktreeBinding(engine, id)) await claimWorktree(engine, id, at.path, undefined, undefined, { automatic: true });
  }
}

async function remoteHad(engine: BrainEngine, source: string, root: string): Promise<string[]> {
  const upstream = branchUpstream(root);
  if (!upstream) return [];
  const { baseline, taken } = await upstreamInDatabase(engine, source, upstream);
  const known = [baseline, ...taken, ...askSync(notedTips(upstream), args => runGit(root, args))];
  return [...new Set(known.filter((c): c is string => !!c && hasCommit(root, c)))];
}
/** The way back: what the Rust engine knows the remotes to have had, for whatever publishes or syncs here. */
export async function keepRemoteHad(engine: BrainEngine): Promise<void> {
  for (const [source, root] of await ownFolders(engine)) {
    if (!existsSync(root)) continue;
    askSync(shareNotes(), args => runGit(root, args));
    const upstream = branchUpstream(root);
    if (!upstream?.startsWith('refs/remotes/')) continue;
    const had = gitRead(root, ['rev-parse', '--verify', '--quiet', upstream.replace('refs/remotes/', 'refs/worktree/gbrain/had/')]);
    const { baseline } = await upstreamInDatabase(engine, source, upstream);
    // The brain can know of a later commit than the Rust engine ever saw.
    if (had && (!baseline || isAncestor(root, baseline, had) !== false)) await engine.updateSourceConfig(source, { [UPSTREAM_BASELINE_KEY]: { sha: had, tracking_ref: upstream, recorded_at: new Date().toISOString() } });
  }
}

/** The folders of `db_only`, also as their new pages' files and the folders on disk are called: `Meeting Notes/` has them in `meeting-notes/`. */
const staysOut = (root: string) => [...new Set((loadStorageConfig(root)?.db_only ?? []).flatMap(dir => [dir, slugFolder(dir) ?? dir, ...foldersOnDisk(root, dir)]))];

/** Looks at the folders and their branches alone, which takes no time. */
async function repositories(engine: BrainEngine, folders: ReadonlyMap<string, string>, problems: Problem[]): Promise<Checkout[]> {
  const all: Checkout[] = [], seen: Array<{ source: string; root: string; repository: string }> = [];
  for (const [source, path] of folders) {
    const problem = (what: string, todo: string) => { problems.push({ what: `${source}: ${what}`, names: [], todo }); };
    if (!isHostAbsolutePath(path) || !existsSync(path) || !statSync(path).isDirectory()) { problem(`its folder ${path} isn't on this machine.`, 'Run the move on the machine that has it.'); continue; }
    const root = realpathSync(path), top = git(root, ['rev-parse', '--show-toplevel']);
    if (top === null && existsSync(join(root, '.git', 'reftable'))) { problem(`Git on this machine can't read its repository ${root}, which keeps its branches in a reftable.`, 'Install Git 2.45 or newer.'); continue; }
    if (top === null) { problem(`its folder ${root} isn't a Git repository.`, 'The Rust engine keeps such a folder in Git. If you want that, make it a repository, commit what is in it and sync the source.'); continue; }
    if (realpathSync(top) !== root) { problem(`its folder ${root} is only a part of the repository ${top}.`, 'The Rust engine can only take a whole repository for now.'); continue; }
    const branch = /^refs\/heads\/(.+)$/.exec(git(root, ['symbolic-ref', '--quiet', 'HEAD']) ?? '')?.[1], commit = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (!branch || !commit) { problem(commit ? `${root} isn't on a branch.` : `the branch of ${root} has no commit yet.`, !commit ? 'Commit its files first.' : `Go to the branch that has your notes: git -C ${shellQuote([root])} switch <branch>.`); continue; }
    if (await sourceMirrorReadOnly(engine, source)) { problem('its repository is only read here, never written.', 'The Rust engine can\'t do that yet. Move the brain where the notes are written.'); continue; }
    const [row] = await engine.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id = $1', [source]);
    if (parseSourceConfig(row?.config).kind === 'google') { problem('its mail, contacts and calendar are in a repository of yours.', 'The Rust engine can\'t go on with that yet.'); continue; }
    if (parseSourceConfig(row?.config).canonical === 'git') { problem('Git is what counts for it, not the brain (canonical: git).', 'Such a source can\'t be moved yet.'); continue; }
    const repository = realpathSync(join(root, git(root, ['rev-parse', '--git-common-dir']) ?? '.git'));
    const other = seen.find(o => o.repository === repository || within(root, o.root) || within(o.root, root));
    if (other) { problem(`${root} and the folder of ${other.source}, ${other.root}, are in each other or in one repository.`, 'The Rust engine needs a repository for each source.'); continue; }
    seen.push({ source, root, repository });
    const { durable } = await gitDurabilityPolicy(await getWorktreeBinding(engine, source), root);
    all.push({ source, root, branch, commit, push: durable ? 'usual' : 'never', stay_out: staysOut(root), left: {}, remote_had: await remoteHad(engine, source, root) });
  }
  return all;
}

/** The commit that the Rust engine read a source up to, the files up to there that it couldn't read, with why, and those of saves that wait for Git or stay out of it. */
export type ReadTo = Record<string, { commit: string; unread: Array<[string, string]>; waiting: string[] }>;
/** What the owner's repositories have now, for the way back. A page whose file is in one of them needs none, and nothing is written there. */
export class Committed {
  private constructor(private readonly names: ReadonlyMap<string, string>, private readonly files: ReadonlyMap<string, TreeBlob>, private readonly commits: ReadonlyMap<string, { root: string; commit: string }>, readonly unread: Array<{ name: string; how: string }>, private readonly waiting: ReadonlySet<string>) {}

  static async of(engine: BrainEngine, read: ReadTo): Promise<Committed> {
    const names = new Map<string, string>(), files = new Map<string, TreeBlob>(), commits = new Map<string, { root: string; commit: string }>(), unread: Array<{ name: string; how: string }> = [], waiting = new Set<string>();
    for (const [source, root] of await ownFolders(engine)) {
      const to = read[source];
      if (!to) continue;
      const tree = await readHeadTree(root, to.commit);
      if (!tree) throw opError('storage_error', `Git couldn't list the files of ${to.commit} in ${root}, the folder of ${source}.`, `Run git -C ${shellQuote([root])} fsck, then gbrain engine back again. The brain on the Rust engine is still in use.`);
      for (const [path, blob] of tree.blobs) {
        if (!isMarkdownFilePath(path)) continue;
        names.set(`${source}/${slugifyPath(path).toLowerCase()}`, path);
        files.set(`${source}/${path}`, blob);
      }
      commits.set(source, { root, commit: to.commit });
      for (const path of to.waiting) waiting.add(`${source}/${slugifyPath(path).toLowerCase()}`);
      for (const [path, why] of to.unread) unread.push({ name: `${source}/${path}`, how: `the Rust engine couldn't read this file, so the page is as it was before it: ${why}` });
    }
    return new Committed(names, files, commits, unread, waiting);
  }

  has(page: { source: string; slug: string }): boolean { return this.names.has(`${page.source}/${page.slug}`); }
  fileOf(page: { source: string; slug: string }): string | undefined { return this.names.get(`${page.source}/${page.slug}`); }
  /** Whether this file is one of them, whoever's page it is by now. */
  hasFile(source: string, path: string): boolean { return this.files.has(`${source}/${path}`); }

  /**
   * `path`: the page's own file. Another one there can make the same page and say something else.
   * Notes on these pages where their files are and that they were read from them, and on their sources how far their repositories are read. An older commit
   * there would be imported over a newer page, and a later one held for a decision, as if nobody knew whether the page or the file is the newer one.
   * Of a page whose save still waited there nobody knows it, so it isn't noted, and the owner decides when its file changes.
   */
  async note(engine: BrainEngine, pages: ReadonlyArray<{ source: string; slug: string; path: string }>): Promise<void> {
    const unread = new Set(this.unread.map(u => u.name));
    for (const [source, { root, commit }] of this.commits) {
      const filed = pages.flatMap(({ source: of, slug, path }) => {
        const blob = of === source && !this.waiting.has(`${source}/${slug}`) && !unread.has(`${source}/${path}`) ? this.files.get(`${source}/${path}`) : undefined;
        return blob ? [{ slug, path, blob }] : [];
      });
      for (let at = 0; at < filed.length; at += 500) {
        const some = filed.slice(at, at + 500), texts = await readBlobs(root, some.map(f => f.blob));
        if (!texts) throw opError('storage_error', `Git couldn't read files of ${commit} in ${root}, the folder of ${source}.`, `Run git -C ${shellQuote([root])} fsck, then gbrain engine back again.`);
        await writeRows(engine, async tx => {
          const files = 'jsonb_to_recordset($2::text::jsonb) AS f(slug text, path text)', names = [source, JSON.stringify(some.map(({ slug, path }) => ({ slug, path })))];
          // Pages can have changed places there, and no two may have one file here, not even in between.
          // origin-guard-ok: this only takes a file from a page that isn't called like it
          await tx.executeRaw(`UPDATE pages p SET source_path = NULL FROM ${files} WHERE p.source_id = $1 AND p.source_path = f.path AND p.slug <> f.slug AND p.deleted_at IS NULL`, names);
          // origin-guard-ok: the statement before took these files from every other live page, on a brain that is closed to every other writer
          await tx.executeRaw(`UPDATE pages p SET source_path = f.path, withheld_source_path = NULL, database_only_reason = NULL FROM ${files} WHERE p.source_id = $1 AND p.slug = f.slug AND p.deleted_at IS NULL
            AND (p.source_path IS DISTINCT FROM f.path OR p.withheld_source_path IS NOT NULL OR p.database_only_reason IS NOT NULL)`, names);
          const rows = await tx.executeRaw<{ id: number; path: string; revision: string; incarnation: string }>(`SELECT p.id, f.path, p.knowledge_revision::text AS revision, s.incarnation::text AS incarnation
            FROM pages p JOIN ${files} ON p.slug = f.slug JOIN sources s ON s.id = p.source_id WHERE p.source_id = $1 AND p.deleted_at IS NULL`, names);
          const blobs = new Map(some.map(f => [f.path, f.blob.oid]));
          await recordSyncImportProvenances(tx, rows.map(({ id, path, revision, incarnation }) => {
            const oid = blobs.get(path)!, sha = sha256(texts.get(oid)!);
            return { source_id: source, incarnation, page_id: Number(id), origin: path, raw_sha256: sha, blob_oid: oid, disk_sha256: sha, disk_blob_oid: oid, revision, gbrain_version: VERSION, working: false };
          }));
        });
      }
      await writeRows(engine, tx => tx.executeRaw('UPDATE sources SET last_commit = $2 WHERE id = $1 AND last_commit IS DISTINCT FROM $2', [source, commit]));
    }
  }
}

/** Whether the pages already say what was committed since the brain last read the repository, as after its own commits. Its own ones have private pages too. */
async function isKnown(engine: BrainEngine, source: string, root: string, last: string | null, now: ReadonlyMap<string, TreeBlob>, taken: ReadonlyMap<string, GitGapPage>, isOnItsWay: (path: string) => boolean): Promise<boolean> {
  const then = last === null ? null : (await readHeadTree(root, last))?.blobs;
  if (!then) return false;
  const privately: Array<{ path: string; page: GitGapPage; blob: TreeBlob }> = [], forgotten: string[] = [];
  for (const path of new Set([...then.keys(), ...now.keys()])) {
    const blob = now.get(path), page = taken.get(path);
    if (!isMarkdownFilePath(path) || then.get(path)?.oid === blob?.oid || page?.state === 'equal' || isOnItsWay(path)) continue;
    // No sync makes a page of README.md or AGENTS.md beside the notes, so none has to read it first.
    if (!page && (!blob || isSyncMetafile(path) && !isNestedSkipMetafile(path))) continue;
    // Where this brain commits, a fact that somebody forgets gets a file at once.
    if (isWithdrawalFile(path)) { forgotten.push(path); continue; }
    if (!blob || page?.state !== 'declared_database_only') return false;
    privately.push({ path, page, blob });
  }
  if (!await hasWithdrawalsOf(engine, source, forgotten)) return false;
  return areEqual(engine, source, root, privately, async some => { const texts = await readBlobs(root, some.map(f => f.blob)); return some.map(f => texts?.get(f.blob.oid)); }, (_, isEqual) => isEqual);
}

/** Holds pages against the text of a file each, some at a time, until `goOn` doesn't want more. Whether it wanted all. */
async function areEqual<T extends { path: string; page: GitGapPage }>(engine: BrainEngine, source: string, root: string, all: readonly T[], read: (some: readonly T[]) => Promise<Array<Buffer | undefined>>, goOn: (one: T, isEqual: boolean) => boolean): Promise<boolean> {
  if (!all.length) return true;
  const withdrawals = await readExportWithdrawals(engine, source), mode = await scannerSlugRootMode(engine, source, root);
  for (let at = 0; at < all.length; at += 100) {
    const some = all.slice(at, at + 100), texts = await read(some);
    // One that was deleted or got another name since is no longer what its file says.
    const pages = await engine.transaction(async tx => {
      await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const named = new Map((await tx.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages WHERE source_id = $1 AND id = ANY($2::int[]) AND deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'pages')}`, [source, some.map(f => Number(f.page.id))])).map(r => [Number(r.id), r.slug]));
      const keys = some.filter(f => named.get(Number(f.page.id)) === f.page.slug).map(f => ({ id: String(f.page.id), source_id: source, slug: f.page.slug }));
      const read = new Map((await readExportPages(tx, keys, withdrawals)).map((p, i) => [Number(keys[i]!.id), p]));
      return some.map(f => read.get(Number(f.page.id)));
    });
    for (const [i, f] of some.entries()) {
      const text = texts[i], page = pages[i];
      if (!goOn(f, text !== undefined && page !== undefined && compareInlineExportFile(text, scannerSourcePath(root, join(root, f.path), mode), page).state === 'equal')) return false;
    }
  }
  return true;
}

/**
 * What the pages and their files are to each other. Refuses what has to be committed or decided first, all of it at once.
 * `since` says who may save meanwhile. `closed`: nobody. `open`: everybody, so somebody may commit during it. `again`: the same, and what isn't settled right
 * now is no reason to refuse, since the brain is looked at once more when it's closed: such a page counts for the time being, or is beside Git. With `open`,
 * that goes for a page that this brain is about to commit, or that it saved since the move began (`begun`) where it commits nothing. When it's closed, the
 * Rust engine gets such files to commit, if each says exactly what its page does. `equal` has the pages that are known to say what their file says, each
 * with its blob, and gets those that are found.
 */
export async function lookAtCheckouts(engine: BrainEngine, folders: ReadonlyMap<string, string>, rule: Rule | undefined, say: (line: string) => void, since: 'closed' | 'open' | 'again' = 'closed', begun?: string, equal = new Map<number, string>()): Promise<OwnCheckouts> {
  const problems: Problem[] = [], trees = new Map<string, ReadonlyMap<string, TreeBlob>>();
  const found: OwnCheckouts = { checkouts: await repositories(engine, folders, problems), pages: new Map(), notPages: [], neverInGit: [], stillInGit: [], different: [], blobAt: (source, path) => trees.get(source)?.get(path) };
  const inTheWay = problems.length;
  for (const checkout of found.checkouts) {
    const { source, root } = checkout;
    // Looking at the sources before this one can take minutes, and whatever saves here commits all the time.
    const last = (await engine.executeRaw<{ last: string | null }>('SELECT last_commit AS last FROM sources WHERE id = $1', [source]))[0]?.last ?? null;
    // Before the commit is read: what this brain commits while the files of a large repository are listed isn't among them.
    const [{ now: began }] = await engine.executeRaw<{ now: string }>('SELECT now()::text AS now') as [{ now: string }];
    if (since !== 'closed') checkout.commit = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) ?? checkout.commit;
    const { commit } = checkout;
    const tree = await readHeadTree(root, commit);
    if (!tree) throw opError('storage_error', `Git couldn't list the files of ${commit} in ${root}.`, `Run git -C ${shellQuote([root])} fsck. Nothing was changed.`);
    trees.set(source, tree.blobs);
    if (since !== 'again') say(`Holding the pages of ${source} against ${tree.blobs.size} files in ${root}.`);
    const isForOne = await isPrivateSource(engine, source);
    const unsettled: GitGapPage[] = [];
    const uncommitted: string[] = [], unnamed: string[] = [], unread: string[] = [], beside: string[] = [], taken = new Map<string, GitGapPage>(), left: Array<{ path: string; page: GitGapPage }> = [];
    const place = (p: GitGapPage): OwnPage | undefined => {
      const name = `${source}/${p.slug}`, fits = p.path !== null && isNameOf(p.path, p.slug);
      const blob = p.path === null ? undefined : tree.blobs.get(p.path);
      if (p.state === 'declared_database_only' || p.state === 'undeclared_database_only') {
        if (blob && !fits) { unnamed.push(`${name} (${p.path})`); return undefined; }
        if (p.state === 'undeclared_database_only') found.neverInGit.push(name);
        if (blob) found.stillInGit.push(name);
        if (isForOne) beside.push(name);
        const path = fits ? p.path! : `${p.slug}.md`, there = tree.blobs.get(path), file = join(root, path);
        if (!there && lstatSync(file, { throwIfNoEntry: false })?.isFile()) left.push({ path, page: p });
        return { path, how: 'beside', blob: there };
      }
      if (p.state === 'worktree_only' || (blob && p.worktree !== 'clean')) { unsettled.push(p); return undefined; }
      if (p.state === 'unsafe_path' || p.state === 'unparseable' || !blob) { unread.push(`${name}${p.path ? ` (${p.path})` : ''}`); return undefined; }
      if (!fits) { unnamed.push(`${name} (${p.path})`); return undefined; }
      if (p.state !== 'equal') unsettled.push(p);
      return { path: p.path!, how: p.state === 'equal' ? 'in_git' : rule ?? 'page', blob };
    };
    await censusGitGap(engine, source, { sample: 0, head: tree, isEqual: (id, blob) => equal.get(Number(id)) === blob, collect: p => {
      if (p.state === 'equal') equal.set(Number(p.id), p.headBlob!);
      if (p.path !== null) taken.set(p.path, p);
      const own = place(p) ?? (since === 'again' ? forNow(found, source, p.slug, p.path) : undefined);
      if (own) found.pages.set(Number(p.id), own);
    } });
    if (since === 'closed' && git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) !== commit) throw opError('source_changed', `Somebody committed to ${root} meanwhile.`, 'Run the command again. Nothing was changed.');
    if (since === 'again') continue;
    const gone: string[] = [], settled = new Set<string>();
    for (const path of tree.blobs.keys()) {
      if (taken.has(path) || !isMarkdownFilePath(path)) continue;
      if (existsSync(join(root, path))) found.notPages.push(`${source}/${path}`); else gone.push(path);
    }
    const ours = begun !== undefined && checkout.push === 'never' ? await savedSince(engine, source, begun, staged(root)) : null;
    const onTheirWay = since !== 'open' ? new Set<string>() : ours?.pages ?? await beingCommitted(engine, source, began);
    const isOnItsWay = (path: string) => onTheirWay.has(taken.get(path)?.slug ?? slugifyPath(path).toLowerCase());
    const texts = new Map<string, Buffer>();
    const filesOf = async (some: ReadonlyArray<{ path: string }>) => {
      texts.clear();
      // A page can be deleted or renamed meanwhile, and its file with it.
      for (const { path } of some) try { texts.set(path, readFileSync(join(root, path))); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      return some.map(({ path }) => texts.get(path));
    };
    const isOurs = (p: GitGapPage) => p.path !== null && ours!.pages.has(p.slug) && !ours!.isStaged(p.path) && isNameOf(p.path, p.slug) && !found.pages.has(Number(p.id)) && !!lstatSync(join(root, p.path), { throwIfNoEntry: false })?.isFile();
    // One that only certain readers get is private on the other side, so what only the page says stays out of Git. Its owner commits it, if anybody does.
    const limited = since !== 'closed' || isForOne ? new Set<number>() : await limitedOf(engine, unsettled.map(p => Number(p.id)));
    if (since === 'closed' && ours) {
      await areEqual(engine, source, root, unsettled.filter(isOurs).map(page => ({ path: page.path!, page })), filesOf, ({ path, page }, isEqual) => {
        if (!isEqual) return true;
        checkout.left[path] = sha256(texts.get(path)!);
        found.pages.set(Number(page.id), { path, how: limited.has(Number(page.id)) ? 'beside' : 'page', blob: tree.blobs.get(path), waits: true });
        settled.add(page.slug);
        return true;
      });
      const deletions = gone.filter(path => ours.deleted.has(slugifyPath(path).toLowerCase()) && !ours.isStaged(path));
      if (deletions.length) checkout.gone = deletions;
    }
    for (const p of unsettled) {
      if (settled.has(p.slug)) continue;
      if (onTheirWay.has(p.slug)) found.pages.set(Number(p.id), forNow(found, source, p.slug, p.path));
      else if (found.pages.has(Number(p.id))) {
        found.different.push(`${source}/${p.slug}`);
        const own = found.pages.get(Number(p.id))!;
        if (own.how === 'page' && limited.has(Number(p.id))) own.how = 'beside';
      }
      else uncommitted.push(p.path!);
    }
    const deleted = gone.filter(path => !isOnItsWay(path) && !checkout.gone?.includes(path));
    // What this brain saved since into the file that was there, or deleted with its page, is newer than any commit of it.
    const isNewer = new Set([...unsettled.filter(p => settled.has(p.slug)).map(p => p.path), ...checkout.gone ?? []]);
    if (last !== commit && !await isKnown(engine, source, root, last, tree.blobs, taken, path => isNewer.has(path) || isOnItsWay(path))) {
      problems.push({ what: `${source}: ${last ? 'its repository has commits that this brain hasn\'t read yet, or lost some that it had read.' : 'this brain never read its repository.'}`, names: [], todo: `Run gbrain sync --source ${source} first.` });
      continue;
    }
    // The Rust engine may write over what this brain wrote, but not over what somebody changed in it by hand.
    await areEqual(engine, source, root, left, filesOf, ({ path }, isEqual) => { if (isEqual) checkout.left[path] = sha256(texts.get(path)!); return true; });
    const at = `git -C ${shellQuote([root])}`;
    if (uncommitted.length) problems.push({ what: `${source}: files in ${root} that aren't committed as they are:`, names: uncommitted, todo: `Commit each of them by its name, or undo the change, and run gbrain sync --source ${source}: ${at} add -- <file>. Not all files at once: this brain writes private pages there too, and those belong in no commit. Facts that are marked private are in the file of their page.` });
    if (deleted.length) problems.push({ what: `${source}: files that are deleted in ${root}, and their deletion isn't committed:`, names: deleted, todo: `Commit the deletion, or bring them back with ${at} restore -- <file>, and run gbrain sync --source ${source}.` });
    if (unread.length) problems.push({ what: `${source}: pages whose file can't be read or has no safe name:`, names: unread, todo: 'Correct the file or the name, commit it, and sync the source.' });
    // The page never got what such a file says, so its text isn't the newer one. With `file_drift` the page has what its file doesn't say, so its owner chooses. One that was saved and committed at the same moment settles with the next sync, so it only counts at the end.
    const held = rule === 'file' || !unsettled.length ? new Set<string>() : new Set((await readGitHoldListing(engine, [source], 100_000)).flatMap(s => s.holds.filter(h => h.code !== 'file_drift' && (since !== 'open' || h.code !== 'concurrent_write')).map(h => h.path)));
    const older = unsettled.filter(p => p.path !== null && held.has(p.path) && found.pages.get(Number(p.id))?.how === 'page').map(p => p.path!);
    if (older.length) problems.push({ what: `${source}: files that gbrain sync couldn't take in, so their pages are older than they are:`, names: older, todo: `gbrain sources status ${source} says what is wrong with each. Correct them, commit that, and run gbrain sync --source ${source}. With --where-different file they count as they are.` });
    if (unnamed.length) problems.push({ what: `${source}: pages that aren't called what their file is called, which the Rust engine can't do:`, names: unnamed, todo: 'Give the file the name of the page, commit that, and sync the source.' });
    if (beside.length) problems.push({ what: `${source} is for one person alone, and its repository doesn't have these pages, though the Rust engine would commit them:`, names: beside, todo: 'Commit them yourself if they may be there, or move them to another source.' });
  }
  if (since === 'again') problems.length = inTheWay;
  else if (found.different.length && !rule) {
    problems.push({ what: 'Pages that say something else than their committed file:', names: found.different,
      todo: 'Choose one rule for all of them. --where-different page: the pages count, and are committed to their files with the first save. --where-different file: the files count, and what only the pages say is no longer said, though the old brain keeps it.' });
  }
  if (problems.length) {
    const named = ({ what, names, todo }: Problem) => [what, ...names.slice(0, NAMED).map(x => `  ${x}`), ...(names.length > NAMED ? [`  and ${names.length - NAMED} more`] : []), `  ${todo}`].join('\n');
    throw opError('config_error', `This brain can't be moved as it is:\n${problems.map(named).join('\n')}`, `Nothing was changed. ${found.checkouts.map(c => `gbrain sources git-gap ${c.source}`).join(', ') || 'gbrain sources list'} says more about the pages.`);
  }
  return found;
}

/** This brain commits what it saves a little later. Such a page, changed or deleted, is no reason to refuse while everybody saves: it's looked at again when the brain is closed. */
async function beingCommitted(engine: BrainEngine, source: string, since: string): Promise<Set<string>> {
  return new Set((await engine.executeRaw<{ slug: string }>(`SELECT data->>'slug' AS slug FROM persistence_effects WHERE kind = 'git' AND source_id = $1
    AND (state IN ('queued', 'running') AND (error_code IS NULL OR error_code = ANY($3::text[])) OR state = 'committed' AND updated_at >= $2::timestamptz)`, [source, since, CONTENTION_CODES])).map(r => r.slug));
}

/** Files that somebody staged: he is about to commit them himself. Nobody knows which if Git doesn't say. */
function staged(root: string): (path: string) => boolean {
  const said = git(root, ['diff-index', '--cached', '-z', 'HEAD', '--']), all = new Set(said?.split('\0').filter((_, i) => i % 2 === 1));
  return path => said === null || all.has(path);
}
/** What this brain itself saved and deleted since then, by its own record, for a repository in which it writes files and commits none. `pages` has those that are being saved too. */
async function savedSince(engine: BrainEngine, source: string, since: string, isStaged: (path: string) => boolean): Promise<{ pages: Set<string>; deleted: Set<string>; isStaged: (path: string) => boolean }> {
  const rows = await engine.executeRaw<{ slug: string; deletes: boolean; done: boolean }>(`SELECT slug, operation = ANY($3::text[]) AS deletes, state = 'committed' AS done FROM persistence_requests WHERE source_id = $1 AND operation <> 'sync'
    AND (state IN ('queued', 'deferred', 'running', 'recovering') OR state = 'committed' AND COALESCE(completed_at, updated_at) >= $2::timestamptz AND outcome->>'noop' IS DISTINCT FROM 'true')`, [source, since, PAGE_REMOVAL_OPERATIONS]);
  return { pages: new Set(rows.map(r => r.slug)), deleted: new Set(rows.filter(r => r.deletes && r.done).map(r => r.slug)), isStaged };
}

/** Those of these pages that not everybody gets who may read their source. */
async function limitedOf(engine: BrainEngine, ids: number[]): Promise<Set<number>> {
  return engine.transaction(tx => withEngineScope(tx, async () => {
    // Which pages are the owner's alone is asked in the way of this version.
    noteSchemaVersion(tx, LATEST_VERSION);
    return new Set((await tx.executeRaw<{ id: number }>(`SELECT p.id FROM pages p WHERE p.id = ANY($1::int[]) AND ${openPage('p')} IS NOT TRUE`, [ids])).map(r => Number(r.id)));
  }), { readOnly: true });
}

const isNameOf = (path: string, slug: string) => isMarkdownFilePath(path) && slugifyPath(path).toLowerCase() === slug;
const forNow = (own: OwnCheckouts, source: string, slug: string, was: string | null | undefined): OwnPage => {
  const path = was != null && isNameOf(was, slug) ? was : `${slug}.md`, blob = own.blobAt(source, path);
  return { path, how: blob && path === was ? 'page' : 'beside', blob };
};
/** These pages were saved after somebody looked at the files, so what was found is only their last place. */
export async function placeForNow(tx: BrainEngine, own: OwnCheckouts, ids: number[]): Promise<void> {
  for (let at = 0; at < ids.length; at += 10_000) {
    for (const { id, source, slug } of await tx.executeRaw<{ id: number; source: string; slug: string }>('SELECT id, source_id AS source, slug FROM pages WHERE id = ANY($1::int[]) AND source_id = ANY($2::text[]) AND deleted_at IS NULL', [ids.slice(at, at + 10_000), own.checkouts.map(c => c.source)])) {
      const was = own.pages.get(Number(id));
      if (was?.how !== 'beside' || !isNameOf(was.path, slug)) own.pages.set(Number(id), forNow(own, source, slug, was?.path));
    }
  }
}
