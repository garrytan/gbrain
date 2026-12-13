import { expect, test } from 'bun:test';
import { episodeCliContract } from './helpers/episode-cli-contract.ts';

test('fresh CLI retrieves the released evidence, confirms purge and checks absence after restart', async () => {
  await episodeCliContract();
}, 120000);

test('the sizing script refuses a database outside the disposable loopback scope', async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', 'scripts/bench-episodes.ts', '--postgres'], {
    env: { PATH: process.env.PATH, DATABASE_URL: 'postgresql://example.invalid/gbrain_test' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(status).not.toBe(0);
  expect(err).toContain('Use a disposable loopback gbrain_test database');
  expect(out).toBe('');
}, 15000);
