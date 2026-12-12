/**
 * An integer bound to an int4 column is refused out of range, never read as "no such row".
 *
 * Protects: (1) a page or version id past the int4 range given to removeTimelineRows, updateTimelineDetails,
 * insertCanonicalTimelineRows or readTimelineVersionBody is refused SQLSTATE 22003 (`value "..." is out of range for
 * type integer`), as the SQL engines refuse the bind, instead of the Rust engine answering [] or null as if the id named
 * no row; (2) the Chronicle ledger's `finish` refuses a failure total below zero (23514, the
 * `chronicle_page_state_judge_input_failures_check` CHECK) and a total past int4 (22003, `integer out of range`), with the
 * row unchanged, instead of the Rust engine wrapping or storing it.
 * Regression it catches: `whole()` in gbrain-napi families/timeline_queries.rs letting a safe JS integer past int4 through;
 * the unchecked `r.judge_input_failures += f.failures` in gbrain-store chronicle_ledger/executor.rs.
 * Not covered elsewhere: test/rust-timeline-native-args.test.ts covers fractions and unsafe integers only.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../../src/core/chronicle/contract.ts';

const { parityTest } = parityArms(testBackends());

/** The Postgres error fields a caller reads, or 'ok': the code and the message. */
async function refusal(fn: () => Promise<unknown>): Promise<unknown> {
  try { await fn(); return 'ok'; } catch (error) {
    const e = error as { code?: unknown; message?: unknown };
    return { code: String(e.code), message: String(e.message) };
  }
}

const OUT_OF_RANGE = (value: number) => ({ code: '22003', message: `value "${value}" is out of range for type integer` });

describe('engine parity: an id past int4 is refused, not read as a missing row', () => {
  parityTest('removeTimelineRows, updateTimelineDetails, insertCanonicalTimelineRows and readTimelineVersionBody refuse an id past int4', {
    methods: ['putPage', 'removeTimelineRows', 'updateTimelineDetails', 'insertCanonicalTimelineRows', 'readTimelineVersionBody'],
  }, async (engine) => {
    const page = await engine.putPage('notes/range-probe', { type: 'note', title: 'range probe', compiled_truth: 'a body', timeline: '' } as never);
    const id = Number(page.id);
    const big = 2147483648;
    const out = {
      removeEmpty: await refusal(() => engine.removeTimelineRows(big, [])),
      removeNegative: await refusal(() => engine.removeTimelineRows(-2147483649, [])),
      update: await refusal(() => engine.updateTimelineDetails(big, [])),
      insert: await refusal(() => engine.insertCanonicalTimelineRows(big, [])),
      versionPage: await refusal(() => engine.readTimelineVersionBody(big, 1)),
      versionId: await refusal(() => engine.readTimelineVersionBody(id, big)),
      inRangeMissing: await engine.readTimelineVersionBody(id, 999_999),
      inRangeEmpty: await engine.removeTimelineRows(id, []),
    };
    expect(out).toEqual({
      removeEmpty: OUT_OF_RANGE(big), removeNegative: OUT_OF_RANGE(-2147483649), update: OUT_OF_RANGE(big), insert: OUT_OF_RANGE(big),
      versionPage: OUT_OF_RANGE(big), versionId: OUT_OF_RANGE(big), inRangeMissing: null, inRangeEmpty: [],
    });
    return out;
  });
});

async function chronicleKey(engine: BrainEngine, slug: string) {
  await engine.putPage(slug, { type: 'meeting', title: 'failures', compiled_truth: 'Alice and Bob met about the beta plan.', timeline: '' } as never);
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const key = { sourceId: 'default', pageId: Number(page.id), contentHash: String(page.content_hash), extractorVersion: CHRONICLE_EXTRACTOR_VERSION };
  await engine.upsertChronicleRow({ ...key, slug, state: 'pending', reason: null, trigger: 'auto', principalKind: null, principalId: null,
    requestId: null, noExtract: false, nextAttemptAt: null } as never);
  return { key, tuple: [key.sourceId, key.pageId, key.contentHash, key.extractorVersion] as [string, number, string, number] };
}

const finish = (attempt: number, failures: number) => ({ state: 'failed', reason: null, nextAttemptAt: null, unpriced: null, eventSlugs: null,
  eventHashes: null, attempt, judgeInputHash: null, judgeWindowChars: null, judgeWindowHash: null, keepJudged: true, failures });

describe('engine parity: the Chronicle failure total stays inside 0..int4', () => {
  parityTest('finish refuses a negative total and an overflow and leaves the row as it was', {
    methods: ['putPage', 'getPage', 'upsertChronicleRow', 'readChronicleRow', 'chronicleStore'],
  }, async (engine) => {
    const { key, tuple } = await chronicleKey(engine, 'meetings/failure-total');
    const store = await engine.chronicleStore();
    const read = async () => { const row = await engine.readChronicleRow(key); return { state: row?.state, failures: row?.judge_input_failures }; };
    const out: Record<string, unknown> = { start: await read() };
    out.negative = await refusal(() => store.finish(tuple, finish(0, -1)));
    out.afterNegative = await read();
    out.toMax = await refusal(() => store.finish(tuple, finish(0, 2147483647)));
    out.afterMax = await read();
    out.overflow = await refusal(() => store.finish(tuple, finish(0, 1)));
    out.afterOverflow = await read();
    // An attempt that no longer matches updates no row, so nothing is evaluated and nothing is refused.
    out.staleAttempt = await refusal(() => store.finish(tuple, finish(7, 1)));
    // Back below zero from the maximum is a plain sum.
    out.backDown = await refusal(() => store.finish(tuple, finish(0, -2147483647)));
    out.afterBackDown = await read();
    expect(out).toEqual({
      start: { state: 'pending', failures: 0 },
      negative: { code: '23514', message: 'new row for relation "chronicle_page_state" violates check constraint "chronicle_page_state_judge_input_failures_check"' },
      afterNegative: { state: 'pending', failures: 0 },
      toMax: 'ok', afterMax: { state: 'failed', failures: 2147483647 },
      overflow: { code: '22003', message: 'integer out of range' },
      afterOverflow: { state: 'failed', failures: 2147483647 },
      staleAttempt: 'ok',
      backDown: 'ok', afterBackDown: { state: 'failed', failures: 0 },
    });
    return out;
  });
});
