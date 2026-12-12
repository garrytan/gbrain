/**
 * BrainEngine parity — belief ledger writes (src/core/engine-sql/belief-ledger.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a page marked for re-derivation keeps its belief history out of readBeliefHistoryRows on every engine
 *    arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1), even when the ledger
 *    was filled through the typed writes (mintBeliefLifetime, insertBeliefEvents) and the event is private.
 *  - Regression: an engine that returns a marked page's private history events through the typed history read: a
 *    page awaiting re-derivation would leak its withdrawn history to any reader of the ledger.
 *  - Why existing coverage misses it: the history read was only compared on pages no one had marked.
 *  - Seam: none. Real engines, typed methods only (no executeRaw: D18).
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';

const { parityTest } = parityArms(testBackends());

const L1 = '00000000-0000-4000-8000-0000000000a1';
const PUB1 = '00000000-0000-4000-8000-0000000000b1';

function event(incarnation: string, key: string, ord: number, over: Partial<BeliefEventInsertRow> = {}): BeliefEventInsertRow {
  return {
    event_key: key, source_id: 'default', source_incarnation: incarnation, page_lifetime: L1, slug: 'notes/a', subject_kind: 'fact',
    subject_key: `fact:${ord}`, event_type: 'fact.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB1, ord, source_time: '2026-03-01T10:00:00.000Z', valid_from: null, valid_until: null,
    value: JSON.stringify({ claim: `claim ${ord}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ kind: 'test' }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

describe('engine parity: belief ledger writes', () => {
  parityTest(
    'readBeliefHistoryRows hides a marked page history through typed ledger writes',
    { methods: ['putPage', 'readLedgerSource', 'mintBeliefLifetime', 'insertBeliefEvents', 'markNeedsRederive', 'readBeliefHistoryRows'] },
    async (engine) => {
      const sourceId = 'default';
      const slug = 'notes/private-history';
      const page = await engine.putPage(slug, {
        type: 'note', title: 'Private history', compiled_truth: 'private history canary', timeline: '',
      });
      const incarnation = (await engine.readLedgerSource(sourceId))!.incarnation;
      const lifetime = '00000000-0000-4000-8000-0000000000d1';
      await engine.mintBeliefLifetime({ lifetime, sourceId, incarnation, slug, pageId: page.id });
      await engine.insertBeliefEvents([event(incarnation, 'a0b1c2d3', 0, {
        page_lifetime: lifetime, slug, subject_kind: 'page', subject_key: '["page"]', event_type: 'page.published',
        visibility: 'private', value: JSON.stringify({ deleted: false }), claim_fp: null,
      })]);
      await engine.markNeedsRederive('pages', [String(page.id)], sourceId, null, 'input_purged', []);
      const rows = await engine.readBeliefHistoryRows({ sourceId, slug, subjectKey: null, afterId: 0, limit: 100,
        recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false });
      expect(rows).toEqual([]);
      return rows;
    },
  );
});
