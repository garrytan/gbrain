/**
 * #13380: `gbrain doctor --fix` adds the brain-first callout to a skill that searches the web. It found the frontmatter
 * by comparing lines with `---`, so in a file with Windows line endings the callout went above it and the skill lost its
 * name, description and triggers. A code block right under the title got the callout inside it.
 *
 * Protects: the callout goes below the frontmatter and outside code, in the file's own line endings, and changes no other line.
 */
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoFixDryViolations } from '../src/core/dry-fix.ts';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function doctorFix(skill: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'callout-13380-'));
  dirs.push(dir);
  const file = join(dir, 'price-scan', 'SKILL.md');
  mkdirSync(join(dir, 'price-scan'));
  writeFileSync(file, skill);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ skills: [{ name: 'price-scan', path: 'price-scan/SKILL.md' }] }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture');
  expect(autoFixDryViolations(dir).fixed.map(fix => fix.status)).toEqual(['applied']);
  return readFileSync(file, 'utf8');
}

const SKILL = ['---', 'name: price-scan', 'description: Compare prices.', 'triggers:', '  - compare prices', '---', '', '# Price scan', '', 'Call web_search for each shop.', '', '## Steps', '', '1. Search.', ''];
const isCallout = (line: string) => line.startsWith('> **Convention:**');

for (const [name, bom, eol] of [['LF', '', '\n'], ['CRLF', '', '\r\n'], ['CRLF with a byte order mark', '\uFEFF', '\r\n']] as const) {
  test(`${name}: the callout goes below the frontmatter and no other line changes`, () => {
    const lines = doctorFix(bom + SKILL.join(eol)).split(eol);
    const at = lines.findIndex(isCallout);
    expect(at).toBeGreaterThan(SKILL.indexOf('# Price scan'));
    expect(lines[at + 1]).toBe('');
    lines.splice(at, 2);
    expect(lines.join(eol)).toBe(bom + SKILL.join(eol));
  });
}

test('a CRLF skill keeps its name and triggers', () => {
  expect(parseSkillFrontmatter(doctorFix(SKILL.join('\r\n')))).toMatchObject({ name: 'price-scan', triggers: ['compare prices'] });
});

for (const intro of ['', 'Run this:\n']) {
  test(`a code block under the title stays whole${intro ? ' after a line of text' : ''}`, () => {
    const block = '```bash\nweb_search "Acme Example"\n\nweb_fetch https://example.com\n```';
    const after = doctorFix(`---\nname: price-scan\n---\n\n# Price scan\n\n${intro}${block}\n\n## Steps\n`);
    expect(after).toContain(block);
    expect(after.split('\n').some(isCallout)).toBe(true);
  });
}
