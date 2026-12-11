/**
 * #11177: when doctor git_convergence finds a stranded modified skillpack.json on a managed
 * durable checkout, untracked canonical bundle files declared by skillpack.json under skills/
 * must be included in uncommitted_pages and fix.argv (while unrelated scratch files and paths
 * escaping skills/ stay excluded).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { gitConvergenceCheck } from '../src/commands/doctor/checks/git-convergence.ts';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { bindSource, createGitCoalescingFixture, git, harden } from './helpers/git-coalescing-fixture.ts';

const { makeRepo, withBrain, dispose } = createGitCoalescingFixture('11177');
afterAll(dispose);

describe('#11177 git_convergence includes untracked skillpack bundle files', () => {
  test('includes untracked declared skill bundle files alongside modified skillpack.json and excludes scratch/unsafe paths', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'pack');
    mkdirSync(join(repo.root, 'skills', 'existing-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'existing-skill', 'SKILL.md'), '---\nname: existing-skill\n---\nExisting.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'example-pack',
      brain_resident: true,
      skills: ['skills/existing-skill'],
      shared_skills: {
        schema_version: 2,
        skills: [{ name: 'existing-skill', revision: 'rev-1', files: [{ path: 'skills/existing-skill/SKILL.md' }] }],
      },
    }, null, 2) + '\n');
    git(repo.root, 'add', 'skillpack.json', 'skills/existing-skill/SKILL.md');
    git(repo.root, 'commit', '-q', '-m', 'Seed skillpack');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);
    expect((await gitConvergenceCheck(engine))?.status).toBe('ok');

    mkdirSync(join(repo.root, 'skills', 'new-skill', 'references'), { recursive: true });
    mkdirSync(join(repo.root, 'skills', 'unlisted-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'SKILL.md'), '---\nname: new-skill\n---\nNew skill.\n');
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'references', 'guide.md'), 'Guide.\n');
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'scratch.tmp'), 'not declared\n');
    writeFileSync(join(repo.root, 'skills', 'unlisted-skill', 'SKILL.md'), 'unlisted\n');
    writeFileSync(join(repo.root, 'scratch.md'), 'unrelated scratch\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'example-pack',
      brain_resident: true,
      skills: ['skills/existing-skill', 'skills/new-skill', '../escape'],
      shared_skills: {
        schema_version: 2,
        skills: [
          { name: 'existing-skill', revision: 'rev-1', files: [{ path: 'skills/existing-skill/SKILL.md' }] },
          {
            name: 'new-skill',
            revision: 'rev-2',
            files: [
              { path: 'skills/new-skill/SKILL.md' },
              { path: 'skills/new-skill/references/guide.md' },
              { path: 'skills/../scratch.md' },
            ],
          },
        ],
      },
    }, null, 2) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    const rootEntry = (check!.details as { roots: Array<{ root: string; stranded?: boolean; uncommitted_pages?: string[] }> }).roots[0]!;
    expect(rootEntry.stranded).toBe(true);
    expect(rootEntry.uncommitted_pages).toEqual([
      'skillpack.json',
      'skills/new-skill/SKILL.md',
      'skills/new-skill/references/guide.md',
    ]);
    expect(check!.fix?.argv).toEqual([
      'gbrain', 'git', 'commit-push', '--path', repo.root, '-m', 'gbrain: persist canonical memory update', '--',
      'skillpack.json', 'skills/new-skill/SKILL.md', 'skills/new-skill/references/guide.md',
    ]);

    const fixed = commitAndPush({
      repo: repo.root,
      cwd: repo.root,
      paths: rootEntry.uncommitted_pages!,
      message: 'gbrain: persist canonical memory update',
    });
    expect(fixed.committed).toBeTruthy();
    const committedFiles = git(repo.root, 'show', '--name-only', '--format=', fixed.committed!).split('\n').filter(Boolean).sort();
    expect(committedFiles).toEqual(['skillpack.json', 'skills/new-skill/SKILL.md', 'skills/new-skill/references/guide.md']);
  }), 120_000);

  test('falls back to manifest.skills directories when shared_skills is absent and works under a subdirectory root', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'subpack');
    mkdirSync(join(repo.root, 'brain', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(repo.root, 'brain', 'skills', 'alpha', 'SKILL.md'), 'Alpha.\n');
    writeFileSync(join(repo.root, 'brain', 'skillpack.json'), JSON.stringify({ name: 'sub-pack', skills: ['skills/alpha'] }) + '\n');
    git(repo.root, 'add', 'brain/skillpack.json', 'brain/skills/alpha/SKILL.md');
    git(repo.root, 'commit', '-q', '-m', 'Seed subpack');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    const subRepo = { ...repo, root: join(repo.root, 'brain') };
    await bindSource(engine, 'default', subRepo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    mkdirSync(join(repo.root, 'brain', 'skills', 'beta'), { recursive: true });
    writeFileSync(join(repo.root, 'brain', 'skills', 'beta', 'SKILL.md'), 'Beta.\n');
    writeFileSync(join(repo.root, 'brain', 'skillpack.json'), JSON.stringify({ name: 'sub-pack', skills: ['skills/alpha', 'skills/beta'] }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[] }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages).toEqual(['brain/skillpack.json', 'brain/skills/beta/SKILL.md']);
  }), 120_000);
});
