/**
 * #13737: what a Git checkout holds that a fresh clone would not have. `gbrain sources reclone` deletes the old checkout, and
 * the manifest it compares covers only the bytes on disk of the files Git tracks. Reads only: it names what it finds, and
 * the caller refuses. Not covered: files Git ignores, commits only the reflog still names, and commits of the checked-out
 * branch whose files equal the clone's.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { execFileSync } from '../spawn.ts';
import { gitChildEnv } from '../git-env.ts';
import { GIT_ENV, durableSsrfFlags } from '../git-transport.ts';
import { hardenedGitSync, unbornHead } from '../hardened-git.ts';
import { opError } from '../ops/contract.ts';
import { isPhysicalRootMetadata } from './root-metadata.ts';
import { GIT_LIMITS, detectManifestScope, manifestSkips } from './worktree-manifest.ts';

/** Reads the object ids of the branches and tags a remote has now; null when it can't be read. */
export type RemoteTips = (url: string) => ReadonlySet<string> | null;

/** The copies a redacting push keeps for 7 days (git/redact-unpushed.ts): the branch already holds the same commits without the secrets. */
const REDACT_BACKUP_REFS = 'refs/gbrain/backup/redact-';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function readRemoteTips(url: string): ReadonlySet<string> | null {
  try {
    const out = execFileSync('git', [...durableSsrfFlags(), 'ls-remote', '--heads', '--tags', '--', url],
      { cwd: '/', env: gitChildEnv({ ...GIT_ENV }), stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: GIT_LIMITS.maxBytes, encoding: 'utf8' });
    return new Set(out.split('\n').filter(Boolean).map(line => line.slice(0, line.indexOf('\t'))));
  } catch { return null; }
}

/**
 * One name for each thing only `root` holds; empty when there is none, and for a directory without Git, whose manifest
 * covers every file. `url` is the repository the fresh clone comes from. It is asked only when the checkout has a branch
 * or tag besides the checked-out one, because a tracking ref here can name a branch the remote has since lost. That comes
 * first and everything here is read after it, so that a slow remote doesn't leave time for a change nobody sees.
 */
export function workOnlyInCheckout(root: string, url: string | null, remoteTips: RemoteTips = readRemoteTips): string[] {
  const canonical = realpathSync(root);
  if (detectManifestScope(canonical) !== 'git') return [];
  const read = (args: string[], matchCase = false): string => {
    const run = hardenedGitSync(canonical, args, { ...GIT_LIMITS, matchCase });
    if (!run.ok) throw unreadable(canonical);
    return run.stdout.toString('utf8');
  };
  const tips = namedRefs(readRefs(read)).length && url ? remoteTips(url) : null;
  const history = [...localRefs(read, readRefs(read), tips ?? new Set()), ...otherWorkingCopies(read)];
  const staged = stagedOnly(canonical, read);
  const notGbrains = (rel: string) => rel !== '' && rel !== '.gbrain-managed' && !isPhysicalRootMetadata(basename(rel));
  // The manifest can't compare a file in a folder named like one of gbrain's markers, so one in Git is named too.
  const uncompared = read(['ls-files', '-z', '--cached']).split('\0').filter(rel => notGbrains(rel) && manifestSkips(rel));
  const caseSensitive = !existsSync(join(canonical, '.GIT'));
  const files = read(['ls-files', '-z', '--others', '--exclude-standard'], caseSensitive).split('\0').filter(notGbrains);
  return [...files, ...uncompared, ...staged, ...history];
}

/** Files whose staged content is neither the last commit's nor the one on disk. */
function stagedOnly(canonical: string, read: (args: string[]) => string): string[] {
  const fields = read(['diff-index', '--cached', '-z', unbornHead(canonical) ? EMPTY_TREE : 'HEAD']).split('\0');
  const only: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, , , staged, status] = fields[i]!.split(' '), rel = fields[i + 1]!;
    if (status === 'D' || isPhysicalRootMetadata(basename(rel))) continue;
    const onDisk = hardenedGitSync(canonical, ['hash-object', '--no-filters', '--', rel], GIT_LIMITS);
    if (!onDisk.ok || onDisk.stdout.toString('utf8').trim() !== staged) only.push(`the staged version of ${rel}`);
  }
  return only;
}

/** `git worktree add` keeps the other folder's HEAD, index and commits in this checkout's `.git`. */
function otherWorkingCopies(read: (args: string[]) => string): string[] {
  const linked = join(read(['rev-parse', '--absolute-git-dir']).trim(), 'worktrees');
  if (!existsSync(linked)) return [];
  return readdirSync(linked).map(name => {
    let path = join(linked, name);
    try { path = dirname(readFileSync(join(path, 'gitdir'), 'utf8').trim()); } catch { /* damaged: name Git's own record */ }
    return `the history of the linked working copy ${path}`;
  });
}

interface LocalRef { checkedOut: boolean; oid: string; type: string; ref: string; upstream: string; symref: string }
const readRefs = (read: (args: string[]) => string): LocalRef[] =>
  read(['for-each-ref', '--format', '%(HEAD)%(objectname) %(objecttype) %(refname) %(upstream) %(symref)']).split('\n').filter(Boolean).map(line => {
    const [oid, type, ref, upstream, symref] = line.slice(1).split(' ') as [string, string, string, string, string];
    return { checkedOut: line[0] === '*', oid, type, ref, upstream, symref };
  });

/** Every ref but the stash, the checked-out branch and the remote-tracking ref it follows, which is left with that branch. */
function namedRefs(refs: LocalRef[]): LocalRef[] {
  const upstream = refs.find(r => r.checkedOut)?.upstream ?? '';
  const followed = upstream.startsWith('refs/remotes/') ? upstream : null;
  return refs.filter(r => !r.checkedOut && !r.symref && r.ref !== followed && r.ref !== 'refs/stash' && !r.ref.startsWith(REDACT_BACKUP_REFS));
}

/**
 * Stashes, and branches, tags and other refs the remote doesn't have now. A remote-tracking ref counts too: once the remote
 * lost that branch, it can be the last copy.
 */
function localRefs(read: (args: string[]) => string, refs: LocalRef[], tips: ReadonlySet<string>): string[] {
  const stash = refs.some(r => r.ref === 'refs/stash') ? ['a Git stash'] : [];
  const pushed = [...new Set(refs.filter(r => r.type === 'commit' && tips.has(r.oid)).map(r => r.oid))];
  // A tag object or a tagged file is only on the remote when the remote names it; commits may also be inside a branch it has.
  const only = namedRefs(refs).filter(r => !tips.has(r.oid) && (r.type !== 'commit' || !pushed.length || read(['rev-list', '-1', '--stdin', r.oid, '--not', ...pushed]).trim() !== ''));
  return [...stash, ...only.map(({ ref }) => ref.startsWith('refs/heads/') ? `commits on branch ${ref.slice('refs/heads/'.length)}` : ref.startsWith('refs/tags/') ? `the tag ${ref.slice('refs/tags/'.length)}`
    : ref.startsWith('refs/remotes/') ? `commits of ${ref.slice('refs/remotes/'.length)}, which the remote no longer has` : ref)];
}

const unreadable = (canonical: string) => opError('writer_manifest_unsafe', 'Git could not list what only this checkout holds.',
  `Git could not read the untracked files, the index or the branches of ${canonical}, so it was not replaced. Run git -C ${canonical} status, repair what it reports, then run the step again.`);
