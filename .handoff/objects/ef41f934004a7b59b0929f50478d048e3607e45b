/**
 * B1 d-only cases whose setup and assertions use the actual 5.1d BrainEngine
 * contract. Cases needing a later setup member remain at their owning phase.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { GIT_HOLD_OP } from '../../src/core/engine-sql/persistence-journal.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const SOURCE = 'feedback-source';
const OTHER = 'other-source';
const page = (slug: string) => ({ type: 'note' as const, title: slug, compiled_truth: slug, timeline: '' });

async function seedFeedbackPage(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, SOURCE);
  const stored = await engine.putPage('notes/retrieval', page('retrieval'), { sourceId: SOURCE });
  return { id: Number(stored.id), slug: 'notes/retrieval' };
}

describe('B1 d-only BrainEngine cases available at 5.1d', () => {
  parityTest('retrieval events retain ranked pages and byte-sorted links through the typed event store', {
    methods: ['putPage', 'insertRetrievalEvents', 'readRetrievalEvent'],
  }, async (engine, backend) => {
    await createSource(engine, backend, SOURCE);
    for (const slug of ['a-z', 'a/z', 'ab']) await engine.putPage(slug, page(slug), { sourceId: SOURCE });
    await engine.insertRetrievalEvents([{ id: 'retrieval-1', client_id: 'local', op: 'query',
      pages: [{ source_id: SOURCE, slug: 'ab', content_hash: null, rank: 2, cited: false }, { source_id: SOURCE, slug: 'a-z', content_hash: null, rank: 1, cited: true }],
      links: [{ source_id: SOURCE, edge_key: 'ab|related|a-z', to_slug: 'a-z' }, { source_id: SOURCE, edge_key: 'a-z|related|a/z', to_slug: 'a/z' }] }]);
    const stored = await engine.readRetrievalEvent('retrieval-1');
    const out = { pages: stored?.pages.map(row => [row.slug, row.rank, row.cited]), links: stored?.links.map(row => [row.edge_key, row.to_slug]) };
    expect(out).toEqual({ pages: [['a-z', 1, true], ['ab', 2, false]], links: [['a-z|related|a/z', 'a/z'], ['ab|related|a-z', 'a-z']] });
    return out;
  });

  parityTest('retrieval ratings move a typed page weight once and the feedback status reports it', {
    methods: ['putPage', 'insertRetrievalEvents', 'applyRetrievalRatings', 'readFeedbackStatus'],
  }, async (engine, backend) => {
    const target = await seedFeedbackPage(engine, backend);
    await engine.insertRetrievalEvents([{ id: 'rating-1', client_id: 'local', op: 'query', links: [],
      pages: [{ source_id: SOURCE, slug: target.slug, content_hash: null, rank: 1, cited: false }] }]);
    const rating = { eventId: 'rating-1', clientId: 'local', signal: 'explicit' as const, alpha: 0.5,
      targets: [{ kind: 'page' as const, source_id: SOURCE, key: target.slug, rating: 5, content_hash: null }] };
    const first = await engine.applyRetrievalRatings(rating);
    const repeated = await engine.applyRetrievalRatings(rating);
    const status = await engine.readFeedbackStatus();
    const out = { first: first.map(row => ({ key: row.key, newly: row.newly_applied, after: Number(row.weight_after) })),
      repeated: repeated.map(row => ({ key: row.key, newly: row.newly_applied, after: Number(row.weight_after) })),
      status: { events: status.events, ratings: status.ratings_explicit, weights: status.weights_total, highest: status.highest.map(row => row.slug) } };
    expect(out).toEqual({ first: [{ key: target.slug, newly: true, after: 0.75 }], repeated: [{ key: target.slug, newly: false, after: 0.75 }],
      status: { events: 1, ratings: 1, weights: 1, highest: [target.slug] } });
    return out;
  });

  parityTest('the typed trust purge removes only matching page proposals, leaves another source, and is idempotent', {
    methods: ['putPage', 'insertTrustProposal', 'transaction', 'listTrustProposals', 'deletePurgedPageTrustProposals'],
  }, async (engine, backend) => {
    const target = await seedFeedbackPage(engine, backend);
    await createSource(engine, backend, OTHER);
    const other = await engine.putPage('notes/other-source', page('other source'), { sourceId: OTHER });
    await engine.insertTrustProposal({ action: 'lower_page', sourceId: SOURCE, target: { table: 'pages', id: target.id }, before: {}, proposer: 'parity' });
    await engine.insertTrustProposal({ action: 'lower_page', sourceId: OTHER, target: { table: 'pages', id: Number(other.id) }, before: {}, proposer: 'parity' });
    const noMatch = await engine.transaction(tx => tx.deletePurgedPageTrustProposals(SOURCE, Number(other.id), [], []));
    const removed = await engine.transaction(async tx => ({ first: await tx.deletePurgedPageTrustProposals(SOURCE, target.id, [], []), second: await tx.deletePurgedPageTrustProposals(SOURCE, target.id, [], []) }));
    const remaining = (await engine.listTrustProposals({ status: 'all' })).map(row => row.source_id).sort();
    const out = { noMatch, removed, remaining };
    expect(out).toEqual({ noMatch: 0, removed: { first: 1, second: 0 }, remaining: [OTHER] });
    return out;
  });

  parityTest('held-hit reads use typed checkpoint records, preserve fingerprint order, and count matching holds', {
    methods: ['putPage', 'readSourceMembership', 'writeOpCheckpointRecords', 'readHeldHitRows'],
  }, async (engine, backend) => {
    await createSource(engine, backend, SOURCE);
    const incarnation = (await engine.readSourceMembership(SOURCE))!.incarnation;
    const hit = await engine.putPage('notes/hit', page('Hit'), { sourceId: SOURCE });
    const meeting = await engine.putPage('notes/meeting', { ...page('Meeting'), type: 'meeting' }, { sourceId: SOURCE });
    const records = [
      { fingerprint: `${SOURCE}:${incarnation}:a-z`, record: { source_id: SOURCE, incarnation, path: 'a-z', page_id: Number(hit.id), held_at: 'a-z', code: 'invalid_frontmatter' } },
      { fingerprint: `${SOURCE}:${incarnation}:ab`, record: { source_id: SOURCE, incarnation, path: 'ab', page_id: Number(hit.id), held_at: 'ab', code: 'invalid_frontmatter' } },
      { fingerprint: `${SOURCE}:${incarnation}:meeting`, record: { source_id: SOURCE, incarnation, path: 'meeting', page_id: Number(meeting.id), held_at: 'meeting', code: 'invalid_frontmatter' } },
    ];
    await engine.writeOpCheckpointRecords(GIT_HOLD_OP, records);
    const rows = await engine.readHeldHitRows<{ path: string }>({ pageIds: [String(hit.id)], sourceIds: [SOURCE], types: ['meeting'], patterns: [] });
    const out = { paths: rows.flatMap(row => row.record === null ? [] : [row.record.path]), couldAffect: Number(rows.at(-1)?.could_affect) };
    expect(out).toEqual({ paths: ['a-z', 'ab'], couldAffect: 3 });
    return out;
  });
});


