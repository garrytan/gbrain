/**
 * #13380: `gbrain frontmatter validate --fix` looked for a mismatched `slug:` in the whole file and let the match run on
 * to the next line. An empty `slug:` took the title or the closing `---` with it, a config example in the body lost its
 * line, and every run of blank lines was squeezed, code included.
 *
 * Protects: the fix empties one mismatched slug line of the frontmatter block and changes nothing else, and
 * `gbrain repair frontmatter --include-ambiguous` proposes that same edit.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { autoFixFrontmatter } from '../src/core/brain-writer.ts';
import { frontmatterCandidates } from '../src/core/repair/frontmatter.ts';

const filePath = 'notes/garden-plan.md';
const EXAMPLE = '```yaml\nslug: first-post\ntitle: A post\n```\n';
const CODE = '```python\na = 1\n\n\n\nb = 2\n```\n';

for (const [name, eol] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
  const file = (text: string) => text.replace(/\n/g, eol);
  describe(`autoFixFrontmatter, ${name}`, () => {
    for (const [what, text] of [
      ['an empty slug above the title', '---\nslug:\ntitle: Garden plan\n---\n\nbody\n'],
      ['an empty slug as the last key', '---\ntitle: Garden plan\nslug:\n---\n\nbody\n'],
      ['a slug holding only a comment', '---\nslug: # set later\ntitle: Garden plan\n---\n\nbody\n'],
      ['a slug whose value runs on', '---\ntitle: Garden plan\nslug: other\n  page\n---\n\nbody\n'],
      ['a slug line in a plain note', `Every post starts like this:\n\n${EXAMPLE}`],
      ['a slug line in the body of a page', `---\ntitle: Garden plan\n---\n\n${EXAMPLE}`],
    ] as const) {
      test(`${what} is left alone`, () => {
        expect(autoFixFrontmatter(file(text), { filePath })).toEqual({ content: file(text), fixes: [] });
      });
    }

    test('a mismatched slug goes, and the body keeps its slug example and blank lines', () => {
      const { content, fixes } = autoFixFrontmatter(file(`---\ntitle: Garden plan\nslug: other/page\ntype: note\n---\n\n${EXAMPLE}\n${CODE}`), { filePath });
      expect(content).toBe(file(`---\ntitle: Garden plan\n\ntype: note\n---\n\n${EXAMPLE}\n${CODE}`));
      expect(fixes).toEqual([{ code: 'SLUG_MISMATCH', description: 'Removed mismatched slug field (was "other/page", expected "notes/garden-plan")' }]);
    });
  });
}

test('gbrain repair frontmatter --include-ambiguous proposes only the slug line', () => {
  const { interpretive } = frontmatterCandidates(`---\ntitle: Garden plan\nslug: other/page\n---\n\n${EXAMPLE}\n${CODE}`, filePath, { expectedSlug: 'notes/garden-plan', slugExempt: () => false });
  expect(interpretive?.content).toBe(`---\ntitle: Garden plan\n\n---\n\n${EXAMPLE}\n${CODE}`);
});

describe('gbrain frontmatter validate --fix', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'fm-13380-')); mkdirSync(join(root, 'brain', '.git'), { recursive: true }); mkdirSync(join(root, 'brain', 'notes')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  test('keeps the title under an empty slug and every line of a plain note', () => {
    const page = join(root, 'brain', 'notes', 'launch.md');
    const note = join(root, 'brain', 'notes', 'plain.md');
    writeFileSync(page, '---\nslug:\ntitle: Launch plan: third quarter\n---\n\nbody\n');
    writeFileSync(note, EXAMPLE);
    spawnSync(process.execPath, ['run', 'src/cli.ts', 'frontmatter', 'validate', join(root, 'brain'), '--fix'], {
      cwd: process.cwd(), env: { ...process.env, GBRAIN_HOME: join(root, 'home'), DATABASE_URL: '', GBRAIN_DATABASE_URL: '' },
    });
    expect(readFileSync(page, 'utf8')).toBe('---\nslug:\ntitle: "Launch plan: third quarter"\n---\n\nbody\n');
    expect(readFileSync(note, 'utf8')).toBe(EXAMPLE);
  }, 60_000);
});
