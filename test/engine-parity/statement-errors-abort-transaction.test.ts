/**
 * BrainEngine parity — a statement the database refuses for its input fails the transaction, whichever member sent it
 * (round 24, B4; round 23 mu-127 covered addTimelineEntry and addTimelineEntriesBatch).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a member called on a transaction handle whose statement the database refuses for an input (a date that is not a
 *    date, an integer outside int4, a CHECK constraint) is a failed statement. A caller that catches the error finds the
 *    transaction aborted: a later write is refused (25P02) and the transaction ends without keeping what it wrote before
 *    or after. This holds for a store a member returned (`chronicleStore()`) as much as for the member itself.
 *  - Regression: the Rust engine kept a list of two member names (`addTimelineEntry`, `addTimelineEntriesBatch`) for this.
 *    Every other timeline write, the Chronicle store's methods and `listPages` refused their input and left the transaction
 *    open, so a caller that caught the error committed rows PGLite and Postgres roll back.
 *  - Why existing coverage misses it: timeline-date-aborts-transaction.test.ts covers the two names;
 *    integer-range-refusals.test.ts asserts each refusal outside a transaction.
 *  - Seam: typed members only (no executeRaw: D18). One case per member and input class so a failure names it.
 *  - Not asserted: `upsertEventProjection` with a bad date. Postgres sends the date through a JS `Date` first and fails
 *    with `Invalid Date` (no SQLSTATE; one input aborts the transaction and another does not), where PGLite raises 22007/22008;
 *    see the round 24 matrix. The reads Postgres sends on its read pool (`getTimeline`, `readNewestTimelineEntryId`) are
 *    left out as in mu-127.
 *
 * Each case runs one write before the refusal and one after it, in one transaction the callback catches. It reports how each
 * step ended (only whether it was refused, and whether the later write was refused as an aborted transaction: the refusal's
 * own message differs by engine) and which rows are stored afterwards.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../../src/core/chronicle/contract.ts';

const { parityTest } = parityArms(testBackends());

const SLUG = 'notes/statement-abort';
const BIG = 2147483648;
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
const entry = (date: string, summary: string) => ({ date, summary, source: 'test', detail: '' });
/** 'ok', 'aborted' (the transaction was already failed: SQLSTATE 25P02 on SQL), or 'refused'. */
async function step(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'ok'; } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return code === '25P02' || code === 'invalid_state' && String(message).startsWith('the transaction is aborted') ? 'aborted' : 'refused';
  }
}
const stored = async (engine: BrainEngine) => (await engine.getTimeline(SLUG)).map((row) => row.summary).sort();

interface Case { call: (tx: BrainEngine, ctx: { id: number; hash: string }) => Promise<unknown> }

const chronicleFinish = (failures: number) => ({ state: 'failed', reason: null, nextAttemptAt: null, unpriced: null, eventSlugs: null,
  eventHashes: null, attempt: 0, judgeInputHash: null, judgeWindowChars: null, judgeWindowHash: null, keepJudged: true, failures });
const removal = (id: number, date: string) => ({ id, date, source: 'test', summary: 'seed row', detail: '', removed: true });

const CASES: Record<string, Case> = {
  'deleteTimelineRows with a bad date': { call: (tx, c) => tx.deleteTimelineRows(c.id, [removal(1, 'not-a-date')]) },
  'deleteTimelineRows with a page id past int4': { call: tx => tx.deleteTimelineRows(BIG, []) },
  'removeTimelineRows with a bad date': { call: (tx, c) => tx.removeTimelineRows(c.id, [removal(1, 'not-a-date')]) },
  'removeTimelineRows with a page id past int4': { call: tx => tx.removeTimelineRows(BIG, []) },
  'removeTimelineRows with a row id past int4': { call: (tx, c) => tx.removeTimelineRows(c.id, [removal(BIG, '2026-02-01')]) },
  'updateTimelineDetails with a page id past int4': { call: tx => tx.updateTimelineDetails(BIG, []) },
  'updateTimelineDetails with a row id past int4': { call: (tx, c) => tx.updateTimelineDetails(c.id, [{ id: BIG, detail: 'a', next: 'b' }]) },
  'insertCanonicalTimelineRows with a bad date': { call: (tx, c) => tx.insertCanonicalTimelineRows(c.id, [{ date: 'not-a-date', source: 'test', summary: 'x', detail: '' }]) },
  'insertCanonicalTimelineRows with a page id past int4': { call: tx => tx.insertCanonicalTimelineRows(BIG, []) },
  'rewriteTimelineRow with a row id past int4': { call: (tx, c) => tx.rewriteTimelineRow(c.id, { id: BIG, source: 'test', summary: 'x', detail: '' }) },
  'chronicleStore().finish with a negative failure total (a CHECK violation)': {
    call: async (tx, c) => (await tx.chronicleStore()).finish(['default', c.id, c.hash, CHRONICLE_EXTRACTOR_VERSION], chronicleFinish(-1)) },
  'listPages with an updated_after that is not a timestamp': { call: tx => tx.listPages({ updated_after: 'oops' } as never) },
};

/** One case's body: a write, the refused statement, then a write that must find the transaction aborted. */
function abortCase(name: string): (engine: BrainEngine) => Promise<unknown> {
  const c = CASES[name];
  if (!c) throw new Error(`no statement-abort case named ${name}`);
  used.add(name);
  return async (engine) => {
    const page = await engine.putPage(SLUG, note('Statement abort'));
    const id = Number(page.id);
    const hash = String((await engine.getPage(SLUG))!.content_hash);
    await engine.addTimelineEntry(SLUG, entry('2026-02-01', 'seed row'));
    await engine.upsertChronicleRow({ sourceId: 'default', pageId: id, contentHash: hash, extractorVersion: CHRONICLE_EXTRACTOR_VERSION, slug: SLUG,
      state: 'pending', reason: null, trigger: 'auto', principalKind: null, principalId: null, requestId: null, noExtract: false, nextAttemptAt: null } as never);
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      seen.before = await step(() => tx.addTimelineEntry(SLUG, entry('2026-01-01', 'before the refusal')));
      seen.refusal = await step(() => c.call(tx, { id, hash }));
      seen.after = await step(() => tx.addTimelineEntry(SLUG, entry('2026-01-02', 'after the refusal')));
    }).catch(() => undefined);
    const out = { seen, stored: await stored(engine) };
    // The refusal fails the transaction: the write after it is refused as aborted and nothing the transaction wrote is kept.
    expect(out).toEqual({ seen: { before: 'ok', refusal: 'refused', after: 'aborted' }, stored: ['seed row'] });
    return out;
  };
}
const used = new Set<string>();

// One parityTest per case, each with its literal methods list (coverage.ts reads them from the source).
describe('engine parity: a statement refused for its input aborts its transaction', () => {
  parityTest('deleteTimelineRows with a bad date', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'deleteTimelineRows'] }, abortCase('deleteTimelineRows with a bad date'));
  parityTest('deleteTimelineRows with a page id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'deleteTimelineRows'] }, abortCase('deleteTimelineRows with a page id past int4'));
  parityTest('removeTimelineRows with a bad date', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'removeTimelineRows'] }, abortCase('removeTimelineRows with a bad date'));
  parityTest('removeTimelineRows with a page id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'removeTimelineRows'] }, abortCase('removeTimelineRows with a page id past int4'));
  parityTest('removeTimelineRows with a row id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'removeTimelineRows'] }, abortCase('removeTimelineRows with a row id past int4'));
  parityTest('updateTimelineDetails with a page id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'updateTimelineDetails'] }, abortCase('updateTimelineDetails with a page id past int4'));
  parityTest('updateTimelineDetails with a row id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'updateTimelineDetails'] }, abortCase('updateTimelineDetails with a row id past int4'));
  parityTest('insertCanonicalTimelineRows with a bad date', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'insertCanonicalTimelineRows'] }, abortCase('insertCanonicalTimelineRows with a bad date'));
  parityTest('insertCanonicalTimelineRows with a page id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'insertCanonicalTimelineRows'] }, abortCase('insertCanonicalTimelineRows with a page id past int4'));
  parityTest('rewriteTimelineRow with a row id past int4', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'rewriteTimelineRow'] }, abortCase('rewriteTimelineRow with a row id past int4'));
  parityTest('chronicleStore().finish with a negative failure total (a CHECK violation)', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'chronicleStore'] }, abortCase('chronicleStore().finish with a negative failure total (a CHECK violation)'));
  parityTest('listPages with an updated_after that is not a timestamp', { methods: ['transaction', 'putPage', 'getPage', 'addTimelineEntry', 'getTimeline', 'listPages'] }, abortCase('listPages with an updated_after that is not a timestamp'));
  const missing = Object.keys(CASES).filter((name) => !used.has(name));
  if (missing.length > 0) throw new Error(`statement-abort cases with no parityTest: ${missing.join(', ')}`);
});
