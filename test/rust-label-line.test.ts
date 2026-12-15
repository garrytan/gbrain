/**
 * src/core/rust-engine/store-members/label-line.ts: `labelsOf` reads the label line `countLabelFacts` matches with `~*`
 * into the literal labels the Rust store compares, so the store evaluates no regular expression.
 *
 * Fails when: the production label line (LABEL_LINE_SQL) no longer reads into literal labels (the Rust store would then
 * refuse every conversation-label repair), a bracket class or `?` expands to other labels than `~*` matches, or a
 * pattern the store cannot match literally is read instead of refused (null).
 */
import { describe, expect, test } from 'bun:test';
import { labelsOf } from '../src/core/rust-engine/store-members/label-line.ts';
import { LABEL_LINE_SQL } from '../src/core/repair/conversation-labels.ts';
import { METADATA_LABELS } from '../src/core/conversation-parser/builtins.ts';

/** A label line with the fixed head and tail of LABEL_LINE_SQL around `body`. */
const line = (body: string) => `(^|\\n)\\*\\*(${body})[[:space:]]*:\\*\\*`;

describe('labelsOf (Rust store label line)', () => {
  test('the production label line reads into every metadata label, lower case', () => {
    expect(line(METADATA_LABELS.join('|'))).toBe(LABEL_LINE_SQL);
    const labels = labelsOf(LABEL_LINE_SQL);
    expect(labels).not.toBeNull();
    for (const label of labels!) expect(label).toBe(label.toLowerCase());
    for (const label of METADATA_LABELS) {
      if (/^[A-Za-z ]+$/.test(label)) expect(labels).toContain(label.toLowerCase());
    }
  });

  test('a bracket class and an optional letter expand to each spelling', () => {
    expect(labelsOf(line('Organi[sz]ation'))?.sort()).toEqual(['organisation', 'organization']);
    expect(labelsOf(line('Colou?r'))?.sort()).toEqual(['color', 'colour']);
    expect(labelsOf(line('Next Steps|NEXT STEPS'))).toEqual(['next steps']);
  });

  test('a pattern the store cannot match literally is refused with null', () => {
    expect(labelsOf('**(Topic)**')).toBeNull();
    expect(labelsOf(line('Top.c'))).toBeNull();
    expect(labelsOf(line('Topic|'))).toBeNull();
    expect(labelsOf(line('T?'))).toBeNull();
    expect(labelsOf(line('[s-z]ummary'))).toBeNull();
    expect(labelsOf(line('[ab]'.repeat(13)))).toBeNull();
  });
});
