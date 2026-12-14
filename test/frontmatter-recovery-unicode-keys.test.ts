/**
 * Frontmatter recovery reads a top-level key the way YAML does: a key in any script, or with inner spaces
 * (`Date Created`, `créé`, `作成日`), is a key line, not a continuation of the line above it. Before, only
 * `[A-Za-z_][\w-]*` counted, so an unquoted `: ` under such a key refused the whole file and blamed the key above.
 */
import { describe, expect, test } from 'bun:test';
import { classifyImportHold, parseMarkdown, recoverFrontmatter } from '../src/core/markdown.ts';

const doc = (block: string) => `---\n${block}\n---\n\nBody text.\n`;
const parse = (content: string) => parseMarkdown(content, 'notes/example.md', { validate: true });

describe('recovery treats keys in any script or with inner spaces as keys', () => {
  for (const key of ['created', 'Date Created', 'créé', 'Fecha de creación', '作成日', 'café']) {
    test(`an unquoted ": " under "${key}" is quoted and the file imports`, () => {
      const recovered = recoverFrontmatter(`title: Note\nstatus: draft\n${key}: Monday: 9am`);
      expect(recovered.status).toBe('recovered');
      expect(recovered.steps.map(s => [s.kind, s.key, s.line])).toEqual([['quote', key, 3]]);
      const parsed = parse(doc(`title: Note\nstatus: draft\n${key}: Monday: 9am`));
      expect(parsed.frontmatter[key]).toBe('Monday: 9am');
      expect(parsed.frontmatter.status).toBe('draft');
      expect(classifyImportHold(parsed)).toBeNull();
    });
  }

  test('an unreadable line after a spaced key is blamed on its own key, not on the identity key above', () => {
    const recovered = recoverFrontmatter('type: person\nWeird Key: -1\nstatus: - a');
    expect(recovered.status).toBe('unrecoverable');
    expect(recovered.key).toBe('status');
    expect(recovered.line).toBe(3);
  });

  test('a duplicated spaced key is still found as a duplicate', () => {
    const recovered = recoverFrontmatter('title: Note\nDue Date: 2024-01-01\nDue Date: 2024-02-01');
    expect(recovered.steps.map(s => [s.kind, s.key])).toEqual([['dup', 'Due Date']]);
    expect(recovered.status).toBe('needs_interpretation');
  });
});
