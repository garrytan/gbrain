/**
 * Shared cases for "a page written between the mention count and the status write" (red 34), run on PGLite
 * (test/mentions-coverage-count-gap.test.ts) and Postgres (test/e2e/mentions-coverage-count-gap.test.ts) with the
 * same bodies, so both engines are held to the same numbers.
 *
 * The gap is made by a hook on the count (`countPagesDueForMentionsAt`) and on `engine.executeRaw` (the status write),
 * so no case depends on how fast anything runs: the count's own statement time and the status write's time are fixed
 * literals the test chooses (the count reports the literal, and `now()` in the status write's SQL is swapped for
 * the other), and the late page is written in the hook right after the count returns, with `updated_at` set by SQL.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { MENTION_COUNT_MARGIN_SECONDS, runMentionPass } from '../../src/core/mentions/pass.ts';
import { readMentionCoverage } from '../../src/core/mentions/coverage.ts';
import { page, sweep } from './mention-brain.ts';

/** Microseconds since the epoch of `2026-01-01T00:00:00.000900Z`-shaped text. */
export const micros = (iso: string): bigint => BigInt(Date.parse(`${iso.slice(0, 19)}Z`)) * 1000n + BigInt(iso.slice(20, 26));
/** The text form (six fractional digits) of microseconds since the epoch. */
export const isoOf = (us: bigint): string => {
  const secs = us / 1_000_000n;
  const frac = (us % 1_000_000n).toString().padStart(6, '0');
  return `${new Date(Number(secs) * 1000).toISOString().slice(0, 19)}.${frac}Z`;
};

/** The count's own statement time in the gap cases: after every page the tests have really written. */
export const COUNT_AT = '2027-01-15T08:00:00.000900Z';

const isStatusWrite = (sql: string): boolean => sql.startsWith('INSERT INTO mention_index_status');
const literal = (iso: string): string => `'${iso}'::timestamptz`;
const withClock = (sql: string, iso: string): string => sql.replaceAll('now()', literal(iso));

interface GapHooks {
  /** Statement time of the count statement; unset leaves the real clock. */
  countAt?: string;
  /** Time of the status write; unset leaves the real clock. */
  writeAt?: string;
  beforeCount?: () => Promise<void>;
  /** Called with the count statement's own time (the microsecond text the pass saves `counted_at` from). */
  afterCount?: (countedAt: string) => Promise<void>;
}

/**
 * Hooks the pass's count and the status write; returns the restore function. On this branch the count is the typed
 * member `countPagesDueForMentionsAt` (its SQL runs on the engine's own executor, which `executeRaw` does not see),
 * so the hook wraps the member: the count runs for real between `beforeCount` and `afterCount`, and the statement
 * time it reports is the literal `countAt`. The status write still runs through `executeRaw`, where its `now()` is
 * swapped for `writeAt`. The recount write takes its `counted_at` from the count's own time, so it needs no clock swap.
 */
function hookGap(engine: BrainEngine, hooks: GapHooks): () => void {
  const original = engine.executeRaw;
  const originalCount = engine.countPagesDueForMentionsAt;
  const spy = spyOn(engine, 'executeRaw').mockImplementation((async function (this: BrainEngine, sql: string, ...rest: unknown[]) {
    const call = (text: string) => (original as (...a: unknown[]) => Promise<unknown>).call(this, text, ...rest);
    if (hooks.writeAt && isStatusWrite(sql)) return call(withClock(sql, hooks.writeAt));
    return call(sql);
  }) as never);
  const countSpy = spyOn(engine, 'countPagesDueForMentionsAt').mockImplementation((async function (this: BrainEngine, q: Parameters<BrainEngine['countPagesDueForMentionsAt']>[0]) {
    await hooks.beforeCount?.();
    const counted = await originalCount.call(this, q);
    const reported = hooks.countAt ? { ...counted, countedAt: hooks.countAt } : counted;
    await hooks.afterCount?.(reported.countedAt);
    return reported;
  }) as never);
  return () => { spy.mockRestore(); countSpy.mockRestore(); };
}

/** One scanned company and one scanned note: a complete index, so a count right after finds nothing due. */
async function scannedBrain(engine: BrainEngine): Promise<void> {
  await page(engine, 'companies/acme', 'company', 'Acme Example', 'A company.');
  await page(engine, 'notes/n1', 'note', 'n1', 'Met Acme Example today.');
  await sweep(engine);
}

/** A note written now (never scanned) whose `updated_at` is then set to `updatedAt`. */
async function lateNote(engine: BrainEngine, updatedAt: string): Promise<void> {
  await page(engine, 'notes/late', 'note', 'Late note', 'Acme Example came by.');
  await engine.executeRaw("UPDATE pages SET updated_at = $1::text::timestamptz WHERE slug = 'notes/late'", [updatedAt]);
}

const statusRow = async (engine: BrainEngine) => (await engine.executeRaw<{ state: string; pending: number; counted_at: string }>(
  `SELECT state, pending, to_char(counted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS counted_at FROM mention_index_status WHERE source_id = 'default'`))[0]!;

/** How a note whose write transaction began before the count and committed after it reaches the database. */
export interface LateWriter {
  /** Before the pass runs: a Postgres writer opens its transaction and writes the page, uncommitted. */
  open(): Promise<void>;
  /**
   * Right after the count statement returned: the page becomes visible, with `updated_at` this many seconds before
   * `countedAt`, the count statement's own time (so the case does not depend on how long the steps before it took).
   */
  commitAfterCount(backdateSeconds: number, countedAt: string): Promise<void>;
  /** After the pass, whether or not it reached the count: ends the write so no transaction is left open; rethrows its failure. */
  settle(): Promise<void>;
}

export type LateWriterFactory = (engine: BrainEngine) => LateWriter;

/** The late writer both engines can run: a committed write after the count, `updated_at` set back by SQL. */
export const backdatedWriter: LateWriterFactory = engine => ({
  open: async () => {},
  commitAfterCount: async (seconds, countedAt) => {
    await page(engine, 'notes/late', 'note', 'Late note', 'Acme Example came by.');
    await engine.executeRaw(BACKDATE_LATE_NOTE, [countedAt, seconds]);
  },
  settle: async () => {},
});

/** Sets the late note's `updated_at` to `$2` whole seconds before the count statement's time `$1`. */
export const BACKDATE_LATE_NOTE = "UPDATE pages SET updated_at = $1::text::timestamptz - ($2::int * interval '1 second') WHERE slug = 'notes/late'";

/**
 * The whole seconds a write transaction began before the count (the SQL takes `$2::int`): inside the margin, and
 * beyond it. Both are measured from the count statement's own time, so each keeps seconds of slack from the margin
 * however long the steps before the count took.
 */
export const LONG_TX_WITHIN_S = Math.floor(MENTION_COUNT_MARGIN_SECONDS / 2);
export const LONG_TX_BEYOND_S = MENTION_COUNT_MARGIN_SECONDS * 2;

/** The margin in microseconds, and what the status row saves as `counted_at` for a count taken at COUNT_AT. */
const MARGIN_US = BigInt(MENTION_COUNT_MARGIN_SECONDS) * 1_000_000n;
export const SAVED_COUNTED_AT = '2027-01-15T07:59:55.000900Z';

/** Registers the cases on `engine()`; `longWriter` is how the long-transaction cases write their page. */
export function defineCountGapCases(engine: () => BrainEngine, longWriter: LateWriterFactory): void {
  describe('a page written between the count and the status write', () => {
    const gaps: Array<[string, bigint]> = [['0.9 ms', 900n], ['1.5 ms', 1_500n], ['20 ms', 20_000n]];

    test.each(gaps)('the pass counts a page written inside a %s gap (reconcile loop)', async (_label, gapUs) => {
      const e = engine();
      await scannedBrain(e);
      const countUs = micros(COUNT_AT);
      const restore = hookGap(e, {
        countAt: COUNT_AT, writeAt: isoOf(countUs + gapUs),
        afterCount: () => lateNote(e, isoOf(countUs + gapUs / 2n)),
      });
      try { await runMentionPass(e); } finally { restore(); }
      expect(await readMentionCoverage(e, ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
    });

    test.each(gaps)('the recount by another binary counts a page written inside a %s gap', async (_label, gapUs) => {
      const e = engine();
      await scannedBrain(e);
      // The row was counted by another release: the next coverage read recounts and saves.
      await e.executeRaw("UPDATE mention_index_status SET policy_fingerprint = split_part(policy_fingerprint, ';', 1) || ';v0.0' WHERE source_id = 'default'");
      const countUs = micros(COUNT_AT);
      const restore = hookGap(e, {
        countAt: COUNT_AT, writeAt: isoOf(countUs + gapUs),
        afterCount: () => lateNote(e, isoOf(countUs + gapUs / 2n)),
      });
      try { await readMentionCoverage(e, ['default']); } finally { restore(); }
      expect(await readMentionCoverage(e, ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
    });
  });

  describe('the margin', () => {
    const countUs = micros(COUNT_AT);

    /** A pass whose count and status write run at COUNT_AT, with a late note whose `updated_at` is `offsetUs` from the saved `counted_at`. */
    async function lateNoteAtMargin(offsetUs: bigint): Promise<void> {
      const e = engine();
      await scannedBrain(e);
      const restore = hookGap(e, {
        countAt: COUNT_AT, writeAt: isoOf(countUs + 1_000n),
        afterCount: () => lateNote(e, isoOf(countUs - MARGIN_US + offsetUs)),
      });
      try { await runMentionPass(e); } finally { restore(); }
    }

    test('a page written exactly one margin before the count is counted (updated_at equals the saved counted_at)', async () => {
      await lateNoteAtMargin(0n);
      expect((await statusRow(engine())).counted_at).toBe(SAVED_COUNTED_AT);
      expect(await readMentionCoverage(engine(), ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
    });

    test('a page written one microsecond earlier than that is not added by coverage', async () => {
      await lateNoteAtMargin(-1n);
      expect(await readMentionCoverage(engine(), ['default'])).toMatchObject({ state: 'complete', pending_pages: 0 });
    });

    test.each(['pass', 'recount'] as const)('the edge double count (%s): a due page inside the margin is in the saved count and counted again, identically on every engine', async (how) => {
      const e = engine();
      await scannedBrain(e);
      if (how === 'recount') await e.executeRaw("UPDATE mention_index_status SET policy_fingerprint = split_part(policy_fingerprint, ';', 1) || ';v0.0' WHERE source_id = 'default'");
      const restore = hookGap(e, {
        countAt: COUNT_AT, writeAt: isoOf(countUs + 1_000n),
        // Written before the count, so the count holds it; its updated_at is half a margin before the count.
        beforeCount: () => lateNote(e, isoOf(countUs - MARGIN_US / 2n)),
      });
      try { if (how === 'pass') await runMentionPass(e); else await readMentionCoverage(e, ['default']); } finally { restore(); }
      expect(await statusRow(e)).toMatchObject({ state: 'pending', pending: 1, counted_at: SAVED_COUNTED_AT });
      expect(await readMentionCoverage(e, ['default'])).toMatchObject({ state: 'pending', pending_pages: 2 });
    });
  });

  describe('a page whose write transaction began before the count and committed after it', () => {
    /** Runs the pass with the late page committed right after its count; the clock is the real one, the backdate is from the count's time. */
    async function passWithLongWrite(seconds: number): Promise<void> {
      const e = engine();
      await scannedBrain(e);
      const writer = longWriter(e);
      await writer.open();
      const restore = hookGap(e, { afterCount: countedAt => writer.commitAfterCount(seconds, countedAt) });
      let passed = false;
      try {
        await runMentionPass(e);
        passed = true;
      } finally {
        restore();
        // A pass that failed before its count never committed the write: end it, and keep the pass's own error.
        await writer.settle().catch(err => { if (passed) throw err; });
      }
    }

    test('began well inside the margin: coverage counts it', async () => {
      await passWithLongWrite(LONG_TX_WITHIN_S);
      expect(await readMentionCoverage(engine(), ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
    });

    test('began beyond the margin: coverage misses it until a later pass, whose full count finds it and whose scan clears it', async () => {
      const e = engine();
      await passWithLongWrite(LONG_TX_BEYOND_S);
      expect(await readMentionCoverage(e, ['default'])).toMatchObject({ state: 'complete', pending_pages: 0 });
      // A later pass with no time left to scan still counts every due page, whatever its updated_at.
      await runMentionPass(e, { deadline: Date.now() - 1 });
      expect(await readMentionCoverage(e, ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
      // A later full pass scans it (due pages are chosen by their mention state, not by updated_at).
      await runMentionPass(e);
      expect(await readMentionCoverage(e, ['default'])).toMatchObject({ state: 'complete', pending_pages: 0 });
      expect((await statusRow(e)).pending).toBe(0);
    });
  });
}
