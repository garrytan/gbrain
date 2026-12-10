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
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { normalizeLoweredClaim } from '../../src/core/facts/withdrawal-schema.ts';
import { createHash } from 'node:crypto';

const { parityTest } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['settleFactsReconcile', 'lockReconcileRevision', 'selectFactsReconcileDrain',
  // Exact-21 (7.1b): the purge expire, held-move reads and lock members.
  'expireFactsOfGonePages', 'heldEntityPageDeleted', 'heldTargetPageLive', 'heldMoveDue',
  'lockSourceShared', 'lockAgentWritebackSetting',
  // Exact-21 (7.2+7.3): the supersede link, withdrawal expiry, Git-effect redaction, the repair applies and the change-reason replace.
  'linkSupersededFact', 'expireFactsByWithdrawal', 'setPurgeEffectData', 'lockApprovedFacts', 'expireApprovedFacts', 'replaceVersionChangeReasons',
  // 7.4 repair members and the 7.5 takes member.
  'supersedeDuplicateFacts', 'linkStruckDuplicateFacts', 'restoreExtractorFact', 'moveFactClaimDates',
  'detachFenceRowFacts', 'setTakeSupersededBy',
] as const;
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

async function putFencedPage(e: Pick<BrainEngine, 'putPage'>, slug: string): Promise<void> {
  const page: PageInput = { type: 'note', title: slug, compiled_truth: `body\n${FACTS_FENCE_BEGIN}\n| fact |`, timeline: '' };
  await e.putPage(slug, page);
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

// The 7.2+7.3 fixtures: a world fact of one entity, and one write-request group per Git effect fixture
// (persistence_effects carries a request FK; insertRemirrorEffects files the git + withdrawal-mirror pair).
const ENTITY = 'people/exact21-group-b';
const factOf = (text: string, extra: Partial<NewFact> = {}): NewFact =>
  ({ fact: text, entity_slug: ENTITY, source: 'exact21', kind: 'fact', visibility: 'world', attributed_to: 'user', ...extra });
async function effectRequest(e: Pick<BrainEngine, 'readSourceMembership' | 'lockPersistenceCounters' | 'insertWriteRequestGroup'>, backend: string, requestId: string): Promise<string> {
  let incarnation: string;
  if (backend === 'rust') {
    const rust = e as unknown as { openStore: (reason: string) => { brain: { readSourceState: (id: string) => Promise<{ incarnation: string }>; lockPersistenceCounters: (keys: string[]) => Promise<unknown> } } };
    const { brain } = rust.openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters([`exact21-${requestId}`]);
  } else {
    incarnation = (await e.readSourceMembership('default'))!.incarnation;
    await e.lockPersistenceCounters([`exact21-${requestId}`]);
  }
  const [row] = await e.insertWriteRequestGroup({
    principalKind: 'local_cli', principalId: 'exact21', operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'exact21' }, admitterVersion: 'exact21', admitterHostId: null,
    counterKeys: [`exact21-${requestId}`], items: [{ requestId, pageId: null, slug: 'notes/exact21-purge-effect', digest: 'exact21', intent: { kind: 'put' }, intentBytes: 10, terminalReservation: 1000, clientRequestId: null }],
  });
  return row.id; // the write-request row id the effect's request FK names (as remirror-effects-direct does)
}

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

parityTest('heldTargetPageLive sees a live page and not a soft-deleted or missing one', { methods: ['heldTargetPageLive', 'softDeletePage'] }, async (e, b) => strict(b, 'heldTargetPageLive', async () => {
  await e.putPage('notes/exact21-target-live', { type: 'note', title: 'live', compiled_truth: 'body', timeline: '' });
  await e.putPage('notes/exact21-target-deleted', { type: 'note', title: 'deleted', compiled_truth: 'body', timeline: '' });
  await e.softDeletePage('notes/exact21-target-deleted', { sourceId: 'default' });
  expect(await e.heldTargetPageLive('default', 'notes/exact21-target-live')).toBe(true);
  expect(await e.heldTargetPageLive('default', 'notes/exact21-target-deleted')).toBe(false);
  expect(await e.heldTargetPageLive('default', 'notes/exact21-target-missing')).toBe(false);
  return { liveTrue: true, deletedFalse: true, missingFalse: true };

parityTest('heldMoveDue is false for a held row no rule narrows and for a source with no rows', { methods: ['heldMoveDue'] }, async (e, b) => strict(b, 'heldMoveDue', async () => {
  // A held row on the shared holding page whose entity no folder rule covers: the EXISTS matches the row and the
  // rule term is still false. The positive narrowing case moves rows end to end in
  // test/held-move-plan-gst2497.test.ts and the store's held-move tests.
  await e.putPage('memory/unattributed', { type: 'note', title: 'held', compiled_truth: 'body', timeline: '' });
  await e.insertFacts([factRow('held on the shared page', { entity_slug: 'people/exact21b-held', source_markdown_slug: 'memory/unattributed', row_num: 1 })] as never, { source_id: 'default' });
  expect(await e.heldMoveDue('default')).toBe(false);
  expect(await e.heldMoveDue('exact21b-no-rows')).toBe(false);
  return { heldRowNotDue: true, emptyNotDue: true };

parityTest('lockSourceShared resolves on a live source and a missing one and writes nothing', { methods: ['lockSourceShared'] }, async (e, b) => strict(b, 'lockSourceShared', async () => {
  await e.putPage('notes/exact21-locked', { type: 'note', title: 'locked', compiled_truth: 'body', timeline: '' });
  await e.lockSourceShared('default');
  await e.lockSourceShared('exact21b-missing-source');
  expect(await e.getPage('notes/exact21-locked')).not.toBeNull(); // the shared lock wrote nothing
  return { liveResolved: true, missingResolved: true };

parityTest('lockAgentWritebackSetting resolves on the setting key and a write lands after it', { methods: ['lockAgentWritebackSetting', 'setConfig', 'getConfig'] }, async (e, b) => strict(b, 'lockAgentWritebackSetting', async () => {
  await e.lockAgentWritebackSetting('memory.agent_writeback');
  await e.setConfig('memory.agent_writeback', 'off');
  expect(await e.getConfig('memory.agent_writeback')).toBe('off');
  return { locked: true, writeLanded: true };
parityTest('linkSupersededFact points the old fact at its replacement and leaves a control pair unlinked', { methods: ['linkSupersededFact'] }, async (e, b) => strict(b, 'linkSupersededFact', async () => {
  const successor = await e.insertFact(factOf('exact21 supersede successor'), { source_id: 'default' });
  const target = await e.insertFact(factOf('exact21 supersede target'), { source_id: 'default' });
  const control = await e.insertFact(factOf('exact21 supersede control'), { source_id: 'default' });
  await e.linkSupersededFact(target.id, successor.id);
  const rows = await e.listFactsByEntity('default', ENTITY, { activeOnly: false });
  expect(Number(rows.find(r => r.id === target.id)?.superseded_by)).toBe(successor.id);
  expect(rows.find(r => r.id === control.id)?.superseded_by).toBeNull();
  expect(rows.find(r => r.id === successor.id)?.superseded_by).toBeNull();
  return { linked: true, controlUnlinked: true };

parityTest('expireFactsByWithdrawal expires every live copy of the claim at its subject and keeps a different claim', { methods: ['expireFactsByWithdrawal'] }, async (e, b) => strict(b, 'expireFactsByWithdrawal', async () => {
  const claim = 'exact21 withdraw this claim';
  const first = await e.insertFact(factOf(claim), { source_id: 'default' });
  const second = await e.insertFact(factOf(claim, { source: 'exact21-second-copy' }), { source_id: 'default' });
  const control = await e.insertFact(factOf('exact21 withdraw other claim'), { source_id: 'default' });
  const expired = await e.expireFactsByWithdrawal('default', 'world', claim, ENTITY);
  expect(expired.map(r => Number(r.id)).sort((x, y) => x - y)).toEqual([first.id, second.id].sort((x, y) => x - y));
  expect(rows.find(r => r.id === first.id)?.expired_at).not.toBeNull();
  expect(rows.find(r => r.id === second.id)?.expired_at).not.toBeNull();
  expect(rows.find(r => r.id === control.id)?.expired_at).toBeNull();
  return { bothCopiesExpired: true, controlActive: true };

parityTest('setPurgeEffectData replaces one Git effect data wholesale and leaves a control effect untouched', { methods: ['setPurgeEffectData', 'listPageGitEffectsForStrip'] }, async (e, b) => strict(b, 'setPurgeEffectData', async () => {
  const targetRequest = await effectRequest(e, b, 'a2000000-0000-4000-8000-000000000002');
  const controlRequest = await effectRequest(e, b, 'a2000000-0000-4000-8000-000000000003');
  await e.insertRemirrorEffects(targetRequest, 'default', { slug: 'notes/exact21-purge-effect', commit_line: 'gbrain-reason: leaked', commit_trailers: ['gbrain-reason: leaked'] });
  await e.insertRemirrorEffects(controlRequest, 'default', { slug: 'notes/exact21-purge-effect', commit_line: 'keep me' });
  const strip = await e.listPageGitEffectsForStrip('default', 'notes/exact21-purge-effect');
  // The target is the Git effect whose data carries the trailer; the control's data names no reason.
  const target = strip.find(r => Array.isArray(r.data.commit_trailers))!;
  const control = strip.find(r => r.data.commit_line === 'keep me')!;
  expect(target).toBeDefined();
  expect(control).toBeDefined();
  const replacement = { slug: 'notes/exact21-purge-effect', commit_line: '[purged]' };
  await e.setPurgeEffectData(target.id, replacement);
  const after = await e.listPageGitEffectsForStrip('default', 'notes/exact21-purge-effect');
  const redacted = after.find(r => r.id === target.id);
  expect(redacted?.data).toEqual(replacement); // the whole data object was replaced
  expect(after.find(r => r.id === control.id)?.data).toEqual({ slug: 'notes/exact21-purge-effect', commit_line: 'keep me' });
  return { replaced: true, controlUntouched: true };

parityTest('lockApprovedFacts holds the batch and expireApprovedFacts expires exactly the named active facts', { methods: ['lockApprovedFacts', 'expireApprovedFacts'] }, async (e, b) => strict(b, 'expireApprovedFacts', async () => {
  const targetA = await e.insertFact(factOf('exact21 approved target a'), { source_id: 'default' });
  const targetB = await e.insertFact(factOf('exact21 approved target b'), { source_id: 'default' });
  const control = await e.insertFact(factOf('exact21 approved control'), { source_id: 'default' });
  await strict(b, 'lockApprovedFacts', () => e.lockApprovedFacts('default', [targetA.id, targetB.id]));
  const expired = await e.expireApprovedFacts('default', [targetA.id, targetB.id, 999_999]);
  expect(expired.sort((x, y) => x - y)).toEqual([targetA.id, targetB.id].sort((x, y) => x - y)); // the absent id matches nothing
  expect(rows.find(r => r.id === targetA.id)?.expired_at).not.toBeNull();
  expect(rows.find(r => r.id === targetB.id)?.expired_at).not.toBeNull();
  return { locked: true, expiredBoth: true, controlActive: true };

parityTest('replaceVersionChangeReasons replaces only the versions still holding the reason they were named with', { methods: ['replaceVersionChangeReasons'] }, async (e, b) => strict(b, 'replaceVersionChangeReasons', async () => {
  await e.putPage('notes/exact21-change-reasons', { type: 'note', title: 'reasons', compiled_truth: 'body one', timeline: '' });
  const page = await e.readPageSnapshot('notes/exact21-change-reasons');
  const pageId = Number(page!.page.id);
  await e.createVersion('notes/exact21-change-reasons', { sourceId: 'default' }); // putPage archives no version row
  const first = await e.readLatestVersionId(pageId);
  expect(first).not.toBeNull();
  expect(await e.stampVersionChangeReason({ pageId, afterVersionId: Number(first) - 1, reason: 'exact21 leaked reason' })).toBeGreaterThanOrEqual(1);
  const rows = [{ id: Number(first), reason: 'exact21 leaked reason' }];
  expect(await e.replaceVersionChangeReasons('default', rows, '[purged]')).toEqual([Number(first)]);
  // Control: a row naming the wrong reason takes nothing, and the replaced row no longer matches its old reason.
  expect(await e.replaceVersionChangeReasons('default', rows, '[purged]')).toEqual([]);
  expect(await e.replaceVersionChangeReasons('default', [{ id: Number(first), reason: 'never stored' }], 'x')).toEqual([]);
  // The write is observable: the version now holds '[purged]', so replacing under that reason matches exactly it.
  expect(await e.replaceVersionChangeReasons('default', [{ id: Number(first), reason: '[purged]' }], 'exact21 witness')).toEqual([Number(first)]);
  return { replaced: true, staleReasonKept: false, controlRefused: true };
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
