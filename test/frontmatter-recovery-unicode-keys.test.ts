import { describe, expect, test } from 'bun:test';
import { parseMarkdown, recoverFrontmatter, RECOVERY_VERSION } from '../src/core/markdown.ts';

describe('#11806: frontmatter recovery recognizes Unicode and inner-space YAML keys', () => {
  test('recovers unquoted colon values under Unicode keys and keys with inner spaces and bumps RECOVERY_VERSION', () => {
    expect(RECOVERY_VERSION).toBeGreaterThanOrEqual(3);
    for (const key of ['Date Created', 'créé', '作成日']) {
      const block = `title: Example Note\n${key}: note: with colon`;
      const recovered = recoverFrontmatter(block);
      expect(recovered.status).toBe('recovered');
      expect(recovered.recovery_version).toBe(RECOVERY_VERSION);
      const parsed = parseMarkdown(`---\n${recovered.block}\n---\n\nBody text.\n`, 'notes/example.md', { validate: true });
      expect(parsed.frontmatter[key]).toBe('note: with colon');
    }
  });

  test('handles long colon-free space runs without backtracking', () => {
    const block = `title: a: b\na${' '.repeat(100_000)}!`;
    const recovered = recoverFrontmatter(block);
    expect(['recovered', 'needs_interpretation', 'unrecoverable']).toContain(recovered.status);
  });
});
