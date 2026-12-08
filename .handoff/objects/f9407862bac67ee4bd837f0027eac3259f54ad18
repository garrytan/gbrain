import { describe, expect, test } from 'bun:test';
import { __testing } from '../src/core/cycle/synthesize.ts';

describe('undated captured transcript prompt (#10696)', () => {
  const undated = {
    filePath: '/corpus/session-001.src-default.txt',
    basename: 'session-001.src-default',
    content: '[user]\nStatus check',
    contentHash: 'abcdef1234567890',
    inferredDate: null,
  };

  test('grounded prompt labels the cycle date as processing date, not today, for undated transcripts', () => {
    const prompt = __testing.buildSynthesisPrompt(
      undated as never, '[user]\nStatus check', 0, 1, '', 'wiki', '', '', [],
      undefined, undefined, 'oneshot', '2026-11-26', false, true,
    );
    expect(prompt).toContain('Observation date: unknown');
    expect(prompt).not.toMatch(/today is 2026-11-26/i);
    expect(prompt).toContain('this transcript is being processed on 2026-11-26, which is not the conversation date');
  });

  test('dated transcripts keep their observation date and non-grounded prompts keep Today\x27s date', () => {
    const dated = { ...undated, inferredDate: '2026-11-20' };
    const groundedDated = __testing.buildSynthesisPrompt(
      dated as never, '[user]\nStatus check', 0, 1, '', 'wiki', '', '', [],
      undefined, undefined, 'oneshot', '2026-11-26', false, true,
    );
    expect(groundedDated).toContain('2026-11-20');
    expect(groundedDated).not.toContain('being processed on 2026-11-26');

    const ungrounded = __testing.buildSynthesisPrompt(
      undated as never, '[user]\nStatus check', 0, 1, '', 'wiki', '', '', [],
      undefined, undefined, 'oneshot', '2026-11-26', false, false,
    );
    expect(ungrounded).toContain("Today's date: 2026-11-26");
  });
});
