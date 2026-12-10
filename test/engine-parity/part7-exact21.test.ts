/**
 * Exact-21 parity: the manifest members with no contract that 7a closes (cut 7.1 first).
 * Each case owns a positive effect and a control, reached through the public
 * BrainEngine surface only. Written fail-first: at the time this file landed,
 * the members did not exist on any engine arm.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { FACTS_FENCE_BEGIN } from '../../src/core/facts-fence.ts';
import { normalizeLoweredClaim } from '../../src/core/facts/withdrawal-schema.ts';
import { createHash } from 'node:crypto';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['settleFactsReconcile', 'lockReconcileRevision', 'selectFactsReconcileDrain',
  // 7.4 repair members and the 7.5 takes member.
  'supersedeDuplicateFacts', 'linkStruckDuplicateFacts', 'restoreExtractorFact', 'moveFactClaimDates',
  'detachFenceRowFacts', 'setTakeSupersededBy',
] as const;
const onlyMember = process.env.EXACT21_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}

async function putFencedPage(e: { putPage: (slug: string, page: Record<string, unknown>) => Promise<unknown> }, slug: string): Promise<void> {
  await e.putPage(slug, { type: 'note', title: slug, compiled_truth: `body\n${FACTS_FENCE_BEGIN}\n| fact |`, timeline: '' });
}

/** The JS twin of `gbrain_fact_fingerprint` (test/compiled-summary-withdrawal-invalidation.serial.test.ts), for the duplicate-group members. */
const fingerprint = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim.trim().toLowerCase().replace(/\s+/g, ' '))).digest('hex');

type PageFact = import('../../src/core/engine.ts').NewFact & { row_num?: number; source_markdown_slug?: string; superseded_by_row?: number };
type InsertedPageFact = NewFact & { row_num: number; source_markdown_slug: string; superseded_by_row?: number };
type FactOverrides = Partial<NewFact> & Pick<PageFact, 'row_num' | 'source_markdown_slug' | 'superseded_by_row'>;
function fact(text: string): NewFact;
function fact<T extends FactOverrides>(text: string, extra: T): NewFact & T;
function fact(text: string, extra: FactOverrides = {}): NewFact {
  return { fact: text, entity_slug: 'people/exact21', source: 'exact21', kind: 'fact', visibility: 'private', ...extra };
}
const pageRows = (e: Pick<BrainEngine, 'insertFacts'>, rows: readonly PageFact[]) => {
  const completed: InsertedPageFact[] = rows.map((row, index) => ({ ...row, row_num: row.row_num ?? index + 1, source_markdown_slug: row.source_markdown_slug ?? 'notes/exact21-page' }));
  return e.insertFacts(completed, { source_id: 'default' });
};

// Every selected arm must positively reach every named member; no terminal refusal or skipped arm is accepted.
afterAll(() => { const expected = onlyMember ? [onlyMember] : MEMBERS; for (const backend of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : []), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

parityTest('settleFactsReconcile records a complete outcome so a fenced page stops draining, and a deferred page stays due', { methods: ['settleFactsReconcile', 'selectFactsReconcileDrain'] }, async (e, b) => strict(b, 'settleFactsReconcile', async () => {
  await putFencedPage(e, 'notes/exact21-reconcile');
  await putFencedPage(e, 'notes/exact21-reconcile-control');
  const due = await e.selectFactsReconcileDrain('default', {});
  expect(due).toContain('notes/exact21-reconcile');
  expect(due).toContain('notes/exact21-reconcile-control');
  await e.settleFactsReconcile('default', 'notes/exact21-reconcile', 'deferred');
  const deferred = await e.selectFactsReconcileDrain('default', {});
  expect(deferred).toContain('notes/exact21-reconcile'); // deferred stays retryable
  expect(deferred).toContain('notes/exact21-reconcile-control');
  await e.settleFactsReconcile('default', 'notes/exact21-reconcile', 'complete');
  const settled = await e.selectFactsReconcileDrain('default', {});
  expect(settled).not.toContain('notes/exact21-reconcile');
  expect(settled).toContain('notes/exact21-reconcile-control');
  return { completeStopsDrain: true, deferredRetried: true, controlStillDue: true };
}));

parityTest('settleFactsReconcile at a stale revision records nothing for a page that moved on', { methods: ['settleFactsReconcile', 'selectFactsReconcileDrain'] }, async (e, b) => strict(b, 'settleFactsReconcile', async () => {
  await putFencedPage(e, 'notes/exact21-stale');
  const stale = '00000000-0000-0000-0000-000000000000';
  await e.settleFactsReconcile('default', 'notes/exact21-stale', 'complete', stale);
  const due = await e.selectFactsReconcileDrain('default', {});
  expect(due).toContain('notes/exact21-stale'); // the moved-on settle recorded nothing
  await e.settleFactsReconcile('default', 'notes/exact21-stale', 'complete');
  const settled = await e.selectFactsReconcileDrain('default', {});
  expect(settled).not.toContain('notes/exact21-stale');
  return { staleIgnored: true, currentAccepted: true };
}));

parityTest('lockReconcileRevision confirms the live revision, rejects a stale one and a missing page', { methods: ['lockReconcileRevision'] }, async (e, b) => strict(b, 'lockReconcileRevision', async () => {
  await putFencedPage(e, 'notes/exact21-lock');
  const revision = (await e.readPageSnapshot('notes/exact21-lock'))?.revision ?? null;
  expect(await e.lockReconcileRevision('default', 'notes/exact21-lock', revision)).toBe(true);
  expect(await e.lockReconcileRevision('default', 'notes/exact21-lock', '00000000-0000-0000-0000-000000000000')).toBe(false);
  expect(await e.lockReconcileRevision('default', 'notes/exact21-lock-missing', revision)).toBe(false);
  return { liveHeld: true, staleRejected: true, missingRejected: true };
}));

parityTest('selectFactsReconcileDrain bulk-settles fenceless pages, returns only fenced ones and honors pageLimit', { methods: ['selectFactsReconcileDrain'] }, async (e, b) => strict(b, 'selectFactsReconcileDrain', async () => {
  await e.putPage('notes/exact21-fenceless', { type: 'note', title: 'fenceless', compiled_truth: 'plain body', timeline: '' });
  await putFencedPage(e, 'notes/exact21-fenced-a');
  await putFencedPage(e, 'notes/exact21-fenced-b');
  const first = await e.selectFactsReconcileDrain('default', { pageLimit: 1 });
  expect(first).toEqual(['notes/exact21-fenced-a']); // fenceless settled in bulk; fenced pages stay due, page id order
  const second = await e.selectFactsReconcileDrain('default', {});
  expect(second).toEqual(['notes/exact21-fenced-a', 'notes/exact21-fenced-b']); // returned drain slugs remain due until settled
  return { fencelessBulkSettled: true, pageLimitHonored: true };
}));

parityTest('supersedeDuplicateFacts expires the named live same-claim copies as superseded by the kept row and leaves the kept row alone', { methods: ['supersedeDuplicateFacts', 'insertFact', 'listFactsByEntity'] }, async (e, b) => strict(b, 'supersedeDuplicateFacts', async () => {
  const kept = await e.insertFact(fact('duplicate kept claim', { entity_slug: 'people/exact21-dup-kept' }), { source_id: 'default' });
  const target = await e.insertFact(fact('DUPLICATE   KEPT CLAIM!', { entity_slug: 'people/exact21-dup-target' }), { source_id: 'default' }); // same fingerprint, different entity
  const control = await e.insertFact(fact('DUPLICATE KEPT CLAIM', { entity_slug: 'people/exact21-dup-control' }), { source_id: 'default' }); // same fingerprint, still live
  const claim = fingerprint('duplicate kept claim');
  const changed = await e.supersedeDuplicateFacts('default', [target.id, 999_999], kept.id, 'private', claim);
  expect(changed.map(Number)).toEqual([target.id]); // the bogus id matches nothing; the kept id is not its own duplicate
  const again = await e.supersedeDuplicateFacts('default', [target.id, control.id], kept.id, 'private', claim);
  expect(again.map(Number)).toEqual([control.id]); // the expired target no longer matches
  const targetRows = await e.listFactsByEntity('default', 'people/exact21-dup-target', { activeOnly: false });
  const keptRows = await e.listFactsByEntity('default', 'people/exact21-dup-kept', { activeOnly: false });
  expect(Number(targetRows.find(r => Number(r.id) === target.id)?.superseded_by)).toBe(kept.id);
  expect(targetRows.find(r => Number(r.id) === target.id)?.expired_at).not.toBeNull();
  expect(keptRows.find(r => Number(r.id) === kept.id)?.expired_at).toBeNull();
  return { targetSuperseded: true, keptLive: true };
}));

parityTest('linkStruckDuplicateFacts links already-expired unlinked copies to the kept row and leaves live and linked rows alone', { methods: ['linkStruckDuplicateFacts', 'insertFacts', 'insertFact', 'listFactsByEntity'] }, async (e, b) => strict(b, 'linkStruckDuplicateFacts', async () => {
  const kept = await e.insertFact(fact('struck kept claim', { entity_slug: 'people/exact21-struck-kept' }), { source_id: 'default' });
  const struck = await pageRows(e, [fact('struck target', { entity_slug: 'people/exact21-struck-target', expired_at: new Date('2026-01-01T00:00:00.000Z'), row_num: 2, source_markdown_slug: 'notes/exact21-struck' })]);
  const [struckId] = struck.ids;
  const changed = await e.linkStruckDuplicateFacts('default', [struckId!, 999_999], kept.id);
  expect(changed.map(Number)).toEqual([struckId!]);
  const again = await e.linkStruckDuplicateFacts('default', [struckId!], kept.id);
  expect(again).toEqual([]); // already linked
  const rows = await e.listFactsByEntity('default', 'people/exact21-struck-target', { activeOnly: false });
  expect(Number(rows.find(r => Number(r.id) === struckId)?.superseded_by)).toBe(kept.id);
  const keptRows = await e.listFactsByEntity('default', 'people/exact21-struck-kept', { activeOnly: false });
  expect(keptRows.find(r => Number(r.id) === kept.id)?.superseded_by).toBeNull();
  return { struckLinked: true, linkedStaysLinked: true };
}));

parityTest('restoreExtractorFact revives an expired unpositioned fact only at the exact previewed expiry text', { methods: ['restoreExtractorFact', 'insertFacts', 'detachFenceRowFacts', 'listFactsByEntity'] }, async (e, b) => strict(b, 'restoreExtractorFact', async () => {
  // insertFact leaves expired_at NULL (only the fence batch stores it), so seed each fact
  // positioned and expired, then detach it to the expired, unpositioned state the repair previews.
  const seeded = await pageRows(e, [
    fact('restore target claim', { entity_slug: 'people/exact21-restore', expired_at: new Date('2026-01-01T00:00:00.000Z'), row_num: 1 }),
    fact('restore control claim', { entity_slug: 'people/exact21-restore', expired_at: new Date('2026-01-01T00:00:00.000Z'), row_num: 2 }),
  ]);
  const [seed, control] = seeded.ids;
  await e.detachFenceRowFacts('default', 'notes/exact21-page', 1);
  await e.detachFenceRowFacts('default', 'notes/exact21-page', 2);
  expect(await e.restoreExtractorFact('default', control!, 6, '2026-01-01T00:00:00.000001Z')).toBe(false); // a mismatching expiry restores nothing
  expect(await e.restoreExtractorFact('default', seed!, 5, '2026-01-01T00:00:00.000000Z')).toBe(true);
  expect(await e.restoreExtractorFact('default', seed!, 7, '2026-01-01T00:00:00.000000Z')).toBe(false); // it is positioned now, so the same preview restores nothing
  const rows = await e.listFactsByEntity('default', 'people/exact21-restore', { activeOnly: false });
  expect(rows.find(r => Number(r.id) === seed)?.expired_at).toBeNull();
  expect(rows.find(r => Number(r.id) === control)?.expired_at).not.toBeNull();
  return { restoredLive: true, staleExpiryRefused: true, positionedFactKept: true };
}));

parityTest('moveFactClaimDates moves each still-previewed database-only claim to UTC midnight of its day and leaves edited rows alone', { methods: ['moveFactClaimDates', 'insertFact', 'listFactsByEntity'] }, async (e, b) => strict(b, 'moveFactClaimDates', async () => {
  const seed = await e.insertFact(fact('dated target claim', { entity_slug: 'people/exact21-dates', valid_from: new Date('2026-02-03T04:05:06.000Z') }), { source_id: 'default' });
  const moved = await e.moveFactClaimDates('default', [{ id: seed.id, valid_from: '2026-02-03T04:05:06.000Z', date: '2026-03-01' }]);
  expect(moved.map(Number)).toEqual([seed.id]);
  const again = await e.moveFactClaimDates('default', [{ id: seed.id, valid_from: '2026-02-03T04:05:06.000Z', date: '2026-03-01' }]);
  expect(again).toEqual([]); // the claim date already moved
  const rows = await e.listFactsByEntity('default', 'people/exact21-dates', { activeOnly: false });
  const validFrom = rows.find(r => Number(r.id) === seed.id)?.valid_from;
  expect(validFrom).not.toBeNull();
  expect(new Date(validFrom!).toISOString()).toBe('2026-03-01T00:00:00.000Z');
  return { movedToUtcMidnight: true, editedRowKept: true };
}));

parityTest('detachFenceRowFacts clears the row number and fence page of the named row only', { methods: ['detachFenceRowFacts', 'insertFacts', 'scanUnfencedFactRows'] }, async (e, b) => strict(b, 'detachFenceRowFacts', async () => {
  const inserted = await pageRows(e, [fact('detach fence target', { row_num: 3 }), fact('detach fence control', { row_num: 4 })]);
  const [targetId, controlId] = inserted.ids;
  expect((await e.scanUnfencedFactRows('default')).some(r => Number(r.id) === targetId)).toBe(false); // both rows are fenced
  expect((await e.scanUnfencedFactRows('default')).some(r => Number(r.id) === controlId)).toBe(false);
  const changed = await e.detachFenceRowFacts('default', 'notes/exact21-page', 3);
  expect(changed.map(Number)).toEqual([targetId!]);
  expect(await e.detachFenceRowFacts('default', 'notes/exact21-page', 3)).toEqual([]); // nothing left at that row
  const unfenced = (await e.scanUnfencedFactRows('default')).map(r => Number(r.id));
  expect(unfenced).toContain(targetId!); // the detached row is live and unpositioned again
  expect(unfenced).not.toContain(controlId!); // the control row keeps its fence position
  return { targetDetached: true, controlKept: true };
}));

parityTest('setTakeSupersededBy points a stored take at its successor, clears it again and leaves other rows alone', { methods: ['setTakeSupersededBy', 'putPage', 'addTakesBatch', 'listTakes'] }, async (e, b) => strict(b, 'setTakeSupersededBy', async () => {
  const page = await e.putPage('notes/exact21-take-pointers', { type: 'note', title: 'take pointers', compiled_truth: 'body', timeline: '' });
  await e.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'first take', kind: 'fact', holder: 'exact21' },
    { page_id: Number(page.id), row_num: 2, claim: 'second take', kind: 'fact', holder: 'exact21' }]);
  await e.setTakeSupersededBy(Number(page.id), 1, 2);
  const pointed = (await e.listTakes({ page_id: Number(page.id) })).find(t => t.row_num === 1);
  expect(pointed?.superseded_by).toBe(2);
  await e.setTakeSupersededBy(Number(page.id), 1, null);
  const cleared = (await e.listTakes({ page_id: Number(page.id) })).find(t => t.row_num === 1);
  expect(cleared?.superseded_by).toBeNull();
  expect((await e.listTakes({ page_id: Number(page.id) })).find(t => t.row_num === 2)?.superseded_by).toBeNull(); // control row untouched
  await e.setTakeSupersededBy(999_999, 1, 2); // a missing page writes nothing and refuses nothing
  return { pointed: true, cleared: true, controlUntouched: true };
}));
