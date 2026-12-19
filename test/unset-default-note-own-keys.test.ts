import { expect, test } from 'bun:test';
import { defaultOnUnsetNote } from '../src/commands/config/unset-default.ts';

test('only declared settings contribute unset notices', () => {
  expect(defaultOnUnsetNote('auto_chronicle')).toContain('auto_chronicle');
  expect(defaultOnUnsetNote('orchard')).toBe('');
  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    expect(defaultOnUnsetNote(key)).toBe('');
  }
});
