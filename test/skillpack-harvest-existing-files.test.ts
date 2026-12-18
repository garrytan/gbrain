/**
 * `gbrain skillpack harvest` never overwrites a file gbrain already has (the
 * copy skips existing targets), but it linted, reported and rolled back every
 * planned target as if it had written it. A privacy-lint hit then deleted
 * gbrain's own files: the whole existing skill folder under --overwrite-local
 * (even when the hit was in gbrain's unchanged copy and nothing was written),
 * and an existing paired source of a new skill.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { runHarvest } from '../src/core/skillpack/harvest.ts';

const created: string[] = [];
afterEach(() => {
  for (const p of created.splice(0)) rmSync(p, { recursive: true, force: true });
});

function dir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  created.push(d);
  return d;
}

const SKILL = (description: string, body: string, sources = '') =>
  `---\nname: meeting-prep\ndescription: ${description}\ntriggers:\n  - prep the meeting\n${sources}---\n\n${body}\n`;
const SOURCES = 'sources:\n  - src/commands/meeting-prep.ts\n';

/** A gbrain checkout that already ships skills/meeting-prep and its paired command. */
function gbrainWithSkill(skillBody = 'Version one.'): string {
  const root = dir('sp-hx-gbrain-');
  mkdirSync(join(root, 'skills', 'meeting-prep'), { recursive: true });
  mkdirSync(join(root, 'src', 'commands'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli.ts'), '// stub');
  writeFileSync(join(root, 'openclaw.plugin.json'), JSON.stringify({ name: 'gbrain', version: '0.0.0', skills: ['skills/meeting-prep'], shared_deps: [] }, null, 2));
  writeFileSync(join(root, 'skills', 'meeting-prep', 'SKILL.md'), SKILL('v1', skillBody, SOURCES));
  writeFileSync(join(root, 'skills', 'meeting-prep', 'notes.md'), 'gbrain-only notes\n');
  writeFileSync(join(root, 'src', 'commands', 'meeting-prep.ts'), '// gbrain command v1\n');
  return root;
}

function host(files: Record<string, string>): string {
  const root = dir('sp-hx-host-');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

function patterns(...lines: string[]): string {
  const p = join(dir('sp-hx-pat-'), 'patterns.txt');
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

const gbrainFiles = (root: string) => ({
  skill: existsSync(join(root, 'skills', 'meeting-prep', 'SKILL.md')),
  notes: existsSync(join(root, 'skills', 'meeting-prep', 'notes.md')),
  command: existsSync(join(root, 'src', 'commands', 'meeting-prep.ts')),
});

describe('harvest --overwrite-local over a skill gbrain already has', () => {
  test('a privacy match in gbrain\'s own unchanged file writes nothing and deletes nothing', () => {
    // The default patterns match an email address; gbrain's copy already carries one.
    const gbrainRoot = gbrainWithSkill('Write to the organizer, e.g. organizer@example.invalid.');
    const hostRoot = host({
      'skills/meeting-prep/SKILL.md': readFileSync(join(gbrainRoot, 'skills', 'meeting-prep', 'SKILL.md'), 'utf-8'),
      'src/commands/meeting-prep.ts': readFileSync(join(gbrainRoot, 'src', 'commands', 'meeting-prep.ts'), 'utf-8'),
    });
    const result = runHarvest({ slug: 'meeting-prep', hostRepoRoot: hostRoot, gbrainRoot, overwriteLocal: true, privatePatternsPath: patterns() });
    expect({ status: result.status, files: result.filesCopied }).toEqual({ status: 'harvested', files: [] });
    expect(gbrainFiles(gbrainRoot)).toEqual({ skill: true, notes: true, command: true });
  });

  test('a privacy match in a new host file removes that file only', () => {
    const gbrainRoot = gbrainWithSkill();
    const hostRoot = host({
      'skills/meeting-prep/SKILL.md': SKILL('v2', 'Version two.', SOURCES),
      'skills/meeting-prep/agenda.md': 'Ask alice-example for the agenda.\n',
      'src/commands/meeting-prep.ts': '// host command v2\n',
    });
    const result = runHarvest({ slug: 'meeting-prep', hostRepoRoot: hostRoot, gbrainRoot, overwriteLocal: true, privatePatternsPath: patterns('alice-example') });
    expect(result.status).toBe('lint_failed');
    expect(existsSync(join(gbrainRoot, 'skills', 'meeting-prep', 'agenda.md'))).toBe(false);
    expect(gbrainFiles(gbrainRoot)).toEqual({ skill: true, notes: true, command: true });
  });

  test('the result lists only the files written, not the existing ones it skipped', () => {
    const gbrainRoot = gbrainWithSkill();
    const hostRoot = host({
      'skills/meeting-prep/SKILL.md': SKILL('v2', 'Version two.'),
      'skills/meeting-prep/agenda.md': 'Agenda template.\n',
    });
    const result = runHarvest({ slug: 'meeting-prep', hostRepoRoot: hostRoot, gbrainRoot, overwriteLocal: true, privatePatternsPath: patterns() });
    expect(result.status).toBe('harvested');
    expect(result.filesCopied).toEqual([join(gbrainRoot, 'skills', 'meeting-prep', 'agenda.md')]);
  });
});

test('a new skill whose paired source gbrain already has: a privacy match keeps gbrain\'s file', () => {
  const gbrainRoot = gbrainWithSkill();
  const hostRoot = host({
    'skills/standup/SKILL.md': '---\nname: standup\ndescription: standup\ntriggers:\n  - run the standup\nsources:\n  - src/commands/meeting-prep.ts\n---\n\nAsk alice-example.\n',
    'src/commands/meeting-prep.ts': '// host command\n',
  });
  const result = runHarvest({ slug: 'standup', hostRepoRoot: hostRoot, gbrainRoot, privatePatternsPath: patterns('alice-example') });
  expect(result.status).toBe('lint_failed');
  expect(existsSync(join(gbrainRoot, 'skills', 'standup'))).toBe(false);
  expect(readFileSync(join(gbrainRoot, 'src', 'commands', 'meeting-prep.ts'), 'utf-8')).toBe('// gbrain command v1\n');
});
