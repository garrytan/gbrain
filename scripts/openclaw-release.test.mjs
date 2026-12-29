import assert from 'node:assert/strict';
import test from 'node:test';
import { alreadyPublished, promotedPlugin, assertStable } from './openclaw-release.mjs';

const sha = 'a'.repeat(40), old = 'b'.repeat(40), version = '0.60.893.0';

test('skip unchanged stable and older tags without a publisher; require the immutable tag', () => {
  const fixture = (workflow, target) => (...args) => {
    if (args.at(-1) === 'refs/tags/stable^{commit}') return sha;
    if (args[0] === 'ls-tree') return workflow;
    if (args[0] === 'show') return version;
    assert.deepEqual(args, ['rev-parse', `refs/tags/stable-v${version}^{commit}`]);
    return target;
  };
  assert.equal(promotedPlugin(sha, fixture('workflow', sha)), null);
  assert.equal(promotedPlugin(old, fixture('', sha)), null);
  assert.deepEqual(promotedPlugin(old, fixture('workflow', sha)), { tag: `stable-v${version}`, sha });
  assert.throws(() => promotedPlugin(old, fixture('workflow', old)), /tag mismatch/);
});

test('only the current non-rollback promotion can publish, even on manual retry', () => {
  const record = { channel: 'stable', rollback: false, commit: sha, version };
  assert.doesNotThrow(() => assertStable(record, version, sha));
  for (const change of [{ rollback: true }, { rollback: undefined }, { channel: 'edge' },
                        { version: '0.60.894.0' }, { commit: old }]) {
    assert.throws(() => assertStable({ ...record, ...change }, version, sha));
  }
});

test('skip an identical release, fail on conflicts or registry errors', async () => {
  const plugin = '0.60.893000';
  const verification = { sourceRepo: 'garrytan/gbrain', sourcePath: 'packages/openclaw-plugin', sourceCommit: sha };
  const lookup = async () => Response.json({ package: { name: '@gbrain/gbrain' }, version: { version: plugin, verification } });
  assert.equal(await alreadyPublished(plugin, sha, lookup), true);
  assert.equal(await alreadyPublished(plugin, sha, async () => new Response(null, { status: 404 })), false);
  await assert.rejects(alreadyPublished(plugin, old, lookup), /does not match/);
  await assert.rejects(alreadyPublished(plugin, sha, async () => new Response(null, { status: 503 })), /HTTP 503/);
});
