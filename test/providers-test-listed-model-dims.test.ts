import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProviders } from '../src/commands/providers.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';

const origFetch = globalThis.fetch;
let home: string;
let calls: Array<{ model: string; dimensions: unknown }>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-probe-dims-'));
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = (await req.json()) as { model: string; dimensions?: unknown };
    calls.push({ model: body.model, dimensions: body.dimensions });
    return Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.125) }] });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  resetGateway();
  rmSync(home, { recursive: true, force: true });
});

async function probe(model: string): Promise<string> {
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error('exit ' + code);
  }) as never);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await withEnv({ GBRAIN_HOME: home, OPENROUTER_API_KEY: 'fixture-key' }, async () => {
      await runProviders('test', ['--touchpoint', 'embedding', '--model', model]);
    });
    return 'ok';
  } catch (e) {
    return (e as Error).message;
  } finally {
    exit.mockRestore();
    log.mockRestore();
    err.mockRestore();
  }
}

test('listed OpenRouter model probes with its declared width', async () => {
  const outcome = await probe('openrouter:openai/text-embedding-3-small');
  expect(outcome).toBe('ok');
  expect(calls).toEqual([{ model: 'openai/text-embedding-3-small', dimensions: 1536 }]);
});

test('unlisted OpenRouter model still stops before transport', async () => {
  const outcome = await probe('openrouter:orchard/unknown-embed');
  expect(outcome).not.toBe('ok');
  expect(calls).toHaveLength(0);
});
