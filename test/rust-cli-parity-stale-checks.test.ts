/**
 * The stale-entry checks of the CLI parity test read a table that the command cases fill. They must give the same answer
 * whatever order the tests run in (`bun test --randomize`), so they run once every command case has finished, and give no
 * verdict while a case is still missing from the table.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { staleListEntries, type OptionRefusal, type UnsupportedRefusal } from './rust-cli-parity-compare.ts';

const optionRefusals: OptionRefusal[] = [{ command: 'list --json', member: 'listPages', option: 'filter', code: 'engine_capability_missing', reason: 'the store does not take it' }];
const unsupportedRefusals: UnsupportedRefusal[] = [{ command: 'extract --json', member: 'executeRaw', reason: 'raw SQL, which the store never serves' }];
const rows = [
  { command: 'list --json', state: 'refused', member: 'listPages', option: 'filter' },
  { command: 'extract --json', state: 'refused', member: 'executeRaw' },
];
const lists = { optionRefusals, unsupportedRefusals };

describe('the stale-entry checks wait for every command case', () => {
  test('a table that does not hold every command yet gives no verdict, whatever it holds', () => {
    expect(staleListEntries({ commands: 2, table: [], setupRows: [], ...lists })).toBeNull();
    expect(staleListEntries({ commands: 2, table: rows.slice(0, 1), setupRows: [], ...lists })).toBeNull();
  });

  test('a complete table with every entry raised gives an empty verdict', () => {
    expect(staleListEntries({ commands: 2, table: rows.slice(0, 1), setupRows: rows.slice(1), ...lists })).toBeNull();
    expect(staleListEntries({ commands: 1, table: rows.slice(0, 1), setupRows: rows.slice(1), ...lists })).toEqual([]);
  });

  test('NEGATIVE: a complete table in which no command raises an entry names both lists\' entries', () => {
    const verdict = staleListEntries({ commands: 1, table: [{ command: 'list --json', state: 'equal' }], setupRows: [], ...lists });
    expect(verdict).toHaveLength(2);
    expect(verdict!.join('\n')).toContain('list --json -> listPages');
    expect(verdict!.join('\n')).toContain('extract --json -> executeRaw');
  });

  test('NEGATIVE: the serial test registers no ordinary test for the stale checks (they ran in file order, so --randomize broke them)', () => {
    const source = readFileSync(join(import.meta.dir, 'rust-cli-parity.serial.test.ts'), 'utf8');
    expect(source).not.toMatch(/test\('every entry of the (option|unsupported)-refusal list is still raised/);
  });
});
