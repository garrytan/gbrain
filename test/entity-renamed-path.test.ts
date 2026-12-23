import { afterAll, beforeAll, expect, test } from 'bun:test';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { resolveEntitySlugWithSource, resolveStrictEntityReference } from '../src/core/entities/resolve.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { seedRetiredAliasBrain } from './helpers/retired-alias-6898.ts';

let engine: PGLiteEngine;
const sourceId = 'default';
const before = 'concepts/prototype';
const after = 'concepts/published';
const merged = 'concepts/former-edition';
const final = 'concepts/current-edition';
const claim = 'The review takes place on Thursday.';

function page(slug: string, frontmatter: Record<string, unknown> = {}) {
  return engine.putPage(slug, { title: 'Fixture', type: 'concept', compiled_truth: 'Fixture text.', frontmatter }, { sourceId });
}

function call(op: 'remember' | 'recall' | 'entity' | 'context_pack', params: Record<string, unknown>, remote = false) {
  const ctx: OperationContext = { engine, sourceId, remote, takesHoldersAllowList: ['world'],
    config: { engine: 'pglite' }, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  return operationsByName[op]!.handler(ctx, params);
}

beforeAll(async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await seedRetiredAliasBrain(engine);
  await page(before);
  await engine.insertFact({ fact: claim, entity_slug: before, kind: 'fact', valid_from: new Date(), visibility: 'world', source: 'fixture' }, { source_id: sourceId });
  await engine.updateSlug(before, after, { sourceId });
  await page(final);
  await page('concepts/first-edition', { merged_into: final });
  await engine.updateSlug('concepts/first-edition', merged, { sourceId });
  await page('concepts/occupied');
  await engine.updateSlug('concepts/occupied', 'concepts/prior-occupant', { sourceId });
  await page('concepts/occupied', { visibility: 'private' });
  await page('concepts/unlisted', { visibility: 'private' });
  await engine.updateSlug('concepts/unlisted', 'concepts/restricted', { sourceId });
  await page('earlier');
  await engine.updateSlug('earlier', 'concepts/archival', { sourceId });
  await registerLocalWriter(engine, 'cli');
  await registerLocalWriter(engine, 'stdio');
}, 60_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  resetGateway();
});

for (const since of [undefined, '2000-01-01']) {
  test(`recall finds the moved fact by its former path (since=${since})`, async () => {
    expect(await call('recall', { entity: before, since })).toMatchObject({ facts: [expect.objectContaining({ entity_slug: after, fact: claim })] });
  });
}

test('strict fact attribution uses the renamed page', async () => {
  expect(await resolveStrictEntityReference(engine, sourceId, before)).toEqual({ slug: after, arm: 'exact_page' });
});

test('a note using the former path keeps its extracted fact on the renamed page', async () => {
  const fact = 'The glossary uses numbered entries.';
  __setChatTransportForTests(async () => ({
    text: JSON.stringify({ facts: [{ fact, kind: 'fact', entity: before, confidence: 1, notability: 'medium' }] }),
    blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
  }));
  try {
    const note = { slug: 'mail/review', type: 'note' as const, compiled_truth: `Review notes for the next edition of [[${before}]]. ${fact} The index is ready for review.`, frontmatter: {} };
    expect(await runFactsBackstop(note, { engine, sourceId, sessionId: null, source: 'mcp:put_page', mode: 'inline' }))
      .toMatchObject({ mode: 'inline', inserted: 1 });
    expect(await engine.listFactsByEntity(sourceId, after)).toContainEqual(expect.objectContaining({ fact }));
  } finally {
    __setChatTransportForTests(null);
  }
});

test('remember writes under the current slug', async () => {
  expect(await call('remember', { entity: before, fact: 'Drafts use a numbered index.', provenance: 'fixture' }))
    .toMatchObject({ entity_slug: after, status: 'inserted' });
});

test('a rename followed by a merge leads to the live entity in facts, cards and packs', async () => {
  const old = 'concepts/first-edition';
  expect(await call('entity', { name: old })).toMatchObject({
    found: true, card: { entity: { slug: final } }, suggestions: [expect.objectContaining({ slug: merged })],
  });
  expect(await call('entity', { names: [old, merged] })).toMatchObject({ results: [{ slug: final }, { slug: final }] });
  expect(await call('context_pack', { entities: [old] })).toMatchObject({ cards: [{ slug: final }] });
  expect(await resolveEntitySlugWithSource(engine, sourceId, old)).toEqual({ slug: final, source: 'exact_page' });
});

test('a missing path keeps its key and an occupied path keeps its identity', async () => {
  const missing = 'concepts/nonexistent';
  const occupied = 'concepts/occupied';
  expect(await resolveEntitySlugWithSource(engine, sourceId, missing)).toEqual({ slug: missing, source: 'fallback_slugify' });
  expect(await resolveEntitySlugWithSource(engine, 'other', before)).toEqual({ slug: before, source: 'fallback_slugify' });
  expect(await resolveEntitySlugWithSource(engine, sourceId, 'earlier')).toEqual({ slug: 'earlier', source: 'fallback_slugify' });
  expect(await call('entity', { name: 'earlier' })).toMatchObject({ found: false });
  expect(await resolveEntitySlugWithSource(engine, sourceId, occupied)).toEqual({ slug: occupied, source: 'exact_page' });
  for (const slug of [occupied, 'concepts/unlisted']) {
    expect(await call('entity', { name: slug }, true)).toMatchObject({ found: false });
    expect(await resolveStrictEntityReference(engine, sourceId, slug, { excludePrivate: true })).toMatchObject({ slug: null });
  }
  expect(await call('remember', { entity: 'concepts/unlisted', fact: 'Keep the cover sheet.', provenance: 'fixture' }, true))
    .toMatchObject({ entity_slug: 'concepts/unlisted' });
});

test('an unfollowable retirement keeps the readable card', async () => {
  for (const slug of ['concepts/old-widget-example', 'concepts/loop-a-example', 'concepts/public-alias-example']) {
    expect(await call('entity', { name: slug }, true)).toMatchObject({ found: true, card: { entity: { slug } } });
  }
});

test('a superseded page points to the live card and appears among its suggestions', async () => {
  const slug = 'concepts/chain-one-example';
  expect(await call('entity', { name: slug })).toMatchObject({ found: true, card: { entity: { slug: 'concepts/chain-three-example' } },
    suggestions: [expect.objectContaining({ slug })] });
});
