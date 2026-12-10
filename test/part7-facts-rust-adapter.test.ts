/**
 * The facts store adapters replace executeRaw callers. These are transport-boundary tests:
 * every exported adapter must reject a pre-aborted request before dispatching to N-API, and
 * positional N-API methods must not receive the object payload used by object-shaped methods.
 */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7-facts.ts';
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
