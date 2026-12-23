/**
 * #6693: a page write refused because its canonical file differs from the
 * database is usually another agent's committed Git change that managed sync
 * has not imported yet, not a hand edit. That case is told apart here, from
 * Git alone and read-only: the file on disk is exactly the blob `HEAD` holds
 * for its path (nothing uncommitted), and that blob is not the one the
 * source's last imported commit (`sources.last_commit`) holds, or no import
 * is recorded yet. Any Git failure (no repository, a commit that no longer
 * exists, a path Git cannot resolve) answers false, so the write keeps the
 * ordinary drift refusal.
 *
 * The refusal stays `source_changed` / `file_database_drift` (every reader of
 * drift keeps working) and carries reason `pending_import`, which the
 * coordinator records as the receipt's `error_detail.origin`. A refused
 * `remember` gets one replay attempt from the first managed sync that
 * imports the file (`replayImportedRemembers`, repair/failed-writes.ts); any other write
 * is resubmitted by its caller after that sync.
 */
import { spawn } from '../spawn.ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import { gitChildEnv } from '../git-env.ts';
import { HARDENED_GIT_ARGS, NO_LAZY_FETCH_ENV } from '../hardened-git.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { relativeEscapesRoot } from '../path-confine.ts';
import { PENDING_IMPORT_MESSAGE, PENDING_IMPORT_OWNER } from './verb-errors.ts';

export const PENDING_IMPORT = 'pending_import';
/** #6693: the receipt origin of a write refused because sync holds the page's file (heldFileRefusal). */
export const SYNC_HELD = 'sync_held';

const GIT_TIMEOUT_MS = 30_000;
/** #7436: how long a Git child the check ended with SIGTERM gets before its process group is sent SIGKILL. */
export const GIT_KILL_GRACE_MS = 2_000;

/**
 * #7436: one Git command of the check, awaited (never a synchronous spawn, which stopped the whole write owner) and ended with
 * the preparation: when `signal` aborts (the consumer aborts it at the preparation deadline) or the command passes
 * GIT_TIMEOUT_MS, the call rejects at once and the command's process group gets SIGTERM, then SIGKILL after
 * GIT_KILL_GRACE_MS, so no Git process outlives the request that started it.
 */
function gitRead(root: string, args: string[], signal?: AbortSignal): Promise<string> {
  return gitBytes(root, args, signal).then(out => out.toString('utf8'));
}

/** #8826: gitRead's stdout as bytes, for an answer that must not be decoded lossily. GST-2331: a partial clone fetches nothing for it. */
export function gitBytes(root: string, args: string[], signal?: AbortSignal, input?: string | Buffer, maxBytes?: number, extraEnv?: NodeJS.ProcessEnv): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const group = process.platform !== 'win32';
    const child = spawn('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', root, ...args], {
      env: gitChildEnv(extraEnv ? { ...NO_LAZY_FETCH_ENV, ...extraEnv } : NO_LAZY_FETCH_ENV),
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      detached: group,
    });
    const kill = (name: NodeJS.Signals) => { try { if (group && child.pid) process.kill(-child.pid, name); else child.kill(name); } catch { /* already gone */ } };
    const stdout: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const settle = (error: unknown, value = Buffer.alloc(0)) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) { resolve(value); return; }
      if (child.exitCode === null && child.signalCode === null) {
        kill('SIGTERM');
        setTimeout(() => kill('SIGKILL'), GIT_KILL_GRACE_MS).unref();
      }
      reject(error);
    };
    const onAbort = () => settle(signal!.reason);
    const timer = setTimeout(() => settle(new Error(`git ${args[0]} did not finish within ${GIT_TIMEOUT_MS} ms`)), GIT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!child.stdout) { settle(new Error(`git ${args[0]} stdout unavailable`)); return; }
    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        settle(new Error(`git ${args[0]} output exceeded ${maxBytes} bytes`));
        return;
      }
      stdout.push(chunk);
    });
    child.on('error', error => settle(error));
    child.on('close', code => settle(code === 0 ? undefined : Object.assign(new Error(`git ${args[0]} exited ${code}`), { exitCode: code }), Buffer.concat(stdout)));
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* child closed stdin early */ });
      child.stdin.end(input);
    }
  });
}

/**
 * Whether the file at `path` (inside the source checkout `root`) is a committed change the source has not imported yet.
 * #7436: `signal` is the preparation's cancellation; when it aborts, the Git command in flight is killed and the check
 * rejects with its reason instead of answering, so the preparation stops.
 */
export async function committedPendingImport(engine: BrainEngine, sourceId: string, root: string, path: string, signal?: AbortSignal): Promise<boolean> {
  const [source] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [sourceId]);
  const rel = `./${relative(root, path).split(sep).join('/')}`;
  try {
    const head = await committedBlob(root, path, signal);
    if (!head) return false;
    if (!source?.last_commit) return true;
    await gitRead(root, ['cat-file', '-e', `${source.last_commit}^{commit}`], signal);
    let imported = '';
    try { imported = (await gitRead(root, ['rev-parse', '--verify', '--quiet', `${source.last_commit}:${rel}`], signal)).trim(); } catch (error) {
      if (signal?.aborted) throw error;
      imported = '';
    }
    return imported !== head;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return false;
  }
}

/** The blob id HEAD holds at `path` (inside `root`), or null when HEAD has no entry there or Git cannot read it. Rejects only when `signal` aborts. */
export async function headBlob(root: string, path: string, signal?: AbortSignal): Promise<string | null> {
  return quiet(gitRead(root, ['rev-parse', '--verify', '--quiet', `HEAD:./${relative(root, path).split(sep).join('/')}`], signal), signal);
}

const HEAD_ABSENT_TIMEOUT_MS = 3_000;

/**
 * #11404: fail-closed check for whether `path` (inside `root`) is absent from `HEAD` (or from `commit`).
 * Compares against `git ls-tree -r -z --name-only HEAD` using both exact and NFC case-folded
 * matching so case-insensitive / NFD-normalizing filesystems (APFS) never treat a HEAD-tracked
 * alias as absent. Bounded by a short timeout and fails closed on any git error.
 */
export async function isHeadPathAbsent(root: string, path: string, signal?: AbortSignal, commit = 'HEAD'): Promise<boolean> {
  const rawRel = relative(root, path);
  if (!rawRel || rawRel === '.' || relativeEscapesRoot(rawRel)) return false;
  const rel = rawRel.split(sep).join('/');
  const normTarget = rel.normalize('NFC').toLowerCase();
  const timer = AbortSignal.timeout(HEAD_ABSENT_TIMEOUT_MS);
  const effective = signal ? AbortSignal.any([signal, timer]) : timer;
  try {
    const out = await gitRead(root, ['ls-tree', '-r', '-z', '--name-only', commit], effective);
    if (!out) return true;
    for (const entry of out.split('\0')) {
      if (!entry) continue;
      if (entry === rel || entry.normalize('NFC').toLowerCase() === normTarget) return false;
    }
    return true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/** The bytes of blob `blob` in `root`'s repository as text, or null when Git cannot read it. */
export async function blobText(root: string, blob: string, signal?: AbortSignal): Promise<string | null> {
  return gitRead(root, ['cat-file', 'blob', blob], signal).then(out => out, error => { if (signal?.aborted) throw error; return null; });
}

function blobContainsLines(
  root: string,
  blob: string,
  needed: Set<string>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (needed.size === 0) return Promise.resolve(true);
  let maxNeeded = 0;
  for (const line of needed) if (line.length > maxNeeded) maxNeeded = line.length;
  return new Promise<boolean>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const group = process.platform !== 'win32';
    const child = spawn('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', root, 'cat-file', 'blob', blob], {
      env: gitChildEnv(NO_LAZY_FETCH_ENV),
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: group,
    });
    const kill = (name: NodeJS.Signals) => { try { if (group && child.pid) process.kill(-child.pid, name); else child.kill(name); } catch { /* already gone */ } };
    let settled = false;
    const settle = (value: boolean, err?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (child.exitCode === null && child.signalCode === null) {
        kill('SIGTERM');
        setTimeout(() => kill('SIGKILL'), GIT_KILL_GRACE_MS).unref();
      }
      if (err !== undefined) reject(err);
      else resolve(value);
    };
    const onAbort = () => settle(false, signal!.reason);
    const timer = setTimeout(() => settle(false), GIT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!child.stdout) { settle(false); return; }
    const decoder = new TextDecoder('utf-8');
    let carry = '';
    let skipLine = false;
    const checkLine = (raw: string) => {
      if (skipLine) { skipLine = false; carry = ''; return; }
      const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (needed.delete(clean) && needed.size === 0) settle(true);
    };
    const feed = (text: string) => {
      let start = 0;
      while (!settled) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          if (!skipLine) {
            carry += text.slice(start);
            if (carry.length > maxNeeded + 1) {
              carry = '';
              skipLine = true;
            }
          }
          break;
        }
        if (skipLine) {
          skipLine = false;
          carry = '';
        } else {
          if (carry.length + (nl - start) <= maxNeeded + 1) {
            checkLine(carry + text.slice(start, nl));
          }
          carry = '';
        }
        start = nl + 1;
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      feed(decoder.decode(chunk, { stream: true }));
    });
    child.on('error', () => settle(false));
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) { settle(false); return; }
      const tail = decoder.decode();
      if (tail.length > 0) feed(tail);
      if (!settled && !skipLine) checkLine(carry);
      settle(needed.size === 0);
    });
  });
}

/**
 * #8896 / #13043: whether every line of `published` already exists in HEAD's blob at `path`
 * or was rendered by gbrain (`rendered`). Streams `git cat-file blob` in bounded memory and
 * stops as soon as all non-rendered lines are found, avoiding full-blob buffering on segmented
 * pages. Fails closed when HEAD has no blob or Git cannot read it.
 */
export async function addsOnlyPageWrite(
  root: string,
  path: string,
  published: string,
  rendered: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const blob = await headBlob(root, path, signal);
  if (blob === null) return false;
  const renderedLines = new Set(rendered.split(/\r?\n/));
  const needed = new Set<string>();
  for (const line of published.split(/\r?\n/)) {
    if (!renderedLines.has(line)) needed.add(line);
  }
  if (needed.size === 0) return true;
  return blobContainsLines(root, blob, needed, signal);
}

/**
 * The blob id HEAD holds at `path` when the working-tree file there is exactly that blob (`hash-object` applies the
 * path's clean filters, as `git add` would); null when the file differs, is absent, or HEAD has no entry there.
 */
export async function committedBlob(root: string, path: string, signal?: AbortSignal): Promise<string | null> {
  const head = await headBlob(root, path, signal);
  if (!head) return null;
  return await quiet(gitRead(root, ['hash-object', '--', `./${relative(root, path).split(sep).join('/')}`], signal), signal) === head ? head : null;
}

/**
 * #13043: exact raw bytes of `path` in the parent of the newest commit touching `path`
 * (bounded by `maxBytes`), used during strict canonical Git crash replay to prove the
 * pre-write kept-import file when its DB checkpoint rolled back with the transaction.
 */
export async function committedParentBlobBytes(
  root: string,
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const rel = relative(root, path).split(sep).join('/');
  if (relativeEscapesRoot(rel)) return null;
  const commit = await quiet(gitRead(root, ['rev-list', '-1', 'HEAD', '--', `:(literal)${rel}`], signal), signal);
  if (!commit) return null;
  try {
    return await gitBytes(root, ['cat-file', 'blob', `${commit}^:./${rel}`], signal, undefined, maxBytes);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/**
 * The newest commit after `from` (to HEAD) that touched `path`: the door commit of a strict publication that landed
 * before its row; null when no commit in that range touched it, or when Git cannot read it.
 */
export async function landedCommit(root: string, from: string | null, path: string): Promise<string | null> {
  return quiet(gitRead(root, ['rev-list', '-1', from ? `${from}..HEAD` : 'HEAD', '--', `:(literal)${relative(root, path).split(sep).join('/')}`]));
}

/** #8755: whether the index holds unmerged stages for `path` (a conflict); null when Git cannot read it. */
export async function unmergedPath(root: string, path: string, signal?: AbortSignal): Promise<boolean | null> {
  return gitRead(root, ['ls-files', '-u', '-z', '--', `:(literal)${relative(root, path).split(sep).join('/')}`], signal)
    .then(out => out.length > 0, error => { if (signal?.aborted) throw error; return null; });
}

/**
 * #8755: the absolute paths of the markers a merge, cherry-pick, revert or rebase in progress leaves in `root`'s git dir
 * (MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, sequencer, rebase-merge, rebase-apply), and #8826 a bisect (BISECT_LOG) or a
 * squash merge not yet committed (SQUASH_MSG, the only marker it leaves); null when Git cannot name them. The caller checks
 * which exist. All of them live in the per-worktree git dir, which Git prints absolute and symlink-resolved, so a root
 * reached through a symlink still names the real markers. #8826: the answer is read as bytes; one that is not valid UTF-8,
 * or is not exactly one line (only its trailing newline is stripped) naming an absolute path that exists as a directory,
 * answers null. A `cherry-pick -n` leaves no marker; adoption commits only its own path (`git commit --only`).
 */
export async function operationMarkerPaths(root: string, signal?: AbortSignal): Promise<string[] | null> {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'SQUASH_MSG'];
  let out: string;
  try { out = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await gitBytes(root, ['rev-parse', '--absolute-git-dir'], signal)); }
  catch (error) { if (signal?.aborted) throw error; return null; }
  const dir = out.endsWith('\n') ? out.slice(0, -1) : '';
  if (!dir || dir.includes('\n') || !isAbsolute(dir)) return null;
  try { if (!statSync(dir).isDirectory()) return null; } catch { return null; }
  return markers.map(marker => join(dir, marker));
}

/** #8824: the full message of `commit` in `root`'s repository, or null when Git cannot read it. */
export async function commitMessage(root: string, commit: string): Promise<string | null> {
  return gitRead(root, ['log', '-1', '--format=%B', commit]).catch(() => null);
}

/** GST-2579: the newest commit (from HEAD) that touched `path`, with its author and author date; null when none did or Git cannot read it. */
export async function lastCommitOf(root: string, path: string): Promise<{ sha: string; author: string; date: string } | null> {
  const out = await quiet(gitRead(root, ['log', '-1', '--no-show-signature', '--format=%H%x00%an%x00%aI', 'HEAD', '--', `:(literal)${relative(root, path).split(sep).join('/')}`]));
  const [sha = '', author = '', date = ''] = (out ?? '').split('\0');
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? { sha, author, date } : null;
}

/** #8824: the first parent of `commit` in `root`'s repository, or null when it has none or Git cannot read it. */
export async function commitParent(root: string, commit: string): Promise<string | null> {
  return quiet(gitRead(root, ['rev-parse', '--verify', '--quiet', `${commit}^`]));
}

/** #8824: the blob id `rev` holds at `path` (inside `root`), or null when it has no entry there or Git cannot read it. */
export async function blobAt(root: string, rev: string, path: string, signal?: AbortSignal): Promise<string | null> {
  return quiet(gitRead(root, ['rev-parse', '--verify', '--quiet', `${rev}:./${relative(root, path).split(sep).join('/')}`], signal), signal);
}

/** #8759: the text of `path` as `commit` holds it, or null when Git cannot read it there. */
export async function fileAtCommit(root: string, commit: string, path: string, signal?: AbortSignal): Promise<string | null> {
  return gitRead(root, ['show', `${commit}:./${relative(root, path).split(sep).join('/')}`], signal).catch(error => { if (signal?.aborted) throw error; return null; });
}

/** The commit HEAD names in `root`, or null on an unborn branch or when Git cannot read it. */
export async function headCommit(root: string, signal?: AbortSignal): Promise<string | null> {
  return quiet(gitRead(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal), signal);
}

/**
 * GST-5715: distinguishes a live HEAD commit, a verified unborn branch (`symbolic-ref HEAD` succeeds while
 * `HEAD^{commit}` does not), and a Git inspection error so new-file fencing fails closed on unreadable HEAD.
 */
export async function headCommitStatus(
  root: string,
  signal?: AbortSignal,
): Promise<{ status: 'commit'; sha: string } | { status: 'unborn' } | { status: 'error' }> {
  const sha = await quiet(gitRead(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal), signal);
  if (sha) return { status: 'commit', sha };
  const sym = await quiet(gitRead(root, ['symbolic-ref', '--quiet', 'HEAD'], signal), signal);
  if (sym) {
    try {
      // `git show-ref --exists -- <sym>` exits 0 when the ref exists, 2 ONLY when proven missing,
      // and non-2 (e.g. 1/128/129) on any ref-store error or unsupported Git (all fail closed).
      await gitBytes(root, ['show-ref', '--exists', '--', sym], signal);
      return { status: 'error' };
    } catch (error) {
      if (signal?.aborted) throw error;
      return (error as { exitCode?: number })?.exitCode === 2 ? { status: 'unborn' } : { status: 'error' };
    }
  }
  return { status: 'error' };
}

/** GST-5715: reads repo `core.fileMode` (default true); returns false only when explicitly disabled. */
export async function readCoreFileMode(root: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const out = (await gitBytes(root, ['config', '--type=bool', '--default=true', 'core.fileMode'], signal)).toString('utf8').trim();
    return out !== 'false';
  } catch (error) {
    if (signal?.aborted) throw error;
    return true;
  }
}

/** GST-5715: whether `ancestor` is an ancestor commit of `descendant` (`git merge-base --is-ancestor`). */
export async function isAncestor(root: string, ancestor: string, descendant: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await gitBytes(root, ['merge-base', '--is-ancestor', ancestor, descendant], signal);
    return true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/** GST-5715: bounded first-parent commit walk touching `relPath` starting from `headSha`. */
export async function pathFirstParentCommits(root: string, headSha: string, relPath: string, limit: number, signal?: AbortSignal): Promise<string[] | null> {
  try {
    const out = await gitRead(root, ['log', '--first-parent', '-n', String(limit), '--format=%H', headSha, '--', `:(literal)${relPath}`], signal);
    return out.split('\n').map(line => line.trim()).filter(line => /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(line));
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

export interface GitTreeEntryInfo { mode: string; type: string; oid: string; path: string }

/**
 * GST-5715: non-recursive `git ls-tree -z <rev> -- :(literal)<relPath>` so a directory/tree entry at `relPath`
 * returns `type: 'tree'` instead of looking absent. Returns null when no entry exists, or `'error'` on Git failure.
 */
export async function lsTreeEntry(root: string, rev: string, relPath: string, signal?: AbortSignal): Promise<GitTreeEntryInfo | null | 'error'> {
  try {
    const raw = (await gitBytes(root, ['ls-tree', '-z', rev, '--', `:(literal)${relPath}`], signal)).toString('utf8');
    const records = raw.split('\0').filter(Boolean);
    if (!records.length) return null;
    const rec = records[0]!;
    const tab = rec.indexOf('\t');
    if (tab < 0) return 'error';
    const [mode = '', type = '', oid = ''] = rec.slice(0, tab).split(' ');
    if (!mode || !type || !oid) return 'error';
    return { mode, type, oid, path: rec.slice(tab + 1) };
  } catch (error) {
    if (signal?.aborted) throw error;
    return 'error';
  }
}

export interface GitIndexEolEntry { mode: string; oid: string; stage: string; indexEol: string; worktreeEol: string; path: string }

/** GST-5715: `git ls-files -s --eol -z -- :(literal)<relPath>`; returns null on Git error. */
export async function lsFilesEol(root: string, relPath: string, signal?: AbortSignal): Promise<GitIndexEolEntry[] | null> {
  try {
    const raw = (await gitBytes(root, ['ls-files', '-s', '--eol', '-z', '--', `:(literal)${relPath}`], signal)).toString('utf8');
    const records = raw.split('\0').filter(Boolean);
    const out: GitIndexEolEntry[] = [];
    for (const rec of records) {
      const tab1 = rec.indexOf('\t');
      if (tab1 < 0) return null;
      const meta = rec.slice(0, tab1);
      const rest = rec.slice(tab1 + 1);
      const tab2 = rest.indexOf('\t');
      if (tab2 < 0) return null;
      const eolInfo = rest.slice(0, tab2).trim().split(/\s+/);
      const filePath = rest.slice(tab2 + 1);
      const [mode = '', oid = '', stage = ''] = meta.split(' ');
      if (!mode || !oid || !stage) return null;
      out.push({ mode, oid, stage, indexEol: eolInfo[0] ?? '', worktreeEol: eolInfo[1] ?? '', path: filePath });
    }
    return out;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

let asyncCheckAttrSourceSupported: boolean | undefined;

/** Test seam: force the Git < 2.40 `--cached` scratch-index fallback in `checkAttrs`. Returns restore callback. */
export function __setAsyncCheckAttrSourceForTests(value: boolean | undefined): () => void {
  const prev = asyncCheckAttrSourceSupported;
  asyncCheckAttrSourceSupported = value;
  return () => { asyncCheckAttrSourceSupported = prev; };
}

async function supportsCheckAttrSource(root: string, signal?: AbortSignal): Promise<boolean> {
  if (asyncCheckAttrSourceSupported !== undefined) return asyncCheckAttrSourceSupported;
  try {
    const ver = (await gitBytes(root, ['version'], signal)).toString('utf8');
    const m = /git version (\d+)\.(\d+)/.exec(ver);
    const major = Number(m?.[1] ?? 0), minor = Number(m?.[2] ?? 0);
    asyncCheckAttrSourceSupported = major > 2 || (major === 2 && minor >= 40);
    return asyncCheckAttrSourceSupported;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

async function hasMissingCommittedGitattributes(root: string, relPath: string, sourceRev: string, signal?: AbortSignal): Promise<boolean> {
  const rawPrefix = (await gitBytes(root, ['rev-parse', '--show-prefix'], signal)).toString('utf8').trim();
  const repoRel = `${rawPrefix}${relPath.replace(/^\.\//, '')}`;
  const parts = repoRel.split('/').filter(Boolean);
  const candidates = ['.gitattributes'];
  for (let i = 0; i < parts.length - 1; i++) candidates.push(`${parts.slice(0, i + 1).join('/')}/.gitattributes`);
  const listed = (await gitBytes(root, ['ls-tree', '-z', '--full-tree', sourceRev, '--', ...candidates], signal)).toString('utf8');
  const oids: string[] = [];
  for (const rec of listed.split('\0')) {
    const match = /^\d+ blob ([0-9a-f]+)\t/s.exec(rec);
    if (match?.[1]) oids.push(match[1]);
  }
  if (!oids.length) return false;
  const meta = await catFileBatchCheck(root, oids, signal);
  if (!meta) return true;
  return meta.some(entry => entry.missing);
}

/**
 * GST-5715: evaluate `filter`, `text`, `eol`, `working-tree-encoding` via `git check-attr -z`.
 * Pass `sourceRev` (e.g. pinned `headSha`) to pin committed `.gitattributes` via `--source=<rev>` (Loop 3 #8a),
 * failing closed on missing partial-clone `.gitattributes` blobs and falling back to a scratch `--cached` index
 * on Git < 2.40.
 */
export async function checkAttrs(root: string, relPath: string, sourceRev: string | null, signal?: AbortSignal): Promise<Record<string, string> | null> {
  let scratchDir: string | null = null;
  try {
    if (sourceRev && await hasMissingCommittedGitattributes(root, relPath, sourceRev, signal)) {
      return null;
    }
    let args: string[];
    let extraEnv: NodeJS.ProcessEnv | undefined;
    if (sourceRev && !(await supportsCheckAttrSource(root, signal))) {
      scratchDir = await mkdtemp(join(tmpdir(), 'gbrain-attr-'));
      extraEnv = { GIT_INDEX_FILE: join(scratchDir, 'index') };
      await gitBytes(root, ['read-tree', sourceRev], signal, undefined, undefined, extraEnv);
      args = ['check-attr', '--cached', '-z', 'filter', 'text', 'eol', 'working-tree-encoding', '--', relPath];
    } else {
      args = ['check-attr', '-z', ...(sourceRev ? [`--source=${sourceRev}`] : []), 'filter', 'text', 'eol', 'working-tree-encoding', '--', relPath];
    }
    const parts = (await gitBytes(root, args, signal, undefined, undefined, extraEnv)).toString('utf8').split('\0');
    const out: Record<string, string> = {};
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const attr = parts[i + 1];
      const val = parts[i + 2];
      if (attr) out[attr] = val ?? '';
    }
    return Object.keys(out).length === 4 ? out : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  } finally {
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface GitObjectMeta { spec: string; missing: boolean; type?: string; size?: number; oid?: string }

/**
 * GST-5715 (Loop 3 #8b): inspect Git object type & byte size via `git cat-file --batch-check` BEFORE loading any blob body.
 */
export async function catFileBatchCheck(root: string, specs: readonly string[], signal?: AbortSignal): Promise<GitObjectMeta[] | null> {
  if (!specs.length) return [];
  try {
    const input = `${specs.join('\n')}\n`;
    const raw = (await gitBytes(root, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], signal, input)).toString('utf8');
    const lines = raw.split('\n');
    if (lines.length < specs.length) return null;
    return specs.map((spec, i) => {
      const line = (lines[i] ?? '').trim();
      if (!line || line.endsWith(' missing') || line.endsWith(' ambiguous')) return { spec, missing: true };
      const [oid, type, sizeRaw] = line.split(' ');
      const size = Number(sizeRaw);
      if (!oid || !type || !Number.isFinite(size)) return { spec, missing: true };
      return { spec, missing: false, oid, type, size };
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** GST-5715 (Loop 3 #8b): bounded `git cat-file blob <oid>`, verifying object type & size via `--batch-check` first. */
export async function blobBytes(root: string, oid: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer | null> {
  const checked = await catFileBatchCheck(root, [oid], signal);
  const meta = checked?.[0];
  if (!meta || meta.missing || meta.type !== 'blob' || (meta.size ?? Infinity) > maxBytes) return null;
  try {
    return await gitBytes(root, ['cat-file', 'blob', oid], signal, undefined, maxBytes);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** GST-5715 (Loop 3 #8a): resolve a gitdir-relative path (`HEAD`, `packed-refs`, `refs/...`, markers) supporting linked worktrees. */
export async function gitPathResolve(root: string, relGitPath: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const out = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await gitBytes(root, ['rev-parse', '--git-path', relGitPath], signal));
    const line = out.endsWith('\n') ? out.slice(0, -1) : '';
    if (!line || line.includes('\n')) return null;
    return isAbsolute(line) ? line : resolvePath(root, line);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/**
 * GST-5715 (Loop 3 #8a): lightweight async read of HEAD's commit SHA supporting linked worktrees, loose refs, and packed-refs.
 * Falls back to `headCommit` if packed-refs/symbolic resolution cannot confirm a commit OID directly.
 */
export async function resolveHeadRefSha(root: string, signal?: AbortSignal): Promise<string | null> {
  const headPath = await gitPathResolve(root, 'HEAD', signal);
  if (!headPath) return null;
  try {
    const headRaw = (await readFile(headPath, 'utf8')).trim();
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(headRaw)) return headRaw;
    if (headRaw.startsWith('ref: ')) {
      const refName = headRaw.slice(5).trim();
      const refPath = await gitPathResolve(root, refName, signal);
      if (refPath) {
        try {
          const refVal = (await readFile(refPath, 'utf8')).trim();
          if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(refVal)) return refVal;
        // silent-read-ok: loose git ref missing on disk falls back to packed-refs and git rev-parse
        } catch { /* may live in packed-refs */ }
      }
      const packedPath = await gitPathResolve(root, 'packed-refs', signal);
      if (packedPath) {
        try {
          const packed = await readFile(packedPath, 'utf8');
          for (const line of packed.split('\n')) {
            if (!line || line.startsWith('#') || line.startsWith('^')) continue;
            const space = line.indexOf(' ');
            if (space > 0 && line.slice(space + 1).trim() === refName) {
              const sha = line.slice(0, space).trim();
              if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)) return sha;
            }
          }
        // silent-read-ok: absent packed-refs file falls back to git rev-parse
        } catch { /* no packed-refs */ }
      }
    }
  // silent-read-ok: unreadable .git/HEAD file falls back to git rev-parse
  } catch { /* fall through to git rev-parse */ }
  return headCommit(root, signal);
}

function quiet(read: Promise<string>, signal?: AbortSignal): Promise<string | null> {
  return read.then(out => out.trim() || null, error => { if (signal?.aborted) throw error; return null; });
}

/**
 * The refusal: nothing was overwritten; a remember waits for its replay, any other write is resubmitted after the next sync.
 * GBRA-133: neither fix starts a sync; both read the status, so no caller puts a second sync owner beside a running one.
 */
export function pendingImportRefusal(row: { source_id: string; slug: string; operation?: string }, remote: boolean, importFrom?: string,
  importFile?: { root: string; path: string }, opts: { replayable?: boolean } = {}): OperationError {
  const status = ['gbrain', 'sync', 'status', '--source', row.source_id, '--json'];
  // GST-5715 (Loop 3 #4): promise automatic replay ONLY when the remember row is actually replay-eligible
  // (producer === null and entity-linked; default true for direct entity remember callers unless explicitly false).
  const replayableRemember = row.operation === 'remember' && opts.replayable !== false;
  const nonReplayableRemember = row.operation === 'remember' && opts.replayable === false;
  const fix: Action = replayableRemember
    ? { argv: status, consent: [], actor: 'provider', requires_exclusive: false, verify: { argv: status }, docs: 'docs/guides/write-refusals.md#pending_import',
      why: `The fact is kept in this request's receipt and queued for one automatic replay attempt by the first managed sync that imports the file; do not save it again. `
        + `This read-only status shows when the source has synced; until the replay commits, gbrain repair failed-writes --source ${row.source_id} lists the fact (a replay that is refused stays there for a person to replay).` }
    : nonReplayableRemember
      ? { argv: status, consent: [], actor: remote ? 'host_admin' : 'agent', requires_exclusive: false,
        verify: { argv: status }, docs: 'docs/guides/write-refusals.md#pending_import',
        why: `${PENDING_IMPORT_OWNER.replace('<source>', row.source_id)} This remember is not eligible for automatic replay (no pinned entity or producer-owned); inspect gbrain repair failed-writes --source ${row.source_id} or resubmit with a new request_id after sync imports the file.` }
      : { argv: status, consent: [], actor: remote ? 'host_admin' : 'agent', requires_exclusive: false,
        verify: { argv: status }, docs: 'docs/guides/write-refusals.md#pending_import',
        why: `${PENDING_IMPORT_OWNER.replace('<source>', row.source_id)} Once it has, read the page again and resubmit the intended write with a new request_id.` };
  const refusal = opError('source_changed', PENDING_IMPORT_MESSAGE,
    `Nothing was overwritten. The canonical file of ${row.slug} in source ${row.source_id} holds a change committed through Git that managed sync has not imported yet, `
    + (replayableRemember ? 'so this remember was refused and kept: the first sync that imports the file makes one replay attempt, with its original date and authority.'
      : nonReplayableRemember ? `so this remember was refused rather than replacing those bytes: it is not eligible for automatic sync replay; inspect gbrain repair failed-writes --source ${row.source_id} or resubmit with a new request_id after sync imports the file.`
        : 'so this write was refused rather than replacing those bytes: after the next sync imports them, read the page again and resubmit with a new request_id.'),
    { detail: 'file_database_drift', reason: PENDING_IMPORT, fix });
  // GST-1582: the last imported commit the check compared against, so a refresh-barrier consumer can hold the write for the import;
  // GST-1623: and the file it compared, so a write deferred behind a refresh is checked against that refresh before it is held.
  return importFrom === undefined ? refusal : Object.assign(refusal, { importFrom, ...(importFile ? { importFile } : {}) });
}
