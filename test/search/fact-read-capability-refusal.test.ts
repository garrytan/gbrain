/**
 * An engine that refuses a read (`engine_capability_missing`, as the Rust engine does for a read it does not model)
 * must stop the facts search that needs the read. The two fail-open catches that used to swallow it
 * (`applyFactSourcePages`, and the entity lookup inside `slotWindows`) returned the unfiltered results or a
 * one-slug expansion, so a search on that engine looked healthy and was wrong. Any other error still falls open.
 */
import { describe, expect, test } from 'bun:test';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { applyFactSourcePages } from '../../src/core/search/facts-arm.ts';
import { slotWindows } from '../../src/core/search/slot-history.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';

/** An engine whose every member rejects with `error()`. */
const failingEngine = (error: () => Error): BrainEngine => new Proxy({} as object, {
  get: (_t, prop) => (prop === 'then' ? undefined : () => Promise.reject(error())),
}) as BrainEngine;

/** An engine whose `member` rejects with `error()` and whose every other read answers empty. */
const failingMember = (member: string, error: () => Error): BrainEngine => new Proxy({} as object, {
  get: (_t, prop) => (prop === 'then' ? undefined : () => (prop === member ? Promise.reject(error()) : Promise.resolve([]))),
}) as BrainEngine;

const refusal = () => capabilityMissing('facts', 'someRead');
const plain = () => new Error('transient read failure');

const results = [{ page_id: 1, slug: 'notes/a', title: 'A', type: 'note', source_id: 'default', chunk_text: 'x', chunk_index: 0, chunk_id: 1, chunk_source: 'compiled_truth', score: 1, stale: false }] as unknown as SearchResult[];

describe('applyFactSourcePages', () => {
  test('a refused engine capability rejects with the refusal', async () => {
    await expect(applyFactSourcePages(failingEngine(refusal), 'where does acme sit', results, { remote: false }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
  });
  test('any other read error still returns the results unchanged', async () => {
    expect(await applyFactSourcePages(failingEngine(plain), 'where does acme sit', results, { remote: false })).toBe(results);
  });
});

describe('slotWindows entity lookup', () => {
  const fact = { id: 1, fact: 'acme is in berlin', kind: 'fact', entity_slug: 'acme', source_id: 'default', source: 'x', valid_from: null, valid_until: null,
    claim_metric: null, dimension: 'location', value: 'berlin', value_hash: 'h1', entity: true } as never;
  const scope = { worldOnly: false, sourceId: 'default' } as never;
  const readScope = { sourceId: 'default' } as never;
  test('a refused engine capability rejects with the refusal', async () => {
    await expect(slotWindows(failingMember('listReadablePageSlugs', refusal), scope, readScope, [fact], null))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });
  });
  test('any other lookup error falls back to the fact\'s own slug and the windows read goes on', async () => {
    expect((await slotWindows(failingMember('listReadablePageSlugs', plain), scope, readScope, [fact], null)).size).toBe(0);
  });
});
