import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

describe('publish skill summary', () => {
  for (const path of ['skills/publish/SKILL.md', 'plugin/skills/publish/SKILL.md']) {
    test(`${path} keeps the raw password out of the summary`, () => {
      const text = readFileSync(join(ROOT, path), 'utf8');
      const fmt = text.slice(text.indexOf('## Output Format'), text.indexOf('## Tools Used'));
      const line = fmt.split('\n').find((l) => l.startsWith('Password:')) ?? '';
      expect(line).toContain('value not shown');
      expect(line).not.toMatch(/auto-generated password/);
      expect(text).toContain('Never print the password in the summary');
    });
  }
});
