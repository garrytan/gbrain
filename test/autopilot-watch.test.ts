/**
 * The lines `gbrain autopilot` writes to autopilot.log about a cycle that runs in its own process, and that they still
 * come when the process is stuck in synchronous code, where no timer or signal handler of its own can run.
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

async function run(mode: string): Promise<{ lines: string[]; pid: number }> {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'autopilot-watch-harness.ts'), mode], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited, stderr).toBe(0);
  const lines = stdout.trim().split('\n');
  expect(lines.at(-1)).toBe('DONE');
  return { lines, pid: proc.pid };
}
const reports = (lines: string[]) => lines.filter(line => line.includes('[autopilot]'));

test('a cycle that finishes items is reported regularly, with a time, the step and the count', async () => {
  const { lines } = await run('works');
  const seen = reports(lines);
  expect(seen.length).toBeGreaterThanOrEqual(3);
  for (const line of seen) expect(line).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \[autopilot\] working: import\.files \d+\/40 \(\d+%\), \d+s into this run\.$/);
  const counts = seen.map(line => Number(line.match(/files (\d+)/)![1]));
  expect(counts.at(-1)!).toBeGreaterThan(counts[0]!);
  expect(lines.filter(line => line === 'MOVED').length).toBeGreaterThanOrEqual(3);
}, 20_000);

test('a step that finishes nothing while the process answers is named as that, not as frozen, and does not count as movement', async () => {
  const { lines } = await run('waits');
  const seen = reports(lines);
  expect(seen.some(line => /still at import\.files, \d+s into this run; the step has reported no finished item for \d+s\.$/.test(line))).toBe(true);
  expect(seen.some(line => line.includes('has not answered'))).toBe(false);
  expect(lines.filter(line => line === 'MOVED').length).toBeLessThanOrEqual(1);
}, 20_000);

test('a process stuck in synchronous code is reported while it is stuck, with what it was last doing and how to end it', async () => {
  const { lines, pid } = await run('freezes');
  const frozen = reports(lines).filter(line => line.includes('has not answered'));
  expect(frozen.length).toBeGreaterThanOrEqual(2);
  expect(frozen[0]).toContain(`(pid ${pid})`);
  expect(frozen[0]).toContain('last at import.files 7/40 (17%)');
  expect(frozen[0]).toContain(`kill -9 ${pid}`);
}, 20_000);

test('a freeze after a long quiet step is reported as soon as one after a busy step', async () => {
  const lines = (await run('waits-then-freezes')).lines;
  expect(reports(lines.slice(0, lines.indexOf('FREEZE'))).filter(line => line.includes('no finished item')).length).toBeGreaterThanOrEqual(2);
  expect(lines.slice(lines.indexOf('FREEZE')).some(line => line.includes('has not answered'))).toBe(true);
}, 20_000);

test('an autopilot between cycles writes nothing', async () => {
  expect((await run('idle')).lines).toEqual(['DONE']);
}, 20_000);
