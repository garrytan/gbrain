/**
 * #12078: `--json=true` is the agent contract's JSON spelling (flag-equals.ts rewrites it to `--json` for every
 * command whose argv it normalizes, and jsonRequested reads both). `append` parses its own `=` forms
 * (OWN_EQUALS_PARSERS), and its parser took only the bare token: `gbrain append notes/log --json=true` exited 2 with
 * "unknown flag --json" and appended nothing. It now reads `--json=true` as `--json`, as the sources writer and
 * schema add-type parsers do; `--json=false` and other values still refuse.
 */
import { expect, test } from 'bun:test';
import { parseAppendArgs } from '../src/cli/commands/append.ts';

test('append reads --json=true as --json', () => {
  expect(parseAppendArgs(['notes/log', '--json=true'])).toEqual(parseAppendArgs(['notes/log', '--json']));
  expect(parseAppendArgs(['notes/log', '--json=true'])).toMatchObject({ slug: 'notes/log', json: true });
  expect(parseAppendArgs(['--json=true', 'notes/log', '--file', 'today.md'])).toMatchObject({ slug: 'notes/log', json: true, file: 'today.md' });
});

test('append still refuses any other value on --json', () => {
  for (const value of ['false', '1', 'yes', '']) {
    expect(() => parseAppendArgs(['notes/log', `--json=${value}`]), value).toThrow();
  }
  expect(parseAppendArgs(['notes/log'])).toMatchObject({ json: false });
});
