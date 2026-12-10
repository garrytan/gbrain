/** Each first-day binding fails against the prior refusal and must return SQL-equivalent populated answers. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';
import { submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/alice-example';
const PAGE = 'notes/first-day';
const OWN = 'memory/members/alice-example';
const CLAIM = 'Alice Example leads platform.';
const AT = '2026-01-02T12:00:00.000Z';
const note = { type: 'note' as const, title: 'First day', compiled_truth: 'Body.', timeline: '' };
async function page(engine: BrainEngine) { await engine.putPage(PAGE, note); }
async function fact(engine: BrainEngine, overrides: Record<string, unknown> = {}) {
  const { trust_tier, ...values } = overrides;
  return engine.transaction(async tx => {
    if (trust_tier) await tx.applyTransactionSettings(['gbrain.write_trust_tier'], [String(trust_tier)]);
    const input = { fact: CLAIM, source: 'chat', entity_slug: ENTITY, visibility: 'world' as const, ...values };
    if (values.source_markdown_slug) {
      const result = await tx.insertFacts([{ ...input, row_num: 1 } as never], { source_id: 'default' });
      return { id: result.ids[0]! };
    }
    return tx.insertFact(input, { source_id: 'default' });
  });
}

describe('engine parity: first-day fact bindings', () => {
  parityTest('lockSourceShared permits the source write in its transaction', { methods: ['lockSourceShared', 'readFactForForget'] }, async (engine) => {
    await page(engine);
    const row = await engine.transaction(async tx => { await tx.lockSourceShared('default'); return fact(tx); });
    expect((await engine.readFactForForget(row.id))?.expired_at).toBeNull();
    return { count: 1 };
  });
  parityTest('listFactsToRetireFromPage selects session and exact or pattern context only', { methods: ['listFactsToRetireFromPage'] }, async (engine) => {
    const a = await fact(engine, { source_session: 'connector:default:example' });
    const b = await fact(engine, { fact: 'Exact context.', context: PAGE });
    const c = await fact(engine, { fact: 'Pattern context.', context: `${PAGE}#chunk=3` });
    const gone = await fact(engine, { fact: 'Gone.', source_session: 'connector:default:example' });
    await engine.expireFactSuperseded(gone.id, null);
    await fact(engine, { fact: 'Unrelated.', context: 'notes/other' });
    const rows = await engine.listFactsToRetireFromPage('default', 'connector:default:example', PAGE, `${PAGE}#%`);
    expect(rows.map(row => Number(row.id))).toEqual([a.id, b.id, c.id]);
    expect(await engine.listFactsToRetireFromPage('missing-source', 'connector:default:example', PAGE, '%')).toEqual([]);
    return rows.map(({ id: _, ...row }) => row);
  });
  parityTest('listLexicalContestCandidates respects trust, source and member-page boundaries', { methods: ['listLexicalContestCandidates'] }, async (engine) => {
    const owner = await fact(engine, { trust_tier: 'operator_curated' });
    await fact(engine, { fact: 'Lower tier.', trust_tier: 'external_untrusted' });
    await engine.putPage(OWN, { ...note, type: 'memory' });
    const member = await fact(engine, { fact: 'Member row.', trust_tier: 'operator_curated', source_markdown_slug: OWN });
    const q = { sourceId: 'default', entitySlug: ENTITY, kind: 'fact', visibility: 'world', writer: 'external_untrusted' as const };
    expect((await engine.listLexicalContestCandidates(q)).map(row => Number(row.id))).toEqual([owner.id]);
    expect((await engine.listLexicalContestCandidates({ ...q, pageSlug: OWN })).map(row => Number(row.id))).toEqual([member.id]);
    expect(await engine.listLexicalContestCandidates({ ...q, writer: 'operator_curated' })).toEqual([]);
    expect(await engine.listLexicalContestCandidates({ ...q, sourceId: 'missing-source' })).toEqual([]);
    return { ordinary: CLAIM, member: 'Member row.' };
  });
  parityTest('listRestatedPrivateCopies requires a stronger same-entity private row and no world copy', { methods: ['listRestatedPrivateCopies'] }, async (engine) => {
    const privateRow = await fact(engine, { visibility: 'private', trust_tier: 'operator_curated' });
    const q = { sourceId: 'default', claim: CLAIM, entity: ENTITY, writer: 'external_untrusted' as const };
    expect((await engine.listRestatedPrivateCopies(q)).map(row => ({ ...row, id: Number(row.id) }))).toEqual([{ id: privateRow.id, visibility: 'private', trust_tier: 'operator_curated' }]);
    await fact(engine, { entity_slug: 'people/other-example' });
    expect(await engine.listRestatedPrivateCopies(q)).toHaveLength(1);
    expect(await engine.listRestatedPrivateCopies({ ...q, writer: 'operator_curated' })).toEqual([]);
    expect(await engine.listRestatedPrivateCopies({ ...q, sourceId: 'missing-source' })).toEqual([]);
    await fact(engine);
    expect(await engine.listRestatedPrivateCopies(q)).toEqual([]);
    return { privateMatched: true, otherEntityDoesNotWiden: true, worldSuppresses: true };
  });
  parityTest('pruneHoldingPageVersions keeps the newest five and is idempotent', { methods: ['pruneHoldingPageVersions', 'countPageVersionRows'] }, async (engine) => {
    await engine.putPage('memory/unattributed', note);
    const id = (await engine.readPageSnapshot('memory/unattributed', { sourceId: 'default' }))!.page.id;
    for (let i = 0; i < 8; i++) await engine.createVersion('memory/unattributed', { sourceId: 'default' });
    const before = await engine.countPageVersionRows(id);
    expect(await engine.pruneHoldingPageVersions(id)).toBe(before - 5);
    expect(await engine.countPageVersionRows(id)).toBe(5);
    expect(await engine.pruneHoldingPageVersions(id)).toBe(0);
    return { kept: 5, secondPrune: 0 };
  });
  parityTest('readClaimWithdrawal distinguishes hidden provenance from own-page and visible ledger rows', { methods: ['readClaimWithdrawal'] }, async (engine) => {
    await engine.putPage(PAGE, { ...note, frontmatter: { visibility: 'private' } });
    const row = await fact(engine, { source_markdown_slug: PAGE });
    await engine.expireFactSuperseded(row.id, null);
    await engine.insertFactWithdrawal('default', 'world', CLAIM, ENTITY, AT);
    const q = { sourceId: 'default', visibility: 'world', fact: CLAIM, entitySlug: ENTITY, ownPage: null };
    const local = await engine.readClaimWithdrawal(q);
    expect(local.hidden).toBe(false); expect(local.row?.subject).toBe(ENTITY);
    const hidden = await engine.readClaimWithdrawal({ ...q, excludePrivate: true });
    expect(hidden).toEqual({ hidden: true, row: null });
    const own = await engine.readClaimWithdrawal({ ...q, excludePrivate: true, ownPage: PAGE });
    expect(own.hidden).toBe(false); expect(own.row?.subject).toBe(ENTITY);
    expect(await engine.readClaimWithdrawal({ ...q, sourceId: 'missing-source' })).toEqual({ hidden: false, row: null });
    return { local: local.row?.subject, hidden, own: own.row?.subject };
  });
  parityTest('readFactVisibility never returns another source fact', { methods: ['readFactVisibility'] }, async (engine) => {
    const row = await fact(engine, { visibility: 'private' });
    expect(await engine.readFactVisibility(row.id, 'default')).toEqual({ visibility: 'private' });
    expect(await engine.readFactVisibility(row.id, 'missing-source')).toBeNull();
    expect(await engine.readFactVisibility(-1, 'default')).toBeNull();
    return { visibility: 'private', wrongSource: null };
  });
  parityTest('readMemberPageWithdrawal applies the members own-page and readable provenance rules', { methods: ['readMemberPageWithdrawal'] }, async (engine) => {
    await engine.putPage(PAGE, { ...note, frontmatter: { visibility: 'private' } });
    const row = await fact(engine, { source_markdown_slug: PAGE });
    await engine.expireFactSuperseded(row.id, null);
    await engine.insertFactWithdrawal('default', 'world', CLAIM, ENTITY, AT);
    const q = { sourceId: 'default', visibility: 'world', fact: CLAIM, entitySlug: ENTITY, page: OWN, owner: false, identity: [] as string[], satisfied: [] as string[] };
    expect(await engine.readMemberPageWithdrawal(q)).toBeNull();
    expect(await engine.readMemberPageWithdrawal({ ...q, owner: true })).toBeNull();
    const owner = await engine.readMemberPageWithdrawal({ ...q, owner: true, identity: ['member:alice-example'] });
    expect(owner).toBeNull(); // Owner status does not bypass the private-page floor.
    await engine.putPage(PAGE, note);
    expect((await engine.readMemberPageWithdrawal(q))?.subject).toBe(ENTITY);
    expect(await engine.readMemberPageWithdrawal({ ...q, owner: true })).toBeNull();
    expect((await engine.readMemberPageWithdrawal({ ...q, owner: true, identity: ['member:alice-example'] }))?.subject).toBe(ENTITY);
    await engine.insertFactWithdrawal('default', 'world', CLAIM, OWN, AT);
    expect((await engine.readMemberPageWithdrawal(q))?.subject).toBe(OWN);
    expect((await engine.readMemberPageWithdrawal({ ...q, owner: true }))?.subject).toBe(OWN);
    expect(await engine.readMemberPageWithdrawal({ ...q, sourceId: 'missing-source' })).toBeNull();
    return { hidden: null, ownerPrivatePage: owner, own: OWN };
  });
  parityTest('readReplacementTarget enforces source and private provenance with explicit own-page override', { methods: ['readReplacementTarget'] }, async (engine) => {
    await engine.putPage(PAGE, { ...note, frontmatter: { visibility: 'private' } });
    const row = await fact(engine, { source_markdown_slug: PAGE });
    const q = { sourceId: 'default', targetId: row.id, ownPage: null, lock: true };
    const local = await engine.transaction(tx => tx.readReplacementTarget(q));
    expect(Number(local?.id)).toBe(row.id);
    expect(local).toMatchObject({ fact: CLAIM, withdrawn: false });
    expect(await engine.readReplacementTarget({ ...q, sourceId: 'missing-source' })).toBeNull();
    expect(await engine.readReplacementTarget({ ...q, excludePrivate: true })).toBeNull();
    const own = await engine.readReplacementTarget({ ...q, excludePrivate: true, ownPage: PAGE });
    expect(Number(own?.id)).toBe(row.id); expect(own?.fact).toBe(CLAIM);
    return { local: local!.fact, hidden: null, own: CLAIM };
  });
  parityTest('readPendingWriteReceipt matches the principal and request and returns queued state', { methods: ['readPendingWriteReceipt'] }, async (engine) => {
    const requestId = 'b0000000-0000-4000-8000-000000000021';
    const principalId = 'b0000000-0000-4000-8000-000000000022';
    const source = await engine.readSourceMembership('default');
    await engine.insertWriteRequest({ principalKind: 'local_cli', principalId, requestId, operation: 'remember', sourceId: 'default',
      sourceIncarnation: source!.incarnation, pageId: null, slug: PAGE, worktreeId: null, topologyGeneration: null,
      digest: 'd'.repeat(64), intent: {}, authority: {}, intentBytes: 2, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
      admitterVersion: 'parity', admitterHostId: null, counterKeys: [], clientRequestId: null, state: 'queued', deferredRefreshId: null });
    expect(await engine.readPendingWriteReceipt('local_cli', principalId, requestId)).toEqual({ request_id: requestId, state: 'queued' });
    expect(await engine.readPendingWriteReceipt('remote', principalId, requestId)).toBeNull();
    expect(await engine.readPendingWriteReceipt('local_cli', 'missing-principal', requestId)).toBeNull();
    return { state: 'queued' };
  });
  parityTest('keyless managed remember saves new, replacement and holding-page facts without refusals', {
    methods: ['listLexicalContestCandidates', 'listRestatedPrivateCopies', 'readReplacementTarget', 'pruneHoldingPageVersions'],
  }, async (engine) => {
    await page(engine);
    await engine.putPage(ENTITY, { ...note, type: 'person' });
    await engine.setConfig('embedding_disabled', 'true');
    const ctx: OperationContext = { engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true },
      dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const remember = (fact: string, extra: Record<string, unknown> = {}) => submitRememberMutation(ctx,
      { fact, entity: ENTITY, visibility: 'world', provenance: 'first-day parity', ...extra }, 30000);
    try {
      const first = await remember('The example project uses blue widgets.');
      expect(first).toHaveProperty('id');
      const replacement = await remember('The example project uses green widgets.', { replaces: first.id });
      expect(replacement).toHaveProperty('id');
      await remember('An unrelated holding-page observation.', { entity: null, infer_entity: false });
      await remember('A second unrelated holding-page observation.', { entity: null, infer_entity: false });
      return { saved: true, replaced: true, holdingAppend: true };
    } finally { await disposePersistenceConsumer(engine); }
  });

});
