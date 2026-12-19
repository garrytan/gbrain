/**
 * entity_identity_link / _unlink / _list and loops_close / _mute / _unmute refused a malformed entity_id or source_id,
 * and entity_identity_link a slug with no live page, with plain Errors from src/core/entity-identity.ts and
 * assertValidSourceId. Over MCP every one of them answered internal_error: class server, "not a caller mistake", run
 * doctor. They are caller mistakes and nothing changed, so they now answer invalid_params or page_not_found.
 * PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: AGENT_OPERATOR_v1's envelope; internal_error is for unknown failures only.
 *  - Regression: an identity or loops handler letting a validation Error reach toAgentError unmapped.
 *  - Why existing coverage misses it: test/entity-identity.test.ts asserts the thrown Error of the core functions and
 *    calls the handlers with valid input only; no test sends these tools a bad id through dispatch.
 *  - Seam: none.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const STDIO = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
const call = (engine: BrainEngine, tool: string, params: Record<string, unknown>) => dispatchToolCall(engine, tool, params, STDIO);
const envelope = (out: { isError?: boolean; content: Array<{ text?: unknown }> }) => {
  expect(out.isError).toBe(true);
  return JSON.parse(out.content[0]!.text as string) as { code: string; class: string; suggestion: string };
};

for (const kind of testBackends()) describe(`identity and loops tools refuse bad ids as caller mistakes (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    const put = await call(engine, 'put_page', { slug: 'people/alice-example', content: '---\ntitle: Alice Example\ntype: person\n---\n\nAlice.\n' });
    expect(put.isError).toBeFalsy();
  }, 180_000);
  afterAll(async () => { if (close) await close(); else if (engine) await engine.disconnect(); }, 180_000);

  const count = async (table: string) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n);

  test('entity_identity_link: a slug with no page in the source is page_not_found; a malformed entity_id or source_id is invalid_params; nothing is linked', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ entity_id: 'alice-example', slug: 'people/nobody-example' }, 'page_not_found'],
      [{ entity_id: 'alice-example', slug: 'People/Alice-Example' }, 'page_not_found'],
      [{ entity_id: 'alice-example', slug: 'people/alice-example', source_id: 'notes-z' }, 'page_not_found'],
      [{ entity_id: 'Alice Example', slug: 'people/alice-example' }, 'invalid_params'],
      [{ entity_id: '', slug: 'people/alice-example' }, 'invalid_params'],
      [{ entity_id: 'alice-example', slug: 'people/alice-example', source_id: 'Bad Source' }, 'invalid_params'],
    ];
    for (const [params, code] of cases) {
      const env = envelope(await call(engine, 'entity_identity_link', params));
      expect(env).toMatchObject({ code, class: 'caller' });
      expect(env.suggestion).not.toContain('Server-side failure');
    }
    expect(await count('entity_identities')).toBe(0);
    const linked = await call(engine, 'entity_identity_link', { entity_id: 'alice-example', slug: 'people/alice-example' });
    expect(linked.isError).toBeFalsy();
    expect(await count('entity_identities')).toBe(1);
  });

  test('entity_identity_unlink and entity_identity_list: a malformed entity_id or source_id is a caller refusal; an empty entity_id still lists every group', async () => {
    expect(envelope(await call(engine, 'entity_identity_unlink', { entity_id: 'Alice Example', slug: 'people/alice-example' }))).toMatchObject({ code: 'invalid_params', class: 'caller' });
    expect(envelope(await call(engine, 'entity_identity_unlink', { entity_id: 'alice-example', slug: 'people/alice-example', source_id: '   ' }))).toMatchObject({ code: 'invalid_params', class: 'caller' });
    expect(envelope(await call(engine, 'entity_identity_list', { entity_id: 'People/Alice-Example' }))).toMatchObject({ code: 'invalid_params', class: 'caller' });
    const all = await call(engine, 'entity_identity_list', { entity_id: '' });
    expect(all.isError).toBeFalsy();
    expect(JSON.parse(all.content[0]!.text as string).identities).toHaveLength(1);
  });

  test('loops_close, loops_mute and loops_unmute: a malformed source_id is invalid_params and no suppression is written', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['loops_close', { id: 1, status: 'done', source_id: 'Bad Source' }],
      ['loops_mute', { kind: 'sender', value: 'noise@example.invalid', source_id: 'Bad Source' }],
      ['loops_unmute', { kind: 'sender', value: 'noise@example.invalid', source_id: '   ' }],
    ];
    for (const [tool, params] of cases) {
      const env = envelope(await call(engine, tool, params));
      expect(env).toMatchObject({ code: 'invalid_params', class: 'caller' });
      expect(env.suggestion).not.toContain('Server-side failure');
    }
    expect(await count('loop_suppressions')).toBe(0);
  });
});
