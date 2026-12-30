/**
 * #12403: `--background` keys its job by the command's arguments, and a completed job held that key forever, so an
 * identical later command printed the old job id and queued nothing. Now only a job that waits, runs or failed is reused.
 * Postgres only: on PGLite `--background` runs inline.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runEmbed } from '../src/commands/embed.ts';
import { runExtractConversationFacts } from '../src/commands/extract-conversation-facts.ts';
import { lastBackgroundJob, maybeBackground } from '../src/core/cli-options.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

describe.skipIf(!testBackends().includes('postgres'))('repeating a finished --background command [postgres]', () => {
  let engine: BrainEngine, close: () => Promise<void>, queue: MinionQueue;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(requirePostgresTestDatabase()));
    queue = new MinionQueue(engine);
  }, 120_000);
  afterAll(async () => { await close?.(); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

  const submitted = async (run: () => Promise<unknown>) => {
    const spies = [spyOn(process.stdout, 'write').mockImplementation((() => true) as never), spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
    try { await run(); } finally { spies.forEach(spy => spy.mockRestore()); }
    return lastBackgroundJob()!;
  };
  const finish = async (name: string) => {
    const job = await queue.claim('tok', 30_000, 'default', [name]);
    await queue.completeJob(job!.id, 'tok');
  };
  const demo = (over: Partial<Parameters<typeof maybeBackground>[0]> = {}) => submitted(() =>
    maybeBackground({ engine, args: ['--background'], jobName: 'extract-conversation-facts', paramBuilder: () => ({}), ...over }));

  for (const [name, run] of [
    ['embed', () => runEmbed(engine, ['--stale', '--background'])],
    ['extract-conversation-facts', () => runExtractConversationFacts(engine, ['--background'])],
  ] as const) {
    test(`${name} --background queues new work each time its last job completed`, async () => {
      const ids: number[] = [];
      for (let n = 0; n < 3; n++) {
        ids.push(await submitted(run));
        expect(await submitted(run)).toBe(ids[n]!);
        await finish(name);
      }
      expect(new Set(ids).size).toBe(3);
    }, 60_000);
  }

  test('identical commands racing after a completion queue one job', async () => {
    await demo();
    await finish('extract-conversation-facts');
    await Promise.all(Array.from({ length: 6 }, () => demo()));
    const rows = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs ORDER BY id');
    expect(rows.map(row => row.status)).toEqual(['completed', 'waiting']);
  });

  test('a failed job is still handed back', async () => {
    const first = await demo();
    await engine.executeRaw("UPDATE minion_jobs SET status = 'failed', finished_at = now() WHERE id = $1", [first]);
    expect(await demo()).toBe(first);
  });

  test('a command that pays for every page again keeps its completed job unless it asks for a new one', async () => {
    const first = await demo({ afterCompleted: false });
    await finish('extract-conversation-facts');
    expect(await demo({ afterCompleted: false })).toBe(first);
  });
});
