/**
 * C1 journal parity for `put_pages`: the journal reads a page batch makes (persistence/page-batch.ts `readBatch`, the
 * batch's child requests for its principal), and the source read and shared skillpack guard each page's admission makes
 * (persistence/page-mutations.ts `preparePageAdmission`: `readAdmissionSource`; shared-skills/knowledge-guard.ts:
 * `sharedSkillPackTablePresent`, `listSharedSkillPackRoots`) on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `readWriteRequestsByRequestIds` returns the principal's request rows under any of the ids, the same
 *    rows on every arm, and none of another principal's. A batch poll that finds no child request of its own caller
 *    answers not_found, even when another principal holds rows under the same child ids; a replay with a different
 *    page count refuses with idempotency_conflict before anything is prepared.
 *    `readAdmissionSource` returns the source's incarnation, archived flag, local path, `config->>'kind'` and
 *    `config->>'role'` as text, its guest_sources writers and trust ceiling (null without a row, a config-only guest
 *    included), and guest_sources_hidden false; null for an unknown id. The knowledge guard finds the shared skillpack
 *    table present, admits any write while no pack exists, and refuses a skills/ write in a pack's own source.
 *    `admitBatch` (journal.ts `admitWriteGroupInTransaction`: `readSourceMembership` with a share lock,
 *    `findTopologyChanges`, `readWriteRequestsByRequestIds`, `insertWriteRequestGroup`) admits a page group once in
 *    order and charges its counters once, replays the same rows unchanged, and refuses a lifecycle request id or a
 *    changed intent with idempotency_conflict and a replaced source incarnation with source_changed, charging nothing.
 *    The consumer heartbeat the waited write starts (persistence/consumer-heartbeat.ts) renews and stops with no
 *    failure; on a Rust brain it writes no consumer row and its stop stamps worktree heartbeats through
 *    `stampWorktreeHeartbeats`.
 *  - Regression: on a Rust brain `readBatch`, the admission source read and the knowledge guard sent raw SQL through `executeRaw`, which the
 *    Rust engine never serves, so MCP `put_pages` stopped before it read or admitted anything, and then refused every
 *    page with a raw_sql refusal. Group admission and the consumer heartbeat refused with raw_sql the same way.
 *  - Why existing coverage misses it: no member parity file covered `readWriteRequestsByRequestIds` or
 *    `readAdmissionSource` (test/ns-read-move-parity.test.ts compares it with the statement on the SQL engines only) or
 *    the knowledge guard's reads, group admission or the heartbeat on Rust (persistence.test.ts's heartbeat case stops
 *    earlier, at the consumer row read), and the batch tests run on the SQL engines only.
 *  - Seam: the heartbeat case counts `stampWorktreeHeartbeats` calls through a wrapper restored after the case;
 *    everything else is real engines, and the batch runs as the operation calls it. Generated ids, sequences and times are left
 *    out, and the local writer id (random per brain) is compared as a placeholder.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { Principal, WriteRequest } from '../../src/core/persistence/model.ts';
import { admitBatch, submitPageBatch } from '../../src/core/persistence/page-batch.ts';
import type { WriteAdmission } from '../../src/core/persistence/journal.ts';
import { pageBatchChildRequestIds } from '../../src/core/persistence/page-batch-id.ts';
import { initializeLocalPersistence, requestPrincipalForContext } from '../../src/core/persistence/page-mutations.ts';
import { initGuestSource } from '../../src/core/guests/sources.ts';
import { startConsumerHeartbeat } from '../../src/core/persistence/consumer-heartbeat.ts';
import { assertKnowledgePublicationAllowed } from '../../src/core/shared-skills/knowledge-guard.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { archiveSource, createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const BATCH = 'c0000000-0000-4000-8000-0000000000c1';
const STRANGER: Principal = { kind: 'oauth_client', id: 'c1-parity-client' };
const HEARTBEAT_HOST = 'c0000000-0000-4000-8000-0000000000e1';

const GROUP_WRITER = 'c0000000-0000-4000-8000-0000000000a1';
const GROUP_BATCH = 'c0000000-0000-4000-8000-0000000000b0';
const GROUP_IDS = ['c0000000-0000-4000-8000-0000000000b1', 'c0000000-0000-4000-8000-0000000000b2', 'c0000000-0000-4000-8000-0000000000b3',
  'c0000000-0000-4000-8000-0000000000b4'] as const;

/** A local writer's put_page admission of `slug` on `default` at `incarnation`, with `over` replacing any field. */
function groupAdmission(incarnation: string, requestId: string, slug: string, over: Partial<WriteAdmission> = {}): WriteAdmission {
  const intent = { kind: 'put_page', slug, content: `# ${slug}\n` };
  const principal: Principal = { kind: 'local_cli', id: GROUP_WRITER };
  return { principal, operation: 'put_page', sourceId: 'default', sourceIncarnation: incarnation, slug, pageId: null, requestId,
    callerIntent: intent, intent, worktreeId: null, topologyGeneration: null,
    authority: { version: 1, principal, remote: false, scopes: ['write'], sourceId: 'default', sourceIncarnation: incarnation }, ...over } as WriteAdmission;
}

/** A local trusted CLI context on `default`. */
function localContext(engine: BrainEngine): OperationContext {
  return { engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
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

/** Queues child `index` of a `size`-page batch for `principal`, outside a transaction. */
async function seedChild(engine: BrainEngine, principal: Principal, index: number, size: number): Promise<void> {
  const source = await engine.readSourceMembership('default');
  const keys = [`principal:${principal.kind}:${principal.id}`, 'brain'];
  await engine.lockPersistenceCounters(keys);
  await engine.insertWriteRequest({
    principalKind: principal.kind, principalId: principal.id, requestId: pageBatchChildRequestIds(BATCH, size)[index]!, operation: 'put_page',
    sourceId: 'default', sourceIncarnation: source!.incarnation, pageId: null, slug: `notes/batch-${index}`, worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: `notes/batch-${index}`, page_batch: { id: BATCH, index, size } },
    authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity',
    admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
}

/** An adopted shared skillpack on `sourceId`'s current incarnation (as test/engine-parity/part6-sources-proof.test.ts seeds it). */
async function seedPack(engine: BrainEngine, sourceId: string): Promise<void> {
  const incarnation = (await engine.readSourceState(sourceId))!.incarnation;
  const pack = { packId: 'c1-parity-pack', revision: '11111111-2222-4333-8444-5555555555c1', head: '22222222-2222-4333-8444-5555555555c1',
    epoch: '33333333-2222-4333-8444-5555555555c1', request: '44444444-2222-4333-8444-5555555555c1' };
  if (engine instanceof RustEngine) {
    const brain = engine.openStore('c1 journal shared skill fixture').brain;
    await brain.activateSharedSkillPublication(false);
    await brain.writeSharedSkillPack({ sourceId, incarnation, packId: pack.packId, revision: pack.revision, manifest: {}, manifestHash: 'c1-parity-hash' });
    await brain.writeSharedSkillRevision({ sourceId, incarnation, packId: pack.packId, name: 'c1-parity', revision: pack.head,
      metadata: {}, files: [], deleted: false, policyEpoch: pack.epoch, requestId: pack.request });
    return;
  }
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true),set_config('gbrain.writer_quiesced','true',true),set_config('gbrain.topology_change','on',true),set_config('gbrain.write_sources',$1,true)", [JSON.stringify([sourceId])]);
    await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
    await tx.executeRaw("INSERT INTO shared_skill_packs(source_id,source_incarnation,pack_id,revision,manifest,manifest_hash) VALUES ($1,$2::uuid,$3,$4::uuid,'{}'::jsonb,$5)", [sourceId, incarnation, pack.packId, pack.revision, 'c1-parity-hash']);
    await tx.executeRaw("INSERT INTO shared_skill_revisions(source_id,source_incarnation,pack_id,name,revision,metadata,files,deleted,policy_epoch,request_id) VALUES ($1,$2::uuid,$3,'c1-parity',$4::uuid,'{}'::jsonb,'[]'::jsonb,false,$5::uuid,$6::uuid)", [sourceId, incarnation, pack.packId, pack.head, pack.epoch, pack.request]);
    await tx.executeRaw("INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,deleted,policy_epoch) VALUES ($1,$2::uuid,$3,'c1-parity',$4::uuid,'{}'::jsonb,false,$5::uuid)", [sourceId, incarnation, pack.packId, pack.head, pack.epoch]);
  });
}

/** A request row without its generated columns, by request id, with times and the per-brain values as placeholders. */
function comparable(rows: WriteRequest[], writer: Principal, incarnation: string): unknown[] {
  const generated = new Set(['id', 'sequence', 'created_at', 'updated_at', 'admitted_at']);
  const placeholders = (text: string) => text.replaceAll(writer.id, '<writer>').replaceAll(incarnation, '<incarnation>');
  return rows
    .map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !generated.has(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => [key, value instanceof Date ? '<time>' : typeof value === 'bigint' ? Number(value)
        : value !== null && typeof value === 'object' ? JSON.parse(placeholders(JSON.stringify(value)))
        : typeof value === 'string' ? placeholders(value) : value])))
    .sort((a, b) => String(a.request_id).localeCompare(String(b.request_id)));
}

describe('engine parity: C1 journal reads a put_pages batch makes', () => {
  parityTest('readWriteRequestsByRequestIds reads only the principal rows under the ids', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'readWriteRequestsByRequestIds'],
  }, async engine => {
    const ctx = localContext(engine);
    await initializeLocalPersistence(ctx);
    const writer = await requestPrincipalForContext(ctx);
    const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    const ids = pageBatchChildRequestIds(BATCH, 3);
    const read = async (principal: Principal, requestIds: string[]) =>
      comparable(await strictly(() => engine.readWriteRequestsByRequestIds(principal.kind, principal.id, requestIds)), writer, incarnation);
    const none = await read(writer, ids);
    await seedChild(engine, writer, 0, 3);
    await seedChild(engine, writer, 2, 3);
    await seedChild(engine, STRANGER, 0, 3);
    const answers = { none, writer: await read(writer, ids), stranger: await read(STRANGER, ids), subset: await read(writer, [ids[2]!, ids[1]!]),
      otherKind: await read({ kind: 'local_stdio', id: writer.id }, ids) };
    expect(answers.none).toEqual([]);
    expect(answers.writer).toHaveLength(2);
    expect(answers.stranger).toHaveLength(1);
    expect(answers.subset).toHaveLength(1);
    expect(answers.otherKind).toEqual([]);
    return answers;
  });

  // Postgres reads a uuid in any spelling it accepts (no hyphens, braces, upper case) and refuses other text with 22P02.
  parityTest('readWriteRequestsByRequestIds reads every uuid spelling Postgres accepts and refuses text that is not one', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'readWriteRequestsByRequestIds'],
  }, async engine => {
    const writer: Principal = { kind: 'local_cli', id: 'c1pp-spelling-writer' };
    await seedChild(engine, writer, 0, 1);
    const id = pageBatchChildRequestIds(BATCH, 1)[0]!;
    const read = (requestIds: string[]) => strictly(() => engine.readWriteRequestsByRequestIds(writer.kind, writer.id, requestIds))
      .then(rows => rows.map(row => row.request_id === id), (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`);
    const answers = {
      hyphenless: await read([id.replaceAll('-', '')]),
      braced: await read([`{${id}}`]),
      upper: await read([id.toUpperCase()]),
      groupsOfFour: await read([id.replaceAll('-', '').replace(/(.{4})(?!$)/g, '$1-')]),
      notUuid: await read(['nope']),
    };
    expect(answers).toEqual({ hyphenless: [true], braced: [true], upper: [true], groupsOfFour: [true],
      notUuid: '22P02: invalid input syntax for type uuid: "nope"' });
    return answers;
  });

  // Postgres refuses a text parameter with a NUL byte (22021) before it reads any parameter's value, even with no ids.
  parityTest('readWriteRequestsByRequestIds refuses a NUL byte in the principal or an id with 22021, before any uuid check', {
    methods: ['readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'readWriteRequestsByRequestIds'],
  }, async engine => {
    const writer: Principal = { kind: 'local_cli', id: 'c1pp-nul-writer' };
    await seedChild(engine, writer, 0, 1);
    const id = pageBatchChildRequestIds(BATCH, 1)[0]!;
    const read = (kind: string, principalId: string, requestIds: string[]) => strictly(() => engine.readWriteRequestsByRequestIds(kind, principalId, requestIds))
      .then(rows => rows.map(row => row.request_id === id), (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`);
    const answers = {
      own: await read(writer.kind, writer.id, [id]),
      kind: await read('local\u0000cli', writer.id, [id]),
      principal: await read(writer.kind, 'c1pp-nul\u0000writer', [id]),
      principalNoIds: await read(writer.kind, 'c1pp-nul\u0000writer', []),
      idBeforeNotUuid: await read(writer.kind, writer.id, ['nope', `${id}\u0000`]),
    };
    const nul = '22021: invalid byte sequence for encoding "UTF8": 0x00';
    expect(answers).toEqual({ own: [true], kind: nul, principal: nul, principalNoIds: nul, idBeforeNotUuid: nul });
    return answers;
  });

  parityTest('a put_pages poll and a resized replay read the batch of their own caller only', {
    methods: ['readWriteRequestsByRequestIds'],
  }, async engine => {
    const ctx = localContext(engine);
    await initializeLocalPersistence(ctx);
    const writer = await requestPrincipalForContext(ctx);
    const poll = () => outcome(() => submitPageBatch(ctx, { request_id: BATCH, source_id: 'default' }));
    const strangerOnly = (await seedChild(engine, STRANGER, 0, 2), await poll());
    await seedChild(engine, writer, 0, 2);
    await seedChild(engine, writer, 1, 2);
    const resized = await outcome(() => submitPageBatch(ctx, { request_id: BATCH, source_id: 'default',
      pages: [{ slug: 'notes/batch-0', content: '# Batch\n\nOne page.\n' }] }));
    expect(strangerOnly).toStartWith('not_found: No accessible put_pages batch has that request_id');
    expect(resized).toStartWith(`idempotency_conflict: Batch ${BATCH} was first submitted with 2 pages; this call has 1.`);
    return { strangerOnly, resized };
  });

  parityTest('readAdmissionSource reads the source row and its guest row as the admission statement does', {
    methods: ['readAdmissionSource'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'pathed', { kind: 'repo', role: 'writer' }, '/work/p');
    await createSource(engine, backend, 'scalars', { kind: 3, role: true, other: 'x' });
    await createSource(engine, backend, 'old');
    await archiveSource(engine, backend, 'old');
    await createSource(engine, backend, 'guest-config', { guest: true });
    if (engine instanceof RustEngine) {
      await createSource(engine, backend, 'guest-row');
      await engine.openStore('guest row fixture').brain.upsertGuestSource('guest-row', ['writer-a', 'writer-z'], 'external_untrusted');
      await engine.updateSourceConfig('guest-row', { guest: true, federated: true, trust_ceiling: 'external_untrusted' });
    } else await initGuestSource(engine, 'guest-row', ['writer-z', 'writer-a']);
    const answers: Record<string, unknown> = {};
    for (const id of ['default', 'pathed', 'scalars', 'old', 'guest-config', 'guest-row', 'nowhere']) {
      const row = await strictly(() => engine.readAdmissionSource(id));
      if (row) expect(row.incarnation, id).toMatch(/^[0-9a-f-]{36}$/);
      answers[id] = row && { ...row, incarnation: '<incarnation>' };
    }
    expect(answers.nowhere).toBeNull();
    expect(answers.scalars).toMatchObject({ kind: '3', role: 'true', guest_writers: null, guest_sources_hidden: false });
    expect(answers['guest-row']).toMatchObject({ guest_writers: ['writer-a', 'writer-z'], guest_trust_ceiling: 'external_untrusted' });
    expect(answers['guest-config']).toMatchObject({ guest_writers: null, guest_trust_ceiling: null });
    return answers;
  });

  // Postgres keeps a jsonb number's digits: config->>'kind' of 1.50 is '1.50', and an integer past 2^53 keeps every digit.
  parityTest("readAdmissionSource returns config kind and role with the stored number's digits", {
    methods: ['readAdmissionSource'],
  }, async (engine, backend) => {
    const config = '{"kind": 1.50, "role": 12345678901234567890}';
    if (engine instanceof RustEngine) {
      const store = engine.openStore('admission source digits fixture');
      await store.configureSeedFingerprintContext('c1-admission-digits', 'native-v1');
      await store.importRelation('c1-admission-digits', 'sources', [{ id: 'digits', name: 'digits', config, archived: 'f',
        incarnation: 'c1000000-0000-4000-8000-0000000000d1', created_at: '2026-01-01 00:00:00+00' }]);
    } else {
      await createSource(engine, backend, 'digits');
      await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', ['digits', config]);
    }
    const row = await strictly(() => engine.readAdmissionSource('digits'));
    expect(row).toMatchObject({ kind: '1.50', role: '12345678901234567890' });
    return { kind: row!.kind, role: row!.role };
  });

  // Postgres refuses a source id with a NUL byte before it runs the read (22021), where a plain unknown id reads null.
  parityTest('readAdmissionSource refuses a source id with a NUL byte with 22021', {
    methods: ['readAdmissionSource'],
  }, async engine => {
    const read = (sourceId: string) => strictly(() => engine.readAdmissionSource(sourceId))
      .then(row => row === null ? null : { kind: row.kind, archived: row.archived }, (e: { code?: string; message?: string }) => `${e.code ?? 'no code'}: ${e.message ?? ''}`);
    const answers = { known: await read('default'), unknown: await read('c1pp-no-such-source'), nul: await read('default\u0000x') };
    expect(answers).toEqual({ known: { kind: null, archived: false }, unknown: null,
      nul: '22021: invalid byte sequence for encoding "UTF8": 0x00' });
    return answers;
  });

  parityTest('the knowledge guard reads the shared skillpack table and roots, and refuses a skills/ write in a pack source', {
    methods: ['sharedSkillPackTablePresent', 'listSharedSkillPackRoots'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'packs', {}, '/srv/c1-parity/packs');
    const guard = async (sourceId: string, slug: string) => {
      const incarnation = (await engine.readSourceState(sourceId))!.incarnation;
      return outcome(() => assertKnowledgePublicationAllowed(engine, { source_id: sourceId, source_incarnation: incarnation, slug, target_kind: 'page', operation: 'put_page', intent: {} }));
    };
    const present = await strictly(() => engine.sharedSkillPackTablePresent());
    const before = { skills: await guard('packs', 'skills/new-skill'), note: await guard('default', 'notes/plain') };
    await seedPack(engine, 'packs');
    const roots = (await strictly(() => engine.listSharedSkillPackRoots('00000000-0000-4000-8000-0000000000c1')))
      .map(root => ({ ...root, source_incarnation: '<incarnation>' }));
    const after = { skills: await guard('packs', 'skills/new-skill'), note: await guard('default', 'notes/plain') };
    expect(present).toBe(true);
    expect(before).toEqual({ skills: 'ok', note: 'ok' });
    expect(roots).toEqual([{ source_id: 'packs', source_incarnation: '<incarnation>', source_root: '/srv/c1-parity/packs', worktree_root: null, relative_path: null }]);
    expect(after.skills).toStartWith('skill_bundle_required: Knowledge writes cannot change the canonical shared skillpack.');
    return { present, before, roots, after };
  });
  parityTest('admitBatch admits a page group once, replays it, and refuses a lifecycle id, a changed intent or a replaced source', {
    // The graduation gate members are not declared: SQL arms call them and Rust never does (c1-journal-remember pins both sides).
    methods: ['insertLocalWriterRow', 'readSourceMembership', 'insertTopologyChange', 'readCounterRows', 'readWriteRequestsByRequestIds',
      'readJournalLimitRows', 'declarePersistence', 'findTopologyChanges', 'insertWriteRequestGroup'],
  }, async engine => {
    await engine.insertLocalWriterRow({ id: GROUP_WRITER, lane: 'cli', credentialHash: 'fixture-hash',
      grant: { sourceIds: ['default'], operations: ['put_page'], scopes: ['read', 'write'], slugPrefixes: ['notes/'] } });
    const source = (await engine.readSourceMembership('default'))!;
    const ctx = localContext(engine);
    const admission = (requestId: string, slug: string, over: Partial<WriteAdmission> = {}) => groupAdmission(source.incarnation, requestId, slug, over);
    const group = [admission(GROUP_IDS[0], 'notes/group-0'), admission(GROUP_IDS[1], 'notes/group-1')];
    // Every column admission writes that does not differ by construction (ids, times, the serial sequence), with the
    // source incarnation (a fresh uuid per brain) as a placeholder.
    const shape = (row: object) => {
      const { id: _id, sequence: _s, created_at: _c, updated_at: _u, admitted_at: _a, ...rest } = row as Record<string, unknown>;
      return Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, v instanceof Date ? '<time>' : typeof v === 'bigint' ? Number(v)
          : v !== null && typeof v === 'object' ? JSON.parse(JSON.stringify(v).replaceAll(source.incarnation, '<incarnation>'))
          : v === source.incarnation ? '<incarnation>' : v]));
    };
    const counters = async () => (await engine.readCounterRows(['brain', `principal:local_cli:${GROUP_WRITER}`]))
      .map(c => ({ key: c.key, outstanding: Number(c.outstanding_count), bytes: Number(c.intent_bytes), lifetime: Number(c.lifetime_ids) }))
      .sort((a, b) => a.key.localeCompare(b.key));
    const first = await strictly(() => admitBatch(ctx, GROUP_BATCH, group));
    const afterFirst = await counters();
    const replay = await strictly(() => admitBatch(ctx, GROUP_BATCH, group));
    await engine.insertTopologyChange({ principalId: GROUP_WRITER, requestId: GROUP_IDS[2], digest: 'lifecycle-digest', operation: 'remove', sourceId: 'default',
      sourceIncarnation: null, worktreeIds: [], state: 'committed', terminalBytes: 20, outcome: null });
    const answers = {
      first: first.map(shape),
      inOrder: first[0]!.sequence < first[1]!.sequence,
      sameRows: replay.every((row, i) => row.id === first[i]!.id && row.sequence === first[i]!.sequence),
      afterFirst, afterReplay: await counters(),
      lifecycle: await outcome(() => admitBatch(ctx, GROUP_BATCH, [admission(GROUP_IDS[2], 'notes/group-2')])),
      changedIntent: await outcome(() => admitBatch(ctx, GROUP_BATCH, [admission(GROUP_IDS[0], 'notes/group-0', { callerIntent: { kind: 'put_page', slug: 'notes/group-0', content: 'other' } })])),
      replacedSource: await outcome(() => admitBatch(ctx, GROUP_BATCH, [admission(GROUP_IDS[3], 'notes/group-3', { sourceIncarnation: 'c0000000-0000-4000-8000-0000000000c9' })])),
      afterRefusals: await counters(),
    };
    expect(answers).toMatchObject({ first: [{ request_id: GROUP_IDS[0], state: 'queued', operation: 'put_page' }, { request_id: GROUP_IDS[1] }], inOrder: true, sameRows: true });
    expect(answers.afterReplay).toEqual(answers.afterFirst);
    expect(answers.lifecycle).toStartWith('idempotency_conflict: ');
    expect(answers.changedIntent).toStartWith('idempotency_conflict: ');
    expect(answers.replacedSource).toStartWith('source_changed: ');
    return answers;
  });
  // The write a batch waits on starts this process's consumer (persistence/service.ts), and with it the consumer heartbeat.
  parityTest('the consumer heartbeat a write starts renews and stops without a failure', { methods: ['stampWorktreeHeartbeats'] }, async engine => {
    let stamps = 0;
    const stamp = engine.stampWorktreeHeartbeats.bind(engine);
    engine.stampWorktreeHeartbeats = async (...args) => { stamps++; return stamp(...args); };
    try {
      const heartbeat = await strictly(async () => startConsumerHeartbeat(engine, HEARTBEAT_HOST, { kind: 'serve', mode: 'full', everyMs: 3_600_000,
        report: () => ({ restart_required: false, root_barrier_age_ms: null }), paths: { host_json_path: '/parity/host.json', persistence_home: '/parity', minted_under: null } }));
      await heartbeat.renew();
      const failures = heartbeat.failures;
      await strictly(() => heartbeat.stop());
      // A Rust store keeps worktree heartbeats and no consumer rows, so only its stop reaches the typed stamp member.
      const answers = { failures, stampedThroughMember: stamps === (engine instanceof RustEngine ? 1 : 0), stampAnswers: false };
      // The stamp member the Rust heartbeat's stop reaches answers on every engine for a host with no worktree.
      await strictly(() => stamp(HEARTBEAT_HOST, { signal: AbortSignal.timeout(1_000) }));
      answers.stampAnswers = true;
      expect(answers).toEqual({ failures: 0, stampedThroughMember: true, stampAnswers: true });
      return answers;
    } finally {
      engine.stampWorktreeHeartbeats = stamp;
    }
  });
});

test('the Rust arm compares every C1 put_pages journal case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-put-pages.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 10, refused: 0, diverged: 0 });
});
