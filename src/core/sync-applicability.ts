/**
 * Sync applicability (agent-first operator wave, Lane E4).
 *
 * `gbrain init` creates a gbrain-owned content directory
 * (`<GBRAIN_HOME>/.gbrain/content/<brain_id>/<source>`, or an owned
 * `--content-root`) that is not a Git checkout. Sync imports changes between
 * Git commits, so it does not apply there: performSync refuses with
 * `sync_not_applicable` (why + the import fix) before any Git probe, instead of
 * a raw `git rev-parse` failure or the legacy anchor self-heal that would
 * `git init` the directory. gbrain never initializes Git on the user's behalf;
 * the refusal names `git init` only as something to ask the user about.
 *
 * #7630: a relative stored anchor (`sources.local_path` or `sync.repo_path`
 * such as ".") is refused `sync_anchor_relative` first, because it names
 * whatever directory gbrain runs from.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from './engine.ts';
import { gbrainPath, loadConfig } from './config.ts';
import { opError, type OperationError } from './ops/contract.ts';
import { readSyncAnchor } from './sync-anchor.ts';
import { contentSetupKey } from './shared-skills/setup.ts';
import { isForeignAbsolutePath, isHostAbsolutePath, relativeEscapesRoot } from './path-confine.ts';
import { hasTrackedContent, inGitCheckout, underGitCheckout } from './git-remote.ts';
import { isValidSourceId } from './source-id.ts';
import { assessDefaultWriteGuard, readDotfileWalk } from './source-resolver.ts';
import { shellQuote } from './shell-quote.ts';
import { existingHostIdFor } from './persistence/identity.ts';
import { getWorktreeBinding } from './persistence/ownership.ts';

/** A source whose sync root is a gbrain-owned content directory with no Git checkout. */
export interface SyncContentDirectory {
  sourceId: string;
  root: string;
  keyless: boolean;
  /** Why gbrain owns it: the root sits inside gbrain's own content directory, or a content-setup receipt claims it. */
  ownedBy: 'content_root' | 'receipt';
}

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function underGbrainContent(root: string): boolean {
  const rel = relative(canonical(gbrainPath('content')), canonical(root));
  return rel !== '' && !relativeEscapesRoot(rel);
}

async function ownedByContentReceipt(engine: BrainEngine, sourceId: string, root: string): Promise<boolean> {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
  if (!source?.incarnation) return false;
  const saved = await engine.getConfig(contentSetupKey(sourceId, source.incarnation));
  if (!saved) return false;
  try {
    const receipt = JSON.parse(saved) as { owned_root?: unknown; root?: unknown };
    return receipt.owned_root === true && typeof receipt.root === 'string' && canonical(receipt.root) === canonical(root);
  } catch { return false; }
}

/**
 * The gbrain-owned, non-Git content directory this sync would run against, or
 * null when sync applies (a Git checkout, a user directory, or no root). The
 * root resolves exactly as performSync does (`repoPath`, else the source's
 * anchor). Best-effort: a probe failure means "applies", never a refusal.
 */
export async function syncContentDirectory(engine: BrainEngine, opts: { sourceId?: string; repoPath?: string }): Promise<SyncContentDirectory | null> {
  try {
    const root = opts.repoPath || await readSyncAnchor(engine, opts.sourceId, 'repo_path');
    if (!root || !existsSync(root) || existsSync(join(root, '.git'))) return null;
    const sourceId = opts.sourceId ?? 'default';
    const ownedBy = underGbrainContent(root) ? 'content_root' : await ownedByContentReceipt(engine, sourceId, root) ? 'receipt' : null;
    if (!ownedBy) return null;
    const keyless = await isKeylessEmbedding(engine);
    return { sourceId, root, keyless, ownedBy };
  } catch {
    return null;
  }
}

/** The `sync_not_applicable` refusal: why, the import fix, and `git init` only after asking the user. */
export function syncNotApplicableError(dir: SyncContentDirectory, opts?: { dryRun?: boolean; noEmbed?: boolean }): OperationError {
  const keyless = dir.keyless || opts?.noEmbed === true;
  const fix = opts?.dryRun
    ? readOnlySourcesFix('Lists registered sources without changing anything (dry-run refuses write fixes).')
    : {
      argv: ['gbrain', 'import', '<dir>', ...(keyless ? ['--no-embed'] : []), '--source', dir.sourceId],
      inputs: [{ name: 'dir', how: 'The directory of markdown files the user wants in this brain (not the gbrain-owned content directory itself).' }],
      consent: [], actor: 'agent' as const, requires_exclusive: true,
      why: `Import reads a directory of markdown files into source "${dir.sourceId}" without Git; pages and facts already in the brain are kept.`,
      verify: { argv: ['gbrain', 'sources', 'status', dir.sourceId] },
    };
  return opError('sync_not_applicable',
    `Sync does not apply to source "${dir.sourceId}": ${dir.root} is a gbrain-owned content directory, not a Git checkout.`,
    `To add markdown files to this brain, import the directory that holds them. To sync this content directory from Git instead, ask the user first; if they agree, initialize Git in ${dir.root} and commit, and sync applies from then on.`,
    {
      reason: 'content_directory',
      why: 'gbrain created this directory for content it manages itself (skills, owned pages); memory lives in the database, so there are no Git commits to sync. gbrain never initializes Git on its own.',
      fix,
    });
}

/**
 * #7630: the `sync_anchor_relative` refusal. A stored anchor (`sources.local_path` or `sync.repo_path`) that is a
 * relative path such as "." names whatever directory gbrain happens to run from, so it cannot say which folder is the
 * brain: from an unrelated folder, sync would treat that folder as the brain repo (Git init, a baseline commit of
 * everything in it, an import of its markdown). Refused before any Git probe, cost estimate or import.
 */
export function syncAnchorRelativeError(sourceId: string | undefined, anchor: string): OperationError {
  const foreign = isForeignAbsolutePath(anchor);
  const why = foreign
    ? `The path is absolute only on another operating system (another host sharing this brain may have set it); on this host it would name a folder inside whatever directory gbrain runs from, so sync cannot use it here. Nothing was changed.`
    : `A relative path names whatever directory gbrain runs from, not a fixed folder, so it cannot prove which folder is the brain; syncing it from an unrelated folder would Git-initialize that folder, commit everything in it and import its markdown. Nothing was changed.`;
  if (!sourceId) {
    const named = foreign ? `sync.repo_path is "${anchor}", which is not an absolute path on this host` : `sync.repo_path is the relative path "${anchor}"`;
    return opError('sync_anchor_relative', `Sync refused: ${named}.`,
      'Ask the user which directory holds the brain repo, then set it as an absolute path: gbrain config set sync.repo_path <absolute-directory>.',
      { why, fix: { argv: ['gbrain', 'config', 'set', 'sync.repo_path', '<dir>'], consent: [], actor: 'user', ask_user: true, requires_exclusive: false,
        inputs: [{ name: 'dir', how: 'The absolute path of the brain repo, from the user; never the current directory by default.' }],
        user_message: `gbrain's brain repo setting (${named}), so sync cannot tell which folder is the brain. Which directory holds your brain repo?`,
        why: 'Points sync.repo_path at an absolute directory; no file or page changes.', verify: { argv: ['gbrain', 'config', 'get', 'sync.repo_path'] } } });
  }
  if (foreign) {
    return opError('sync_anchor_relative', `Sync refused: source "${sourceId}" has the local_path "${anchor}", which is not an absolute path on this host.`,
      `Ask the user which directory on this host holds this source's files and run gbrain sources set-path ${sourceId} <absolute-directory>.`,
      { why, fix: { argv: ['gbrain', 'sources', 'set-path', sourceId, '<dir>'], consent: [], actor: 'user', ask_user: true, requires_exclusive: false,
        inputs: [{ name: 'dir', how: "The absolute path on this host of the directory that holds this source's files, from the user; never the current directory by default." }],
        user_message: `Source "${sourceId}" has "${anchor}" as its directory, which is not an absolute path on this host, so sync refused. Which directory on this host holds its files? I'll point the source there (gbrain sources set-path ${sourceId} <absolute-directory>).`,
        why: 'Points the source at an absolute directory on this host; it only updates the pointer, no file or page changes.',
        verify: { argv: ['gbrain', 'sources', 'status', sourceId, '--json'] } } });
  }
  return opError('sync_anchor_relative', `Sync refused: source "${sourceId}" has the relative local_path "${anchor}".`,
    `Ask the user which directory holds this source's files and run gbrain sources set-path ${sourceId} <absolute-directory>, or clear the pointer with gbrain sources set-path ${sourceId} --clear.`,
    { why, fix: { argv: ['gbrain', 'sources', 'set-path', sourceId, '<dir>'], consent: [], actor: 'user', ask_user: true, requires_exclusive: false,
      inputs: [{ name: 'dir', how: "The absolute path of the directory that holds this source's files, from the user; never the current directory by default." }],
      user_message: `Source "${sourceId}" has the relative path "${anchor}" as its directory, so sync cannot tell which folder it belongs to and refused. Which directory holds its files? I'll point the source there (gbrain sources set-path ${sourceId} <absolute-directory>). If it has no directory, I can clear the pointer instead (gbrain sources set-path ${sourceId} --clear).`,
      why: 'Points the source at an absolute directory; it only updates the pointer, no file or page changes. This works on a managed brain too, where --clear refuses a source with a canonical owner.',
      verify: { argv: ['gbrain', 'sources', 'status', sourceId, '--json'] } } });
}

/**
 * #7630: refuse a sync whose root would be a relative stored anchor. An explicit absolute `repoPath` passes, and so does a
 * relative one naming another directory; #7646: a relative `repoPath` is compared with the anchor after resolving both, so
 * `--repo ./` is refused like `--repo .`.
 */
export async function assertSyncAnchorAbsolute(engine: BrainEngine, opts: { sourceId?: string; repoPath?: string }): Promise<void> {
  if (opts.repoPath && isHostAbsolutePath(opts.repoPath)) return;
  const anchor = await readSyncAnchor(engine, opts.sourceId, 'repo_path');
  if (!anchor || isHostAbsolutePath(anchor) || (opts.repoPath && resolve(opts.repoPath) !== resolve(anchor))) return;
  throw syncAnchorRelativeError(opts.sourceId, anchor);
}

/** Refuse a sync whose root is a relative stored anchor or a gbrain-owned content directory (no-op when sync applies). */
export async function assertSyncApplicable(engine: BrainEngine, opts: { sourceId?: string; repoPath?: string; dryRun?: boolean }): Promise<void> {
  await assertSyncAnchorAbsolute(engine, opts);
  const dir = await syncContentDirectory(engine, opts);
  if (dir) throw syncNotApplicableError(dir, { dryRun: opts.dryRun });
}

async function isKeylessEmbedding(engine: BrainEngine, noEmbed?: boolean): Promise<boolean> {
  if (noEmbed === true) return true;
  return loadConfig()?.embedding_disabled === true || (await engine.getConfig('embedding_disabled')) === 'true';
}

const formatArgv = (argv: readonly string[]): string => argv.map(shellQuote).join(' ');

function deriveUnusedSourceId(dirPath: string, takenIds: ReadonlySet<string>): string | null {
  const raw = basename(dirPath)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  if (!raw) return null;
  if (isValidSourceId(raw) && !takenIds.has(raw) && raw !== 'default') return raw;
  for (let n = 2; n <= 99; n++) {
    const suffix = `-${n}`;
    const stem = raw.slice(0, 32 - suffix.length).replace(/-+$/g, '');
    const candidate = `${stem}${suffix}`;
    if (isValidSourceId(candidate) && !takenIds.has(candidate)) return candidate;
  }
  return null;
}

interface ManagedRepoCheckOpts {
  sourceId?: string;
  repoPath?: string;
  srcSubpath?: string;
  noEmbed?: boolean;
  noExtract?: boolean;
  noSchemaPack?: boolean;
  dryRun?: boolean;
  exclude?: string[];
  includeHidden?: string[];
  explicitSource?: boolean;
}

const readOnlySourcesFix = (why: string): NonNullable<NonNullable<Parameters<typeof opError>[3]>['fix']> => ({
  argv: ['gbrain', 'sources', 'list', '--json'],
  consent: [],
  actor: 'agent',
  requires_exclusive: false,
  why,
});

function safeRealpath(path: string | null | undefined): string | null {
  if (!path || !isHostAbsolutePath(path)) return null;
  try {
    return realpathSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR' || code === 'ELOOP') return null;
    throw err;
  }
}

function buildRedirectArgv(targetId: string, isGit: boolean, opts: ManagedRepoCheckOpts): string[] {
  return [
    'gbrain', 'sync',
    ...(isGit ? ['--no-pull'] : []),
    ...(opts.dryRun ? ['--dry-run'] : []),
    ...(opts.noEmbed ? ['--no-embed'] : []),
    ...(opts.noExtract ? ['--no-extract'] : []),
    ...(opts.noSchemaPack ? ['--no-schema-pack'] : []),
    '--source', targetId,
  ];
}

function throwSourceRedirectError(
  targetId: string,
  isGit: boolean,
  opts: ManagedRepoCheckOpts,
  message: string,
  why: string,
): never {
  const fixArgv = buildRedirectArgv(targetId, isGit, opts);
  const hasScopeFilters = Boolean(opts.exclude?.length || opts.includeHidden?.length);
  if (hasScopeFilters) {
    throw opError('source_changed', message,
      `Re-run ${formatArgv(fixArgv)} with source-relative --exclude/--include-hidden filters for source "${targetId}".`,
      { fix: readOnlySourcesFix('Lists registered sources without changing anything (--exclude/--include-hidden filters are relative to the requested root, so no write command is auto-run).') });
  }
  throw opError('source_changed', message,
    `Run ${formatArgv(fixArgv)} to sync source "${targetId}".`,
    { fix: { argv: fixArgv, consent: [], actor: 'agent', requires_exclusive: false, why,
      verify: { argv: ['gbrain', 'sources', 'status', targetId] } } });
}

function resolveValidatedRepoTarget(opts: ManagedRepoCheckOpts): string {
  const resolvedInput = resolve(opts.repoPath!);
  if (!existsSync(resolvedInput)) {
    throw opError('not_found', `Sync path "${opts.repoPath}" does not exist.`,
      'Check the path, or list registered sources with gbrain sources list --json.',
      { fix: readOnlySourcesFix('Lists registered sources and their local paths without changing anything.') });
  }
  const realRepo = realpathSync(resolvedInput);
  if (!statSync(realRepo).isDirectory()) {
    throw opError('invalid_params', `Sync path "${opts.repoPath}" is not a directory.`,
      'Pass a directory to gbrain sync --repo, or run gbrain import on the file explicitly with --source.',
      { fix: readOnlySourcesFix('Lists registered sources without changing anything; pass a directory to gbrain sync --repo or run gbrain import explicitly.') });
  }
  if (!opts.srcSubpath) return realRepo;
  const subCandidate = resolve(realRepo, opts.srcSubpath);
  if (relativeEscapesRoot(relative(realRepo, subCandidate))) {
    throw opError('invalid_params', `Sync subpath "${opts.srcSubpath}" escapes sync root "${opts.repoPath}".`,
      'Pass a subdirectory inside the --repo path, or list registered sources with gbrain sources list --json.',
      { fix: readOnlySourcesFix('Lists registered sources and their local paths without changing anything.') });
  }
  if (!existsSync(subCandidate)) {
    throw opError('not_found', `Sync subpath "${subCandidate}" does not exist under "${opts.repoPath}".`,
      'Check --src-subpath, or list registered sources with gbrain sources list --json.',
      { fix: readOnlySourcesFix('Lists registered sources and their local paths without changing anything.') });
  }
  const realSub = realpathSync(subCandidate);
  if (relativeEscapesRoot(relative(realRepo, realSub))) {
    throw opError('invalid_params', `Sync subpath "${opts.srcSubpath}" resolves outside sync root "${opts.repoPath}".`,
      'Pass a subdirectory inside the --repo path, or list registered sources with gbrain sources list --json.',
      { fix: readOnlySourcesFix('Lists registered sources and their local paths without changing anything.') });
  }
  if (!statSync(realSub).isDirectory()) {
    throw opError('invalid_params', `Sync subpath "${subCandidate}" is not a directory.`,
      'Pass a directory to --src-subpath, or list registered sources with gbrain sources list --json.',
      { fix: readOnlySourcesFix('Lists registered sources and their local paths without changing anything.') });
  }
  return realSub;
}

function throwUnregisteredRepoError(
  checkPath: string,
  sourceId: string,
  opts: ManagedRepoCheckOpts,
  ctx: { inGit: boolean; committedGit: boolean; keyless: boolean; useImportFix: boolean; derivedId: string | null },
): never {
  const suggestedId = ctx.derivedId ?? '<id>';
  const idInputs = ctx.derivedId ? undefined : [{ name: 'id', how: 'Lowercase source id matching [a-z0-9-]{1,32}, for example notes.' }];
  const hasScopeFilters = Boolean(opts.exclude?.length || opts.includeHidden?.length);
  const readOnlyReason = opts.dryRun
    ? 'Lists registered sources without changing anything (dry-run refuses write fixes).'
    : hasScopeFilters
      ? 'Lists registered sources without changing anything (--exclude/--include-hidden filters are not preserved by an automatic register/import fix).'
      : 'Lists registered sources without changing anything (--no-extract/--no-schema-pack opt-outs are not preserved by an automatic import fix).';
  const blockedAddFix = (opts.dryRun || hasScopeFilters) ? readOnlySourcesFix(readOnlyReason) : null;
  const blockedImportFix = (opts.dryRun || hasScopeFilters || opts.noExtract || opts.noSchemaPack) ? readOnlySourcesFix(readOnlyReason) : null;

  if (ctx.committedGit) {
    const addArgv = ['gbrain', 'sources', 'add', suggestedId, '--path', checkPath];
    const importArgv = ['gbrain', 'import', checkPath, ...(ctx.keyless ? ['--no-embed'] : []), ...(opts.explicitSource ? ['--source', sourceId] : [])];
    throw opError('sync_not_applicable',
      `Sync does not apply to ${checkPath}: it is not a registered source on this managed brain.`,
      `Register it as a source first with ${formatArgv(addArgv)}, then run ${formatArgv(['gbrain', 'sync', '--repo', checkPath])} (or gbrain sync --source ${suggestedId}). For a one-shot import without registering a source, run ${formatArgv(importArgv)}.`,
      {
        reason: 'unregistered_repo',
        why: 'On a managed brain, gbrain sync only syncs registered sources; --repo selects an already-registered source by its checkout path rather than syncing an arbitrary directory.',
        fix: blockedAddFix ?? {
          argv: addArgv,
          ...(idInputs ? { inputs: idInputs } : {}),
          consent: [],
          actor: 'agent',
          requires_exclusive: false,
          why: `Registers ${checkPath} as source "${suggestedId}" on this managed brain so gbrain sync --repo and gbrain sync --source ${suggestedId} can sync it.`,
          verify: { argv: ['gbrain', 'sources', 'list', '--json'] },
        },
      });
  }

  const addArgv = ['gbrain', 'sources', 'add', suggestedId, '--path', checkPath];
  const importArgv = ['gbrain', 'import', checkPath, ...(ctx.keyless ? ['--no-embed'] : []), '--source', sourceId];
  const kindDesc = ctx.inGit ? 'a Git repository with no commits and is' : 'a plain directory and is';
  if (ctx.useImportFix) {
    const altHint = ctx.inGit
      ? `or make an initial commit and register it with ${formatArgv(addArgv)}`
      : `or register it as a recurring source with ${formatArgv(addArgv)} and then run ${formatArgv(['gbrain', 'sync', '--repo', checkPath])}`;
    throw opError('sync_not_applicable',
      `Sync does not apply to ${checkPath}: it is ${kindDesc} not a registered source on this managed brain.`,
      `Import its markdown files into source "${sourceId}" with ${formatArgv(importArgv)}, ${altHint}.`,
      {
        reason: 'unregistered_repo',
        why: 'On a managed brain, gbrain sync only syncs registered sources; folders without committed Git history are imported directly with gbrain import (or registered after an initial commit).',
        fix: blockedImportFix ?? {
          argv: importArgv,
          consent: [],
          actor: 'agent',
          requires_exclusive: true,
          why: `Imports markdown files from ${checkPath} into source "${sourceId}" without Git.`,
          verify: { argv: ['gbrain', 'sources', 'status', sourceId] },
        },
      });
  }
  if (ctx.inGit) {
    throw opError('sync_not_applicable',
      `Sync does not apply to ${checkPath}: it is ${kindDesc} not a registered source on this managed brain.`,
      `Make an initial commit in ${checkPath} and register it with ${formatArgv(addArgv)}, or run ${formatArgv(importArgv)} for a one-shot import.`,
      {
        reason: 'unregistered_repo',
        why: 'On a managed brain, managed Git sync requires a registered checkout with at least one commit; registering an unborn Git repository with --force cannot run Git sync until it has a commit.',
        fix: readOnlySourcesFix('Lists registered sources without changing anything (make an initial commit before registering a Git source, or run gbrain import explicitly).'),
      });
  }
  throw opError('sync_not_applicable',
    `Sync does not apply to ${checkPath}: it is ${kindDesc} not a registered source on this managed brain.`,
    `Register it as a source first with ${formatArgv(addArgv)}, then run ${formatArgv(['gbrain', 'sync', '--repo', checkPath])} (or gbrain sync --source ${suggestedId}).`,
    {
      reason: 'unregistered_repo',
      why: 'On a managed brain, gbrain sync only syncs registered sources; --repo selects an already-registered source by its checkout path rather than syncing an arbitrary directory.',
      fix: blockedAddFix ?? {
        argv: addArgv,
        ...(idInputs ? { inputs: idInputs } : {}),
        consent: [],
        actor: 'agent',
        requires_exclusive: false,
        why: `Registers ${checkPath} as source "${suggestedId}" on this managed brain so gbrain sync --repo and gbrain sync --source ${suggestedId} can sync it.`,
        verify: { argv: ['gbrain', 'sources', 'list', '--json'] },
      },
    });
}

/**
 * Validate an explicit `--repo <path>` on a managed brain before managed sync runs.
 * Managed brains only sync registered sources: an exact match with the target source's
 * registered root passes through in O(1), a path canonically inside or enclosing
 * registered source(s) redirects safely (preserving preview/opt-out flags), and an
 * unregistered directory refuses with `sync_not_applicable` (`reason: unregistered_repo`).
 */
export async function assertManagedRepoPathApplicable(
  engine: BrainEngine,
  opts: ManagedRepoCheckOpts,
): Promise<void> {
  if (!opts.repoPath) return;
  await assertSyncAnchorAbsolute(engine, { sourceId: opts.sourceId, repoPath: opts.repoPath });
  const sourceId = opts.sourceId ?? 'default';
  const explicitTarget = opts.explicitSource ?? Boolean(opts.sourceId);
  const hostId = explicitTarget ? existingHostIdFor(engine) : null;
  const [targetRow, binding] = await Promise.all([
    engine.executeRaw<{ incarnation: string | null; archived: boolean | null; local_path: string | null }>(
      'SELECT incarnation, archived, local_path FROM sources WHERE id=$1',
      [sourceId],
    ).then(rows => rows[0] ?? null),
    hostId ? getWorktreeBinding(engine, sourceId, hostId) : Promise.resolve(null),
  ]);
  if (explicitTarget) {
    const hasActiveLocalOwner = Boolean(
      targetRow && !targetRow.archived && binding && hostId
      && binding.source_incarnation === targetRow.incarnation
      && binding.owner_host_id === hostId
      && binding.state === 'active'
      && binding.local_path,
    );
    if (!hasActiveLocalOwner) return;
  }

  const checkPath = resolveValidatedRepoTarget(opts);
  const registeredReal = safeRealpath(targetRow?.local_path);
  const nativeCheck = realpathSync.native(checkPath);
  if (registeredReal && nativeCheck === realpathSync.native(registeredReal)) return;

  const [allSources, allActiveSources] = await Promise.all([
    engine.listAllSources({ includeArchived: true }),
    engine.listAllSources(),
  ]);
  const localEntries = allActiveSources
    .map(source => ({ source, root: safeRealpath(source.local_path) }))
    .filter((entry): entry is { source: typeof allActiveSources[number]; root: string } => entry.root !== null);

  const containing = localEntries
    .filter(entry => {
      const rel = relative(realpathSync.native(entry.root), nativeCheck);
      return rel === '' || !relativeEscapesRoot(rel);
    })
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (containing) {
    const owner = containing.source;
    const ownerContent = await syncContentDirectory(engine, { sourceId: owner.id });
    if (ownerContent) throw syncNotApplicableError(ownerContent, opts);
    const ownerGit = underGitCheckout(containing.root);
    if (owner.id !== sourceId) {
      throwSourceRedirectError(owner.id, ownerGit, opts,
        `Sync path ${checkPath} belongs to source "${owner.id}", not "${sourceId}".`,
        `Syncs registered source "${owner.id}" at its bound directory.`);
    }
    throwSourceRedirectError(owner.id, ownerGit, opts,
      `Sync path ${checkPath} is a subdirectory of registered source "${owner.id}" (${containing.root}), not its registered root.`,
      `Syncs registered source "${owner.id}" at its registered root.`);
  }

  const prefix = checkPath.endsWith(sep) ? checkPath : `${checkPath}${sep}`;
  const childEntries = localEntries.filter(entry => entry.root.startsWith(prefix));
  if (childEntries.length === 1) {
    const child = childEntries[0]!;
    const childContent = await syncContentDirectory(engine, { sourceId: child.source.id });
    if (childContent) throw syncNotApplicableError(childContent, opts);
    const childGit = underGitCheckout(child.root);
    throwSourceRedirectError(child.source.id, childGit, opts,
      `Sync path ${checkPath} encloses registered source "${child.source.id}" (${child.source.local_path}).`,
      `Syncs registered source "${child.source.id}" at its registered subdirectory.`);
  }
  if (childEntries.length > 1) {
    const ids = childEntries.map(e => e.source.id).sort();
    const flags = [
      ...(opts.dryRun ? ['--dry-run'] : []),
      ...(opts.noEmbed ? ['--no-embed'] : []),
      ...(opts.noExtract ? ['--no-extract'] : []),
      ...(opts.noSchemaPack ? ['--no-schema-pack'] : []),
    ];
    const exampleOne = formatArgv(['gbrain', 'sync', ...flags, '--source', ids[0]!]);
    throw opError('source_changed',
      `Sync path ${checkPath} encloses multiple registered sources (${ids.join(', ')}).`,
      `Pick one of the enclosed sources (for example ${exampleOne}; enclosed: ${ids.join(', ')}).`,
      { fix: readOnlySourcesFix('Lists registered sources and their local paths so you can choose a target without changing anything.') });
  }

  const activeIds = new Set(allActiveSources.map(s => s.id));
  const archivedSources = allSources.filter(s => !activeIds.has(s.id));
  if (archivedSources.length > 0) {
    const archivedEntries = archivedSources
      .map(source => ({ source, root: safeRealpath(source.local_path) }))
      .filter((entry): entry is { source: typeof archivedSources[number]; root: string } => entry.root !== null);
    const archivedOwner = archivedEntries
      .filter(entry => {
        const rel = relative(realpathSync.native(entry.root), nativeCheck);
        return rel === '' || !relativeEscapesRoot(rel);
      })
      .sort((a, b) => b.root.length - a.root.length)[0];
    if (archivedOwner) {
      throw opError('source_changed',
        `Sync path ${checkPath} belongs to archived source "${archivedOwner.source.id}".`,
        `Restore source "${archivedOwner.source.id}" with gbrain sources restore ${archivedOwner.source.id} before syncing it, or list sources with gbrain sources list --json.`,
        { fix: readOnlySourcesFix(`Lists registered sources without changing anything (source "${archivedOwner.source.id}" is archived, so no import or registration fix is auto-run).`) });
    }
    const archivedChildren = archivedEntries.filter(entry => entry.root.startsWith(prefix));
    if (archivedChildren.length > 0) {
      const ids = archivedChildren.map(e => e.source.id).sort();
      throw opError('source_changed',
        `Sync path ${checkPath} encloses archived source(s) (${ids.join(', ')}).`,
        `Sync or import an active source path outside the archived directory, or restore an archived source explicitly with gbrain sources restore.`,
        { fix: readOnlySourcesFix('Lists registered sources without changing anything (the requested directory encloses an archived source, so no import or registration fix is auto-run).') });
    }
    const dotSource = readDotfileWalk(checkPath);
    if (dotSource && archivedSources.some(s => s.id === dotSource)) {
      throw opError('source_changed',
        `Sync path ${checkPath} is marked by .gbrain-source for archived source "${dotSource}".`,
        `Restore source "${dotSource}" with gbrain sources restore ${dotSource} before syncing it, or update .gbrain-source.`,
        { fix: readOnlySourcesFix(`Lists registered sources without changing anything (.gbrain-source targets archived source "${dotSource}", so no import or registration fix is auto-run).`) });
    }
  }

  const inGit = inGitCheckout(checkPath);
  const committedGit = inGit && hasTrackedContent(checkPath);
  const keyless = await isKeylessEmbedding(engine, opts.noEmbed);
  const derivedId = deriveUnusedSourceId(checkPath, new Set(allSources.map(s => s.id)));
  const hasNonDefault = allActiveSources.some(s => s.id !== 'default');
  const targetIsContentDir = Boolean(await syncContentDirectory(engine, { sourceId }));
  const defaultGuard = targetIsContentDir && !opts.explicitSource && !hasNonDefault
    ? await assessDefaultWriteGuard(engine) : null;
  const useImportFix = targetIsContentDir && (opts.explicitSource === true || (!hasNonDefault && !defaultGuard?.shouldGuard));
  throwUnregisteredRepoError(checkPath, sourceId, opts, { inGit, committedGit, keyless, useImportFix, derivedId });
}
