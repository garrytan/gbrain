// A refusal that protects a page's timeline must not hand the agent, as a step to run, the write that deletes it:
// the agent contract runs every step whose `next` is "run" (agent-output.ts deriveNext: destructive always asks the user).
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

type Out = { content: Array<{ text: string }>; isError?: boolean };
type Step = { mcp?: { tool: string; arguments: Record<string, unknown> }; next?: string; then?: Step };
const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
let engine: PGLiteEngine;
const call = async (op: string, params: Record<string, unknown>) =>
  JSON.parse((await dispatchToolCall(engine as never, op, { request_id: randomUUID(), ...params }, { remote: true, transport: 'stdio', sourceId: 'default', auth } as never) as Out).content[0]!.text);
const rows = async (slug: string) => (await engine.executeRaw<{ date: string }>(
  'SELECT e.date::text AS date FROM timeline_entries e JOIN pages p ON p.id = e.page_id WHERE p.slug = $1 ORDER BY 1', [slug])).map(r => r.date);
const page = (body: string) => `---\ntitle: Alice Example\ntype: person\n---\n${body}\n`;
const WITH_TIMELINE = page('Alice.\n\n## Timeline\n\n- **2026-01-15** | manual — Kickoff\n- **2026-02-20** | manual — Beta');
const WITHOUT_TIMELINE = page('Alice runs the platform team.');

/** Runs the refusal's fix chain the way the contract says: every step whose next is "run", stopping at the first other. */
async function followFix(fix: Step | undefined, content: string): Promise<void> {
  let revision: unknown;
  for (let step = fix; step && step.next === 'run' && step.mcp; step = step.then) {
    const args = { ...step.mcp.arguments, ...(step.mcp.tool === 'put_page' ? { content, expected_revision: revision } : {}) };
    const out = await call(step.mcp.tool, args);
    if (step.mcp.tool === 'get_page') revision = out.revision;
  }
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({} as never);
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw("INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('agent-example', 'Synthetic agent', 'read write', 'default')");
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('put_page: following timeline_rows_would_be_removed keeps the timeline', async () => {
  const slug = 'people/alice-example';
  await call('put_page', { slug, content: WITH_TIMELINE });
  const { revision } = await call('get_page', { slug, include_content: true });
  const refused = await call('put_page', { slug, content: WITHOUT_TIMELINE, expected_revision: revision });
  expect(refused.error).toBe('timeline_rows_would_be_removed');
  await followFix(refused.fix, WITHOUT_TIMELINE);
  expect(await rows(slug)).toEqual(['2026-01-15', '2026-02-20']);
}, 60_000);

test('put_pages: following the per-page refusal keeps the timeline', async () => {
  const slug = 'people/bob-example';
  await call('put_page', { slug, content: WITH_TIMELINE.replace('Alice Example', 'Bob Example') });
  const { revision } = await call('get_page', { slug, include_content: true });
  const batch = await call('put_pages', { pages: [{ slug, content: WITHOUT_TIMELINE, expected_revision: revision }] });
  const refused = batch.pages[0].error;
  expect(refused.code).toBe('timeline_rows_would_be_removed');
  await followFix(refused.fix, WITHOUT_TIMELINE);
  expect(await rows(slug)).toEqual(['2026-01-15', '2026-02-20']);
}, 60_000);
