/**
 * An agent that saves something over MCP and gets no final answer.
 *
 * Protects (each red at dad5662f):
 * - `wait_ms` is accepted by edit_page, capture, add_timeline_entry, remember (one fact and items) and forget on every
 *   surface that serves them, holds the reply until the commit, bounds a whole batch, and is not part of the write: a
 *   replay with another `wait_ms` returns the same write. These calls refused it as an unknown parameter.
 * - An accepted write whose call named no request_id is not `retryable`: repeating that call is a second write. With a
 *   request_id the repeat returns the same write, so it stays retryable (guard).
 * - The pending hint and the initialize instructions tie every repeat to the request_id.
 *
 * The worktree lock is held while a call runs, so its write is accepted and cannot commit until the lock is released.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildMcpInstructions } from '../src/mcp/instructions.ts';
import { allowedOpNames, filterOpsForSurface, type McpSurface } from '../src/mcp/surface.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Reply = { isError: boolean; body: Record<string, any> };
type Call = (surface: McpSurface, tool: string, args: Record<string, unknown>, writeWaitMs?: number) => Promise<Reply>;

async function connect(engine: BrainEngine): Promise<Call> {
  const registration = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['projects', 'notes', 'inbox'] });
  return async (surface, tool, args, writeWaitMs) => {
    const result = await withVerifiedLocalRegistration(engine, registration, () => dispatchToolCall(engine, tool, args, {
      remote: true, transport: 'stdio', sourceId: 'default', surface, allowedOps: allowedOpNames(operations, surface), config: { engine: engine.kind, embedding_disabled: true },
      logger: { info() {}, warn() {}, error() {} }, ...(writeWaitMs !== undefined ? { writeWaitMs } : {}),
    }));
    return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) };
  };
}

/** Runs `during` while no write of the source can commit; `releaseAfterMs` lets them commit part-way through it. */
async function whileUncommittable<T>(engine: BrainEngine, during: () => Promise<T>, releaseAfterMs?: number): Promise<T> {
  const lock = (await acquireWorktree((await getWorktreeBinding(engine, 'default'))!))!;
  let released: Promise<void> | undefined;
  const release = () => released ??= lock.release();
  const timer = releaseAfterMs === undefined ? undefined : setTimeout(() => void release(), releaseAfterMs);
  try { return await during(); } finally { clearTimeout(timer); await release(); }
}

const seed = async (call: Call) => {
  const page = await call('full', 'put_page', { slug: 'projects/acme-example', content: '---\ntitle: Acme Example\ntype: project\n---\n\nAlpha line.\n', wait_ms: 30_000 });
  expect(page.body.state).toBe('committed');
  return page.body.revision as string;
};
const factRows = async (engine: BrainEngine, fact: string) => (await engine.executeRaw('SELECT id FROM facts WHERE fact=$1', [fact])).length;

for (const backend of testBackends()) describe(`[${backend}] a save over MCP without a final answer`, () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  beforeAll(async () => { if (backend === 'postgres') template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template?.dispose(); });
  const brain = (run: (engine: BrainEngine, call: Call) => Promise<void>) => managedBrain(async ({ engine }) => run(engine, await connect(engine)), template ? { open: template.clone } : {});

  test('wait_ms holds the reply until the commit, on every surface that serves the tool', () => brain(async (engine, call) => {
    const revision = await seed(call);
    const calls: Array<[McpSurface, string, Record<string, unknown>]> = [
      ['starter', 'edit_page', { slug: 'projects/acme-example', expected_revision: revision, edits: [{ old_text: 'Alpha', new_text: 'Beta' }] }],
      ['starter', 'capture', { content: '# A captured note\n\nBody.\n' }],
      ['full', 'add_timeline_entry', { slug: 'projects/acme-example', date: '2026-12-12', summary: 'Milestone reached' }],
      ['starter', 'add_timeline_entry', { slug: 'projects/acme-example', date: '2026-12-13', summary: 'Second milestone' }],
      ['core', 'remember', { fact: 'Acme Example ships weekly', entity: 'projects/acme-example', provenance: 'test' }],
      ['verbs', 'remember', { fact: 'Acme Example meets on Tuesdays', entity: 'projects/acme-example', provenance: 'test' }],
    ];
    let factId = '';
    for (const [surface, tool, args] of calls) {
      // The connection's own wait is 50 ms, so only wait_ms can carry the reply past the 400 ms the lock is held.
      const reply = await whileUncommittable(engine, () => call(surface, tool, { ...args, wait_ms: 20_000 }, 50), 400);
      expect([surface, tool, reply.body.state ?? reply.body]).toEqual([surface, tool, 'committed']);
      if (tool === 'remember') factId = String(reply.body.id);
    }
    const batch = await whileUncommittable(engine, () => call('verbs', 'remember', { provenance: 'test', wait_ms: 20_000,
      items: [{ fact: 'Batch fact one', entity: 'projects/acme-example' }, { fact: 'Batch fact two', entity: 'projects/acme-example' }] }, 50), 400);
    expect(batch.body).toMatchObject({ saved: 2, failed: 0 });
    const forgotten = await whileUncommittable(engine, () => call('starter', 'forget', { fact_id: factId, wait_ms: 20_000 }, 50), 400);
    expect(forgotten.body.state).toBe('committed');
  }), 180_000);

  test('wait_ms bounds a whole batch, and a replay with another wait_ms is the same write', () => brain(async (engine, call) => {
    await seed(call);
    const items = ['one', 'two', 'three'].map(n => ({ fact: `Bounded batch fact ${n}`, entity: 'projects/acme-example' }));
    const args = { items, provenance: 'test', request_id: 'bounded-batch-1' };
    const single = { fact: 'A fact sent twice', entity: 'projects/acme-example', provenance: 'test', request_id: 'sent-twice-1' };
    await whileUncommittable(engine, async () => {
      const started = performance.now();
      expect((await call('verbs', 'remember', { ...args, wait_ms: 1_500 })).body).toMatchObject({ saved: 0, pending: 3 });
      // Each item's own default wait is 5 s: three of them without the shared deadline take 15 s.
      expect(performance.now() - started).toBeLessThan(10_000);
      expect((await call('verbs', 'remember', { ...single, wait_ms: 0 })).body).toMatchObject({ error: 'unavailable', write_error: 'write_pending' });
    });
    expect((await call('verbs', 'remember', { ...args, wait_ms: 30_000 })).body).toMatchObject({ saved: 3, failed: 0 });
    expect((await call('verbs', 'remember', { ...single, wait_ms: 30_000 })).body.state).toBe('committed');
    expect(await factRows(engine, 'A fact sent twice')).toBe(1);
    expect(await factRows(engine, 'Bounded batch fact one')).toBe(1);
  }), 180_000);

  test('a wait_ms out of range is refused before anything is written, in each tool\'s own error vocabulary', () => brain(async (engine, call) => {
    await seed(call);
    for (const args of [{ fact: 'Never stored' }, { items: [{ fact: 'Never stored' }] }, { fact: 'Never stored', dry_run: true }]) {
      expect((await call('verbs', 'remember', { ...args, provenance: 'test', wait_ms: 30_001 })).body).toMatchObject({ error: 'invalid_params', code: 'invalid_write_wait', protocol_version: 1 });
    }
    expect((await call('starter', 'forget', { fact_id: '1', wait_ms: -1 })).body).toMatchObject({ error: 'invalid_params', code: 'invalid_write_wait', protocol_version: 1 });
    expect((await call('starter', 'capture', { content: 'Never stored', wait_ms: 30_001 })).body.code).toBe('invalid_write_wait');
    expect(await factRows(engine, 'Never stored')).toBe(0);
  }), 180_000);

  test('an accepted write is retryable only when its call named a request_id', () => brain(async (engine, call) => {
    const revision = await seed(call);
    const calls: Array<[string, Record<string, unknown>]> = [
      ['capture', { content: '# Unkeyed\n\nBody.\n' }],
      ['put_page', { slug: 'projects/other-example', content: '# Other\n' }],
      ['edit_page', { slug: 'projects/acme-example', expected_revision: revision, edits: [{ old_text: 'Alpha', new_text: 'Beta' }] }],
      ['add_timeline_entry', { slug: 'projects/acme-example', date: '2026-12-12', summary: 'Milestone reached' }],
      ['add_tag', { slug: 'projects/acme-example', tag: 'example' }],
      ['remember', { fact: 'An unkeyed fact', entity: 'projects/acme-example', provenance: 'test' }],
    ];
    await whileUncommittable(engine, async () => {
      for (const [tool, args] of calls) {
        const { body } = await call('full', tool, args, 50);
        expect([tool, body.write_error, body.retryable]).toEqual([tool, 'write_pending', false]);
        expect(body.suggestion).toContain(`request_id ${body.write_request.request_id}`);
        expect(body.suggestion).toContain('repeat the same call with that request_id');
        expect(body.suggestion).not.toContain('retry the same verb with identical arguments');
      }
      expect((await call('full', 'capture', { content: '# Keyed\n\nBody.\n', request_id: 'keyed-1' }, 50)).body).toMatchObject({ code: 'write_pending', retryable: true });
    });
  }), 180_000);
});

test('the initialize instructions tie a repeat to the request_id on every surface with put_page', () => {
  for (const surface of ['core', 'starter', 'full'] as const) {
    const names = new Set(filterOpsForSurface(operations, surface).map(op => op.name));
    const line = buildMcpInstructions({ tools: { callable: name => names.has(name) } }).split('\n').find(text => text.includes('Writing:'))!;
    expect(line).toContain('Pass request_id and wait_ms');
    expect(line).toMatch(/(no reply comes|reply is lost or pending), repeat with (that id|the same request_id)/);
  }
});
