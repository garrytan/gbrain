import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { computeLosslessSyncDelta } from '../src/core/sync-delta.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('an import outside the source does not cost edited renames their page ids and aliases', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scoped-rename-')));
  try {
    await withEnv({ GBRAIN_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig') }, async () => {
      const repoPath = join(home, 'repo');
      const scope = join(repoPath, 'notes');
      mkdirSync(scope, { recursive: true });
      const repo = await makeGitFixture(repoPath);
      const git = (...args: string[]) => execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', stdio: 'pipe' });
      git('config', 'diff.renameLimit', '3');
      const names = ['topic', 'review'];
      const movedNames = [...names, 'weekly'];
      for (const name of movedNames) {
        writeFileSync(join(scope, name + '.md'), `---\ntype: note\ntitle: ${name}\n---\n${(`Details of ${name}.\n`).repeat(12)}`);
      }
      repo.commitAll('notes');
      const opts = { repoPath, srcSubpath: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 };
      await performSync(engine, { ...opts, full: true });
      const ids = await Promise.all(names.map(async name => (await engine.getPage('notes/' + name))!.id));
      for (const name of movedNames) {
        const moved = join(scope, 'filed-' + name + '.md');
        renameSync(join(scope, name + '.md'), moved);
        appendFileSync(moved, 'Filed.\n');
      }
      // Git counts these tab-containing names, which the page manifest cannot represent.
      for (let i = 0; i < 8; i++) writeFileSync(join(repoPath, `import\t${i}.md`), `# Imported ${i}\n`);
      repo.commitAll('file notes and import');
      const base = git('rev-parse', 'HEAD~1').trim();
      expect(git('diff', '-M', '--name-status', base, 'HEAD')).not.toMatch(/^R/m);
      // This title competes in the full range even though its file is outside the source.
      writeFileSync(join(repoPath, 'digest.md'), '# weekly\n');
      repo.commitAll('add digest');

      const result = await performSync(engine, opts);
      const movedIds = await Promise.all(names.map(async name => (await engine.getPage('notes/filed-' + name))?.id));
      expect({ renamed: result.renamed, ids: movedIds }).toEqual({ renamed: names.length, ids });
      expect(result.identityDowngrades).toMatchObject([{ from: 'notes/weekly.md', to: 'notes/filed-weekly.md', reason: 'title_not_unique' }]);
      const redirects = await engine.executeRaw<{ alias_slug: string; canonical_slug: string }>(
        'SELECT alias_slug, canonical_slug FROM slug_aliases WHERE source_id=$1 ORDER BY alias_slug', ['default']);
      expect(redirects).toEqual(names.slice().sort().map(name => ({ alias_slug: 'notes/' + name, canonical_slug: 'notes/filed-' + name })));

      // Before the digest was added, only unsupported paths contributed outside the source.
      const delta = await computeLosslessSyncDelta(repoPath, base, 'HEAD~1', 'notes');
      expect(delta.status === 'ok' && delta.manifest.renamed.map(r => r.to).sort())
        .toEqual(movedNames.map(name => 'notes/filed-' + name + '.md').sort());
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
