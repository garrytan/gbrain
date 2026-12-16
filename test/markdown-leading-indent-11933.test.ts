import { describe, test, expect } from 'bun:test';
import { parseMarkdown } from '../src/core/markdown.ts';

describe('parseMarkdown keeps first-line indentation (#11933)', () => {
  test('indented code block', () => {
    const p = parseMarkdown('---\ntitle: T\ntype: concept\n---\n\n    npm install thing\n    npm test\n\nThen read.\n');
    expect(p.compiled_truth).toBe('    npm install thing\n    npm test\n\nThen read.');
  });
  test('indented list', () => {
    const p = parseMarkdown('---\ntitle: T\ntype: concept\n---\n  - alpha\n  - beta\n');
    expect(p.compiled_truth).toBe('  - alpha\n  - beta');
  });
});
