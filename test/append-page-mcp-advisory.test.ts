import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createSessionAdvisoryDedup } from '../src/core/persistence/page-advisories.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

test('an append reports its live link warning once and keeps the committed receipt', async () => {
  const opts: DispatchOpts = {
    remote: true, transport: 'stdio', sourceId: 'default', config: { engine: 'pglite' },
    sessionId: 'append-test', advisoryDedup: createSessionAdvisoryDedup(),
  };
  const slug = 'notes/append-test';
  const put = await dispatchToolCall(engine, 'put_page', {
    slug, content: '---\ntype: note\ntitle: Append test\n---\n\nInitial text.',
  }, opts);
  expect(put.isError).not.toBe(true);
  const request_id = randomUUID();
  const params = { slug, expected_revision: JSON.parse(put.content[0]!.text!).revision,
    request_id, text: 'See [[notes/missing-target]].' };

  for (const attempt of ['write', 'replay']) {
    const result = await dispatchToolCall(engine, 'append_page', params, opts);
    expect(result.isError, attempt).not.toBe(true);
    const reply = JSON.parse(result.content[0]!.text!);
    expect(reply.dangling_links?.findings).toMatchObject([{ target: 'notes/missing-target' }]);
    expect(reply.receipt).toMatchObject({ request_id, state: 'committed', revision: reply.revision });
    expect(reply.receipt).not.toHaveProperty('dangling_links');
  }
});
