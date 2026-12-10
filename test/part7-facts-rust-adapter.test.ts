/**
 * The facts store adapters replace executeRaw callers. These are transport-boundary tests:
 * every exported adapter must reject a pre-aborted request before dispatching to N-API, and
 * positional N-API methods must not receive the object payload used by object-shaped methods.
 */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7-facts.ts';
import * as repairAdapters from '../src/core/rust-engine/store-members/repair-applies.ts';
import * as versionAdapters from '../src/core/rust-engine/store-members/versions.ts';
import * as takeAdapters from '../src/core/rust-engine/store-members/takes-reads.ts';
import * as withdrawalAdapters from '../src/core/rust-engine/store-members/trust-withdrawals.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

type Adapter = (brain: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) => Promise<unknown>;

const window = { occurrence_id: 1, window_ordinal: 2, window_text_sha: 'sha' };
const cells = { kind: 'fact', visibility: 'private', notability: 'medium', context: null, validFrom: null, setValidUntil: false, validUntil: null, expiredAt: null, source: 'test', confidence: 1, claimMetric: null, claimValue: null, claimUnit: null, claimPeriod: null };
const embedding = { sourceId: 'src', incarnation: 'inc', model: 'model', dims: 3, columnType: 'halfvec', expect: { model: 'model', dims: '3' }, rows: [{ id: '1', version: 'version', embedding: '[1,2,3]' }] };

/** One valid argument vector for every served adapter, deliberately without executeRaw. */
const INVOCATIONS: Record<keyof typeof adapters, unknown[]> = {
  clearConversationPageFacts: ['src', 'notes/a', { keys: ['1:2:sha'], keep: true, unanchored: false }],
  deleteConversationOutcomeRows: ['src', 'notes/a'],
  expireAndDetachFact: ['src', 1],
  expireFactInPlace: ['src', 1],
  expireFactsByIds: ['src', [1]],
  factsOrAliasesMayMatch: ['src', ['alice'], ['alice']],
  readStaleFactEmbeddingCensus: [{ ...embedding, afterId: '0', lastId: '0', limit: 0 }],
  listStaleFactEmbeddingBatch: [{ ...embedding, afterId: '0', lastId: '9', limit: 1 }],
  installFactEmbeddings: [embedding],
  linkConversationFact: ['src', { factId: 1, pageSlug: 'notes/a', fact: 'claim', entitySlug: 'people/a', context: 'relinked', from: null }],
  lockPageById: [1],
  maxConversationRowNum: ['src', 'notes/a'],
  moveConversationSourceWindows: ['src', 'notes/a', [{ from: '1:2:sha', to: window }]],
  narrowConversationExpiredCopies: ['src', 'notes/a', ['claim']],
  placeRelinkedFact: ['src', { action: 'link', factId: 1, slug: 'people/a', rowNum: 1, context: 'relinked' }],
  scanUnfencedFactRows: ['src'],
  setFactSupersededBy: ['src', 1, 2],
  stampConversationSourceWindows: [[{ id: 1, w: window }]],
  updateFenceFactCells: ['src', 1, cells],
  adoptFactIntoFence: ['src', '1', 1, 'people/a', 'claim'],
  clearFenceHoldRows: [{ sourceId: 'src', kind: 'facts', ownerKey: 'people/a' }],
  moveKeptFactRows: ['src', 'people/a', [2], [1]],
  setRowTrustTier: ['facts', 1, 'verified', '{"tier":"verified"}'],
  settleFactsReconcile: ['src', 'notes/a', 'complete', null],
  lockReconcileRevision: ['src', 'notes/a', null],
  selectFactsReconcileDrain: ['src', {}],
  expireFactsOfGonePages: [['src'], ['notes/a']],
  heldEntityPageDeleted: ['src', 'notes/a'],
  heldTargetPageLive: ['src', 'notes/a'],
  heldMoveDue: ['src'],
  lockAgentWritebackSetting: ['agent-writeback'],
  linkSupersededFact: [1, 2],
  expireFactsByWithdrawal: ['src', 'world', 'claim', 'people/a'],
  setPurgeEffectData: ['1', { slug: 'notes/a' }],
  lockApprovedFacts: ['src', [1]],
  expireApprovedFacts: ['src', [1]],
  replaceVersionChangeReasons: ['src', [{ id: 1, reason: 'leak' }], '[purged]'],
};

function aborted(): AbortSignal {
  const controller = new AbortController();
  controller.abort(new Error('client went away'));
  return controller.signal;
}

for (const [name, args] of Object.entries(INVOCATIONS) as Array<[keyof typeof adapters, unknown[]]>) {
  test(`${name} pre-abort dispatches no native store call`, async () => {
    const calls: unknown[][] = [];
    const brain = new Proxy({}, { get: (_target, member) => (...nativeArgs: unknown[]) => {
      calls.push([member, nativeArgs]);
      return Promise.resolve([]);
    } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const result = await withRequestSignal(aborted(), async () => (adapters[name] as Adapter)(brain, ...args)).then(() => null, error => error);
    expect((result as Error | null)?.name).toBe('AbortError');
    expect(calls).toEqual([]);
  });
}

test('facts adapters preserve object and positional N-API payload shapes', async () => {
  const calls: Array<{ member: string; args: unknown[] }> = [];
  const brain = new Proxy({}, { get: (_target, member) => (...nativeArgs: unknown[]) => {
    calls.push({ member: String(member), args: nativeArgs });
    return Promise.resolve([]);
  } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await (adapters.moveKeptFactRows as Adapter)(brain, ...INVOCATIONS.moveKeptFactRows);
  await (adapters.setRowTrustTier as Adapter)(brain, ...INVOCATIONS.setRowTrustTier);
  await (adapters.lockPageById as Adapter)(brain, ...INVOCATIONS.lockPageById);
  await (adapters.linkConversationFact as Adapter)(brain, ...INVOCATIONS.linkConversationFact);
  await (adapters.readStaleFactEmbeddingCensus as Adapter)(brain, ...INVOCATIONS.readStaleFactEmbeddingCensus);
  expect(calls).toEqual([
    { member: 'moveKeptFactRows', args: ['src', 'people/a', [2], [1]] },
    { member: 'setRowTrustTier', args: ['facts', 1, 'verified', '{"tier":"verified"}'] },
    { member: 'lockPageById', args: [1] },
    { member: 'linkConversationFact', args: ['src', { factId: 1, pageSlug: 'notes/a', fact: 'claim', entitySlug: 'people/a', context: 'relinked', from: null }] },
    { member: 'readStaleFactEmbeddingCensus', args: [{ ...embedding, afterId: '0', lastId: '0', limit: 0 }] },
  ]);
});

test('fact id members refuse a string id that is not plain decimal digits, before any native call', async () => {
  const calls: unknown[] = [];
  const brain = new Proxy({}, { get: (_target, member) => (...nativeArgs: unknown[]) => {
    calls.push([member, nativeArgs]);
    return Promise.resolve([]);
  } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const members: Array<[keyof typeof adapters, (id: string) => unknown[]]> = [
    ['expireAndDetachFact', id => ['src', id]],
    ['expireFactInPlace', id => ['src', id]],
    ['setFactSupersededBy', id => ['src', id, 2]],
    ['updateFenceFactCells', id => ['src', id, cells]],
  ];
  for (const [name, args] of members) {
    for (const id of ['1e2', ' 1', '0x10', '1.0', '', '01', '9007199254740993']) {
      const error = await Promise.resolve().then(() => (adapters[name] as Adapter)(brain, ...args(id))).then(() => null, e => e);
      expect({ name, id, code: (error as { code?: unknown } | null)?.code }).toEqual({ name, id, code: 'engine_capability_missing' });
    }
  }
  expect(calls).toEqual([]);
  await (adapters.expireAndDetachFact as Adapter)(brain, 'src', '100');
  expect(calls).toEqual([['expireAndDetachFact', [{ sourceId: 'src', id: 100 }]]]);
});

test('updateFenceFactCells sends only the permitted cells; extra properties cannot redirect the explicit fact or source', async () => {
  const calls: unknown[] = [];
  const brain = new Proxy({}, { get: (_target, member) => (...nativeArgs: unknown[]) => {
    calls.push([member, nativeArgs]);
    return Promise.resolve(null);
  } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  // A full fact row passed as the patch: structurally a FenceFactCells, but it carries other columns.
  const row = { ...cells, id: 999, sourceId: 'other-src', source_id: 'other-src', rowNum: 4, slug: 'people/b' };
  await (adapters.updateFenceFactCells as Adapter)(brain, 'src', 1, row);
  expect(calls).toEqual([['updateFenceFactCells', [{ sourceId: 'src', id: 1, ...cells }]]]);
});

// The five repair writes the gbrain repair applies close: a repair cancelled while it waited for the writer must
// change no fact, as the SQL arms' abort-refusing executor guarantees.
const REPAIR_INVOCATIONS: Array<[keyof typeof repairAdapters, unknown[]]> = [
  ['supersedeDuplicateFacts', ['src', [1, 2], 1, 'world', 'fp']],
  ['linkStruckDuplicateFacts', ['src', [2], 1]],
  ['restoreExtractorFact', ['src', 1, 1, '2026-01-01T00:00:00.000Z']],
  ['moveFactClaimDates', ['src', [{ id: 1, valid_from: null, date: '2026-01-01' }]]],
  ['detachFenceRowFacts', ['src', 'people/a', 1]],
];
for (const [name, args] of REPAIR_INVOCATIONS) {
  test(`${name} pre-abort dispatches no native store call`, async () => {
    const calls: unknown[][] = [];
    const brain = new Proxy({}, { get: (_target, member) => (...nativeArgs: unknown[]) => {
      calls.push([member, nativeArgs]);
      return Promise.resolve([]);
    } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const result = await withRequestSignal(aborted(), async () => (repairAdapters[name] as Adapter)(brain, ...args)).then(() => null, error => error);
    expect((result as Error | null)?.name).toBe('AbortError');
    expect(calls).toEqual([]);
    // Without a fired signal the same call reaches the store.
    await (repairAdapters[name] as Adapter)(brain, ...args);
    expect(calls.map(call => call[0])).toEqual([name]);
  });
}

// The two other writes this PR routes to the store (GST-2497 version cap, 7.5 take supersession pointer) refuse a
// cancelled request before the native call too.
const OTHER_WRITE_INVOCATIONS: Array<[string, Adapter, unknown[]]> = [
  ['pruneHoldingPageVersions', versionAdapters.pruneHoldingPageVersions as unknown as Adapter, [7]],
  ['setTakeSupersededBy', takeAdapters.setTakeSupersededBy as unknown as Adapter, [7, 2, 1]],
  // p6/outside-voice#6: the withdrawal write this PR routes to the store; the Postgres member refuses a cancelled request too.
  ['insertFactWithdrawal', withdrawalAdapters.insertFactWithdrawal as unknown as Adapter, ['default', 'world', 'claim', 'people/a', null]],
];
for (const [name, adapter, args] of OTHER_WRITE_INVOCATIONS) {
  test(`${name} pre-abort dispatches no native store call`, async () => {
    const calls: unknown[][] = [];
    const brain = new Proxy({}, { get: (_target, member) => (...nativeArgs: unknown[]) => {
      calls.push([member, nativeArgs]);
      return Promise.resolve(0);
    } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const result = await withRequestSignal(aborted(), async () => adapter(brain, ...args)).then(() => null, error => error);
    expect((result as Error | null)?.name).toBe('AbortError');
    expect(calls).toEqual([]);
    await adapter(brain, ...args);
    expect(calls.map(call => call[0])).toEqual([name]);
  });
}

// The native binding takes row_num and superseded_by as i32, and napi truncates a wider number (4294967297 -> 1).
// Postgres INTEGER refuses it, so the adapter refuses it before the store sees it.
test('setTakeSupersededBy refuses a row number or pointer outside signed 32 bits', async () => {
  const calls: unknown[][] = [];
  const brain = { setTakeSupersededBy: (...nativeArgs: unknown[]) => { calls.push(nativeArgs); return Promise.resolve(); } } as
    unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const set = takeAdapters.setTakeSupersededBy as unknown as Adapter;
  for (const args of [[7, 4294967297, 1], [7, 2, 4294967297], [7, 2147483648, null], [7, 2, -2147483649]]) {
    const result = await set(brain, ...args).then(() => null, error => error);
    expect(result).toBeInstanceOf(Error);
  }
  expect(calls).toEqual([]);
  await set(brain, 7, 2147483647, -2147483648);
  await set(brain, 4294967297, 2, null);
  expect(calls).toEqual([[7, 2147483647, -2147483648], [4294967297, 2, null]]);
});
