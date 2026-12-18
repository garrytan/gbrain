/**
 * `writes_pages` and `mutating` in a SKILL.md front matter: every YAML spelling
 * of the boolean counts. parseSkillFrontmatter only matched a bare lowercase
 * `true`/`false` alone on its line, so `mutating: true  # files pages`,
 * `True` or `"true"` read as absent: list_skills and get_skill reported the
 * skill as not mutating (client_guidance.mutating false, so no confirmation
 * before writes), and the filing audit skipped a page-writing skill.
 * `deprecated` was fixed for the same spellings; these two flags share the parser.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';
import { buildSkillCatalog, getSkillDetail } from '../src/core/skill-catalog.ts';
import { runFilingAudit } from '../src/core/filing-audit.ts';

const fm = (lines: string) => parseSkillFrontmatter(`---\nname: demo\ndescription: fixture\n${lines}\n---\n\nBody.\n`);

describe('parseSkillFrontmatter: writes_pages and mutating', () => {
  test.each([
    ['true', true], ['true  # files meeting pages', true], ['True', true], ['TRUE', true], ['"true"', true], ["'true'", true],
    ['false', false], ['false # read-only', false], ['False', false], ['"false"', false],
  ])('%s reads as %p', (value, expected) => {
    const parsed = fm(`writes_pages: ${value}\nmutating: ${value}`)!;
    expect({ writes_pages: parsed.writes_pages, mutating: parsed.mutating }).toEqual({ writes_pages: expected, mutating: expected });
  });

  test('absent, non-boolean or indented values stay unset', () => {
    for (const lines of ['', 'mutating: yes\nwrites_pages: 1', 'meta:\n  mutating: true\n  writes_pages: true', 'mutating: "true\nwrites_pages: true"']) {
      const parsed = fm(lines)!;
      expect({ writes_pages: parsed.writes_pages, mutating: parsed.mutating }).toEqual({ writes_pages: undefined, mutating: undefined });
    }
  });
});

describe('consumers', () => {
  const local = { remote: false, config: {} } as OperationContext;
  function skillsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-fm-flags-'));
    mkdirSync(join(dir, 'meeting-notes'));
    writeFileSync(join(dir, 'meeting-notes', 'SKILL.md'),
      '---\nname: meeting-notes\ndescription: File a meeting page\nwrites_pages: true  # under meetings/\nmutating: True\n---\n\nWrite the meeting page.\n');
    writeFileSync(join(dir, '_brain-filing-rules.json'), JSON.stringify({ rules: [{ kind: 'meeting', directory: 'meetings/' }] }));
    return dir;
  }

  test('list_skills and get_skill report the skill as mutating and page-writing', () => {
    const dir = skillsDir();
    try {
      const listed = buildSkillCatalog(local, dir, 'config').skills.find(s => s.name === 'meeting-notes')!;
      expect({ mutating: listed.mutating, writes_pages: listed.writes_pages }).toEqual({ mutating: true, writes_pages: true });
      const detail = getSkillDetail(local, dir, 'meeting-notes');
      expect({ guidance: detail.client_guidance.mutating, mutating: detail.frontmatter.mutating, writes_pages: detail.frontmatter.writes_pages })
        .toEqual({ guidance: true, mutating: true, writes_pages: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the filing audit checks a page-writing skill whose flag carries a comment', () => {
    const dir = skillsDir();
    try {
      const report = runFilingAudit(dir);
      expect(report.writesPagesSkills).toBe(1);
      expect(report.issues.map(i => `${i.type} ${i.skill}`)).toEqual(['filing_missing_writes_to meeting-notes']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
