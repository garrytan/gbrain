/**
 * A remote think whose HTTP client has hung up runs under the request's aborted signal (client-disconnect.ts). Its
 * model call is the paid part of the answer: an aborted request must not start it, and the call must run under the
 * request's signal so a hang-up during it stops it. The model client is a stub; each case is decided by what it receives.
 *
 * Regression that fails it on the base branch: the model call is made under an aborted request, and without the signal.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const imported = await importFromContent(engine, 'notes/synthetic-review',
    '---\ntitle: Synthetic review\ntype: note\n---\n\nThe synthetic review decided to ship the platform roadmap in March.\n', { noEmbed: true, sourceId: 'default' });
  if (imported.status !== 'imported') throw new Error(`fixture import failed: ${imported.status}`);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

const QUESTION = 'What did the synthetic review decide?';

function stubClient(seen: Array<AbortSignal | undefined>): ThinkLLMClient {
  return {
    create: async (_params: unknown, opts?: { signal?: AbortSignal }) => {
      seen.push(opts?.signal);
      return {
        id: 'msg_abort', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
        content: [{ type: 'text', text: JSON.stringify({ answer: 'March', citations: [], gaps: [] }) }],
      } as never;
    },
  } as unknown as ThinkLLMClient;
}

test('a request aborted before the model call never makes it', async () => {
  const seen: Array<AbortSignal | undefined> = [];
  const request = new AbortController();
  request.abort(new Error('client_disconnected'));
  const run = withRequestSignal(request.signal, () => runThink(engine, { question: QUESTION, client: stubClient(seen), withTrajectory: false }));
  await expect(run).rejects.toMatchObject({ name: 'AbortError' });
  expect(seen).toEqual([]);
}, 60_000);

test('the model call runs under the request signal', async () => {
  const seen: Array<AbortSignal | undefined> = [];
  const request = new AbortController();
  await withRequestSignal(request.signal, () => runThink(engine, { question: QUESTION, client: stubClient(seen), withTrajectory: false }));
  expect(seen).toHaveLength(1);
  expect(seen[0]).toBe(request.signal);
}, 60_000);

test('outside a request the model call carries no signal', async () => {
  const seen: Array<AbortSignal | undefined> = [];
  await runThink(engine, { question: QUESTION, client: stubClient(seen), withTrajectory: false });
  expect(seen).toEqual([undefined]);
}, 60_000);
