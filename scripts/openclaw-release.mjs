// Run from the repo root. Only the temporary package copy is ever rewritten.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageName = '@gbrain/gbrain';
const sourcePath = 'packages/openclaw-plugin';
const sourceRepo = 'garrytan/gbrain';

export function pluginVersion(release) {
  const parts = release.split('.');
  if (parts.length !== 4 || !parts.every(p => /^(0|[1-9][0-9]*)$/.test(p))) {
    throw new Error('Expected a canonical four-component GBrain release version');
  }
  const [major, minor, patch, revision] = parts.map(BigInt);
  const encodedPatch = patch * 1000n + revision;
  if (revision >= 1000n || [major, minor, encodedPatch].some(n => n > BigInt(Number.MAX_SAFE_INTEGER))) {
    throw new Error('Release exceeds the OpenClaw SemVer encoding bounds');
  }
  return [major, minor, encodedPatch].join('.');
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
export function stamp(stage, release) {
  const version = pluginVersion(release);
  const pkg = readJson(join(stage, 'package.json'));
  const manifest = readJson(join(stage, 'openclaw.plugin.json'));
  if (pkg.name !== 'gbrain' || manifest.id !== 'gbrain' || !pkg.version || pkg.version !== manifest.version ||
      pkg.private !== true || pkg.openclaw?.release?.publishToClawHub !== true || pkg.openclaw.release.publishToNpm !== false) {
    throw new Error('Unexpected GBrain package identity, version or release policy');
  }
  pkg.name = packageName;
  pkg.version = manifest.version = version;
  for (const [file, obj] of [['package.json', pkg], ['openclaw.plugin.json', manifest]]) {
    writeFileSync(join(stage, file), JSON.stringify(obj, null, 2) + '\n');
  }
}

// 404 alone means unpublished. Never treat network/registry errors or a version collision as success.
export async function alreadyPublished(version, sha, get = fetch) {
  const response = await get(
    'https://clawhub.ai/api/v1/packages/' + encodeURIComponent(packageName) + '/versions/' + version,
    { signal: AbortSignal.timeout(20_000) },
  );
  if (response.status === 404) return false;
  if (!response.ok) throw new Error('ClawHub version lookup returned HTTP ' + response.status);
  const data = await response.json();
  const proof = data.version?.verification;
  if (data.package?.name !== packageName || data.version?.version !== version ||
      proof?.sourceRepo !== sourceRepo || proof?.sourcePath !== sourcePath || proof?.sourceCommit !== sha) {
    throw new Error('Existing ClawHub version does not match the approved GBrain source');
  }
  return true;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');

// The promotion scripts push these exact local tags atomically. An older release
// may legitimately predate this workflow; a no-op or record backfill moves no tag.
export function promotedPlugin(previous, runGit = git) {
  const sha = runGit('rev-parse', '--verify', 'refs/tags/stable^{commit}');
  if (sha === previous || !runGit('ls-tree', '--name-only', sha, '.github/workflows/publish-openclaw.yml')) return null;
  const release = runGit('show', sha + ':VERSION');
  pluginVersion(release);
  const tag = 'stable-v' + release;
  if (runGit('rev-parse', 'refs/tags/' + tag + '^{commit}') !== sha) throw new Error('Stable record tag mismatch');
  return { tag, sha };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, arg] = process.argv.slice(2);
  if (command === 'promotion') {
    const promotion = promotedPlugin(arg);
    if (promotion) {
      output('tag', promotion.tag);
      output('sha', promotion.sha);
    }
  } else if (command === 'stamp') {
    stamp(arg, readFileSync('VERSION', 'utf8').trim());
  } else if (command === 'check-registry') {
    const version = pluginVersion(readFileSync('VERSION', 'utf8').trim());
    const exists = await alreadyPublished(version, git('rev-parse', 'HEAD'));
    console.log(packageName + '@' + version + (exists ? ': already published from this commit; skipping' : ': not yet published'));
    output('exists', exists);
  } else {
    throw new Error('Expected promotion, stamp or check-registry');
  }
}
