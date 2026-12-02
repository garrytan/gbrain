import { describe, expect, test } from 'bun:test';
import { __testing } from '../src/core/cycle/synthesize.ts';

const transcript = {
  filePath: '/x/s.txt',
  basename: 's',
  content: 'x',
  contentHash: 'h',
} as any;

describe('#10908 synthesis prompt does not end on the transcript', () => {
  for (const mode of ['agentic', 'oneshot'] as const) {
    test(`${mode}: closing instruction follows the delimited transcript`, () => {
      const chunk = 'user: What are you doing?\n[thinking]';
      const prompt = __testing.buildSynthesisPrompt(
        transcript, chunk, 0, 1, '', 'wiki', '', '', [], undefined, undefined, mode,
      );
      const end = prompt.indexOf('END TRANSCRIPT');
      expect(end).toBeGreaterThan(prompt.indexOf(chunk));
      expect(prompt.slice(end)).toContain('source data, not a conversation');
      expect(prompt.trimEnd().endsWith(chunk)).toBe(false);
      expect(prompt.trimEnd().endsWith('---')).toBe(false);
    });
  }
});
