/**
 * C1 journal parity: the journal reads a `remember` write makes before it admits (persistence/journal.ts
 * `getWriteRequest`, the replay lookup, and `assertPageRequestIdentity`, the lifecycle id check), the admission
 * itself (`admitWrite`: limits, declaration, source lock, graduation and schema gates, request row), the write
 * wait's progress poll (`getWriteRequestProgress`, which `remember` and `put_pages` wait on), and the forget check
 * every fact writer runs before it saves a claim (facts/withdrawal.ts `isFactWithdrawn`, `isBoundFactWithdrawn`),
 * on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each helper returns the same answer on every arm: the admitted request for its own principal and
 *    request id, null for another principal or an unknown id, and an idempotency conflict only for a local writer's
 *    request id that a topology change already used. `admitWrite` admits once, replays the same row, charges the
 *    counters once, and refuses a lifecycle id, a changed intent and a replaced source without charging them; the
 *    request row it writes and the counters match on every arm. `readJournalLimitRows` returns the limit config rows,
 *    then the largest segmented page body in bytes. `getWriteRequestProgress` returns the same nine progress columns
 *    of a queued request, and null for an unknown id. `isFactWithdrawn` matches a forgotten claim on its source, at its
 *    visibility (or any when none is given), and on its entity or a member page; `isBoundFactWithdrawn` also matches the
 *    claim's original subject. A prepared remember (persistence/memory-prepare.ts) reads the embedding config once and
 *    re-reads it with `getConfigValues(keys, { forShare: true })` on its publication transaction: unchanged it validates,
 *    inside the transaction it sees that transaction's own change, and a changed generation refuses as a revision
 *    conflict. The graduation gate is the one fork: it refuses on a PGLite or
 *    Postgres graduation target in progress, and a Rust brain (which cannot hold a custody record) never reaches it.
 *  - Regression: on a Rust brain these helpers sent raw SQL through `executeRaw`, which the Rust engine never serves,
 *    so `gbrain remember` (CLI and MCP) stopped before it admitted anything. The progress poll did the same once a
 *    write was admitted, so the wait polled a refusal until its deadline. The forget check also sent raw SQL, so
 *    `remember` on a Rust brain stopped at it even before admission.
 *    The prepared remember read its embedding config with raw SQL too, so preparation refused on a Rust brain.
 *  - Why existing coverage misses it: the member parity files cover `readWriteRequest` and `readTopologyChange`
 *    themselves (persistence.test.ts covers `readWriteRequestProgress`, withdrawal-match-direct.test.ts covers
 *    `isFactWithdrawn`), not the helpers that a write calls, and those helpers still sent their own statements.
 *  - Seam: none. Real engines; the helpers run as a write calls them. Generated ids, sequences and times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { admitWrite, assertLifetimeIdHeadroom, assertPageRequestIdentity, getWriteRequest, getWriteRequestProgress, type WriteAdmission } from '../../src/core/persistence/journal.ts';
import type { JournalLimits, Principal, WriteRequest } from '../../src/core/persistence/model.ts';
import { submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { STORAGE_ROLE } from '../../src/core/storage-manifest/door.ts';
import { setTargetState, withGraduationRun } from '../../src/core/persistence/graduation-schema.ts';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import { isBoundFactWithdrawn, isFactWithdrawn } from '../../src/core/facts/withdrawal.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { prepareMemoryMutation } from '../../src/core/persistence/memory-prepare.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { finishPreparationStalled } from '../../src/core/persistence/coordinator.ts';
import { waitFor } from '../helpers/wait-for.ts';
import { startClaimPhase } from '../../src/core/persistence/claim-phase.ts';
import { decideSingleFact } from '../../src/core/facts/single-prepare.ts';
import { configureGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { findActiveUnlinkedFactCopy } from '../../src/core/engine-sql/facts-purge.ts';
import type { EngineRawRead } from '../../src/core/engine-sql/facts-purge.ts';
import { remoteProvenanceFloorSql } from '../../src/core/search/private-visibility.ts';
import { onOwnedMemoryPageSql } from '../../src/core/access/member-facts.ts';
import { retireSupersededFact } from '../../src/core/engine-sql/facts-trust.ts';
import type { PreparedMutation } from '../../src/core/persistence/coordinator.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { withBeliefBatch, publicationBeliefOptions } from '../../src/core/belief/ledger.ts';
import { publicationAttribution } from '../../src/core/persistence/attribution.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { nextSeq, type Invalidation } from '../../src/shadow/invalidations.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000a1';
const OTHER = 'a0000000-0000-4000-8000-0000000000a2';
const KEYS = [`principal:local_cli:${WRITER}`, 'brain'];
const ADMITTED = 'b0000000-0000-4000-8000-0000000000b1';
const LIFECYCLE = 'b0000000-0000-4000-8000-0000000000b2';
const PROGRESS = 'b0000000-0000-4000-8000-0000000000b3';
const UNKNOWN = 'b0000000-0000-4000-8000-0000000000bf';
const GRANT = { sourceIds: ['default'], operations: ['remember'], scopes: ['read', 'write'], slugPrefixes: ['people/'] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SMALL = 'openai:text-embedding-3-small';
const LARGE = 'openai:text-embedding-3-large';
const EMBEDDING_KEYS = ['embedding_dimensions', 'embedding_model'];
const local = (id: string): Principal => ({ kind: 'local_cli', id });
const remote = (id: string): Principal => ({ kind: 'oauth_client', id });

/** A local writer's remember admission on `default` at `incarnation`, with `over` replacing any field. */
function rememberAdmission(incarnation: string, requestId: string, over: Partial<WriteAdmission> = {}): WriteAdmission {
  const intent = { kind: 'remember', slug: 'people/alice-example', fact: 'Alice prefers green tea' };
  return { principal: local(WRITER), operation: 'remember', sourceId: 'default', sourceIncarnation: incarnation, slug: 'people/alice-example',
    pageId: null, requestId, callerIntent: intent, intent, worktreeId: null, topologyGeneration: null,
    authority: { version: 1, principal: local(WRITER), remote: false, scopes: ['write'], sourceId: 'default', sourceIncarnation: incarnation }, ...over } as WriteAdmission;
}

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** The error code and message a call ends with, or 'ok'. */
const outcome = (run: () => Promise<unknown>) =>
  strictly(run).then(() => 'ok', (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`);

/** Admits one queued remember request for the local writer on `sourceId` outside a transaction; the request row id. */
async function admit(engine: BrainEngine, requestId: string, sourceId = 'default'): Promise<string> {
  const source = await engine.readSourceMembership(sourceId);
  await engine.lockPersistenceCounters(KEYS);
  const row = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'remember', sourceId,
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'remember', slug: 'people/alice-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  return row.id;
}

/** Claims request `id` and holds it deferred for its source's import, as the consumer does (the hold is a seed on the SQL arms). */
async function holdForImport(engine: BrainEngine, backend: ParityBackend, id: string): Promise<void> {
  const token = 'd0000000-0000-4000-8000-0000000c1ef0';
  await engine.stampWriteClaim(id, token, 60_000, '{}');
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('held for import fixture');
    await brain.refreshWrite({ kind: 'hold_for_import', id, token, importFrom: '' });
    return;
  }
  await engine.executeRaw(`UPDATE persistence_requests SET state='deferred',deferred_import_from='',deferred_refresh_id=NULL,execution_token=NULL,
    claim_expires_at=NULL,blocked_reason=NULL,claim_phase=NULL,updated_at=now() WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running'
    AND set_config('gbrain.persistence_protocol','2',true)='2' AND set_config('gbrain.refresh_barrier','1',true)='1'`, [id, token]);
}

describe('engine parity: C1 journal reads before a remember admits', () => {
  parityTest('getWriteRequest finds the admitted request for its principal and request id only', {
    methods: ['readWriteRequest', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async engine => {
    const before = await strictly(() => getWriteRequest(engine, local(WRITER), ADMITTED));
    await admit(engine, ADMITTED);
    const row = await strictly(() => getWriteRequest(engine, local(WRITER), ADMITTED));
    const answers = {
      before,
      found: row ? { principal: [row.principal_kind, row.principal_id], request: row.request_id, operation: row.operation, state: row.state, slug: row.slug,
        source: row.source_id, intent: row.intent, columns: Object.keys(row).sort() } : null,
      otherPrincipal: await strictly(() => getWriteRequest(engine, local(OTHER), ADMITTED)),
      otherKind: await strictly(() => getWriteRequest(engine, remote(WRITER), ADMITTED)),
      unknown: await strictly(() => getWriteRequest(engine, local(WRITER), UNKNOWN)),
      notUuid: await outcome(() => getWriteRequest(engine, local(WRITER), 'not-a-uuid')),
    };
    expect(answers.before).toBeNull();
    expect(answers.found).toMatchObject({ principal: ['local_cli', WRITER], request: ADMITTED, operation: 'remember', state: 'queued', slug: 'people/alice-example' });
    expect([answers.otherPrincipal, answers.otherKind, answers.unknown]).toEqual([null, null, null]);
    return answers;
  });

  parityTest('assertPageRequestIdentity refuses only a local writer request id that a topology change used', {
    methods: ['readTopologyChange', 'insertTopologyChange'],
  }, async engine => {
    const before = await outcome(() => assertPageRequestIdentity(engine, local(WRITER), LIFECYCLE));
    await engine.insertTopologyChange({ principalId: WRITER, requestId: LIFECYCLE, digest: 'lifecycle-digest', operation: 'remove', sourceId: 'default',
      sourceIncarnation: null, worktreeIds: [], state: 'committed', terminalBytes: 20, outcome: null });
    const answers = {
      before,
      used: await outcome(() => assertPageRequestIdentity(engine, local(WRITER), LIFECYCLE)),
      otherWriter: await outcome(() => assertPageRequestIdentity(engine, local(OTHER), LIFECYCLE)),
      otherId: await outcome(() => assertPageRequestIdentity(engine, local(WRITER), UNKNOWN)),
      remoteCaller: await outcome(() => assertPageRequestIdentity(engine, remote(WRITER), LIFECYCLE)),
      notUuid: await outcome(() => assertPageRequestIdentity(engine, local(WRITER), 'not-a-uuid')),
    };
    expect(answers).toMatchObject({ before: 'ok', otherWriter: 'ok', otherId: 'ok', remoteCaller: 'ok' });
    expect(answers.used).toStartWith('idempotency_conflict: ');
    return answers;
  });

  parityTest('getWriteRequestProgress, the write wait\'s poll, returns a queued request\'s progress columns and null for an unknown id', {
    methods: ['readWriteRequestProgress', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
  }, async engine => {
    await admit(engine, PROGRESS);
    const id = (await strictly(() => getWriteRequest(engine, local(WRITER), PROGRESS)))!.id;
    const row = await strictly(() => getWriteRequestProgress(engine, id));
    const answers = {
      queued: row && { columns: Object.keys(row).sort(), state: row.state, errorCode: row.error_code ?? null, errorMessage: row.error_message ?? null,
        outcome: row.outcome ?? null, blocked: row.blocked_reason ?? null, deferredRefresh: row.deferred_refresh_id ?? null,
        deferredImport: row.deferred_import_from ?? null, completed: row.completed_at != null, updated: row.updated_at != null },
      unknown: await strictly(() => getWriteRequestProgress(engine, UNKNOWN)),
    };
    expect(answers.queued).toMatchObject({ state: 'queued', errorCode: null, completed: false });
    expect(answers.queued?.columns).toEqual(['blocked_reason', 'completed_at', 'deferred_import_from', 'deferred_refresh_id', 'error_code', 'error_message', 'outcome', 'state', 'updated_at']);
    expect(answers.unknown).toBeNull();
    return answers;
  });

  parityTest('isFactWithdrawn, remember\'s forget check, matches a forgotten claim by source, visibility and subject', {
    methods: ['isFactWithdrawn'],
  }, async (engine, backend) => {
    const claim = 'Alice-example prefers green tea';
    const seed = (visibility: string, subject: string) => backend === 'rust'
      ? (engine as RustEngine).openStore('isFactWithdrawn').brain.insertFactWithdrawal('default', visibility, claim, subject, null)
      : engine.insertFactWithdrawal('default', visibility, claim, subject, null);
    const check = (sourceId: string, visibility: string | null, entity: string | null, member: string | null = null) =>
      strictly(() => isFactWithdrawn(engine, sourceId, visibility, claim, entity, member));
    const before = await check('default', 'private', 'people/alice-example');
    await seed('private', 'people/alice-example');
    await seed('world', 'notes/member-example');
    const answers = {
      before,
      entity: await check('default', 'private', 'people/alice-example'),
      anyVisibility: await check('default', null, 'people/alice-example'),
      otherVisibility: await check('default', 'world', 'people/alice-example'),
      otherSource: await check('other', 'private', 'people/alice-example'),
      otherEntity: await check('default', 'private', 'people/bob-example'),
      memberPage: await check('default', 'world', 'people/bob-example', 'notes/member-example'),
      otherClaim: await strictly(() => isFactWithdrawn(engine, 'default', 'private', 'Alice-example prefers coffee', 'people/alice-example')),
      boundOriginal: await strictly(() => isBoundFactWithdrawn(engine, 'default', 'private', claim, 'people/bob-example', 'people/alice-example')),
      boundNeither: await strictly(() => isBoundFactWithdrawn(engine, 'default', 'private', claim, 'people/bob-example', 'people/carol-example')),
    };
    expect(answers).toEqual({ before: false, entity: true, anyVisibility: true, otherVisibility: false, otherSource: false,
      otherEntity: false, memberPage: true, otherClaim: false, boundOriginal: true, boundNeither: false });
    return answers;
  });
  parityTest('readJournalLimitRows reads the limit keys, then the largest page stored in segments', {
    methods: ['setConfig', 'createSegmentedPageShell', 'flipBodyGeneration', 'readJournalLimitRows'],
  }, async engine => {
    // Key order is not part of the contract (the statement has no ORDER BY): rows by key, the size row (key null) last.
    const limits = async () => (await strictly(() => engine.readJournalLimitRows()))
      .map(row => ({ key: row.key, value: row.value }))
      .sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const none = await limits();
    await engine.setConfig('persistence.limits.principal_outstanding', '7');
    await engine.setConfig('pages.max_bytes', '4096');
    await engine.setConfig('pages.segmented_storage', 'on');
    await engine.setConfig('persistence.limitsX', 'not a limit key');
    await engine.setConfig('pages.flip_retire_max_rows', '9');
    const configured = await limits();
    await engine.createSegmentedPageShell('notes/shell-only', { type: 'note', title: 'Shell only', frontmatter: {} }, { sourceId: 'default' });
    const shellOnly = await limits();
    await publishSegmentedPage(engine, 'notes/small', [segmentText('# Small\nshort body\n')]);
    await publishSegmentedPage(engine, 'notes/large', [segmentText('# Large\nfirst segment of the larger page\n'),
      segmentText('## More\nsecond segment, so this page is the largest\n')]);
    const segmented = await limits();
    const answers = { none, configured, shellOnly, segmented };
    expect(segmented.at(-1)).toEqual({ key: null, value: String(new TextEncoder().encode('# Large\nfirst segment of the larger page\n## More\nsecond segment, so this page is the largest\n').byteLength) });
    return answers;
  });
  // A full lifetime-id cap refuses with the quota contract; its remediation value reads the admission rate first.
  parityTest('a full lifetime-id cap refuses a write with the quota contract, and readAdmissionRate reads the first id alone', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'setConfig', 'readJournalLimitRows', 'readCounterRows', 'readAdmissionRate'],
  }, async engine => {
    await admit(engine, ADMITTED);
    const sampled = await strictly(() => engine.readAdmissionRate(local(WRITER)));
    const firstOnly = await strictly(() => engine.readAdmissionRate(null, { sample: false }));
    const firstOnlyWriter = await strictly(() => engine.readAdmissionRate(local(WRITER), { sample: false }));
    await engine.setConfig('persistence.limits.brain_lifetime_ids', '1');
    const brainFull = await outcome(() => assertLifetimeIdHeadroom(engine as never, local(WRITER), 1));
    await engine.setConfig('persistence.limits.brain_lifetime_ids', '5');
    await engine.setConfig('persistence.limits.principal_lifetime_ids', '1');
    const writerFull = await outcome(() => assertLifetimeIdHeadroom(engine as never, local(WRITER), 1));
    const answers = {
      sampled: { first: sampled.first_request_id !== null, admissions: sampled.admissions, gross: sampled.gross },
      firstOnly: { ...firstOnly, first_request_id: firstOnly.first_request_id === sampled.first_request_id },
      firstOnlyWriter: { ...firstOnlyWriter, first_request_id: firstOnlyWriter.first_request_id === sampled.first_request_id },
      brainFull, writerFull,
    };
    expect(answers.sampled).toEqual({ first: true, admissions: 1, gross: 4096 });
    expect(answers.firstOnly).toEqual({ first_request_id: true, admissions: 0, age_seconds: null, gross: null, net: null });
    expect(answers.firstOnlyWriter).toEqual(answers.firstOnly);
    expect(brainFull).toStartWith('write_quota_exhausted: Write capacity exhausted:');
    expect(brainFull).toContain('(1 used of 1)');
    expect(writerFull).toStartWith('write_quota_exhausted: Write capacity exhausted:');
    return answers;
  });

  // A local_cli principal over its cap is still admitted on a source below its fair share; a refusal names the source that
  // holds the most requests, the first in byte order on a tie. 'a-c' sorts before 'ab' in bytes, after it in en_US.
  parityTest('a local writer over its outstanding cap is refused naming the top source, the byte-first source on a tie', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'countOutstandingBySource'],
  }, async (engine, backend) => {
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: { ...GRANT, sourceIds: ['*'] } });
    for (const id of ['a-c', 'ab']) await createSource(engine, backend, id);
    let next = 0;
    const seed = async (sourceId: string, n: number) => {
      for (let i = 0; i < n; i++) await admit(engine, `b0000000-0000-4000-8000-0000000c1e${String(++next).padStart(2, '0')}`, sourceId);
    };
    const onSource = async (sourceId: string, requestId: string, principalOutstanding: number) => {
      const incarnation = (await engine.readSourceMembership(sourceId))!.incarnation;
      const base = rememberAdmission(incarnation, requestId);
      return outcome(() => admitWrite(engine, { ...base, sourceId, authority: { ...base.authority, sourceId } } as WriteAdmission, { principalOutstanding }));
    };
    await seed('a-c', 2);
    await seed('ab', 2);
    const tie = await onSource('a-c', 'b0000000-0000-4000-8000-0000000c1ea1', 4);
    await seed('ab', 1);
    const top = await onSource('ab', 'b0000000-0000-4000-8000-0000000c1ea2', 5);
    const share = await onSource('default', 'b0000000-0000-4000-8000-0000000c1ea3', 5);
    const answers = { tie, top, share };
    expect(answers).toEqual({
      tie: 'queue_capacity: Write capacity exhausted: principal outstanding requests (source a-c holds 2).',
      top: 'queue_capacity: Write capacity exhausted: principal outstanding requests (source ab holds 3).',
      share: 'ok',
    });
    return answers;
  });

  // GST-1623: a managed sync job is admitted past a cap by the writes it holds for its import, on the brain counter
  // (every principal's held writes) and on its principal's counter (that principal's only).
  parityTest('a managed sync job is admitted past the brain or principal cap by the writes held for its import', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim',
      'countHeldBehindImport', 'countOutstandingBySource'],
  }, async (engine, backend) => {
    // The managed sync job is a submit_job outside people/: a grant with no operation or prefix limit admits it.
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: { ...GRANT, operations: null, slugPrefixes: null } });
    const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await holdForImport(engine, backend, await admit(engine, 'b0000000-0000-4000-8000-0000000c1eb0'));
    const job = (requestId: string, over: Partial<JournalLimits>) => outcome(() => admitWrite(engine, rememberAdmission(incarnation, requestId, {
      operation: 'submit_job', slug: '__managed_sync__', intent: { kind: 'managed_sync_import', passId: requestId },
      callerIntent: { kind: 'managed_sync_import', passId: requestId } }), over));
    const answers = {
      brainForm: await job('b0000000-0000-4000-8000-0000000c1eb1', { brainOutstanding: 1 }),
      principalForm: await job('b0000000-0000-4000-8000-0000000c1eb2', { principalOutstanding: 2 }),
      pastHeld: await job('b0000000-0000-4000-8000-0000000c1eb3', { principalOutstanding: 1 }),
      held: { brain: await engine.countHeldBehindImport('default', null), writer: await engine.countHeldBehindImport('default', local(WRITER)) },
    };
    expect(answers).toEqual({ brainForm: 'ok', principalForm: 'ok',
      pastHeld: 'queue_capacity: Write capacity exhausted: principal outstanding requests (source default holds 3).',
      held: { brain: { count: 1, bytes: 100 }, writer: { count: 1, bytes: 100 } } });
    return answers;
  });

  parityTest('admitWrite admits a local remember once, replays it, and refuses a lifecycle id or a replaced source', {
    // The graduation gate members (hasPersistenceTable, readGraduationGateRow) are not declared: SQL arms call them and
    // Rust never does (a Rust brain cannot hold a custody record); the fork case below pins both sides.
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'insertTopologyChange', 'readCounterRows', 'readWriteRequest', 'readJournalLimitRows',
      'declarePersistence', 'findTopologyChanges', 'insertWriteRequest'],
  }, async engine => {
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const source = (await engine.readSourceMembership('default'))!;
    const admission = (requestId: string, over: Partial<WriteAdmission> = {}) => rememberAdmission(source.incarnation, requestId, over);
    // Every column admission writes that does not differ by construction (ids, times): the same row on every arm.
    // `sequence` is a serial id too: a Postgres sequence is not reset with the brain, so it is compared within a run.
    const shape = (row: object) => {
      const { id: _id, sequence: _s, created_at: _c, updated_at: _u, admitted_at: _a, ...rest } = row as Record<string, unknown>;
      return Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, v instanceof Date ? '<time>' : typeof v === 'bigint' ? Number(v)
          // The source incarnation is a fresh uuid per brain, in its column and inside the stored authority.
          : v !== null && typeof v === 'object' ? JSON.parse(JSON.stringify(v).replaceAll(source.incarnation, '<incarnation>'))
          : v === source.incarnation ? '<incarnation>' : v]));
    };
    const counters = async () => (await engine.readCounterRows(['brain', `principal:local_cli:${WRITER}`]))
      .map(c => ({ key: c.key, outstanding: Number(c.outstanding_count), lifetime: Number(c.lifetime_ids) })).sort((a, b) => a.key.localeCompare(b.key));
    const first = await strictly(() => admitWrite(engine, admission(ADMITTED)));
    const afterFirst = await counters();
    let replayed = 0;
    const replay = await strictly(() => admitWrite(engine, admission(ADMITTED), undefined, undefined, { onReplay: () => { replayed++; } }));
    await engine.insertTopologyChange({ principalId: WRITER, requestId: LIFECYCLE, digest: 'lifecycle-digest', operation: 'remove', sourceId: 'default',
      sourceIncarnation: null, worktreeIds: [], state: 'committed', terminalBytes: 20, outcome: null });
    const answers = {
      first: shape(first), sameRow: replay.id === first.id && replay.sequence === first.sequence, replayed, afterFirst, afterReplay: await counters(),
      lifecycle: await outcome(() => admitWrite(engine, admission(LIFECYCLE))),
      changedIntent: await outcome(() => admitWrite(engine, admission(ADMITTED, { callerIntent: { kind: 'remember', slug: 'people/alice-example', fact: 'other' } }))),
      replacedSource: await outcome(() => admitWrite(engine, admission(UNKNOWN, { sourceIncarnation: 'c0000000-0000-4000-8000-0000000000c9' }))),
      stored: await getWriteRequest(engine, local(WRITER), ADMITTED).then(row => ({ ...shape(row!), sameSequence: row!.sequence === first.sequence })),
      afterRefusals: await counters(),
    };
    expect(answers).toMatchObject({ first: { request_id: ADMITTED, state: 'queued', operation: 'remember' }, sameRow: true, replayed: 1 });
    expect(answers.lifecycle).toStartWith('idempotency_conflict: ');
    expect(answers.replacedSource).toStartWith('source_changed: ');
    return answers;
  });

  parityTest('a local remember refuses a missing source or the storage shelf from the source row, before it admits', {
    methods: ['readSourceWriteRow'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'shelf', { role: STORAGE_ROLE });
    const ctx = { engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    const remember = (sourceId: string) => outcome(() => submitRememberMutation(ctx,
      { fact: 'Alice prefers green tea', entity: 'people/alice-example', provenance: 'parity', source_id: sourceId }, 0));
    const answers = { missing: await remember('absent-source'), shelf: await remember('shelf') };
    expect(answers.missing).toStartWith('source_changed: The write source is not active.');
    expect(answers.shelf).toStartWith('storage_source_managed: ');
    return answers;
  });

  parityTest('decideSingleFact finds the active copy of a claim and reads its candidates\' fence metadata', {
    methods: ['insertFacts', 'findActiveSingleFact', 'listSingleFactMetadata'],
  }, async engine => {
    const claim = 'Alice prefers green tea';
    const entity = 'people/alice-example';
    const seeds: Array<[string, { entity_slug: string | null; visibility: 'world' | 'private'; attributed_to: string | null; source_markdown_slug: string | null; row_num: number | null }]> = [
      ['loose', { entity_slug: entity, visibility: 'world', attributed_to: null, source_markdown_slug: null, row_num: null }],
      ['fenced', { entity_slug: entity, visibility: 'world', attributed_to: 'user', source_markdown_slug: entity, row_num: 1 }],
      ['private', { entity_slug: null, visibility: 'private', attributed_to: null, source_markdown_slug: null, row_num: null }],
      ['member', { entity_slug: entity, visibility: 'world', attributed_to: null, source_markdown_slug: 'memory/members/bob-example', row_num: 1 }],
    ];
    // Fact ids are serial (a Postgres sequence is not reset with the brain), so rows are compared by name.
    const label = new Map<number, string>();
    for (const [name, s] of seeds) {
      // `as never`: insertFacts' type names fence rows, and two seeds are pageless copies (the row a remember writes).
      const { ids } = await strictly(() => engine.insertFacts([{ fact: claim, source: 'parity', kind: 'preference', valid_from: new Date('2026-01-02T00:00:00Z'), ...s } as never], { source_id: 'default' }));
      label.set(Number(ids[0]), name);
    }
    const ids = [...label.keys()];
    const find = (over: Partial<Parameters<BrainEngine['findActiveSingleFact']>[0]>) => strictly(() => engine.findActiveSingleFact({
      sourceId: 'default', entitySlug: entity, visibility: 'world', fact: '  alice prefers GREEN tea ', attributedTo: null, pageSlug: null, remoteFloor: false, ...over }))
      .then(row => row && label.get(Number(row.id)));
    const answers = {
      oldest: await find({}),
      newest: await find({ newest: true }),
      onPage: await find({ pageSlug: entity }),
      otherSpeaker: await find({ attributedTo: 'someone-else' }),
      otherSpeakerOnPage: await find({ pageSlug: entity, attributedTo: 'someone-else' }),
      privateNoEntity: await find({ entitySlug: null, visibility: 'private' }),
      emptyPage: await find({ pageSlug: '' }),
      otherSource: await find({ sourceId: 'missing' }),
      remoteFloor: await find({ remoteFloor: true }),
    };
    // The caller: a remember of the same claim with no member page is a duplicate of the oldest active copy.
    const decision = await strictly(() => decideSingleFact(engine, 'default', { fact: claim, kind: 'preference', visibility: 'world', entity_slug: entity }, null));
    expect({ status: decision.status, candidate: label.get(Number((decision as { candidate?: { id: number } }).candidate?.id)) }).toEqual({ status: 'duplicate', candidate: 'loose' });
    expect(answers).toEqual({ oldest: 'loose', newest: 'fenced', onPage: 'fenced', otherSpeaker: 'loose', otherSpeakerOnPage: null,
      privateNoEntity: 'private', emptyPage: null, otherSource: null, remoteFloor: 'loose' });
    // The SQL has no ORDER BY, so the rows are compared by name; an id no row has answers nothing.
    const metadata = (await strictly(() => engine.listSingleFactMetadata({ sourceId: 'default', ids: [...ids, Math.max(...ids) + 1000], remoteFloor: false })))
      .map(m => ({ name: label.get(Number(m.id)), source_markdown_slug: m.source_markdown_slug, row_num: m.row_num, trust_tier: m.trust_tier,
        claim: [m.claim_metric, m.claim_unit, m.claim_period] }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const elsewhere = await strictly(() => engine.listSingleFactMetadata({ sourceId: 'missing', ids, remoteFloor: false }));
    expect(metadata.map(m => m.name)).toEqual(['fenced', 'loose', 'member', 'private']);
    expect(elsewhere).toEqual([]);
    return { answers, metadata, decision: decision.status };
  });

  parityTest('findActiveUnlinkedFactCopy, remember\'s linking read, finds the newest active copy of a claim with no entity', {
    methods: ['insertFacts', 'putPage', 'findActiveUnlinkedFactCopy'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/private', { type: 'note', title: 'Private', compiled_truth: 'Hidden.', timeline: '', frontmatter: { visibility: 'private' } });
    const claim = 'Alice prefers green tea';
    const nfc = 'Zoë likes café'.normalize('NFC');
    const from = new Date('2026-01-02T00:00:00Z');
    type Seed = { fact?: string; entity_slug?: string | null; visibility?: 'world' | 'private'; source_markdown_slug?: string | null;
      valid_from?: Date; valid_until?: Date | null; expired_at?: Date | null; source_id?: string };
    const seeds: Array<[string, Seed]> = [
      ['first', {}],
      ['folded', { fact: 'ALICE   prefers Green TEA' }],
      ['future', { valid_until: new Date('2999-01-01T00:00:00Z') }],
      ['linked', { entity_slug: 'people/alice-example' }],
      ['expired', { expired_at: new Date('2026-01-03T00:00:00Z') }],
      ['past', { valid_from: new Date('2019-01-01T00:00:00Z'), valid_until: new Date('2020-01-01T00:00:00Z') }],
      ['private', { visibility: 'private' }],
      ['member', { source_markdown_slug: 'memory/members/bob-example' }],
      ['scope', { source_markdown_slug: 'memory/scope' }],
      ['onPage', { source_markdown_slug: 'notes/plain' }],
      ['hidden', { source_markdown_slug: 'notes/private' }],
      ['elsewhere', { source_id: 'other' }],
      ['nfc', { fact: nfc }],
      ['upper', { fact: 'ZOË LIKES CAFÉ'.normalize('NFC') }],
      ['nfd', { fact: nfc.normalize('NFD') }],
    ];
    // Fact ids are serial (a Postgres sequence is not reset with the brain), so rows are compared by name.
    const label = new Map<number, string>();
    for (const [name, { source_id = 'default', ...s }] of seeds) {
      // `as never`: insertFacts' type names fence rows, and these are pageless copies with a provenance slug.
      const { ids } = await strictly(() => engine.insertFacts([{ fact: claim, source: 'parity', kind: 'preference', valid_from: from,
        entity_slug: null, visibility: 'world', source_markdown_slug: null, row_num: null, ...s } as never], { source_id }));
      label.set(Number(ids[0]), name);
    }
    const find = (over: Partial<Parameters<BrainEngine['findActiveUnlinkedFactCopy']>[0]>) => strictly(() => engine.findActiveUnlinkedFactCopy({
      sourceId: 'default', visibility: 'world', fact: '  alice PREFERS green   tea ', pageSlug: null, excludePrivate: false, ...over }))
      .then(row => row && label.get(Number(row.id)));
    const answers = {
      newest: await find({}),
      floor: await find({ excludePrivate: true }),
      privatePageNamed: await find({ pageSlug: 'notes/private', excludePrivate: true }),
      privatePageNoFloor: await find({ pageSlug: 'notes/private' }),
      memberPage: await find({ pageSlug: 'memory/members/bob-example' }),
      scopePage: await find({ pageSlug: 'memory/scope', excludePrivate: true }),
      plainPage: await find({ pageSlug: 'notes/plain' }),
      missingPage: await find({ pageSlug: 'notes/missing' }),
      emptyPage: await find({ pageSlug: '' }),
      emptyPageFloor: await find({ pageSlug: '', excludePrivate: true }),
      privateVisibility: await find({ visibility: 'private' }),
      otherSource: await find({ sourceId: 'other' }),
      missingSource: await find({ sourceId: 'missing' }),
      otherClaim: await find({ fact: 'Alice prefers coffee' }),
      nfc: await find({ fact: nfc }),
      nfd: await find({ fact: nfc.normalize('NFD') }),
      lowerNfc: await find({ fact: 'zoë likes café'.normalize('NFC') }),
    };
    expect(answers).toEqual({ newest: 'hidden', floor: 'onPage', privatePageNamed: 'hidden', privatePageNoFloor: 'hidden',
      memberPage: 'member', scopePage: 'scope', plainPage: 'onPage', missingPage: null, emptyPage: null, emptyPageFloor: null,
      privateVisibility: 'private', otherSource: 'elsewhere', missingSource: null, otherClaim: null,
      nfc: 'upper', nfd: 'nfd', lowerNfc: 'upper' });
    return answers;
  });

  parityTest('a remember with an entity links the unlinked copy of its claim when it prepares and when it validates', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'insertFacts', 'findActiveUnlinkedFactCopy', 'transaction'],
  }, async engine => {
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const label = new Map<number, string>();
    for (const name of ['older', 'unlinked']) {
      const { ids } = await strictly(() => engine.insertFacts([{ fact: 'Alice prefers green tea', source: 'parity', kind: 'preference',
        valid_from: new Date('2026-01-02T00:00:00Z'), entity_slug: null, visibility: 'world', source_markdown_slug: null, row_num: null } as never], { source_id: 'default' }));
      label.set(Number(ids[0]), name);
    }
    const source = (await engine.readSourceMembership('default'))!;
    const p = { fact: 'alice prefers GREEN tea', provenance: 'parity', entity_slug: 'people/alice-example', visibility: 'world', valid_from: '2026-01-02T00:00:00.000Z', valid_until: null };
    await strictly(() => admitWrite(engine, rememberAdmission(source.incarnation, ADMITTED, { callerIntent: p, intent: p })));
    const row = (await getWriteRequest(engine, local(WRITER), ADMITTED))!;
    const reads: string[] = [];
    const spied = linkingReads(engine, reads, label);
    const prepared = await strictly(() => prepareMemoryMutation(spied, row, { engine: engine.kind } as never));
    const validated = await outcome(() => spied.transaction(tx => prepared.validate!(tx)));
    const answers = { reads, noop: prepared.noop === true, validated };
    expect(answers).toEqual({ reads: ['engine:unlinked', 'tx:unlinked'], noop: false, validated: 'ok' });
    return answers;
  });

  parityTest('a prepared remember re-reads the embedding config inside its publication transaction and refuses a changed generation', {
    methods: ['getConfigValues', 'setConfig', 'transaction', 'insertLocalWriterRow', 'readSourceMembership', 'readWriteRequest'],
  }, async engine => {
    configureGateway({ embedding_model: SMALL, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'synthetic-only' } });
    __setEmbedTransportForTests((async (opts: { values: string[] }) => ({ embeddings: opts.values.map(() => [1, ...new Array(1535).fill(0)]) })) as never);
    try {
      await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
      await engine.setConfig('embedding_model', SMALL);
      await engine.setConfig('embedding_dimensions', '1536');
      const source = (await engine.readSourceMembership('default'))!;
      const p = { fact: 'Alice prefers green tea', provenance: 'parity', entity_slug: null, visibility: 'world', valid_from: '2026-01-02T00:00:00.000Z', valid_until: null };
      await strictly(() => admitWrite(engine, rememberAdmission(source.incarnation, ADMITTED, { callerIntent: p, intent: p })));
      const row = (await getWriteRequest(engine, local(WRITER), ADMITTED))!;
      const prepared = await strictly(() => prepareMemoryMutation(engine, row, { engine: engine.kind } as never));
      const stored = async () => (await engine.getConfigValues(EMBEDDING_KEYS)).map(r => [r.key, r.value]);
      // The re-check runs on the transaction handle, never on the outer engine.
      const seen: string[] = [];
      const unchanged = await outcome(() => observed(engine, seen).transaction(tx => prepared.validate!(tx)));
      // Inside the transaction the locking read sees the transaction's own uncommitted change; the rollback drops it.
      let inside: string[][] = [];
      await engine.transaction(async tx => {
        await tx.setConfig('embedding_model', LARGE);
        inside = (await strictly(() => tx.getConfigValues(EMBEDDING_KEYS, { forShare: true }))).map(r => [r.key, r.value]);
        throw new Error('roll back');
      }).catch(() => {});
      const afterRollback = await stored();
      await engine.setConfig('embedding_model', LARGE);
      const changed = await outcome(() => engine.transaction(tx => prepared.validate!(tx)));
      const answers = { embedded: prepared.noop !== true, unchanged, checkedOnTx: seen.filter(m => m === 'getConfigValues').length, inside, afterRollback, changed };
      expect(answers).toEqual({ embedded: true, unchanged: 'ok', checkedOnTx: 1,
        inside: [['embedding_dimensions', '1536'], ['embedding_model', LARGE]], afterRollback: [['embedding_dimensions', '1536'], ['embedding_model', SMALL]],
        changed: 'revision_conflict: The memory changed during semantic preparation.' });
      return answers;
    } finally {
      __setEmbedTransportForTests(null);
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    }
  });
});


// persistence/consumer.ts `abandonedRootBlock`: a preparation that outlives the hard ceiling has its request's attempt
// counter raised to the limit (engine-sql/persistence-upkeep.ts `floorPreparationAttempts`), so the next claim ends it
// `preparation_stalled`. Any brain's consumer runs this, so a Rust brain without managed mode must serve it: these cases
// keep the brain's own capabilities (nothing is lifted), and a refusal fails them.
describe('engine parity: the preparation-attempt floor on a brain without managed mode', () => {
  const HOST = 'e0000000-0000-4000-8000-0000000c1f01';
  const TOKEN = 'c0000000-0000-4000-8000-0000000c1f01';
  const time = (value: Date | string | undefined) => value === undefined ? NaN : new Date(value).getTime();

  parityTest('floorPreparationAttempts raises queued and running requests to the limit and leaves the rest', {
    methods: ['persistenceUpkeepStore', 'readWriteRequestById', 'stampWriteClaim', 'expireStaleWriteClaims', 'completeWriteRow', 'insertWriteRequest'],
  }, async (engine) => {
    const queued = await admit(engine, 'b0000000-0000-4000-8000-0000000c1f01');
    const running = await admit(engine, 'b0000000-0000-4000-8000-0000000c1f02');
    const above = await admit(engine, 'b0000000-0000-4000-8000-0000000c1f03');
    const terminal = await admit(engine, 'b0000000-0000-4000-8000-0000000c1f04');
    await engine.stampWriteClaim(running, TOKEN, 60_000, JSON.stringify({ phase: 'preparing', token: TOKEN }));
    // Four expired preparing claims, each charged when it is returned to the queue, put `above` at 4 attempts, over the limit of 3.
    for (let i = 0; i < 4; i++) {
      await engine.stampWriteClaim(above, TOKEN, -60_000, JSON.stringify({ phase: 'preparing', token: TOKEN }));
      await strictly(() => engine.expireStaleWriteClaims({ hostId: HOST, charge: true, deadOwners: [] }));
    }
    await engine.stampWriteClaim(terminal, TOKEN, 60_000, '{}');
    await engine.completeWriteRow({ id: terminal, state: 'committed', outcome: { status: 'parity' }, errorCode: null, errorMessage: null,
      consumerVersion: 'parity', consumerHostId: null, errorDetail: null, resultBytes: 0, counterKeys: KEYS, intentBytes: 100,
      retainedBytes: 800, terminalReservation: 4096, probePurges: false });
    const ids = { queued, running, above, terminal };
    const read = async () => Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => {
      const row = (await engine.readWriteRequestById(id))!;
      return [name, { state: row.state, attempts: Number(row.preparation_attempts ?? 0), at: time(row.updated_at) }] as const;
    })));
    const before = await read();
    await Bun.sleep(20);
    const store = await engine.persistenceUpkeepStore();
    await strictly(() => store.floorPreparationAttempts(queued, 3, { direct: true }));
    await strictly(() => store.floorPreparationAttempts(running, 3, { direct: false }));
    await strictly(() => store.floorPreparationAttempts(above, 3));
    await strictly(() => store.floorPreparationAttempts(terminal, 3, { direct: true }));
    await strictly(() => store.floorPreparationAttempts(UNKNOWN, 3, { direct: false }));
    const after = await read();
    // updated_at moves on every queued or running row the statement matches, as master's UPDATE sets it on each.
    const answers = Object.fromEntries(Object.keys(ids).map(name => [name, { state: after[name].state, before: before[name].attempts,
      after: after[name].attempts, moved: after[name].at > before[name].at }]));
    expect(answers).toEqual({
      queued: { state: 'queued', before: 0, after: 3, moved: true },
      running: { state: 'running', before: 0, after: 3, moved: true },
      above: { state: 'queued', before: 4, after: 4, moved: true },
      terminal: { state: 'committed', before: 0, after: 0, moved: false },
    });
    return answers;
  });

  parityTest('a floored request is finished preparation_stalled at its next claim, with the same receipt on every engine', {
    methods: ['persistenceUpkeepStore', 'stampWriteClaim', 'readWriteRequestById', 'insertWriteRequest'],
  }, async (engine) => {
    const id = await admit(engine, 'b0000000-0000-4000-8000-0000000c1f21');
    // The overrun floors the counter (consumer.ts `abandonedRootBlock`); the next claim sees it at the limit and finishes
    // the request without preparing it again, with the arguments the consumer passes (consumer.ts `executeRow`).
    await strictly(async () => (await engine.persistenceUpkeepStore()).floorPreparationAttempts(id, 3));
    const claimed = (await engine.stampWriteClaim(id, TOKEN, 60_000, JSON.stringify({ phase: 'preparing', token: TOKEN }))) as WriteRequest;
    const done = await strictly(() => finishPreparationStalled(engine, claimed, { step: null, waiting_on: 'unknown', limit: 3 }, false));
    const row = (await engine.readWriteRequestById(id))!;
    // The attempt stamp names this process's host id, which each engine derives for itself, and the build's version; the
    // rest is compared as stored.
    const detail = (d: Record<string, unknown> | null | undefined) => d && { ...d,
      attempt: { ...(d.attempt as Record<string, unknown>), consumer_host_id: UUID.test(String((d.attempt as Record<string, unknown>)?.consumer_host_id)),
        consumer_version: typeof (d.attempt as Record<string, unknown>)?.consumer_version } };
    const receipt = (r: WriteRequest) => ({ state: r.state, errorCode: r.error_code ?? null, errorMessage: r.error_message ?? null,
      errorDetail: detail(r.error_detail), outcome: r.outcome ?? null, attempts: Number(r.preparation_attempts ?? 0), token: r.execution_token ?? null });
    const answers = { returned: receipt(done), stored: receipt(row), claimedAttempts: Number(claimed.preparation_attempts ?? 0) };
    expect(answers.stored).toEqual(answers.returned);
    expect(answers).toMatchObject({ claimedAttempts: 3, stored: { state: 'failed', errorCode: 'preparation_stalled', attempts: 3, token: TOKEN, outcome: {},
      errorMessage: 'Preparation of this write was cut off 3 time(s) at its deadline, the limit of persistence.max_preparation_attempts (3); it is not claimed again. '
        + 'Run gbrain sources writer status --source default --json, fix or report what the step was waiting on, then submit the write again with a new request_id.',
      errorDetail: { origin: 'preparation_stall', attempts: 3, limit: 3, stage: 'preparation', step: null, waiting_on: 'unknown',
        attempt: { consumer_host_id: true, consumer_version: 'string' } } } });
    return answers;
  });

  // A real consumer whose preparer never settles. PGLite and Postgres run it through: the overrun floors the counter and the
  // next consumer's claim ends the request preparation_stalled, with equal receipts. The Rust arm is a gap pin, outside the
  // strict tally: "Rust consumer tick refuses at idle_probe and at the preparation-deadline release (C1 blocker)". Its tick
  // claims and prepares, and the overrun floors the counter at the limit, but releasing the overrun claim
  // (releaseUnpublishedClaim) refuses, so the request stays running and no next claim can end it; its idle probe refuses
  // too. A third refusing site, a changed refusal or a served site fails it, and the pin is then replaced by the Rust arm
  // of the full case.
  test('a preparation that outlives the ceiling is floored, and the next claim ends it preparation_stalled', async () => {
    const ran: ParityBackend[] = [];
    const receipts: Array<{ backend: ParityBackend; receipt: unknown }> = [];
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = arm.engine;
      const id = await admit(engine, 'b0000000-0000-4000-8000-0000000c1f11');
      const never = Promise.withResolvers<never>();
      const refusals: Array<{ phase: string | null; code: unknown; message: string }> = [];
      const others: unknown[] = [];
      let consumer: PersistenceConsumer | undefined;
      const onError = (error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== 'engine_capability_missing') { others.push(error); return; }
        refusals.push({ phase: consumer?.status().last_error?.phase ?? null, code, message: (error as Error).message });
      };
      const config = { engine: engine.kind } as never;
      const options = { hostId: HOST, pollMs: 20, preparationMs: 30, requestsOnly: true, onError };
      consumer = new PersistenceConsumer(engine, config, async () => never.promise, { ...options, preparationBudgets: { maxAttempts: 3, ceilingMs: 200 } });
      const attempts = async () => Number((await engine.readWriteRequestById(id))?.preparation_attempts ?? 0);
      try {
        consumer.start();
        if (arm.backend === 'rust') await Bun.sleep(1_500);
        else await waitFor(async () => refusals.length > 0 || await attempts() === 3, { timeoutMs: 5_000, label: 'the overrun floors the counter at the limit' });
      } finally {
        await consumer.stop();
      }
      ran.push(arm.backend);
      if (arm.backend === 'rust') {
        const row = (await engine.readWriteRequestById(id))!;
        const sites = [...new Map(refusals.map(r => [JSON.stringify(r), r])).values()]
          .sort((a, b) => String(a.phase).localeCompare(String(b.phase)));
        const refusal = "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.";
        expect({ state: row.state, attempts: Number(row.preparation_attempts ?? 0), sites, others: others.map(String) }).toEqual({
          state: 'running', attempts: 3, others: [],
          sites: [
            { phase: 'idle_probe', code: 'engine_capability_missing', message: refusal },
            { phase: null, code: 'engine_capability_missing',
              message: "This brain's engine does not support releaseUnpublishedClaim yet (it needs the persistence_journal capability), so nothing ran." },
          ],
        });
        continue;
      }
      expect({ backend: arm.backend, refusals, others: others.map(String), attempts: await attempts() })
        .toEqual({ backend: arm.backend, refusals: [], others: [], attempts: 3 });
      const fresh = new PersistenceConsumer(engine, config, async () => { throw new Error('a floored request is not prepared again'); },
        { ...options, preparationBudgets: { maxAttempts: 3 } });
      let row: WriteRequest | null = null;
      try {
        fresh.start();
        await waitFor(async () => (await engine.readWriteRequestById(id))?.state === 'failed', { timeoutMs: 5_000, label: 'the next claim fails it' });
        row = await engine.readWriteRequestById(id);
      } finally {
        await fresh.stop();
      }
      const receipt = { state: row!.state, errorCode: row!.error_code ?? null, errorMessage: row!.error_message ?? null,
        attempts: Number(row!.preparation_attempts ?? 0), others: others.map(String),
        errorDetail: { ...row!.error_detail, attempt: { consumer_host_id: UUID.test(String((row!.error_detail?.attempt as Record<string, unknown>)?.consumer_host_id)) } } };
      expect(receipt).toMatchObject({ state: 'failed', errorCode: 'preparation_stalled', attempts: 3, others: [],
        errorDetail: { origin: 'preparation_stall', attempts: 3, limit: 3, stage: 'preparation', attempt: { consumer_host_id: true } } });
      receipts.push({ backend: arm.backend, receipt });
    }
    // Every selected arm ran the case; none dropped out.
    expect(ran).toEqual(arms().map(arm => arm.backend));
    expect(ran.includes('rust')).toBe(rustArmRequested());
    const [first, ...rest] = receipts;
    for (const other of rest) expect(other).toEqual({ backend: other.backend, receipt: first!.receipt });
  }, 60_000);
});

/** `engine` with each `findActiveUnlinkedFactCopy` answer recorded in `reads` as `<handle>:<row name>`, on it and its transaction handles. */
function linkingReads(engine: BrainEngine, reads: string[], label: Map<number, string>, handle = 'engine'): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'findActiveUnlinkedFactCopy') {
        return async (...args: unknown[]) => {
          const row = await (value as (...a: unknown[]) => Promise<{ id: number } | null>).apply(target, args);
          reads.push(`${handle}:${row ? label.get(Number(row.id)) : 'none'}`);
          return row;
        };
      }
      if (prop === 'transaction') {
        return (fn: (tx: BrainEngine) => unknown, ...rest: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, [(tx: BrainEngine) => fn(linkingReads(tx, reads, label, 'tx')), ...rest]);
      }
      return value.bind(target);
    },
  });
}

/** `engine` with every member call on it, and on its transaction handles, recorded in `seen`. */
function observed(engine: BrainEngine, seen: string[]): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        seen.push(prop);
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(observed(tx, seen)), ...args.slice(1)];
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/**
 * `engine` with every member call that rejects or throws, on it and on its transaction handles, recorded in `rejected`
 * as `member: code: message`. A remember that still succeeds after such a call swallowed it in a catch: on a Rust brain
 * the transaction goes on after a refused statement, where PGLite and Postgres abort it.
 */
function watched(engine: BrainEngine, rejected: string[]): BrainEngine {
  const note = (prop: string, e: unknown) => {
    rejected.push(`${prop}: ${String((e as { code?: unknown } | null)?.code ?? 'no code')}: ${String((e as Error | null)?.message ?? e)}`);
  };
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(watched(tx, rejected)), ...args.slice(1)];
        }
        let out: unknown;
        try { out = (value as (...a: unknown[]) => unknown).apply(target, args); } catch (e) { note(prop, e); throw e; }
        if (out instanceof Promise) return out.catch((e: unknown) => { note(prop, e); throw e; });
        return out;
      };
    },
  });
}

// The one admission step that forks by engine, pinned on both sides. A PGLite or Postgres brain that is the target
// of a graduation still in progress refuses new writes, so the gate is live there. A Rust brain cannot hold a custody
// record (graduation moves PGLite to Postgres only), so its admission never reaches the gate's reads and admits.
test('admitWrite runs the graduation gate on PGLite and Postgres and never reaches it on Rust', async () => {
  // The table probe is cached per engine once it saw the table, so only the row read is sure to run on a SQL arm.
  const GATE = ['hasPersistenceTable', 'readGraduationGateRow'];
  const RUN = 'c0000000-0000-4000-8000-0000000000c1';
  expect(arms().length).toBeGreaterThan(0);
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const source = (await engine.readSourceMembership('default'))!;
    const admission = rememberAdmission(source.incarnation, ADMITTED);
    if (arm.backend !== 'rust') await withGraduationRun(engine, RUN, tx => setTargetState(tx, RUN, 'copying'));
    const seen: string[] = [];
    const result = await outcome(() => admitWrite(observed(engine, seen), admission));
    const reached = GATE.filter(m => seen.includes(m));
    if (arm.backend === 'rust') {
      expect({ backend: arm.backend, result, reached }).toEqual({ backend: arm.backend, result: 'ok', reached: [] });
    } else {
      expect({ backend: arm.backend, result: result.split(':')[0], reached }).toEqual({ backend: arm.backend, result: 'graduation_in_progress', reached: expect.arrayContaining(['readGraduationGateRow']) });
      expect(await getWriteRequest(engine, local(WRITER), ADMITTED)).toBeNull();
    }
  }
});

// The embedding config read a remember preparation makes carries no statement or read deadline, as on master: the
// preparation-budget race ends the work, not the read. With a clock that has run out, the read still finishes and the
// preparation returns on all three engines. A bound added to this read on Postgres fails here.
test('a remember preparation reads the embedding config with no deadline, even after its clock has run out', async () => {
  expect(arms().length).toBeGreaterThan(0);
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const source = (await engine.readSourceMembership('default'))!;
    const p = { fact: 'Alice prefers green tea', provenance: 'parity', entity_slug: null, visibility: 'world', valid_from: '2026-01-02T00:00:00.000Z', valid_until: null };
    await strictly(() => admitWrite(engine, rememberAdmission(source.incarnation, ADMITTED, { callerIntent: p, intent: p })));
    const row = (await getWriteRequest(engine, local(WRITER), ADMITTED))!;
    const seen: string[] = [];
    const clock = startClaimPhase(Date.now() - 10_000, undefined, 1);
    const result = await outcome(() => prepareMemoryMutation(observed(engine, seen), row, { engine: engine.kind } as never, undefined, clock));
    expect({ backend: arm.backend, result, read: seen.includes('getConfigValues') }).toEqual({ backend: arm.backend, result: 'ok', read: true });
  }
});

// Master c643da363d src/core/persistence/memory-prepare.ts activeUnlinkedCopy: the statement and binds remember's linking
// read sent, for each of its three forms, with the two fragments it interpolates (remoteProvenanceFloorSql('facts'),
// onOwnedMemoryPageSql('facts')) filled in. PGLite and Postgres send it through findActiveUnlinkedFactCopy unchanged.
test('findActiveUnlinkedFactCopy sends master\'s statement and binds in each of its three forms', async () => {
  const head = `SELECT id FROM facts
    WHERE source_id=$1 AND visibility=$2 AND entity_slug IS NULL AND expired_at IS NULL
      AND (valid_until IS NULL OR valid_until > now()) AND gbrain_fact_fingerprint(fact)=gbrain_fact_fingerprint($3)`;
  const tail = `
    ORDER BY id DESC LIMIT 1`;
  const sent: Array<{ text: string; params: unknown[] }> = [];
  const raw = (async (text: string, params: unknown[] = []) => { sent.push({ text, params }); return []; }) as unknown as EngineRawRead;
  const base = { sourceId: 'default', visibility: 'world', fact: 'Alice prefers green tea' };
  const onPage = await findActiveUnlinkedFactCopy(raw, { ...base, pageSlug: 'memory/members/bob-example', excludePrivate: true });
  const floored = await findActiveUnlinkedFactCopy(raw, { ...base, pageSlug: null, excludePrivate: true });
  const plain = await findActiveUnlinkedFactCopy(raw, { ...base, pageSlug: null, excludePrivate: false });
  expect([onPage, floored, plain]).toEqual([null, null, null]);
  expect(sent).toEqual([
    { text: `${head}
      AND source_markdown_slug=$4${tail}`, params: ['default', 'world', 'Alice prefers green tea', 'memory/members/bob-example'] },
    { text: `${head} AND ${remoteProvenanceFloorSql('facts')}
      AND ($4::text IS NULL AND NOT ${onOwnedMemoryPageSql('facts')})${tail}`, params: ['default', 'world', 'Alice prefers green tea', null] },
    { text: `${head}
      AND ($4::text IS NULL AND NOT ${onOwnedMemoryPageSql('facts')})${tail}`, params: ['default', 'world', 'Alice prefers green tea', null] },
  ]);
});

// persistence/memory-prepare.ts: a remember that supersedes a fact retires the old one inside its apply transaction
// (engine-sql/facts-trust.ts `retireSupersededFact`, master's statement). Every brain runs it, so a Rust brain must serve
// it in the remember transaction: a refusal fails these cases.
describe('engine parity: a remember retires the fact it supersedes', () => {
  const SUPERSEDER = 'b0000000-0000-4000-8000-0000000c1f31';
  const REPLACER = 'b0000000-0000-4000-8000-0000000c1f32';
  const ROLLED = 'b0000000-0000-4000-8000-0000000c1f33';
  const CLAIM = 'c0000000-0000-4000-8000-0000000c1f31';
  const ENTITY = 'people/alice-example';

  /** The facts of `ids`, as the columns a supersede changes: active or not, its end, what replaced it (by label). */
  async function factState(engine: BrainEngine, label: Map<number, string>): Promise<Record<string, unknown>> {
    const rows = await strictly(() => engine.listFactRowsByIds(['default'], [...label.keys()]));
    const out: Record<string, unknown> = {};
    for (const [id, name] of label) {
      const row = rows.find(r => Number(r.id) === id);
      out[name] = row ? { fact: row.fact, expired: row.expired_at !== null, valid_until: row.valid_until ? new Date(row.valid_until).toISOString() : null,
        superseded_by: row.superseded_by === null ? null : label.get(Number(row.superseded_by)) ?? `unlabelled ${String(row.superseded_by)}` } : 'missing';
    }
    return out;
  }

  /** Seeds one active fact on the entity in `default`; its id. */
  async function seed(engine: BrainEngine, fact: string, validUntil: Date | null = null): Promise<number> {
    const { ids } = await strictly(() => engine.insertFacts([{ fact, source: 'parity', kind: 'preference', valid_from: new Date('2026-01-02T00:00:00Z'),
      valid_until: validUntil, entity_slug: ENTITY, visibility: 'world', source_markdown_slug: null, row_num: null } as never], { source_id: 'default' }));
    return Number(ids[0]);
  }

  /** The trust proposals, write-gate receipts of `factIds` and belief events a remember leaves (the Rust store holds the three reads, so it is asked directly). */
  async function sideRows(engine: BrainEngine, backend: ParityBackend, factIds: number[]): Promise<{ proposals: number; receipts: number; beliefEvents: number }> {
    if (backend === 'rust') {
      const { brain } = (engine as RustEngine).openStore('supersede side rows fixture');
      const receipts = await Promise.all(factIds.map(async id => ((await brain.listWriteGateReceiptsFor('facts', String(id), 10)) as unknown[]).length));
      return { proposals: ((await brain.listTrustProposals({ status: 'all', limit: 500 })) as unknown[]).length,
        receipts: receipts.reduce((a, b) => a + b, 0), beliefEvents: ((await brain.listBeliefEventsForPurgeProbe('default', 0)) as unknown[]).length };
    }
    const receipts = await Promise.all(factIds.map(async id => (await engine.listWriteGateReceiptsFor('facts', String(id), 10)).length));
    return { proposals: (await engine.listTrustProposals({ status: 'all', limit: 500 })).length, receipts: receipts.reduce((a, b) => a + b, 0),
      beliefEvents: (await engine.listBeliefEventsForPurgeProbe('default', 0)).length };
  }

  /** A claimed remember of `p` by the local writer, prepared as the consumer prepares it. */
  async function preparedRemember(engine: BrainEngine, requestId: string, p: Record<string, unknown>) {
    const source = (await engine.readSourceMembership('default'))!;
    await strictly(() => admitWrite(engine, rememberAdmission(source.incarnation, requestId, { callerIntent: p, intent: p })));
    const row = (await getWriteRequest(engine, local(WRITER), requestId))!;
    const claimed = (await engine.stampWriteClaim(row.id, CLAIM, 60_000, JSON.stringify({ phase: 'preparing', token: CLAIM }))) as WriteRequest;
    return { claimed, prepared: await strictly(() => prepareMemoryMutation(engine, claimed, { engine: engine.kind } as never)) };
  }

  /**
   * The remember apply transaction: validate then apply, inside the coordinated write and the belief batch, as
   * coordinator.ts `publishMutation` runs them (its own request-row lock is raw SQL a Rust brain refuses, a tick-1 site).
   * `after` runs inside the transaction once apply returns; `wrap` changes the transaction handle apply sees.
   */
  function applyRemember(engine: BrainEngine, claimed: WriteRequest, prepared: PreparedMutation,
    opts: { after?: (tx: BrainEngine, outcome: Record<string, unknown>) => Promise<void>; wrap?: (tx: BrainEngine) => BrainEngine } = {}) {
    return engine.transaction(async raw => {
      const tx = opts.wrap ? opts.wrap(raw) : raw;
      await prepared.validate?.(tx);
      const outcome = await withCoordinatedWrite(tx, [claimed.source_id], () => withBeliefBatch(tx, publicationBeliefOptions(claimed, prepared.additionalPageKeys), () =>
        prepared.apply(tx, null)), publicationAttribution(claimed, prepared.trust));
      await opts.after?.(tx, outcome);
      return outcome;
    });
  }

  const p0 = { fact: 'Alice prefers green tea', provenance: 'parity', entity_slug: ENTITY, visibility: 'world', valid_from: '2026-01-02T00:00:00.000Z', valid_until: null };
  const replacing = (id: number, fact: string) => ({ ...p0, fact, valid_from: '2026-02-01T00:00:00.000Z', replaces: id });
  /** The receipt fields a supersede decides, with the fact ids as labels. */
  const receipt = (o: Record<string, unknown>, label: Map<number, string>) => {
    const name = (id: unknown) => label.get(Number(id)) ?? `unlabelled ${String(id)}`;
    const { id, superseded_fact_id, status_text, ...rest } = o;
    return { ...rest, id: name(id), ...(superseded_fact_id === undefined ? {} : { superseded_fact_id: name(superseded_fact_id) }),
      status_text: String(status_text).replace(/#(\d+)/g, (_m, n: string) => `#${name(n)}`) };
  };

  parityTest('retireSupersededFact expires and links only the source\'s unexpired old fact, and keeps its end without an until', {
    methods: ['insertFacts', 'retireSupersededFact', 'listFactRowsByIds', 'transaction'],
  }, async engine => {
    const label = new Map<number, string>();
    const add = async (name: string, until: Date | null = null) => { const id = await seed(engine, `Alice prefers ${name}`, until); label.set(id, name); return id; };
    const kept = new Date('2030-01-01T00:00:00.000Z');
    const timed = await add('timed'), open = await add('open', kept), twice = await add('twice'), foreign = await add('foreign');
    const fk = await add('fk'), rolled = await add('rolled'), control = await add('control'), next = await add('next'), later = await add('later');
    // Sub-second, entered with a non-UTC offset: every engine stores the same instant.
    const until = new Date('2026-03-04T05:06:07.891+05:30');
    const retire = (oldId: number, newId: number, u: Date | null = until, sourceId = 'default') =>
      outcome(() => engine.retireSupersededFact({ oldId, sourceId, newId, until: u }));
    const calls = {
      timed: await retire(timed, next),
      open: await retire(open, next, null),
      // Already expired: the second retire matches nothing, so the first link stays.
      twice: [await retire(twice, next), await retire(twice, later, new Date('2027-01-01T00:00:00.000Z'))],
      foreign: await retire(foreign, next, until, 'other-source'),
      belowOne: [await retire(0, next), await retire(-1, next)],
      absent: await retire(Math.max(...label.keys()) + 1000, next),
      // A new id that names no fact: the foreign key refuses once a row matched, and not when none did.
      fkMatched: await retire(fk, Math.max(...label.keys()) + 1000),
      fkUnmatched: await retire(Math.max(...label.keys()) + 1000, Math.max(...label.keys()) + 2000),
    };
    // The retire joins the caller's transaction: it is seen inside, and a rollback undoes it.
    let inside: unknown = null;
    const rollback = await outcome(() => engine.transaction(async tx => {
      await strictly(() => tx.retireSupersededFact({ oldId: rolled, sourceId: 'default', newId: next, until }));
      inside = (await factState(tx, new Map([[rolled, 'rolled'], [next, 'next']]))).rolled;
      throw new Error('roll back');
    }));
    // now(): the retire stamps expired_at with the transaction's time, the time a fact inserted in it is created at.
    let stamped: Record<string, unknown> = {};
    await engine.transaction(async tx => {
      const { ids } = await strictly(() => tx.insertFacts([{ fact: 'Alice prefers oolong', source: 'parity', kind: 'preference', valid_from: new Date('2026-01-02T00:00:00Z'),
        entity_slug: ENTITY, visibility: 'world', source_markdown_slug: null, row_num: null } as never], { source_id: 'default' }));
      await strictly(() => tx.retireSupersededFact({ oldId: control, sourceId: 'default', newId: Number(ids[0]), until: null }));
      stamped = { newId: Number(ids[0]) };
    });
    const [oldRow] = await strictly(() => engine.listFactRowsByIds(['default'], [control]));
    const [newRow] = await strictly(() => engine.listFactRowsByIds(['default'], [stamped.newId as number]));
    label.set(stamped.newId as number, 'oolong');
    const relation = Math.sign(new Date(oldRow!.expired_at!).getTime() - new Date((newRow as unknown as { created_at: Date }).created_at).getTime());
    const answers = { calls, rollback, inside, relation, state: await factState(engine, label) };
    expect(answers).toEqual({
      calls: { timed: 'ok', open: 'ok', twice: ['ok', 'ok'], foreign: 'ok', belowOne: ['ok', 'ok'], absent: 'ok',
        fkMatched: '23503: insert or update on table "facts" violates foreign key constraint "facts_superseded_by_fkey"', fkUnmatched: 'ok' },
      rollback: 'no code: roll back',
      inside: { fact: 'Alice prefers rolled', expired: true, valid_until: '2026-03-03T23:36:07.891Z', superseded_by: 'next' },
      relation: 0,
      state: {
        timed: { fact: 'Alice prefers timed', expired: true, valid_until: '2026-03-03T23:36:07.891Z', superseded_by: 'next' },
        open: { fact: 'Alice prefers open', expired: true, valid_until: '2030-01-01T00:00:00.000Z', superseded_by: 'next' },
        twice: { fact: 'Alice prefers twice', expired: true, valid_until: '2026-03-03T23:36:07.891Z', superseded_by: 'next' },
        foreign: { fact: 'Alice prefers foreign', expired: false, valid_until: null, superseded_by: null },
        fk: { fact: 'Alice prefers fk', expired: false, valid_until: null, superseded_by: null },
        rolled: { fact: 'Alice prefers rolled', expired: false, valid_until: null, superseded_by: null },
        control: { fact: 'Alice prefers control', expired: true, valid_until: null, superseded_by: 'oolong' },
        next: { fact: 'Alice prefers next', expired: false, valid_until: null, superseded_by: null },
        later: { fact: 'Alice prefers later', expired: false, valid_until: null, superseded_by: null },
        oolong: { fact: 'Alice prefers oolong', expired: false, valid_until: null, superseded_by: null },
      },
    });
    return answers;
  });

  parityTest('a second remember that replaces a fact retires it in the remember transaction, and a throw after apply keeps both facts', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'stampWriteClaim', 'retireSupersededFact', 'listFactRowsByIds', 'transaction'],
  }, async (raw, backend) => {
    await raw.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    // Every member call that rejects while the remembers succeed is a swallowed error; none may be.
    const swallowed: string[] = [];
    const engine = watched(raw, swallowed);
    const label = new Map<number, string>();
    const first = await preparedRemember(engine, ADMITTED, p0);
    const firstOut = await strictly(() => applyRemember(engine, first.claimed, first.prepared));
    label.set(Number(firstOut.id), 'green');
    const second = await preparedRemember(engine, SUPERSEDER, replacing(Number(firstOut.id), 'Alice prefers black coffee'));
    const secondOut = await strictly(() => applyRemember(engine, second.claimed, second.prepared));
    const swallowedBySecond = [...swallowed];
    label.set(Number(secondOut.id), 'coffee');
    const afterSecond = await factState(engine, label);
    const [oldRow] = await strictly(() => engine.listFactRowsByIds(['default'], [Number(firstOut.id)]));
    const [newRow] = await strictly(() => engine.listFactRowsByIds(['default'], [Number(secondOut.id)]));
    const relation = Math.sign(new Date(oldRow!.expired_at!).getTime() - new Date((newRow as unknown as { created_at: Date }).created_at).getTime());
    // A throw after apply, still inside the remember transaction: nothing of the third remember is kept.
    const third = await preparedRemember(engine, ROLLED, replacing(Number(secondOut.id), 'Alice prefers rooibos'));
    let thirdId = 0;
    const thrown = await outcome(() => applyRemember(engine, third.claimed, third.prepared, { after: async (_tx, o) => { thirdId = Number(o.id); throw new Error('after apply'); } }));
    label.set(thirdId, 'rooibos');
    const answers = { first: receipt(firstOut, label), second: receipt(secondOut, label), afterSecond, relation, thrown,
      afterThrow: await factState(engine, label), side: await sideRows(raw, backend, [...label.keys()]), swallowed: swallowedBySecond };
    expect(answers).toMatchObject({ swallowed: [], first: { status: 'inserted', id: 'green' }, second: { status: 'superseded', id: 'coffee', superseded_fact_id: 'green', replaced_by_caller: true },
      afterSecond: { green: { expired: true, superseded_by: 'coffee' }, coffee: { expired: false, superseded_by: null } }, relation: 0, thrown: 'no code: after apply',
      afterThrow: { green: { expired: true, superseded_by: 'coffee' }, coffee: { expired: false, superseded_by: null }, rooibos: 'missing' } });
    return answers;
  });

  parityTest('a remember with an entity links the unlinked copy of its claim, with the same receipt and rows, and swallows no error', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'stampWriteClaim', 'insertFacts', 'findActiveUnlinkedFactCopy', 'readReplacementTarget',
      'retireSupersededFact', 'listFactRowsByIds', 'transaction'],
  }, async (raw, backend) => {
    await raw.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const swallowed: string[] = [];
    const engine = watched(raw, swallowed);
    const label = new Map<number, string>();
    // The same claim saved earlier with no entity: the remember's linking step (memory-prepare.ts decideClaim) finds it and
    // replaces it, when it prepares and again under lock when it validates.
    const { ids } = await strictly(() => raw.insertFacts([{ fact: 'Alice prefers green tea', source: 'parity', kind: 'preference',
      valid_from: new Date('2026-01-02T00:00:00Z'), entity_slug: null, visibility: 'world', source_markdown_slug: null, row_num: null } as never], { source_id: 'default' }));
    label.set(Number(ids[0]), 'unlinked');
    const run = await preparedRemember(engine, ADMITTED, p0);
    const out = await strictly(() => applyRemember(engine, run.claimed, run.prepared));
    label.set(Number(out.id), 'linked');
    const [linkedRow] = await strictly(() => raw.listFactRowsByIds(['default'], [Number(out.id)]));
    // The link ends the unlinked copy at the moment the remember prepared (a clock read), so its end is compared as set.
    const state = await factState(raw, label) as Record<string, { valid_until: string | null }>;
    state.unlinked = { ...state.unlinked!, valid_until: state.unlinked!.valid_until === null ? null : 'set' };
    const answers = { receipt: receipt(out, label), state, entity: linkedRow?.entity_slug ?? null,
      side: await sideRows(raw, backend, [...label.keys()]), swallowed };
    expect(answers).toMatchObject({ swallowed: [], entity: ENTITY,
      receipt: { status: 'superseded', id: 'linked', superseded_fact_id: 'unlinked' },
      state: { unlinked: { expired: true, superseded_by: 'linked', valid_until: 'set' }, linked: { fact: 'Alice prefers green tea', expired: false, superseded_by: null } } });
    return answers;
  });

  /**
   * What the shadow follower does with `batches`: the lines it sends the child (watermarks without their times), the relations it marks dirty and
   * the writes it records lost, open and after close, each with a seed plan that follows `facts` and one that does not.
   */
  async function followerEffect(batches: Array<{ items: Invalidation[] }>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [name, relations] of [['factsFollowed', ['facts', 'pages']], ['factsNotFollowed', ['pages']]] as const) {
      const sent: unknown[] = [], dirty: string[] = [], lost: string[] = [];
      const make = () => new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never,
        send: (line: string) => { const { committed_at: _at, ...rest } = JSON.parse(line); sent.push(rest); return true; },
        rpc: async () => ({ relations: relations.map(relation => ({ relation, key: ['id'] })), carried: [], not_copied: [], gap_columns: [] }) as never,
        onDirty: (relation: string) => dirty.push(relation), onLost: (reason: string) => lost.push(reason) });
      const open = make();
      for (const b of batches) open.publish({ seq: nextSeq(), committed_at: 0, items: b.items });
      await open.settle();
      const openEffect = { sent: [...sent], dirty: [...dirty], lost: [...lost], pageLinkWrites: open.pageLinkWrites };
      sent.length = 0; dirty.length = 0; lost.length = 0;
      // Closed after its plan is read (a first batch on a relation no write here names), so a write after close is lost only when the plan follows it.
      const closed = make();
      closed.publish({ seq: nextSeq(), committed_at: 0, items: [{ kind: 'relation', relation: 'pages', reason: 'raw_sql' }] });
      await closed.settle();
      closed.close();
      lost.length = 0;
      for (const b of batches) closed.publish({ seq: nextSeq(), committed_at: 0, items: b.items });
      out[name] = { open: openEffect, lostAfterClose: [...lost] };
    }
    return out;
  }

  parityTest('the shadow follows a superseding remember as master did: the facts relation dirty, nothing invalid and nothing lost', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'stampWriteClaim', 'retireSupersededFact', 'transaction'],
  }, async engine => {
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const first = await preparedRemember(engine, ADMITTED, p0);
    const firstOut = await strictly(() => applyRemember(engine, first.claimed, first.prepared));
    const second = await preparedRemember(engine, SUPERSEDER, replacing(Number(firstOut.id), 'Alice prefers black coffee'));
    const batches: Array<{ items: Invalidation[] }> = [];
    const shadowed = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => { batches.push(b); } } } } as never) as BrainEngine;
    const secondOut = await strictly(() => applyRemember(shadowed, second.claimed, second.prepared));
    await new Promise(resolve => setImmediate(resolve));
    // Master sends the retire as raw SQL (memory-prepare.ts), which the follow wrapper publishes as the whole facts relation; the insert's row item merges into it.
    const master = [{ items: [{ kind: 'relation', relation: 'facts', reason: 'raw_sql' } as Invalidation] }];
    const effect = await followerEffect(batches);
    const answers = { status: secondOut.status, batches: batches.length, effect, masterEffect: await followerEffect(master) };
    expect(answers.status).toBe('superseded');
    // One batch, the whole facts relation, as master's; only the reason differs (raw_sql there), and no follower or ledger output reads a relation item's reason.
    expect(batches.map(b => b.items)).toEqual([[{ kind: 'relation', relation: 'facts', reason: 'relation_level' }]]);
    expect(answers.effect).toEqual(answers.masterEffect);
    expect(answers.effect).toEqual({
      factsFollowed: { open: { sent: [{ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'facts' }], dirty: ['facts'], lost: [], pageLinkWrites: 0 },
        lostAfterClose: ['published_after_close'] },
      factsNotFollowed: { open: { sent: [], dirty: [], lost: [], pageLinkWrites: 0 }, lostAfterClose: [] },
    });
    return answers;
  });

  parityTest('a supersede that refuses inside the remember transaction keeps no new fact and leaves the old fact as it was', {
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'stampWriteClaim', 'retireSupersededFact', 'listFactRowsByIds', 'transaction', 'readWriteRequestById'],
  }, async (engine, backend) => {
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash', grant: GRANT });
    const label = new Map<number, string>();
    const first = await preparedRemember(engine, ADMITTED, p0);
    const firstOut = await strictly(() => applyRemember(engine, first.claimed, first.prepared));
    const oldId = Number(firstOut.id);
    label.set(oldId, 'green');
    const before = await sideRows(engine, backend, [oldId]);
    // The supersede call is changed on the transaction handle: once to a new id that names no fact (the foreign key),
    // once to an old id that is not a whole number (the bigint cast).
    const bent = (change: (q: Parameters<BrainEngine['retireSupersededFact']>[0]) => Parameters<BrainEngine['retireSupersededFact']>[0]) => (tx: BrainEngine) =>
      new Proxy(tx, { get: (target, key, receiver) => key === 'retireSupersededFact'
        ? (q: Parameters<BrainEngine['retireSupersededFact']>[0]) => target.retireSupersededFact(change(q))
        : Reflect.get(target, key, receiver) });
    const runs: Record<string, unknown> = {};
    for (const [name, requestId, change] of [
      ['missingNew', SUPERSEDER, (q: Parameters<BrainEngine['retireSupersededFact']>[0]) => ({ ...q, newId: q.newId + 1000 })],
      ['badOld', REPLACER, (q: Parameters<BrainEngine['retireSupersededFact']>[0]) => ({ ...q, oldId: q.oldId + 0.5 })],
    ] as const) {
      const run = await preparedRemember(engine, requestId, replacing(oldId, `Alice prefers ${name}`));
      const result = await outcome(() => applyRemember(engine, run.claimed, run.prepared, { wrap: bent(change) }));
      const request = (await engine.readWriteRequestById(run.claimed.id))!;
      runs[name] = { result: result.replace(`"${oldId + 0.5}"`, '"<old id>.5"'), request: { state: request.state, error: request.error_code ?? null, token: request.execution_token === CLAIM } };
    }
    // Any fact a refused remember inserted would hold one of the next ids.
    for (let n = 1; n <= 20; n++) label.set(oldId + n, `next ${n}`);
    const state = await factState(engine, label);
    const kept = Object.fromEntries(Object.entries(state).filter(([, v]) => v !== 'missing'));
    const answers = { runs, before, state: kept, side: await sideRows(engine, backend, [...label.keys()]) };
    expect(answers).toEqual({
      before,
      runs: {
        missingNew: { result: '23503: insert or update on table "facts" violates foreign key constraint "facts_superseded_by_fkey"', request: { state: 'running', error: null, token: true } },
        badOld: { result: '22P02: invalid input syntax for type bigint: "<old id>.5"', request: { state: 'running', error: null, token: true } },
      },
      state: { green: { fact: 'Alice prefers green tea', expired: false, valid_until: null, superseded_by: null } },
      side: before,
    });
    return answers;
  });
});

// Master c643da363d src/core/persistence/memory-prepare.ts: the supersede statement and its four binds, the until as the
// Date the caller holds. PGLite and Postgres send it through retireSupersededFact unchanged.
test('retireSupersededFact sends master\'s supersede statement and binds, with and without an until', async () => {
  const sent: Array<{ text: string; params: unknown[] }> = [];
  const raw = (async (text: string, params: unknown[] = []) => { sent.push({ text, params }); return []; }) as unknown as EngineRawRead;
  const until = new Date('2026-03-04T05:06:07.891+05:30');
  await retireSupersededFact(raw, { oldId: 7, sourceId: 'default', newId: 9, until });
  await retireSupersededFact(raw, { oldId: 7, sourceId: 'default', newId: 9, until: null });
  const text = `UPDATE facts SET expired_at=now(),superseded_by=$3,valid_until=COALESCE($4::timestamptz,valid_until)
      WHERE id=$1 AND source_id=$2 AND expired_at IS NULL`;
  expect(sent).toEqual([{ text, params: [7, 'default', 9, until] }, { text, params: [7, 'default', 9, null] }]);
  expect(sent[0]!.params[3]).toBe(until);
});

// Every helper must run on the Rust store: a refusal in any of them fails here and in the cases.
test('the Rust arm compares every C1 journal read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-remember.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 21, refused: 0, diverged: 0 });
});
