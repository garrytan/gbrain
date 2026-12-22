import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTranscripts } from '../src/commands/transcripts.ts';
import {
  __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway,
} from '../src/core/ai/gateway.ts';
import { countConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { TranscriptsIngestResult } from '../src/core/transcripts/ingest.ts';
import type { IngestFactsResult } from '../src/core/transcripts/ingest-facts.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const model = 'anthropic:claude-sonnet-4-6';
let engine: PGLiteEngine;
let scratch: string;
let calls: number;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('facts.extraction_model', model);
  scratch = mkdtempSync(join(tmpdir(), 'facts-watermark-'));
  const sessions = ['01', '02'].map(day => {
    const date = `2026-10-${day}T09:00:00.000Z`;
    return {
      uuid: `session-${day}`, name: `Release ${day}`, created_at: date, updated_at: date,
      chat_messages: [
        { sender: 'human', created_at: date, text: 'What shipped in this release?' },
        { sender: 'assistant', created_at: date, text: `Release ${day} includes the export tool.` },
      ],
    };
  });
  writeFileSync(join(scratch, 'sessions.json'), JSON.stringify(sessions));

  calls = 0;
  configureGateway({
    chat_model: model, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536,
    env: { ANTHROPIC_API_KEY: 'test', OPENAI_API_KEY: 'test' },
  });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
    embeddings: values.map(() => Array(1536).fill(0.1)),
  })) as never);
  __setChatTransportForTests(async () => ({
    text: JSON.stringify({ facts: [{
      fact: `Release ${++calls} shipped the export tool.`, kind: 'event', entity: null, confidence: 1, notability: 'high',
    }] }),
    blocks: [], stopReason: 'end', model, providerId: 'anthropic',
    usage: { input_tokens: 1000, output_tokens: 32000, cache_read_tokens: 0, cache_creation_tokens: 0 },
  }));
});

afterEach(() => {
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  resetGateway();
  rmSync(scratch, { recursive: true, force: true });
});

afterAll(async () => { await engine.disconnect(); });

async function ingest(...flags: string[]) {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () =>
      runTranscripts(engine, ['ingest', join(scratch, 'sessions.json'), '--format', 'claude-export',
        '--source-id', 'default', '--quiet', '--json', ...flags]));
    return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as TranscriptsIngestResult & { facts: IngestFactsResult | null };
  } finally {
    log.mockRestore();
  }
}

test('a budget stop leaves unfinished sessions eligible for the next facts scan', async () => {
  const stopped = await ingest('--facts', '--max-cost-usd', '0.5');
  expect(stopped.facts?.budgetExhausted).toBe(true);
  expect(calls).toBe(1);
  expect((await ingest('--since', 'last')).sessionsFiltered).toBe(2);

  await ingest('--since', 'last', '--facts', '--max-cost-usd', '5');
  expect(calls).toBe(2);
  for (const slug of stopped.slugsTouched) {
    expect(await countConversationFacts(engine, 'default', slug)).toBe(1);
  }
  expect((await ingest('--since', 'last', '--facts')).sessionsFiltered).toBe(2);
  expect(calls).toBe(2);
});

test.each([false, true])('page-only imports leave facts eligible (extraction disabled: %s)', async disabled => {
  await engine.setConfig('facts.extraction_enabled', String(!disabled));
  const flags = disabled ? ['--facts'] : [];
  expect((await ingest(...flags)).pages.imported).toBe(2);
  expect((await ingest('--since', 'last', ...flags)).sessionsFiltered).toBe(2);
  expect(calls).toBe(0);

  await engine.setConfig('facts.extraction_enabled', 'true');
  await ingest('--since', 'last', '--facts');
  expect(calls).toBe(2);
});
