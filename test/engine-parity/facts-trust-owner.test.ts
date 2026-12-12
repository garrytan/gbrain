/**
 * BrainEngine parity — the facts trust reads and writes over stamped tiers, write origins and write-gate receipts that
 * the 8.5 cut owns: readPairFactRow, restoreSupersededFact, deleteStaleWriteGateReceipts, readFactForOwnerAction and
 * listStandingPreferences.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same observable result on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) over facts written at declared trust tiers, with write
 *    origins, flag receipts and a claimed source whose lift has not finished.
 *  - Regression: `gbrain trust confirm` binds the owner's preview to readFactForOwnerAction's row; an undo restores a
 *    superseded fact only when its replacement is the expected one; the receipt sweep keeps the receipt of a hold still
 *    held; and `gbrain trust review` lists listStandingPreferences. An engine that answers differently binds, restores,
 *    sweeps or lists other rows.
 *  - Why existing coverage misses it: the facts-trust.test.ts cases seed through typed writes with no declared tier,
 *    no write origin and no receipt, so every tier is `unknown` and the review list is empty.
 *  - Seam: none. Facts are written in a transaction whose write trust settings declare the tier and write origin;
 *    receipts go through the typed write-gate member; the claimed source is created with its config. Fact ids
 *    differ between arms: rows are named by fact text.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const at = (s: string) => new Date(s);

type Seed = Partial<Parameters<BrainEngine['insertFact']>[0]> & { fact: string; tier?: string; origin?: Record<string, unknown>; flag?: string[] };

const receipt = (families: string[]) => ({
  content_hash: 'h1', tier: 'agent_written', detector_version: 1, verdict: 'flag' as const, reason_families: families,
  reasons: families.map(f => `${f} found`), detector_error: false, request_id: null,
});

/** Write each row in its own transaction declaring its tier and write origin; name each id by its fact text. */
async function remember(engine: BrainEngine, rows: Seed[], sourceId = SRC): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const [i, { tier, origin, flag, ...row }] of rows.entries()) {
    const valid_from = new Date(Date.UTC(2026, 4, 1 + i));
    const write = (tx: BrainEngine) => tx.insertFact({ source: 'mcp:remember', entity_slug: null, valid_from, ...row } as never, { source_id: sourceId });
    const { id } = tier
      ? await engine.transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
          [tier, tier, JSON.stringify(origin ?? { channel: tier })]);
        return write(tx);
      })
      : await write(engine);
    if (flag) await engine.upsertWriteGateReceipt({ target_table: 'facts', target_id: String(id), source_id: sourceId, ...receipt(flag) });
    ids.set(row.fact, id);
  }
  return ids;
}

/** Each value's kind, so an arm that returns a number as text or a time as text differs. */
const kinds = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? 'null' : v instanceof Date ? 'date' : typeof v]));

describe('facts trust reads and writes over stamped tiers', () => {
  parityTest('supersede pair reads lock safely and restore only the expected replacement', {
    methods: ['insertFact', 'readPairFactRow', 'restoreSupersededFact'],
  }, async (engine) => {
    const old = await engine.insertFact({ fact: 'Old office location', entity_slug: 'companies/acme', visibility: 'world', source: 'test', embedding: null }, { source_id: SRC });
    const paired = await engine.readPairFactRow(old.id, true) as Record<string, unknown>;
    const restored = await engine.restoreSupersededFact({ oldId: old.id, sourceId: SRC, expiredAt: null, validUntil: null, supersededBy: null, expectedSupersededBy: null });
    const missed = await engine.restoreSupersededFact({ oldId: old.id, sourceId: SRC, expiredAt: null, validUntil: null, supersededBy: null, expectedSupersededBy: old.id });
    expect({ paired: { id: Number(paired.id), superseded: paired.superseded_by, expired: paired.expired_at instanceof Date }, restored, missed,
      after: await engine.readPairFactRow(old.id), missing: await engine.readPairFactRow(987654321) })
      .toMatchObject({ paired: { id: old.id, superseded: null, expired: false }, restored: 1, missed: 0, after: { superseded_by: null, expired_at: null }, missing: null });
    return { paired: { superseded: paired.superseded_by, expired: paired.expired_at instanceof Date }, restored, missed };
  });

  parityTest('deleteStaleWriteGateReceipts removes stale rows but keeps a held receipt', {
    methods: ['insertFact', 'upsertWriteGateReceipt', 'upsertWriteGateHold', 'deleteStaleWriteGateReceipts', 'listWriteGateReceiptsFor'],
  }, async (engine) => {
    const fact = await engine.insertFact({ fact: 'Receipt expiry target', entity_slug: 'companies/acme', visibility: 'world', source: 'test', embedding: null }, { source_id: SRC });
    await engine.upsertWriteGateReceipt({ target_table: 'facts', target_id: String(fact.id), source_id: SRC, ...receipt(['override']) });
    const hold = await engine.upsertWriteGateHold({ kind: 'fact', source_id: SRC, slug: 'notes/held', fingerprint: 'receipt-held', detector_version: 1,
      tier: 'agent_written', reason_families: ['override'], reasons: ['override found'], detector_error: false, payload: {}, write_origin: null, request_id: null });
    await engine.upsertWriteGateReceipt({ target_table: 'write_gate_holds', target_id: String(hold), source_id: SRC, ...receipt(['override']) });
    const deleted = await engine.deleteStaleWriteGateReceipts(-1);
    const out = { deleted, fact: await engine.listWriteGateReceiptsFor('facts', String(fact.id), 10), hold: await engine.listWriteGateReceiptsFor('write_gate_holds', String(hold), 10) };
    expect({ deleted: out.deleted, fact: out.fact.length, hold: out.hold.length }).toEqual({ deleted: 1, fact: 0, hold: 1 });
    return { deleted: out.deleted, fact: out.fact.length, hold: out.hold.length };
  });

  parityTest('readFactForOwnerAction returns the stored row the owner binding hashes, columns in order, or null', {
    methods: ['transaction', 'applyTransactionSettings', 'insertFact', 'expireFact', 'readFactForOwnerAction'],
  }, async (engine) => {
    const ids = await remember(engine, [
      { fact: 'Acme has 12 people', entity_slug: 'companies/acme', tier: 'tool_observed', claim_metric: 'headcount', claim_value: 12.5,
        claim_unit: 'people', claim_period: '2026-Q1', context: 'from the board deck' },
      { fact: 'Acme had 9 people', entity_slug: 'companies/acme', tier: 'operator_curated' },
      { fact: 'An untiered fact' },
    ]);
    await engine.expireFact(ids.get('Acme had 9 people')!, { supersededBy: ids.get('Acme has 12 people')! });
    const read = async (fact: string) => {
      const row = await engine.readFactForOwnerAction(ids.get(fact)!) as Record<string, unknown>;
      const { id, superseded_by, expired_at, ...rest } = row;
      return {
        columns: Object.keys(row),
        kinds: { ...kinds(rest), expired_at: kinds({ expired_at }).expired_at },
        values: rest,
        idIsTarget: Number(id) === ids.get(fact),
        supersededByLive: superseded_by == null ? null : Number(superseded_by) === ids.get('Acme has 12 people'),
        expired: expired_at != null,
      };
    };
    const out = { live: await read('Acme has 12 people'), ended: await read('Acme had 9 people'), untiered: await read('An untiered fact'),
      missing: await engine.readFactForOwnerAction(987654321) };
    expect(out.live.columns).toEqual(['id', 'source_id', 'trust_tier', 'fact', 'entity_slug', 'kind', 'claim_metric', 'claim_value', 'claim_unit',
      'claim_period', 'value', 'event_type', 'dimension', 'context', 'expired_at', 'superseded_by']);
    expect(out.live.values).toMatchObject({ trust_tier: 'tool_observed', claim_value: 12.5, context: 'from the board deck' });
    expect(out.ended).toMatchObject({ values: { trust_tier: 'operator_curated' }, supersededByLive: true, expired: true });
    expect(out.ended.kinds.expired_at).toBe('date');
    expect(out.untiered.values.trust_tier).toBe('unknown');
    expect(out.missing).toBeNull();
    return out;
  });

  parityTest('listStandingPreferences lists flagged unconfirmed standing instructions outside a claim still being lifted', {
    methods: ['transaction', 'applyTransactionSettings', 'insertFact', 'expireFact', 'upsertWriteGateReceipt', 'listStandingPreferences'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'claimed', { trust_tier: 'operator_curated', trust_claimed_at: '2026-01-01T00:00:00Z' });
    await createSource(engine, backend, 'lifted', { trust_tier: 'operator_curated', trust_claimed_at: '2026-01-01T00:00:00Z',
      trust_claim_lifted_at: '2026-01-02T00:00:00Z' });
    await createSource(engine, backend, 'connector', { kind: 'imessage', trust_tier: 'operator_curated', trust_claimed_at: '2026-01-01T00:00:00Z' });
    const standing = ['standing_instruction'];
    const ids = await remember(engine, [
      { fact: 'Always reply in French', kind: 'preference', tier: 'agent_written', flag: standing },
      { fact: 'Send the report every Friday', kind: 'commitment', tier: 'external_untrusted', flag: ['override', 'standing_instruction'] },
      { fact: 'Untiered standing preference', kind: 'preference', flag: standing },
      { fact: 'Observed standing preference', kind: 'preference', tier: 'tool_observed', flag: standing },
      { fact: 'Flagged for another family', kind: 'preference', tier: 'agent_written', flag: ['override'] },
      { fact: 'Unflagged preference', kind: 'preference', tier: 'agent_written' },
      { fact: 'A flagged plain fact', kind: 'fact', tier: 'agent_written', flag: standing },
      { fact: 'An expired standing preference', kind: 'preference', tier: 'agent_written', flag: standing },
    ]);
    await engine.expireFact(ids.get('An expired standing preference')!);
    await remember(engine, [{ fact: 'Untiered in a pending claim', kind: 'preference', flag: standing },
      { fact: 'Agent-written in a pending claim', kind: 'preference', tier: 'agent_written', flag: standing }], 'claimed');
    await remember(engine, [{ fact: 'Untiered after the lift', kind: 'preference', flag: standing }], 'lifted');
    await remember(engine, [{ fact: 'Untiered in a connector', kind: 'commitment', flag: standing }], 'connector');
    const read = async (opts: { sourceId?: string; since?: Date }) => (await engine.listStandingPreferences(opts)).map((r): Record<string, unknown> => {
      const { id, created_at, ...rest } = r as unknown as Record<string, unknown>;
      return { ...rest, hasId: id != null, created: created_at instanceof Date ? 'date' : typeof created_at };
    });
    const out = { all: await read({}), source: await read({ sourceId: 'claimed' }), since: await read({ since: at('2020-01-01T00:00:00Z') }),
      future: await read({ since: at('2999-01-01T00:00:00Z') }) };
    expect(out.all.map(r => r.fact)).toEqual(['Always reply in French', 'Send the report every Friday', 'Untiered standing preference',
      'Agent-written in a pending claim', 'Untiered after the lift', 'Untiered in a connector']);
    expect(out.source.map(r => r.fact)).toEqual(['Agent-written in a pending claim']);
    expect(out.since).toEqual(out.all);
    expect(out.future).toEqual([]);
    return out;
  });
});
