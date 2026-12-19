import { describe, expect, test } from 'bun:test';
import { parseDataFrontmatter, stringifyDataFrontmatter } from '../src/core/data-frontmatter.ts';

describe('date-only frontmatter scalars', () => {
  test('stay YYYY-MM-DD through a parse and re-serialize', () => {
    const src = '---\ntype: person\nbirthday: 1990-05-12\n---\n\nbody\n';
    const parsed = parseDataFrontmatter(src);
    const out = stringifyDataFrontmatter(parsed.content, { ...parsed.data, tags: ['friend'] });
    expect(parsed.data.birthday).toBe('1990-05-12');
    expect(out).toContain('birthday: 1990-05-12');
    expect(out).not.toContain('T00:00:00');
  });
});
