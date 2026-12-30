/**
 * Has the upstream been rewritten under this checkout? An automatic publish merges the remote into the local commits
 * and pushes; after a force-push that removed a commit (to purge a page or a secret) the local branch may still hold
 * it, and the merge would bring it back. Before the fetch, upstreamBeforeFetch collects every commit the upstream is
 * recorded at (its reflog, the reflog file's first and last lines, gbrain's own note, and any record the caller adds); after the fetch,
 * upstreamRewrite names a local commit the upstream held then and lacks now, or says there is no record at all.
 * The fetch in between must log ref updates (`-c core.logAllRefUpdates=true`), so the next run has a record.
 * Every publish and merge asks the same with upstreamHeld and upstreamReplaced (assertUpstreamKept for synchronous callers):
 * with a record, it waits for the owner; with none (a first push), it goes on.
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { shellQuote } from '../agent-output.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { git } from './git-run.ts';
import { absGitPath } from './index-restore.ts';
import { normalizeGitRemoteUrl } from './remote-origin.ts';

/** Runs git in the checkout; a non-zero exit outside `expected` throws. */
export type GitRead = (args: string[], ...expected: number[]) => Promise<{ stdout: string }>;

export interface UpstreamRecord { held: string[]; recorded: boolean }

/** One git question at a time, so synchronous and asynchronous callers share one check. */
export type GitAsk<T> = Generator<string[], T, { code: number; stdout: string }>;
export function askSync<T>(ask: GitAsk<T>, git: (args: string[]) => { code: number; stdout: string }): T {
  let step = ask.next();
  while (!step.done) step = ask.next(git(step.value));
  return step.value;
}
export async function askAsync<T>(ask: GitAsk<T>, git: (args: string[]) => Promise<{ code: number; stdout: string }>): Promise<T> {
  let step = ask.next();
  while (!step.done) step = ask.next(await git(step.value));
  return step.value;
}

const isSha = (sha: string) => /^[0-9a-f]{40,64}$/.test(sha) && !/^0+$/.test(sha);
const lines = (out: string) => out.split('\n').map(sha => sha.trim());

/**
 * The newest commit the remote branch is known to have had, kept beside the tracking ref because a reflog expires and
 * `fetch --prune` drops both. While the remote's history is another one, it stays. Every worktree of a repository reads
 * the first one; the second is the ref the Rust engine keeps. A tracking name that is no remote-tracking ref (a remote
 * named by its URL) can't be part of a ref, so its hash is.
 */
const hadRefs = (trackingRef: string): string[] => {
  const name = /:|\/\/|\/\./.test(trackingRef) || !trackingRef.startsWith('refs/remotes/') ? `url-${createHash('sha256').update(trackingRef).digest('hex').slice(0, 32)}` : trackingRef.slice('refs/remotes/'.length);
  return [`refs/gbrain/had/${name}`, `refs/worktree/gbrain/had/${name}`];
};
/**
 * Every note on the remote branch, whoever wrote it, as patterns for git for-each-ref. Beside the two above, each kind in a ref of its own, so that none
 * overwrites another: `known-…` say what the brain's database knows; the Rust engine keeps `had`, `remotes` (what it fetched) and `unknown`
 * (where the local branch was when nobody knew what the remote had had). Once a history is settled, what they say does no harm.
 */
const noted = (trackingRef: string): string[] => ['refs/gbrain/*/', 'refs/worktree/gbrain/*/'].map(kind => hadRefs(trackingRef)[0]!.replace('refs/gbrain/had/', kind));
export function* notedTips(trackingRef: string): GitAsk<string[]> {
  return lines((yield ['for-each-ref', '--format', '%(objectname)', ...noted(trackingRef)]).stdout).filter(isSha);
}
/** Notes what the brain's database knows, before a push looks at the notes: each commit that no other one contains. Older notes go only when a newer one contains them. */
export function* noteFromDatabase(trackingRef: string, known: readonly string[]): GitAsk<void> {
  const own = hadRefs(trackingRef)[1]!, quietly = ['-c', 'core.hooksPath=/dev/null', 'update-ref'];
  const before = new Map(lines((yield ['for-each-ref', '--format', '%(refname) %(objectname)', own.replace('/had/', '/known-*/')]).stdout).filter(Boolean).map(line => line.split(' ') as [string, string]));
  const all = [...new Set([...known, ...before.values()])];
  if (!all.length) return;
  const here = lines((yield ['rev-list', '--no-walk', '--ignore-missing', ...all]).stdout).filter(isSha);
  const newest = here.length > 1 ? lines((yield ['merge-base', '--independent', ...here]).stdout).filter(isSha) : here;
  const refs = new Map(newest.map(sha => [own.replace('/had/', `/known-${sha}/`), sha]));
  let areThere = refs.size > 0;
  for (const [ref, sha] of refs) if (!before.has(ref)) areThere = (yield [...quietly, ref, sha]).code === 0 && areThere;
  if (areThere) for (const [ref, sha] of before) if (!refs.has(ref) && here.includes(sha)) yield [...quietly, '-d', ref];
}
/** Before another engine takes over: every worktree of the repository can read what the Rust engine noted in this one, on every branch. */
export function* shareNotes(): GitAsk<void> {
  const own = (yield ['for-each-ref', '--format', '%(objectname) %(refname)', ...['had', 'remotes', 'unknown'].map(kind => `refs/worktree/gbrain/${kind}`)]).stdout;
  for (const line of lines(own).filter(Boolean)) {
    const [sha, ref] = line.split(' ') as [string, string];
    yield ['-c', 'core.hooksPath=/dev/null', 'update-ref', ref.replace('refs/worktree/gbrain/', 'refs/gbrain/rust-'), sha];
  }
}
/** Notes `sha` as what the remote branch has; a note that fails costs only the record. */
export function* noteUpstream(trackingRef: string, sha: string): GitAsk<void> {
  for (const ref of hadRefs(trackingRef)) yield ['-c', 'core.hooksPath=/dev/null', 'update-ref', ref, sha];
}

/** A repository by its host and path, whatever the scheme, user, port or ending of the URL. */
const repositoryName = (url: string) => normalizeGitRemoteUrl(url).replace(/^([^/:]+):\d+\//, '$1/') || url;
/** Whether no push to `remote` reaches the repository it is fetched from: what a push put elsewhere says nothing about what the fetched repository has. */
export function* pushesElsewhere(remote: string): GitAsk<boolean> {
  const fetched = (yield ['remote', 'get-url', '--', remote]).stdout.trim();
  return !(yield ['remote', 'get-url', '--push', '--all', '--', remote]).stdout.trim().split('\n').some(url => repositoryName(url.trim()) === repositoryName(fetched));
}

/** Every commit the remote branch behind `trackingRef` is recorded at: its reflog, the reflog file's first and last lines, and gbrain's own note. */
function* loggedTips(trackingRef: string, onlyFetched = false): GitAsk<string[]> {
  const had = yield* notedTips(trackingRef);
  if (onlyFetched) return [...had, ...(yield ['log', '-g', '-n', '1000', '--format=%H %gs', trackingRef, '--']).stdout.split('\n')
    .filter(line => !line.includes(' update by push')).map(line => line.split(' ')[0]!)].filter(isSha);
  const logged = lines((yield ['log', '-g', '-n', '1000', '--format=%H', trackingRef, '--']).stdout);
  let reflog = '';
  try {
    const fd = openSync((yield ['rev-parse', '--path-format=absolute', '--git-path', `logs/${trackingRef}`]).stdout.trim(), 'r');
    try {
      const size = fstatSync(fd).size;
      const first = Buffer.alloc(Math.min(size, 512));
      const tail = Buffer.alloc(Math.min(size, 262_144));
      readSync(fd, first, 0, first.length, 0);
      readSync(fd, tail, 0, tail.length, size - tail.length);
      reflog = `${first.toString('utf8').split('\n')[0]}\n${tail.toString('utf8')}`;
    } finally { closeSync(fd); }
  } catch { /* silent-read-ok: no reflog file (a reftable repository, or no reflog); git log -g and the note above still answer */ }
  const columns = reflog.split('\n').flatMap(line => line.split(' ').slice(0, 2));
  return [...logged, ...columns, ...had].filter(isSha);
}

/** Every commit the remote branch behind `trackingRef` is known to have had, the tracking ref's own included. */
export function* upstreamHeld(trackingRef: string, remote: string): GitAsk<string[]> {
  if (yield* pushesElsewhere(remote)) return [...new Set(yield* loggedTips(trackingRef, true))];
  const now = (yield ['rev-parse', '--verify', '-q', `${trackingRef}^{commit}`]).stdout.trim();
  return [...new Set([now, ...yield* loggedTips(trackingRef)].filter(isSha))];
}

export async function upstreamBeforeFetch(read: GitRead, alsoRecorded: readonly string[] = []): Promise<UpstreamRecord> {
  const upstreamFull = (await read(['rev-parse', '--symbolic-full-name', '@{upstream}'])).stdout.trim();
  const branch = (await read(['symbolic-ref', '-q', 'HEAD'], 1)).stdout.trim();
  const remote = branch && (await read(['for-each-ref', '--format=%(upstream:remotename)', branch])).stdout.trim();
  const ask = async (args: string[]) => ({ code: 0, ...await read(args, 1, 2, 128) });
  const elsewhere = Boolean(remote) && remote !== '.' && await askAsync(pushesElsewhere(remote), ask);
  const recorded = [...await askAsync(loggedTips(upstreamFull, elsewhere), ask), ...alsoRecorded].filter(isSha);
  const preFetch = elsewhere ? '' : (await read(['rev-parse', '--verify', '-q', '@{upstream}^{commit}'], 1)).stdout.trim();
  const unlogged = ['false', 'no', 'off', '0'].includes((await read(['config', '--get', 'core.logAllRefUpdates'], 1)).stdout.trim().toLowerCase());
  return { held: [...new Set([preFetch, ...recorded].filter(isSha))], recorded: recorded.length > 0 || (isSha(preFetch) && !unlogged) };
}

/** What a remote branch had and does not have any more. */
export interface UpstreamReplaced {
  /** Where the remote branch is now; null when it is gone. */
  there: string | null;
  /** The newest commit of the local branch that the remote had and lacks now. */
  last: string;
  /** The local branch's commit when this was found. */
  head: string;
  /** Local commits made after `last`; null when commits the remote had lie among them, so no one command keeps just the new ones. */
  since: number | null;
}

/** Whether sending or merging `head` would bring back commits the remote had (`held`) and lacks now that it is at `there`. */
export function* upstreamReplaced(there: string | null, head: string, held: readonly string[]): GitAsk<UpstreamReplaced | null> {
  if (!there) {
    for (const sha of held) if ((yield ['merge-base', sha, head]).code === 0) return { there, last: sha, head, since: null };
    return null;
  }
  const listed = function* (...args: string[]): GitAsk<string[]> {
    const out = yield ['rev-list', ...args];
    if (out.code !== 0) throw opError('git_unavailable', `git rev-list could not compare ${head} with ${there}, so nothing was sent or merged.`, 'Run git fsck in the checkout, fix what git reports, then retry.');
    return lines(out.stdout).filter(Boolean);
  };
  const onlyHere = yield* listed('--topo-order', head, `^${there}`);
  const tips = held.filter(sha => sha !== there);
  if (!onlyHere.length || !tips.length) return null;
  const old = new Set(yield* listed('--ignore-missing', `^${there}`, ...tips));
  const last = onlyHere.find(sha => old.has(sha));
  if (!last) return null;
  const since = yield* listed(head, `^${last}`, `^${there}`);
  // Commits up to one that is only known to have been here may never have been sent, so no command may leave them out.
  const wasHere = (yield ['for-each-ref', '--format', '%(refname)', '--contains', last, 'refs/worktree/gbrain/unknown', 'refs/gbrain/rust-unknown']).stdout.trim() !== '';
  return { there, last, head, since: wasHere || since.some(sha => old.has(sha)) ? null : since.length };
}

/** The refusal for a remote whose history was replaced: what happened, and the owner's two ways on. */
export interface UpstreamBranch {
  root: string; branch: string; remote: string; mergeRef: string; trackingRef: string;
  /** The remote branch is one the caller named (`--branch`), not the local branch's own upstream. */
  named?: boolean;
}
export function upstreamReplacedError(at: Omit<UpstreamBranch, 'trackingRef'>, r: UpstreamReplaced): OperationError {
  const name = `${at.remote}/${at.mergeRef.replace(/^refs\/heads\//, '')}`;
  const back = r.there
    ? ['gbrain', 'git', 'commit-push', '--push-only', '--keep-checkout', '--scan-secrets', '--path', at.root, ...(at.named ? ['--branch', at.mergeRef.replace(/^refs\/heads\//, '')] : []), '--expect-remote', r.there]
    : ['git', '-C', at.root, 'push', at.remote, `${r.head}:${at.mergeRef}`];
  const over = r.there && r.since !== null && !at.named ? ['git', '-C', at.root, 'rebase', '--onto', r.there, r.last, at.branch] : null;
  const what = r.there
    ? `The history of ${name} was replaced: it doesn't have the commit ${r.last} any more, and ${at.root} still does. Sending or merging would bring back what somebody took out there, so gbrain does neither. Saves go on here, and nothing is lost.`
    : `${name} was there and is gone, so nothing is sent: that could bring back what somebody took out. Saves go on in ${at.root}, and nothing is lost.`;
  const takeOver = over ? `To take over the new history, run ${shellQuote(over)}. It keeps the ${r.since} commit(s) made here since.`
    : r.there ? `To take over the new history, bring the branch to ${r.there} yourself, with what was saved here since.` : '';
  const how = r.there ? `${takeOver} Or, if what was taken out should be there again, run ${shellQuote(back)}.` : `If the branch should be there again, run ${shellQuote(back)} once.`;
  return opError('upstream_rewritten', what, `Ask the owner first. ${how}`, { detail: JSON.stringify({ upstream: name, ...r }),
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, argv: over ?? (r.there ? ['git', '-C', at.root, 'log', '--oneline', `${r.there}..${at.branch}`] : back),
      why: over ? 'Takes over the history the remote has now and keeps the commits made here since.' : r.there ? 'Read-only: lists the commits this checkout has and the remote does not.' : 'Creates the branch again with this checkout\'s history, and with what somebody took out by deleting it.',
      user_message: `${what} ${how}`, docs: 'docs/guides/shared-checkout-git.md#upstream_rewritten' } });
}

const REPLACED_STATE_NAME = 'brain-upstream-replaced.json';

/** Records what was found, for doctor and the source's status, and returns the refusal. */
export function refuseReplaced(at: UpstreamBranch, r: UpstreamReplaced): OperationError {
  askSync(noteUpstream(at.trackingRef, r.last), args => git(at.root, args));
  if (at.named) return upstreamReplacedError(at, r);
  const tracking = git(at.root, ['rev-parse', '--verify', '-q', at.trackingRef]).stdout.trim();
  try { writeFileSync(absGitPath(at.root, REPLACED_STATE_NAME), JSON.stringify({ at, r, tracking, since: new Date().toISOString() })); } catch { /* the refusal itself says it */ }
  return upstreamReplacedError(at, r);
}

/** A replaced remote history nobody has settled yet, with the refusal that names the ways on; null once the local branch lacks what was taken out, or the remote has it again. */
export function readUpstreamReplaced(root: string): { since: string; branch: string; refusal: OperationError; settle?: string } | null {
  try {
    const path = absGitPath(root, REPLACED_STATE_NAME);
    if (!existsSync(path)) return null;
    const { at, r, tracking, since } = JSON.parse(readFileSync(path, 'utf8')) as { at: UpstreamBranch; r: UpstreamReplaced; tracking: string; since: string };
    const has = (sha: string, tip: string) => git(root, ['merge-base', '--is-ancestor', sha, tip]).code === 0;
    const now = git(root, ['rev-parse', '--verify', '-q', at.trackingRef]).stdout.trim();
    if (!has(r.last, at.branch) || (now !== tracking && has(r.last, now))) return null;
    // Pushing a deleted branch back leaves no trace here when nothing was saved since; gbrain's own push asks the remote.
    const unseen = !r.there && git(root, ['rev-parse', '--verify', '-q', `refs/heads/${at.branch}`]).stdout.trim() === now;
    return { since, branch: at.branch, refusal: upstreamReplacedError({ ...at, root }, r),
      ...(unseen ? { settle: `If the branch is there again already, run ${shellQuote(['gbrain', 'git', 'commit-push', '--push-only', '--keep-checkout', '--path', root])}: it checks and ends this message.` } : {}) };
  } catch { return null; } // silent-read-ok: the parked effect's own code still says it, and the next push refuses and writes the file again
}
export function clearUpstreamReplaced(root: string): void { rmSync(absGitPath(root, REPLACED_STATE_NAME), { force: true }); }

/**
 * Throws unless `head` can be sent to, or merged with, the remote branch at `there` (null: the remote has no such branch)
 * without bringing back what the remote had and lacks now; otherwise notes `there` as what it has. In a shallow clone the
 * missing history may only not be here: `fetchAll` brings it before the remote's history counts as replaced, and says whether it could.
 */
export function assertUpstreamKept(at: UpstreamBranch, there: string | null, head: string, held: readonly string[], fetchAll: () => boolean): void {
  const ask = (args: string[]) => git(at.root, args);
  let replaced = askSync(upstreamReplaced(there, head, held), ask);
  if (replaced?.there && ask(['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true') {
    const fetched = fetchAll();
    replaced = askSync(upstreamReplaced(there, head, held), ask);
    if (replaced && !fetched) throw opError('push_unconfirmed', `${at.root} is a shallow clone, and the rest of the history of ${at.remote} could not be fetched, so nothing was sent or merged.`,
      `Try again when ${at.remote} can be reached, or run ${shellQuote(['git', '-C', at.root, 'fetch', '--unshallow', at.remote])}.`, { detail: head, retryable: true });
  }
  if (replaced) throw refuseReplaced(at, replaced);
  if (there) askSync(noteUpstream(at.trackingRef, there), ask);
}

/** Why this checkout must not publish on its own, and (when the remote's history was replaced) the owner's ways on; null when it may. */
export async function upstreamRewrite(read: GitRead, before: UpstreamRecord, at: Omit<UpstreamBranch, 'trackingRef'>, targetHead: string, oldHead: string): Promise<{ reason: string; ways?: OperationError } | null> {
  const name = `${at.remote}/${at.mergeRef.replace(/^refs\/heads\//, '')}`;
  const replaced = await askAsync(upstreamReplaced(targetHead, oldHead, before.held), async args => ({ code: 0, ...await read(args) }));
  if (replaced) return { reason: `${name} no longer contains ${replaced.last}, which it held before: its history was rewritten (a force-push), and publishing would merge back the commits the rewrite removed.`, ways: upstreamReplacedError(at, replaced) };
  if (!before.recorded) return { reason: `gbrain has no record of what ${name} held before this fetch (no reflog entry and no completed refresh), so it cannot tell a force-push from local commits.` };
  return null;
}
