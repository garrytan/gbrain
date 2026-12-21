import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alreadyPublished, pluginVersion, promotedPlugin, stamp } from './openclaw-release.mjs';

test('four-part releases produce ordered stable SemVer including revisions', () => {
  const inputs = ['0.60.850.999', '0.60.851.0', '0.60.851.1', '0.61.0.0', '1.0.0.0'];
  assert.deepEqual(inputs.map(pluginVersion), ['0.60.850999', '0.60.851000', '0.60.851001', '0.61.0', '1.0.0']);
  for (const bad of ['0.60.851.1000', '0.60.851', '0.60.01.0', '0.60.-1.0', '0.60.9999999999999999.0']) {
    assert.throws(() => pluginVersion(bad));
  }
});

test('stamp scopes only the package and requires the approved identity and release policy', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-openclaw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkgPath = join(dir, 'package.json');
  const manifestPath = join(dir, 'openclaw.plugin.json');
  const pkg = { name: 'gbrain', version: '0.1.0', private: true, openclaw: { release: { publishToClawHub: true, publishToNpm: false } } };
  writeFileSync(pkgPath, JSON.stringify(pkg));
  writeFileSync(manifestPath, JSON.stringify({ id: 'another', version: '0.1.0' }));
  assert.throws(() => stamp(dir, '0.60.851.0'), /identity/);
  writeFileSync(manifestPath, JSON.stringify({ id: 'gbrain', version: '0.1.0' }));
  stamp(dir, '0.60.851.0');
  assert.deepEqual(JSON.parse(readFileSync(pkgPath)), { ...pkg, name: '@gbrain/gbrain', version: '0.60.851000' });
  assert.deepEqual(JSON.parse(readFileSync(manifestPath)), { id: 'gbrain', version: '0.60.851000' });
});

test('only a changed stable commit with this publisher and a matching record tag produces a dispatch', () => {
  const sha = 'a'.repeat(40), old = 'b'.repeat(40);
  const fixture = (workflow, target) => (...args) => {
    if (args.at(-1) === 'refs/tags/stable^{commit}') return sha;
    if (args[0] === 'ls-tree') return workflow;
    if (args[0] === 'show') return '0.60.851.0';
    assert.deepEqual(args, ['rev-parse', 'refs/tags/stable-v0.60.851.0^{commit}']);
    return target;
  };
  assert.equal(promotedPlugin(sha, fixture('workflow', sha)), null);
  assert.equal(promotedPlugin(old, fixture('', sha)), null);
  assert.deepEqual(promotedPlugin(old, fixture('workflow', sha)), { tag: 'stable-v0.60.851.0', sha });
  assert.throws(() => promotedPlugin(old, fixture('workflow', old)), /tag mismatch/);
});

test('retry skips only an existing version with matching source evidence', async () => {
  const sha = 'a'.repeat(40), version = '0.60.851000';
  const verify = { sourceRepo: 'garrytan/gbrain', sourcePath: 'packages/openclaw-plugin', sourceCommit: sha };
  const lookup = async () => Response.json({ package: { name: '@gbrain/gbrain' }, version: { version, verification: verify } });
  assert.equal(await alreadyPublished(version, sha, lookup), true);
  assert.equal(await alreadyPublished(version, sha, async () => new Response(null, { status: 404 })), false);
  await assert.rejects(alreadyPublished(version, 'b'.repeat(40), lookup), /does not match/);
  await assert.rejects(alreadyPublished(version, sha, async () => new Response(null, { status: 503 })), /HTTP 503/);
});
