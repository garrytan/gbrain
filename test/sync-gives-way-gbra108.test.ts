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
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { _resetForegroundActivityForTests, beginForegroundRequest, foregroundBusy } from '../src/core/foreground-activity.ts';
import { readShadowLevel, type ShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { resolveManagedSyncContext } from '../src/core/persistence/sync-discovery.ts';
import { _resetRestForTests, loopYield } from '../src/core/persistence/sync-yield.ts';
import { trackStdioToolCall } from '../src/mcp/server.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

afterEach(() => _resetForegroundActivityForTests());

/** Runs `fn` on a clock only its own work and its sleeps move, so the pace is counted and how busy the machine is does not matter. */
async function onOwnClock<T>(fn: (clock: { now: number; sleeps: number[] }) => Promise<T>): Promise<T> {
  const clock = { now: 1_000_000, sleeps: [] as number[] };
  const time = spyOn(performance, 'now').mockImplementation(() => clock.now);
  const sleep = spyOn(globalThis, 'setTimeout').mockImplementation(((wake: () => void, ms = 0) => { clock.sleeps.push(ms); clock.now += ms; queueMicrotask(wake); }) as unknown as typeof setTimeout);
  _resetRestForTests();
  try { return await fn(clock); } finally { sleep.mockRestore(); time.mockRestore(); _resetRestForTests(); }
}

/** A loop of 1,000 entries of 1 ms each, as a sync's loops ask: how long it took, and its longest stretch between two pauses. */
const loop = () => onOwnClock(async clock => {
  const step = loopYield(), started = clock.now;
  let since = started, longest = 0;
  for (let i = 0; i < 1_000; i++) {
    if (step.over()) { await step.pause(); since = clock.now; }
    clock.now += 1;
    longest = Math.max(longest, clock.now - since);
  }
  return { took: clock.now - started, longest };
});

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
    done();
    const alone = await loop();
    expect(beside.longest).toBeLessThan(alone.longest / 4);
    expect(beside.took).toBeGreaterThan(1_000 * 4);
    expect(alone.took).toBe(1_000);
  });

  test('a rest ends when the last request is answered', () => onOwnClock(async clock => {
    const done = beginForegroundRequest(), step = loopYield();
    clock.now += 400;
    const paused = step.pause();
    done();
    await paused;
    expect(clock.sleeps.length).toBe(1);
    const again = beginForegroundRequest();
    clock.now += 400;
    await step.pause();
    expect(clock.sleeps.length).toBeGreaterThan(5);
    again();
  }));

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
