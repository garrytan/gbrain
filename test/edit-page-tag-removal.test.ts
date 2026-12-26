import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { filterOpsForSurface } from '../src/mcp/surface.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

test('an exact edit can remove one tag and then the last tag', async () => {
  const slug = 'notes/tag-removal';
  const allowedOps = new Set(filterOpsForSurface(operations, 'starter').map(op => op.name));
  async function call(tool: string, args: Record<string, unknown>) {
    const result = await dispatchToolCall(engine, tool, { slug, ...args }, {
      remote: true, transport: 'stdio', surface: 'starter', sourceId: 'default', allowedOps,
    });
    const body = JSON.parse(result.content[0]!.text!);
    expect(result.isError, body.message).not.toBe(true);
    return body;
  }
  const read = () => call('get_page', { include_content: true });
  async function edit(old_text: string, new_text: string) {
    const before = await read();
    expect(before.content).toContain(old_text);
    const receipt = await call('edit_page', {
      expected_revision: before.revision, request_id: randomUUID(), edits: [{ old_text, new_text }],
    });
    expect(receipt.revision).not.toBe(before.revision);
    return read();
  }

  await call('put_page', {
    content: '---\ntitle: Plan\ntype: note\ntags: [draft, roof]\n---\n\nFirst quote.\n',
    request_id: randomUUID(),
  });
  const tags = () => engine.getTags(slug, { sourceId: 'default' });
  await edit('First quote.', 'Second quote.');
  expect(await tags()).toEqual(['draft', 'roof']);
  const one = await edit('  - draft\n', '');
  expect(await tags()).toEqual(['roof']);
  expect(one.content).not.toContain('draft');
  const none = await edit('tags:\n  - roof\n', '');
  expect(await tags()).toEqual([]);
  expect(none.content).toContain('Second quote.');
  expect(none.content).not.toContain('tags:');
}, 120_000);
