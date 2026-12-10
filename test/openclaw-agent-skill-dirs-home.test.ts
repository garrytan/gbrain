/**
 * A roster agent's own workspace written as ~/... sits under OpenClaw's home,
 * which is OPENCLAW_HOME when it is set, the same as the default agent's.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { openclawExtraDirs, openclawSkillRoots } from '../src/core/setup/openclaw-skill-plugin.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-oc-agent-skills-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a roster agent's ~/ workspace resolves under OPENCLAW_HOME", async () => {
  const home = join(root, 'home');
  const openclawHome = join(root, 'openclaw-home');
  mkdirSync(join(openclawHome, 'ws', 'skills'), { recursive: true });
  mkdirSync(join(home, 'ws', 'skills'), { recursive: true });
  await withEnv({ HOME: home, OPENCLAW_HOME: openclawHome, OPENCLAW_STATE_DIR: undefined, OPENCLAW_CONFIG_PATH: undefined, OPENCLAW_PROFILE: undefined }, async () => {
    const roster = [{ id: 'writer', workspace: '~/ws' }, { id: 'other', workspace: '~/elsewhere' }];
    expect(openclawSkillRoots('writer', null, { roster }).roots).toEqual([{ dir: join(openclawHome, 'ws', 'skills'), source: 'openclaw-workspace' }]);
  });
});

test('openclawExtraDirs parses skills.load.extraDirs safely: tilde, relative, dedupe (last-listed wins), boundary safety, and missing/malformed/unreadable config (GST-5897)', async () => {
  const home = join(root, 'extra-home');
  const openclawHome = join(root, 'extra-oc-home');
  const state = join(root, 'extra-state');
  const lowDir = join(openclawHome, '.gskills', 'low');
  const highDir = join(root, 'rel-high');
  const winTildeDir = join(openclawHome, '.gskills', 'win-local');
  const aliasLink = join(root, 'low-alias');
  const regularFile = join(root, 'not-a-dir.txt');
  const wsSkills = join(state, 'workspace', 'skills');
  const managedSkills = join(state, 'skills');
  mkdirSync(home, { recursive: true });
  mkdirSync(lowDir, { recursive: true });
  mkdirSync(highDir, { recursive: true });
  mkdirSync(winTildeDir, { recursive: true });
  mkdirSync(wsSkills, { recursive: true });
  mkdirSync(managedSkills, { recursive: true });
  symlinkSync(lowDir, aliasLink);
  writeFileSync(regularFile, 'plain file');

  const baseEnv = {
    HOME: home,
    OPENCLAW_HOME: openclawHome,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_PROFILE: undefined,
  };

  // Missing openclaw.json -> []
  await withEnv(baseEnv, async () => {
    expect(openclawExtraDirs()).toEqual([]);
  });

  // Malformed JSON5, non-object JSON, and non-array extraDirs -> [] without throwing
  for (const raw of ['{ invalid json', '[]', '"str"', 'null', JSON.stringify({ skills: { load: { extraDirs: 'not-an-array' } } })]) {
    writeFileSync(join(state, 'openclaw.json'), raw);
    await withEnv(baseEnv, async () => {
      expect(openclawExtraDirs()).toEqual([]);
    });
  }

  // Unreadable openclaw.json path (EISDIR) -> [] without throwing on both openclawExtraDirs and openclawSkillRoots
  const dirConfig = join(root, 'config-is-a-dir');
  mkdirSync(dirConfig, { recursive: true });
  await withEnv({ ...baseEnv, OPENCLAW_CONFIG_PATH: dirConfig }, async () => {
    expect(openclawExtraDirs()).toEqual([]);
    expect(openclawSkillRoots('main', null, { roster: [] }).roots).toEqual([{ dir: realpathSync(managedSkills), source: 'openclaw-managed' }]);
  });

  // Valid JSON5 with tilde (POSIX & Windows), relative path, duplicates (including symlink alias),
  // non-string/blank/control-char/~otheruser/filesystem-root entries, and overlap with workspace/managed
  const relHigh = relative(process.cwd(), highDir);
  writeFileSync(
    join(state, 'openclaw.json'),
    `{
      // JSON5 comment
      skills: {
        load: {
          extraDirs: [
            "~/.gskills/low",
            ${JSON.stringify(relHigh)},
            "~/.gskills/win-local",
            ${JSON.stringify('~\\.gskills\\win-local')},
            ${JSON.stringify(aliasLink)},
            ${JSON.stringify(wsSkills)},
            ${JSON.stringify(regularFile)},
            "~/does-not-exist",
            "~otheruser/skills",
            ${JSON.stringify('/tmp/bad\u0000path')},
            "/",
            "   ",
            42,
            null,
          ],
        },
      },
    }`,
  );

  await withEnv(baseEnv, async () => {
    const extras = openclawExtraDirs();
    // Deduplicated preserving last-listed-wins config order (lowest first -> aliasLink moved after relHigh & win-local)
    expect(extras).toEqual([
      highDir,
      winTildeDir,
      aliasLink,
      wsSkills,
      regularFile,
      join(openclawHome, 'does-not-exist'),
    ]);

    // openclawSkillRoots reverses extraDirs so last-listed (lowDir via aliasLink) beats winTildeDir beats highDir,
    // drops missing dirs and regular files, and keeps workspace/managed ahead of extraDirs without duplicates.
    // Prior filesystem-root or removed config-owned extras are NEVER re-admitted on offline refresh.
    const removedExtra = join(root, 'removed-extra');
    mkdirSync(removedExtra, { recursive: true });
    const { roots } = openclawSkillRoots('main', null, {
      roster: [],
      prior: [
        { dir: '/', source: 'openclaw-bundled' },
        { dir: removedExtra, source: 'openclaw-extra' },
      ],
    });
    expect(roots).toEqual([
      { dir: realpathSync(wsSkills), source: 'openclaw-workspace' },
      { dir: realpathSync(managedSkills), source: 'openclaw-managed' },
      { dir: realpathSync(lowDir), source: 'openclaw-extra' },
      { dir: realpathSync(winTildeDir), source: 'openclaw-extra' },
      { dir: realpathSync(highDir), source: 'openclaw-extra' },
    ]);

    // Gateway-reported workspaceDir and managedSkillsDir differing from local defaults are recorded in hostRoots
    // and preserved across offline refreshes without resurrecting removed config extraDirs.
    const gwWs = join(root, 'gw-workspace');
    const gwManaged = join(root, 'gw-managed-skills');
    mkdirSync(join(gwWs, 'skills'), { recursive: true });
    mkdirSync(gwManaged, { recursive: true });
    const online = openclawSkillRoots(
      'main',
      { via: 'gateway', workspaceDir: gwWs, managedSkillsDir: gwManaged, skills: [], listed: new Set(), visible: new Set() },
      { roster: [] },
    );
    expect(online.hostRoots).toEqual([
      { dir: realpathSync(join(gwWs, 'skills')), source: 'openclaw-workspace' },
      { dir: realpathSync(gwManaged), source: 'openclaw-managed' },
    ]);
    writeFileSync(join(state, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [] } } }));
    const offline = openclawSkillRoots('main', null, { roster: [], prior: online.roots, priorHost: online.hostRoots });
    expect(offline.roots).toContainEqual({ dir: realpathSync(join(gwWs, 'skills')), source: 'openclaw-workspace' });
    expect(offline.roots).toContainEqual({ dir: realpathSync(gwManaged), source: 'openclaw-managed' });
    expect(offline.roots.some((r) => r.source === 'openclaw-extra')).toBe(false);

    // Changing agents.list[].workspace and refreshing offline without host_skill_roots drops W_old/skills
    const oldWs = join(root, 'ws-old');
    const newWs = join(root, 'ws-new');
    mkdirSync(join(oldWs, 'skills'), { recursive: true });
    mkdirSync(join(newWs, 'skills'), { recursive: true });
    const afterWsMove = openclawSkillRoots('main', null, {
      roster: [{ id: 'main', workspace: newWs }],
      prior: [{ dir: join(oldWs, 'skills'), source: 'openclaw-workspace' }],
    });
    expect(afterWsMove.roots).toContainEqual({ dir: realpathSync(join(newWs, 'skills')), source: 'openclaw-workspace' });
    expect(afterWsMove.roots.some((r) => r.dir === realpathSync(join(oldWs, 'skills')))).toBe(false);
  });
});
