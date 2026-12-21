/**
 * #12997: put_page on a slug whose page is soft-deleted must not send the agent to get_page (which hides deleted pages)
 * or to force. The refusal names the soft-deleted page and asks the user to choose restore or purge.
 * Fails when: the fix still points at get_page or does not ask the user.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
const ctx = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
const page = (b: string) => `---\ntitle: Soft deleted example\ntype: note\n---\n${b}`;
const body = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('schema_pack', 'gbrain-base');
});
afterAll(async () => { await engine.disconnect(); });

test('put_page on a soft-deleted slug asks the user instead of pointing at get_page', async () => {
  const slug = 'findings/example-01';
  await dispatchToolCall(engine, 'put_page', { slug, content: page('one') }, ctx);
  const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  const deleted = await dispatchToolCall(engine, 'delete_page', { slug, expected_revision: snap!.revision }, ctx);
  expect(deleted.isError ?? false).toBe(false);
  const r = await dispatchToolCall(engine, 'put_page', { slug, content: page('two') }, ctx);
  expect(r.isError).toBe(true);
  const out = body(r);
  expect(out.write_error).toBe('revision_required');
  expect(out.message).toContain('soft-deleted');
  expect(out.fix.next).toBe('ask_user');
  expect(out.fix.mcp?.tool).not.toBe('get_page');
  expect(JSON.stringify(out.fix)).not.toContain('force: true');
});
