/**
 * C1 carry parity: the page embedding ledger read (readPageEmbeddingBudget, engine-sql/page-embedding-budget.ts), on
 * every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readPageEmbeddingBudget answers a page's hold marker (frontmatter call_import or transcript_archive
 *    embedding_hold) and its ledger row: state, reason, signature, spent and reserved amounts, cap, unpriced calls and
 *    whether a reservation window is open. A page with no ledger row answers its marker and nulls; a missing page answers
 *    all nulls. A spent or reserved amount that is not finite (Infinity, NaN) comes back as that number, as PGLite's
 *    DOUBLE PRECISION keeps it.
 *  - Regression: the Rust engine mapped the read as held (members/content.ts) with no store member, so every caller on a
 *    Rust brain (the paid embedding path, page-embedding-budget.ts) stopped with `engine_capability_missing`, though the
 *    addon already answers it (napi page_embedding_budget.rs).
 *  - Why existing coverage misses it: c1-carry-embedding-held, incremental-sync and size-states read the ledger through
 *    the Rust store handle (`storeFor(...).brain`), not the engine member.
 *  - Seam: the ledger writes (reservePageEmbedding, settlePageEmbeddingReservation) are still held on Rust, so on the
 *    Rust arm the fixture writes them through the store handle, with the amounts the addon carries by name.
 *    The read under test is always the engine member.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { PageEmbeddingReserveInput } from '../../src/core/engine-sql/page-embedding-budget.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

type Settle = { window: string | null; reservedUsd: number; bookedUsd: number; unpricedCalls: number };
type LedgerWrites = {
  reservePageEmbedding(pageId: number, input: PageEmbeddingReserveInput): Promise<{ kind: string; window?: string | null }>;
  settlePageEmbeddingReservation(pageId: number, settle: Settle): Promise<void>;
};

/** The ledger writes: the engine's on the SQL arms, the store handle's on Rust (the engine members are held there). */
async function ledger(engine: BrainEngine, backend: string): Promise<LedgerWrites> {
  if (backend !== 'rust') return engine as unknown as LedgerWrites;
  const brain = (await (engine as RustEngine).storeFor('holdPageEmbedding')).brain as unknown as LedgerWrites;
  const exact = (value: number): number => (Number.isFinite(value) ? value : String(value)) as unknown as number;
  return {
    reservePageEmbedding: (pageId, input) => brain.reservePageEmbedding(pageId, input),
    settlePageEmbeddingReservation: (pageId, s) => brain.settlePageEmbeddingReservation(pageId,
      { window: s.window, reservedUsd: exact(s.reservedUsd), bookedUsd: exact(s.bookedUsd), unpricedCalls: s.unpricedCalls }),
  };
}

const NOTE = { type: 'note', title: 'Budget', compiled_truth: 'Body.', timeline: '' } as const;
async function page(engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}): Promise<number> {
  await engine.putPage(slug, { ...NOTE, frontmatter });
  return Number((await engine.getPage(slug))!.id);
}

/** The row with the window as open or not (its value is a clock reading) and each amount as text (JSON has no Infinity);
 * an amount that is not a number is marked, so a name the addon sent is never read as the number. */
async function read(engine: BrainEngine, pageId: number) {
  const row = await engine.readPageEmbeddingBudget(pageId);
  const text = (v: unknown) => (v === null ? null : typeof v === 'number' ? String(v) : `not a number: ${JSON.stringify(v)}`);
  return { ...row, spent_usd: text(row.spent_usd), reserved_usd: text(row.reserved_usd), cap_usd: text(row.cap_usd),
    reservation_window: row.reservation_window === null ? null : 'open' };
}

const GRANT: PageEmbeddingReserveInput = { approved: true, approvedCapUsd: 10, configuredCapUsd: 10, signature: 'sig-a',
  chunks: [{ chunkIndex: 0, costUsd: 1.25 }], junk: { reason: null } };
const NULLS = { marker: null, state: null, reason: null, embedding_signature: null, spent_usd: null, reserved_usd: null,
  cap_usd: null, unpriced_calls: null, reservation_window: null };

describe('C1 carry: the page embedding ledger read', () => {
  parityTest(
    'readPageEmbeddingBudget answers nulls for a missing page and the hold marker alone for a page with no ledger row',
    { methods: ['putPage', 'readPageEmbeddingBudget'] },
    async (engine) => {
      const plain = await page(engine, 'notes/budget-plain');
      const marked = await page(engine, 'notes/budget-marked', { call_import: { embedding_hold: 'awaiting_approval' } });
      const archived = await page(engine, 'notes/budget-archived', { transcript_archive: { embedding_hold: 'archive_backfill' } });
      const rows = { missing: await read(engine, 999_999), plain: await read(engine, plain),
        marked: await read(engine, marked), archived: await read(engine, archived) };
      expect(rows).toEqual({ missing: NULLS, plain: NULLS, marked: { ...NULLS, marker: 'awaiting_approval' },
        archived: { ...NULLS, marker: 'archive_backfill' } });
      return rows;
    },
  );

  parityTest(
    'readPageEmbeddingBudget answers a held row, then the grant it opens, then the settled spend',
    { methods: ['putPage', 'holdPageEmbedding', 'readPageEmbeddingBudget'] },
    async (engine, backend) => {
      const writes = await ledger(engine, backend);
      const id = await page(engine, 'notes/budget-held');
      await engine.holdPageEmbedding(id, 'call_import');
      const held = await read(engine, id);
      const grant = await writes.reservePageEmbedding(id, GRANT);
      const granted = await read(engine, id);
      await writes.settlePageEmbeddingReservation(id, { window: grant.window ?? null, reservedUsd: 1.25, bookedUsd: 0.75, unpricedCalls: 2 });
      const settled = await read(engine, id);
      expect(grant.kind).toBe('grant');
      expect({ held: [held.state, held.reason], granted: [granted.reserved_usd, granted.cap_usd, granted.reservation_window],
        settled: [settled.spent_usd, settled.reserved_usd, settled.unpriced_calls] })
        .toEqual({ held: ['held', 'call_import'], granted: ['1.25', '10', 'open'], settled: ['0.75', '0', 2] });
      return { held, granted, settled };
    },
  );

  parityTest(
    'readPageEmbeddingBudget keeps spent and reserved amounts that are not finite',
    { methods: ['putPage', 'readPageEmbeddingBudget'] },
    async (engine, backend) => {
      const writes = await ledger(engine, backend);
      const id = await page(engine, 'notes/budget-infinite');
      const grant = await writes.reservePageEmbedding(id, GRANT);
      // A NaN release leaves the reservation NaN (NaN is never at or below the epsilon) and an Infinity booking spends Infinity.
      await writes.settlePageEmbeddingReservation(id, { window: grant.window ?? null, reservedUsd: NaN, bookedUsd: Infinity, unpricedCalls: 0 });
      const row = await read(engine, id);
      expect([row.spent_usd, row.reserved_usd, row.reservation_window]).toEqual(['Infinity', 'NaN', 'open']);
      return row;
    },
  );
});

// The read must be served by the Rust store: a typed refusal fails here and in the cases.
test('the Rust arm compares every ledger read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-embedding-budget.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
