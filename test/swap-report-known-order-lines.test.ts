/**
 * The swap report names every list a Rust brain orders by bytes, and the one key order it prints differently
 * (rust/README.md "Named limits", docs/guides/engine-swap.md). These are the exact lines `gbrain engine shadow status`
 * and the saved swap report print (renderEvidenceStatus), so a changed or dropped name fails here.
 */
import { expect, test } from 'bun:test';
import { renderEvidenceStatus, type EvidenceStatus } from '../src/shadow/evidence.ts';

const BYTE_ORDER_LINE = '  Known Rust byte-order differences on non-C sources: scanUnfencedFactRows (entity_slug NULLS FIRST, id); '
  + 'resolveAliases (alias_norm, source_id, rank, slug); listPagesTitledIn (source_id, slug; LIMIT 50); listPoolUnbackedKeys (source_id, entity_slug; LIMIT); readHeldCoverageRows (source id); '
  + 'readHeldPageRows and readHeldHitRows (hold source id, incarnation, path; the first hold names a page).';
const KEY_ORDER_LINE = '  Known Rust key-order difference (same rows, other key order): timeline --json prints the fresh-brain column order; '
  + 'a SQL brain created before v121 lists event_page_id where its table puts it.';

const status: EvidenceStatus = {
  evidence: {
    epoch_id: 'epoch-a', epoch_started_at: '2026-11-24T00:00:00.000Z', readiness_days: 14, earliest_ready_at: '2026-12-08T00:00:00.000Z',
    min_successful_per_op: 100, rust_error_rule: 'rule', panics_label: 'panics', collation_order: {}, ops_lacking_samples: [], usage: {},
    recall_samples: 0, recall_unavailable: false, unexplained_rule: 'rule', ranking_differences: {}, privacy_checks_unsettled_7d: 0,
  },
};

test('the swap report names each byte-ordered list and the timeline key order, line by line', () => {
  const lines = renderEvidenceStatus(status);
  expect(lines.filter(l => l.startsWith('  Known Rust '))).toEqual([BYTE_ORDER_LINE, KEY_ORDER_LINE]);
});
