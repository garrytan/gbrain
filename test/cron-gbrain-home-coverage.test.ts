import { expect, test } from 'bun:test';
import { cronGbrainHomeCheck } from '../src/commands/doctor/checks/cron-gbrain-home.ts';

const lines = Array.from({ length: 21 }, (_, i) => `0 1 * * * /opt/cron/job-${i + 1}.sh`);
const tab = (l: string[]) => ['# gbrain jobs', ...l].join('\n');
const read = (file: string) => (file.endsWith('job-21.sh') ? 'gbrain sync' : 'echo done');

test('capped or unreadable scans are unknown, not clean', () => {
  const capped = cronGbrainHomeCheck(tab(lines), '/h', read);
  expect(capped?.status).toBe('warn');
  expect(capped?.details).toMatchObject({ health: 'unknown', exact: false });
  expect(cronGbrainHomeCheck(tab(lines.slice(0, 20)), '/h', read)?.status).toBe('ok');
  expect(cronGbrainHomeCheck(tab([lines[20]!]), '/h', read)?.status).toBe('warn');
  expect(cronGbrainHomeCheck(tab([lines[0]!]), '/h', () => null)?.details).toMatchObject({ health: 'unknown' });
});
