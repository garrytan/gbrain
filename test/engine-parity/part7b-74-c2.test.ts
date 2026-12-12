/**
 * Part 7b (7.4, group c2) parity: readRepairBusyRows, readReindexSpendInputs and listFactRowsByIds on PGLite, Postgres
 * and the Rust store. Each case owns a positive effect and a control, reached through the public BrainEngine surface;
 * `strict` turns a typed refusal into a failure, and the afterAll check demands that every selected arm reached every member.
 */
import { afterAll, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { MARKDOWN_CHUNKER_VERSION } from '../../src/core/chunkers/recursive.ts';
import { loadRepairBusySet, repairBusy } from '../../src/core/persistence/repair-busy.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { requireReindexConsent } from '../../src/core/reindex-consent.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { OperationError } from '../../src/core/ops/contract.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readRepairBusyRows', 'readReindexSpendInputs', 'listFactRowsByIds', 'readOpCheckpointRecord'] as const;

async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const id = (n: number) => `b0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
async function incarnationOf(e: BrainEngine, backend: string): Promise<string> {
  return strict(backend, 'setup', async () => (await e.readSourceMembership('default'))!.incarnation);
}
/** Admits queued requests of `operation` on `default`, one per `[slug, intent]`; returns their row ids by slug. */
async function admit(e: BrainEngine, backend: string, operation: string, first: number, items: ReadonlyArray<[string, Record<string, unknown>]>): Promise<Record<string, string>> {
  return strict(backend, 'setup', async () => {
    const key = `c2-${operation}-${first}`;
    // The Rust engine serves lockPersistenceCounters through the store handle only (journal-group-direct.test.ts does the same).
    if (backend === 'rust') await (e as unknown as RustEngine).openStore('insertWriteRequestGroup').brain.lockPersistenceCounters([key]);
    else await e.lockPersistenceCounters([key]);
    const rows = await e.insertWriteRequestGroup({ principalKind: 'local_cli', principalId: 'c2', operation, sourceId: 'default',
      sourceIncarnation: await incarnationOf(e, backend), worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'c2' }, admitterVersion: 'c2',
      admitterHostId: null, counterKeys: [key], items: items.map(([slug, intent], i) => ({ requestId: id(first + i), pageId: null, slug, digest: `d${first + i}`, intent,
        intentBytes: 10, terminalReservation: 1000, clientRequestId: null })) });
    return Object.fromEntries(rows.map((r, i) => [items[i]![0], r.id]));
  });
}
const checkpoint = (e: BrainEngine, backend: string, op: string, fingerprint: string, keys: readonly unknown[]) =>
  strict(backend, 'setup', () => e.insertOpCheckpointIfAbsent(op, fingerprint, keys));

parityTest('readRepairBusyRows lists a source\'s open requests by admission and honours the excluded ids and the sync-only filter', { methods: ['readRepairBusyRows'] }, async (e, backend) => {
  const inc = await incarnationOf(e, backend);
  const plain = await admit(e, backend, 'put', 1, [['notes/plain', { path: 'plain.md', sourcePath: 'src/plain.md' }], ['notes/sync', { kind: 'managed_sync_import', path: 'sync.md' }]]);
  await admit(e, backend, 'submit_job', 3, [['notes/job', {}]]);
  await admit(e, backend, 'put', 4, [['notes/rename', { path: 'new.md', renameFrom: { slug: 'notes/old', sourcePath: 'old.md' } }], ['notes/kindless', { kind: 'managedXsyncY', path: 'wild.md' }]]);
  const slugs = (rows: { pending: { slug: string | null }[] }) => rows.pending.map(r => r.slug);
  const all = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', inc));
  expect(slugs(all)).toEqual(['notes/plain', 'notes/sync', 'notes/job', 'notes/rename', 'notes/kindless']);
  expect(all.pending[0]).toEqual({ slug: 'notes/plain', path: 'plain.md', source_path: 'src/plain.md', rename_slug: null, rename_source_path: null });
  expect(all.pending[3]).toEqual({ slug: 'notes/rename', path: 'new.md', source_path: null, rename_slug: 'notes/old', rename_source_path: 'old.md' });
  const syncOnly = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', inc, { ignoreNonSyncQueued: true }));
  expect(slugs(syncOnly)).toEqual(['notes/sync', 'notes/job', 'notes/rename', 'notes/kindless']); // 'managed_sync_%' treats each _ as any one character
  const excluded = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', inc, { excludeIds: [plain['notes/plain']!.toUpperCase(), plain['notes/plain']!, id(99)], ignoreNonSyncQueued: false }));
  expect(slugs(excluded)).toEqual(['notes/sync', 'notes/job', 'notes/rename', 'notes/kindless']);
  // `::uuid[]` reads the unhyphenated and braced spellings as the same id, and refuses text that is not a uuid with its 22P02 and message.
  const spelled = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', inc, { excludeIds: [plain['notes/plain']!.replaceAll('-', ''), `{${plain['notes/sync']!.toUpperCase()}}`] }));
  expect(slugs(spelled)).toEqual(['notes/job', 'notes/rename', 'notes/kindless']);
  const notUuid = await settleRejectionExact(() => e.readRepairBusyRows('default', inc, { excludeIds: [plain['notes/plain']!, 'nope'] }));
  expect(notUuid).toEqual({ rejected: true, code: '22P02', message: 'invalid input syntax for type uuid: "nope"' });
  const other = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('no-such-source', inc));
  expect(other).toEqual({ pending: [], cursors: [], held: [] }); // control: another source's busy set is empty
  return { all, syncOnly: slugs(syncOnly), excluded: slugs(excluded), spelled: slugs(spelled), notUuid, other };
});

parityTest('readRepairBusyRows reads the open sync cursors of one incarnation and the held paths only while a cursor is open', { methods: ['readRepairBusyRows'] }, async (e, backend) => {
  const inc = await incarnationOf(e, backend);
  await checkpoint(e, backend, 'sync-hold', 'h1', [{ source_id: 'default', incarnation: inc, path: 'x.md' }]);
  const closed = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', inc));
  expect(closed.held).toEqual([]); // no cursor is open, so the holds are not read
  const cursor = (run: string, index: unknown, done: unknown, incarnation = inc) => [{ runId: run, index, sourceId: 'default', incarnation, done }];
  await checkpoint(e, backend, 'managed-sync', 'c2', cursor('r-open', 3, false));
  await checkpoint(e, backend, 'managed-sync', 'c1', cursor('r-null', 7, null));
  await checkpoint(e, backend, 'managed-sync', 'c3', cursor('r-done', 1, true));
  await checkpoint(e, backend, 'managed-sync', 'c4', cursor('r-text', 1, 'true'));
  await checkpoint(e, backend, 'managed-sync', 'c5', cursor('r-stale', 1, false, 'stale-incarnation'));
  await checkpoint(e, backend, 'sync-hold', 'h0', [{ source_id: 'default', incarnation: inc }]);
  await checkpoint(e, backend, 'sync-hold', 'h2', [{ source_id: 'default', incarnation: 'stale-incarnation', path: 'y.md' }]);
  await checkpoint(e, backend, 'sync-hold', 'H3', [{ source_id: 'default', incarnation: inc, path: 'z.md' }]);
  const open = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', inc));
  expect(open.cursors).toEqual([{ run_id: 'r-null', index: '7' }, { run_id: 'r-open', index: '3' }]); // by fingerprint; the index reads as text
  expect(open.held).toEqual(['z.md', 'x.md']); // byte order: 'H3' sorts before 'h1'
  const stale = await strict(backend, 'readRepairBusyRows', () => e.readRepairBusyRows('default', 'stale-incarnation'));
  expect(stale.cursors).toEqual([{ run_id: 'r-stale', index: '1' }]);
  expect(stale.held).toEqual(['y.md']);
  return { closed, open, stale };
});

const entry = (path: string, slug: string, extra: Record<string, unknown> = {}) => ({ path, slug, sourcePath: `src/${path}`, ...extra });
parityTest('loadRepairBusySet builds the busy set from the typed rows and the sync manifest, in a transaction too', { methods: ['readRepairBusyRows', 'readOpCheckpointRecord'] }, async (e, backend) => {
  const inc = await incarnationOf(e, backend);
  await admit(e, backend, 'put', 1, [['notes/open', { path: 'open.md' }]]);
  await checkpoint(e, backend, 'managed-sync', 'c1', [{ runId: 'run-1', index: 1, sourceId: 'default', incarnation: inc, done: false }]);
  await checkpoint(e, backend, 'sync-hold', 'h1', [{ source_id: 'default', incarnation: inc, path: 'held.md' }]);
  await checkpoint(e, backend, 'managed-sync-manifest', 'run-1', [entry('done.md', 'notes/done'), entry('held.md', 'notes/held'), entry('later.md', 'notes/later', { renameFrom: { sourcePath: 'src/was.md', slug: 'notes/was' } })]);
  const read = async (engine: BrainEngine, sourceId = 'default') => strict(backend, 'readOpCheckpointRecord', async () => {
    const set = await strict(backend, 'readRepairBusyRows', () => loadRepairBusySet(engine, sourceId, inc));
    return { unknown: set.unknown, paths: [...set.paths].sort(), slugs: [...set.slugs].sort() };
  });
  const direct = await read(e);
  expect(direct).toEqual({ unknown: null, paths: ['later.md', 'open.md', 'src/later.md', 'src/was.md'], slugs: ['notes/later', 'notes/open', 'notes/was'] });
  const viaTransaction = await e.transaction(tx => read(tx));
  expect(viaTransaction).toEqual(direct); // a transaction reads through its own engine
  await checkpoint(e, backend, 'managed-sync', 'c2', [{ runId: 'run-missing', index: 0, sourceId: 'default', incarnation: inc, done: false }]);
  const unreadable = await read(e);
  expect(unreadable.unknown).toContain('the manifest of sync run run-missing is missing'); // fails closed: every candidate is busy
  expect(repairBusy(await loadRepairBusySet(e, 'default', inc), { path: 'anything.md' })).toBe(true);
  const none = await read(e, 'no-such-source');
  expect(none.paths).toEqual([]); // control: the other source has no cursor and no request
  return { direct, viaTransaction, unreadable, none };
});

parityTest('readReindexSpendInputs counts the live markdown pages that lag or never decided their contextual mode, by type', { methods: ['readReindexSpendInputs'] }, async (e, backend) => {
  const page = (title: string, compiled_truth: string, timeline = '', type = 'note') => ({ type, title, compiled_truth, timeline } as never);
  await strict(backend, 'setup', async () => {
    await e.putPage('notes/rs-undecided', page('A', 'alpha body', '- 2026-01-01: one'));
    await e.putPage('notes/rs-current', page('B', 'beta body here'));
    await e.putPage('notes/rs-multibyte', page('C', 'héllo wörld ✓'));
    await e.putPage('people/rs-person', page('D', 'delta person', '', 'person'));
    await e.putPage('notes/rs-gone', page('E', 'gone body'));
    await e.updatePageContextualRetrievalState('notes/rs-current', 'default', 'title', 'gen-1');
    await e.softDeletePage('notes/rs-gone');
  });
  const everything = await strict(backend, 'readReindexSpendInputs', () => e.readReindexSpendInputs(MARKDOWN_CHUNKER_VERSION, null));
  const notes = await strict(backend, 'readReindexSpendInputs', () => e.readReindexSpendInputs(MARKDOWN_CHUNKER_VERSION, 'note'));
  const people = await strict(backend, 'readReindexSpendInputs', () => e.readReindexSpendInputs(MARKDOWN_CHUNKER_VERSION, 'person'));
  const nobody = await strict(backend, 'readReindexSpendInputs', () => e.readReindexSpendInputs(MARKDOWN_CHUNKER_VERSION, 'no-such-type'));
  // A freshly written page holds chunker version 0 on every arm, so it lags and counts whether or not its mode is decided (a page
  // current at the chunker version cannot be set up on Rust: setProjectionChunkerVersion is not served there). Counted: the two
  // notes with a decided and an undecided mode (10 + 17 and 14 chars), the multibyte note (13 characters, not bytes) and the
  // person (12); the soft-deleted page and the other types do not count.
  expect(everything).toEqual({ pages: 4, chars: 10 + 17 + 14 + 13 + 12 });
  expect(notes).toEqual({ pages: 3, chars: 10 + 17 + 14 + 13 });
  expect(people).toEqual({ pages: 1, chars: 12 });
  expect(nobody).toEqual({ pages: 0, chars: 0 });
  return { everything, notes, people, nobody };
});

const FENCE_COLUMNS = ['row_num', 'source_markdown_slug', 'event_type', 'dimension', 'value', 'value_hash', 'dim_status'] as const;
const GENERATED_IDS = new Set(['id', 'superseded_by', 'consolidated_into']);
parityTest('listFactRowsByIds returns whole rows with the SQL fence columns and nulls, by id, within the named sources', { methods: ['listFactRowsByIds'] }, async (e, backend) => {
  const fact = (text: string, extra: Record<string, unknown> = {}) => ({ fact: text, entity_slug: 'people/c2-facts', source: 'c2', kind: 'fact', visibility: 'world', attributed_to: 'user', ...extra }) as never;
  const { fenced, plain, elsewhere } = await strict(backend, 'setup', async () => {
    await createSource(e, backend, 'other-c2');
    const [fenced] = (await e.insertFacts([fact('A fenced fact.', { row_num: 3, source_markdown_slug: 'notes/c2-page' })], { source_id: 'default' })).ids;
    const plain = (await e.insertFact(fact('A database-only fact.'), { source_id: 'default' })).id;
    const elsewhere = (await e.insertFact(fact('Another source.'), { source_id: 'other-c2' })).id;
    return { fenced: Number(fenced), plain: Number(plain), elsewhere: Number(elsewhere) };
  });
  const rows = await strict(backend, 'listFactRowsByIds', () => e.listFactRowsByIds(['default'], [plain, elsewhere, 999_999, fenced]));
  expect(rows.map(r => Number(r.id))).toEqual([fenced, plain].sort((a, b) => a - b)); // by id; the missing id and the other source's fact are absent
  const byId = new Map(rows.map(r => [Number(r.id), r as unknown as Record<string, unknown>]));
  for (const row of rows) for (const column of FENCE_COLUMNS) expect(column in row, `missing SQL column ${column}`).toBe(true);
  expect(byId.get(fenced)!.row_num).toBe(3);
  expect(byId.get(fenced)!.source_markdown_slug).toBe('notes/c2-page');
  for (const column of ['event_type', 'dimension', 'value', 'value_hash'] as const) expect(byId.get(plain)![column], column).toBeNull();
  expect(byId.get(plain)!.row_num).toBeNull(); // a database-only fact has no fence cells
  expect(byId.get(plain)!.source_markdown_slug).toBeNull();
  expect(await strict(backend, 'listFactRowsByIds', () => e.listFactRowsByIds(['missing-source'], [fenced, plain]))).toEqual([]);
  const other = await strict(backend, 'listFactRowsByIds', () => e.listFactRowsByIds(['other-c2'], [fenced, plain, elsewhere]));
  expect(other.map(r => Number(r.id))).toEqual([elsewhere]);
  const stable = rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, GENERATED_IDS.has(k) ? (v == null ? v : '<id>') : v instanceof Date ? '<date>' : v])));
  return { stable, other: other.length };
});

/** The consent text a reindex shows (the refusal JSON with its model and cost lines), or the run's plan when it would not ask. */
async function reindexQuote(e: BrainEngine, backend: string, args: string[], type: string | null, target: number): Promise<unknown> {
  try {
    const granted = await requireReindexConsent(e, { args, type, target, interactive: false });
    return { granted: granted === null ? null : { plan: granted.plan, cap_usd: granted.auth.cap_usd, via: granted.auth.via } };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`requireReindexConsent: typed refusal is a parity failure on ${backend}`);
    if (!(error instanceof OperationError)) throw error;
    return { refused: error.toJSON(), consent: (error as { consent?: unknown }).consent ?? null };
  }
}

parityTest('the reindex consent text names the same pages, model, cost and cap on every arm', { methods: ['readReindexSpendInputs'] }, async (e, backend) => {
  const page = (compiled_truth: string, type = 'note') => ({ type, title: 'T', compiled_truth, timeline: '' } as never);
  await strict(backend, 'setup', async () => {
    await e.putPage('notes/rq-one', page('Body of the first note, long enough to cost a little.'));
    await e.putPage('notes/rq-two', page('A second note with héllo wörld ✓ in it.'));
    await e.putPage('people/rq-person', page('A person page.', 'person'));
  });
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-fake-reindex-parity' } });
  try {
    // Each quote runs readReindexSpendInputs; `reached` records it once a quote returns or refuses as a consent ask.
    const quote = async (args: string[], type: string | null, target: number) => {
      const out = await reindexQuote(e, backend, args, type, target);
      reached.add(`${backend}:readReindexSpendInputs`);
      return out;
    };
    const ask = await quote(['--markdown'], null, 3);
    const people = await quote(['--markdown', '--type', 'person'], 'person', 1);
    const limited = await quote(['--markdown', '--limit', '2'], null, 2);
    const capped = await quote(['--markdown', '--max-usd', '0.0000000001'], null, 3);
    await strict(backend, 'setup', () => e.setConfig('pricing.overrides', JSON.stringify({ 'openai:text-embedding-3-small': 0.5 })));
    const custom = await quote(['--markdown'], null, 3);
    const approved = await quote(['--markdown', '--yes'], null, 3);
    for (const [label, value] of Object.entries({ ask, people, limited, custom })) {
      expect((value as { refused?: { code?: string } }).refused?.code, label).toBe('confirmation_required');
    }
    expect((capped as { refused?: { code?: string } }).refused?.code).toBe('cost_cap_exceeded');
    expect(JSON.stringify(custom)).toContain('custom rate $0.50');
    // `--yes` is granted outright: a refusal would carry `refused`, not `granted`, and must not pass for approval.
    expect(approved).toMatchObject({ granted: { via: 'yes', plan: { pages: 3 } } });
    expect((approved as { refused?: unknown }).refused).toBeUndefined();
    return { ask, people, limited, capped, custom, approved };
  } finally {
    resetGateway();
  }
});
