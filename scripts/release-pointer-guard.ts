#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
import { GET_RETRY_DELAYS_MS, inert, restClient, type GitHubClient } from './lib/gh-issue.ts';
import { parseSemver, semverGt } from '../src/core/semver.ts';

const SHA = /^[0-9a-f]{40}$/;
const BARE_VERSION = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_NAME = /^[\w./-]+$/;
const ENV_NAME = /^[A-Z0-9_]+$/;
const DEST_COMMIT_VERSION = /^gbrain v(\d+\.\d+\.\d+(?:\.\d+)?)(?:\s|$)/;
const TEMPLATE_STAMP = /<!--\s*gbrain-template-stamp:\s*(\d+\.\d+\.\d+(?:\.\d+)?)\s*-->/;
const SECONDARY_RATE_LIMIT = /rate limit|abuse detection/i;
const EMPTY_REPO = /Git Repository is empty/i;
const REFS = ['latest-stable', 'stable'] as const;
type ReleaseRef = typeof REFS[number];
export type FloorRef = ReleaseRef | `branch:${string}`;

export interface TagRefInfo {
  rawOid: string;
  commitSha: string;
}

export interface DestinationRefInfo {
  ref: `branch:${string}`;
  branchRef: string;
  rawOid: string;
  version: string;
}

export type ExpectedRefLease =
  | { ref: string; state: 'present'; oid: string }
  | { ref: string; state: 'absent'; oid: null };

export interface PointerGuardDeps {
  resolveTagCommit(tag: ReleaseRef): Promise<string | TagRefInfo | null>;
  versionAt(sha: string): Promise<string>;
  resolveDestinationVersion?(): Promise<DestinationRefInfo | null>;
  destinationBranchRef?: string;
}

export type PointerVerdict =
  | {
      kind: 'advance';
      mode: 'bootstrap' | 'same-version' | 'forward';
      targetVersion: string;
      floorVersion: string | null;
      floorRef: FloorRef | null;
      expectedRef: ExpectedRefLease | null;
      why: string;
    }
  | { kind: 'skip'; targetVersion: string; floorVersion: string; floorRef: FloorRef; why: string };

function requireVersion(version: string) {
  const tuple = BARE_VERSION.test(version) ? parseSemver(version) : null;
  if (!tuple) throw new Error(`Invalid VERSION: ${version}`);
  return tuple;
}

function normalizeTagRef(value: string | TagRefInfo | null): TagRefInfo | null {
  if (value === null) return null;
  const info = typeof value === 'string' ? { rawOid: value, commitSha: value } : value;
  if (!SHA.test(info.rawOid) || !SHA.test(info.commitSha)) throw new Error('Invalid tag ref OID');
  return info;
}

export function compareReleaseVersions(a: string, b: string): number {
  const left = requireVersion(a);
  const right = requireVersion(b);
  return semverGt(left, right) ? 1 : semverGt(right, left) ? -1 : 0;
}

export function parseDestinationCommitVersion(message: string): string | null {
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const match = DEST_COMMIT_VERSION.exec(firstLine);
  if (!match?.[1]) return null;
  requireVersion(match[1]);
  return match[1];
}

export function withRateLimitRetry(client: GitHubClient, sleep: (ms: number) => Promise<unknown> = Bun.sleep): GitHubClient {
  return {
    ...client,
    async request<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        try {
          return await client.request<T>(method, path, body);
        } catch (error) {
          const status = (error as { status?: number })?.status;
          const message = error instanceof Error ? error.message : String(error);
          if (method !== 'GET' || status !== 403 || !SECONDARY_RATE_LIMIT.test(message) || attempt >= GET_RETRY_DELAYS_MS.length) {
            throw error;
          }
          await sleep(GET_RETRY_DELAYS_MS[attempt]!);
        }
      }
    },
  };
}

export async function evaluatePointerAdvance(
  deps: PointerGuardDeps, { sha, version, pointer }: { sha: string; version: string; pointer: string },
): Promise<PointerVerdict> {
  requireVersion(version);
  if (!SHA.test(sha)) throw new Error('Invalid release SHA');

  const actual = await deps.versionAt(sha);
  if (compareReleaseVersions(actual, version) !== 0) {
    throw new Error(`VERSION at ${sha} is ${actual}, expected ${version}`);
  }

  let latestStableRef: TagRefInfo | null = null;
  let latestStableVersion: string | null = null;
  let stableRef: TagRefInfo | null = null;
  let floor: { floorRef: FloorRef; floorVersion: string } | null = null;
  for (const ref of REFS) {
    const info = normalizeTagRef(await deps.resolveTagCommit(ref));
    if (ref === 'latest-stable') latestStableRef = info;
    if (ref === 'stable') stableRef = info;
    if (info === null) continue;
    const current = await deps.versionAt(info.commitSha);
    requireVersion(current);
    if (ref === 'latest-stable') latestStableVersion = current;
    if (!floor || compareReleaseVersions(current, floor.floorVersion) > 0) {
      floor = { floorRef: ref, floorVersion: current };
    }
  }

  let destInfo: DestinationRefInfo | null = null;
  if (deps.resolveDestinationVersion) {
    destInfo = await deps.resolveDestinationVersion();
    if (destInfo !== null) {
      if (!SHA.test(destInfo.rawOid)) throw new Error(`Invalid raw OID for ${destInfo.ref}`);
      requireVersion(destInfo.version);
      if (!floor || compareReleaseVersions(destInfo.version, floor.floorVersion) > 0) {
        floor = { floorRef: destInfo.ref, floorVersion: destInfo.version };
      }
    }
  }

  let expectedRef: ExpectedRefLease | null = null;
  if (pointer === 'latest-stable') {
    expectedRef = latestStableRef
      ? { ref: 'refs/tags/latest-stable', state: 'present', oid: latestStableRef.rawOid }
      : { ref: 'refs/tags/latest-stable', state: 'absent', oid: null };
  } else if (deps.resolveDestinationVersion && deps.destinationBranchRef) {
    expectedRef = destInfo
      ? { ref: destInfo.branchRef, state: 'present', oid: destInfo.rawOid }
      : { ref: deps.destinationBranchRef, state: 'absent', oid: null };
  }

  if (!floor) {
    return {
      kind: 'advance', mode: 'bootstrap', targetVersion: version, floorVersion: null, floorRef: null, expectedRef,
      why: `No existing release tags or destination branch; verified VERSION at ${sha}`,
    };
  }

  const order = compareReleaseVersions(version, floor.floorVersion);
  const current = `${floor.floorRef} at ${floor.floorVersion}`;
  if (order < 0) {
    return { kind: 'skip', targetVersion: version, ...floor, why: `Moving ${pointer} to ${version} would go backwards behind ${current}` };
  }
  if (expectedRef?.state === 'absent') {
    const branchBootstrapAfterRelease =
      pointer !== 'latest-stable'
      && stableRef === null
      && latestStableVersion !== null
      && compareReleaseVersions(latestStableVersion, version) === 0;
    if (!branchBootstrapAfterRelease) {
      throw new Error(`Target ref ${expectedRef.ref} is absent while ${current} already exists; refusing automatic must-be-absent creation outside verified bootstrap`);
    }
    return {
      kind: 'advance', mode: 'bootstrap', targetVersion: version, ...floor, expectedRef,
      why: `Destination branch ${pointer} is absent during initial bootstrap of ${version} (verified VERSION at ${sha})`,
    };
  }
  return {
    kind: 'advance', mode: order === 0 ? 'same-version' : 'forward', targetVersion: version, ...floor, expectedRef,
    why: `${version} ${order === 0 ? 'matches' : 'is newer than'} ${current}`,
  };
}

interface GitResponse {
  ref?: string;
  object?: { type: string; sha: string };
}

interface ContentResponse {
  encoding?: string;
  content?: string;
}

function decodeBase64File(file: ContentResponse | undefined, label: string): string {
  if (file?.encoding !== 'base64' || typeof file.content !== 'string') throw new Error(`Missing base64 ${label}`);
  const encoded = file.content.replace(/\s/g, '');
  const bytes = Buffer.from(encoded, 'base64');
  if (!encoded || bytes.toString('base64') !== encoded) throw new Error(`Malformed base64 ${label}`);
  return bytes.toString('utf8');
}

export interface DestinationBranchTarget {
  client: GitHubClient;
  branch: string;
  label: string;
}

export function apiDeps(client: GitHubClient, dest?: DestinationBranchTarget): PointerGuardDeps {
  const deps: PointerGuardDeps = {
    async resolveTagCommit(tag) {
      let result: GitResponse;
      try {
        result = await client.request<GitResponse>('GET', `repos/{repo}/git/ref/tags/${tag}`);
      } catch (error) {
        if ((error as { status?: number })?.status === 404) return null;
        throw error;
      }
      if (result?.ref !== `refs/tags/${tag}`) throw new Error(`Unexpected ref for ${tag}`);
      let rawOid: string | null = null;
      for (let hops = 0; ; hops++) {
        const object = result?.object;
        if (typeof object?.sha !== 'string' || !SHA.test(object.sha)) throw new Error(`Invalid object SHA for ${tag}`);
        if (rawOid === null) rawOid = object.sha;
        if (object.type === 'commit') return { rawOid, commitSha: object.sha };
        if (object.type !== 'tag') throw new Error(`Unexpected object type for ${tag}: ${object.type}`);
        if (hops >= 5) throw new Error(`More than 5 annotated tag hops for ${tag}`);
        result = await client.request<GitResponse>('GET', `repos/{repo}/git/tags/${object.sha}`);
      }
    },
    async versionAt(sha) {
      const file = await client.request<ContentResponse>('GET', `repos/{repo}/contents/VERSION?ref=${sha}`);
      const version = decodeBase64File(file, `VERSION at ${sha}`).trim();
      requireVersion(version);
      return version;
    },
  };

  if (dest) {
    const branchRef = `refs/heads/${dest.branch}`;
    deps.destinationBranchRef = branchRef;
    deps.resolveDestinationVersion = async () => {
      let result: GitResponse;
      try {
        result = await dest.client.request<GitResponse>('GET', `repos/{repo}/git/ref/heads/${dest.branch}`);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        const message = error instanceof Error ? error.message : String(error);
        if (status === 404 || (status === 409 && EMPTY_REPO.test(message))) return null;
        throw error;
      }
      if (result?.ref !== branchRef) throw new Error(`Unexpected ref for destination branch ${dest.label}`);
      const object = result?.object;
      if (object?.type !== 'commit' || typeof object?.sha !== 'string' || !SHA.test(object.sha)) {
        throw new Error(`Invalid commit object for destination branch ${dest.label}`);
      }
      const commit = await dest.client.request<{ message?: string }>('GET', `repos/{repo}/git/commits/${object.sha}`);
      const fromCommit = typeof commit?.message === 'string' ? parseDestinationCommitVersion(commit.message) : null;

      const manifestPath = dest.branch === 'codex-plugin' ? '.codex-plugin/plugin.json' : 'README.md';
      let fromFile: string | null = null;
      let file: ContentResponse | null = null;
      try {
        file = await dest.client.request<ContentResponse>('GET', `repos/{repo}/contents/${manifestPath}?ref=${object.sha}`);
      } catch (error) {
        if ((error as { status?: number })?.status !== 404) throw error;
      }
      if (file) {
        const text = decodeBase64File(file, `${manifestPath} at ${dest.label}@${object.sha}`);
        if (dest.branch === 'codex-plugin') {
          const parsed = JSON.parse(text) as { version?: unknown };
          fromFile = typeof parsed?.version === 'string' ? parsed.version.trim() : null;
        } else {
          fromFile = TEMPLATE_STAMP.exec(text)?.[1] ?? null;
        }
        if (fromFile) requireVersion(fromFile);
      }

      if (fromCommit && fromFile && compareReleaseVersions(fromCommit, fromFile) !== 0) {
        throw new Error(`Conflicting versions on ${dest.label} at ${object.sha}: commit subject ${fromCommit} vs ${manifestPath} ${fromFile}`);
      }
      const version = fromFile ?? fromCommit;
      if (!version) throw new Error(`Cannot read published gbrain version from ${dest.label} at ${object.sha}`);
      return { ref: `branch:${dest.label}`, branchRef, rawOid: object.sha, version };
    };
  }

  return deps;
}

function validBranch(branch: string): boolean {
  return BRANCH_NAME.test(branch) && !branch.startsWith('/') && !branch.endsWith('/') && !branch.includes('..');
}

export function selectDestToken(
  primaryToken: string | undefined,
  destTokenEnv: string | undefined,
  destLabel: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!destTokenEnv) return primaryToken || '';
  const destToken = env[destTokenEnv];
  if (!destToken) throw new Error(`Environment variable ${destTokenEnv} is empty; cannot inspect destination branch ${destLabel}`);
  return primaryToken ? destToken : '';
}

function usage(): never {
  console.log('Usage: bun scripts/release-pointer-guard.ts --version <VERSION> --sha <40-hex sha> --pointer <name> [--repo owner/name] [--dest-repo owner/name --dest-branch <branch> [--dest-token-env ENV_NAME]] [--output <file>] [--summary <file>]');
  process.exit(2);
}

if (import.meta.main) {
  const flags = new Map<string, string>();
  const allowed = ['--version', '--sha', '--pointer', '--repo', '--dest-repo', '--dest-branch', '--dest-token-env', '--output', '--summary'];
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    const value = process.argv[i + 1];
    if (!allowed.includes(key) || flags.has(key) || !value || value.startsWith('--')) usage();
    flags.set(key, value);
  }
  const sha = flags.get('--sha') ?? '';
  const version = flags.get('--version') ?? '';
  const pointer = flags.get('--pointer') ?? '';
  const repo = flags.get('--repo') ?? process.env.GITHUB_REPOSITORY ?? 'garrytan/gbrain';
  const destRepo = flags.get('--dest-repo');
  const destBranch = flags.get('--dest-branch');
  const destTokenEnv = flags.get('--dest-token-env');
  const output = flags.get('--output');
  const summary = flags.get('--summary') ?? process.env.GITHUB_STEP_SUMMARY;

  const hasDestRepo = destRepo !== undefined;
  const hasDestBranch = destBranch !== undefined;
  if (hasDestRepo !== hasDestBranch) usage();
  if (destTokenEnv !== undefined && (!hasDestRepo || !ENV_NAME.test(destTokenEnv))) usage();
  if (hasDestRepo && (!REPO_NAME.test(destRepo!) || !validBranch(destBranch!))) usage();
  if (!SHA.test(sha) || !BARE_VERSION.test(version) || !parseSemver(version) || !/^[\w.:-]+$/.test(pointer) || !REPO_NAME.test(repo)) usage();

  try {
    const primaryToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    const primaryClient = withRateLimitRetry(restClient(repo, primaryToken || ''));
    let dest: DestinationBranchTarget | undefined;
    if (destRepo && destBranch) {
      const label = destRepo === repo ? destBranch : `${destRepo}:${destBranch}`;
      const destToken = selectDestToken(primaryToken, destTokenEnv, label);
      const destClient = !destTokenEnv && destRepo === repo
        ? primaryClient
        : withRateLimitRetry(restClient(destRepo, destToken));
      dest = { client: destClient, branch: destBranch, label };
    }
    const verdict = await evaluatePointerAdvance(apiDeps(primaryClient, dest), { sha, version, pointer });
    const mode = verdict.kind === 'advance' ? verdict.mode : 'skip';
    const line = `[release-pointer-guard] ${verdict.kind} ${pointer} for ${version}: ${verdict.why}.`;
    if (verdict.kind === 'skip' && summary) appendFileSync(summary, `${line}\n`);
    if (output) {
      const outLines = [
        `advance=${verdict.kind === 'advance'}`,
        `mode=${mode}`,
        `current_version=${verdict.floorVersion ?? ''}`,
        `current_ref=${verdict.floorRef ?? ''}`,
      ];
      if (verdict.kind === 'advance' && verdict.expectedRef) {
        outLines.push(
          `expected_ref=${verdict.expectedRef.ref}`,
          `expected_ref_state=${verdict.expectedRef.state}`,
          `expected_ref_oid=${verdict.expectedRef.oid ?? ''}`,
        );
      }
      appendFileSync(output, outLines.join('\n') + '\n');
    }
    console.log(line);
  } catch (error) {
    const recovery = pointer === 'latest-stable'
      ? 'If release assets are already published, verify the live floor and advance latest-stable manually (and re-run skipped template/plugin/soak jobs if needed) per docs/RELEASING.md#the-latest-stable-tag.'
      : 'Retry failed jobs only (gh run rerun <run-id> --failed) after verifying the live floor per docs/RELEASING.md#the-latest-stable-tag.';
    console.log(`::error::Cannot advance ${pointer} for ${version}: ${inert(error instanceof Error ? error.message : error)}. ${recovery}`);
    if (output) appendFileSync(output, 'advance=false\n');
    process.exit(1);
  }
}
