import { describe, expect, test } from 'bun:test';
import { parseLayoutFlags } from '../src/commands/setup-brain-layout.ts';

describe('--notes accepts Windows absolute paths', () => {
  for (const p of ['C:\\Users\\me\\notes', 'C:/Users/me/notes']) {
    test(`${p} is not rejected as relative`, () => {
      const flags: Record<string, string> = { '--shape': 'personal', '--notes': p };
      const out = parseLayoutFlags(f => flags[f], f => f in flags && false, 'claude-code');
      const msg = typeof out === 'string' ? out : '';
      expect(msg).not.toContain('needs an absolute path');
    });
  }
  test('relative path still rejected', () => {
    const flags: Record<string, string> = { '--shape': 'personal', '--notes': 'notes' };
    const out = parseLayoutFlags(f => flags[f], () => false, 'claude-code');
    expect(out).toContain('needs an absolute path');
  });
});
