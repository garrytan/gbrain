/**
 * A SKILL.md saved with a UTF-8 BOM (and/or CRLF line endings, as Windows
 * editors write it) lost its frontmatter in the skill catalog: the `---` fence
 * was matched on the raw text. With a BOM, list_skills listed the skill under
 * its folder name with no description, no triggers (so nothing routed to it),
 * `usable_tools: []` and `mutating: false`; get_skill returned the YAML block
 * as part of the body. With CRLF the name and the body were wrong the same way.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { buildSkillCatalog, getSkillDetail } from '../src/core/skill-catalog.ts';
import { loadSkillTriggerIndex } from '../src/core/skill-trigger-index.ts';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';
import { computeSkillHealth } from '../src/core/skill-health.ts';
import { descriptionBytes } from '../src/core/skill-drift.ts';

const local = { remote: false, config: {} } as OperationContext;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const VARIANTS = { lf: ['', '\n'], bom: ['﻿', '\n'], crlf: ['', '\r\n'], 'bom-crlf': ['﻿', '\r\n'] } as const;

function skill(name: string, bom: string, eol: string): string {
  return bom + ['---', `name: ${name}`, 'description: File the notes of a meeting', 'triggers:', '  - "file my meeting notes"',
    'tools: [search, put_page]', 'mutating: true', '---', '', '# Meeting notes', '', 'Search first, then write the page.', ''].join(eol);
}

function skillsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-bom-crlf-'));
  dirs.push(dir);
  for (const [variant, [bom, eol]] of Object.entries(VARIANTS)) {
    mkdirSync(join(dir, `folder-${variant}`));
    writeFileSync(join(dir, `folder-${variant}`, 'SKILL.md'), skill(`notes-${variant}`, bom, eol));
  }
  return dir;
}

describe('SKILL.md with a BOM or CRLF line endings', () => {
  test('parseSkillFrontmatter reads the same frontmatter for every variant', () => {
    for (const [variant, [bom, eol]] of Object.entries(VARIANTS)) {
      const fm = parseSkillFrontmatter(skill(`notes-${variant}`, bom, eol));
      expect({ variant, name: fm?.name, tools: fm?.tools, triggers: fm?.triggers, mutating: fm?.mutating })
        .toEqual({ variant, name: `notes-${variant}`, tools: ['search', 'put_page'], triggers: ['file my meeting notes'], mutating: true });
    }
  });

  test('list_skills, get_skill and the trigger index see the frontmatter of every variant', () => {
    const dir = skillsDir();
    const listed = buildSkillCatalog(local, dir, 'config').skills;
    expect(listed.map(s => ({ name: s.name, description: s.description, triggers: s.triggers, usable: s.usable_tools, mutating: s.mutating })))
      .toEqual(Object.keys(VARIANTS).sort().map(variant => ({
        name: `notes-${variant}`, description: 'File the notes of a meeting', triggers: ['file my meeting notes'], usable: ['search', 'put_page'], mutating: true,
      })));
    for (const s of listed) {
      const body = getSkillDetail(local, dir, s.name).body;
      expect({ name: s.name, yaml: body.includes('name:'), heading: body.trimStart().startsWith('# Meeting notes') }).toEqual({ name: s.name, yaml: false, heading: true });
    }
    expect(loadSkillTriggerIndex(dir).filter(e => e.trigger === 'file my meeting notes').map(e => e.skillPath).sort())
      .toEqual(Object.keys(VARIANTS).map(v => `skills/folder-${v}/SKILL.md`).sort());
  });

  test('skill health sees the triggers and the description size of every variant', () => {
    const dir = skillsDir();
    const health = computeSkillHealth({ skillsDir: dir, surface: null, budgets: new Map(), bundled: new Set(), isManaged: () => true });
    expect(health.findings.map(f => `${f.skill} ${f.code}`)).toEqual([]);
    for (const [variant, [bom, eol]] of Object.entries(VARIANTS)) {
      expect([variant, descriptionBytes(skill(`notes-${variant}`, bom, eol))]).toEqual([variant, Buffer.byteLength('File the notes of a meeting')]);
    }
  });
});
