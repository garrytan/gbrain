import { afterAll, beforeAll, expect, test } from 'bun:test';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { settlePublishRedactions } from '../src/core/git/redact-finish.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { gitFixtureAsync } from './helpers/git-publication.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { commitFile, git } from './helpers/worktree-refresh-fixture.ts';

let brain: Awaited<ReturnType<typeof isolatedSharedSkillsEngine>>;
beforeAll(async () => { brain = await isolatedSharedSkillsEngine(); }, 120_000);
afterAll(async () => { await brain?.close(); });

test('a restored example can be published alongside a newly redacted value', async () => {
  const repo = await gitFixtureAsync();
  try {
    await withEnv({ GBRAIN_HOME: repo.home, GBRAIN_SECRET_STORE_KEY: undefined, GBRAIN_SECRETS_ON_PUSH: undefined }, async () => {
      const { engine } = brain;
      const example = 'ghp_' + 'Zt4q'.repeat(9);
      const other = 'ghp_' + 'Xr8p'.repeat(9);
      const file = 'manual.md';
      const publish = () => commitAndPush({ repo: repo.root, cwd: repo.root, paths: [], pushOnly: true });
      const topology = await engine.topologyStore();
      await topology.setSourceLocalPath('default', repo.root);
      commitFile(repo.root, file, example + '\n');
      expect(publish().outcome).toBe('pushed');
      const marker = git(repo.remote, 'show', `main:${file}`);
      expect(marker).toMatch(/^<REDACTED:github_token:ss_[0-9a-f]{12}>$/);
      await settlePublishRedactions(engine, repo.root);
      const id = marker.slice(marker.lastIndexOf(':') + 1, -1);
      const preview = await previewRestore(engine, id);
      await applyRestore(engine, id, preview.hash, 'test');

      commitFile(repo.root, file, `${example}\n${other}\n`);
      const result = await Promise.resolve().then(publish).catch(error => ({ code: error.code }));
      expect(result).toMatchObject({ outcome: 'pushed', redaction: { values: 1 } });
      const [first, second] = git(repo.remote, 'show', `main:${file}`).split('\n');
      expect(first).toBe(example);
      expect(second).toMatch(/^<REDACTED:github_token:ss_[0-9a-f]{12}>$/);
      expect(git(repo.remote, 'log', '--all', '--oneline', '-S', other)).toBe('');
    });
  } finally { repo.cleanup(); }
}, 120_000);
