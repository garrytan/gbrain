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
 *  - Regression: on a Rust brain `readBatch`, the admission source read and the knowledge guard sent raw SQL through `executeRaw`, which the
 *    Rust engine never serves, so MCP `put_pages` stopped before it read or admitted anything, and then refused every
 *    page with a raw_sql refusal.
 *  - Why existing coverage misses it: no member parity file covered `readWriteRequestsByRequestIds` or
 *    `readAdmissionSource` (test/ns-read-move-parity.test.ts compares it with the statement on the SQL engines only) or
 *    the knowledge guard's reads, and the batch tests run on the SQL engines only.
 *  - Seam: none. Real engines; the batch runs as the operation calls it. Generated ids, sequences and times are left
 *    out, and the local writer id (random per brain) is compared as a placeholder.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { Principal, WriteRequest } from '../../src/core/persistence/model.ts';
import { submitPageBatch } from '../../src/core/persistence/page-batch.ts';
import { pageBatchChildRequestIds } from '../../src/core/persistence/page-batch-id.ts';
import { initializeLocalPersistence, requestPrincipalForContext } from '../../src/core/persistence/page-mutations.ts';
import { initGuestSource } from '../../src/core/guests/sources.ts';
import { assertKnowledgePublicationAllowed } from '../../src/core/shared-skills/knowledge-guard.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { archiveSource, createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const BATCH = 'c0000000-0000-4000-8000-0000000000c1';
const STRANGER: Principal = { kind: 'oauth_client', id: 'c1-parity-client' };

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
});

test('the Rust arm compares every C1 put_pages journal case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-put-pages.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
