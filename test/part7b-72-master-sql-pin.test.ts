import { flat as quoteAwareFlat } from './helpers/part7b-74-same-statements.ts';
import { expect, test } from 'bun:test';
import * as sql72 from '../src/core/engine-sql/part7b-72.ts';
import * as factsPurge from '../src/core/engine-sql/facts-purge.ts';
import * as factsTrust from '../src/core/engine-sql/facts-trust.ts';
import * as fenceCensus from '../src/core/engine-sql/fence-census.ts';
import * as fenceHolds from '../src/core/engine-sql/fence-holds.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';
import fixture from './fixtures/part7b-72-master-sql.json';

/**
 * Master SQL pins for the members of part 7b area 72 (7.2 fence, trust-tier and fact-text reads).
 *
 * Oracle: `test/fixtures/part7b-72-master-sql.json` holds the statement each master caller ran through `executeRaw` at
 * 509054b0be (file:line there, `${}` splices rendered), extracted from `git show 509054b0be:<file>`, never from the helpers
 * under test. For the nine members whose engine-sql helper already existed on master (`helpers` in the fixture) it holds what
 * the master helper sent for the probe inputs below. The bind vectors are written out here from the master call sites.
 *
 * Bind numbering: the helpers compose with sqlFragment (engine-sql guard, no hand-written `$n`), so a statement that reused a `$n` on master
 * (listHeldHomeRows) is compared with every bind inlined (`flat`, as test/helpers/same-statements.ts on vorflux/part7b-7375 does); every other
 * statement here is compared as sent, text and binds.
 */

type Call = { text: string; params: unknown[] };
type Entry = { file: string; line: number; text: string };
const callers = fixture.callers as unknown as Record<string, Entry>;
const helpers = fixture.helpers as unknown as Record<string, { file: string; calls: Call[] }>;

function recorder(rows: unknown[][] = []): { raw: EngineRawRead; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; }) as unknown as EngineRawRead;
  return { raw, calls };
}
/** A statement with each `$n` replaced by the value bound there: two statements that agree after this send the same SQL, whatever the bind numbering. Quote-aware (test/helpers/part7b-74-same-statements.ts): layout is normalized, a quoted literal or an inlined bind value is kept byte for byte. */
const flat = (call: Call): string => quoteAwareFlat(call);
const master = (key: string, params: unknown[]): Call => ({ text: callers[key]!.text, params });

test('the fixture names a master caller line for every pinned statement', () => {
  for (const [key, entry] of Object.entries(callers)) {
    expect(entry.file.startsWith('src/'), key).toBe(true);
    expect(entry.line, key).toBeGreaterThan(0);
    expect(entry.text.length, key).toBeGreaterThan(10);
  }
});

test('listRetiredFenceItems retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql72.listRetiredFenceItems(raw, ['a', 'b'], { source_id: 'a', slug: 'notes/x' });
  await sql72.listRetiredFenceItems(raw, ['a'], null);
  expect(calls).toEqual([master('listRetiredFenceItems', [['a', 'b'], 'a', 'notes/x']), master('listRetiredFenceItems', [['a'], null, null])]);
});

test('listInlineVersionTexts, hasActiveFactText and hasTakeClaim retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([[{ id: '3', compiled_truth: 'x', timeline: null }]]);
  expect(await sql72.listInlineVersionTexts(raw, 9)).toEqual([{ id: 3, compiled_truth: 'x', timeline: null }]);
  await sql72.hasActiveFactText(raw, 'a', 'notes/x', 'a fact', 'world');
  await sql72.hasTakeClaim(raw, 9, 'a claim');
  expect(calls).toEqual([master('listInlineVersionTexts', [9]), master('hasActiveFactText', ['a', 'notes/x', 'a fact', 'world']), master('hasTakeClaim', [9, 'a claim'])]);
});

test('the fence row-number, tier and claim reads retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([[{ trust_tier: 'agent_written' }], [{ n: 2 }, { n: 1 }], [{ n: 4 }], [{ id: '8', trust_tier: 'unknown' }], [{ id: '9', trust_tier: null }], []]);
  expect(await sql72.readFactTrustTier(raw, 5)).toBe('agent_written');
  expect(await sql72.listFenceFactRowNums(raw, 'a', 'notes/x')).toEqual([1, 2]);
  expect(await sql72.listTakeRowNums(raw, 9)).toEqual([4]);
  expect(await sql72.readLiveFactRowTier(raw, 'a', 'notes/x', 3, 'a fact')).toEqual({ id: 8, trust_tier: 'unknown' });
  expect(await sql72.readTakeRowTierByClaim(raw, 9, 3, 'a claim')).toEqual({ id: 9, trust_tier: null });
  await sql72.listFenceRowClaims(raw, 'a', 'notes/x');
  expect(calls).toEqual([
    master('readFactTrustTier', [5]), master('listFenceFactRowNums', ['a', 'notes/x']), master('listTakeRowNums', [9]),
    master('readLiveFactRowTier', ['a', 'notes/x', 3, 'a fact']), master('readTakeRowTierByClaim', [9, 3, 'a claim']), master('listFenceRowClaims', ['a', 'notes/x']),
  ]);
});

test('countSegmentedVersionsOfPage, listPageStates and listLiveEntityPages retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([[{ n: 3 }]]);
  expect(await sql72.countSegmentedVersionsOfPage(raw, 'a', 'notes/x')).toBe(3);
  await sql72.listPageStates(raw, 'a', 'notes/x');
  await sql72.listLiveEntityPages(raw, 'a', ['people/a', 'people/b']);
  expect(calls).toEqual([master('countSegmentedVersionsOfPage', ['a', 'notes/x']), master('listPageStates', ['a', 'notes/x']), master('listLiveEntityPages', ['a', ['people/a', 'people/b']])]);
});

test('the fence-evidence reads retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder();
  await sql72.listRecordedFenceItemKeys(raw, { sourceId: 'a', kind: 'fact_fence', ownerKey: 'page:notes/x' }, ['k1', 'k2']);
  await sql72.hasBodylessPageVersion(raw, 'a', 'notes/x');
  await sql72.listFenceVersionBodies(raw, 'a', 'notes/x', 40, 25);
  await sql72.listFenceVersionBodies(raw, 'a', 'notes/x', null, 25);
  expect(calls).toEqual([
    master('listRecordedFenceItemKeys', ['a', 'fact_fence', 'page:notes/x', ['k1', 'k2']]), master('hasBodylessPageVersion', ['a', 'notes/x']),
    master('listFenceVersionBodies', ['a', 'notes/x', 40, 25]), master('listFenceVersionBodies', ['a', 'notes/x', null, 25]),
  ]);
});

test('listHeldHomeRows and listOrphanedFenceRows retain their master statements and bind vectors (the day count binds as text)', async () => {
  const { raw, calls } = recorder();
  await sql72.listHeldHomeRows(raw, 'a', 14);
  await sql72.listOrphanedFenceRows(raw, 'a');
  // listHeldHomeRows reuses master's `$1` for the source twice; the engine-sql guard bans a hand-written `$n`, so renderFragment numbers each use
  // (`$1` the day count, `$2` and `$3` the source). Its bytes are compared with every bind inlined; the other statement is compared as sent.
  expect(calls.map(flat)).toEqual([flat(master('listHeldHomeRows', ['a', '14'])), flat(master('listOrphanedFenceRows', ['a']))]);
  expect(calls[0]!.params).toEqual(['14', 'a', 'a']);
  expect(calls[1]).toEqual(master('listOrphanedFenceRows', ['a']));
});

test('readFenceOriginGone and readFenceHoldFiles retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([[], [{ deleted: true }, { deleted: false }]]);
  expect(await sql72.readFenceOriginGone(raw, 'a', 'notes/x')).toBe(true);
  expect(await sql72.readFenceOriginGone(raw, 'a', 'notes/y')).toBe(false);
  await sql72.readFenceHoldFiles(raw, ['a', 'b'], ['notes/x', 'notes/y']);
  expect(calls).toEqual([master('readFenceOriginGone', ['a', 'notes/x']), master('readFenceOriginGone', ['a', 'notes/y']), master('readFenceHoldFiles', [['a', 'b'], ['notes/x', 'notes/y']])]);
});

test('readRowTrustTier keeps master\'s statement for each table and refuses any other', async () => {
  const { raw, calls } = recorder([[{ trust_tier: 'unknown' }]]);
  expect(await sql72.readRowTrustTier(raw, 'pages', 4)).toEqual({ trust_tier: 'unknown' });
  expect(await sql72.readRowTrustTier(raw, 'facts', 5)).toBeNull();
  await sql72.readRowTrustTier(raw, 'takes', 6);
  expect(calls).toEqual([
    master('readRowTrustTierPages', [4]), master('readRowTrustTierDynamic', [5]),
    { text: callers.readRowTrustTierDynamic!.text.replace('FROM facts', 'FROM takes'), params: [6] },
  ]);
  await expect(sql72.readRowTrustTier(raw, 'toString' as never, 1)).rejects.toThrow('unknown table');
  expect(calls).toHaveLength(3);
});

test('readFactCacheWatermark and readTrustGeneration retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([[{ n: 2, at: 't', rules: 'r' }], [], [{ generation: 7 }]]);
  expect(await sql72.readFactCacheWatermark(raw, 'a')).toEqual({ n: 2, at: 't', rules: 'r' });
  expect(await sql72.readFactCacheWatermark(raw, 'b')).toEqual({ n: 0, at: null, rules: null });
  expect(await sql72.readTrustGeneration(raw)).toBe('7');
  expect(calls).toEqual([master('readFactCacheWatermark', ['a']), master('readFactCacheWatermark', ['b']), { text: callers.readTrustGeneration!.text, params: [] }]);
});

test('the unfenced-fact reads retain their master helper statements and bind vectors', async () => {
  const { raw, calls } = recorder();
  await factsPurge.countUnfencedFactGroups(raw, { sourceId: 'a' });
  await factsPurge.countUnfencedFactGroups(raw, {});
  expect(calls).toEqual(helpers.countUnfencedFactGroups!.calls);
});

test('listUnfencedFactRows sends the master helper statement, byte order included, with the master caller\'s tier and flag projections', async () => {
  const { raw, calls } = recorder();
  await factsPurge.listUnfencedFactRows(raw, { fenceableSourceIds: ['a', 'b'] });
  await factsPurge.listUnfencedFactRows(raw, { sourceId: 'a' });
  await factsPurge.listUnfencedFactRows(raw, {});
  expect(await factsPurge.listUnfencedFactRows(raw, { fenceableSourceIds: [] })).toEqual([]);
  // The engine-sql helper on master (facts-purge.ts listUnfencedFactRows) orders by byte order, "whatever the server locale"; the master caller
  // (unfenced-facts.ts, 509054b0be) also projects `trust_tier` and the activation flag. The member sends the helper's statement with those two
  // projections taken word for word from the caller's text.
  const caller = callers.listUnfencedFactRows!.text;
  const projections = caller.slice(caller.indexOf('trust_tier, '), caller.indexOf(' AS flagged, ') + ' AS flagged, '.length);
  expect(projections).toStartWith('trust_tier, ((CASE f.trust_tier');
  const expected = helpers.listUnfencedFactRows!.calls.map(call => {
    const text = call.text.replace('attributed_to,\n            ', `attributed_to,\n            ${projections}`);
    expect(text).not.toBe(call.text);
    return { text, params: call.params };
  });
  expect(calls).toEqual(expected);
  for (const call of calls) expect(call.text).toContain('ORDER BY source_id COLLATE "C", entity_slug COLLATE "C", id');
});

test('the relink candidate reads retain their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([[], [{ n: '3' }]]);
  await factsPurge.listRelinkCandidateRows(raw, { sourceId: 'a', afterId: 0, since: new Date('2026-01-02T03:04:05.000Z'), limit: 51 });
  expect(await factsPurge.countRelinkCandidates(raw, 'a')).toBe(3);
  expect(calls).toEqual([master('listRelinkCandidateRows', ['a', 0, '2026-01-02T03:04:05.000Z', 51]), master('countRelinkCandidates', ['a'])]);
});

test('readPageKind retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ page_kind: 'code' }], []]);
  expect(await sql72.readPageKind(raw, 9)).toBe('code');
  expect(await sql72.readPageKind(raw, 10)).toBeNull();
  expect(calls).toEqual([master('readPageKind', [9]), master('readPageKind', [10])]);
});

test('readFactEntitySlugById retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ entity_slug: 'people/a' }], []]);
  expect(await factsTrust.readFactEntitySlugById(raw, 5)).toBe('people/a');
  expect(await factsTrust.readFactEntitySlugById(raw, 6)).toBeNull();
  expect(calls).toEqual([master('readFactEntitySlugById', [5]), master('readFactEntitySlugById', [6])]);
});

test('the members whose helper already existed on master send master\'s statements for the probe inputs', async () => {
  const probe = async (key: string, run: (raw: EngineRawRead) => Promise<unknown>): Promise<Call[]> => {
    const { raw, calls } = recorder();
    await run(raw);
    expect(calls, key).toEqual(helpers[key]!.calls);
    return calls;
  };
  const backstop = [['sync:import', 'src:'], ['mcp:put_page', 'put:']] as const;
  await probe('listCaptureDuplicateCandidates', raw => factsTrust.listCaptureDuplicateCandidates(raw, { sourceId: 'src', visibilities: ['private', 'world'], fact: 'a fact', attributedTo: 'user', replacingPage: 'people/a', scanLimit: 40 }));
  await probe('listCaptureDuplicateCandidatesPlain', raw => factsTrust.listCaptureDuplicateCandidates(raw, { sourceId: 'src', visibilities: ['private'], fact: 'a fact', attributedTo: null, replacingPage: null, scanLimit: 7 }));
  await probe('listFactsFromQuotedPages', raw => factsTrust.listFactsFromQuotedPages(raw, { ids: [3, 4], pageTypes: ['note', 'meeting'], backstop: backstop as never }));
  await probe('listLivePersonTitles', raw => factsTrust.listLivePersonTitles(raw, 'src', ['people/a', 'people/b']));
  await probe('listPageAliasNames', raw => factsTrust.listPageAliasNames(raw, 'src', ['people/a', 'people/b']));
  await probe('readReviewAcceptedMark', raw => factsTrust.readReviewAcceptedMark(raw, 5, 'src', 'accepted'));
  await probe('readSupersessionReplacement', raw => factsTrust.readSupersessionReplacement(raw, 7, 5));
  await probe('readWithdrawalAnchor', raw => factsTrust.readWithdrawalAnchor(raw, 5, 'src'));
  await probe('countSegmentedFencePages', raw => fenceCensus.countSegmentedFencePages(raw, ['a', 'b'], ['a']));
  await probe('listHeldFenceFactRows', raw => factsPurge.listHeldFenceFactRows(raw, 'src', 'notes/a'));
});

test('readPageVersion and readProposalTargetRevision retain the page-handlers statements and bind vectors', async () => {
  const { raw, calls } = recorder([[{ id: 4, page_id: 3, trust_tier: null }], [], [{ revision: 'rev-1' }], []]);
  const row = { id: 4, page_id: 3, trust_tier: null };
  expect(await sql72.readPageVersion(raw, 4, 3)).toEqual(row as never);
  expect(await sql72.readPageVersion(raw, 5, 3)).toBeNull();
  expect(await sql72.readProposalTargetRevision(raw, 11)).toBe('rev-1');
  expect(await sql72.readProposalTargetRevision(raw, 12)).toBeNull();
  expect(calls).toEqual([master('readPageVersion', [4, 3]), master('readPageVersion', [5, 3]), master('readProposalTargetRevision', [11]), master('readProposalTargetRevision', [12])]);
});

test('listOrphanedFenceHoldRows keeps the statement and bind vectors master sent, and a typed id', async () => {
  const probe = async (key: string, filter: fenceHolds.OrphanedFenceHoldFilter, sources: string[], kinds: string[]) => {
    const { raw, calls } = recorder([[{ id: '9', source_id: 'a', kind: 'fact_fence', owner_key: 'page:x', hold_id: 'h', held_reason: 'fence_absent', held_context: null, created_at: 't' }]]);
    const rows = await fenceHolds.listOrphanedFenceHoldRows(raw, sources, kinds, filter);
    expect(calls, key).toEqual(helpers[key]!.calls);
    expect(rows[0]!.id, key).toBe(9);
  };
  await probe('listOrphanedFenceHoldRows', {}, ['a', 'b'], ['fact_fence', 'take_fence']);
  await probe('listOrphanedFenceHoldRowsFiltered', { ownerKey: 'page:notes/x', runId: 'run-1', since: '2027-01-01T00:00:00.000000Z', id: 7 }, ['a'], ['fact_fence']);
});

test('the version-id read the page handlers made returned zero rows for a page with no version, which the member answers as null', () => {
  // The statement itself runs against both SQL engines in the parity case readLatestVersionId (part7b-72-a); here the pin is its text.
  expect(callers.latestPageVersionId!.text).toBe('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id DESC LIMIT 1');
});
