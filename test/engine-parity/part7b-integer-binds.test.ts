/**
 * Part 7b: the whole-number ids and row numbers the typed members bind, on every arm.
 *
 * A JavaScript number reaches the SQL engines as the text `String(n)` and Postgres reads it with the input function of
 * the column it meets, so a case pins the whole error (the SQLSTATE and the message, which names `integer` or `bigint`),
 * never just that the call failed. `integer` columns (`pages.id`, `page_versions.id`, `takes.page_id`, `takes.row_num`,
 * `facts.row_num`) refuse what is past 2^31; `bigint` columns (`facts.id`, `takes.id`, `trust_proposals.id`,
 * `derived_generations.id`) take every whole number a decimal spelling holds up to 2^63 and refuse the rest.
 */
import { expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';

const { parityTest } = parityArms(testBackends());

type Outcome = 'ok' | { code: string; message: string };
const settled = async (run: () => Promise<unknown>): Promise<Outcome> => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? 'ok' : { code: out.code as string, message: out.message };
};
const bad = (code: string, message: string): Outcome => ({ code, message });
const syntax = (type: string, text: string) => bad('22P02', `invalid input syntax for type ${type}: "${text}"`);
const range = (type: string, text: string) => bad('22003', `value "${text}" is out of range for type ${type}`);

const TWO_POW_53 = 9007199254740992;
const TWO_POW_62 = 4611686018427387904; // String gives "4611686018427388000", a valid bigint spelling
const TWO_POW_63 = 9223372036854775808; // String gives "9223372036854776000", past the bigint range

/** What an `integer` column answers for each input (the text is `String(n)`). */
const INT4: Array<[number, Outcome]> = [
  [1.5, syntax('integer', '1.5')], [Number.NaN, syntax('integer', 'NaN')], [Number.POSITIVE_INFINITY, syntax('integer', 'Infinity')],
  [Number.NEGATIVE_INFINITY, syntax('integer', '-Infinity')], [1e21, syntax('integer', '1e+21')], [1e-7, syntax('integer', '1e-7')],
  [2147483648, range('integer', '2147483648')], [-2147483649, range('integer', '-2147483649')], [TWO_POW_53, range('integer', '9007199254740992')],
  [1e20, range('integer', '100000000000000000000')], [2147483647, 'ok'], [-2147483648, 'ok'], [0, 'ok'], [-0, 'ok'],
];
/** What a `bigint` column answers for each input. */
const INT8: Array<[number, Outcome]> = [
  [1.5, syntax('bigint', '1.5')], [Number.NaN, syntax('bigint', 'NaN')], [Number.POSITIVE_INFINITY, syntax('bigint', 'Infinity')],
  [Number.NEGATIVE_INFINITY, syntax('bigint', '-Infinity')], [1e21, syntax('bigint', '1e+21')], [1e-7, syntax('bigint', '1e-7')],
  [TWO_POW_63, range('bigint', '9223372036854776000')], [1e20, range('bigint', '100000000000000000000')], [-TWO_POW_63 * 2, range('bigint', '-18446744073709552000')],
  [TWO_POW_53, 'ok'], [TWO_POW_62, 'ok'], [2147483648, 'ok'], [-2147483649, 'ok'], [0, 'ok'],
];

type Call = [string, (e: BrainEngine, n: number) => Promise<unknown>];
async function run(e: BrainEngine, calls: Call[], inputs: Array<[number, Outcome]>) {
  const got: Record<string, Outcome> = {};
  const expected: Record<string, Outcome> = {};
  for (const [label, call] of calls) {
    for (const [n, want] of inputs) {
      got[`${label}(${String(n)})`] = await settled(() => call(e, n));
      expected[`${label}(${String(n)})`] = want;
    }
  }
  expect(got).toEqual(expected);
  return got;
}

parityTest('an integer column refuses a fraction, NaN, an infinity and a value past 2^31 exactly as the SQL cast does, in every member that binds one', {
  methods: ['readPageKind', 'hasTakeClaim', 'listTakeRowNums', 'listInlineVersionTexts', 'readTakeRowTierByClaim', 'readLiveFactRowTier', 'readPageVersion',
    'readRowTrustTier', 'listPagesBySlugsOrIds', 'listPageDateFields', 'listProvenAttributionBatch', 'fillProvenAttribution'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const calls: Call[] = [
    ['readPageKind', (x, n) => x.readPageKind(n)],
    ['hasTakeClaim', (x, n) => x.hasTakeClaim(n, 'x')],
    ['listTakeRowNums', (x, n) => x.listTakeRowNums(n)],
    ['listInlineVersionTexts', (x, n) => x.listInlineVersionTexts(n)],
    ['readTakeRowTierByClaim.page', (x, n) => x.readTakeRowTierByClaim(n, 1, 'x')],
    ['readTakeRowTierByClaim.row', (x, n) => x.readTakeRowTierByClaim(1, n, 'x')],
    ['readLiveFactRowTier', (x, n) => x.readLiveFactRowTier('default', 'p', n, 'x')],
    ['readPageVersion.version', (x, n) => x.readPageVersion(n, 1)],
    ['readPageVersion.page', (x, n) => x.readPageVersion(1, n)],
    ['readRowTrustTier.pages', (x, n) => x.readRowTrustTier('pages', n)],
    ['listPagesBySlugsOrIds', (x, n) => x.listPagesBySlugsOrIds('default', [], [n])],
    ['listPageDateFields', (x, n) => x.listPageDateFields([n])],
    ['listProvenAttributionBatch.pages.first', (x, n) => x.listProvenAttributionBatch('pages', ['default'], n, 5)],
    ['listProvenAttributionBatch.pages.last', (x, n) => x.listProvenAttributionBatch('pages', ['default'], 1, n)],
    ['listProvenAttributionBatch.page_versions.first', (x, n) => x.listProvenAttributionBatch('page_versions', ['default'], n, 5)],
    ['fillProvenAttribution.pages.first', (x, n) => x.fillProvenAttribution('pages', ['default'], n, 5)],
    ['fillProvenAttribution.pages.last', (x, n) => x.fillProvenAttribution('pages', ['default'], 1, n)],
    ['fillProvenAttribution.page_versions.last', (x, n) => x.fillProvenAttribution('page_versions', ['default'], 1, n)],
  ];
  return run(e, calls, INT4);
});

parityTest('a bigint column takes any whole number to 2^63 and refuses the rest exactly as the SQL cast does, in every member that binds one', {
  methods: ['readFactTrustTier', 'readFactEntitySlugById', 'readRowTrustTier', 'readReviewAcceptedMark', 'readSupersessionReplacement', 'readWithdrawalAnchor',
    'readProposalTargetRevision', 'listOrphanedFenceHoldRows', 'listFactRowsByIds', 'listProvenAttributionBatch', 'fillProvenAttribution'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const calls: Call[] = [
    ['readFactTrustTier', (x, n) => x.readFactTrustTier(n)],
    ['readFactEntitySlugById', (x, n) => x.readFactEntitySlugById(n)],
    ['readRowTrustTier.facts', (x, n) => x.readRowTrustTier('facts', n)],
    ['readRowTrustTier.takes', (x, n) => x.readRowTrustTier('takes', n)],
    ['readReviewAcceptedMark', (x, n) => x.readReviewAcceptedMark(n, 'default', 'm')],
    ['readSupersessionReplacement.new', (x, n) => x.readSupersessionReplacement(n, 1)],
    ['readSupersessionReplacement.old', (x, n) => x.readSupersessionReplacement(1, n)],
    ['readWithdrawalAnchor', (x, n) => x.readWithdrawalAnchor(n, 'default')],
    ['readProposalTargetRevision', (x, n) => x.readProposalTargetRevision(n)],
    ['listOrphanedFenceHoldRows', (x, n) => x.listOrphanedFenceHoldRows(['default'], ['fact_fence'], { id: n })],
    ['listFactRowsByIds', (x, n) => x.listFactRowsByIds(['default'], [n])],
    ['listProvenAttributionBatch.facts.first', (x, n) => x.listProvenAttributionBatch('facts', ['default'], n, 5)],
    ['listProvenAttributionBatch.facts.last', (x, n) => x.listProvenAttributionBatch('facts', ['default'], 1, n)],
    ['fillProvenAttribution.facts.first', (x, n) => x.fillProvenAttribution('facts', ['default'], n, 5)],
    ['fillProvenAttribution.facts.last', (x, n) => x.fillProvenAttribution('facts', ['default'], 1, n)],
  ];
  return run(e, calls, INT8);
});

parityTest('a whole id still answers: a stored fact and page are found by their ids through the validated members', {
  methods: ['readFactTrustTier', 'readFactEntitySlugById', 'readPageKind', 'listFactRowsByIds', 'listPagesBySlugsOrIds'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const out = await e.insertFact({ fact: 'integer control', entity_slug: 'people/int', kind: 'fact', visibility: 'world', source: 't', embedding: null } as never, { source_id: 'default' });
  const id = Number((out as { id: unknown }).id);
  const pageId = Number((await e.putPage('int/page', { type: 'note', title: 'Int', compiled_truth: 'int', timeline: '' })).id);
  const found = {
    tier: await e.readFactTrustTier(id), entity: await e.readFactEntitySlugById(id), kind: await e.readPageKind(pageId),
    rows: (await e.listFactRowsByIds(['default'], [id])).map(row => Number(row.id) === id),
    pages: (await e.listPagesBySlugsOrIds('default', [], [pageId])).map(row => row.slug),
  };
  expect(found).toEqual({ tier: 'unknown', entity: 'people/int', kind: 'markdown', rows: [true], pages: ['int/page'] });
  return found;
});
