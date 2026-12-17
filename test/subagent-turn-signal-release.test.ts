/**
 * The signal handed to the Messages client for one model turn is detached from the
 * worker's shutdown signal once the turn is over. The Anthropic SDK never removes the
 * abort listener it adds to that signal, so a turn signal built with AbortSignal.any()
 * over the worker-lifetime shutdown signal stayed reachable, listener and request
 * controller included, for every model turn the worker had ever run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { makeSubagentHandler, type MessagesClient } from '../src/core/minions/handlers/subagent.ts';
import type { MinionJobContext, ToolDef } from '../src/core/minions/types.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

let jobs = 0;
async function makeCtx(shutdownSignal: AbortSignal): Promise<MinionJobContext> {
  await engine.executeRaw('DELETE FROM subagent_rate_leases');
  const data = { prompt: `write status report ${++jobs}` };
  const job = await queue.add('subagent', data, {}, { allowProtectedSubmit: true });
  return {
    id: job.id, name: job.name, data, attempts_made: 0, idempotency_key: null,
    signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal,
    async updateProgress() {}, async updateTokens() {}, async log() {},
    async isActive() { return true; }, async readInbox() { return []; },
  };
}

const echo: ToolDef = {
  name: 'echo',
  description: 'echo input',
  input_schema: { type: 'object', properties: {}, required: [] },
  idempotent: true,
  async execute(input) { return { echoed: input }; },
};

function reply(params: Anthropic.MessageCreateParamsNonStreaming, last: boolean, n: number): Anthropic.Message {
  return {
    id: `msg_${n}`, type: 'message', role: 'assistant', model: params.model, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
    ...(last
      ? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
      : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `tool_${n}`, name: 'echo', input: {} }] }),
  } as unknown as Anthropic.Message;
}

describe('subagent model-turn signal', () => {
  test('is detached from the worker shutdown signal after each turn that answered', async () => {
    const shutdown = new AbortController();
    const given: AbortSignal[] = [];
    const client: MessagesClient = {
      async create(params, opts) {
        opts!.signal!.addEventListener('abort', () => {}); // as the SDK does, and never removes
        given.push(opts!.signal!);
        return reply(params, given.length === 4, given.length);
      },
    };
    await makeSubagentHandler({ engine, client, toolRegistry: [echo] })(await makeCtx(shutdown.signal));
    expect(given).toHaveLength(4);
    shutdown.abort();
    expect(given.map(signal => signal.aborted)).toEqual([false, false, false, false]);
  }, 60_000);

  test('is detached after a turn that failed', async () => {
    const shutdown = new AbortController();
    let given: AbortSignal | undefined;
    const client: MessagesClient = {
      async create(_params, opts) {
        given = opts!.signal!;
        given.addEventListener('abort', () => {});
        throw new Error('connection reset');
      },
    };
    await expect(makeSubagentHandler({ engine, client, toolRegistry: [] })(await makeCtx(shutdown.signal))).rejects.toThrow(/connection reset/);
    shutdown.abort();
    expect(given!.aborted).toBe(false);
  }, 60_000);

  test('still aborts, with the shutdown reason, when the worker stops during a turn', async () => {
    const shutdown = new AbortController();
    const reason = new Error('worker stopping');
    let seen: unknown;
    const client: MessagesClient = {
      async create(_params, opts) {
        const signal = opts!.signal!;
        shutdown.abort(reason);
        seen = signal.aborted ? signal.reason : 'not aborted';
        throw signal.reason;
      },
    };
    await expect(makeSubagentHandler({ engine, client, toolRegistry: [] })(await makeCtx(shutdown.signal))).rejects.toThrow();
    expect(seen).toBe(reason);
  }, 60_000);
});
