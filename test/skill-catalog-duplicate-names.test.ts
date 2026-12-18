/**
 * Two skill folders that declare the same frontmatter name (a folder copied to
 * make a variant keeps its name) were both listed by list_skills under that
 * name, each with its own description and triggers, while get_skill resolved
 * the name to the first folder: the other skill could not be fetched, and an
 * agent that picked it by its triggers was handed the first one's body.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { buildSkillCatalog, getSkillDetail } from '../src/core/skill-catalog.ts';

const local = { remote: false, config: {} } as OperationContext;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function skillsDir(skills: Array<{ folder: string; name: string; description: string; trigger: string; body: string }>, manifest = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-dup-names-'));
  dirs.push(dir);
  for (const s of skills) {
    mkdirSync(join(dir, s.folder));
    writeFileSync(join(dir, s.folder, 'SKILL.md'),
      `---\nname: ${s.name}\ndescription: ${s.description}\ntriggers:\n  - ${s.trigger}\n---\n\n${s.body}\n`);
  }
  if (manifest) {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ skills: skills.map(s => ({ name: s.name, path: `${s.folder}/SKILL.md` })) }));
  }
  return dir;
}

const SKILLS = [
  { folder: 'meeting-prep', name: 'meeting-prep', description: 'Prepare a meeting brief', trigger: 'prepare a meeting', body: 'MEETING BODY' },
  { folder: 'meeting-prep-board', name: 'meeting-prep', description: 'Prepare a board meeting brief with the deck', trigger: 'prepare a board meeting', body: 'BOARD BODY' },
  { folder: 'daily-standup', name: 'standup', description: 'Run the daily standup', trigger: 'run the standup', body: 'STANDUP BODY' },
];

/** Every listed name, fetched with get_skill: its body must be the one of the skill that list_skills described. */
function listedAndFetched(dir: string) {
  return buildSkillCatalog(local, dir, 'config').skills.map(s => {
    const detail = getSkillDetail(local, dir, s.name);
    return { name: s.name, listed: s.description, triggers: s.triggers, fetched: detail.frontmatter.description, body: detail.body.trim() };
  });
}

describe('list_skills / get_skill with two folders that share a frontmatter name', () => {
  test.each([['derived manifest', false], ['manifest.json', true]] as const)('%s: each listed name fetches its own skill', (_label, manifest) => {
    expect(listedAndFetched(skillsDir(SKILLS, manifest))).toEqual([
      { name: 'meeting-prep', listed: 'Prepare a meeting brief', triggers: ['prepare a meeting'], fetched: 'Prepare a meeting brief', body: 'MEETING BODY' },
      { name: 'meeting-prep-board', listed: 'Prepare a board meeting brief with the deck', triggers: ['prepare a board meeting'], fetched: 'Prepare a board meeting brief with the deck', body: 'BOARD BODY' },
      { name: 'standup', listed: 'Run the daily standup', triggers: ['run the standup'], fetched: 'Run the daily standup', body: 'STANDUP BODY' },
    ]);
  });

  test('a name used once keeps its frontmatter name, whatever its folder', () => {
    const dir = skillsDir([SKILLS[0]!, SKILLS[2]!]);
    expect(buildSkillCatalog(local, dir, 'config').skills.map(s => s.name)).toEqual(['meeting-prep', 'standup']);
    expect(getSkillDetail(local, dir, 'standup').body.trim()).toBe('STANDUP BODY');
  });
});
