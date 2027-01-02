/** #11531: a dangling --slug or --expect is a usage error, not a preview. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gb } from './helpers/agent-journey.ts';

let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'marker-values-'));
  const result = await gb(home, ['init', '--pglite', '--no-embedding', '--json']);
  expect(result.exitCode).toBe(0);
}, 120_000);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const args = ['trust', 'backfill', '--repair-unknown-markers', '--json'];

test('omitted selectors still request a preview', async () => {
  const result = await gb(home, args);
  expect(result.exitCode).toBe(0);
}, 60_000);

for (const option of ['--slug', '--expect']) {
  test(`${option} without a value is a usage error`, async () => {
    const result = await gb(home, [...args, option]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout + result.stderr).toContain('invalid_params');
  }, 60_000);
}
