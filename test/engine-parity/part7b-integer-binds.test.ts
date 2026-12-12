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

/** The bad inputs of a list, and the controls (whole numbers the column holds) that need no fixed answer beyond the arms agreeing. */
const refused = (inputs: Array<[number, Outcome]>): Array<[number, Outcome]> => inputs.filter(([, want]) => want !== 'ok');
const INT4_REFUSED = refused(INT4);
const INT8_REFUSED = refused(INT8);
const INT4_CONTROLS = [-5, 0, 7, 2147483647];
const INT8_CONTROLS = [-5, 0, 7, TWO_POW_53, TWO_POW_62];
/** What reaches the store as an integer (the Rust arm refuses what is outside, by name, in the last case below). */
const INT8_SAFE_CONTROLS = [-5, 0, 7, 4294967295, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER];
const INT8_SERDE_CONTROLS = [-5, 0, 7, -2147483648, 2147483647, 4294967295];

/** Each call's answer to the refused inputs (exact) and to the controls (equal on every arm, and never a cast refusal). */
async function runGated(e: BrainEngine, calls: Call[], bad: Array<[number, Outcome]>, controls: number[]) {
  const answers = await run(e, calls, bad);
  const held: Record<string, Outcome> = {};
  for (const [label, call] of calls) {
    for (const n of controls) {
      const out = await settled(() => call(e, n));
      held[`${label}(${String(n)})`] = out;
      if (out !== 'ok') expect(['22P02', '22003'], `${label}(${String(n)}): ${out.message}`).not.toContain(out.code);
    }
  }
  return { answers, held };
}

const FACT = { outcome: 'linked', reason: null, tier: null, model: null, targetSlug: null, runId: null };
const BULK = { min_facts: 3, min_share: 0.5, min_entities: 2 };

parityTest('a fact id or list of fact ids that binds as bigint refuses a fraction, NaN, an infinity and a value past 2^63 exactly as the SQL cast does, in the conversation, cycle and purge members', {
  methods: ['findOntologyTwin', 'countEmbeddedFactsAmong', 'upsertFactRelinkAttempt', 'listFactRelinkOutcomes', 'readFactContext', 'listHeldWideningFactIds',
    'listFactSourcePages', 'listFactHoldingRefs', 'readFactWrittenDates', 'listActivePositionedFactIds'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const calls: Call[] = [
    ['findOntologyTwin', (x, n) => x.findOntologyTwin('default', 'p', n)],
    ['countEmbeddedFactsAmong', (x, n) => x.countEmbeddedFactsAmong('default', [n])],
    ['upsertFactRelinkAttempt', (x, n) => x.upsertFactRelinkAttempt('default', { factId: n, ...FACT })],
    ['listFactRelinkOutcomes', (x, n) => x.listFactRelinkOutcomes('default', [n], ['linked'])],
    ['readFactContext', (x, n) => x.readFactContext('default', n)],
    ['listHeldWideningFactIds', (x, n) => x.listHeldWideningFactIds('default', [n])],
    ['listFactSourcePages', (x, n) => x.listFactSourcePages([n])],
    ['listFactHoldingRefs', (x, n) => x.listFactHoldingRefs([n])],
    ['readFactWrittenDates', (x, n) => x.readFactWrittenDates([n])],
    ['listActivePositionedFactIds', (x, n) => x.listActivePositionedFactIds([n])],
  ];
  return runGated(e, calls, INT8_REFUSED, INT8_CONTROLS);
});

parityTest('a take id that binds as bigint refuses a fraction, NaN, an infinity and a value past 2^63 exactly as the SQL cast does, in the take horizon and grade members', {
  methods: ['readTakeClaim', 'upsertTakeHorizon', 'deleteTakeHorizon', 'listTakeHorizons', 'readLatestTakeGrades'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const sha = 'a'.repeat(64);
  const calls: Call[] = [
    ['readTakeClaim', (x, n) => x.readTakeClaim(n)],
    ['deleteTakeHorizon', (x, n) => x.deleteTakeHorizon(n)],
  ];
  const inRequest: Call[] = [
    ['upsertTakeHorizon', (x, n) => x.upsertTakeHorizon({ takeId: n, claimSha256: sha, horizonDate: '2026-01-01', basis: 'owner' })],
    ['listTakeHorizons', (x, n) => x.listTakeHorizons([n])],
    ['readLatestTakeGrades', (x, n) => x.readLatestTakeGrades([n])],
  ];
  return { direct: await runGated(e, calls, INT8_REFUSED, INT8_SAFE_CONTROLS), inRequest: await runGated(e, inRequest, INT8_REFUSED, INT8_SERDE_CONTROLS) };
});

parityTest('a proposal id and a hold row id that bind as bigint refuse what the SQL cast refuses', {
  methods: ['listAcceptedTakeRemovals', 'deleteOrphanedFenceHoldRow'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const accepted: Call[] = [['listAcceptedTakeRemovals', (x, n) => x.listAcceptedTakeRemovals(['default'], n)]];
  const hold: Call[] = [['deleteOrphanedFenceHoldRow', (x, n) => x.deleteOrphanedFenceHoldRow({ id: n, sourceId: 'default', kind: 'fact_fence', ownerKey: 'o', holdId: 'h' })]];
  return { accepted: await runGated(e, accepted, INT8_REFUSED, INT8_SERDE_CONTROLS), hold: await runGated(e, hold, INT8_REFUSED, INT8_CONTROLS) };
});

/**
 * A whole number the store cannot take as an integer is a valid bigint the SQL engines answer, so the Rust engine refuses it
 * by name, member by member: a take id passed as a native number is exact to 2^53 - 1, and an id inside a request object
 * (a take id, a proposal id, a fact id list) reaches its `i64` field only from -2^31 to 2^32 - 1.
 */
parityTest('a valid bigint the store cannot take as an integer is answered by the SQL engines, and the Rust engine refuses it by name in the members that carry it as an i64', {
  methods: ['listPurgedPageFactCandidates', 'listAcceptedTakeRemovals', 'readTakeClaim', 'upsertTakeHorizon', 'deleteTakeHorizon', 'listTakeHorizons', 'readLatestTakeGrades'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const sha = 'a'.repeat(64);
  const serde = 'a whole number below -2^31 or above 2^32 - 1, which the store cannot take as an integer';
  const safe = 'a whole number of 2^53 or more, which the store cannot take as an integer';
  const calls: Array<[string, string, number[], (x: BrainEngine, n: number) => Promise<unknown>]> = [
    ['listPurgedPageFactCandidates', serde, [4294967296, TWO_POW_53, TWO_POW_62, -2147483649], (x, n) => x.listPurgedPageFactCandidates(['default'], [n])],
    ['listAcceptedTakeRemovals', serde, [4294967296, TWO_POW_53, TWO_POW_62, -2147483649], (x, n) => x.listAcceptedTakeRemovals(['default'], n)],
    ['upsertTakeHorizon', serde, [4294967296, TWO_POW_53, TWO_POW_62, -2147483649], (x, n) => x.upsertTakeHorizon({ takeId: n, claimSha256: sha, horizonDate: '2026-01-01', basis: 'owner' })],
    ['listTakeHorizons', serde, [4294967296, TWO_POW_53, TWO_POW_62, -2147483649], (x, n) => x.listTakeHorizons([n])],
    ['readLatestTakeGrades', serde, [4294967296, TWO_POW_53, TWO_POW_62, -2147483649], (x, n) => x.readLatestTakeGrades([n])],
    ['readTakeClaim', safe, [TWO_POW_53, TWO_POW_62, -TWO_POW_53], (x, n) => x.readTakeClaim(n)],
    ['deleteTakeHorizon', safe, [TWO_POW_53, TWO_POW_62, -TWO_POW_53], (x, n) => x.deleteTakeHorizon(n)],
  ];
  const got: Record<string, Outcome> = {};
  const refusals: Array<{ label: string; why: string; error: Error }> = [];
  let total = 0;
  for (const [label, why, inputs, call] of calls) {
    for (const n of inputs) {
      total += 1;
      try { await call(e, n); got[`${label}(${String(n)})`] = 'ok'; }
      catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refusals.push({ label, why, error: error as Error });
        else got[`${label}(${String(n)})`] = { code: (error as { code?: unknown }).code as string, message: (error as Error).message };
      }
    }
  }
  if (refusals.length > 0) {
    expect(refusals).toHaveLength(total);
    for (const { label, why, error } of refusals) expect(error.message).toContain(`${label} (${why})`);
    throw refusals[0]!.error;
  }
  expect(Object.keys(got)).toHaveLength(total);
  return got;
});

parityTest('a page id, version id or row number that binds as integer refuses a fraction, NaN, an infinity and a value past 2^31 exactly as the SQL cast does, in the takes, versions and fence members', {
  methods: ['listTakePointers', 'listTakeSupersedeReceipts', 'readTakeRowTier', 'readArchivedVersionBody', 'readVersionContent', 'readFenceRowOccupant',
    'listRetainedVersionBodies', 'readPageInlineBody'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const calls: Call[] = [
    ['listTakePointers', (x, n) => x.listTakePointers(n)],
    ['listTakeSupersedeReceipts', (x, n) => x.listTakeSupersedeReceipts('default', n, 'p')],
    ['readTakeRowTier.page', (x, n) => x.readTakeRowTier(n, 1)],
    ['readTakeRowTier.row', (x, n) => x.readTakeRowTier(1, n)],
    ['readArchivedVersionBody', (x, n) => x.readArchivedVersionBody(n, 'r')],
    ['readVersionContent.version', (x, n) => x.readVersionContent(n, 1)],
    ['readVersionContent.page', (x, n) => x.readVersionContent(1, n)],
    ['readFenceRowOccupant', (x, n) => x.readFenceRowOccupant('default', 'p', n)],
    ['listRetainedVersionBodies', (x, n) => x.listRetainedVersionBodies(n, 5)],
    ['readPageInlineBody', (x, n) => x.readPageInlineBody(n)],
  ];
  return runGated(e, calls, INT4_REFUSED, INT4_CONTROLS);
});

parityTest('a row limit binds as the bigint LIMIT takes: a fraction, NaN or an infinity is the cast refusal, a negative one is the LIMIT refusal, and a whole one answers', {
  methods: ['listRetainedVersionBodies', 'countPurgedPageFacts'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const calls: Call[] = [
    ['listRetainedVersionBodies', (x, n) => x.listRetainedVersionBodies(1, n)],
    ['countPurgedPageFacts', (x, n) => x.countPurgedPageFacts(['default'], n)],
  ];
  const got: Record<string, Outcome> = {};
  for (const [label, call] of calls) {
    for (const n of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e21, -1, -2, 0, 3, 4294967295, 4294967296, TWO_POW_53, TWO_POW_62]) got[`${label}(${String(n)})`] = await settled(() => call(e, n));
  }
  return got;
});

parityTest('the bulk fact day thresholds bind as integer: a fraction, NaN, an infinity or a value past 2^31 is the cast refusal', {
  methods: ['findBulkFactDays'],
}, async (e: BrainEngine, _b: ParityBackend) => {
  const calls: Call[] = [
    ['findBulkFactDays.facts', (x, n) => x.findBulkFactDays(undefined, { ...BULK, min_facts: n })],
    ['findBulkFactDays.entities', (x, n) => x.findBulkFactDays(undefined, { ...BULK, min_entities: n })],
  ];
  return runGated(e, calls, INT4_REFUSED, INT4_CONTROLS);
});
