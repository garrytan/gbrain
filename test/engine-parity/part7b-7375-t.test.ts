/**
 * Part 7b (7.5 takes, versions and receipt reads) parity: the ten members of group t answer the same on every engine arm.
 * Each case owns a positive effect and a control, reached through the public BrainEngine surface; seeds that no typed member
 * can write (a journal request, an accepted trust proposal) go through the fixture seams the other parity files use.
 * The strict wrapper turns an `engine_capability_missing` refusal into a failure and the afterAll proves every arm reached every member.
 */
import { afterAll, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { seedHostBinding, seedSourceBinding } from './persistence-fixtures.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { withWriteAttribution } from '../../src/core/persistence/attribution.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listAcceptedTakeRemovals', 'listTakePointers', 'listTakeSupersedeReceipts', 'listTakeSupersessionCandidates', 'readTakeRowTier',
  'readArchivedVersionBody', 'readVersionContent', 'listRetainedVersionBodies', 'readConfigForUpdate', 'readContentReceiptBinding'] as const;
const onlyMember = process.env.PART7B_T_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
afterAll(() => { const expected = onlyMember ? [onlyMember] : MEMBERS; for (const backend of selected()) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

/** The store behind a Rust arm, for the seeds no typed member writes. */
const native = (e: BrainEngine, backend: string) => backend === 'rust' ? (e as RustEngine).openStore('part7b-7375-t seed').brain : null;
const note = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '' });
const PRINCIPAL = { kind: 'local_cli' as const, id: 'part7b-t-writer' };
const KEYS = ['principal:local_cli:part7b-t-writer', 'brain'];
const TOKEN = 'c0000000-0000-4000-8000-0000000000c7';

/** A page with takes rows 1..n (`take(row)` shapes each), through the typed members. */
async function pageWithTakes(e: BrainEngine, slug: string, takes: Array<{ claim: string; active?: boolean; source?: string }>, sourceId?: string): Promise<number> {
  const page = await e.putPage(slug, note(slug, 'body'), sourceId ? { sourceId } : undefined);
  await e.addTakesBatch(takes.map((t, i) => ({ page_id: Number(page.id), row_num: i + 1, claim: t.claim, kind: 'fact' as const, holder: 'part7b-t', active: t.active ?? true, ...(t.source ? { source: t.source } : {}) })));
  return Number(page.id);
}

/** A journal request in the given state: queued, or committed with `outcome` when one is given. */
async function journal(e: BrainEngine, backend: string, spec: { operation: string; sourceId?: string; pageId?: number | null; slug?: string; intent?: unknown; outcome?: unknown }): Promise<string> {
  const sourceId = spec.sourceId ?? 'default';
  const brain = native(e, backend) ?? e;
  const source = backend === 'rust' ? await brain.readSourceState(sourceId) : await e.readSourceMembership(sourceId);
  await brain.lockPersistenceCounters(KEYS);
  const row = await brain.insertWriteRequest({
    principalKind: PRINCIPAL.kind, principalId: PRINCIPAL.id, requestId: randomUUID(), operation: spec.operation, sourceId, sourceIncarnation: source!.incarnation,
    pageId: spec.pageId ?? null, slug: spec.slug ?? null, worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: spec.intent ?? { kind: spec.operation },
    authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null,
    counterKeys: KEYS, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  if (spec.outcome !== undefined) {
    if (backend === 'rust') await brain.stampWriteClaim({ id: row.id, token: TOKEN, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) });
    else await brain.stampWriteClaim(row.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await brain.completeWriteRow({
      id: row.id, state: 'committed', outcome: spec.outcome, errorCode: null, errorMessage: null, consumerVersion: 'parity', consumerHostId: null, errorDetail: null,
      resultBytes: 1200, counterKeys: KEYS, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false,
    });
  }
  return row.id;
}

/** Registers the source and answers its incarnation (the Rust arm reads it from the store: its engine serves no readSourceState). */
async function seedSource(e: BrainEngine, backend: string, id: string): Promise<string> {
  await createSource(e, backend as Parameters<typeof createSource>[1], id);
  const brain = native(e, backend);
  const state = brain ? await brain.readSourceState(id) : await e.readSourceState(id);
  return String(state!.incarnation);
}

const label = (labels: Record<string, string>, value: unknown) => value == null ? value : labels[String(value)] ?? value;
const byRow = <T extends { row_num?: number; old_row?: string | null }>(rows: T[]) => [...rows].sort((a, b) => Number(a.row_num ?? a.old_row) - Number(b.row_num ?? b.old_row));

parityTest('listTakePointers answers each take of the page with its stored pointer, and nothing for another or a missing page', { methods: ['listTakePointers', 'putPage', 'addTakesBatch', 'setTakeSupersededBy'] }, async (e, b) => strict(b, 'listTakePointers', async () => {
  const page = await pageWithTakes(e, 'notes/t-pointers', [{ claim: 'struck old', active: false }, { claim: 'new', source: 'x' }, { claim: 'plain' }]);
  const control = await pageWithTakes(e, 'notes/t-pointers-control', [{ claim: 'other page take' }]);
  await e.setTakeSupersededBy(page, 1, 2);
  const rows = byRow(await e.listTakePointers(page));
  expect(rows).toEqual([{ row_num: 1, superseded_by: 2 }, { row_num: 2, superseded_by: null }, { row_num: 3, superseded_by: null }]);
  expect(await e.listTakePointers(control)).toEqual([{ row_num: 1, superseded_by: null }]);
  expect(await e.listTakePointers(page + 1_000_000)).toEqual([]);
  return { rows };
}));

parityTest('readTakeRowTier answers the take at the page row with its stored tier, and null for another row, page or a missing one', { methods: ['readTakeRowTier', 'putPage', 'addTakesBatch', 'listTakes'] }, async (e, b) => strict(b, 'readTakeRowTier', async () => {
  const page = await pageWithTakes(e, 'notes/t-tier', [{ claim: 'first' }, { claim: 'second' }]);
  const control = await pageWithTakes(e, 'notes/t-tier-control', [{ claim: 'control first' }]);
  const stored = await e.listTakes({ page_id: page });
  const second = stored.find(t => t.row_num === 2)!;
  const tier = await e.readTakeRowTier(page, 2);
  expect(tier).toEqual({ id: second.id, trust_tier: 'unknown' }); // a take written with no declared tier stores `unknown`
  expect(typeof tier!.id).toBe('number');
  expect(await e.readTakeRowTier(page, 9)).toBeNull();
  expect(await e.readTakeRowTier(control, 2)).toBeNull(); // the control page has no row 2
  expect(await e.readTakeRowTier(page + 1_000_000, 1)).toBeNull();
  return { tier: tier!.trust_tier, rows: stored.length };
}));

parityTest('listTakeSupersessionCandidates lists the live pages of the sources holding a struck take or a superseded-by source cell, by id', { methods: ['listTakeSupersessionCandidates', 'putPage', 'addTakesBatch', 'softDeletePage'] }, async (e, b) => strict(b, 'listTakeSupersessionCandidates', async () => {
  await createSource(e, b, 'work');
  const struck = await pageWithTakes(e, 'notes/t-struck', [{ claim: 'old', active: false }]);
  const cited = await pageWithTakes(e, 'notes/t-cited', [{ claim: 'kept', source: 'note; Superseded By #4' }]);
  const work = await pageWithTakes(e, 'notes/t-work', [{ claim: 'work old', active: false }], 'work');
  await pageWithTakes(e, 'notes/t-plain-takes', [{ claim: 'active take with a plain source', source: 'a note' }]);
  await e.putPage('notes/t-no-takes', note('none', 'no takes'));
  await pageWithTakes(e, 'notes/t-gone', [{ claim: 'gone old', active: false }]);
  await e.softDeletePage('notes/t-gone');
  const refs = (rows: Array<{ id: number; source_id: string; slug: string }>) => rows.map(r => ({ source_id: r.source_id, slug: r.slug }));
  const defaultOnly = await e.listTakeSupersessionCandidates(['default']);
  expect(defaultOnly.map(r => r.id)).toEqual([struck, cited]);
  expect(refs(defaultOnly)).toEqual([{ source_id: 'default', slug: 'notes/t-struck' }, { source_id: 'default', slug: 'notes/t-cited' }]);
  const both = await e.listTakeSupersessionCandidates(['work', 'default']);
  expect(both.map(r => r.id)).toEqual([struck, cited, work].sort((x, y) => x - y)); // by id, whatever the source order
  expect(await e.listTakeSupersessionCandidates(['nowhere'])).toEqual([]);
  expect(await e.listTakeSupersessionCandidates([])).toEqual([]);
  return { defaultOnly: refs(defaultOnly), both: refs(both) };
}));

parityTest('listTakeSupersedeReceipts answers the committed takes_supersede outcomes of the page, or of its slug when a request recorded no page', { methods: ['listTakeSupersedeReceipts', 'putPage'] }, async (e, b) => strict(b, 'listTakeSupersedeReceipts', async () => {
  await createSource(e, b, 'work');
  const page = Number((await e.putPage('notes/t-receipts', note('receipts', 'body'))).id);
  const supersede = (spec: { pageId?: number | null; slug?: string; sourceId?: string; operation?: string; outcome?: unknown }) =>
    journal(e, b, { operation: spec.operation ?? 'takes_supersede', sourceId: spec.sourceId, pageId: spec.pageId ?? null, slug: spec.slug ?? 'notes/t-receipts', outcome: spec.outcome });
  await supersede({ pageId: page, outcome: { old_row: 1, new_row: 2 } });
  await supersede({ pageId: null, outcome: { old_row: 3, new_row: 4 } }); // no page recorded: matched by slug
  // Controls: another operation, a request still queued, another source, another slug without a page, another page.
  await supersede({ pageId: page, operation: 'takes_remove', outcome: { old_row: 7, new_row: 8 } });
  await supersede({ pageId: page });
  await journal(e, b, { operation: 'takes_supersede', sourceId: 'work', pageId: null, slug: 'notes/t-receipts', outcome: { old_row: 9, new_row: 10 } });
  await supersede({ pageId: null, slug: 'notes/t-elsewhere', outcome: { old_row: 11, new_row: 12 } });
  await supersede({ pageId: page + 1_000_000, outcome: { old_row: 13, new_row: 14 } });
  const rows = byRow(await e.listTakeSupersedeReceipts('default', page, 'notes/t-receipts'));
  expect(rows).toEqual([{ old_row: '1', new_row: '2' }, { old_row: '3', new_row: '4' }]);
  expect(await e.listTakeSupersedeReceipts('default', page + 5_000_000, 'notes/t-nothing')).toEqual([]);
  return { rows };
}));

parityTest('listAcceptedTakeRemovals joins each accepted forget proposal to the takes_remove request that applied it, by proposal id', { methods: ['listAcceptedTakeRemovals', 'putPage', 'addTakesBatch', 'listTakes'] }, async (e, b) => strict(b, 'listAcceptedTakeRemovals', async () => {
  await createSource(e, b, 'work');
  const page = await pageWithTakes(e, 'notes/t-removed', ['one', 'two', 'pending', 'by remove', 'removed', 'confirm', 'work', 'uncommitted'].map(claim => ({ claim })));
  const takeIds = new Map((await e.listTakes({ page_id: page })).map(t => [t.row_num, t.id]));
  const brain = native(e, b);
  const propose = async (spec: { row: number; change?: string; proposer?: string; sourceId?: string; accept?: boolean; action?: 'forget' | 'confirm' }) => {
    const proposal = await (brain ?? e).insertTrustProposal({ action: spec.action ?? 'forget', sourceId: spec.sourceId ?? 'default', target: { table: 'takes', id: takeIds.get(spec.row)! },
      before: { change: spec.change ?? 'deactivated', writer_tier: 'agent' }, proposer: spec.proposer ?? 'page_publish' });
    if (spec.accept !== false) {
      if (brain) await brain.transitionTrustProposal(proposal.id, 'pending', 'accepted', null, null);
      else await e.executeRaw("UPDATE trust_proposals SET status='accepted' WHERE id=$1", [proposal.id]);
    }
    return proposal.id;
  };
  const remove = (proposal: number, row: number, extra: { sourceId?: string; outcome?: unknown } = {}) =>
    journal(e, b, { operation: 'takes_remove', sourceId: extra.sourceId, pageId: page, slug: 'notes/t-removed', intent: { trust_accept: proposal, row_num: row }, outcome: extra.outcome ?? { removed: true } });
  const deactivated = await propose({ row: 1 });
  const replaced = await propose({ row: 2, change: 'replaced' });
  const receiptOne = await remove(deactivated, 1);
  const receiptTwo = await remove(replaced, 2);
  // Controls: pending, proposed by takes_remove itself, another change, another action, another source, and a proposal whose request never committed.
  await remove(await propose({ row: 3, accept: false }), 3);
  await remove(await propose({ row: 4, proposer: 'takes_remove' }), 4);
  await remove(await propose({ row: 5, change: 'removed' }), 5);
  await remove(await propose({ row: 6, action: 'confirm' }), 6);
  const otherSource = await propose({ row: 7, sourceId: 'work' });
  await journal(e, b, { operation: 'takes_remove', sourceId: 'work', pageId: page, slug: 'notes/t-removed', intent: { trust_accept: otherSource, row_num: 7 }, outcome: { removed: true } });
  const uncommitted = await propose({ row: 8 });
  await journal(e, b, { operation: 'takes_remove', pageId: page, slug: 'notes/t-removed', intent: { trust_accept: uncommitted, row_num: 8 } });
  const proposals = { [deactivated]: 'deactivated', [replaced]: 'replaced' } as Record<string, string>; // generated ids: compared by label, one namespace per column
  const receipts = { [receiptOne]: 'receipt-1', [receiptTwo]: 'receipt-2' } as Record<string, string>;
  const shape = (rows: Awaited<ReturnType<BrainEngine['listAcceptedTakeRemovals']>>) => rows.map(r => ({ ...r, proposal_id: label(proposals, r.proposal_id), receipt_id: label(receipts, r.receipt_id), page_id: r.page_id === page ? '<page>' : r.page_id }));
  const all = await e.listAcceptedTakeRemovals(['default'], null);
  expect(all.map(r => r.proposal_id)).toEqual([deactivated, replaced]); // by proposal id
  expect(all).toEqual([
    { proposal_id: deactivated, source_id: 'default', slug: 'notes/t-removed', page_id: page, row_num: 1, receipt_id: receiptOne, change: 'deactivated', writer_tier: 'agent' },
    { proposal_id: replaced, source_id: 'default', slug: 'notes/t-removed', page_id: page, row_num: 2, receipt_id: receiptTwo, change: 'replaced', writer_tier: 'agent' },
  ]);
  const narrowed = await e.listAcceptedTakeRemovals(['default', 'work'], replaced);
  expect(narrowed.map(r => r.proposal_id)).toEqual([replaced]);
  expect((await e.listAcceptedTakeRemovals(['work'], null)).map(r => r.proposal_id)).toEqual([otherSource]);
  expect(await e.listAcceptedTakeRemovals(['nowhere'], null)).toEqual([]);
  expect(await e.listAcceptedTakeRemovals([], null)).toEqual([]);
  return { all: shape(all), narrowed: shape(narrowed) };
}));

/** Versions of the page, one per call, each archived by the request `archivedBy` (or none), through the write attribution the engines stamp from. */
async function versionOf(e: BrainEngine, slug: string, body: string, archivedBy: string | null) {
  await e.putPage(slug, note(slug, body));
  const make = (tx: BrainEngine) => tx.createVersion(slug);
  return archivedBy === null ? make(e) : e.transaction(tx => withWriteAttribution(tx, { requestId: archivedBy, principal: PRINCIPAL }, () => make(tx)));
}

parityTest('readArchivedVersionBody answers the newest version of the page that the request archived, and null for another request or page', { methods: ['readArchivedVersionBody', 'putPage', 'createVersion'] }, async (e, b) => strict(b, 'readArchivedVersionBody', async () => {
  const slug = 'notes/t-archived';
  const page = Number((await e.putPage(slug, note(slug, 'v0'))).id);
  const first = await journal(e, b, { operation: 'put_page', slug, outcome: { ok: true } });
  const second = await journal(e, b, { operation: 'put_page', slug, outcome: { ok: true } });
  await versionOf(e, slug, 'v1', first);
  const newest = await versionOf(e, slug, 'v2', first);
  const other = await versionOf(e, slug, 'v3', second);
  await versionOf(e, slug, 'v4', null);
  const archived = await e.readArchivedVersionBody(page, first);
  expect(archived).toEqual({ id: newest.id, body_storage: 'inline', compiled_truth: 'v2', timeline: '' }); // each version snapshots the page as just written: `first` archived v1 and v2, v2 is the newest
  expect(archived!.id).toBe(Number(newest.id));
  expect(await e.readArchivedVersionBody(page, second)).toEqual({ id: other.id, body_storage: 'inline', compiled_truth: 'v3', timeline: '' });
  expect(await e.readArchivedVersionBody(page, randomUUID())).toBeNull();
  expect(await e.readArchivedVersionBody(page + 1_000_000, first)).toBeNull();
  return { archived: { ...archived, id: '<newest>' }, other: 'second' };
}));

parityTest('readVersionContent answers the content columns of the version, and null for another page or a missing version', { methods: ['readVersionContent', 'putPage', 'createVersion'] }, async (e, b) => strict(b, 'readVersionContent', async () => {
  const slug = 'notes/t-content';
  const page = Number((await e.putPage(slug, { type: 'note', title: 'Content title', compiled_truth: 'content body', timeline: '- 2026-01-02 | x', frontmatter: { color: 'blue' }, tags: ['alpha', 'beta'] })).id);
  const version = await e.createVersion(slug);
  const content = await e.readVersionContent(Number(version.id), page);
  expect(content).toMatchObject({ body_storage: 'inline', title: 'Content title', type: 'note', compiled_truth: 'content body', timeline: '- 2026-01-02 | x', frontmatter: { color: 'blue' } });
  const control = Number((await e.putPage('notes/t-content-control', note('control', 'control body'))).id);
  expect(await e.readVersionContent(Number(version.id), control)).toBeNull(); // another page's version id
  expect(await e.readVersionContent(Number(version.id) + 1_000_000, page)).toBeNull();
  return { content };
}));

parityTest('listRetainedVersionBodies answers the newest inline bodies of the page up to the limit, and nothing for another page', { methods: ['listRetainedVersionBodies', 'putPage', 'createVersion'] }, async (e, b) => strict(b, 'listRetainedVersionBodies', async () => {
  const slug = 'notes/t-retained';
  const page = Number((await e.putPage(slug, note(slug, 'r0'))).id);
  const ids: number[] = [];
  for (const body of ['r1', 'r2', 'r3']) ids.push(Number((await versionOf(e, slug, body, null)).id));
  const control = Number((await e.putPage('notes/t-retained-control', note('control', 'c0'))).id);
  const all = await e.listRetainedVersionBodies(page, 50);
  expect(all).toEqual([{ id: ids[2]!, compiled_truth: 'r3' }, { id: ids[1]!, compiled_truth: 'r2' }, { id: ids[0]!, compiled_truth: 'r1' }]);
  expect(typeof all[0]!.id).toBe('number');
  const limited = await e.listRetainedVersionBodies(page, 2);
  expect(limited.map(r => r.id)).toEqual([ids[2]!, ids[1]!]);
  expect(await e.listRetainedVersionBodies(page, 0)).toEqual([]);
  expect(await e.listRetainedVersionBodies(control, 50)).toEqual([]);
  return { bodies: all.map(r => r.compiled_truth), limited: limited.map(r => r.compiled_truth) };
}));

parityTest('readConfigForUpdate answers the stored value inside the caller\'s transaction and sees that transaction\'s own write, null for a missing key', { methods: ['readConfigForUpdate', 'setConfig', 'transaction'] }, async (e, b, ctx) => strict(b, 'readConfigForUpdate', async () => {
  const key = 'part7b.t.config-for-update';
  await e.setConfig(key, 'before');
  const seen = await e.transaction(async tx => {
    const first = await tx.readConfigForUpdate(key);
    await tx.setConfig(key, 'during');
    return { first, second: await tx.readConfigForUpdate(key), missing: await tx.readConfigForUpdate('part7b.t.config-missing') };
  });
  expect(seen).toEqual({ first: 'before', second: 'during', missing: null });
  const rolledBack = await e.transaction(async tx => { await tx.setConfig(key, 'rolled back'); throw new Error('roll back'); }).catch(() => 'rolled back');
  expect(rolledBack).toBe('rolled back');
  expect(await e.getConfig(key)).toBe('during');
  if (b === 'postgres') { // the row stays locked until the caller's transaction ends: another connection cannot take it
    const { engine: other, config } = ctx.unconnectedEngine();
    await other.connect(config);
    try {
      await e.transaction(async tx => {
        expect(await tx.readConfigForUpdate(key)).toBe('during');
        await expect(other.transaction(second => second.executeRaw('SELECT value FROM config WHERE key=$1 FOR UPDATE NOWAIT', [key]))).rejects.toMatchObject({ code: '55P03' });
      });
    } finally { await other.disconnect(); }
  }
  return { seen };
}));

parityTest('readContentReceiptBinding answers the receipt with its owner binding, and null for a source missing any piece of it', { methods: ['readContentReceiptBinding', 'setConfig', 'readPersistenceBrainId'] }, async (e, b) => strict(b, 'readContentReceiptBinding', async () => {
  const host = randomUUID();
  const manifest = { digest: 'sha256:fixture', file_count: 2 };
  const incarnation = await seedSource(e, b, 'owned');
  const worktree = randomUUID();
  const insert = { id: worktree, ownerHostId: host, state: 'active' as const, manifest };
  if (b === 'rust') await (e as RustEngine).openStore('part7b-7375-t seed').brain.insertWorktree(insert);
  else await e.transaction(async tx => (await tx.worktreeClaimStore()).insertWorktree(insert));
  await seedSourceBinding(e, 'owned', incarnation, worktree, 'skills/');
  await seedHostBinding(e, worktree, host, '/srv/owned');
  const key = `shared_skills.content.v1.owned.${incarnation}`;
  await e.setConfig(key, '{"version":1}');
  // Controls: a bound source without a receipt, a receipt without a binding, an unknown source.
  const unreceipted = await seedSource(e, b, 'no-receipt');
  await seedSourceBinding(e, 'no-receipt', unreceipted, worktree, '');
  const unbound = await seedSource(e, b, 'no-binding');
  await e.setConfig(`shared_skills.content.v1.no-binding.${unbound}`, '{"version":1}');
  const brainId = (await e.readPersistenceBrainId())!;
  expect(brainId).toBeTruthy();
  const row = await e.readContentReceiptBinding('owned');
  expect(row).toEqual({ incarnation, brain_id: brainId, key, value: '{"version":1}', owner_host_id: host, manifest, worktree_root: '/srv/owned', relative_path: 'skills/' });
  expect(await e.readContentReceiptBinding('no-receipt')).toBeNull();
  expect(await e.readContentReceiptBinding('no-binding')).toBeNull();
  expect(await e.readContentReceiptBinding('never-registered')).toBeNull();
  return { row: { ...row, incarnation: '<incarnation>', brain_id: '<brain>', key: '<key>', owner_host_id: '<host>' } };
}));
