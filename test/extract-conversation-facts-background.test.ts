import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { runExtractConversationFacts } from '../src/commands/extract-conversation-facts.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('sessions/sample', {
    type: 'conversation',
    title: 'Sample conversation',
    compiled_truth: 'user: When is the review?\nassistant: The review is on Friday.',
    frontmatter: { date: '2025-05-01' },
  });
});

afterAll(async () => { await engine.disconnect(); });

test.each([
  ['all sources', []],
  ['one source with follow', ['--source-id', 'default', '--follow']],
])('PGLite previews background conversation extraction inline for %s', async (_, extra) => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const error = await runExtractConversationFacts(engine, [
      '--background', '--max-cost-usd', '5', '--dry-run', '--json', ...extra,
    ]).catch(err => err);
    expect(error).toBeUndefined();
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({
      dry_run: true, sources: ['default'], pages_processed: 1, facts_inserted: 0,
    });
    expect(await new MinionQueue(engine).getJobs()).toEqual([]);
  } finally {
    log.mockRestore();
  }
});

test('follow alone is still an invalid extraction flag', async () => {
  await expect(runExtractConversationFacts(engine, ['--dry-run', '--source-id', 'default', '--follow']))
    .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('Unknown flag: --follow') });
});
