#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
import { inert, restClient, type GitHubClient } from './lib/gh-issue.ts';
import { parseSemver, semverGt } from '../src/core/semver.ts';

const SHA = /^[0-9a-f]{40}$/;
const BARE_VERSION = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const REFS = ['latest-stable', 'stable'] as const;
type ReleaseRef = typeof REFS[number];

export interface PointerGuardDeps {
  resolveTagCommit(tag: ReleaseRef): Promise<string | null>;
  versionAt(sha: string): Promise<string>;
}

export type PointerVerdict =
  | { kind: 'advance'; mode: 'bootstrap' | 'same-version' | 'forward'; targetVersion: string; floorVersion: string | null; floorRef: ReleaseRef | null; why: string }
  | { kind: 'skip'; targetVersion: string; floorVersion: string; floorRef: ReleaseRef; why: string };

function requireVersion(version: string) {
  const tuple = BARE_VERSION.test(version) ? parseSemver(version) : null;
  if (!tuple) throw new Error(`Invalid VERSION: ${version}`);
  return tuple;
}

export function compareReleaseVersions(a: string, b: string): number {
  const left = requireVersion(a);
  const right = requireVersion(b);
  return semverGt(left, right) ? 1 : semverGt(right, left) ? -1 : 0;
}

export async function evaluatePointerAdvance(
  deps: PointerGuardDeps, { sha, version, pointer }: { sha: string; version: string; pointer: string },
): Promise<PointerVerdict> {
  requireVersion(version);
  if (!SHA.test(sha)) throw new Error('Invalid release SHA');

  let floor: { floorRef: ReleaseRef; floorVersion: string } | null = null;
  for (const ref of REFS) {
    const commit = await deps.resolveTagCommit(ref);
    if (commit === null) continue;
    const current = await deps.versionAt(commit);
    requireVersion(current);
    if (!floor || compareReleaseVersions(current, floor.floorVersion) > 0) {
      floor = { floorRef: ref, floorVersion: current };
    }
  }

  if (!floor) {
    const actual = await deps.versionAt(sha);
    if (compareReleaseVersions(actual, version) !== 0) throw new Error(`VERSION at ${sha} is ${actual}, expected ${version}`);
    return {
      kind: 'advance', mode: 'bootstrap', targetVersion: version, floorVersion: null, floorRef: null,
      why: `Neither release tag exists; verified VERSION at ${sha}`,
    };
  }

  const order = compareReleaseVersions(version, floor.floorVersion);
  const current = `${floor.floorRef} at ${floor.floorVersion}`;
  if (order < 0) {
    return { kind: 'skip', targetVersion: version, ...floor, why: `Moving ${pointer} to ${version} would go backwards behind ${current}` };
  }
  return {
    kind: 'advance', mode: order === 0 ? 'same-version' : 'forward', targetVersion: version, ...floor,
    why: `${version} ${order === 0 ? 'matches' : 'is newer than'} ${current}`,
  };
}

interface GitResponse {
  ref?: string;
  object?: { type: string; sha: string };
}

export function apiDeps(client: GitHubClient): PointerGuardDeps {
  return {
    async resolveTagCommit(tag) {
      let result: GitResponse;
      try {
        result = await client.request<GitResponse>('GET', `repos/{repo}/git/ref/tags/${tag}`);
      } catch (error) {
        if ((error as { status?: number })?.status === 404) return null;
        throw error;
      }
      if (result?.ref !== `refs/tags/${tag}`) throw new Error(`Unexpected ref for ${tag}`);
      for (let hops = 0; ; hops++) {
        const object = result?.object;
        if (typeof object?.sha !== 'string' || !SHA.test(object.sha)) throw new Error(`Invalid object SHA for ${tag}`);
        if (object.type === 'commit') return object.sha;
        if (object.type !== 'tag') throw new Error(`Unexpected object type for ${tag}: ${object.type}`);
        if (hops >= 5) throw new Error(`More than 5 annotated tag hops for ${tag}`);
        result = await client.request<GitResponse>('GET', `repos/{repo}/git/tags/${object.sha}`);
      }
    },
    async versionAt(sha) {
      const file = await client.request<{ encoding: string; content: string }>('GET', `repos/{repo}/contents/VERSION?ref=${sha}`);
      if (file?.encoding !== 'base64' || typeof file.content !== 'string') throw new Error(`Missing base64 VERSION at ${sha}`);
      const encoded = file.content.replace(/\s/g, '');
      const bytes = Buffer.from(encoded, 'base64');
      if (!encoded || bytes.toString('base64') !== encoded) throw new Error(`Malformed base64 VERSION at ${sha}`);
      const version = bytes.toString('utf8').trim();
      requireVersion(version);
      return version;
    },
  };
}

function usage(): never {
  console.log('Usage: bun scripts/release-pointer-guard.ts --version <VERSION> --sha <40-hex sha> --pointer <name> [--repo owner/name] [--output <file>] [--summary <file>]');
  process.exit(2);
}

if (import.meta.main) {
  const flags = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    const value = process.argv[i + 1];
    if (!['--version', '--sha', '--pointer', '--repo', '--output', '--summary'].includes(key)
        || flags.has(key) || !value || value.startsWith('--')) usage();
    flags.set(key, value);
  }
  const sha = flags.get('--sha') ?? '';
  const version = flags.get('--version') ?? '';
  const pointer = flags.get('--pointer') ?? '';
  const repo = flags.get('--repo') ?? process.env.GITHUB_REPOSITORY ?? 'garrytan/gbrain';
  const output = flags.get('--output');
  const summary = flags.get('--summary') ?? process.env.GITHUB_STEP_SUMMARY;
  if (!SHA.test(sha) || !BARE_VERSION.test(version) || !parseSemver(version) || !/^[\w.:-]+$/.test(pointer) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) usage();

  try {
    const verdict = await evaluatePointerAdvance(apiDeps(restClient(repo)), { sha, version, pointer });
    const mode = verdict.kind === 'advance' ? verdict.mode : 'skip';
    const line = `[release-pointer-guard] ${verdict.kind} ${pointer} for ${version}: ${verdict.why}.`;
    if (verdict.kind === 'skip' && summary) appendFileSync(summary, `${line}\n`);
    if (output) appendFileSync(output, `advance=${verdict.kind === 'advance'}\nmode=${mode}\ncurrent_version=${verdict.floorVersion ?? ''}\ncurrent_ref=${verdict.floorRef ?? ''}\n`);
    console.log(line);
  } catch (error) {
    console.log(`::error::Cannot advance ${pointer} for ${version}: ${inert(error instanceof Error ? error.message : error)}. Docs: docs/RELEASING.md#the-latest-stable-tag`);
    if (output) appendFileSync(output, 'advance=false\n');
    process.exit(1);
  }
}
