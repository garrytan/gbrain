import { describe, expect, test } from 'bun:test';
import { parseMarkdown, recoverFrontmatter } from '../src/core/markdown.ts';

describe('#11806: frontmatter recovery recognizes Unicode and inner-space YAML keys', () => {
  test('recovers unquoted colon values under Unicode keys and keys with inner spaces', () => {
    for (const key of ['Date Created', 'créé', '作成日']) {
      const block = `title: Example Note\n${key}: note: with colon`;
      const recovered = recoverFrontmatter(block);
      expect(recovered.status).toBe('recovered');
      const parsed = parseMarkdown(`---\n${recovered.block}\n---\n\nBody text.\n`, 'notes/example.md', { validate: true });
      expect(parsed.frontmatter[key]).toBe('note: with colon');
    }
  });
});
