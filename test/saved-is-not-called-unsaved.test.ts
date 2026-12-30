/**
 * A write says "nothing was saved" only when nothing was. An operation can save and then lose something else (a model, a
 * local service), whose error reads like a lost database: only an error the database itself raised counts as an outage. And a
 * PGLite statement counts as sent, as a Postgres one does.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import postgres from '#postgres';
import { writeFatalCliError } from '../src/cli/cli-error.ts';
import { AIConfigError, AITransientError } from '../src/core/ai/errors.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const NOT_SAVED = 'Nothing was saved';
const UNKNOWN = 'It isn\'t known whether this was saved';

/** What the driver throws when nothing listens, from each way a statement reaches the server. */
async function refusedByDatabase(how: 'query' | 'begin' | 'reserve' = 'query'): Promise<unknown> {
  const sql = postgres('postgres://alice-example@127.0.0.1:1/none', { max: 1, connect_timeout: 2, ssl: false });
  try {
    if (how === 'query') await sql`SELECT 1`;
    else if (how === 'begin') await sql.begin(tx => tx`SELECT 1`);
    else await sql.reserve();
  } catch (error) { return error; } finally { await sql.end({ timeout: 0 }); }
  throw new Error('something listens on port 1');
}

async function refusedByAnotherService(): Promise<unknown> {
  try { await fetch('http://127.0.0.1:1/v1/embeddings'); } catch (error) { return error; }
  throw new Error('something listens on port 1');
}

for (const backend of testBackends()) describe(`a write that saved and then failed (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const brain = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      engine = brain.engine;
      close = () => brain.close();
    } else {
      const own = new PGLiteEngine();
      await own.connect({});
      await own.initSchema();
      engine = own;
      close = () => own.disconnect();
    }
    await engine.putPage('notes/a', { type: 'note', title: 'A', compiled_truth: 'Text.' });
  }, 60_000);
  afterAll(async () => { await close?.(); });

  /** `add_tag` saves its tag, then loses something. */
  async function savesThenThrows(error: unknown, remote: boolean) {
    const op = operationsByName.add_tag!, handler = op.handler, tag = `kept-${++n}`;
    op.handler = async (ctx, params) => { await handler(ctx, params); throw error; };
    try {
      const result = await dispatchToolCall(engine, 'add_tag', { slug: 'notes/a', tag }, { remote, sourceId: 'default' });
      expect(result.isError).toBe(true);
      expect(await engine.getTags('notes/a', { sourceId: 'default' })).toContain(tag);
      return { body: JSON.parse(result.content[0]!.text) as Record<string, any>, text: result.content[0]!.text };
    } finally { op.handler = handler; }
  }

  for (const remote of [false, true]) {
    test(`a model's lost connection is the model's, remote=${remote}`, async () => {
      for (const error of [
        new AITransientError('The socket connection was closed unexpectedly'),
        new AITransientError('connect ECONNREFUSED 127.0.0.1:11434', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
        new AIConfigError('getaddrinfo ENOTFOUND models.example', 'Check the address of the model.'),
      ]) {
        const { body, text } = await savesThenThrows(error, remote);
        expect(text).not.toContain(NOT_SAVED);
        expect(text).not.toContain('db-repair');
        expect(body).toMatchObject({ code: 'unavailable', reason: error instanceof AIConfigError ? 'ai_config' : 'ai_transient' });
        expect(body.not_admitted).toBeUndefined();
        expect(body.message).toContain('AI service');
        expect(body.message).toContain('stays saved');
        expect(body.suggestion).toContain('read what it was to change');
      }
    });

    test(`another service's lost connection is not the database's, remote=${remote}`, async () => {
      for (const error of [await refusedByAnotherService(), Object.assign(new Error('getaddrinfo ENOTFOUND files.example'), { code: 'ENOTFOUND' })]) {
        const { body, text } = await savesThenThrows(error, remote);
        expect(text).not.toContain(NOT_SAVED);
        expect(text).not.toContain('GBRAIN_DB_ACCESS');
        expect(body.not_admitted).toBeUndefined();
        expect(body.suggestion).toContain('may have partly run');
      }
    });

    test(`the database's own lost connection leaves the save unknown, remote=${remote}`, async () => {
      const { body } = await savesThenThrows(await refusedByDatabase(), remote);
      expect(body.code).toBe('database_error');
      expect(body.message).toContain(UNKNOWN);
      expect(body.message).not.toContain(NOT_SAVED);
      expect(body.not_admitted).toBeUndefined();
    });
  }

  test('a statement on a reserved connection, in a transaction or in a script counts as sent', async () => {
    const op = operationsByName.add_tag!, handler = op.handler;
    const lost = await refusedByDatabase();
    const ways: Array<(on: BrainEngine) => Promise<unknown>> = [
      on => on.withReservedConnection(conn => conn.executeRaw('SELECT 1')),
      on => on.transaction(tx => tx.executeRaw('SELECT 1')),
      on => on.executeRaw('SELECT 1'),
    ];
    try {
      for (const way of ways) {
        op.handler = async ctx => { await way(ctx.engine); throw lost; };
        const result = await dispatchToolCall(engine, 'add_tag', { slug: 'notes/a', tag: 'x' }, { remote: false, sourceId: 'default' });
        expect(JSON.parse(result.content[0]!.text).message).toContain(UNKNOWN);
      }
    } finally { op.handler = handler; }
  });
});

describe('the last error of a command', () => {
  function stderrOf(error: unknown): string {
    const chunks: string[] = [];
    const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stderr.write);
    try { writeFatalCliError(error, { argv: ['embed', '--stale'] }); } finally { spy.mockRestore(); }
    return chunks.join('');
  }

  test('a model that dropped the connection is not a database error', () => {
    const text = stderrOf(new AITransientError('The socket connection was closed unexpectedly'));
    expect(text).toContain('The socket connection was closed unexpectedly');
    expect(text).not.toContain('database_error');
    expect(text).not.toContain('db-repair');
  });

  for (const how of ['query', 'begin', 'reserve'] as const) test(`a database that refuses the connection is one (${how})`, async () => {
    const text = stderrOf(await refusedByDatabase(how));
    expect(text).toContain('Error [database_error]');
    expect(text).toContain('Run: gbrain db-repair');
  });
});
