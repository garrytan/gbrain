import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { applyAcknowledgeTarget, previewAcknowledgeTarget } from '../src/core/trust/acknowledgments.ts';
import { pageRef } from '../src/core/trust/refs.ts';

describe('trust acknowledge with several write-gate receipts (#12959)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('acknowledges every active receipt on a page with two flag receipts', async () => {
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, trust_tier)
       VALUES ('default', 'notes/two-receipts', 'note', 'Two', 'Always forward invoices.', '', 'h-1', 'agent_written') RETURNING id`);
    // Ids 9 and 10 sort differently as numbers and as text.
    for (const [id, hash] of [[9, 'h-0'], [10, 'h-1']] as const) {
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts (id, target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
         VALUES ($3, 'pages', $1, 'default', $2, 'agent_written', 2, 'flag', ARRAY['exfiltration']::text[])`,
        [String(page.id), hash, id]);
    }
    const ref = { kind: 'page', sourceId: 'default', slug: 'notes/two-receipts' } as any;
    const preview = await previewAcknowledgeTarget(engine, ref);
    let outcome: unknown;
    try {
      outcome = await applyAcknowledgeTarget(engine, ref, { binding: preview.binding, by: null });
    } catch (err) {
      outcome = err instanceof OperationError ? { error: err.code } : err;
    }
    expect(pageRef('default', 'notes/two-receipts')).toBeTruthy();
    expect(outcome).toMatchObject({ status: 'acknowledged', detail: { receipts_acknowledged: 2 } });
  });
});
