/**
 * Part 7b (7.4, group a2) parity: the repair-preview members the duplicate-facts, extractor-facts, fact-claim-dates,
 * unwithdrawn-facts, ontology-facts and url-clone-fences repairs read through. Each case owns a positive effect and a
 * control, reached through the public BrainEngine surface; seeds that no typed writer reaches (the derived generation
 * ledger, a source row) go through the harness fixtures behind the backend switch. `strict` turns a typed refusal into a
 * failure, so the Rust arm must serve every member.
 */
import { afterAll, expect } from 'bun:test';
import { createSource, parityArms, setPageOrigin } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE } from '../../src/core/engine-sql/version-prune.ts';
import { LARGE_PAGE_VERSIONS_KEPT } from '../../src/core/page-body/limits.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listDuplicateFactRows', 'listExtractorFactsForClassification', 'listFactsOnValidDay', 'listUnwithdrawnFacts',
  'listOntologyFactCandidates', 'readLivePageByPath', 'hasDatabaseOnlyClaim', 'readSourceCloneRow', 'listLiveDuplicateRows',
  'listCommittedRestorePages', 'readFactRestorePage'] as const;

/** Runs the body and records that this arm reached `member`; an `engine_capability_missing` refusal is a failure. */
async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const EXTRACTOR = 'cli:extract-conversation-facts';
/**
 * Fingerprints captured once from master's own SQL functions (`gbrain_fact_fingerprint`, `gbrain_fact_fingerprint_v1`
 * from FACT_FINGERPRINT_FUNCTION_STATEMENTS, run on a fresh Postgres 16 database), never from an engine under test. Every
 * arm must read these exact digests: an engine that agrees only with itself (a same-length wrong digest it also accepts as
 * a lookup key) fails. The second and fourth claims differ from the first and third only in whitespace, case and
 * punctuation, so they share the current fingerprint and keep a legacy one of their own.
 */
const REFERENCE: Record<string, { fp: string; fp_v1: string }> = {
  'Dup claim one': { fp: '4fb4febdad83a2e872ac27c8701a9a557057482a65771c6517887fd6919305fd', fp_v1: '4fb4febdad83a2e872ac27c8701a9a557057482a65771c6517887fd6919305fd' },
  ' DUP\tclaim,  one. ': { fp: '4fb4febdad83a2e872ac27c8701a9a557057482a65771c6517887fd6919305fd', fp_v1: 'd1cc2c98bbee49fa05b4387135cb13769cd0e917bf814c8cae9ff70896c43e5c' },
  'Live dup claim': { fp: 'e8a362ef502916a797afb38f364278a1aead9c96e102622a65d0814f9bc817f2', fp_v1: 'e8a362ef502916a797afb38f364278a1aead9c96e102622a65d0814f9bc817f2' },
  '  LIVE dup   claim.': { fp: 'e8a362ef502916a797afb38f364278a1aead9c96e102622a65d0814f9bc817f2', fp_v1: '10eab03503c5b68865f4212a13aa1387d994f604b696b02877722966a186827d' },
  'Expired extractor claim': { fp: 'b6042c02536e01e211e1ad5c2ef1fc8c1b8c4494b92d8ea4e3c663070e652400', fp_v1: 'b6042c02536e01e211e1ad5c2ef1fc8c1b8c4494b92d8ea4e3c663070e652400' },
  'Expired elsewhere claim': { fp: 'b34ef7d1d16c4861a01eff4b2238eebe4f788f12acaf963098c788e35eee5b94', fp_v1: 'b34ef7d1d16c4861a01eff4b2238eebe4f788f12acaf963098c788e35eee5b94' },
  'Retired by the fence': { fp: '43649bdf74b11c72b9691f7936383d4b4fe633d58b13dedf95f9148028b0d127', fp_v1: '43649bdf74b11c72b9691f7936383d4b4fe633d58b13dedf95f9148028b0d127' },
};
const ref = (claim: string) => REFERENCE[claim] ?? (() => { throw new Error(`no reference fingerprint for ${JSON.stringify(claim)}`); })();
const fact = (text: string, extra: Partial<NewFact> & Record<string, unknown> = {}): NewFact =>
  ({ fact: text, entity_slug: 'people/a2', source: 'a2', kind: 'fact', visibility: 'world', attributed_to: 'user', ...extra });
const page = (slug: string) => ({ type: 'note' as const, title: slug, compiled_truth: 'body', timeline: '' });
/** Replaces each generated fact id by its position in `ids`, so arms compare content and not sequences. */
const label = (ids: readonly (number | string)[]) => (value: unknown) => { const at = ids.map(String).indexOf(String(value)); return at < 0 ? value : `fact#${at}`; };
/** Inserts each row (a fenced row through the page-fact writer, a database-only one through insertFact); the ids in input order. */
const insert = async (e: BrainEngine, rows: NewFact[]): Promise<number[]> => {
  const ids: number[] = [];
  for (const row of rows) {
    const fenced = (row as { row_num?: number }).row_num !== undefined;
    ids.push(fenced ? (await e.insertFacts([row as never], { source_id: 'default' })).ids[0]! : (await e.insertFact(row, { source_id: 'default' })).id);
  }
  return ids;
};

parityTest('listDuplicateFactRows lists same-claim active facts in group order and leaves unique, expired and excluded-source facts out', { methods: ['listDuplicateFactRows', 'expireFactsByIds'] }, async (e, b) => strict(b, 'listDuplicateFactRows', async () => {
  const ids = await insert(e, [fact('Dup claim one'), fact('Dup claim one'), fact('Unique claim'), fact('Dup claim one', { source: 'excluded-src' }),
    fact('Expired twin claim'), fact('Expired twin claim'), fact(' DUP\tclaim,  one. ')]);
  await e.expireFactsByIds('default', [ids[5]!]);
  const rows = await e.listDuplicateFactRows(['default'], ['excluded-src']);
  expect(rows.map(r => Number(r.id))).toEqual([ids[0]!, ids[1]!, ids[6]!]); // whitespace, case and punctuation fold into one claim
  expect(rows.map(r => r.fp)).toEqual([ref('Dup claim one').fp, ref('Dup claim one').fp, ref(' DUP\tclaim,  one. ').fp]);
  expect(await e.listDuplicateFactRows(['default'], [])).toHaveLength(4);
  expect(await e.listDuplicateFactRows(['elsewhere'], [])).toEqual([]);
  const at = label(ids);
  return rows.map(r => ({ ...r, id: at(Number(r.id)) }));
}));

parityTest('listFactsOnValidDay lists the active facts that start on a UTC day, with the day their validity ends', { methods: ['listFactsOnValidDay', 'expireFactsByIds'] }, async (e, b) => strict(b, 'listFactsOnValidDay', async () => {
  const ids = await insert(e, [fact('Starts on the day', { valid_from: new Date('2026-03-04T10:30:00Z'), valid_until: new Date('2026-04-01T00:00:00Z') }),
    fact('Starts the next day', { valid_from: new Date('2026-03-05T00:00:00Z') }),
    fact('Expired on the day', { valid_from: new Date('2026-03-04T11:00:00Z') }),
    fact('Day with no end', { valid_from: new Date('2026-03-04T23:59:59Z') })]);
  await e.expireFactsByIds('default', [ids[2]!]);
  const rows = await e.listFactsOnValidDay('default', '2026-03-04');
  expect(rows.map(r => Number(r.id))).toEqual([ids[0]!, ids[3]!]);
  expect(rows.map(r => r.valid_until_day)).toEqual(['2026-04-01', null]);
  expect(await e.listFactsOnValidDay('default', '2026-03-07')).toEqual([]);
  const at = label(ids);
  return rows.map(r => ({ ...r, id: at(Number(r.id)) }));
}));

/**
 * The SQLSTATE of a rejection; a call that throws before it returns a promise, or resolves, is not a rejection. The Postgres arm's
 * driver (postgres.js) serializes the `$2::date` bind with `new Date(day).toISOString()` before the server sees it (as the 7.6
 * horizon case notes), so master's statement there fails with the driver's `RangeError: Invalid Date` for a day JavaScript cannot
 * read (month 13, day 00) and silently rolls a day such as 2026-02-29 over to the next one. Those two outcomes are that one arm's
 * documented difference (`driver`), read as the date cast's 22008; no other arm may leak a RangeError or resolve.
 */
async function rejectionCode(call: () => Promise<unknown>, driver: boolean): Promise<unknown> {
  const pending = call(); // a synchronous throw (a RangeError or a refusal) escapes here and fails the case
  try { await pending; } catch (error) {
    if (error instanceof RangeError) {
      if (driver && /vendor\/postgres\/src\/connection\.js/.test(error.stack ?? '')) return '22008';
      throw new Error(`a raw RangeError escaped: ${error.message}`);
    }
    return (error as { code?: unknown } | null)?.code;
  }
  return driver ? '22008' : 'resolved';
}

parityTest('listFactsOnValidDay rejects a day that is not on the calendar as the date cast does, and serves the real ones', { methods: ['listFactsOnValidDay'] }, async (e, b) => strict(b, 'listFactsOnValidDay', async () => {
  await insert(e, [fact('Leap day fact', { valid_from: new Date('2024-02-29T12:00:00Z') })]);
  const codes: Record<string, unknown> = {};
  for (const day of ['2026-13-01', '2026-00-01', '2026-02-29', '2100-02-29', '2026-04-31', '2026-01-00', '2026-01-32', '0000-01-01']) {
    codes[day] = await rejectionCode(() => e.listFactsOnValidDay('default', day), b === 'postgres');
  }
  expect(codes).toEqual(Object.fromEntries(Object.keys(codes).map(day => [day, '22008']))); // date/time field value out of range
  const leap = await e.listFactsOnValidDay('default', '2024-02-29');
  expect(leap.map(r => r.fact)).toEqual(['Leap day fact']);
  expect(await e.listFactsOnValidDay('default', '2000-02-29')).toEqual([]);
  expect(await e.listFactsOnValidDay('default', '2026-02-28')).toEqual([]);
  return { codes, leap: leap.map(r => r.fact) };
}));

parityTest('listLiveDuplicateRows keeps the named facts that still state the claim, and drops a moved-on or retired copy', { methods: ['listDuplicateFactRows', 'listLiveDuplicateRows', 'expireFactsByIds'] }, async (e, b) => strict(b, 'listLiveDuplicateRows', async () => {
  const ids = await insert(e, [fact('Live dup claim'), fact('  LIVE dup   claim.'), fact('Other claim')]);
  // The lookup key comes from the reference, not from this engine's own listDuplicateFactRows: an engine that writes and
  // accepts the same wrong digest agrees with itself and still fails here.
  const fp = ref('Live dup claim').fp;
  expect((await e.listDuplicateFactRows(['default'], [])).map(r => r.fp)).toEqual([fp, fp]);
  const both = await e.listLiveDuplicateRows('default', ids, 'world', fp);
  expect(both.map(r => r.id)).toEqual([ids[0]!, ids[1]!]);
  expect(await e.listLiveDuplicateRows('default', ids, 'private', fp)).toEqual([]);
  expect(await e.listLiveDuplicateRows('default', ids, 'world', 'not-the-fingerprint')).toEqual([]);
  expect(await e.listLiveDuplicateRows('default', ids, 'world', fp.toUpperCase())).toEqual([]); // the hex is compared as stored
  expect(await e.listLiveDuplicateRows('default', ids, 'world', ref('  LIVE dup   claim.').fp_v1)).toEqual([]); // the legacy form is no key
  expect(await e.listLiveDuplicateRows('default', [], 'world', fp)).toEqual([]);
  await e.expireFactsByIds('default', [ids[1]!]);
  const one = await e.listLiveDuplicateRows('default', ids, 'world', fp);
  expect(one.map(r => r.id)).toEqual([ids[0]!]);
  const at = label(ids);
  return { both: both.map(r => ({ ...r, id: at(r.id) })), one: one.map(r => ({ ...r, id: at(r.id) })) };
}));

parityTest('hasDatabaseOnlyClaim is true only for a database-only fact of that entity with that exact claim', { methods: ['hasDatabaseOnlyClaim'] }, async (e, b) => strict(b, 'hasDatabaseOnlyClaim', async () => {
  await insert(e, [fact('Held in the database'), fact('Held in a fence', { row_num: 1, source_markdown_slug: 'people/a2' } as Partial<NewFact>)]);
  const result = {
    databaseOnly: await e.hasDatabaseOnlyClaim('default', 'people/a2', 'Held in the database'),
    fenced: await e.hasDatabaseOnlyClaim('default', 'people/a2', 'Held in a fence'),
    otherEntity: await e.hasDatabaseOnlyClaim('default', 'people/other', 'Held in the database'),
    otherSource: await e.hasDatabaseOnlyClaim('elsewhere', 'people/a2', 'Held in the database'),
    otherText: await e.hasDatabaseOnlyClaim('default', 'people/a2', 'held in the database'),
  };
  expect(result).toEqual({ databaseOnly: true, fenced: false, otherEntity: false, otherSource: false, otherText: false });
  return result;
}));

parityTest('readLivePageByPath finds the live page recorded at a path and nothing for a deleted page, another source or path', { methods: ['readLivePageByPath', 'putPage', 'softDeletePage'] }, async (e, b) => strict(b, 'readLivePageByPath', async () => {
  const live = await e.putPage('notes/a2-live', page('live'));
  await e.putPage('notes/a2-gone', page('gone'));
  await setPageOrigin(e, b, 'notes/a2-live', { sourceId: 'default', sourcePath: 'notes/a2-live.md' });
  await setPageOrigin(e, b, 'notes/a2-gone', { sourceId: 'default', sourcePath: 'notes/a2-gone.md' });
  await e.softDeletePage('notes/a2-gone', { sourceId: 'default' });
  const found = await e.readLivePageByPath('default', 'notes/a2-live.md');
  expect(found).toEqual({ id: Number(live.id), slug: 'notes/a2-live' });
  expect(await e.readLivePageByPath('default', 'notes/a2-gone.md')).toBeNull();
  expect(await e.readLivePageByPath('default', 'notes/missing.md')).toBeNull();
  expect(await e.readLivePageByPath('elsewhere', 'notes/a2-live.md')).toBeNull();
  return { slug: found!.slug, id: found!.id === Number(live.id) ? 'live-page-id' : found!.id };
}));

parityTest('readSourceCloneRow answers a source\'s checkout path and config, and null for an unknown source', { methods: ['readSourceCloneRow'] }, async (e, b) => strict(b, 'readSourceCloneRow', async () => {
  await createSource(e, b, 'clone-a2', { managed_clone: true }, '/tmp/gbrain-a2-clone');
  const row = await e.readSourceCloneRow('clone-a2');
  expect(row).toEqual({ local_path: '/tmp/gbrain-a2-clone', config: { managed_clone: true } });
  const bare = await e.readSourceCloneRow('default');
  expect(bare!.local_path).toBeNull();
  expect(await e.readSourceCloneRow('no-such-source')).toBeNull();
  return { row, bare };
}));

parityTest('readFactRestorePage returns the live page with its body and the largest fact row it holds, and null for a deleted or missing page', { methods: ['readFactRestorePage', 'putPage', 'softDeletePage'] }, async (e, b) => strict(b, 'readFactRestorePage', async () => {
  const live = await e.putPage('conv/a2-restore', page('restore'));
  await e.putPage('conv/a2-deleted', page('deleted'));
  await insert(e, [fact('Row one', { row_num: 1, source_markdown_slug: 'conv/a2-restore' } as Partial<NewFact>), fact('Row four', { row_num: 4, source_markdown_slug: 'conv/a2-restore' } as Partial<NewFact>)]);
  await e.softDeletePage('conv/a2-deleted', { sourceId: 'default' });
  const found = await e.readFactRestorePage('default', 'conv/a2-restore');
  expect(found).toEqual({ id: Number(live.id), compiled_truth: 'body', max_row: 4 });
  const bare = await e.putPage('conv/a2-bare', page('bare'));
  expect(await e.readFactRestorePage('default', 'conv/a2-bare')).toEqual({ id: Number(bare.id), compiled_truth: 'body', max_row: null });
  expect(await e.readFactRestorePage('default', 'conv/a2-deleted')).toBeNull();
  expect(await e.readFactRestorePage('default', 'conv/a2-missing')).toBeNull();
  expect(await e.readFactRestorePage('elsewhere', 'conv/a2-restore')).toBeNull();
  return { found: { ...found!, id: 'page-id' }, bare: 'no-rows' };
}));

parityTest('listOntologyFactCandidates lists moved ontology observations with their withdrawn, consolidated and duplicate verdicts', { methods: ['listOntologyFactCandidates'] }, async (e, b) => strict(b, 'listOntologyFactCandidates', async () => {
  const ontology = (text: string, extra: Record<string, unknown> = {}) => fact(text, { dimension: 'role', value: text, valid_from: new Date('2026-01-01T00:00:00Z'), ...extra } as Partial<NewFact>);
  const ids = await insert(e, [
    ontology('maintainer', { source: 'notes/provenance', row_num: 1, source_markdown_slug: 'notes/fence', expired_at: new Date('2026-01-02T03:04:05Z') }),
    ontology('reviewer', { source: 'notes/provenance', row_num: 2, source_markdown_slug: 'notes/fence' }),
    ontology('control: still in its own provenance', { source: 'notes/provenance', source_markdown_slug: 'notes/provenance' }),
    ontology('control: conversation slot', { source: `${EXTRACTOR}:x`, row_num: 3, source_markdown_slug: 'notes/fence' }),
    fact('control: no dimension', { source: 'notes/provenance', row_num: 4, source_markdown_slug: 'notes/fence' } as Partial<NewFact>),
  ]);
  const rows = await e.listOntologyFactCandidates(['default']);
  expect(rows.map(r => Number(r.id))).toEqual([ids[0]!, ids[1]!]);
  expect(rows.map(r => r.withdrawn)).toEqual([false, false]);
  expect(await e.listOntologyFactCandidates(['elsewhere'])).toEqual([]);
  const at = label(ids);
  return rows.map(r => ({ ...r, id: at(Number(r.id)), expired_at: r.expired_at === null ? null : '<expired>', row_num: r.row_num === null ? null : Number(r.row_num) }));
}));

parityTest('listExtractorFactsForClassification lists expired fenceless extractor facts of a page with their page evidence', { methods: ['listExtractorFactsForClassification', 'expireAndDetachFact', 'putPage'] }, async (e, b) => strict(b, 'listExtractorFactsForClassification', async () => {
  await e.putPage('conv/a2-extract', page('extract'));
  const ids = await insert(e, [
    fact('Expired extractor claim', { source: `${EXTRACTOR}:v2`, row_num: 1, source_markdown_slug: 'conv/a2-extract' } as Partial<NewFact>),
    fact('Active extractor claim', { source: `${EXTRACTOR}:v2`, row_num: 2, source_markdown_slug: 'conv/a2-extract' } as Partial<NewFact>),
    fact('Expired elsewhere claim', { source: `${EXTRACTOR}:v2`, row_num: 1, source_markdown_slug: 'conv/a2-other' } as Partial<NewFact>),
    fact('Expired hand-written claim', { source: 'a2', row_num: 3, source_markdown_slug: 'conv/a2-extract' } as Partial<NewFact>),
  ]);
  for (const id of [ids[0]!, ids[2]!, ids[3]!]) await e.expireAndDetachFact('default', id);
  const all = await e.listExtractorFactsForClassification(['default'], null);
  expect(all.map(r => Number(r.id))).toEqual([ids[0]!, ids[2]!]);
  const one = await e.listExtractorFactsForClassification(['default'], 'conv/a2-extract');
  expect(one.map(r => Number(r.id))).toEqual([ids[0]!]);
  expect(one[0]).toMatchObject({ page_deleted: false, withdrawn: false, active_duplicate: false, fence_history: true, receipt: null, superseded: false });
  expect(all[1]).toMatchObject({ page_id: null, page_deleted: false, fence_history: false });
  expect(await e.listExtractorFactsForClassification(['default'], 'conv/a2-nothing')).toEqual([]);
  expect(await e.listExtractorFactsForClassification(['elsewhere'], null)).toEqual([]);
  expect(all.map(r => r.fingerprint)).toEqual([ref('Expired extractor claim').fp, ref('Expired elsewhere claim').fp]);
  const at = label(ids);
  const shape = (r: (typeof all)[number]) => ({ ...r, id: at(Number(r.id)), expired_at: '<expired>', page_id: r.page_id === null ? null : 'page-id' });
  return { all: all.map(shape), one: one.map(shape) };
}));

/** One committed `submit_job` request for `slug` whose intent carries `previewHash`; returns its request id. */
async function committedRestore(e: BrainEngine, b: string, requestId: string, slug: string, previewHash: string): Promise<void> {
  const keys = ['principal:local_cli:a2-writer', 'brain'];
  const native = b === 'rust' ? (e as RustEngine).openStore('listCommittedRestorePages').brain : e;
  const source = native === e ? await e.readSourceMembership('default') : await native.readSourceState('default');
  await native.lockPersistenceCounters(keys);
  const row = await native.insertWriteRequest({
    principalKind: 'local_cli', principalId: 'a2-writer', requestId, operation: 'submit_job', sourceId: 'default', sourceIncarnation: source!.incarnation, pageId: null, slug,
    worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: 'restore', preview_hash: previewHash }, authority: { scopes: ['write'] },
    intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: keys,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  const token = 'c0000000-0000-4000-8000-0000000000c2';
  if (b === 'rust') await native.stampWriteClaim({ id: row.id, token, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) });
  else await native.stampWriteClaim(row.id, token, 60_000, JSON.stringify({ phase: 'parity' }));
  await native.completeWriteRow({ id: row.id, state: 'committed', outcome: { ok: true }, errorCode: null, errorMessage: null, consumerVersion: 'parity', consumerHostId: null,
    errorDetail: null, resultBytes: 1200, counterKeys: keys, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false });
}

parityTest('listCommittedRestorePages lists the pages whose restore committed under this preview or one of the named requests', { methods: ['listCommittedRestorePages'] }, async (e, b) => strict(b, 'listCommittedRestorePages', async () => {
  const mine = 'a0000000-0000-4000-8000-0000000000a1';
  const other = 'a0000000-0000-4000-8000-0000000000a2';
  const named = 'a0000000-0000-4000-8000-0000000000a3';
  await committedRestore(e, b, mine, 'conv/a2-one', 'hash-a');
  await committedRestore(e, b, other, 'conv/a2-two', 'hash-b');
  await committedRestore(e, b, named, 'conv/a2-three', 'hash-c');
  const byHash = await e.listCommittedRestorePages(['default'], ['conv/a2-one', 'conv/a2-two', 'conv/a2-three'], 'hash-a', []);
  expect(byHash).toEqual([{ source_id: 'default', slug: 'conv/a2-one' }]);
  const byRequest = await e.listCommittedRestorePages(['default'], ['conv/a2-one', 'conv/a2-three'], 'hash-none', [named]);
  expect(byRequest).toEqual([{ source_id: 'default', slug: 'conv/a2-three' }]);
  expect(await e.listCommittedRestorePages(['default'], ['conv/a2-two'], 'hash-a', [])).toEqual([]);
  expect(await e.listCommittedRestorePages(['elsewhere'], ['conv/a2-one'], 'hash-a', [])).toEqual([]);
  return { byHash, byRequest };
}));

/** Seeds one retirement of fact `id` by a fact_fence generation of `page:<slug>`: the ledger rows no typed writer reaches. */
async function seedRetirement(e: BrainEngine, b: string, slug: string, preimages: Array<Record<string, unknown>>): Promise<void> {
  const owner = `page:${slug}`;
  if (b === 'rust') {
    const brain = (e as RustEngine).openStore('listUnwithdrawnFacts').brain;
    await brain.activateGenerationRows({ sourceId: 'default', kind: 'fact_fence', ownerKey: owner }, null,
      { generation: 1, operationId: 'a2-fixture', inputPin: 'pin', inputSize: 1, completeness: '{}', setHash: 'set', restoreOf: null, locator: null },
      preimages.map(preimage => ({ item_key: `fact:${preimage.id}`, identity_hash: 'identity', action: 'retired', preimage })));
    return;
  }
  const [generation] = await e.executeRaw<{ id: number }>(`INSERT INTO derived_generations(source_id,kind,owner_key,generation,state,operation_id,input_pin,input_size,completeness,item_set_hash)
    VALUES ('default','fact_fence',$1,1,'live','a2-fixture','pin',1,'{}','set') RETURNING id`, [owner]);
  for (const preimage of preimages) await e.executeRaw(`INSERT INTO derived_generation_items(generation_id,item_key,identity_hash,action,preimage) VALUES ($1,$2,'identity','retired',$3::text::jsonb)`,
    [generation!.id, `fact:${preimage.id}`, JSON.stringify(preimage)]);
}

parityTest('listUnwithdrawnFacts lists an expired unnumbered fact a fence generation retired, and nothing for a held, active or edited one', { methods: ['listUnwithdrawnFacts', 'expireAndDetachFact', 'putPage'] }, async (e, b) => strict(b, 'listUnwithdrawnFacts', async () => {
  await e.putPage('notes/a2-fenced', page('fenced'));
  const ids = await insert(e, [
    fact('Retired by the fence', { row_num: 1, source_markdown_slug: 'notes/a2-fenced' } as Partial<NewFact>),
    fact('Retired but still active', { row_num: 2, source_markdown_slug: 'notes/a2-fenced' } as Partial<NewFact>),
    fact('Retired then edited', { row_num: 3, source_markdown_slug: 'notes/a2-fenced' } as Partial<NewFact>),
  ]);
  const preimage = (id: number, row: number, text: string) => ({ id, row_num: row, fact: text, visibility: 'world', expired_at: null, valid_until: null,
    superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/a2', attributed_to: 'user' });
  await seedRetirement(e, b, 'notes/a2-fenced', [preimage(ids[0]!, 1, 'Retired by the fence'), preimage(ids[1]!, 2, 'Retired but still active'), preimage(ids[2]!, 3, 'The text the ledger saw')]);
  for (const id of [ids[0]!, ids[2]!]) await e.expireAndDetachFact('default', id);
  const rows = await e.listUnwithdrawnFacts(['default'], null, 'fact_fence');
  expect(rows.map(r => Number(r.id))).toEqual([ids[0]!]);
  expect(rows[0]).toMatchObject({ slug: 'notes/a2-fenced', withdrawn: false, active_duplicate: false, page_deleted: false, superseded: false });
  expect(await e.listUnwithdrawnFacts(['default'], 'notes/a2-other', 'fact_fence')).toEqual([]);
  expect(await e.listUnwithdrawnFacts(['default'], 'notes/a2-fenced', 'take_fence')).toEqual([]);
  expect(await e.listUnwithdrawnFacts(['elsewhere'], null, 'fact_fence')).toEqual([]);
  expect(rows.map(r => r.fingerprint)).toEqual([ref('Retired by the fence').fp]);
  const at = label(ids);
  return rows.map(r => ({ ...r, id: at(Number(r.id)), generation_id: 'generation', retired_at: '<now>', expired_at: '<now>', page_id: r.page_id === null ? null : 'page-id',
    preimage: { ...r.preimage, id: at(r.preimage.id) }, generation: Number(r.generation) }));
}));

// A retirement whose preimage holds `"id": null` reads `(preimage->>'id')::bigint` as NULL: it joins no fact and adds no candidate, and the
// valid retirement beside it still lists. An id the cast refuses (`"abc"`) still fails the whole scan with the SQL cast error.
parityTest('listUnwithdrawnFacts skips a retirement whose preimage id is null and still lists the valid one, and a malformed id still fails the scan', { methods: ['listUnwithdrawnFacts', 'expireAndDetachFact', 'putPage'] }, async (e, b) => strict(b, 'listUnwithdrawnFacts', async () => {
  const kept = 'notes/a2-null-id', nullOnly = 'notes/a2-null-id-only';
  await e.putPage(kept, page(kept));
  await e.putPage(nullOnly, page(nullOnly));
  const ids = await insert(e, [fact('Retired beside a null id', { row_num: 1, source_markdown_slug: kept } as Partial<NewFact>)]);
  const preimage = (id: unknown, text: string, slug: string) => ({ id, row_num: 1, fact: text, visibility: 'world', expired_at: null, valid_until: null,
    superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/a2', attributed_to: 'user', source_markdown_slug: slug });
  await seedRetirement(e, b, kept, [preimage(null, 'Retired beside a null id', kept), preimage(ids[0]!, 'Retired beside a null id', kept)]);
  await seedRetirement(e, b, nullOnly, [preimage(null, 'Retired with a null id alone', nullOnly)]);
  await e.expireAndDetachFact('default', ids[0]!);
  const rows = await e.listUnwithdrawnFacts(['default'], null, 'fact_fence');
  expect(rows.map(r => Number(r.id))).toEqual([ids[0]!]);
  expect(await e.listUnwithdrawnFacts(['default'], nullOnly, 'fact_fence')).toEqual([]);
  const at = label(ids);
  const listed = rows.map(r => ({ id: at(Number(r.id)), slug: r.slug, withdrawn: r.withdrawn }));
  // A text the bigint cast refuses is still the error of the whole scan, as the statement's cast is.
  await seedRetirement(e, b, 'notes/a2-bad-id', [preimage('abc', 'Retired with a malformed id', 'notes/a2-bad-id')]);
  const refused = await e.listUnwithdrawnFacts(['default'], null, 'fact_fence').then(() => null, (error: unknown) => ({ code: (error as { code?: unknown }).code ?? null, message: error instanceof Error ? error.message : String(error) }));
  expect(refused).toEqual({ code: '22P02', message: 'invalid input syntax for type bigint: "abc"' });
  return { listed, refused };
}));

// A page that lost history (a version prune stamps `pages.version_history_gap_at`) reads `history_gap` true beside a page that did not, and a fence
// with no page row at all reads false for both page flags (`IS NOT NULL` over the LEFT JOIN is never null).
parityTest('listUnwithdrawnFacts reports history_gap for a page whose versions were pruned, and not for a page that kept them', { methods: ['listUnwithdrawnFacts', 'pruneHoldingPageVersions', 'createVersion', 'expireAndDetachFact', 'putPage'], timeout: 180_000 }, async (e, b) => strict(b, 'listUnwithdrawnFacts', async () => {
  const pruned = 'memory/unattributed', kept = 'notes/a2-history-kept', pageless = 'notes/a2-no-page';
  await e.putPage(pruned, page(pruned));
  await e.putPage(kept, page(kept));
  const pageId = (await e.readPageSnapshot(pruned, { sourceId: 'default' }))!.page.id;
  for (let i = 0; i < LARGE_PAGE_VERSIONS_KEPT + HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE + 1; i++) await e.createVersion(pruned, { sourceId: 'default' });
  const ids = await insert(e, [
    fact('Retired on a pruned page', { row_num: 1, source_markdown_slug: pruned }), fact('Retired on a page that kept its versions', { row_num: 1, source_markdown_slug: kept }),
    fact('Retired where no page row exists', { row_num: 1, source_markdown_slug: pageless }),
  ]);
  const preimage = (id: number, slug: string, text: string) => ({ id, row_num: 1, fact: text, visibility: 'world', expired_at: null, valid_until: null,
    superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/a2', attributed_to: 'user', source_markdown_slug: slug });
  await seedRetirement(e, b, pruned, [preimage(ids[0]!, pruned, 'Retired on a pruned page')]);
  await seedRetirement(e, b, kept, [preimage(ids[1]!, kept, 'Retired on a page that kept its versions')]);
  await seedRetirement(e, b, pageless, [preimage(ids[2]!, pageless, 'Retired where no page row exists')]);
  for (const id of ids) await e.expireAndDetachFact('default', id);
  const before = await e.listUnwithdrawnFacts(['default'], null, 'fact_fence');
  expect(await e.pruneHoldingPageVersions(Number(pageId))).toBe(HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE);
  const rows = await e.listUnwithdrawnFacts(['default'], null, 'fact_fence');
  const flags = (list: typeof rows) => list.map(r => ({ fact: label(ids)(Number(r.id)), slug: r.slug, page_deleted: r.page_deleted, history_gap: r.history_gap }));
  const out = { before: flags(before), after: flags(rows) };
  const gapOf = (list: typeof rows, slug: string) => list.find(r => r.slug === slug)?.history_gap;
  expect([gapOf(before, pruned), gapOf(before, kept), gapOf(before, pageless)]).toEqual([false, false, false]);
  expect([gapOf(rows, pruned), gapOf(rows, kept), gapOf(rows, pageless)]).toEqual([true, false, false]);
  return out;
}));
