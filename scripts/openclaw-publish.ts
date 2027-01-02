#!/usr/bin/env bun
/**
 * Decides whether the current Stable goes to ClawHub as @gbrain/gbrain (.github/workflows/publish-openclaw.yml,
 * docs/RELEASING.md#openclaw-plugin-on-clawhub). It only reads, and publishes nothing itself.
 *
 *   bun scripts/openclaw-publish.ts next                  after a stable check: names the tag to publish from, if any
 *   bun scripts/openclaw-publish.ts check <package-dir>   in the run on that tag, after packing
 *   bun scripts/openclaw-publish.ts confirm               after the upload: waits until ClawHub shows the version
 *
 * The first two ask what Stable is now, so no input can name another version.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STABLE_RECORD_BRANCH, STABLE_RECORD_FILE, resolveStableRelease, type GitRunner } from '../src/core/stable-channel.ts';
import { pluginVersion } from './pack-openclaw-plugin.ts';

const REPO = 'garrytan/gbrain';
const NAME = '@gbrain/gbrain';
const WORKFLOW = 'publish-openclaw.yml';
const GITHUB = `https://api.github.com/repos/${REPO}/contents`;
const CLAWHUB = `https://clawhub.ai/api/v1/packages/${encodeURIComponent(NAME)}`;

export interface Deps { fetch: typeof fetch; git?: GitRunner; token?: string }
export type Verdict = { publish: true; version: string } | { publish: false; why: string };

class ForeignVersion extends Error {}

const no = (why: string): Verdict => ({ publish: false, why });

/** The answer, or null for a 404. Any other failure throws, so an outage never reads as "not published yet". */
async function get(deps: Deps, url: string, headers: Record<string, string> = {}): Promise<Response | null> {
  const res = await deps.fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res;
}

const github = (deps: Deps, path: string, ref: string) =>
  get(deps, `${GITHUB}/${path}?ref=${ref}`, {
    Accept: 'application/vnd.github.raw+json',
    ...(deps.token ? { Authorization: `Bearer ${deps.token}` } : {}),
  });

/** Stable now. The record comes from GitHub's API: the raw address the clients read can be minutes behind a promotion. */
async function currentStable(deps: Deps) {
  const record = async () => (await github(deps, STABLE_RECORD_FILE, STABLE_RECORD_BRANCH)) ?? new Response(null, { status: 404 });
  const stable = await resolveStableRelease({ git: deps.git, fetch: record as unknown as typeof fetch });
  if (!stable.ok) throw new Error(`cannot tell what Stable is: ${stable.cause}`);
  return stable;
}

function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  const at = x.findIndex((n, i) => n !== y[i]);
  return at !== -1 && x[at] > y[at];
}

/** Whether ClawHub shows this version from this commit. One from anywhere else is an error. */
async function onClawHub(deps: Deps, version: string, commit: string): Promise<boolean> {
  const there = await get(deps, `${CLAWHUB}/versions/${version}`);
  if (!there) return false;
  const { verification } = (await there.json() as { version: { verification?: { sourceRepo?: string; sourceCommit?: string } } }).version;
  if (verification?.sourceRepo === REPO && verification.sourceCommit === commit) return true;
  throw new ForeignVersion(`ClawHub has a ${version} that was not built from ${REPO}@${commit}; look at it before anything else is published`);
}

/** Whether ClawHub still lacks this Stable. */
async function wanted(deps: Deps, stable: { version: string; commit: string; record: { rollback: boolean } }): Promise<Verdict> {
  if (stable.record.rollback) return no(`Stable was rolled back to ${stable.version}`);
  const version = pluginVersion(stable.version);
  if (await onClawHub(deps, version, stable.commit)) return no(`${version} is on ClawHub already`);
  const listed = await get(deps, CLAWHUB);
  if (!listed) throw new Error(`ClawHub does not know ${NAME}`);
  const latest = (await listed.json() as { package: { latestVersion?: string | null } }).package.latestVersion;
  if (latest && !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error(`cannot compare ${version} with ClawHub's latest version ${latest}`);
  if (latest && newer(latest, version)) return no(`ClawHub has ${latest}, which is newer than ${version}`);
  return { publish: true, version };
}

/** After a stable check: the tag to publish from, or why there is nothing to do. */
export async function next(deps: Deps): Promise<{ tag: string } | { why: string }> {
  const stable = await currentStable(deps);
  const verdict = await wanted(deps, stable);
  if (!verdict.publish) return { why: verdict.why };
  if (!await github(deps, `.github/workflows/${WORKFLOW}`, stable.commit)) return { why: `${stable.version} is from before ${WORKFLOW}` };
  const trusted = await get(deps, `${CLAWHUB}/trusted-publisher`);
  const publisher = (await trusted?.json() as { trustedPublisher: { repository: string; workflowFilename: string; environment?: string } | null } | undefined)?.trustedPublisher;
  if (publisher?.repository !== REPO || publisher.workflowFilename !== WORKFLOW || publisher.environment) {
    return { why: `ClawHub does not take ${NAME} from ${REPO} and ${WORKFLOW} (without an environment)` };
  }
  return { tag: `v${stable.version}` };
}

/** In the run on that tag: publish only if this commit is still Stable and the packed folder is its plugin. */
export async function check(deps: Deps, sha: string, packageDir: string): Promise<Verdict> {
  const stable = await currentStable(deps);
  if (stable.commit !== sha) return no(`this run is on ${sha}, and Stable is ${stable.version} (${stable.commit})`);
  const verdict = await wanted(deps, stable);
  if (!verdict.publish) return verdict;
  for (const file of ['package.json', 'openclaw.plugin.json']) {
    const packed = JSON.parse(readFileSync(join(packageDir, file), 'utf8')) as { version?: string; name?: string };
    if (packed.version !== verdict.version || (file === 'package.json' && packed.name !== NAME)) {
      throw new Error(`${file} was packed as ${packed.name}@${packed.version}, not as ${NAME}@${verdict.version}`);
    }
  }
  return verdict;
}

/** After the upload: waits for ClawHub's scan, which shows the version only once it has passed. An outage in between is waited out. */
export async function confirm(deps: Deps, sha: string, version: string, tries = 60, pauseMs = 30_000): Promise<void> {
  for (let attempt = 1, last = 'it is not public yet'; ; attempt++) {
    try {
      if (await onClawHub(deps, version, sha)) return;
      last = 'it is not public yet';
    } catch (e) {
      if (e instanceof ForeignVersion) throw e;
      last = e instanceof Error ? e.message : String(e);
    }
    if (attempt === tries) throw new Error(`ClawHub took the upload of ${version}, but does not show it after ${Math.round(tries * pauseMs / 60_000)} minutes (${last}); its scan may have held it back`);
    await Bun.sleep(pauseMs);
  }
}

if (import.meta.main) {
  const [command, dir] = process.argv.slice(2);
  const deps: Deps = { fetch, token: process.env.GH_TOKEN };
  const output = (line: string) => appendFileSync(process.env.GITHUB_OUTPUT ?? '/dev/stdout', `${line}\n`);
  try {
    if (command === 'next') {
      const found = await next(deps);
      if ('tag' in found) output(`tag=${found.tag}`);
      console.log('tag' in found ? `Publish from ${found.tag}.` : `::notice::Nothing to publish: ${found.why}.`);
    } else if (command === 'check' && dir) {
      const verdict = await check(deps, process.env.GITHUB_SHA ?? '', dir);
      output(`publish=${verdict.publish}`);
      console.log(verdict.publish ? `${NAME}@${verdict.version} is ready to publish.` : `::notice::Nothing to publish: ${verdict.why}.`);
    } else if (command === 'confirm') {
      const version = pluginVersion(readFileSync(join(import.meta.dir, '../VERSION'), 'utf8'));
      await confirm(deps, process.env.GITHUB_SHA ?? '', version);
      console.log(`${NAME}@${version} is on ClawHub, from this commit.`);
    } else {
      console.error('Usage: bun scripts/openclaw-publish.ts next | check <package-dir> | confirm');
      process.exit(2);
    }
  } catch (e) {
    console.log(`::error::OpenClaw plugin: ${e instanceof Error ? e.message : String(e)}. Stable is not affected. Docs: docs/RELEASING.md#openclaw-plugin-on-clawhub`);
    process.exit(1);
  }
}
