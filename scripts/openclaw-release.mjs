// Release control only. scripts/pack-openclaw-plugin.ts owns the artifact and version mapping.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const name = '@gbrain/gbrain';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);

// A daily check can finish without moving stable, including on a record backfill.
// Tags that predate the publisher cannot receive a workflow dispatch.
export function promotedPlugin(previous, runGit = git) {
  const sha = runGit('rev-parse', '--verify', 'refs/tags/stable^{commit}');
  if (sha === previous || !runGit('ls-tree', '--name-only', sha, '.github/workflows/publish-openclaw.yml')) return null;
  const version = runGit('show', `${sha}:VERSION`);
  if (!/^\d+\.\d+\.\d+\.\d{1,3}$/.test(version)) throw new Error('Invalid GBrain release version');
  const tag = `stable-v${version}`;
  if (runGit('rev-parse', `refs/tags/${tag}^{commit}`) !== sha) throw new Error('Stable record tag mismatch');
  return { tag, sha };
}

export function assertStable(record, version, sha) {
  if (record.channel !== 'stable' || record.rollback !== false || record.version !== version || record.commit !== sha) {
    throw new Error('Not the current forward stable promotion');
  }
}

export async function alreadyPublished(version, sha, get = fetch) {
  const response = await get(`https://clawhub.ai/api/v1/packages/${encodeURIComponent(name)}/versions/${version}`,
    { signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`ClawHub version lookup returned HTTP ${response.status}`);
  const data = await response.json();
  const proof = data.version?.verification;
  if (data.package?.name !== name || data.version?.version !== version || proof?.sourceRepo !== 'garrytan/gbrain' ||
      proof.sourcePath !== 'packages/openclaw-plugin' || proof.sourceCommit !== sha) {
    throw new Error('Existing ClawHub version does not match the approved GBrain source');
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, arg] = process.argv.slice(2);
  if (command === 'promotion') {
    const promotion = promotedPlugin(arg);
    if (promotion) {
      output('tag', promotion.tag);
      output('sha', promotion.sha);
    }
  } else if (command === 'verify') {
    const sha = git('rev-parse', 'HEAD');
    const version = readFileSync('VERSION', 'utf8').trim();
    assertStable(JSON.parse(git('show', 'refs/openclaw/record:stable.json')), version, sha);
    const pkg = JSON.parse(readFileSync(join(arg, 'package.json'), 'utf8'));
    const manifest = JSON.parse(readFileSync(join(arg, 'openclaw.plugin.json'), 'utf8'));
    if (pkg.name !== name || manifest.id !== 'gbrain' || pkg.version !== manifest.version || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
      throw new Error('Unexpected OpenClaw plugin identity or version');
    }
    const exists = await alreadyPublished(pkg.version, sha);
    console.log(`${name}@${pkg.version}: ${exists ? 'already published from this revision' : 'ready to publish'}`);
    output('exists', exists);
  } else {
    throw new Error('Expected promotion or verify');
  }
}
