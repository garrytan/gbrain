/**
 * facts-absorb with no job visibility applies the brain's facts.default_visibility
 * instead of forcing private (#11464). Zero model calls: the transports are stubs.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { __setChatTransportForTests(null); __setEmbedTransportForTests(null as never); resetGateway(); await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); await engine.setConfig('version', String(LATEST_VERSION)); });

const BODY = `Acme Example shipped the beta in 2026. ${'A substantive project record with names, dates and decisions. '.repeat(5)}`;
function ctx(job: { id: number; data: Record<string, unknown> }): MinionJobContext {
  const signal = new AbortController().signal;
  return { id: job.id, name: 'facts-absorb', data: job.data, attempts_made: 0, idempotency_key: null, signal, deadlineAtMs: null, shutdownSignal: signal,
    updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as MinionJobContext;
}

async function visibilities(data: Record<string, unknown>): Promise<string[]> {
  configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
  await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
  await engine.setConfig('facts.default_visibility', 'world');
  __setChatTransportForTests((async () => ({
    text: JSON.stringify({ facts: [{ fact: 'Acme Example shipped the beta in 2026', kind: 'event', entity: 'companies/acme-example', confidence: 1.0, notability: 'high' }] }),
    blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test',
  })) as never);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => new Array<number>(1536).fill(0.01)) })) as never);
  const slug = 'notes/default-visibility-example';
  await engine.putPage(slug, { type: 'note', title: 'Note', compiled_truth: BODY, timeline: '', frontmatter: {} } as never);
  const job = await new MinionQueue(engine).add('facts-absorb', { slug, sourceId: 'default', source: 'mcp:put_page', notabilityFilter: 'all', ...data });
  await makeFactsAbsorbHandler(engine)(ctx(job)).catch(() => null);
  const rows = await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE source_id = 'default'`);
  return rows.map(r => r.visibility);
}

test('an omitted job visibility resolves the brain default', async () => {
  const v = await visibilities({});
  expect(v.length).toBeGreaterThan(0);
  expect(v.every(x => x === 'world')).toBe(true);
});

test('an explicit private job visibility still wins over a world default', async () => {
  const v = await visibilities({ visibility: 'private' });
  expect(v.length).toBeGreaterThan(0);
  expect(v.every(x => x === 'private')).toBe(true);
});

test('a malformed job visibility fails closed to private under a world default', async () => {
  const v = await visibilities({ visibility: 'public' });
  expect(v.length).toBeGreaterThan(0);
  expect(v.every(x => x === 'private')).toBe(true);
});

test('an explicit null job visibility fails closed to private under a world default', async () => {
  const v = await visibilities({ visibility: null });
  expect(v.length).toBeGreaterThan(0);
  expect(v.every(x => x === 'private')).toBe(true);
});
