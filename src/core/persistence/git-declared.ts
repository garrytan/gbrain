/**
 * Git-canonical memory, wave G7a (docs/designs/GIT_CANONICAL_MEMORY.md, "Declared database-only classes"): which pages of
 * a strict source (`sources.config.canonical = "git"`, set only by conversion) keep no file in Git on purpose, and the
 * refusal for anything else that would land in the database alone.
 *
 * - **Classification** (`strictPageClass`): a page under a `storage.db_only` prefix, a derive-phase page that never
 *   recorded a file (G1's per-page rule), or a private, alias-private or lineage-private page is declared database-only.
 *   A file target the checkout's Git ignores is declared `git_ignored`. page-prepare.ts `prepareFileTarget` asks this
 *   before it builds a file target, so such a page gets no file, no door commit and no Git effect; a page turning private
 *   gets a removal that the door commits.
 * - **Private backstop** (`assertNoPrivateCommit`, before a publication writes its file): a file target carrying a
 *   private page's bytes is refused (`git_private_commit_refused`), whatever writer prepared it.
 * - **Publication check** (`declareStrictPublication`, called by publishMutation and publishGroup after apply, before
 *   the door commit): a strict publication that writes no file must be declared (else `git_home_required`), one that
 *   writes a file must not be (`declared_target`). It stamps `pages.database_only_reason` with the class
 *   (`private`, `alias_private`, `lineage_private`, `git_ignored`) and, for the privacy classes, clears the recorded
 *   origin in the same transaction as the door commit that removed the file, so the indexer never reads that removal as
 *   a deletion of a live page.
 * - **LFS** (`assertLfsTarget`): a target whose `filter` attribute is `lfs` commits only when the operator opted in
 *   (`storage.git_lfs`, default off) and the checkout configures the LFS filter itself; the door's `hash-object -w` applies
 *   that clean filter and commits the pointer.
 *
 * In a private source (`sources.config.private_to`) the privacy classes do not apply: its repository is one person's, so
 * a private page is committed like any other.
 *
 * Nothing here runs for a source without the flag or for an unbound write (a database-only source is its own class).
 */
import { promisify } from 'node:util';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { gitChildEnv } from '../git-env.ts';
import type { Action } from '../agent-output.ts';
import { isConnectorPage } from '../facts/connector-pages.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { execFile } from '../spawn.ts';
import { isPrivateSource } from '../access/private-source.ts';
import { isPrivacyDerivationPrivate, isPrivacyPrivatePage, privacyPartSql, readHonorAliases } from '../search/private-visibility.ts';
import { isNeverFiledDerivedPage, keepsCanonicalFile, type RecordedFile } from '../storage-config.ts';
export { isNeverFiledDerivedPage, keepsCanonicalFile, type RecordedFile };
import type { PageSnapshot } from '../page-state/types.ts';
import type { PageMutationFile } from './coordinator.ts';
import type { WriteRequest } from './model.ts';
import type { WorktreeBinding } from './ownership.ts';
import { sourceCanonicalGit } from './git-door.ts';
import { isSourceDbOnlySlug } from './source-storage.ts';
import { gitIgnoresUntracked } from './sync-origin-evidence.ts';
import { isStreamedContent, type StreamedFileContent } from './large-file.ts';
import { parseMarkdown } from '../markdown.ts';

const execFileAsync = promisify(execFile);
const DOCS = 'docs/guides/write-refusals.md#git_home_required';

/** The `database_only_reason` values G7a stamps, one per declared class that is not computed from the slug or config. */
export const DECLARED_REASONS = ['private', 'alias_private', 'lineage_private', 'git_ignored'] as const;
export type DeclaredReason = typeof DECLARED_REASONS[number];
export type PrivacyClass = 'private' | 'alias_private' | 'lineage_private';
export type StrictClass = PrivacyClass | 'db_only_prefix' | 'derive_folder' | 'git_ignored' | 'database_only';
export const PRIVACY_CLASSES: readonly PrivacyClass[] = ['private', 'alias_private', 'lineage_private'];
const PRIVACY: ReadonlySet<string> = new Set(PRIVACY_CLASSES);
/** A reason a publication or page already carries that declares it database-only (detached pages, origin twins, mirrors...): any but the generic `db_only` and G7a's own. */
const legacyReason = (value: string | null | undefined) => value != null && value !== 'db_only' && !isDeclaredReason(value);

export const isPrivacyClass = (value: string | null | undefined): value is PrivacyClass => value != null && PRIVACY.has(value);
export const isDeclaredReason = (value: string | null | undefined): value is DeclaredReason => value != null && (DECLARED_REASONS as readonly string[]).includes(value);



/**
 * The class G3's indexer reads for a page's path: `db_only_prefix` (a `storage.db_only` dir, folder-wide) or
 * `derive_folder` (a derive-phase page that never recorded a file), else null. A committed file under a derive folder
 * belongs to Git, so a page that records one is never `derive_folder`. `page` null is a page with no row yet: it takes
 * the file its write offers (G6 commits a strict source's new atoms through the door), and a write that offers none
 * passes an empty page so the new page is declared (a new concept publishes `file: false`).
 */
export function declaredPathClass(root: string, slug: string, page: RecordedFile | null): 'db_only_prefix' | 'derive_folder' | null {
  if (isSourceDbOnlySlug(root, slug, 'refuse')) return 'db_only_prefix';
  return page && isNeverFiledDerivedPage(slug, page) ? 'derive_folder' : null;
}

/**
 * Why a page is private, or null: its own fields (`visibility`, a pinned question, the derived-type default), a privacy
 * alias (with `visibility.honor_aliases` read first), or its declared lineage and derived origin, read with the privacy
 * part of the SQL remote reads use (`privacyPartSql`) over the page's own values, so an unwritten page is judged too.
 * Member and folder access do not decide where a page lives, so they are not read here. In a private source
 * (access/private-source.ts) a private page lives in Git like any other, so the answer there is always null.
 */
export async function privacyClass(engine: BrainEngine, sourceId: string, page: { id?: number | null; slug: string; type?: string | null; frontmatter?: unknown }): Promise<PrivacyClass | null> {
  return await isPrivateSource(engine, sourceId) ? null : privacyClassOf(engine, sourceId, page);
}

/** `privacyClass` by the page alone, also in a private source. */
export async function privacyClassOf(engine: BrainEngine, sourceId: string, page: { id?: number | null; slug: string; type?: string | null; frontmatter?: unknown }): Promise<PrivacyClass | null> {
  await readHonorAliases(engine);
  if (isPrivacyPrivatePage(page)) return 'private';
  if (isPrivacyDerivationPrivate(page)) return 'alias_private';
  const frontmatter = typeof page.frontmatter === 'object' && page.frontmatter !== null ? page.frontmatter as Record<string, unknown> : {};
  if (frontmatter.derived_from == null && !['atom', 'concept', 'event', 'question'].includes(page.type ?? '')) return null;
  const [row] = await engine.executeRaw<{ lineage: boolean }>(`SELECT NOT ${privacyPartSql('p')} AS lineage
    FROM (SELECT $1::text AS source_id, $2::text AS slug, $3::text AS type, $4::text::jsonb AS frontmatter, $5::bigint AS id) p`,
  [sourceId, page.slug, page.type ?? null, JSON.stringify(frontmatter), page.id ?? null]);
  return row?.lineage === true ? 'lineage_private' : null;
}

/** Does `sourceId` keep private pages out of its files: a strict source that is not someone's private source. */
export async function withholdsPrivatePages(engine: BrainEngine, sourceId: string): Promise<boolean> {
  return await sourceCanonicalGit(engine, sourceId) && !await isPrivateSource(engine, sourceId);
}

/**
 * Whether a page that text was taken from (`inputs`, the recorded page inputs) is kept out of Git for its privacy in a source
 * that keeps private pages out of its files, so the text belongs in no file either. A page with no row counts: it may have been private.
 */
export async function takenFromPrivatePage(engine: BrainEngine, sourceId: string, inputs: ReadonlyArray<{ table: string; id: number | string }>): Promise<boolean> {
  const ids = [...new Set(inputs.filter(input => input.table === 'pages').map(input => String(input.id)))];
  if (!ids.length || !await withholdsPrivatePages(engine, sourceId)) return false;
  const pages = await engine.executeRaw<{ id: number | string; source_id: string; slug: string; type: string | null; frontmatter: unknown }>(
    'SELECT id, source_id, slug, type, frontmatter FROM pages WHERE id::text = ANY($1::text[])', [ids]);
  if (pages.length < ids.length) return true;
  for (const page of pages) if (await privacyClass(engine, page.source_id, { ...page, id: Number(page.id) })) return true;
  return false;
}

/** The declared class a strict page belongs to by its slug, its prior file and its content, or null when it belongs in Git. */
export async function strictPageClass(engine: BrainEngine, sourceId: string, root: string,
  page: { id?: number | null; slug: string; type?: string | null; frontmatter?: unknown }, before: RecordedFile | null): Promise<StrictClass | null> {
  return declaredPathClass(root, page.slug, before) ?? await privacyClass(engine, sourceId, page);
}

const rel = (root: string, path: string) => relative(root, path).split(sep).join('/');

/** Whether the checkout ignores `path` and does not track it, so Git could never commit a file there. */
export function ignoredTarget(root: string, path: string): Promise<boolean> {
  return gitIgnoresUntracked(root, rel(root, path));
}

async function git(root: string, args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', '-C', root, ...args], { env: gitChildEnv(), encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
    return { code: 0, stdout };
  } catch (error) {
    const e = error as { code?: unknown; stdout?: unknown };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: typeof e.stdout === 'string' ? e.stdout : '' };
  }
}

export const GIT_LFS_KEY = 'storage.git_lfs';
const ON = /^(true|1|on|yes)$/i;

/**
 * Whether a door commit of the file at `path` may run under LFS rules. Null when the path's `filter` attribute is not
 * `lfs` (the ordinary case: one `check-attr`). Otherwise `ready` only when the operator opted in (`storage.git_lfs`) and
 * the checkout's own config names the LFS filter (`filter.lfs.process` or `filter.lfs.clean`) and `git lfs` runs: the
 * door's child Git keeps repo-local config and PATH, so its `hash-object -w` commits the pointer and stores the object.
 * That hash runs before the door's ref update, so a publication that rolls back can leave the object in the LFS store,
 * which is harmless (an unreferenced LFS object).
 */
export async function lfsTargetState(engine: Pick<BrainEngine, 'getConfig'>, root: string, path: string): Promise<null | 'opt_in_off' | 'checkout_unconfigured' | 'ready'> {
  const attr = await git(root, ['check-attr', '-z', 'filter', '--', rel(root, path)]);
  if (attr.code !== 0 || attr.stdout.split('\0')[2] !== 'lfs') return null;
  if (!ON.test((await engine.getConfig(GIT_LFS_KEY))?.trim() ?? '')) return 'opt_in_off';
  const [process, clean, binary] = await Promise.all([git(root, ['config', '--local', '--get', 'filter.lfs.process']),
    git(root, ['config', '--local', '--get', 'filter.lfs.clean']), git(root, ['lfs', 'version'])]);
  return (process.code === 0 || clean.code === 0) && binary.code === 0 ? 'ready' : 'checkout_unconfigured';
}

/** Refuses a strict file target under an LFS rule unless `lfsTargetState` says ready. */
export async function assertLfsTarget(engine: Pick<BrainEngine, 'getConfig'>, row: Pick<WriteRequest, 'source_id' | 'slug'>, root: string, path: string, remote: boolean): Promise<void> {
  const state = await lfsTargetState(engine, root, path);
  if (state === null || state === 'ready') return;
  const where = remote ? `page ${row.slug}'s file` : rel(root, path);
  const why = 'A git-canonical source commits a file before its database row. A path .gitattributes routes through Git LFS commits as an LFS pointer only when the checkout configures the LFS filter and the operator opted in; otherwise the door would commit the raw bytes.';
  throw opError('git_lfs_not_enabled', state === 'opt_in_off'
    ? `Source ${row.source_id} is git-canonical and ${where} falls under a Git LFS rule, but ${GIT_LFS_KEY} is off, so nothing was written.`
    : `Source ${row.source_id} is git-canonical and ${where} falls under a Git LFS rule, but the checkout does not configure the LFS filter (git lfs install --local) or git-lfs does not run, so nothing was written.`,
  'Ask the user whether this file belongs in Git LFS. If it does, they configure git-lfs in the checkout and turn on storage.git_lfs, then the write is submitted again with a new request_id; if not, they narrow the .gitattributes rule.',
  { reason: state, why, docs: 'docs/guides/write-refusals.md#git_lfs_not_enabled', fix: { ask_user: true, actor: 'user', consent: [], requires_exclusive: false, why,
    user_message: `A write to source ${row.source_id} falls under a Git LFS rule in .gitattributes. Should it be stored with Git LFS? If so, configure git-lfs in the checkout (git lfs install --local) and run gbrain config set ${GIT_LFS_KEY} true on the brain host; otherwise narrow the .gitattributes rule.`,
    verify: { argv: ['gbrain', 'config', 'get', GIT_LFS_KEY] } } });
}

/**
 * The refusal for content a strict source would hold in the database alone (`no_file_form`, `facts_lane`), or for a
 * file a strict publication would commit for a declared page (`declared_target`). Remote callers get no class.
 */
export function gitHomeRequired(row: Pick<WriteRequest, 'source_id' | 'slug'>, reason: 'no_file_form' | 'declared_target' | 'facts_lane' | 'persistence_disabled', remote: boolean, declared?: StrictClass): OperationError {
  const why = 'Git is the source of truth for a git-canonical source: page content reaches the database only after Git commits its file, except for the declared database-only classes (private pages, storage.db_only directories, never-filed derive-phase pages, paths Git ignores).';
  const message = reason === 'declared_target'
    ? `Source ${row.source_id} is git-canonical and page ${row.slug} is declared database-only${remote || !declared ? '' : ` (${declared})`}, so its file is never committed; nothing was written.`
    : reason === 'facts_lane'
      ? `Source ${row.source_id} is git-canonical and ${row.slug} has no page${remote ? '' : ' while a page rule keeps it to its own readers'}, so no file in Git can hold its fact yet; nothing was written.`
      : reason === 'persistence_disabled'
        ? `Source ${row.source_id} is git-canonical and managed persistence is disabled on this brain, so this release cannot commit ${row.slug}'s fact to Git; nothing was written and the fact stays held.`
        : `Source ${row.source_id} is git-canonical and this write would store page ${row.slug} in the database without a file in Git, so nothing was written.`;
  // GST-2492: a fact for an entity no holding page can carry (an exact page rule on it) waits for the entity's own page.
  if (reason === 'facts_lane') {
    return opError('git_home_required', message, `Create the page ${row.slug} with put_page, then remember the fact again with a new request_id.`, { reason, why, docs: DOCS,
      fix: { ask_user: true, argv: ['gbrain', 'put', row.slug], mcp: { tool: 'put_page', arguments: { slug: row.slug, content: '<content>' } },
        inputs: [{ name: 'content', how: `The page as Markdown: frontmatter with type and title, then what is known about ${row.slug}. On the CLI, pass it on stdin.` }],
        consent: [], actor: 'agent', requires_exclusive: false, why: `Creates the page ${row.slug}, so the fact has a file; then remember it again. Run it only after the user agrees.`,
        user_message: `${row.slug} has no page yet, so the fact can't be saved in Git. Should I create a page for ${row.slug} and then save the fact on it?`,
        verify: { argv: ['gbrain', 'get', row.slug], mcp: { tool: 'get_page', arguments: { slug: row.slug } } } } });
  }
  // GST-2692: an owner release on a brain whose managed persistence is off is committed to Git only once it is on again.
  if (reason === 'persistence_disabled') {
    return opError('git_home_required', message, 'Ask the user to turn managed persistence back on, then run the release again.', { reason, why, docs: DOCS,
      fix: { ask_user: true, actor: 'user', consent: [], requires_exclusive: false, argv: ['gbrain', 'sources', 'writer', 'activate', '--confirm-quiesced', '--dry-run', '--json'],
        why: 'Previews turning managed persistence back on; changes nothing. Once it is on, the release commits the fact to Git before its database row.',
        user_message: `Managed persistence is off on this brain, so releasing this held fact can't save it in Git (source ${row.source_id} is git-canonical). Should managed persistence be turned back on (gbrain sources writer activate) so the release can run again?`,
        verify: { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] } } });
  }
  const fix: Action = { ask_user: true, actor: 'user', consent: [], requires_exclusive: false, why, docs: DOCS,
    user_message: reason === 'declared_target'
      ? `Page ${row.slug} in git-canonical source ${row.source_id} is declared database-only, so gbrain will not commit its file. Should it stay database-only, or move to a path Git tracks (outside storage.db_only and the derive folders, and not private)?`
      : `Source ${row.source_id} is git-canonical, so every page needs a home in Git. Should page ${row.slug} be written to a file Git tracks, or declared database-only (its directory under storage.db_only in gbrain.yml, or the page marked visibility: private)?`,
    verify: { argv: ['gbrain', 'sources', 'git-gap', row.source_id, '--json'] } };
  return opError('git_home_required', message, 'Ask the user which git home to configure, then submit the write again with a new request_id.', { reason, why, fix, docs: DOCS });
}

/** The page a strict file target publishes, judged for its class; streamed content keeps the snapshot's frontmatter unless it names its own. */
export function renderedPageForClass(slug: string, content: string | Uint8Array | StreamedFileContent, snapshot: PageSnapshot | null): { id: number | null; slug: string; type: string | null; frontmatter: unknown } {
  if (isStreamedContent(content)) return { id: snapshot?.page.id ?? null, slug, type: snapshot?.page.type ?? null, frontmatter: content.frontmatter ?? snapshot?.page.frontmatter };
  const parsed = parseMarkdown(typeof content === 'string' ? content : Buffer.from(content).toString('utf8'), `${slug}.md`);
  return { id: snapshot?.page.id ?? null, slug, type: parsed.typeExplicit ? parsed.type : snapshot?.page.type ?? parsed.type, frontmatter: parsed.frontmatter };
}

/** The refusal for a publication that would commit a private page's bytes: the page stays database-only. */
export function privateCommitRefused(row: Pick<WriteRequest, 'source_id' | 'slug'>, privacy: PrivacyClass, remote: boolean): OperationError {
  const why = 'Private, alias-private and lineage-private pages of a git-canonical source are database-only: their bytes never enter Git history. A page turning private is published as the door commit that removes its file.';
  return opError('git_private_commit_refused', `Source ${row.source_id} is git-canonical and page ${row.slug} is ${privacy.replace('_', '-')}, so its file was not committed; nothing was written and HEAD is unchanged.`,
    'The page stays database-only: write it with put_page, which publishes a private page without a file, or remove visibility: private if it belongs in Git, then submit again with a new request_id.',
    { reason: privacy, why, docs: 'docs/guides/write-refusals.md#git_private_commit_refused', fix: { ask_user: true, actor: 'user', consent: [], requires_exclusive: false, why,
      user_message: `Page ${row.slug} in git-canonical source ${row.source_id} is private, so it stays database-only and gbrain will not commit its file. Should it stay private (written database-only), or become public so its file is committed?`,
      verify: { argv: ['gbrain', 'sources', 'git-gap', row.source_id, '--json'] } } });
}

/** The publication saved or retired a database fact about the page and left the page, and any file it has, as it was. */
export const leavesPageAsIs = (prepared: { file?: unknown; databaseOnlyReason?: string } | null | undefined): boolean =>
  !prepared?.file && (prepared?.databaseOnlyReason === 'connector_page' || prepared?.databaseOnlyReason === 'private_origin');

/** What the publication checks read of a prepared publication: its file target, noop flag and database-only reason. */
type StrictPublication = { noop?: boolean; databaseOnlyReason?: string; file?: Pick<PageMutationFile, 'content'> };

const syncRow = (row: Pick<WriteRequest, 'operation' | 'intent'>) => row.operation === 'fast_import_head' || (row.operation === 'submit_job' && /^managed_sync_/.test(String(row.intent?.kind ?? '')));

/**
 * Before a strict publication writes or commits anything: refuses one whose file target carries the bytes of a private,
 * alias-private or lineage-private page, judged from those bytes (the page as it will be published). A removal is the
 * private transition and passes. Sync members are G3's.
 */
export async function assertNoPrivateCommit(tx: BrainEngine, row: WriteRequest, prepared: StrictPublication, snapshot: PageSnapshot | null,
  binding: Pick<WorktreeBinding, 'canonical_git'> | null | undefined): Promise<void> {
  if (binding?.canonical_git !== true || !row.worktree_id || prepared.noop || !prepared.file || prepared.file.content === null || syncRow(row)) return;
  const renameSlug = snapshot?.page.deleted_at != null ? (row.intent as { renameFrom?: { slug?: unknown } } | null)?.renameFrom?.slug : undefined;
  const effectiveSnapshot = typeof renameSlug === 'string' && renameSlug && renameSlug !== row.slug
    ? (await tx.readPageSnapshot(renameSlug, { sourceId: row.source_id, includeDeleted: true })) ?? snapshot
    : snapshot;
  const privacy = await privacyClass(tx, row.source_id, renderedPageForClass(row.slug, prepared.file.content, effectiveSnapshot));
  if (privacy) throw privateCommitRefused(row, privacy, row.authority?.remote === true);
}

/**
 * For a fact no holding page can carry (GST-2492: remember for an entity with no page that an exact page rule names):
 * refuses on a strict source, so a database-only row is never written there.
 */
export async function assertStrictGitHome(engine: BrainEngine, row: Pick<WriteRequest, 'source_id' | 'slug'>, remote: boolean): Promise<void> {
  const [source] = await engine.executeRaw<{ strict: boolean }>(`SELECT COALESCE(config->>'canonical','')='git' AS strict FROM sources WHERE id=$1`, [row.source_id]);
  if (source?.strict === true) throw gitHomeRequired(row, 'facts_lane', remote);
}

/**
 * The publication check and stamp (see the header). `before` is the page as the publication read it under its page
 * lock, `final` after apply. Runs before the door commit, inside the publication transaction; a no-op unless the
 * binding is strict and the write is bound. Sync members are G3's (the indexer imports what Git holds).
 */
export async function declareStrictPublication(tx: BrainEngine, row: WriteRequest, prepared: StrictPublication,
  before: PageSnapshot | null, final: PageSnapshot | null, binding: Pick<WorktreeBinding, 'canonical_git' | 'local_path' | 'relative_path'> | null | undefined): Promise<void> {
  if (binding?.canonical_git !== true || !binding.local_path || !row.worktree_id || prepared.noop || !final || final.page.deleted_at) return;
  if (syncRow(row)) return;
  // GBRA-190 G4: a withdrawal writes no page content of its own; the files it strikes are its Git home (forget-prepare.ts).
  if ((row.operation === 'forget' || row.operation === 'forget_fact') && !prepared.file) return;
  // A fact about a page a connector writes has its home in the database. Saving, linking or retiring one leaves the page
  // as it was, so there is nothing to declare and the page keeps the class it is stamped with. So does a fact taken from a private page.
  if (prepared.databaseOnlyReason === 'private_origin' && leavesPageAsIs(prepared) && before?.revision === final.revision) return;
  if (!prepared.file && before?.revision === final.revision && await isConnectorPage(tx, row.source_id, row.slug)) return;
  const [stored] = await tx.executeRaw<{ reason: string | null }>('SELECT database_only_reason AS reason FROM pages WHERE id=$1', [final.page.id]);
  const reason = stored?.reason ?? null;
  const root = join(binding.local_path, binding.relative_path ?? '');
  const page = final.page;
  const remote = row.authority?.remote === true;
  const effectiveBefore = before?.page.deleted_at != null && before.page.id !== page.id ? page : before?.page ?? null;
  if (prepared.file && prepared.file.content !== null) {
    const declared = await strictPageClass(tx, row.source_id, root, page, effectiveBefore);
    if (isPrivacyClass(declared)) throw privateCommitRefused(row, declared, remote);
    if (declared) throw gitHomeRequired(row, 'declared_target', remote, declared);
    await tx.executeRaw(`UPDATE pages SET withheld_source_path=NULL,
      database_only_reason=CASE WHEN database_only_reason=ANY($2::text[]) THEN NULL ELSE database_only_reason END WHERE id=$1`, [page.id, [...DECLARED_REASONS]]);
    return;
  }
  const declared: StrictClass | null = legacyReason(prepared.databaseOnlyReason) || legacyReason(reason) ? 'database_only'
    : await strictPageClass(tx, row.source_id, root, page, before?.page ?? {})
      ?? (await ignoredTarget(root, join(root, page.source_path || `${page.slug}.md`)) ? 'git_ignored' : null);
  if (!declared) throw gitHomeRequired(row, 'no_file_form', remote);
  if (isPrivacyClass(declared)) {
    await tx.executeRaw(`UPDATE pages SET database_only_reason=$2, withheld_source_path=COALESCE(NULLIF(source_path,''), withheld_source_path),
      source_path=NULL, source_uri=NULL WHERE id=$1`, [page.id, declared]);
  } else if (declared === 'git_ignored' && reason !== 'git_ignored') {
    await tx.executeRaw('UPDATE pages SET database_only_reason=$2 WHERE id=$1', [page.id, declared]);
  } else if (declared !== 'git_ignored' && isDeclaredReason(reason)) {
    await tx.executeRaw('UPDATE pages SET database_only_reason=NULL WHERE id=$1', [page.id]);
  }
}
