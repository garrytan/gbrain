/**
 * Revision delivery receipt v1.2 contract + PGLite SQL adapter + idempotent replay tests.
 * Covers T-RC-1 through T-RC-5:
 * - T-RC-1: Canonical v1.2 verdict & shape validation (all 10 positive/negative cases + version/zero-oracle guardrails)
 * - T-RC-2: Live PGLite SQL adapter (indexed keyless vs embedding_complete vs stale embed vs pending)
 * - T-RC-3: Authorized deletion proof with all 6 derived_views_cleared flags incl. raw_data
 * - T-RC-4: Unauthorized / cross-scope fail-closed zero-oracle (applied_evidence=null, deletion_proof=null, write_request_id=null)
 * - T-RC-5: replay_revision_effects dry_run default + live idempotency + MCP dispatch + empty-optional normalization
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import {
  REVISION_RECEIPT_CONTRACT_REVISION,
  REVISION_RECEIPT_SCHEMA_VERSION,
  type RevisionReceipt,
} from '../src/core/receipts/types.ts';
import {
  areAllDerivedViewsCleared,
  evaluateRevisionReceipt,
  isEmbedEvidenceMatched,
  isIndexEvidenceMatched,
  validateRevisionReceiptShape,
} from '../src/core/receipts/verdict.ts';
import { buildRevisionReceipt } from '../src/core/receipts/sql-adapter.ts';
import { planReplayActions, replayRevisionEffects } from '../src/core/receipts/replay-plan.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);
const HASH_3 = '3'.repeat(64);
const HASH_9 = '9'.repeat(64);
const HASH_STALE = 'a'.repeat(64);
const T0 = '2025-06-15T10:00:00Z';
const T1 = '2025-06-15T10:00:01Z';

function basePassReceipt(overrides: Partial<RevisionReceipt> = {}): RevisionReceipt {
  return {
    schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
    contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
    brain_id: 'brain-acme-example-01',
    expected_brain_id: 'brain-acme-example-01',
    write_request_id: 'wreq-example-1042',
    expected_write_request_id: 'wreq-example-1042',
    source_id: 'acme-example',
    source_incarnation: 'inc-acme-0001',
    expected_source_incarnation: 'inc-acme-0001',
    requested_revision: 'rev-1042',
    resolved_revision: 'rev-1042',
    observed_at_utc: T1,
    scope: {
      caller_principals: ['owner:alice-example'],
      caller_role: 'owner',
      grant_epoch: 12,
      confidential_opt_in: true,
      authority_mode: 'read_only',
      scope_filtered: false,
    },
    generation: {
      generation_id: 'gen-acme-0042',
      generation_seq: 42,
      expected_min_generation_seq: 42,
      activated_at_utc: T0,
    },
    checkpoint_coverage: {
      head_revision: 'rev-1042',
      covered_through_revision: 'rev-1042',
      git_published_rev: 'git-a1b2c3d4',
      complete: true,
      as_of_utc: T1,
    },
    path_set: {
      completeness: 'exhaustive',
      exhaustive: true,
      requested_count: 2,
      returned_count: 2,
      omitted_count: 0,
      truncated: false,
      cursor: null,
    },
    effects: {
      git: { state: 'complete', applied_version: 'git-a1b2c3d4', covered_revision: 'rev-1042', updated_at: T0, error_code: null },
      worktree: { state: 'complete', applied_version: 'wt-rev-1042', covered_revision: 'rev-1042', updated_at: T0, error_code: null },
      index: { state: 'complete', applied_version: 'idx-rev-1042', covered_revision: 'rev-1042', updated_at: T0, error_code: null },
      embed: { state: 'complete', applied_version: 'emb-rev-1042-v1024', covered_revision: 'rev-1042', updated_at: T0, error_code: null },
      facts_backstop: { state: 'complete', applied_version: 'facts-rev-1042', covered_revision: 'rev-1042', updated_at: T0, error_code: null },
      loops: { state: 'not_applicable', applied_version: null, covered_revision: 'rev-1042', updated_at: T0, error_code: null },
    },
    holds_and_skips: [],
    degraded: false,
    paths: [
      {
        path: 'companies/acme-example.md',
        page_id: 'pg-acme-001',
        bound_revision: 'rev-1042',
        revision_matched: true,
        status: 'embedding_complete',
        content_sha256: HASH_1,
        replay_eligible: false,
        reason_code: null,
        hold_or_skip: null,
        applied_evidence: {
          expected_content_sha256: HASH_1,
          index: { state: 'applied', applied_version: 'idx-rev-1042', applied_content_sha256: HASH_1, matched: true },
          embed: { state: 'applied', applied_version: 'emb-rev-1042-v1024', applied_content_sha256: HASH_1, model_id: 'voyage-example-1024', matched: true },
        },
        deletion_proof: null,
      },
      {
        path: 'people/founder-a.md',
        page_id: 'pg-founder-a',
        bound_revision: 'rev-1042',
        revision_matched: true,
        status: 'indexed',
        content_sha256: HASH_2,
        replay_eligible: false,
        reason_code: null,
        hold_or_skip: null,
        applied_evidence: {
          expected_content_sha256: HASH_2,
          index: { state: 'applied', applied_version: 'idx-rev-1042', applied_content_sha256: HASH_2, matched: true },
          embed: { state: 'not_applicable', applied_version: null, applied_content_sha256: null, model_id: null, matched: false },
        },
        deletion_proof: null,
      },
    ],
    verified_complete: true,
    verdict: 'pass',
    ...overrides,
  };
}

describe('T-RC-1: v1.2 canonical receipt verdict and structural invariants', () => {
  test('POS-1: exhaustive live pass with nested applied_evidence and loops=not_applicable', () => {
    const r = basePassReceipt();
    expect(validateRevisionReceiptShape(r)).toEqual([]);
    const evalRes = evaluateRevisionReceipt(r);
    expect(evalRes.verdict).toBe('pass');
    expect(evalRes.verified_complete).toBe(true);
    expect(isIndexEvidenceMatched(r.paths[0]!.applied_evidence!)).toBe(true);
    expect(isEmbedEvidenceMatched(r.paths[0]!.applied_evidence!)).toBe(true);
  });

  test('POS-2: authorized deletion proof with all 6 derived_views_cleared incl. raw_data passes', () => {
    const r = basePassReceipt({
      path_set: { completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
      paths: [{
        path: 'notes/retracted-draft.md',
        page_id: 'pg-retracted-009',
        bound_revision: 'rev-1042',
        revision_matched: true,
        status: 'deleted',
        content_sha256: null,
        replay_eligible: false,
        reason_code: 'physical_purge_verified',
        hold_or_skip: null,
        applied_evidence: null,
        deletion_proof: {
          kind: 'physical_purge',
          deleted_at_revision: 'rev-1042',
          deleted_at_utc: T0,
          tombstone_id: 'tomb-009-1042',
          purge_receipt_id: 'purge-rcpt-009-1042',
          prior_page_id: 'pg-retracted-009',
          prior_content_sha256: HASH_9,
          proof_sha256: HASH_3,
          derived_views_cleared: { chunks: true, timeline_entries: true, links_csr: true, vectors: true, takes_and_facts: true, raw_data: true },
          verified_absent: true,
        },
      }],
    });
    expect(areAllDerivedViewsCleared(r.paths[0]!.deletion_proof!.derived_views_cleared)).toBe(true);
    expect(validateRevisionReceiptShape(r)).toEqual([]);
    expect(evaluateRevisionReceipt(r)).toMatchObject({ verdict: 'pass', verified_complete: true });
  });

  test('NEG-1: sampled or truncated path_set forces fail_closed', () => {
    const r = basePassReceipt({
      degraded: true,
      path_set: { completeness: 'sampled', exhaustive: false, requested_count: 10, returned_count: 2, omitted_count: 8, truncated: true, cursor: 'cur-2' },
    });
    expect(evaluateRevisionReceipt(r)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });

  test('NEG-2: unknown effect or path state forces fail_closed', () => {
    const r = basePassReceipt({
      degraded: true,
      paths: [{
        ...basePassReceipt().paths[0]!,
        status: 'unknown',
        reason_code: 'embed_worker_unreachable',
        applied_evidence: {
          expected_content_sha256: HASH_1,
          index: { state: 'applied', applied_version: 'idx-rev-1042', applied_content_sha256: HASH_1, matched: true },
          embed: { state: 'unknown', applied_version: null, applied_content_sha256: null, model_id: null, matched: false },
        },
      }],
    });
    expect(evaluateRevisionReceipt(r)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });

  test('NEG-3: authorized held/skipped paths yield incomplete and block pass', () => {
    const r = basePassReceipt({
      holds_and_skips: [
        { path: 'notes/locked-conflict.md', kind: 'held', reason_code: 'write_gate_hold', recoverable: true },
        { path: 'notes/binary-skip.bin', kind: 'skipped', reason_code: 'unsupported_binary_ext', recoverable: false },
      ],
      paths: [
        {
          path: 'notes/locked-conflict.md',
          page_id: null,
          bound_revision: 'rev-1042',
          revision_matched: false,
          status: 'held',
          content_sha256: HASH_1,
          replay_eligible: true,
          reason_code: 'write_gate_hold',
          hold_or_skip: { kind: 'held', reason_code: 'write_gate_hold', recoverable: true },
          applied_evidence: {
            expected_content_sha256: HASH_1,
            index: { state: 'pending', applied_version: null, applied_content_sha256: null, matched: false },
            embed: { state: 'pending', applied_version: null, applied_content_sha256: null, model_id: null, matched: false },
          },
          deletion_proof: null,
        },
        {
          path: 'notes/binary-skip.bin',
          page_id: null,
          bound_revision: 'rev-1042',
          revision_matched: false,
          status: 'skipped',
          content_sha256: null,
          replay_eligible: false,
          reason_code: 'unsupported_binary_ext',
          hold_or_skip: { kind: 'skipped', reason_code: 'unsupported_binary_ext', recoverable: false },
          applied_evidence: null,
          deletion_proof: null,
        },
      ],
    });
    expect(evaluateRevisionReceipt(r)).toMatchObject({ verdict: 'incomplete', verified_complete: false });
  });

  test('NEG-4: unauthorized caller has write_request_id=null, indistinguishable absent paths, fail_closed', () => {
    const r = basePassReceipt({
      write_request_id: null,
      expected_write_request_id: null,
      scope: {
        caller_principals: ['collaborator:guest-example', 'group:external'],
        caller_role: 'collaborator',
        grant_epoch: 12,
        confidential_opt_in: false,
        authority_mode: 'read_only',
        scope_filtered: true,
      },
      checkpoint_coverage: { head_revision: 'rev-1042', covered_through_revision: 'rev-1042', git_published_rev: 'git-a1b2c3d4', complete: false, as_of_utc: T1 },
      paths: [{
        path: 'notes/locked-conflict.md',
        page_id: null,
        bound_revision: null,
        revision_matched: false,
        status: 'absent',
        content_sha256: null,
        replay_eligible: false,
        reason_code: null,
        hold_or_skip: null,
        applied_evidence: null,
        deletion_proof: null,
      }],
      path_set: { completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
    });
    expect(validateRevisionReceiptShape(r)).toEqual([]);
    expect(evaluateRevisionReceipt(r)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });

  test('NEG-5 & NEG-6: source_incarnation, generation_seq, brain_id, and write_request_id mismatches fail_closed', () => {
    const incMismatch = basePassReceipt({ source_incarnation: 'inc-reseeded-9999' });
    expect(evaluateRevisionReceipt(incMismatch)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });

    const genRegressed = basePassReceipt({ generation: { generation_id: 'gen-old', generation_seq: 10, expected_min_generation_seq: 42, activated_at_utc: T0 } });
    expect(evaluateRevisionReceipt(genRegressed)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });

    const brainMismatch = basePassReceipt({ brain_id: 'brain-other-02', expected_brain_id: 'brain-acme-example-01' });
    expect(evaluateRevisionReceipt(brainMismatch)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });

    const wreqMismatch = basePassReceipt({ write_request_id: 'wreq-other-9999', expected_write_request_id: 'wreq-example-1042' });
    expect(evaluateRevisionReceipt(wreqMismatch)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });

  test('NEG-7: stale embed hash blocks pass, and matched=true with null applied_version fails closed', () => {
    const staleEmbed = basePassReceipt({
      path_set: { completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
      paths: [{
        ...basePassReceipt().paths[0]!,
        reason_code: 'embed_content_sha256_stale',
        applied_evidence: {
          expected_content_sha256: HASH_1,
          index: { state: 'applied', applied_version: 'idx-rev-1042', applied_content_sha256: HASH_1, matched: true },
          embed: { state: 'stale', applied_version: 'emb-rev-1041-v1024', applied_content_sha256: HASH_STALE, model_id: 'voyage-example-1024', matched: false },
        },
      }],
    });
    expect(evaluateRevisionReceipt(staleEmbed)).toMatchObject({ verdict: 'incomplete', verified_complete: false });

    // Guardrail: stubbed matched=true with null applied_version MUST fail closed & violate shape.
    const stubbedVersion = basePassReceipt({
      path_set: { completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
      paths: [{
        ...basePassReceipt().paths[0]!,
        applied_evidence: {
          expected_content_sha256: HASH_1,
          index: { state: 'applied', applied_version: null, applied_content_sha256: HASH_1, matched: true },
          embed: { state: 'applied', applied_version: 'emb-rev-1042', applied_content_sha256: HASH_1, model_id: 'voyage-example-1024', matched: true },
        },
      }],
    });
    expect(isIndexEvidenceMatched(stubbedVersion.paths[0]!.applied_evidence!)).toBe(false);
    expect(validateRevisionReceiptShape(stubbedVersion).length).toBeGreaterThan(0);
    expect(evaluateRevisionReceipt(stubbedVersion)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });

  test('NEG-8: deletion proof missing raw_data clearance blocks pass (incomplete)', () => {
    const unclearedRaw = basePassReceipt({
      path_set: { completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
      paths: [{
        path: 'notes/retracted-draft.md',
        page_id: 'pg-retracted-009',
        bound_revision: 'rev-1042',
        revision_matched: true,
        status: 'deleted',
        content_sha256: null,
        replay_eligible: true,
        reason_code: 'raw_data_not_cleared',
        hold_or_skip: null,
        applied_evidence: null,
        deletion_proof: {
          kind: 'physical_purge',
          deleted_at_revision: 'rev-1042',
          deleted_at_utc: T0,
          tombstone_id: 'tomb-009-1042',
          purge_receipt_id: 'purge-rcpt-009-1042',
          prior_page_id: 'pg-retracted-009',
          prior_content_sha256: HASH_9,
          proof_sha256: HASH_3,
          derived_views_cleared: { chunks: true, timeline_entries: true, links_csr: true, vectors: true, takes_and_facts: true, raw_data: false },
          verified_absent: false,
        },
      }],
    });
    expect(areAllDerivedViewsCleared(unclearedRaw.paths[0]!.deletion_proof!.derived_views_cleared)).toBe(false);
    expect(evaluateRevisionReceipt(unclearedRaw)).toMatchObject({ verdict: 'incomplete', verified_complete: false });
  });

  test('NEG-CHRONOLOGY: observed_at_utc earlier than deletion_proof.deleted_at_utc or effects.*.updated_at fails closed', () => {
    const futureTs = '2025-06-15T10:05:00Z';
    const reversedEffect = basePassReceipt({
      observed_at_utc: T0,
      effects: {
        ...basePassReceipt().effects,
        embed: { ...basePassReceipt().effects.embed, updated_at: futureTs },
      },
    });
    expect(validateRevisionReceiptShape(reversedEffect).some((v) => v.includes('invalid chronology'))).toBe(true);
    expect(evaluateRevisionReceipt(reversedEffect)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });

    const reversedDeletion = basePassReceipt({
      observed_at_utc: T0,
      checkpoint_coverage: { ...basePassReceipt().checkpoint_coverage, as_of_utc: T0 },
      path_set: { completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
      paths: [{
        path: 'notes/retracted-draft.md',
        page_id: 'pg-retracted-009',
        bound_revision: 'rev-1042',
        revision_matched: true,
        status: 'deleted',
        content_sha256: null,
        replay_eligible: false,
        reason_code: 'physical_purge_verified',
        hold_or_skip: null,
        applied_evidence: null,
        deletion_proof: {
          kind: 'physical_purge',
          deleted_at_revision: 'rev-1042',
          deleted_at_utc: futureTs,
          tombstone_id: 'tomb-009-1042',
          purge_receipt_id: 'purge-rcpt-009-1042',
          prior_page_id: 'pg-retracted-009',
          prior_content_sha256: HASH_9,
          proof_sha256: HASH_3,
          derived_views_cleared: { chunks: true, timeline_entries: true, links_csr: true, vectors: true, takes_and_facts: true, raw_data: true },
          verified_absent: true,
        },
      }],
    });
    expect(validateRevisionReceiptShape(reversedDeletion).some((v) => v.includes('invalid chronology'))).toBe(true);
    expect(evaluateRevisionReceipt(reversedDeletion)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });
});

describe('T-RC-2..5: live PGLite SQL adapter, deletion proof, unauthorized zero-oracle, and idempotent replay', () => {
  let engine: PGLiteEngine;
  let sourceIncarnation = '';
  let brainId = '';

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const [src] = await engine.executeRaw<{ incarnation: string }>(
      `UPDATE sources SET last_commit = 'rev-live-100', last_sync_at = now() WHERE id = 'default' RETURNING incarnation::text AS incarnation`,
    );
    sourceIncarnation = src!.incarnation;
    brainId = (await engine.readPersistenceBrainId()) ?? '';
    expect(brainId.length).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('T-RC-2: live page indexed (keyless) vs embedding_complete vs stale embed vector hash', async () => {
    const contentA = 'Acme Corp builds widgets.';
    const shaA = createHash('sha256').update(contentA).digest('hex');
    const [pageA] = await engine.executeRaw<{ id: number; knowledge_revision: string }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'companies/acme-example', 'companies/acme-example.md', 'company', 'Acme Example', $1, $2, now())
       RETURNING id, knowledge_revision::text AS knowledge_revision`,
      [contentA, shaA],
    );
    await engine.executeRaw(
      `UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`,
      [pageA!.id],
    );
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector)
       VALUES ($1, 0, $2, 'text-embedding-3-large', to_tsvector('english', $2))`,
      [pageA!.id, contentA],
    );

    // Keyless mode (embed not enabled): indexed + embed=not_applicable -> pass!
    const keyless = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(keyless.brain_id).toBe(brainId);
    expect(keyless.verdict).toBe('pass');
    expect(keyless.verified_complete).toBe(true);
    expect(keyless.paths[0]!.status).toBe('indexed');
    expect(keyless.paths[0]!.applied_evidence!.index.matched).toBe(true);
    expect(keyless.paths[0]!.applied_evidence!.index.applied_version).not.toBeNull();
    expect(keyless.paths[0]!.applied_evidence!.embed.state).toBe('not_applicable');

    // Embeddings enabled but vector missing -> incomplete (embedding_pending).
    const pendingEmbed = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(pendingEmbed.verdict).toBe('incomplete');
    expect(pendingEmbed.verified_complete).toBe(false);
    expect(pendingEmbed.paths[0]!.status).toBe('embedding_pending');
    expect(pendingEmbed.paths[0]!.replay_eligible).toBe(true);

    // Attach a stale embedded_text_hash vector -> stale embed blocks pass!
    const vec = '[' + Array.from({ length: 1536 }, (_, i) => (i === 0 ? '1' : '0')).join(',') + ']';
    await engine.executeRaw(
      `UPDATE content_chunks SET embedding = $1::vector, embedded_at = now(), embedded_text_hash = 'deadbeef000000000000000000000000'
       WHERE page_id = $2`,
      [vec, pageA!.id],
    );
    const staleEmbed = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(staleEmbed.verdict).toBe('incomplete');
    expect(staleEmbed.paths[0]!.applied_evidence!.embed.state).toBe('stale');
    expect(staleEmbed.paths[0]!.applied_evidence!.embed.matched).toBe(false);

    // Update embedded_text_hash to match md5(chunk_text) -> embedding_complete + pass!
    await engine.executeRaw(
      `UPDATE content_chunks SET embedded_text_hash = md5(chunk_text), embedded_at = now() WHERE page_id = $1`,
      [pageA!.id],
    );
    const completeEmbed = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(completeEmbed.verdict).toBe('pass');
    expect(completeEmbed.verified_complete).toBe(true);
    expect(completeEmbed.paths[0]!.status).toBe('embedding_complete');
    expect(completeEmbed.paths[0]!.applied_evidence!.embed.matched).toBe(true);
    expect(completeEmbed.paths[0]!.applied_evidence!.embed.applied_version).not.toBeNull();

    // Unsynced future revision MUST NOT falsely pass (covered_through_revision lags requested_revision).
    const unsynced = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-future-999',
      paths: ['companies/acme-example.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(unsynced.verdict).toBe('incomplete');
    expect(unsynced.verified_complete).toBe(false);
    expect(unsynced.checkpoint_coverage.covered_through_revision).toBe('rev-live-100');
    expect(unsynced.paths[0]!.revision_matched).toBe(false);

    // Mismatched expected_brain_id / expected_write_request_id / expected_source_incarnation fail closed.
    const wrongBrain = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      expected_brain_id: 'brain-wrong-id',
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(wrongBrain.verdict).toBe('fail_closed');
    expect(wrongBrain.verified_complete).toBe(false);

    const wrongWreq = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      expected_write_request_id: randomUUID(),
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(wrongWreq.verdict).toBe('fail_closed');
    expect(wrongWreq.verified_complete).toBe(false);
  });

  test('T-RC-3: authorized deletion proof verifies all 6 derived views incl. raw_data', async () => {
    const priorSha = createHash('sha256').update('Retracted note').digest('hex');
    const [delPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, deleted_at)
       VALUES ('default', 'notes/retracted-draft', 'notes/retracted-draft.md', 'note', 'Retracted', 'Retracted note', $1, now())
       RETURNING id`,
      [priorSha],
    );
    // Leave a lingering raw_data row: raw_data clearance must be FALSE -> verdict incomplete!
    await engine.executeRaw(
      `INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'import', '{"legacy":true}'::jsonb)`,
      [delPage!.id],
    );
    const uncleared = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/retracted-draft.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(uncleared.verdict).toBe('incomplete');
    expect(uncleared.verified_complete).toBe(false);
    expect(uncleared.paths[0]!.status).toBe('deleted');
    expect(uncleared.paths[0]!.applied_evidence).toBeNull();
    expect(uncleared.paths[0]!.deletion_proof!.derived_views_cleared.raw_data).toBe(false);
    expect(uncleared.paths[0]!.deletion_proof!.verified_absent).toBe(false);

    // Clear raw_data -> all 6 derived_views_cleared true -> verified_absent=true -> pass!
    await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [delPage!.id]);
    const cleared = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/retracted-draft.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(cleared.verdict).toBe('pass');
    expect(cleared.verified_complete).toBe(true);
    expect(cleared.paths[0]!.deletion_proof!.derived_views_cleared).toEqual({
      chunks: true,
      timeline_entries: true,
      links_csr: true,
      vectors: true,
      takes_and_facts: true,
      raw_data: true,
    });
    expect(cleared.paths[0]!.deletion_proof!.verified_absent).toBe(true);
    expect(cleared.paths[0]!.deletion_proof!.proof_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('T-RC-4: unauthorized caller gets indistinguishable absent + null applied_evidence/deletion_proof/write_request_id', async () => {
    const privSha = createHash('sha256').update('Private owner diary').digest('hex');
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, frontmatter)
       VALUES ('default', 'life/diary/secret-entry', 'life/diary/secret-entry.md', 'note', 'Diary', 'Private owner diary', $1, '{"visibility":"private"}'::jsonb)`,
      [privSha],
    );
    const reqId = randomUUID();
    const unauth = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['life/diary/secret-entry.md', 'notes/retracted-draft.md', 'does-not-exist.md'],
      write_request_id: reqId,
      embedding_enabled: false,
      caller: {
        principals: ['collaborator:guest-example'],
        role: 'collaborator',
        remote: true,
        authorizedSourceIds: ['other-source-only'],
      },
    });
    expect(unauth.brain_id).toBe(brainId);
    expect(unauth.write_request_id).toBeNull();
    expect(unauth.verdict).toBe('fail_closed');
    expect(unauth.verified_complete).toBe(false);
    expect(unauth.scope.scope_filtered).toBe(true);
    expect(unauth.holds_and_skips).toEqual([]);
    // Zero-oracle: private, deleted, and nonexistent paths produce byte-identical shapes (modulo path string).
    const shapes = unauth.paths.map(({ path: _p, ...rest }) => rest);
    expect(shapes[0]).toEqual(shapes[1]);
    expect(shapes[1]).toEqual(shapes[2]);
    for (const entry of unauth.paths) {
      expect(entry.status).toBe('absent');
      expect(entry.page_id).toBeNull();
      expect(entry.bound_revision).toBeNull();
      expect(entry.content_sha256).toBeNull();
      expect(entry.reason_code).toBeNull();
      expect(entry.hold_or_skip).toBeNull();
      expect(entry.applied_evidence).toBeNull();
      expect(entry.deletion_proof).toBeNull();
    }
    expect('allowed_sources' in (unauth.scope as unknown as Record<string, unknown>)).toBe(false);
  });

  test('T-RC-5: replay_revision_effects defaults to dry_run=true, is idempotent on live replay, and op handles empty optional params', async () => {
    const contentB = 'Beta page awaiting chunks.';
    const shaB = createHash('sha256').update(contentB).digest('hex');
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('default', 'companies/beta-example', 'companies/beta-example.md', 'company', 'Beta Example', $1, $2)`,
      [contentB, shaB],
    );
    // Dry-run default (no DB mutations)
    const dry = await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/beta-example.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(dry.dry_run).toBe(true);
    expect(dry.executed_count).toBe(0);
    expect(dry.planned_actions.length).toBeGreaterThan(0);

    // Live replay #1 without executor: durably enqueues index into page_projection_jobs,
    // and refuses unbacked embed action without recording a fake checkpoint.
    const run1 = await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/beta-example.md'],
      embedding_enabled: true,
      dry_run: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(run1.dry_run).toBe(false);
    expect(run1.executed_count).toBe(1);
    expect(run1.refused).toBe(true);
    expect(run1.refusal_reason).toBe('live_replay_executor_required');
    expect(run1.planned_actions.find((a) => a.effect === 'index')?.status).toBe('executed');
    expect(run1.planned_actions.find((a) => a.effect === 'embed')?.status).toBe('refused');

    const projRows = await engine.executeRaw<{ slug: string; reason: string }>(
      `SELECT slug, reason FROM page_projection_jobs WHERE slug = 'companies/beta-example'`,
    );
    expect(projRows).toHaveLength(1);
    expect(projRows[0]!.reason).toBe('replay_revision_effects');

    // Live replay #2 with an explicit executor skips already-queued index and executes embed exactly once.
    const executedByCallback: string[] = [];
    const run2 = await replayRevisionEffects(
      engine,
      {
        source_id: 'default',
        revision: 'rev-live-100',
        paths: ['companies/beta-example.md'],
        embedding_enabled: true,
        dry_run: false,
        caller: { principals: ['owner:local'], role: 'owner', remote: false },
      },
      {
        executor: async (action) => {
          executedByCallback.push(`${action.effect}:${action.path}`);
        },
      },
    );
    expect(run2.refused).toBe(false);
    expect(run2.skipped_already_applied_count).toBe(1);
    expect(run2.executed_count).toBe(1);
    expect(executedByCallback).toEqual(['embed:companies/beta-example.md']);

    // Live replay #3 with executor is a full idempotent no-op.
    const run3 = await replayRevisionEffects(
      engine,
      {
        source_id: 'default',
        revision: 'rev-live-100',
        paths: ['companies/beta-example.md'],
        embedding_enabled: true,
        dry_run: false,
        caller: { principals: ['owner:local'], role: 'owner', remote: false },
      },
      {
        executor: async (action) => {
          executedByCallback.push(`${action.effect}:${action.path}`);
        },
      },
    );
    expect(run3.executed_count).toBe(0);
    expect(run3.skipped_already_applied_count).toBe(2);
    expect(executedByCallback).toEqual(['embed:companies/beta-example.md']);

    // Public operation wiring + canonical GBrainConfig.embedding_model + empty optional arg normalization
    const op = operationsByName.get_revision_receipt;
    const replayOp = operationsByName.replay_revision_effects;
    expect(op).toBeDefined();
    expect(replayOp).toBeDefined();
    const ctx: OperationContext = {
      engine,
      config: { engine: 'pglite' } as GBrainConfig,
      remote: false,
      sourceId: 'default',
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    };
    const rOmitted = await op!.handler(ctx, { source_id: 'default', revision: 'rev-live-100', paths: ['companies/acme-example.md'] }) as RevisionReceipt;
    const rEmpty = await op!.handler(ctx, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      write_request_id: '',
      expected_brain_id: null,
      expected_write_request_id: '',
      expected_source_incarnation: null,
      cursor: '',
    }) as RevisionReceipt;
    expect(rEmpty.verdict).toBe(rOmitted.verdict);
    expect(rEmpty.paths).toEqual(rOmitted.paths);

    // Canonical GBrainConfig embedding_model activates embedding enforcement (unless embedding_disabled=true).
    const unembeddedBody = 'Gamma page indexed without vectors.';
    const unembeddedSha = createHash('sha256').update(unembeddedBody).digest('hex');
    const [gamma] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('default', 'companies/gamma-example', 'companies/gamma-example.md', 'company', 'Gamma Example', $1, $2)
       RETURNING id`,
      [unembeddedBody, unembeddedSha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [gamma!.id]);
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector)
       VALUES ($1, 0, $2, 'text-embedding-3-large', to_tsvector('english', $2))`,
      [gamma!.id, unembeddedBody],
    );
    const ctxWithEmbedModel: OperationContext = {
      ...ctx,
      config: { engine: 'pglite', embedding_model: 'openai:text-embedding-3-large' } as GBrainConfig,
    };
    const gammaEmbedRequired = await op!.handler(ctxWithEmbedModel, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/gamma-example.md'],
    }) as RevisionReceipt;
    expect(gammaEmbedRequired.verdict).toBe('incomplete');
    expect(gammaEmbedRequired.paths[0]!.applied_evidence!.embed.state).toBe('pending');
    const gammaReplayDry = await replayOp!.handler(ctxWithEmbedModel, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/gamma-example.md'],
      dry_run: true,
    }) as { planned_actions: Array<{ effect: string }> };
    expect(gammaReplayDry.planned_actions.some((a) => a.effect === 'embed')).toBe(true);

    const ctxEmbedDisabled: OperationContext = {
      ...ctx,
      config: { engine: 'pglite', embedding_model: 'openai:text-embedding-3-large', embedding_disabled: true } as GBrainConfig,
    };
    const gammaDisabled = await op!.handler(ctxEmbedDisabled, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/gamma-example.md'],
    }) as RevisionReceipt;
    expect(gammaDisabled.verdict).toBe('pass');
    expect(gammaDisabled.paths[0]!.applied_evidence!.embed.state).toBe('not_applicable');
  });

  test('T-RC-6: unsealed projection (NULL text_projection_revision), pagination cursor, queued write_request, and pending facts-backstop never certify pass', async () => {
    // 1. Unsealed text_projection_revision = NULL with stale chunks MUST NOT certify pass
    const unsealedBody = 'Updated canonical body awaiting projection rebuild.';
    const unsealedSha = createHash('sha256').update(unsealedBody).digest('hex');
    const [unsealedPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('default', 'companies/unsealed-example', 'companies/unsealed-example.md', 'company', 'Unsealed', $1, $2)
       RETURNING id`,
      [unsealedBody, unsealedSha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE id = $1`, [unsealedPage!.id]);
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector)
       VALUES ($1, 0, 'Old chunk text from prior revision', 'text-embedding-3-large', to_tsvector('english', 'Old chunk text'))`,
      [unsealedPage!.id],
    );
    const unsealedReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/unsealed-example.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(unsealedReceipt.verdict).toBe('incomplete');
    expect(unsealedReceipt.paths[0]!.applied_evidence!.index.state).toBe('stale');
    expect(unsealedReceipt.paths[0]!.applied_evidence!.index.matched).toBe(false);
    expect(unsealedReceipt.paths[0]!.applied_evidence!.index.applied_content_sha256).toBeNull();

    // 2. Pagination with non-zero cursor (even on final healthy slice or past end) MUST stay non-exhaustive -> fail_closed
    const tailSlice = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      limit: 100,
      cursor: '1',
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(tailSlice.path_set.truncated).toBe(true);
    expect(tailSlice.path_set.exhaustive).toBe(false);
    expect(tailSlice.path_set.completeness).toBe('sampled');
    expect(tailSlice.path_set.omitted_count).toBeGreaterThan(0);
    expect(tailSlice.verdict).toBe('fail_closed');

    const pastEnd = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      limit: 10,
      cursor: '9999',
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(pastEnd.path_set.truncated).toBe(true);
    expect(pastEnd.path_set.exhaustive).toBe(false);
    expect(pastEnd.verdict).toBe('fail_closed');

    // 3. Queued (uncommitted) persistence_request MUST NOT satisfy expected_write_request_id or pass
    const queuedReqId = randomUUID();
    const queuedRowId = randomUUID();
    await engine.executeRaw(
      `INSERT INTO persistence_requests (
         id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
         slug, digest, authority, state, intent_bytes, terminal_reservation
       ) VALUES ($1::uuid, 'local_cli', 'owner', $2::uuid, 'put_page', 'default', $3::uuid,
                 'companies/acme-example', 'dig-queued', '{"version":1}'::jsonb, 'queued', 10, 0)`,
      [queuedRowId, queuedReqId, sourceIncarnation],
    );
    const queuedReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      write_request_id: queuedReqId,
      expected_write_request_id: queuedReqId,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(queuedReceipt.write_request_id).toBeNull();
    expect(queuedReceipt.effects.git.state).toBe('pending');
    expect(queuedReceipt.verdict).toBe('fail_closed');

    // 4. Committed request with queued/failed facts-backstop effect MUST block pass and plan facts_backstop replay
    const factsReqId = randomUUID();
    const factsRowId = randomUUID();
    await engine.executeRaw(
      `INSERT INTO persistence_requests (
         id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
         slug, digest, authority, state, intent_bytes, terminal_reservation
       ) VALUES ($1::uuid, 'local_cli', 'owner', $2::uuid, 'put_page', 'default', $3::uuid,
                 'companies/acme-example', 'dig-facts', '{"version":1}'::jsonb, 'committed', 10, 0)`,
      [factsRowId, factsReqId, sourceIncarnation],
    );
    await engine.executeRaw(
      `UPDATE pages SET revision_write_request_id = $1::uuid WHERE source_id = 'default' AND slug = 'companies/acme-example'`,
      [factsRowId],
    );
    await engine.executeRaw(
      `INSERT INTO persistence_effects (request_id, kind, state, data, source_id, source_incarnation)
       VALUES ($1::uuid, 'facts-backstop', 'queued', '{}'::jsonb, 'default', $2::uuid)`,
      [factsRowId, sourceIncarnation],
    );
    const pendingFactsReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      write_request_id: factsReqId,
      expected_write_request_id: factsReqId,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(pendingFactsReceipt.write_request_id).toBe(factsReqId);
    expect(pendingFactsReceipt.effects.facts_backstop.state).toBe('pending');
    expect(pendingFactsReceipt.verdict).toBe('incomplete');
    expect(planReplayActions(pendingFactsReceipt).some((a) => a.effect === 'facts_backstop')).toBe(true);

    // Clean up pending facts effect so later assertions remain isolated
    await engine.executeRaw(`UPDATE persistence_effects SET state = 'committed' WHERE request_id = $1::uuid`, [factsRowId]);
    const settledFactsReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      write_request_id: factsReqId,
      expected_write_request_id: factsReqId,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(settledFactsReceipt.effects.facts_backstop.state).toBe('complete');
    expect(settledFactsReceipt.verdict).toBe('pass');
  });
});
