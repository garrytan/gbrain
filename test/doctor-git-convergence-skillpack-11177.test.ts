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
      skills: ['skills/existing-skill', 'skills/new-skill'],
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
    writeFileSync(join(repo.root, 'brain', 'skills', 'beta', 'user guide.md'), 'Guide with spaces.\n');
    writeFileSync(join(repo.root, 'brain', 'skillpack.json'), JSON.stringify({ name: 'sub-pack', skills: ['skills/alpha', 'skills/beta'] }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[] }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages).toEqual(['brain/skillpack.json', 'brain/skills/beta/SKILL.md', 'brain/skills/beta/user guide.md']);
    expect(check!.fix?.argv).toContain('brain/skills/beta/user guide.md');
  }), 120_000);

  test('includes newly published skills whose names contain underscores (matching canonical skillName validator)', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'underscore');
    mkdirSync(join(repo.root, 'skills', 'base_skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'base_skill', 'SKILL.md'), 'Base.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'underscore_pack',
      brain_resident: true,
      skills: ['skills/base_skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'base_skill', revision: 'r1', files: [{ path: 'skills/base_skill/SKILL.md' }] }] },
    }, null, 2) + '\n');
    git(repo.root, 'add', 'skillpack.json', 'skills/base_skill/SKILL.md');
    git(repo.root, 'commit', '-q', '-m', 'Seed underscore pack');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    mkdirSync(join(repo.root, 'skills', 'release_notes'), { recursive: true });
    mkdirSync(join(repo.root, 'skills', 'fallback_skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'release_notes', 'SKILL.md'), 'Release notes.\n');
    writeFileSync(join(repo.root, 'skills', 'fallback_skill', 'SKILL.md'), 'Fallback.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'underscore_pack',
      brain_resident: true,
      skills: ['skills/base_skill', 'skills/release_notes', 'skills/fallback_skill'],
      shared_skills: {
        schema_version: 2,
        skills: [
          { name: 'base_skill', revision: 'r1', files: [{ path: 'skills/base_skill/SKILL.md' }] },
          { name: 'release_notes', revision: 'r2', files: [{ path: 'skills/release_notes/SKILL.md' }] },
        ],
      },
    }, null, 2) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[] }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages).toEqual([
      'skillpack.json',
      'skills/fallback_skill/SKILL.md',
      'skills/release_notes/SKILL.md',
    ]);
    expect(check!.fix?.argv).toContain('skills/release_notes/SKILL.md');
    expect(check!.fix?.argv).toContain('skills/fallback_skill/SKILL.md');
  }), 120_000);

  test('does not drop skillpack bundle files from fix.argv when tracked dirty files exceed the 200-path display cap', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'manydirty');
    mkdirSync(join(repo.root, 'notes'), { recursive: true });
    mkdirSync(join(repo.root, 'skills', 'seed-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'seed-skill', 'SKILL.md'), 'Seed.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'many-pack',
      brain_resident: true,
      skills: ['skills/seed-skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] }] },
    }) + '\n');
    for (let i = 0; i < 205; i++) {
      writeFileSync(join(repo.root, 'notes', 'n-' + String(i).padStart(3, '0') + '.md'), 'Note ' + i + '\n');
    }
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-q', '-m', 'Seed 205 notes + skillpack');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    for (let i = 0; i < 205; i++) {
      writeFileSync(join(repo.root, 'notes', 'n-' + String(i).padStart(3, '0') + '.md'), 'Edited note ' + i + '\n');
    }
    mkdirSync(join(repo.root, 'skills', 'zeta-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'zeta-skill', 'SKILL.md'), 'Zeta.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'many-pack',
      brain_resident: true,
      skills: ['skills/seed-skill', 'skills/zeta-skill'],
      shared_skills: {
        schema_version: 2,
        skills: [
          { name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] },
          { name: 'zeta-skill', revision: 'r2', files: [{ path: 'skills/zeta-skill/SKILL.md' }] },
        ],
      },
    }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[]; uncommitted_pages_total?: number }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages?.length).toBe(200);
    expect(rootEntry.uncommitted_pages_total).toBe(207);
    expect(check!.fix?.argv).toContain('skillpack.json');
    expect(check!.fix?.argv).toContain('skills/zeta-skill/SKILL.md');
  }), 120_000);

  test('withholds partial commit fix when dirty files plus skillpack bundle exceed the 500-path operational bound', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'hugeclosure');
    mkdirSync(join(repo.root, 'notes'), { recursive: true });
    mkdirSync(join(repo.root, 'skills', 'seed-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'seed-skill', 'SKILL.md'), 'Seed.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'huge-pack',
      brain_resident: true,
      skills: ['skills/seed-skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] }] },
    }) + '\n');
    for (let i = 0; i < 502; i++) {
      writeFileSync(join(repo.root, 'notes', 'n-' + String(i).padStart(3, '0') + '.md'), 'Note ' + i + '\n');
    }
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-q', '-m', 'Seed 502 notes + skillpack');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    for (let i = 0; i < 502; i++) {
      writeFileSync(join(repo.root, 'notes', 'n-' + String(i).padStart(3, '0') + '.md'), 'Edited ' + i + '\n');
    }
    mkdirSync(join(repo.root, 'skills', 'overflow-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'overflow-skill', 'SKILL.md'), 'Overflow.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'huge-pack',
      brain_resident: true,
      skills: ['skills/seed-skill', 'skills/overflow-skill'],
      shared_skills: {
        schema_version: 2,
        skills: [
          { name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] },
          { name: 'overflow-skill', revision: 'r2', files: [{ path: 'skills/overflow-skill/SKILL.md' }] },
        ],
      },
    }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    expect(check?.fix).toBeUndefined();
    expect(check?.fix_unavailable_reason).toBe('no_safe_automatic_fix');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[]; uncommitted_pages_total?: number }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages?.length).toBe(200);
    expect(rootEntry.uncommitted_pages_total).toBe(504);
  }), 120_000);

  test('withholds automatic commit and excludes forbidden secret/credential/traversal paths from uncommitted_pages', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'forbidden');
    mkdirSync(join(repo.root, 'skills', 'seed-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'seed-skill', 'SKILL.md'), 'Seed.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'forbidden-pack',
      brain_resident: true,
      skills: ['skills/seed-skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] }] },
    }) + '\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-q', '-m', 'Seed');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    mkdirSync(join(repo.root, 'skills', 'new-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'SKILL.md'), 'New.\n');
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'secrets.json'), '{}');
    writeFileSync(join(repo.root, 'scratch.md'), 'outside');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'forbidden-pack',
      brain_resident: true,
      skills: ['skills/seed-skill', 'skills/new-skill'],
      shared_skills: {
        schema_version: 2,
        skills: [
          { name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] },
          { name: 'new-skill', revision: 'r2', files: [{ path: 'skills/new-skill/SKILL.md' }, { path: 'skills/new-skill/secrets.json' }, { path: 'skills/../scratch.md' }] },
        ],
      },
    }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    expect(check?.fix).toBeUndefined();
    expect(check?.fix_unavailable_reason).toBe('no_safe_automatic_fix');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[] }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages).not.toContain('skills/new-skill/secrets.json');
    expect(rootEntry.uncommitted_pages).not.toContain('scratch.md');
  }), 120_000);

  test('keeps full commit closure when dirty skillpack.json updates already-tracked assets past the 200-path display cap', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'trackedupdate');
    mkdirSync(join(repo.root, 'notes'), { recursive: true });
    mkdirSync(join(repo.root, 'skills', 'zeta-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'zeta-skill', 'SKILL.md'), 'Old zeta.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'tracked-pack',
      brain_resident: true,
      skills: ['skills/zeta-skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'zeta-skill', revision: 'r1', files: [{ path: 'skills/zeta-skill/SKILL.md' }] }] },
    }) + '\n');
    for (let i = 0; i < 205; i++) {
      writeFileSync(join(repo.root, 'notes', 'n-' + String(i).padStart(3, '0') + '.md'), 'Note ' + i + '\n');
    }
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-q', '-m', 'Seed tracked assets');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    for (let i = 0; i < 205; i++) {
      writeFileSync(join(repo.root, 'notes', 'n-' + String(i).padStart(3, '0') + '.md'), 'Edited ' + i + '\n');
    }
    writeFileSync(join(repo.root, 'skills', 'zeta-skill', 'SKILL.md'), 'Updated zeta.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'tracked-pack',
      brain_resident: true,
      skills: ['skills/zeta-skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'zeta-skill', revision: 'r2', files: [{ path: 'skills/zeta-skill/SKILL.md' }] }] },
    }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[]; uncommitted_pages_total?: number }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages?.length).toBe(200);
    expect(rootEntry.uncommitted_pages_total).toBe(207);
    expect(check!.fix?.argv).toContain('skillpack.json');
    expect(check!.fix?.argv).toContain('skills/zeta-skill/SKILL.md');
  }), 120_000);

  test('withholds fix when an explicit declared skill file is missing, git-ignored, or replaced by a directory', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'missingexp');
    mkdirSync(join(repo.root, 'skills', 'seed-skill'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'seed-skill', 'SKILL.md'), 'Seed.\n');
    writeFileSync(join(repo.root, '.gitignore'), 'skills/new-skill/ignored.md\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'missing-pack',
      brain_resident: true,
      skills: ['skills/seed-skill'],
      shared_skills: { schema_version: 2, skills: [{ name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] }] },
    }) + '\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-q', '-m', 'Seed');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    mkdirSync(join(repo.root, 'skills', 'new-skill', 'replaced-dir'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'SKILL.md'), 'New.\n');
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'ignored.md'), 'Ignored.\n');
    writeFileSync(join(repo.root, 'skills', 'new-skill', 'replaced-dir', 'child.md'), 'Child.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({
      name: 'missing-pack',
      brain_resident: true,
      skills: ['skills/seed-skill', 'skills/new-skill'],
      shared_skills: {
        schema_version: 2,
        skills: [
          { name: 'seed-skill', revision: 'r1', files: [{ path: 'skills/seed-skill/SKILL.md' }] },
          { name: 'new-skill', revision: 'r2', files: [{ path: 'skills/new-skill/SKILL.md' }, { path: 'skills/new-skill/ignored.md' }, { path: 'skills/new-skill/missing.md' }, { path: 'skills/new-skill/replaced-dir' }] },
        ],
      },
    }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    expect(check?.fix).toBeUndefined();
    expect(check?.fix_unavailable_reason).toBe('no_safe_automatic_fix');
    const rootEntry = (check!.details as { roots: Array<{ uncommitted_pages?: string[] }> }).roots[0]!;
    expect(rootEntry.uncommitted_pages).not.toContain('skills/new-skill/replaced-dir/child.md');
  }), 120_000);

  test('includes untracked shared_deps files for legacy skillpack manifests', () => withBrain('pglite', async ({ engine, home }) => {
    const repo = makeRepo(home, 'shareddeps');
    mkdirSync(join(repo.root, 'skills', 'alpha'), { recursive: true });
    mkdirSync(join(repo.root, 'skills', 'conventions'), { recursive: true });
    writeFileSync(join(repo.root, 'skills', 'alpha', 'SKILL.md'), 'Alpha.\n');
    writeFileSync(join(repo.root, 'skills', 'conventions', 'base.md'), 'Base.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({ name: 'deps-pack', skills: ['skills/alpha'], shared_deps: ['skills/conventions'] }) + '\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-q', '-m', 'Seed');
    git(repo.root, 'push', '-q', 'origin', 'HEAD');

    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);

    writeFileSync(join(repo.root, 'skills', 'conventions', 'new-rule.md'), 'New shared convention.\n');
    writeFileSync(join(repo.root, 'skillpack.json'), JSON.stringify({ name: 'deps-pack', version: '2', skills: ['skills/alpha'], shared_deps: ['skills/conventions'] }) + '\n');

    const check = await gitConvergenceCheck(engine);
    expect(check?.status).toBe('warn');
    expect(check!.fix?.argv).toContain('skills/conventions/new-rule.md');
  }), 120_000);
});
