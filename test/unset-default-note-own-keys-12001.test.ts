/**
 * #12001: defaultOnUnsetNote must use Object.hasOwn so inherited Object.prototype properties
 * (constructor, toString, __proto__, hasOwnProperty) return empty string instead of native functions.
 */
import { expect, test } from 'bun:test';
import { defaultOnUnsetNote } from '../src/commands/config/unset-default.ts';

test('defaultOnUnsetNote returns notes only for own declared keys', () => {
  expect(defaultOnUnsetNote('auto_chronicle')).toContain('auto_chronicle');
  expect(defaultOnUnsetNote('google_contacts.identity_links')).toContain('google_contacts.identity_links');
  expect(defaultOnUnsetNote('unknown_setting_example')).toBe('');
  for (const inherited of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    const out = defaultOnUnsetNote(inherited);
    expect(typeof out).toBe('string');
    expect(out).toBe('');
  }
});
