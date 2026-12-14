/**
 * The extract phase's stale-relationship sweep (sweepStaleRelationships, called by the cycle's extract phase) on all
 * three engines. It used to throw on Rust (SQL only), so the phase reported the sweep unavailable there; it now runs
 * through the typed members staleLinkRelationshipKeys, readLinkRelationshipEvidence and writeLinkRelationshipState, so
 * the phase detail is the same bytes on every arm.
 */
import { expect } from 'bun:test';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import { sweepStaleRelationships } from '../../src/core/link-relationships.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '',
  effective_date: new Date('2026-01-02T03:04:05.000Z'), effective_date_source: 'date' as const });
const view = (rows: Array<{ from_page_id: number; to_page_id: number; link_type: string }>) =>
  rows.map(r => `${r.from_page_id}>${r.to_page_id}:${r.link_type}`).sort();

async function seedRelationship(engine: BrainEngine, from: string, to: string) {
  const f = await engine.putPage(from, note(from));
  const t = await engine.putPage(to, note(to));
  const rows: LinkBatchInput[] = [{ from_slug: from, to_slug: to, link_type: 'works_at', context: 'sweep proof', link_source: 'markdown',
    origin_slug: from, origin_field: 'body', from_source_id: 'default', to_source_id: 'default', origin_source_id: 'default' }];
  expect(await engine.addLinksBatch(rows)).toBe(1);
  return { from_page_id: f.id, to_page_id: t.id, link_type: 'works_at' };
}

parityTest(
  'sweepStaleRelationships refreshes a relationship whose state was lost, reports the same details, and is idle after',
  { methods: ['addLinksBatch', 'staleLinkRelationshipKeys', 'writeLinkRelationshipState', 'readLinkRelationshipEvidence'] },
  async engine => {
    const key = await seedRelationship(engine, 'sweep/from', 'sweep/to');
    const converged = await engine.staleLinkRelationshipKeys(10);
    // Lose the state rows the way a raw writer or an older version would, so the evidence is newer than the state.
    await engine.writeLinkRelationshipState({ upserts: [], removals: [{ ...key, scope: 'all' }, { ...key, scope: 'world' }], changed: 0 });
    const staleBefore = await engine.staleLinkRelationshipKeys(10);
    const swept = await sweepStaleRelationships(engine);
    const staleAfter = await engine.staleLinkRelationshipKeys(10);
    const again = await sweepStaleRelationships(engine);
    expect(view(converged)).toEqual([]);
    expect(view(staleBefore)).toEqual(view([key]));
    expect(swept).toEqual({ relationships_swept: 1, relationships_changed: 2 });
    expect(view(staleAfter)).toEqual([]);
    expect(again).toEqual({});
    return { converged: view(converged), staleBefore: view(staleBefore), swept, staleAfter: view(staleAfter), again };
  },
);
