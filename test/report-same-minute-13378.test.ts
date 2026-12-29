/**
 * #13378: `gbrain report` names a file by type and minute and wrote it without looking, so a second report in the same
 * minute replaced the first while both commands printed the path and exited 0.
 *
 * Protects: every saved report stays on disk under the path its command printed, and a report alone in its minute keeps the documented name.
 */
import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReport } from '../src/commands/report.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'report-13378-')); });
afterAll(() => { setSystemTime(); rmSync(dir, { recursive: true, force: true }); });

async function report(second: number, content: string, type = 'meeting-sync'): Promise<string> {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  setSystemTime(new Date(2026, 2, 5, 14, 30, second));
  try {
    await runReport(['--type', type, '--title', 'Team', '--content', content, '--dir', dir]);
    return log.mock.calls[0]![0] as string;
  } finally { setSystemTime(); log.mockRestore(); }
}

test('reports of one type in one minute each keep their own file', async () => {
  const paths = [await report(1, 'Team A agreed on a date.'), await report(2, 'Team B moved the review.'), await report(59, 'Team C has no open items.')];
  expect(paths.map(path => path.slice(dir.length + 1))).toEqual(['', '-2', '-3'].map(n => join('reports', 'meeting-sync', `2026-03-05-1430${n}.md`)));
  expect(paths.map(path => readFileSync(path, 'utf8').trimEnd().split('\n').at(-1))).toEqual(['Team A agreed on a date.', 'Team B moved the review.', 'Team C has no open items.']);
  expect(await report(59, 'Swept 3 pages.', 'maintenance')).toBe(join(dir, 'reports', 'maintenance', '2026-03-05-1430.md'));
});
