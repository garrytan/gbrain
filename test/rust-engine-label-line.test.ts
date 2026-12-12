import { describe, expect, test } from 'bun:test';
import { labelsOf } from '../src/core/rust-engine/store-members/label-line.ts';
import { LABEL_LINE_SQL } from '../src/core/repair/conversation-labels.ts';
import { METADATA_LABELS } from '../src/core/conversation-parser/builtins.ts';

const line = (body: string) => `(^|\\n)\\*\\*(${body})[[:space:]]*:\\*\\*`;

describe('labelsOf (src/core/rust-engine/store-members/label-line.ts)', () => {
  test('reads the repair label line into exactly the words its alternation matches, lower case', () => {
    const labels = labelsOf(LABEL_LINE_SQL);
    expect(labels).not.toBeNull();
    const alternation = new RegExp(`^(?:${METADATA_LABELS.join('|')})$`, 'i');
    for (const label of labels!) {
      expect(label).toBe(label.toLowerCase());
      expect(alternation.test(label)).toBe(true);
    }
    expect(labels).toContain('attendees');
    expect(labels).toContain('attendee');
    expect(labels).toContain('organiser');
    expect(labels).toContain('organizer');
    expect(labels).toContain('action items');
    expect(labels).toContain('action item');
    expect(labels).not.toContain('organi');
    expect(new Set(labels).size).toBe(labels!.length);
  });

  test('expands an optional letter and a bracket class, and folds case', () => {
    expect(labelsOf(line('Notes?'))!.sort()).toEqual(['note', 'notes']);
    expect(labelsOf(line('organi[sZ]er'))!.sort()).toEqual(['organiser', 'organizer']);
    expect(labelsOf(line('a[bc]?d'))!.sort()).toEqual(['abd', 'acd', 'ad']);
    expect(labelsOf(line('Date|date'))).toEqual(['date']);
  });

  test('refuses any pattern other than literal labels between the fixed head and tail', () => {
    expect(labelsOf('**(date)[[:space:]]*:\\*\\*')).toBeNull();
    expect(labelsOf(line('date').slice(0, -1))).toBeNull();
    expect(labelsOf(line('da.e'))).toBeNull();
    expect(labelsOf(line('date|'))).toBeNull();
    expect(labelsOf(line('a?'))).toBeNull();
    expect(labelsOf(line('a[b1]c'))).toBeNull();
    expect(labelsOf(line('a[bc'))).toBeNull();
    expect(labelsOf(line('dat(e)'))).toBeNull();
  });

  test('refuses an alternation that spells more than 4096 labels', () => {
    expect(labelsOf(line('a?'.repeat(12) + 'b'))).toHaveLength(13);
    expect(labelsOf(line('a?'.repeat(12) + 'b?'))).toBeNull();
    expect(labelsOf(line('[ab][ab][ab][ab][ab][ab][ab][ab][ab][ab][ab][ab][ab]'))).toBeNull();
  });
});
