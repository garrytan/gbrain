/**
 * sources_add, sources_remove and sources_status refuse bad requests with a SourceOpError (src/core/sources-ops.ts).
 * The agent envelope had no row for it, so over MCP every such refusal answered internal_error: class server, "not a
 * caller mistake", run doctor, and on these writes "The write may have partly run", although nothing was changed. A
 * removal refused for want of confirm_destructive read the same way. Each refusal now answers its registered code.
 * PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: AGENT_OPERATOR_v1's envelope; internal_error is for unknown failures only.
 *  - Regression: a SourceOpError reaching toAgentError without a mapping row, or the confirmation gate coded as a
 *    caller mistake (an agent would add confirm_destructive itself instead of asking the user).
 *  - Why existing coverage misses it: test/sources-mcp.test.ts and test/sources-ops.test.ts assert the thrown
 *    SourceOpError, not the envelope a caller receives.
 *  - Seam: none.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const STDIO = (sourceId: string) => ({ remote: true, transport: 'stdio' as const, sourceId });
const LOCAL = { remote: false, sourceId: 'default' };
const envelope = (out: { isError?: boolean; content: Array<{ text?: unknown }> }) => {
  expect(out.isError).toBe(true);
  return JSON.parse(out.content[0]!.text as string) as { code: string; class: string; suggestion: string };
};

for (const kind of testBackends()) describe(`sources refusals reach the caller with their own code (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-sources-refusal-'));
  const within = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, fn);
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    await within(() => addSource(engine, { id: 'notes-a', name: 'notes-a' }));
    const put = await within(() => dispatchToolCall(engine, 'put_page', { slug: 'notes/one', content: '---\ntitle: One\n---\n\nBody.\n' }, STDIO('notes-a')));
    expect(put.isError).toBeFalsy();
  }, 180_000);
  afterAll(async () => { if (close) await close(); else if (engine) await engine.disconnect(); }, 180_000);

  const sourceIds = async () => (await engine.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id')).map(r => r.id);

  test('sources_add: a malformed id, an id that exists and a non-https URL are caller refusals, and nothing is added', async () => {
    const before = await sourceIds();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ id: 'Bad Id', url: 'https://example.invalid/notes.git' }, 'invalid_params'],
      [{ id: 'default', url: 'https://example.invalid/notes.git' }, 'source_id_taken'],
      [{ id: 'notes-b', url: 'http://example.invalid/notes.git' }, 'invalid_params'],
    ];
    for (const [params, code] of cases) {
      const env = envelope(await within(() => dispatchToolCall(engine, 'sources_add', params, STDIO('default'))));
      expect(env).toMatchObject({ code, class: 'caller' });
      expect(env.suggestion).not.toContain('Server-side failure');
    }
    expect(await sourceIds()).toEqual(before);
  });

  test('sources_remove: the default source is a caller refusal; a source with pages and no confirm_destructive asks for consent and keeps its pages', async () => {
    expect(envelope(await within(() => dispatchToolCall(engine, 'sources_remove', { id: 'default' }, STDIO('default'))))).toMatchObject({ code: 'invalid_params', class: 'caller' });
    const refused = envelope(await within(() => dispatchToolCall(engine, 'sources_remove', { id: 'notes-a' }, STDIO('notes-a'))));
    expect(refused).toMatchObject({ code: 'confirmation_required', class: 'consent' });
    expect(refused.suggestion).toContain('confirm_destructive');
    expect((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE source_id = 'notes-a'"))[0]!.n).toBe(1);
  });

  test('sources_status: an unknown id on the trusted local path is not_found', async () => {
    expect(envelope(await within(() => dispatchToolCall(engine, 'sources_status', { id: 'nope-x' }, LOCAL)))).toMatchObject({ code: 'not_found', class: 'caller' });
  });
});
