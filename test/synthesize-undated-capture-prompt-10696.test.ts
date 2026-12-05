import { describe, test, expect } from 'bun:test';
import { __testing } from '../src/core/cycle/synthesize.ts';

describe('undated captured transcript prompt (#10696)', () => {
  test('grounded prompt does not present the cycle date as today for an undated transcript', () => {
    const transcript = { filePath: '/x/abc.src-main.txt', basename: 'abc.src-main', content: '[user]\nhi', contentHash: 'abcdef123456', inferredDate: null };
    const prompt = __testing.buildSynthesisPrompt(transcript as never, '[user]\nhi', 0, 1, '', 'wiki', '', '', [], undefined, undefined, 'oneshot', '2026-11-26', false, true);
    expect(prompt).toContain('Observation date: unknown');
    expect(prompt).not.toMatch(/today is 2026-11-26/);
    expect(prompt).toContain('processed on 2026-11-26');
  });
});
