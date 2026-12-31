/**
 * GBRA-108: a sync inside a serve gives way to the requests the serve is answering. On a source of 350,000 files a search beside a
 * whole read took more than twice as long: the read held the thread for up to 1.1 s at a time, and the stretches in between
 * (30 ms) stood in the way of each of the dozens of turns a search takes.
 *
 * Protects: (1) while a request is being answered no stretch of a sync's loop is long and most of the thread stays free, and
 * without one the loop runs at its full pace again; (2) a request that runs on alone for more than half a minute (it waits for a
 * model, or for this very sync) slows nothing; (3) the level read beside a request is the level read alone, page by page, on both
 * engines, although Postgres then hands the pages over in smaller results.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { _resetForegroundActivityForTests, beginForegroundRequest, foregroundBusy } from '../src/core/foreground-activity.ts';
import { readShadowLevel, type ShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { resolveManagedSyncContext } from '../src/core/persistence/sync-discovery.ts';
import { loopYield } from '../src/core/persistence/sync-yield.ts';
import { trackStdioToolCall } from '../src/mcp/server.ts';
import { spinCpuMs, threadCpuNow, watchLoopLag } from './helpers/cpu-time.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

afterEach(() => _resetForegroundActivityForTests());

/**
 * A loop of 100 entries of 4 ms each (thread CPU clocks tick in about 4 ms steps), as a sync's loops ask. `longest` is the
 * CPU of its longest stretch between two pauses, so what else the test process runs during a pause does not count; `shortest`
 * is the time of the shortest stretch that a pause ended, `rested` the time in the pauses and `ticks` how often a 5 ms timer ran.
 */
async function loop(): Promise<{ longest: number; shortest: number; rested: number; ticks: number }> {
  const step = loopYield(), lag = watchLoopLag();
  let since = threadCpuNow(), began = performance.now(), longest = 0, shortest = Infinity, rested = 0;
  for (let i = 0; i < 100; i++) {
    if (step.over()) {
      longest = Math.max(longest, threadCpuNow() - since);
      const paused = performance.now();
      shortest = Math.min(shortest, paused - began);
      await step.pause();
      began = performance.now();
      rested += began - paused;
      since = threadCpuNow();
    }
    spinCpuMs(4);
  }
  return { longest: Math.max(longest, threadCpuNow() - since), shortest, rested, ticks: lag.stop().ticks };
}

describe('the pace of a sync', () => {
  test('a tool call over stdio counts as a request being answered, except the one that asks for a sync', async () => {
    expect(await trackStdioToolCall('search', async () => foregroundBusy())).toBe(true);
    expect(await trackStdioToolCall('sync_brain', async () => foregroundBusy())).toBe(false);
    await expect(trackStdioToolCall('search', async () => { throw new Error('refused'); })).rejects.toThrow('refused');
    expect(foregroundBusy()).toBe(false);
  });

  test('beside a request a loop works in short stretches and leaves most of the thread free', async () => {
    const done = beginForegroundRequest();
    const beside = await loop();
    expect(beside.longest).toBeLessThan(25);
    expect(beside.rested).toBeGreaterThan(1_200);
    expect(beside.ticks).toBeGreaterThan(50);
    done();
    const alone = await loop();
    expect(alone.shortest).toBeGreaterThan(25);
    expect(alone.rested).toBeLessThan(beside.rested / 2);
  }, 60_000);

  test('a rest ends when the last request is answered', async () => {
    const done = beginForegroundRequest(), step = loopYield();
    spinCpuMs(400);
    const started = performance.now(), paused = step.pause();
    setTimeout(done, 20);
    await paused;
    expect(performance.now() - started).toBeLessThan(200);
  }, 60_000);

  test('a request nobody joined for half a minute counts no longer; a new one does', () => {
    const done = beginForegroundRequest(() => Date.now() - 31_000);
    expect(foregroundBusy()).toBe(false);
    const other = beginForegroundRequest();
    expect(foregroundBusy()).toBe(true);
    other(); done();
    expect(foregroundBusy()).toBe(false);
  });
});

const PAGES = 9_000;
const git = (root: string, args: string[], input?: string) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', input, maxBuffer: 1 << 28 }).trim();

describe('the level read beside a request', () => {
  for (const backend of testBackends()) {
    test(`${backend}: it finds what the read alone finds`, () => managedBrain(async ({ engine }) => {
      const context = await resolveManagedSyncContext(engine, { sourceId: 'default', noPull: true, dryRun: true });
      const read = async () => (await readShadowLevel(engine, { sourceId: 'default', context }))!;
      const paths = (level: ShadowLevel) => level.paths.map(({ path, slug, pageId, revision, state, result }) => ({ path, slug, pageId, revision, state, result }));
      const alone = await read();
      const done = beginForegroundRequest();
      const keepBusy = setInterval(() => beginForegroundRequest()(), 1_000);
      const beside = await read().finally(() => { clearInterval(keepBusy); done(); });
      expect(alone.paths.filter(entry => entry.pageId !== null)).toHaveLength(PAGES);
      expect(paths(beside)).toEqual(paths(alone));
      if (backend === 'postgres') expect(beside.statements).toBeGreaterThan(alone.statements);
    }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL! } : {}), setup: async ({ engine, root }) => {
      await engine.executeRaw(`INSERT INTO pages(slug,type,title,compiled_truth,timeline,source_id,source_path)
        SELECT 'notes/d'||(n%30)||'/note-'||n,'note','Note '||n,'Body '||n,'','default','notes/d'||(n%30)||'/note-'||n||'.md' FROM generate_series(1,${PAGES}) n`);
      git(root, ['init', '-q']);
      const blob = git(root, ['hash-object', '-w', '--stdin'], '---\ntitle: Note\n---\n\nSynthetic note.\n');
      const lines: string[] = [];
      for (let i = 100; i < PAGES + 100; i++) lines.push(`100644 ${blob}\tnotes/d${i % 30}/note-${i}.md`);
      git(root, ['update-index', '--add', '--index-info'], lines.join('\n') + '\n');
      git(root, ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'many notes']);
    } }), 300_000);
  }
});
