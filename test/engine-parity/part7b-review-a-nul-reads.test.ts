/**
 * Part 7b review fixes, reads that bind caller text: a text holding a NUL byte is refused with the error the server gives for it
 * (`22021`, `invalid byte sequence for encoding "UTF8": 0x00`), whether or not any row would have matched, and a text without one
 * is read as before. Every rejection is compared as `{ code, message }`, never as a code alone.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, createSource, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';
import type { PredictionQuery } from '../../src/core/engine-members/part7b-76.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readForecastPredictions', 'readLivePageIdText', 'readLivePageRevisionText', 'listSegmentedPageSlugs', 'readContentReceiptBinding',
  'readFactContext', 'readFactsAbsorbRun', 'listFactExtractionRequests', 'listLostCallerWrites', 'listCommittedSlugSpans', 'listCommittedDigestSpans',
  'listLaterRequestCounts', 'listSupersedingRequests', 'hasPurgeTombstoneForRequest', 'listProvenAttributionBatch'] as const;

/** Runs one call: its value, or the rejection as `{ code, message }` (a panic, a typed refusal or a JavaScript runtime error fails the case). */
async function settle<T>(b: ParityBackend, member: (typeof MEMBERS)[number], run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try {
    const value = await run();
    reached.add(`${b}:${member}`);
    return { value };
  } catch (error) {
    const { code } = rejectionOf(error);
    reached.add(`${b}:${member}`);
    return { code, message: error instanceof Error ? error.message : String(error) };
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const NUL_ERROR = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const NUL = '\u0000';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: title, timeline: '' });
const SHA = 'a'.repeat(64);

parityTest('readForecastPredictions refuses a NUL byte in any text of its query, matching rows or not', { methods: ['readForecastPredictions', 'putPage'] }, async (e, b) => {
  await e.putPage('people/nul-pred', note('p'));
  const none: PredictionQuery = { sourceIds: null, holders: null, about: null, since: null, until: null };
  const ask = (q: Partial<PredictionQuery>) => settle(b, 'readForecastPredictions', () => e.readForecastPredictions({ ...none, ...q }));
  const out = {
    clean: await ask({ sourceIds: ['default'], holders: ['alice'], about: 'people/', since: '2024-01-01', until: '2024-12-31' }),
    nulSource: await ask({ sourceIds: ['de' + NUL + 'fault'] }),
    nulHolder: await ask({ holders: ['al' + NUL + 'ice'] }),
    nulAbout: await ask({ about: 'people/' + NUL }),
    nulSince: await ask({ since: '2024-01-01' + NUL }),
    nulUntil: await ask({ until: '2024-12-31' + NUL }),
  };
  expect(out.clean).toEqual({ value: [] });
  for (const key of ['nulSource', 'nulHolder', 'nulAbout', 'nulSince', 'nulUntil'] as const) expect(out[key], key).toEqual(NUL_ERROR);
  return out;
});

parityTest('readLivePageIdText and readLivePageRevisionText refuse a NUL byte in the source or slug, even when no page matches', { methods: ['readLivePageIdText', 'readLivePageRevisionText', 'putPage'] }, async (e, b) => {
  await e.putPage('notes/nul-live', note('Live'));
  const id = (source: string, slug: string) => settle(b, 'readLivePageIdText', () => e.readLivePageIdText(source, slug));
  const revision = (source: string, slug: string) => settle(b, 'readLivePageRevisionText', () => e.readLivePageRevisionText(source, slug));
  const out = {
    idMissing: await id('default', 'notes/never'),
    idNulSlug: await id('default', 'notes/nul' + NUL),
    idNulSource: await id('de' + NUL + 'fault', 'notes/nul-live'),
    revisionMissing: await revision('default', 'notes/never'),
    revisionNulSlug: await revision('default', 'notes/nul' + NUL),
    revisionNulSource: await revision('de' + NUL + 'fault', 'notes/nul-live'),
  };
  expect(out.idMissing).toEqual({ value: null });
  expect(out.revisionMissing).toEqual({ value: null });
  for (const key of ['idNulSlug', 'idNulSource', 'revisionNulSlug', 'revisionNulSource'] as const) expect(out[key], key).toEqual(NUL_ERROR);
  return out;
});

parityTest('listSegmentedPageSlugs refuses a NUL byte in a source or slug of its pairs, even when no page matches', { methods: ['listSegmentedPageSlugs'] }, async (e, b) => {
  const ask = (pairs: Array<readonly [string, string]>) => settle(b, 'listSegmentedPageSlugs', () => e.listSegmentedPageSlugs(pairs));
  const out = {
    clean: await ask([['default', 'notes/never']]),
    nulSlug: await ask([['default', 'notes/nul' + NUL]]),
    nulSource: await ask([['de' + NUL + 'fault', 'notes/never']]),
    nulAfterClean: await ask([['default', 'notes/never'], ['default', 'notes/nul' + NUL]]),
  };
  expect(out.clean).toEqual({ value: [] });
  for (const key of ['nulSlug', 'nulSource', 'nulAfterClean'] as const) expect(out[key], key).toEqual(NUL_ERROR);
  return out;
});

parityTest('readContentReceiptBinding refuses a NUL byte in the source id, even when the source does not exist', { methods: ['readContentReceiptBinding'] }, async (e, b) => {
  const ask = (source: string) => settle(b, 'readContentReceiptBinding', () => e.readContentReceiptBinding(source));
  const out = { missing: await ask('no-such-source'), nul: await ask('de' + NUL + 'fault') };
  expect(out.missing).toEqual({ value: null });
  expect(out.nul).toEqual(NUL_ERROR);
  return out;
});

parityTest('readFactContext refuses a NUL byte in the source id, even when no fact has that id', { methods: ['readFactContext'] }, async (e, b) => {
  const ask = (source: string, id: number) => settle(b, 'readFactContext', () => e.readFactContext(source, id));
  const out = { missing: await ask('default', 999_999), nul: await ask('de' + NUL + 'fault', 999_999) };
  expect(out.missing).toEqual({ value: null });
  expect(out.nul).toEqual(NUL_ERROR);
  return out;
});

parityTest('readFactsAbsorbRun refuses a NUL byte in the idempotency key, even when no job has it', { methods: ['readFactsAbsorbRun'] }, async (e, b) => {
  const ask = (key: string) => settle(b, 'readFactsAbsorbRun', () => e.readFactsAbsorbRun(key));
  const out = { missing: await ask('facts-absorb:none'), nul: await ask('facts-absorb:' + NUL) };
  expect(out.missing).toEqual({ value: null });
  expect(out.nul).toEqual(NUL_ERROR);
  return out;
});

parityTest('the failed-write scans refuse a NUL byte in any text they are given, even when no request matches', { methods: ['listFactExtractionRequests', 'listLostCallerWrites', 'listCommittedSlugSpans', 'listCommittedDigestSpans'] }, async (e, b) => {
  const extraction = (sources: string[], digests: string[]) => settle(b, 'listFactExtractionRequests', () => e.listFactExtractionRequests(sources, digests));
  const lost = (sources: string[], operations: string[]) => settle(b, 'listLostCallerWrites', () => e.listLostCallerWrites(sources, operations));
  const slugSpans = (sources: string[], slugs: string[], removals: string[]) => settle(b, 'listCommittedSlugSpans', () => e.listCommittedSlugSpans(sources, slugs, removals));
  const digestSpans = (sources: string[], slugs: string[], digests: string[]) => settle(b, 'listCommittedDigestSpans', () => e.listCommittedDigestSpans(sources, slugs, digests));
  const out = {
    extractionClean: await extraction(['default'], [SHA]),
    extractionNulSource: await extraction(['de' + NUL + 'fault'], [SHA]),
    extractionNulDigest: await extraction(['default'], [SHA + NUL]),
    lostClean: await lost(['default'], ['put_page']),
    lostNulSource: await lost(['de' + NUL + 'fault'], ['put_page']),
    lostNulOperation: await lost(['default'], ['put' + NUL]),
    slugSpansClean: await slugSpans(['default'], ['notes/never'], ['delete_page']),
    slugSpansNulSource: await slugSpans(['de' + NUL + 'fault'], ['notes/never'], ['delete_page']),
    slugSpansNulSlug: await slugSpans(['default'], ['notes/nul' + NUL], ['delete_page']),
    slugSpansNulRemoval: await slugSpans(['default'], ['notes/never'], ['delete' + NUL]),
    digestSpansClean: await digestSpans(['default'], ['notes/never'], [SHA]),
    digestSpansNulSource: await digestSpans(['de' + NUL + 'fault'], ['notes/never'], [SHA]),
    digestSpansNulSlug: await digestSpans(['default'], ['notes/nul' + NUL], [SHA]),
    digestSpansNulDigest: await digestSpans(['default'], ['notes/never'], [SHA + NUL]),
  };
  for (const [key, answer] of Object.entries(out)) {
    if (key.includes('Nul')) expect(answer, key).toEqual(NUL_ERROR); else expect(answer, key).toEqual({ value: [] });
  }
  return out;
});

parityTest('listLaterRequestCounts, listSupersedingRequests and hasPurgeTombstoneForRequest refuse a NUL byte in a request id, even when no request has it', { methods: ['listLaterRequestCounts', 'listSupersedingRequests', 'hasPurgeTombstoneForRequest'] }, async (e, b) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const later = (ids: string[]) => settle(b, 'listLaterRequestCounts', () => e.listLaterRequestCounts(ids));
  const superseding = (ids: string[]) => settle(b, 'listSupersedingRequests', () => e.listSupersedingRequests(ids));
  const tombstone = (request: string) => settle(b, 'hasPurgeTombstoneForRequest', () => e.hasPurgeTombstoneForRequest(request));
  const out = {
    laterClean: await later([id]), laterNul: await later([id + NUL]),
    supersedingClean: await superseding([id]), supersedingNul: await superseding([id + NUL]),
    tombstoneClean: await tombstone(id), tombstoneNul: await tombstone(id + NUL),
  };
  expect(out.laterClean).toEqual({ value: [] });
  expect(out.supersedingClean).toEqual({ value: [] });
  expect(out.tombstoneClean).toEqual({ value: false });
  for (const key of ['laterNul', 'supersedingNul', 'tombstoneNul'] as const) expect(out[key], key).toEqual(NUL_ERROR);
  return out;
});

parityTest('listProvenAttributionBatch refuses a NUL byte in a source id, even when no row matches', { methods: ['listProvenAttributionBatch'] }, async (e, b) => {
  await createSource(e, b, 'other');
  const ask = (sources: string[]) => settle(b, 'listProvenAttributionBatch', () => e.listProvenAttributionBatch('pages', sources, 0, 100));
  const out = { clean: await ask(['other']), nul: await ask(['ot' + NUL + 'her']), nulAfterClean: await ask(['other', 'x' + NUL]) };
  expect(out.clean).toEqual({ value: [] });
  for (const key of ['nul', 'nulAfterClean'] as const) expect(out[key], key).toEqual(NUL_ERROR);
  return out;
});
