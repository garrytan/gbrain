/**
 * Part 7b area 74 group b, caller and adapter boundaries.
 *  - The conversation-labels apply runs its page-lock statements on the transaction engine (Addendum E), never on the root engine.
 *  - The Rust adapters reject a pre-aborted request before any native call, pass the native payload shapes the store reads, and
 *    refuse a label line the store cannot evaluate as literal labels.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { EPOCH_SEGMENT_MARKER } from '../src/core/repair/conversation-labels.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import * as adapters from '../src/core/rust-engine/store-members/part7b-74-b.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const SEGMENT = 'cli:extract-conversation-facts';
const PROSE = 'meetings/prose-notes';
const TX_MEMBERS = ['lockFactRows', 'expireFactWithNote', 'expirePageFactsBySource', 'readMaxFactRowNum'] as const;

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

/** An engine whose watched members log which handle ran them: `root` for the engine itself, `tx` for the engine a transaction hands out. */
function spied(target: BrainEngine, log: string[], label: 'root' | 'tx'): BrainEngine {
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) => (value as Function).call(t, (tx: BrainEngine) => fn(spied(tx, log, 'tx')), ...rest);
      if ((TX_MEMBERS as readonly unknown[]).includes(prop)) return (...args: unknown[]) => { log.push(`${label}:${String(prop)}`); return (value as Function).apply(t, args); };
      return (value as Function).bind(t);
    },
  });
}

async function json(target: BrainEngine, args: string[]) {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  try { await runRepairCommand(target, ['conversation-labels', ...args, '--json']); } finally { console.log = log; }
  return JSON.parse(lines.join('\n')) as { results: Array<{ apply_command: string; outcomes?: Record<string, number> }> };
}

test('conversation-labels apply locks, expires and numbers the outcome row on the transaction engine, not the root engine', async () => {
  await engine.putPage(PROSE, { type: 'meeting', title: 'Planning notes', compiled_truth: '**Date:** 2026-09-28\n**Attendees:** Alice Example, Bob Example\n\n## Notes\nWe went through hiring.' });
  const { ids } = await engine.insertFacts([
    { fact: 'Date said the review is on Monday', kind: 'fact', entity_slug: null, visibility: 'private', notability: 'medium', confidence: 1, source: SEGMENT, source_session: `${SEGMENT}:${PROSE}`,
      context: `from ${PROSE} ${EPOCH_SEGMENT_MARKER}T00:00:00Z..1970-01-01T00:00:00Z`, row_num: 1, source_markdown_slug: PROSE },
    { fact: 'EXTRACTION_COMPLETE', kind: 'fact', entity_slug: null, visibility: 'private', notability: 'low', confidence: 1, source: TERMINAL_AUDIT_SOURCE,
      row_num: 2, source_session: `${TERMINAL_AUDIT_SOURCE}:${PROSE}:page-old`, source_markdown_slug: PROSE },
  ] as never, { source_id: 'default' });
  const log: string[] = [];
  const watched = spied(engine, log, 'root');
  const preview = await json(watched, []);
  const hash = preview.results[0]!.apply_command.match(/--expect ([0-9a-f]+)/)![1]!;
  expect(log).toEqual([]);
  const applied = await json(watched, ['--apply', '--expect', hash, '--yes']);
  expect(applied.results[0]!.outcomes).toEqual({ retired: 1 });
  // Positive: every member reached, on the transaction handle. Control: none of them ran on the root engine.
  for (const member of TX_MEMBERS) expect(log, member).toContain(`tx:${member}`);
  expect(log.filter(entry => entry.startsWith('root:'))).toEqual([]);
  expect(ids).toHaveLength(2);
});

type Brain = Record<string, (...args: unknown[]) => Promise<unknown>>;
type Adapter = (brain: Brain, ...args: unknown[]) => Promise<unknown>;
const LABEL_LINE = '(^|\\n)\\*\\*(date|time)[[:space:]]*:\\*\\*';
const SOURCES = { segmentSource: SEGMENT, terminalSource: 'terminal', nonExtractableSource: 'outcome' };
const INVOCATIONS: Record<keyof typeof adapters, unknown[]> = {
  countLabelFacts: [['src'], 5, { ...SOURCES, contextLike: '%segment 1970-01-01%', labelLine: LABEL_LINE }],
  expireFactWithNote: ['src', 1, 'note'],
  expirePageFactsBySource: ['src', 'notes/a', ['one', 'two']],
  hasActiveAuditMarker: ['src', 'notes/a', ['one', 'two']],
  listLabelFactCandidates: [['src'], null, { ...SOURCES, labelLine: LABEL_LINE }],
  listSegmentedLabelPages: [['src'], SOURCES],
  listUnexpiredFactIds: [[1, 2]],
  readMaxFactRowNum: ['src', 'notes/a'],
  lockFactRows: ['src', [1, 2]],
  listProjectedFenceRows: ['src', 'notes/a', [1], ['claim']],
  listRedactedFactCandidates: [['src'], [1]],
  restoreRedactedFactTexts: ['src', [{ id: 1, from_text: 'a', to_text: 'b', visibility: 'world', entity_slug: null, source_markdown_slug: null, row_num: null }], 'marker'],
};
const recording = (calls: unknown[][]) => new Proxy({}, { get: (_t, member) => (...native: unknown[]) => { calls.push([member, native]); return Promise.resolve(member === 'countLabelFacts' ? 3 : []); } }) as never;

for (const [name, args] of Object.entries(INVOCATIONS) as Array<[keyof typeof adapters, unknown[]]>) {
  test(`${name} pre-abort dispatches no native store call`, async () => {
    const calls: unknown[][] = [];
    const controller = new AbortController();
    controller.abort(new Error('client went away'));
    const result = await withRequestSignal(controller.signal, async () => (adapters[name] as Adapter)(recording(calls), ...args)).then(() => null, error => error);
    expect((result as Error | null)?.name).toBe('AbortError');
    expect(calls).toEqual([]);
  });
}

test('the adapters hand the store the payload shapes it reads, and lockFactRows makes only the write-path round trip', async () => {
  const calls: unknown[][] = [];
  const brain = recording(calls);
  expect(await adapters.countLabelFacts(brain, ['src'], 2, { ...SOURCES, contextLike: '%segment 1970-01-01%', labelLine: LABEL_LINE })).toEqual({ count: 2, capped: true });
  await adapters.listLabelFactCandidates(brain, ['src'], 'notes/a', { ...SOURCES, labelLine: LABEL_LINE });
  await adapters.listSegmentedLabelPages(brain, ['src'], SOURCES);
  await adapters.hasActiveAuditMarker(brain, 'src', 'notes/a', ['one', 'two']);
  await adapters.lockFactRows(brain, 'src', [1, 2]);
  await adapters.expirePageFactsBySource(brain, 'src', 'notes/a', ['one']);
  expect(calls).toEqual([
    ['countLabelFacts', [{ sourceIds: ['src'], limit: 3, segmentSource: SEGMENT, contextContains: 'segment 1970-01-01', labels: ['date', 'time'], terminalSource: 'terminal', nonExtractableSource: 'outcome' }]],
    ['listLabelFactCandidates', [{ sourceIds: ['src'], slug: 'notes/a', segmentSource: SEGMENT, labels: ['date', 'time'], terminalSource: 'terminal', nonExtractableSource: 'outcome' }]],
    ['listSegmentedLabelPages', [{ sourceIds: ['src'], segmentSource: SEGMENT, terminalSource: 'terminal', nonExtractableSource: 'outcome' }]],
    ['hasActiveAuditMarker', [{ sourceId: 'src', slug: 'notes/a', sources: ['one', 'two'] }]],
    // lockFactRows reads and locks no row (the store's write transaction holds them); its one call is the write-path round trip that refuses a closed store or a read-only transaction as SELECT FOR UPDATE does.
    ['pingStoreWith', [['src'], true]],
    ['expirePageFactsBySource', [{ sourceId: 'src', slug: 'notes/a', sources: ['one'] }]],
  ]);
});

test('a label line or context pattern the store cannot read as literals, a non-integer id, and a bad cap refuse', async () => {
  const refuse = (run: () => Promise<unknown>) => run().then(() => null, error => (error as { code?: string }).code);
  const brain = recording([]);
  expect(await refuse(() => adapters.listLabelFactCandidates(brain, ['src'], null, { ...SOURCES, labelLine: '(^|\\n)\\*\\*(da.+)[[:space:]]*:\\*\\*' }))).toBe('engine_capability_missing');
  expect(await refuse(() => adapters.countLabelFacts(brain, ['src'], 1, { ...SOURCES, contextLike: '%a_b%', labelLine: LABEL_LINE }))).toBe('engine_capability_missing');
  expect(await refuse(() => adapters.countLabelFacts(brain, ['src'], -2, { ...SOURCES, contextLike: '%a%', labelLine: LABEL_LINE }))).toBe('engine_capability_missing');
  // A fact id binds as bigint, as on the SQL engines (test/engine-parity/part7b-74-b.test.ts pins the same answers on every arm):
  // a fraction fails the cast with Postgres's own code and message, and a number past 2^53 is the integer its digits spell
  // (2^53 + 1 is 9007199254740992 in JavaScript), which the store gets as that bigint.
  const failure = (run: () => Promise<unknown>) => run().then(() => null, error => ({ code: (error as { code?: string }).code, message: (error as Error).message }));
  expect(await failure(() => adapters.lockFactRows(brain, 'src', [1.5]))).toEqual({ code: '22P02', message: 'invalid input syntax for type bigint: "1.5"' });
  const calls: unknown[][] = [];
  expect(await adapters.listUnexpiredFactIds(recording(calls), [Number.MAX_SAFE_INTEGER + 2])).toEqual([]);
  expect(calls).toEqual([['listUnexpiredFactIds', [{ ids: [9007199254740992n] }]]]);
});

test('under a request signal every SQL member runs while it is live and refuses before its statement once it fires', async () => {
  for (const [name, args] of Object.entries(INVOCATIONS) as Array<[keyof typeof adapters, unknown[]]>) {
    const member = (engine as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!.bind(engine);
    const live = new AbortController();
    await withRequestSignal(live.signal, async () => { await member(...args); }); // reached: no refusal, no SQL error
    const fired = new AbortController();
    fired.abort(new Error('client went away'));
    const refused = await withRequestSignal(fired.signal, async () => member(...args)).then(() => null, error => error);
    expect((refused as Error | null)?.name, name).toBe('AbortError');
  }
});
