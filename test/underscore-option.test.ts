import { expect, test } from 'bun:test';

import { validateCommandFlags } from '../src/cli/flag-validation.ts';

for (const command of ['doctor', 'search']) {
  test(command + ' validates options containing underscores', () => {
    expect(validateCommandFlags(command, ['--json'])).toBeNull();
    expect(validateCommandFlags(command, ['--', '--js_on'])).toBeNull();
    expect(validateCommandFlags(command, ['--js_on'])).toBe('--js_on');
    expect(validateCommandFlags(command, ['--js_on=true'])).toBe('--js_on');
  });
}
