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
import type { BrainEngine, NewFact, PageInput } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['settleFactsReconcile', 'lockReconcileRevision', 'selectFactsReconcileDrain'] as const;
const onlyMember = process.env.EXACT21_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}

async function putFencedPage(e: Pick<BrainEngine, 'putPage'>, slug: string): Promise<void> {
  const page: PageInput = { type: 'note', title: slug, compiled_truth: `body\n${FACTS_FENCE_BEGIN}\n| fact |`, timeline: '' };
  await e.putPage(slug, page);
}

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

// --- 7.1b: the purge expire, held-move reads and lock members ---

/** The plain NewFact the scenarios insert directly (the same shape part7-facts21's builder makes). */
const factRow = (text: string, extra: Record<string, unknown> = {}): NewFact =>
  ({ fact: text, entity_slug: 'people/exact21b', source: 'exact21b', kind: 'fact', visibility: 'world', attributed_to: 'user', ...extra });

parityTest('expireFactsOfGonePages expires the gone slugs\' filed and about facts and keeps a control slug\'s', { methods: ['expireFactsOfGonePages'] }, async (e, b) => strict(b, 'expireFactsOfGonePages', async () => {
  const [goneFiled, controlFiled] = (await e.insertFacts([
    factRow('gone filed', { source_markdown_slug: 'notes/exact21-gone', row_num: 1 }),
    factRow('control filed', { source_markdown_slug: 'notes/exact21-gone-control', row_num: 1 }),
  ] as never, { source_id: 'default' })).ids;
  const goneAbout = await e.insertFact(factRow('about the gone page', { entity_slug: 'notes/exact21-gone' }), { source_id: 'default' });
  const controlAbout = await e.insertFact(factRow('about the control page', { entity_slug: 'notes/exact21-gone-control' }), { source_id: 'default' });
  await e.expireFactsOfGonePages(['default'], ['notes/exact21-gone']);
  const people = await e.listFactsByEntity('default', 'people/exact21b', { activeOnly: false });
  expect(people.find(r => r.id === goneFiled)?.expired_at).not.toBeNull(); // the fact filed on the gone page expired
  expect(people.find(r => r.id === controlFiled)?.expired_at).toBeNull(); // the control slug's filed fact stays active
  const goneRows = await e.listFactsByEntity('default', 'notes/exact21-gone', { activeOnly: false });
  expect(goneRows.find(r => r.id === goneAbout.id)?.expired_at).not.toBeNull(); // the fact about the gone page expired
  const controlRows = await e.listFactsByEntity('default', 'notes/exact21-gone-control', { activeOnly: false });
  expect(controlRows.find(r => r.id === controlAbout.id)?.expired_at).toBeNull();
  return { filedExpired: true, aboutExpired: true, controlActive: true };
}));

parityTest('heldEntityPageDeleted sees a soft-deleted page and not a live or missing one', { methods: ['heldEntityPageDeleted', 'softDeletePage'] }, async (e, b) => strict(b, 'heldEntityPageDeleted', async () => {
  await e.putPage('notes/exact21-held-deleted', { type: 'note', title: 'deleted', compiled_truth: 'body', timeline: '' });
  await e.putPage('notes/exact21-held-live', { type: 'note', title: 'live', compiled_truth: 'body', timeline: '' });
  await e.softDeletePage('notes/exact21-held-deleted', { sourceId: 'default' });
  expect(await e.heldEntityPageDeleted('default', 'notes/exact21-held-deleted')).toBe(true);
  expect(await e.heldEntityPageDeleted('default', 'notes/exact21-held-live')).toBe(false);
  expect(await e.heldEntityPageDeleted('default', 'notes/exact21-held-missing')).toBe(false);
  return { deletedTrue: true, liveFalse: true, missingFalse: true };
}));

parityTest('heldTargetPageLive sees a live page and not a soft-deleted or missing one', { methods: ['heldTargetPageLive', 'softDeletePage'] }, async (e, b) => strict(b, 'heldTargetPageLive', async () => {
  await e.putPage('notes/exact21-target-live', { type: 'note', title: 'live', compiled_truth: 'body', timeline: '' });
  await e.putPage('notes/exact21-target-deleted', { type: 'note', title: 'deleted', compiled_truth: 'body', timeline: '' });
  await e.softDeletePage('notes/exact21-target-deleted', { sourceId: 'default' });
  expect(await e.heldTargetPageLive('default', 'notes/exact21-target-live')).toBe(true);
  expect(await e.heldTargetPageLive('default', 'notes/exact21-target-deleted')).toBe(false);
  expect(await e.heldTargetPageLive('default', 'notes/exact21-target-missing')).toBe(false);
  return { liveTrue: true, deletedFalse: true, missingFalse: true };
}));

parityTest('heldMoveDue is false for a held row no rule narrows and for a source with no rows', { methods: ['heldMoveDue'] }, async (e, b) => strict(b, 'heldMoveDue', async () => {
  // A held row on the shared holding page whose entity no folder rule covers: the EXISTS matches the row and the
  // rule term is still false. The positive narrowing case moves rows end to end in
  // test/held-move-plan-gst2497.test.ts and the store's held-move tests.
  await e.putPage('memory/unattributed', { type: 'note', title: 'held', compiled_truth: 'body', timeline: '' });
  await e.insertFacts([factRow('held on the shared page', { entity_slug: 'people/exact21b-held', source_markdown_slug: 'memory/unattributed', row_num: 1 })] as never, { source_id: 'default' });
  expect(await e.heldMoveDue('default')).toBe(false);
  expect(await e.heldMoveDue('exact21b-no-rows')).toBe(false);
  return { heldRowNotDue: true, emptyNotDue: true };
}));

parityTest('lockSourceShared resolves on a live source and a missing one and writes nothing', { methods: ['lockSourceShared'] }, async (e, b) => strict(b, 'lockSourceShared', async () => {
  await e.putPage('notes/exact21-locked', { type: 'note', title: 'locked', compiled_truth: 'body', timeline: '' });
  await e.lockSourceShared('default');
  await e.lockSourceShared('exact21b-missing-source');
  expect(await e.getPage('notes/exact21-locked')).not.toBeNull(); // the shared lock wrote nothing
  return { liveResolved: true, missingResolved: true };
}));

parityTest('lockAgentWritebackSetting resolves on the setting key and a write lands after it', { methods: ['lockAgentWritebackSetting', 'setConfig', 'getConfig'] }, async (e, b) => strict(b, 'lockAgentWritebackSetting', async () => {
  await e.lockAgentWritebackSetting('memory.agent_writeback');
  await e.setConfig('memory.agent_writeback', 'off');
  expect(await e.getConfig('memory.agent_writeback')).toBe('off');
  return { locked: true, writeLanded: true };
}));
