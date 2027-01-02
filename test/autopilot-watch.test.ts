/**
 * The lines `gbrain autopilot` writes to autopilot.log about a cycle that runs in its own process, and that they still
 * come when the process is stuck in synchronous code, where no timer or signal handler of its own can run.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autopilotStopsPath } from '../src/core/autopilot-paths.ts';
import { autopilotSelfStop, settleAutopilotStops } from '../src/core/autopilot-stops.ts';
import { VERSION } from '../src/version.ts';
import { withEnv } from './helpers/with-env.ts';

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

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function brainHome(): { home: string; dataDir: string } {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-stop-'));
  homes.push(home);
  const dataDir = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(dataDir, 'base'), { recursive: true });
  return { home, dataDir };
}
async function runWithStop(mode: string, { home, dataDir }: ReturnType<typeof brainHome>) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'autopilot-watch-harness.ts'), mode, dataDir], { env: { ...process.env, GBRAIN_HOME: home }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const killer = setTimeout(() => proc.kill('SIGTERM'), 15_000);
  const stdout = await new Response(proc.stdout).text();
  await proc.exited; clearTimeout(killer);
  return { lines: stdout.trim().split('\n'), pid: proc.pid, signal: proc.signalCode };
}

test('a frozen process whose database stands still is ended, and the step is recorded for the next start', async () => {
  const brain = brainHome();
  for (let stops = 1; stops <= 2; stops++) {
    const { lines, pid, signal } = await runWithStop('stuck', brain);
    expect(signal).toBe('SIGKILL');
    expect(lines.at(-1)).toMatch(new RegExp(`frozen at import\\.files 7/40 \\(17%\\): no answer for \\d+s and no write to the database\\. Ending this process \\(pid ${pid}\\) now`));
    await withEnv({ GBRAIN_HOME: brain.home }, async () => {
      expect(JSON.parse(readFileSync(autopilotStopsPath(), 'utf8'))).toEqual({ version: VERSION, steps: Array(stops).fill('import.files') });
    });
  }
}, 40_000);

test.each([0, 86_400])('a process that does not answer but writes to its database is left alone, named as busy, and clears earlier stops (another file dated %d s ahead)', async ahead => {
  const brain = brainHome();
  writeFileSync(join(brain.dataDir, 'PG_VERSION'), '17');
  utimesSync(join(brain.dataDir, 'PG_VERSION'), Date.now() / 1000 + ahead, Date.now() / 1000 + ahead);
  await withEnv({ GBRAIN_HOME: brain.home }, async () => {
    writeFileSync(autopilotStopsPath(), JSON.stringify({ version: VERSION, steps: ['import.files', 'import.files'] }));
    const { lines, signal } = await runWithStop('busy', brain);
    expect(signal).toBeNull();
    expect(lines.at(-1)).toBe('DONE');
    expect(lines.some(line => /busy at import\.files: one long step on the database for \d+s; its files still change, so it is working\.$/.test(line))).toBe(true);
    expect(lines.some(line => line.includes('Ending'))).toBe(false);
    expect(existsSync(autopilotStopsPath())).toBe(false);
  });
}, 20_000);

test('a process that begins to write shortly before the hour is over is not ended in the middle of that', async () => {
  const { lines, signal } = await runWithStop('late', brainHome());
  expect(signal, lines.join('\n')).toBeNull();
  expect(lines.at(-1)).toBe('DONE');
}, 20_000);

test('only three stops in a row at one step and on this version turn autopilot off; another version tries again', async () => {
  await withEnv({ GBRAIN_HOME: brainHome().home }, async () => {
    const said: string[] = [];
    const settle = (steps: string[], version = VERSION) => {
      writeFileSync(autopilotStopsPath(), JSON.stringify({ version, steps }));
      return settleAutopilotStops(line => said.push(line));
    };
    expect(settle(['a', 'a'])).toBeNull();
    expect(settle(['a', 'b', 'a'])).toBeNull();
    expect(settle(['a', 'a', 'a'], '0.0.1')).toBeNull();
    expect(settle(['b', 'a', 'a', 'a'])).toContain('froze 3 times in a row at the step a');
    expect(settleAutopilotStops(line => said.push(line)), 'a restart keeps it off').toBe(autopilotSelfStop());
    expect(said).toEqual([]);
    writeFileSync(autopilotStopsPath(), readFileSync(autopilotStopsPath(), 'utf8').replaceAll(VERSION, '0.0.1'));
    expect(settleAutopilotStops(line => said.push(line))).toBeNull();
    expect(said[0]).toContain(`trying again with gbrain ${VERSION}`);
    expect(existsSync(autopilotStopsPath())).toBe(false);
    expect(autopilotSelfStop()).toBeNull();
  });
});
