import { describe, expect, test } from 'bun:test';
import { behaviorChangesNotice } from '../src/core/behavior-change-notice.ts';

describe('behavior_changes disclosure size', () => {
  test('headerOnly names the disclosure without listing every change', () => {
    const full = behaviorChangesNotice(null)!;
    const header = behaviorChangesNotice(null, { headerOnly: true })!;
    expect(header.why).toContain('gbrain doctor --only behavior_changes');
    expect(header.why).toContain('changed');
    expect(header.why.length).toBeLessThan(500);
    expect(full.why.length).toBeGreaterThan(header.why.length);
  });
});
