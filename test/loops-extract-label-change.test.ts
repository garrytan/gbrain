import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from 'bun:test';
import * as gateway from '../src/core/ai/gateway.ts';
import { LoopsExtractRetryableError, runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
const sourceId = 'default';
const promise = 'I will send the deck by Friday.';
const reply: gateway.ChatResult = {
  text: JSON.stringify({ commitments: [{ direction: 'owed_by_me', text: promise, quote: promise,
    counterparty_name: '', counterparty_email: '', due_iso: null }], decisions_pending: [] }),
  blocks: [], stopReason: 'end', model: 'stub', providerId: 'stub',
  usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
}, 120_000);

afterEach(() => mock.restore());
afterAll(async () => { await engine.disconnect(); });

function writeThread(slug: string, labels: string[], messageId = 'message-1') {
  return engine.putPage(slug, {
    type: 'email', title: 'Deck', compiled_truth: promise,
    frontmatter: { thread_id: slug, message_id: messageId, labels, date: '2026-08-20T10:00:00Z' },
  }, { sourceId });
}

for (const timing of ['during chat', 'after the pre-write read'] as const) {
  test(`a label change ${timing} lets the job retry and store the commitment`, async () => {
    const slug = timing === 'during chat' ? 'emails/chat-race' : 'emails/commit-race';
    await writeThread(slug, ['UNREAD']);
    spyOn(gateway, 'isAvailable').mockImplementation(cap => cap === 'chat');
    const chat = spyOn(gateway, 'chat').mockResolvedValue(reply);
    chat.mockImplementationOnce(async () => {
      if (timing === 'during chat') {
        await writeThread(slug, []);
      } else {
        const read = engine.getPage.bind(engine);
        spyOn(engine, 'getPage').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          await writeThread(slug, []);
          return snapshot;
        });
      }
      return reply;
    });

    const payload = { slug, sourceId };
    const first = await runLoopsExtract(engine, payload).catch(error => error);
    expect(first).toBeInstanceOf(LoopsExtractRetryableError);
    const retry = await runLoopsExtract(engine, payload);
    expect(retry.commitments).toBe(1);
    const rows = await engine.executeRaw(
      'SELECT summary FROM open_loops WHERE source_id = $1 AND page_slug = $2 AND status = $3',
      [sourceId, slug, 'open']);
    expect(rows).toEqual([{ summary: promise }]);
  });
}

test('a newer message or a deleted page still skips the stale result', async () => {
  spyOn(gateway, 'isAvailable').mockImplementation(cap => cap === 'chat');
  const chat = spyOn(gateway, 'chat');
  for (const change of ['reply', 'delete']) {
    const slug = `emails/${change}`;
    await writeThread(slug, ['INBOX']);
    chat.mockImplementationOnce(async () => {
      if (change === 'reply') await writeThread(slug, ['INBOX'], 'message-2');
      else await engine.deletePage(slug, { sourceId });
      return reply;
    });
    const result = await runLoopsExtract(engine, { slug, sourceId }).catch(error => error);
    expect(result).toMatchObject({ status: 'skipped', reason: 'stale_revision', loop_ids: [] });
  }
});
