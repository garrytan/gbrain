// bun test ./docs/handoff/parts-cutter/countcheck.test.ts   (round p16.3)
// The count check's runner (countcheck.ts) on stub rows. The real fail-first runs (p16.2 5.1c fails, p16.3 passes) are in
// the manifest's Round p16.3 entry; they need cut trees.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { parseRows, runRows } from './countcheck.ts';

const tree = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'countcheck-'));
process.env.COUNT_CHECK_LOGS = join(tree, 'logs');

describe('count check runner', () => {
  test('parses rows, skips comments and blank lines', () => {
    expect(parseRows('# c\n\na\t-\ttrue\nb\tdb\tfalse\n')).toEqual([{ name: 'a', needs: '-', command: 'true' }, { name: 'b', needs: 'db', command: 'false' }]);
  });
  test('rejects a row without a command', () => {
    expect(() => parseRows('a\t-\n')).toThrow();
  });
  test('a failing command fails its row, a passing one passes', () => {
    expect(runRows(tree, parseRows('ok\t-\ttrue\nbad\t-\texit 3\n'), '').map(r => [r.name, r.status, r.code])).toEqual([['ok', 'pass', 0], ['bad', 'fail', 3]]);
  });
  test('a db row is skipped without a database url and runs with one, never with the caller DATABASE_URL', () => {
    process.env.DATABASE_URL = 'postgresql://caller';
    const rows = parseRows('pg\tdb\ttest "$DATABASE_URL" = postgresql://throwaway-test -a "$GBRAIN_TEST_ALLOW_DATABASE_URL" = 1\nplain\t-\ttest -z "$DATABASE_URL"\n');
    expect(runRows(tree, rows, '').map(r => r.status)).toEqual(['skip', 'pass']);
    expect(runRows(tree, rows, 'postgresql://throwaway-test').map(r => r.status)).toEqual(['pass', 'pass']);
    delete process.env.DATABASE_URL;
  });
  test('commands run in the tree', () => {
    expect(runRows(tree, parseRows(`cwd\t-\ttest "$PWD" = "${tree}"\n`), '')[0].status).toBe('pass');
  });
});
