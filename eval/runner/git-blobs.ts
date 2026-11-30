/**
 * Blob reads that stay quick in a partial clone (filter: blob:none, how CI checks out this repository). git fetches a
 * missing blob the first time something reads it, one request per blob, so a command that reads thousands of them,
 * such as checking out an old tree, takes minutes. These helpers fetch every missing blob in one request first.
 * In a full clone nothing is missing and nothing is fetched.
 */
import { spawnSync } from 'node:child_process';

function git(cwd: string, args: string[], input?: string, env?: Record<string, string>): string {
  const r = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/** The size of each blob; in a partial clone, every blob not yet present is fetched from the promisor remote in one request. */
export function blobSizes(cwd: string, blobs: string[]): Map<string, number> {
  const query = () => {
    const out = blobs.length ? git(cwd, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], `${blobs.join('\n')}\n`, { GIT_NO_LAZY_FETCH: '1' }) : '';
    const sizes = new Map<string, number>();
    const missing: string[] = [];
    for (const line of out.split('\n').filter(Boolean)) {
      const [oid, size] = line.split(' ');
      if (size === 'missing') missing.push(oid!);
      else sizes.set(oid!, Number(size));
    }
    return { sizes, missing };
  };
  let { sizes, missing } = query();
  if (missing.length) {
    const remote = /^remote\.(.+)\.promisor true$/m.exec(spawnSync('git', ['config', '--get-regexp', '^remote\\..*\\.promisor$'], { cwd, encoding: 'utf8' }).stdout ?? '')?.[1];
    if (!remote) throw new Error(`${missing.length} blob(s) are missing and no promisor remote can supply them: ${missing.slice(0, 3).join(', ')}`);
    git(cwd, ['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', remote, '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin'], `${missing.join('\n')}\n`);
    ({ sizes, missing } = query());
    if (missing.length) throw new Error(`${missing.length} blob(s) are still missing after a fetch: ${missing.slice(0, 3).join(', ')}`);
  }
  return sizes;
}

/** Makes every blob at or under `paths` at `commit` present, fetching the missing ones in one request. */
export function prefetchTree(cwd: string, commit: string, paths: string[]): void {
  const blobs = git(cwd, ['ls-tree', '-r', '-z', commit, '--', ...paths]).split('\0').filter(Boolean).map(line => line.split(/\s/)).filter(f => f[1] === 'blob').map(f => f[2]!);
  blobSizes(cwd, [...new Set(blobs)]);
}
