import { expect, test } from 'bun:test';

import { censusWindow } from '../src/commands/doctor/checks/db-ahead-of-git.ts';

test('a newest-page window ranks only pages eligible for comparison', () => {
  const window = { complete: true, pages: 800, live_pages: 802, newest_since: '2031-05-04' };
  expect(censusWindow({ ...window, pages: 4, live_pages: 4 })).toBe('4 live page(s)');
  expect(censusWindow({ ...window, rederive_hidden: 1 })).toContain('800 most recently changed of 801 eligible live page(s)');
});
