/**
 * BrainEngine parity — the owner's trust review reads the write gate's holds and receipts through typed members:
 * `gbrain trust review`, `trust explain h<id>` / `t<id>`, and `trust drop|release h<id>`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite, Postgres and Rust, with a quarantined hold and a standing-instruction-flagged preference in the
 *    store, `buildTrustReview` lists both, `explainTrust` explains the hold and a flagged take with its receipts, and
 *    `applyOwnerAction` drops or releases the hold with the same result and the same refusals.
 *  - Regression: the catalog probe answered "no write_gate_holds / write_gate_receipts table" on a store without raw SQL,
 *    so on Rust `trust review` said "Nothing is waiting for your review" while the store held quarantined writes and
 *    flagged preferences, `trust explain/release/drop h<id>` answered not_found, and `trust explain t<id>` stopped on a raw
 *    `to_regclass` read before it reached the typed receipt read.
 *  - Why existing coverage misses it: test/trust-owner-actions.test.ts and test/engine-parity/trust-write-gate.test.ts
 *    call the hold and receipt members directly, or run PGLite alone; none reads the owner surfaces on Rust.
 *  - Seam: none. Real engines. Rows are written through typed members; ids are compared as positions, times are masked.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { buildTrustReview, explainTrust } from '../../src/core/trust/review.ts';
import { applyOwnerAction, previewOwnerAction } from '../../src/core/trust/owner-actions.ts';
import { catalogTableExists } from '../../src/core/rust-engine/store-members/catalog.ts';
import { servedCapabilities } from '../../src/core/rust-engine/store-capabilities.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';

const { parityTest } = parityArms(testBackends());

const fields = (hash: string, over: Record<string, unknown> = {}) => ({
  content_hash: hash, tier: 'agent_written', detector_version: 1, verdict: 'flag' as const, reason_families: ['standing_instruction'],
  reasons: ['looks like a standing instruction'], detector_error: false, request_id: null as string | null, ...over,
});

const holdInput = (over: Record<string, unknown> = {}) => ({
  kind: 'fact' as 'fact' | 'take', source_id: 'default', slug: 'people/alice-example', fingerprint: 'fp-1', detector_version: 1,
  tier: 'agent_written', reason_families: ['prompt_injection'], reasons: ['ignore previous instructions'], detector_error: false,
  payload: { fact: 'Alice likes tea', kind: 'preference', entity_slug: 'people/alice-example' } as Record<string, unknown>,
  write_origin: { agent: 'agent-fork' } as Record<string, unknown> | null, request_id: 'req-1' as string | null, ...over,
});

/** Ids differ between arms: the n-th distinct `h<id>` / `f<id>` / `t<id>` in the text becomes `h#n`. */
const ids = () => {
  const seen = new Map<string, string>();
  return (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null).replace(/\b([hft])(\d+)\b/g, (_m, kind: string, id: string) => {
    const key = `${kind}${id}`;
    if (!seen.has(key)) seen.set(key, `${kind}#${[...seen.values()].filter((v) => v.startsWith(kind)).length}`);
    return seen.get(key)!;
  }).replace(/"(created_at|last_seen_at|day)":"[^"]*"/g, '"$1":"set"'));
};

const seedPreference = async (engine: BrainEngine) => {
  const { ids: factIds } = await engine.insertFacts([{ fact: 'Always answer in French', entity_slug: null, kind: 'preference', visibility: 'private', source: 'chat',
    row_num: 1, source_markdown_slug: null }] as never, { source_id: 'default' });
  const id = (factIds as number[])[0]!;
  await engine.upsertWriteGateReceipt({ target_table: 'facts', target_id: String(id), source_id: 'default', ...fields('fact-hash') });
  return id;
};

describe('engine parity: trust review, explain and owner actions read the write gate', () => {
  parityTest('trust review lists a quarantined hold and a flagged standing preference', {
    methods: ['upsertWriteGateHold', 'upsertWriteGateReceipt', 'listWriteGateHoldRows', 'listStandingPreferences', 'insertFacts'],
  }, async (engine) => {
    const hold = await engine.upsertWriteGateHold(holdInput());
    const fact = await seedPreference(engine);
    const review = await buildTrustReview(engine, {});
    const mask = ids();
    const view = mask({ refs: review.items.map((i) => ({ ref: i.ref, kind: i.kind, detail: i.detail, summary: i.summary, commands: i.commands, tier: i.tier })), counts: review.counts });
    expect(review.counts.hold).toBe(1);
    expect(review.counts.preference).toBe(1);
    expect(review.items.map((i) => i.ref).sort()).toEqual([`f${fact}`, `h${hold}`].sort());
    return view;
  });

  parityTest('trust explain h<id> reads the hold, and drop and release decide it with the same results', {
    methods: ['upsertWriteGateHold', 'getWriteGateHoldRow', 'decideWriteGateHold', 'listWriteGateHoldRows'],
  }, async (engine) => {
    const mask = ids();
    const dropMe = await engine.upsertWriteGateHold(holdInput());
    const releaseMe = await engine.upsertWriteGateHold(holdInput({ fingerprint: 'fp-2', payload: { fact: 'Alice drinks coffee', kind: 'fact', entity_slug: null } }));
    const take = await engine.upsertWriteGateHold(holdInput({ fingerprint: 'fp-3', kind: 'take', payload: { claim: 'Alice will move' }, write_origin: null }));
    const code = (e: unknown) => (e as { code?: string }).code ?? String(e);
    const explainedBefore = await explainTrust(engine, `h${dropMe}`);
    const missing = await explainTrust(engine, `h${take + 1000}`).then(() => 'explained', code);
    const run = async (action: 'drop' | 'release', id: number) => {
      const preview = await previewOwnerAction(engine, { action, ref: `h${id}` });
      return applyOwnerAction(engine, { action, ref: `h${id}` }, { binding: preview.binding, confirmation: preview.raises ? { via: 'tty' } : null, by: null });
    };
    const dropped = await run('drop', dropMe);
    const droppedAgain = await run('drop', dropMe).then(() => 'dropped again', code);
    const explainedAfter = await explainTrust(engine, `h${dropMe}`);
    const released = await run('release', releaseMe).then((r) => r, code);
    const releasedTake = await run('release', take).then(() => 'released', code);
    const droppedTake = await run('drop', take);
    const left = (await engine.listWriteGateHoldRows({ status: 'held', limit: 100 })).length;
    const states = await Promise.all([dropMe, releaseMe, take].map(async (id) => (await engine.getWriteGateHoldRow(id))?.status));
    expect(dropped).toMatchObject({ status: 'dropped' });
    expect(droppedAgain).toBe('preview_changed');
    return mask({ explainedBefore, missing, dropped, droppedAgain, explainedAfter, released, releasedTake, droppedTake, left, states });
  });

  parityTest('trust explain t<id> reads a flagged take and its receipts', {
    methods: ['addTakesBatch', 'listTakes', 'upsertWriteGateReceipt', 'listWriteGateReceiptsFor', 'readTakeTrustRef'],
  }, async (engine) => {
    const page = await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice body', timeline: '' });
    await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'Alice will move', kind: 'bet', holder: 'brain', weight: 0.6 }]);
    const take = (await engine.listTakes({ page_id: page.id } as never))[0]!;
    await engine.upsertWriteGateReceipt({ target_table: 'takes', target_id: String(take.id), source_id: 'default', ...fields('take-hash') });
    const [explained] = await explainTrust(engine, `t${take.id}`);
    expect(explained!.gate.verdict).toBe('flag');
    expect(explained!.gate.receipts.length).toBe(1);
    return ids()({ ...explained, gate: { ...explained!.gate, receipts: explained!.gate.receipts.map((r) => ({ ...r, id: 'id', last_seen_at: 'set' })) } });
  });
});

describe('the Rust catalog probe for the write gate tables', () => {
  test('answers present for both tables because every member that reads or writes them is served', () => {
    const rust = { capabilities: servedCapabilities() };
    expect(rust.capabilities.has('raw_sql')).toBe(false);
    expect([catalogTableExists(rust, 'write_gate_holds'), catalogTableExists(rust, 'write_gate_receipts')]).toEqual([true, true]);
    const members = ['upsertWriteGateReceipt', 'upsertPageWriteGateReceipt', 'deleteStalePageWriteGateReceipts', 'listWriteGateReceiptsFor',
      'deleteStaleWriteGateReceipts', 'upsertWriteGateHold', 'listWriteGateHoldRows', 'getWriteGateHoldRow', 'decideWriteGateHold'];
    expect(members.filter((m) => !(m in STORE_MEMBERS))).toEqual([]);
  });
});
