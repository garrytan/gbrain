/**
 * `gbrain skillpack scaffold <name>|--all` (and the OpenClaw workspace scaffold,
 * `scaffold --harness openclaw`) wrote skills into a workspace whose
 * skills/manifest.json the skill catalog serves verbatim, without registering
 * them there: list_skills never listed them and get_skill answered "Skill not
 * found". `skillpack sync` registers only the skills it scaffolds itself
 * (#4831), so it never picked them up afterwards either.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { buildSkillCatalog, getSkillDetail } from '../src/core/skill-catalog.ts';

const REPO = resolve(import.meta.dir, '..');
const local = { remote: false, config: {} } as OperationContext;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function gbrain(args: string[], home: string) {
  return spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), ...args], { cwd: REPO, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, GBRAIN_HOME: home, HOME: home, OPENCLAW_WORKSPACE: '' } });
}

/** A workspace whose skills/manifest.json lists one skill of the user's own. */
function workspaceWithManifest(): { workspace: string; home: string; skills: string } {
  const workspace = mkdtempSync(join(tmpdir(), 'gbrain-scaffold-manifest-ws-')), home = mkdtempSync(join(tmpdir(), 'gbrain-scaffold-manifest-home-'));
  dirs.push(workspace, home);
  const skills = join(workspace, 'skills');
  mkdirSync(join(skills, 'my-own'), { recursive: true });
  writeFileSync(join(skills, 'my-own', 'SKILL.md'), '---\nname: my-own\ndescription: A user skill\n---\nBody\n');
  writeFileSync(join(skills, 'manifest.json'), JSON.stringify({ skills: [{ name: 'my-own', path: 'my-own/SKILL.md' }], custom: 'kept' }, null, 2));
  return { workspace, home, skills };
}

const manifestPaths = (skills: string) =>
  (JSON.parse(readFileSync(join(skills, 'manifest.json'), 'utf8')) as { skills: Array<{ path: string }> }).skills.map(e => e.path);

describe('skillpack scaffold registers the skills it writes in an existing manifest', () => {
  test('scaffold <name>: the skill is registered, listed and fetched; a re-run registers nothing', () => {
    const { workspace, home, skills } = workspaceWithManifest();
    const run = gbrain(['skillpack', 'scaffold', 'query', '--workspace', workspace, '--json'], home);
    expect(run.status, run.stderr).toBe(0);
    expect((JSON.parse(run.stdout) as { registered?: string[] }).registered).toEqual(['query']);
    expect(manifestPaths(skills)).toEqual(['my-own/SKILL.md', 'query/SKILL.md']);
    expect((JSON.parse(readFileSync(join(skills, 'manifest.json'), 'utf8')) as { custom: string }).custom).toBe('kept');
    expect(buildSkillCatalog(local, skills, 'config').skills.map(s => s.name)).toEqual(['my-own', 'query']);
    expect(getSkillDetail(local, skills, 'query').name).toBe('query');

    const again = gbrain(['skillpack', 'scaffold', 'query', '--workspace', workspace, '--json'], home);
    expect(again.status, again.stderr).toBe(0);
    expect((JSON.parse(again.stdout) as { registered?: string[] }).registered).toBeUndefined();
    expect(manifestPaths(skills)).toEqual(['my-own/SKILL.md', 'query/SKILL.md']);
  }, 300_000);

  test('scaffold --all: every skill it writes is registered, so sync has nothing left to add', () => {
    const { workspace, home, skills } = workspaceWithManifest();
    const run = gbrain(['skillpack', 'scaffold', '--all', '--workspace', workspace, '--json'], home);
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { registered?: string[]; files: Array<{ target: string; outcome: string }> };
    const written = out.files.filter(f => f.outcome === 'wrote_new' && f.target.endsWith('/SKILL.md')).map(f => f.target.slice(skills.length + 1, -'/SKILL.md'.length)).sort();
    expect(written.length).toBeGreaterThan(10);
    expect([...(out.registered ?? [])].sort()).toEqual(written);
    for (const slug of written) expect(manifestPaths(skills)).toContain(`${slug}/SKILL.md`);
    expect(buildSkillCatalog(local, skills, 'config').count).toBe(written.length + 1);
    const sync = gbrain(['skillpack', 'sync', '--workspace', workspace, '--json'], home);
    expect((JSON.parse(sync.stdout) as { registered: string[] }).registered).toEqual([]);
  }, 300_000);

  test('scaffold --harness openclaw into the workspace registers the skills it writes', () => {
    const { workspace, home, skills } = workspaceWithManifest();
    const run = gbrain(['skillpack', 'scaffold', '--harness', 'openclaw', '--workspace', workspace, '--skill', 'query', '--json'], home);
    expect(run.status, run.stderr).toBe(0);
    expect((JSON.parse(run.stdout) as { registered?: string[] }).registered).toEqual(['query']);
    expect(manifestPaths(skills)).toEqual(['my-own/SKILL.md', 'query/SKILL.md']);
  }, 300_000);

  test('a workspace without a manifest gets none', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gbrain-scaffold-nomanifest-ws-')), home = mkdtempSync(join(tmpdir(), 'gbrain-scaffold-nomanifest-home-'));
    dirs.push(workspace, home);
    mkdirSync(join(workspace, 'skills'), { recursive: true });
    const run = gbrain(['skillpack', 'scaffold', 'query', '--workspace', workspace, '--json'], home);
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(workspace, 'skills', 'manifest.json'))).toBe(false);
    expect(getSkillDetail(local, join(workspace, 'skills'), 'query').name).toBe('query');
  }, 300_000);
});
