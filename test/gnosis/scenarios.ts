import { join } from 'node:path';
import assert from 'node:assert/strict';

export const scenarios = ['storage','ticks','owner','death'] as const;

export async function runScenario(scenario: typeof scenarios[number], url?: string) {
  const child = Bun.spawn([process.execPath, '--no-install', join(import.meta.dir, 'synthetic.ts'), scenario,
    ...(url ? ['postgres'] : [])], {
    cwd: join(import.meta.dir, '../..'), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', GNOSIS_TEST_DATABASE: url },
  });
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const lines = [...output.split('\n'), ...errors.split('\n')];
  if (code !== 0) {
    const errLines = errors.split('\n').map(line => line.trim()).filter(Boolean);
    const trace = errLines.filter(line => /at .*\/test\/gnosis\/[a-z-]+\.ts:\d+/.test(line));
    const head = errLines.filter(line => !line.startsWith('at ')).slice(0, 2);
    throw Error(`${scenario} exited ${code} after ${lines.filter(line => line.startsWith('CHECK ')).length} checks. ${[...head, ...trace.slice(0, 3)].join(' | ')}`);
  }
  const result = lines.find(line => line.startsWith('RESULT '));
  assert(result, `Missing result: ${scenario}`);
  const value = JSON.parse(result.slice(7));
  if (scenario === 'storage') assert(value.reopened && value.editedBackStillWithheld && value.fullSetAndAttempts && value.txConsistent);
  else if (scenario === 'ticks') assert(value.includes('send_unknown') && value.includes('complete_zero'));
  else {
    const checks = lines.filter(line => line.startsWith('CHECK '));
    for (const source of ['default', 'repo-free']) {
      assert(checks.some(line => line.startsWith(`CHECK ${source} `) &&
        line.includes(scenario === 'owner' ? 'reviewer killed after accept' : 'late_settlement invalid_response')));
    }
    if (scenario === 'death') assert.equal(checks.length, 41);
  }
}
