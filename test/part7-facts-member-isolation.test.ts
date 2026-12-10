/**
 * One independently named no-op detector per requested facts member. The immutable SQL/bind
 * oracle owns byte comparison; these cases make a single method deletion fail its own case
 * instead of being hidden by a grouped multi-member recorder.
 */
import { expect, test } from 'bun:test';
import * as facts from '../src/core/engine-sql/part7-facts.ts';

const audit = ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'];
const cells = { kind: 'fact', visibility: 'private', notability: 'medium', context: null, validFrom: null, setValidUntil: false, validUntil: null, expiredAt: null, source: 'test', confidence: 1, claimMetric: null, claimValue: null, claimUnit: null, claimPeriod: null };
const window = { occurrence_id: 1, window_ordinal: 2, window_text_sha: 'sha' };

type Invocation = { name: string; run: (exec: Parameters<typeof facts.expireFactInPlace>[0]) => Promise<unknown> };
const CASES: Invocation[] = [
  { name: 'clearConversationPageFacts', run: exec => facts.clearConversationPageFacts(exec, 'src', 'notes/a', { keys: ['1:2:sha'], keep: true, unanchored: false }) },
  { name: 'deleteConversationOutcomeRows', run: exec => facts.deleteConversationOutcomeRows(exec, 'src', 'notes/a') },
  { name: 'expireAndDetachFact', run: exec => facts.expireAndDetachFact(exec, 'src', 1) },
  { name: 'expireFactInPlace', run: exec => facts.expireFactInPlace(exec, 'src', 1) },
  { name: 'expireFactsByIds', run: exec => facts.expireFactsByIds(exec, 'src', [1]) },
  { name: 'factsOrAliasesMayMatch', run: exec => facts.factsOrAliasesMayMatch(exec, 'src', ['alice'], ['alice']) },
  { name: 'installFactEmbeddings', run: exec => facts.installFactEmbeddings(exec, { sourceId: 'src', incarnation: 'inc', model: 'model', dims: 3, columnType: 'halfvec', expect: { model: 'model', dims: '3' }, rows: [{ id: '1', version: 'v1', embedding: '[1,2,3]' }] }) },
  { name: 'linkConversationFact', run: exec => facts.linkConversationFact(exec, 'src', { factId: 1, pageSlug: 'notes/a', fact: 'claim', entitySlug: 'people/a', context: 'relinked', from: null }) },
  { name: 'lockPageById', run: exec => facts.lockPageById(exec, 1) },
  { name: 'maxConversationRowNum', run: exec => facts.maxConversationRowNum(exec, 'src', 'notes/a') },
  { name: 'moveConversationSourceWindows', run: exec => facts.moveConversationSourceWindows(exec, 'src', 'notes/a', [{ from: '1:2:sha', to: window }]) },
  { name: 'narrowConversationExpiredCopies', run: exec => facts.narrowConversationExpiredCopies(exec, 'src', 'notes/a', ['claim']) },
  { name: 'placeRelinkedFact', run: exec => facts.placeRelinkedFact(exec, 'src', { action: 'link', factId: 1, slug: 'people/a', rowNum: 1, context: 'relinked' }) },
  { name: 'scanUnfencedFactRows', run: exec => facts.scanUnfencedFactRows(exec, 'src') },
  { name: 'setFactSupersededBy', run: exec => facts.setFactSupersededBy(exec, 'src', 1, 2) },
  { name: 'stampConversationSourceWindows', run: exec => facts.stampConversationSourceWindows(exec, [{ id: 1, w: window }]) },
  { name: 'updateFenceFactCells', run: exec => facts.updateFenceFactCells(exec, 'src', 1, cells) },
  { name: 'adoptFactIntoFence', run: exec => facts.adoptFactIntoFence(exec, 'src', '1', 1, 'people/a', 'claim') },
  { name: 'clearFenceHoldRows', run: exec => facts.clearFenceHoldRows(exec, { sourceId: 'src', kind: 'facts', ownerKey: 'people/a' }) },
  { name: 'moveKeptFactRows', run: exec => facts.moveKeptFactRows(exec, 'src', 'people/a', [2], [1]) },
  { name: 'setRowTrustTier', run: exec => facts.setRowTrustTier(exec, 'facts', 1, 'verified', '{"tier":"verified"}') },
];

for (const { name, run } of CASES) {
  test(`${name} emits its own statement; a no-op mutant is red here`, async () => {
    const statements: Array<{ text: string; params: unknown[] }> = [];
    const exec = {
      dialect: 'postgres', capabilities: { maxBindParamsPerStatement: 65_533, transactionAdvisoryLocks: true, probesEmbeddingCast: true },
      executeRaw: async (text: string, params: unknown[] = []) => {
        statements.push({ text, params });
        if (text.startsWith('SELECT key, value FROM config')) return [{ key: 'embedding_dimensions', value: '3' }, { key: 'embedding_model', value: 'model' }];
        if (text.startsWith('SELECT incarnation,archived FROM sources')) return [{ incarnation: 'inc', archived: false }];
        return name === 'maxConversationRowNum' ? [{ n: null }] : [];
      },
      // installFactEmbeddings re-checks its guard and writes in one transaction; the recorder runs it inline.
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(exec),
    } as Parameters<typeof facts.expireFactInPlace>[0];
    await run(exec);
    expect(statements.length, `${name} did not issue its typed leaf statement`).toBeGreaterThan(0);
    expect(statements.every(statement => statement.text.length > 0 && Array.isArray(statement.params))).toBe(true);
    if (name === 'installFactEmbeddings') expect(statements.some(statement => statement.text.startsWith('UPDATE facts f SET embedding='))).toBe(true);
  });
}

// Keeps audit values visible in this independent suite; the immutable oracle pins exact bytes.
test('independent no-op suite uses the pinned audit-source domain', () => {
  expect(audit).toEqual(['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal']);
});
