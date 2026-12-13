/** Each first-day binding fails against the prior refusal and must return SQL-equivalent populated answers. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';
import { submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE } from '../../src/core/engine-sql/version-prune.ts';
import { LARGE_PAGE_VERSIONS_KEPT } from '../../src/core/page-body/limits.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { ReplacementTargetRow } from '../../src/core/engine-sql/facts-trust.ts';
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

/**
 * Every member this file touches is served on every arm, so a typed
 * `engine_capability_missing` refusal inside a case body is a lost engine
 * binding, never a pass: the Rust arm's harness counts a case that ENDS on a
 * typed refusal as a passing "stopped" case, which would let a store member
 * vanish from the Rust engine (an un-exported member refuses with
 * `engine_capability_missing`) slip through green. Wrapping the arm engine
 * turns any refusing member into a test failure that names it. The
 * keyless-remember case is the one exception: it deliberately expects the
 * raw_sql refusal and does not wrap.
 */
function strictEngine(engine: BrainEngine): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        // The transaction handle is an engine too: its members are bound the same way.
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            throw new Error(`${prop} stopped on engine_capability_missing: every member this case calls is served on every arm, so this refusal hides a lost engine binding`);
          }
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

/**
 * The full `readReplacementTarget` row as the arms compare it. Master reads `f.*`, so every column of
 * `facts` is present; the Rust store's readReplacementTarget row does not return the write-attribution
 * and typed-claim columns yet (all NULL here): `claim_metric`, `claim_value`, `claim_unit`,
 * `claim_period`, `write_request_id`, `write_principal_kind`, `write_principal_id`,
 * `last_write_request_id`, `last_write_principal_kind`, `last_write_principal_id`, `last_written_at`,
 * `attributed_to`, `source_window`. Those are left out on both sides until the store carries them.
 */
const REPLACEMENT_ROW_GAPS = ['claim_metric', 'claim_value', 'claim_unit', 'claim_period', 'write_request_id',
  'write_principal_kind', 'write_principal_id', 'last_write_request_id', 'last_write_principal_kind',
  'last_write_principal_id', 'last_written_at', 'attributed_to', 'source_window'];
function comparableReplacementRow(row: ReplacementTargetRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (REPLACEMENT_ROW_GAPS.includes(key)) continue;
    // Non-deterministic across arms (Postgres sequences keep counting across resets; `created_at` is the
    // write time): normalised to markers. Everything else compares exactly, including the `Date` instance
    // the pinned `valid_from` comes back as on every arm.
    if (key === 'id') { out[key] = '<id>'; continue; }
    if (key === 'created_at') { out[key] = value instanceof Date ? '<written-at>' : value; continue; }
    out[key] = value;
  }
  return out;
}

describe('engine parity: first-day fact bindings', () => {
  parityTest('lockSourceShared permits the source write in its transaction', { methods: ['lockSourceShared', 'readFactForForget'] }, async (engine, backend) => {
    engine = strictEngine(engine);
    await page(engine);
    const row = await engine.transaction(async tx => { await tx.lockSourceShared('default'); return fact(tx); });
    expect((await engine.readFactForForget(row.id))?.expired_at).toBeNull();
    return { count: 1 };
  });
  parityTest('listFactsToRetireFromPage selects session and exact or pattern context only', { methods: ['listFactsToRetireFromPage'] }, async (engine, backend) => {
    engine = strictEngine(engine);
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
  parityTest('listLexicalContestCandidates respects trust, source and member-page boundaries', { methods: ['listLexicalContestCandidates'] }, async (engine, backend) => {
    engine = strictEngine(engine);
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
  parityTest('listRestatedPrivateCopies requires a stronger same-entity private row and no world copy', { methods: ['listRestatedPrivateCopies'] }, async (engine, backend) => {
    engine = strictEngine(engine);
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
  parityTest('pruneHoldingPageVersions keeps the newest versions past the retention and per-write caps and is idempotent',
    { methods: ['pruneHoldingPageVersions', 'countPageVersionRows'], timeout: 180_000 }, async (engine, backend) => {
      engine = strictEngine(engine);
      await engine.putPage('memory/unattributed', note);
      const id = (await engine.readPageSnapshot('memory/unattributed', { sourceId: 'default' }))!.page.id;
      // More versions than retention (LARGE_PAGE_VERSIONS_KEPT) AND than one write prunes
      // (HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE), so the case proves WHICH end of the history the
      // prune keeps: the newest versions, never the oldest.
      const beforeIds: number[] = [];
      for (let i = 0; i < LARGE_PAGE_VERSIONS_KEPT + HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE + 1; i++) {
        beforeIds.push(Number((await engine.createVersion('memory/unattributed', { sourceId: 'default' })).id));
      }
      const newestFirst = [...beforeIds].sort((a, b) => b - a);
      const before = await engine.countPageVersionRows(id);
      expect(before).toBe(beforeIds.length);
      // One write drains at most HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE of the oldest excess versions.
      expect(await engine.pruneHoldingPageVersions(id)).toBe(HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE);
      expect(await engine.countPageVersionRows(id)).toBe(before - HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE);
      // The survivors are the NEWEST versions of the page: the prune keeps the newest
      // LARGE_PAGE_VERSIONS_KEPT and drains the oldest excess, so the first write leaves the newest
      // six (the retention five plus the one excess write the per-write cap spared).
      // getVersions reads newest first, and the kept ids must be the newest of `beforeIds` in that order.
      const kept = (await engine.getVersions('memory/unattributed', { sourceId: 'default', includeBody: false })).map(row => Number(row.id));
      expect(kept).toEqual(newestFirst.slice(0, before - HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE));
      // The drain continues one version a write down to the retention line, then stops (idempotent).
      expect(await engine.pruneHoldingPageVersions(id)).toBe(1);
      expect((await engine.getVersions('memory/unattributed', { sourceId: 'default', includeBody: false })).map(row => Number(row.id)))
        .toEqual(newestFirst.slice(0, LARGE_PAGE_VERSIONS_KEPT));
      expect(await engine.countPageVersionRows(id)).toBe(LARGE_PAGE_VERSIONS_KEPT);
      expect(await engine.pruneHoldingPageVersions(id)).toBe(0);
      // The prune also writes its history marks (`markPrunedHistory`): `pages.version_history_gap_at`
      // is stamped, and each retained version just before a pruned one gets `successor_pruned`. No
      // typed member reads either column (`getVersions` selects neither; the page gap column is not in
      // the Page projection), and this all-inline history leaves `successor_pruned` NULL on every kept
      // row: the pruned block is always the oldest, so each pruned row's predecessor is pruned too. The
      // kept set above is the observable the marks hang on; the marks themselves are pinned per store in
      // the store's own version-prune tests.
      return { pruned: HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE, kept: before - HOLDING_PAGE_VERSIONS_PRUNED_PER_WRITE, secondPrune: 1, keptAtEnd: LARGE_PAGE_VERSIONS_KEPT, thirdPrune: 0 };
    });
  parityTest('readClaimWithdrawal distinguishes hidden provenance from own-page and visible ledger rows', { methods: ['readClaimWithdrawal'] }, async (engine, backend) => {
    engine = strictEngine(engine);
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
  parityTest('readFactVisibility never returns another source fact', { methods: ['readFactVisibility'] }, async (engine, backend) => {
    engine = strictEngine(engine);
    const row = await fact(engine, { visibility: 'private' });
    expect(await engine.readFactVisibility(row.id, 'default')).toEqual({ visibility: 'private' });
    expect(await engine.readFactVisibility(row.id, 'missing-source')).toBeNull();
    expect(await engine.readFactVisibility(-1, 'default')).toBeNull();
    return { visibility: 'private', wrongSource: null };
  });
  parityTest('readMemberPageWithdrawal applies the members own-page and readable provenance rules', { methods: ['readMemberPageWithdrawal'] }, async (engine, backend) => {
    engine = strictEngine(engine);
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
  parityTest('readMemberPageWithdrawal counts a backing row with no pages row for an owner with no member principal', { methods: ['readMemberPageWithdrawal'] }, async (engine, backend) => {
    engine = strictEngine(engine);
    // The SQL owner rule renders FALSE without a valid member principal, so `NOT EXISTS (page AND NOT FALSE)` holds exactly
    // when the backing row's source page and entity page have no pages row: such a row is readable and its withdrawal applies.
    const ghost = await fact(engine, { source_markdown_slug: 'notes/no-such-page' });
    await engine.expireFactSuperseded(ghost.id, null);
    await engine.insertFactWithdrawal('default', 'world', CLAIM, ENTITY, AT);
    const q = { sourceId: 'default', visibility: 'world', fact: CLAIM, entitySlug: ENTITY, page: OWN, owner: true, identity: [] as string[], satisfied: [] as string[] };
    const bothAbsent = (await engine.readMemberPageWithdrawal(q))?.subject ?? null;
    expect(bothAbsent).toBe(ENTITY);
    // Only the source page is absent: the entity page's pages row closes the row, as the SQL's second NOT EXISTS does.
    await engine.putPage(ENTITY, { ...note, title: 'Alice Example' });
    const sourceAbsent = (await engine.readMemberPageWithdrawal(q))?.subject ?? null;
    expect(sourceAbsent).toBeNull();
    // Only the entity page is absent: the source page's pages row closes the row.
    const other = 'people/charlie-example';
    await page(engine);
    const backed = await fact(engine, { source_markdown_slug: PAGE, entity_slug: other });
    await engine.expireFactSuperseded(backed.id, null);
    await engine.insertFactWithdrawal('default', 'world', CLAIM, other, AT);
    const entityAbsent = (await engine.readMemberPageWithdrawal({ ...q, entitySlug: other }))?.subject ?? null;
    expect(entityAbsent).toBeNull();
    return { bothAbsent, sourceAbsent, entityAbsent };
  });
  parityTest('readMemberPageWithdrawal judges the owner by the owner read rule, which an owner-only source does not close', { methods: ['readMemberPageWithdrawal'] }, async (engine, backend) => {
    engine = strictEngine(engine);
    await createSource(engine, backend, 'vault', { owner_only: true });
    await engine.putPage(PAGE, note, { sourceId: 'vault' });
    const row = await engine.transaction(tx => tx.insertFacts([{ fact: CLAIM, source: 'chat', entity_slug: ENTITY, visibility: 'world', source_markdown_slug: PAGE, row_num: 1 } as never], { source_id: 'vault' }));
    await engine.expireFactSuperseded(row.ids[0]!, null);
    await engine.insertFactWithdrawal('vault', 'world', CLAIM, ENTITY, AT);
    const q = { sourceId: 'vault', visibility: 'world', fact: CLAIM, entitySlug: ENTITY, page: OWN, owner: false, identity: ['member:alice-example'], satisfied: [] as string[] };
    // A member's read keeps the owner-only rule: the backing row's page is closed to it.
    expect(await engine.readMemberPageWithdrawal(q)).toBeNull();
    // The owner read rule has no owner-only test: the owner reads the backing row, so the withdrawal applies.
    const owner = await engine.readMemberPageWithdrawal({ ...q, owner: true });
    expect(owner?.subject).toBe(ENTITY);
    return { member: null, owner: owner?.subject };
  });
  parityTest('readReplacementTarget enforces source and private provenance with explicit own-page override', { methods: ['readReplacementTarget'] }, async (engine, backend) => {
    engine = strictEngine(engine);
    await engine.putPage(PAGE, { ...note, frontmatter: { visibility: 'private' } });
    // A pinned event date: the target row's `valid_from` must come back as the same `Date` instance on
    // every arm (the Rust row codec converts it with the row's other date columns).
    const row = await fact(engine, { source_markdown_slug: PAGE, valid_from: new Date(AT) });
    const q = { sourceId: 'default', targetId: row.id, ownPage: null, lock: true };
    const local = await engine.transaction(tx => tx.readReplacementTarget(q));
    expect(Number(local?.id)).toBe(row.id);
    expect(local).toMatchObject({ fact: CLAIM, withdrawn: false });
    expect(local!.valid_from).toEqual(new Date(AT));
    expect(await engine.readReplacementTarget({ ...q, sourceId: 'missing-source' })).toBeNull();
    expect(await engine.readReplacementTarget({ ...q, excludePrivate: true })).toBeNull();
    const own = await engine.readReplacementTarget({ ...q, excludePrivate: true, ownPage: PAGE });
    expect(Number(own?.id)).toBe(row.id); expect(own?.fact).toBe(CLAIM);
    // Every column both arms return compares exactly, dates as `Date` instances (comparableReplacementRow).
    return { local: comparableReplacementRow(local!), own: comparableReplacementRow(own!) };
  });
  parityTest('readPendingWriteReceipt matches the principal and request and returns queued state', { methods: ['readPendingWriteReceipt'] }, async (engine, backend) => {
    engine = strictEngine(engine);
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
  parityTest('keyless managed remember saves new, replacement and holding-page facts (the Rust arm stops on raw_sql)', {
    methods: ['listLexicalContestCandidates', 'listRestatedPrivateCopies', 'readReplacementTarget', 'pruneHoldingPageVersions'],
  }, async (engine, backend) => {
    await page(engine);
    await engine.putPage(ENTITY, { ...note, type: 'person' });
    await engine.setConfig('embedding_disabled', 'true');
    const ctx: OperationContext = { engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true },
      dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const remember = (fact: string, extra: Record<string, unknown> = {}) => submitRememberMutation(ctx,
      { fact, entity: ENTITY, visibility: 'world', provenance: 'first-day parity', ...extra }, 30000);
    try {
      if (backend === 'rust') {
        // Not converted yet: the remember preparation still reads with `engine.executeRaw`
        // (src/core/persistence/memory-prepare.ts `activeUnlinkedCopy`), which the Rust engine refuses
        // before anything is saved. The request is admitted first, so the stop happens in preparation,
        // and the write receipt it surfaces keeps only the error code and message (no capability field).
        // The case owns that stop instead of letting the harness wave it through: the code must be
        // engine_capability_missing and the message must name the raw_sql capability, so any other
        // capability stop or a completed remember fails here. When remember settles on Rust, this
        // branch goes and the Rust arm runs the full case below.
        try {
          await remember('The example project uses blue widgets.');
          throw new Error('[rust] keyless managed remember completed, but the remember path still reads with engine.executeRaw and must stop on the typed raw_sql refusal');
        } catch (error) {
          const failure = error as { code?: unknown; message?: unknown } | null;
          expect({ code: failure?.code, namesRawSql: /\(it needs the raw_sql capability\)/.test(String(failure?.message ?? '')) })
            .toEqual({ code: 'engine_capability_missing', namesRawSql: true });
          // The receipt dropped the capability field; restore it from the message checked above, so the harness
          // counts this terminal stop as the raw_sql refusal (and nothing else).
          throw Object.assign(error as object, { capability: 'raw_sql' });
        }
      }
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
