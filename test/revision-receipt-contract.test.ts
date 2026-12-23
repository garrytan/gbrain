/**
 * Revision delivery receipt v1.3 contract + PGLite SQL adapter + idempotent replay tests.
 * Covers T-RC-1 through T-RC-5:
 * - T-RC-1: Canonical v1.3 verdict & shape validation (all 10 positive/negative cases + version/zero-oracle guardrails)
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
  provesWholeSource,
  isEmbedEvidenceMatched,
  isIndexEvidenceMatched,
  validateRevisionReceiptShape,
} from '../src/core/receipts/verdict.ts';
import { buildRevisionReceipt, commitSource, recordVectorInputs, replayRevisionEffects } from './helpers/committed-source.ts';
import { planReplayActions } from '../src/core/receipts/replay-plan.ts';
import { canonicalPageId, readSourceHoldsSql } from '../src/core/engine-sql/revision-receipt.ts';
import { proveExactReceiptBinding, proveReceiptDescribesReturnedRow, proveReceiptEvidenceIdentity, proveLocalCommandKeepsSourcesApart, proveReceiptRefusesWhatItCannotTie } from './helpers/revision-receipt-exact-binding.ts';
import { operationsByName } from '../src/core/operations.ts';
import { opStructuredValue } from '../src/cli/op-param-values.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { enforceReadTrustFloor, OP_READ_TRUST } from '../src/core/eligibility/registry.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addMember } from '../src/core/access/members.ts';
import { MonotonicLease } from '../src/core/work-lease/monotonic-lease.ts';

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
      covers: 'named_paths',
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

describe('T-RC-1: v1.3 canonical receipt verdict and structural invariants', () => {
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
      path_set: { covers: 'named_paths', completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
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
      path_set: { covers: 'named_paths', completeness: 'sampled', exhaustive: false, requested_count: 10, returned_count: 2, omitted_count: 8, truncated: true, cursor: 'cur-2' },
    });
    expect(evaluateRevisionReceipt(r)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
  });

  test('NEG-1b: a returned page set smaller than the requested set never passes, even when it claims to be exhaustive', () => {
    const base = basePassReceipt();
    const shortSet = basePassReceipt({ path_set: { ...base.path_set, requested_count: 3 } });
    const ev = evaluateRevisionReceipt(shortSet);
    expect(ev.verdict).toBe('fail_closed');
    expect(ev.reasons).toContain('path_set_not_exhaustive');
  });

  test('NEG-1c: a receipt for named paths never proves the whole source, and one that does not say what it covers proves nothing', () => {
    const named = basePassReceipt();
    const whole = basePassReceipt({ path_set: { ...named.path_set, covers: 'whole_source' } });
    expect([named, whole].map((r) => [evaluateRevisionReceipt(r).verdict, provesWholeSource(r)])).toEqual([['pass', false], ['pass', true]]);
    expect(provesWholeSource(basePassReceipt({ path_set: { ...whole.path_set, requested_count: 3 } }))).toBe(false);

    // A reader that keeps only the fields it knows drops covers, and hands on a copy that reads the same for both.
    const known = ({ completeness, exhaustive, requested_count, returned_count, omitted_count, truncated, cursor }: RevisionReceipt['path_set']) =>
      ({ completeness, exhaustive, requested_count, returned_count, omitted_count, truncated, cursor });
    for (const receipt of [named, whole]) {
      for (const path_set of [known(receipt.path_set), { ...receipt.path_set, covers: 'everything' }, { ...receipt.path_set, covers: null }]) {
        const copy = { ...receipt, path_set } as RevisionReceipt;
        expect(evaluateRevisionReceipt(copy)).toMatchObject({ verdict: 'fail_closed', verified_complete: false });
        expect(provesWholeSource(copy)).toBe(false);
      }
    }
  });

  test('NEG-1d: a receipt that covers something other than was asked for, contradicts its own list, or follows the previous contract is refused', () => {
    const named = basePassReceipt();
    const whole = basePassReceipt({ path_set: { ...named.path_set, covers: 'whole_source' } });
    expect([evaluateRevisionReceipt(named, 'named_paths').verdict, evaluateRevisionReceipt(whole, 'whole_source').verdict]).toEqual(['pass', 'pass']);
    for (const ev of [evaluateRevisionReceipt(named, 'whole_source'), evaluateRevisionReceipt(whole, 'named_paths')]) {
      expect([ev.verdict, ev.reasons]).toEqual(['fail_closed', ['path_set_covers_mismatch']]);
    }

    const empty = { ...named.path_set, requested_count: 0, returned_count: 0 };
    const absent = { ...named.paths[0]!, status: 'absent' as const, page_id: null, revision_matched: false, applied_evidence: null };
    expect(evaluateRevisionReceipt(basePassReceipt({ path_set: empty, paths: [] }))).toMatchObject({ verdict: 'fail_closed', reasons: ['path_set_covers_contradicts_paths'] });
    expect(evaluateRevisionReceipt(basePassReceipt({ path_set: { ...whole.path_set, requested_count: 1, returned_count: 1 }, paths: [absent] }))).toMatchObject({ verdict: 'fail_closed', reasons: ['path_set_covers_contradicts_paths'] });
    expect(evaluateRevisionReceipt(basePassReceipt({ path_set: { ...named.path_set, requested_count: 1, returned_count: 1 }, paths: [absent] })).verdict).toBe('incomplete');

    for (const contract_revision of ['1.2', '1.4', null, undefined]) {
      const ev = evaluateRevisionReceipt({ ...named, contract_revision } as unknown as RevisionReceipt);
      expect([ev.verdict, ev.reasons]).toEqual(['fail_closed', ['shape_violation: contract_revision is missing or holds a value this contract does not define']]);
    }
  });

  test('NEG-1e: a field that is missing, empty or unknown refuses the receipt, whichever field it is', () => {
    const base = basePassReceipt();
    const held = { ...base.paths[1]!, path: 'notes/held.md', status: 'held' as const, hold_or_skip: { kind: 'held' as const, reason_code: 'write_gate_hold', recoverable: true } };
    const deleted = {
      ...base.paths[1]!, path: 'notes/old.md', status: 'deleted' as const, content_sha256: null, applied_evidence: null,
      deletion_proof: {
        kind: 'physical_purge' as const, deleted_at_revision: 'rev-1042', deleted_at_utc: T0, tombstone_id: 'tomb-1', purge_receipt_id: 'purge-1', prior_page_id: 'pg-9', prior_content_sha256: HASH_9, proof_sha256: HASH_3,
        derived_views_cleared: { chunks: true, timeline_entries: true, links_csr: true, vectors: true, takes_and_facts: true, raw_data: true }, verified_absent: true,
      },
    };
    const three = { ...base.path_set, requested_count: 3, returned_count: 3 };
    const receipts: Array<[RevisionReceipt, string]> = [
      [base, 'pass'],
      [basePassReceipt({ path_set: { ...base.path_set, covers: 'whole_source' } }), 'pass'],
      [basePassReceipt({ path_set: three, paths: [...base.paths, deleted] }), 'pass'],
      [basePassReceipt({ path_set: three, paths: [...base.paths, held], holds_and_skips: [{ path: held.path, bound_revision: 'rev-1042', ...held.hold_or_skip }] }), 'incomplete'],
    ];
    /** Fields the contract lets be null, by their last name. */
    const nullable = new Set(['expected_brain_id', 'expected_write_request_id', 'expected_source_incarnation', 'expected_min_generation_seq', 'git_published_rev', 'cursor', 'error_code', 'reason_code', 'hold_or_skip', 'applied_evidence', 'deletion_proof',
      'applied_version', 'covered_revision', 'updated_at', 'page_id', 'bound_revision', 'content_sha256', 'expected_content_sha256', 'applied_content_sha256', 'model_id', 'deleted_at_utc', 'purge_receipt_id', 'prior_page_id', 'prior_content_sha256', 'write_request_id', 'resolved_revision', 'head_revision', 'covered_through_revision']);
    const isTime = (v: unknown) => typeof v === 'string' && /^\d{4}-.*Z$/.test(v);
    const closed = new Set(['schema_version', 'contract_revision', 'caller_role', 'authority_mode', 'covers', 'completeness', 'state', 'status', 'kind', 'verdict']);
    const places = (value: unknown, at: Array<string | number> = []): Array<Array<string | number>> =>
      typeof value === 'object' && value !== null ? Object.entries(value).flatMap(([key, inner]) => { const next = [...at, Array.isArray(value) ? Number(key) : key]; return [next, ...places(inner, next)]; }) : [];
    const REMOVED = Symbol('removed');
    const passed: string[] = [];
    let tried = 0;
    for (const [receipt, verdict] of receipts) {
      expect(evaluateRevisionReceipt({ ...receipt, verdict: verdict as 'pass', verified_complete: verdict === 'pass' }).verdict).toBe(verdict as 'pass');
      for (const place of places(receipt)) {
        const field = place.at(-1)!;
        const current = place.reduce<unknown>((v, key) => (v as Record<string | number, unknown>)[key], receipt);
        const open = (current === null || typeof current === 'string') && !closed.has(String(field)) && !isTime(current) && !/(?<!applied_content_)sha256$|^hold_or_skip$|^applied_evidence$|^deletion_proof$|_seq$/.test(String(field));
        const values: unknown[] = ['', {}, 7.5, ...(typeof field === 'number' ? [] : [REMOVED]), ...(nullable.has(String(field)) ? [] : [null]), ...(open ? [] : ['not-a-known-value', '1']), ...(field === 'holds_and_skips' ? [] : [[]]), ...(typeof current === 'boolean' ? [1, 'true'] : [true])];
        for (const value of values) {
          const copy = structuredClone(receipt);
          const parent = place.slice(0, -1).reduce<unknown>((v, key) => (v as Record<string | number, unknown>)[key], copy) as Record<string | number, unknown>;
          if (value === REMOVED) delete parent[field];
          else parent[field] = value;
          tried++;
          const ev = evaluateRevisionReceipt(copy);
          const emptied = field === 'paths' && copy.path_set.covers === 'whole_source';
          if (ev.verdict !== 'fail_closed' && !emptied) passed.push(`${place.join('.')} = ${String(value === REMOVED ? 'removed' : JSON.stringify(value))}: ${ev.verdict}`);
        }
      }
    }
    for (const [receipt] of receipts) {
      const objects = [[], ...places(receipt)].filter((place) => { const at = place.reduce<unknown>((v, key) => (v as Record<string | number, unknown>)[key], receipt); return typeof at === 'object' && at !== null && !Array.isArray(at); });
      for (const place of objects) {
        const copy = structuredClone(receipt);
        (place.reduce<unknown>((v, key) => (v as Record<string | number, unknown>)[key], copy) as Record<string, unknown>).added_field = 'text';
        const ev = evaluateRevisionReceipt(copy);
        if (ev.verdict !== 'fail_closed') passed.push(`${[...place, 'added_field'].join('.')}: ${ev.verdict}`);
      }
    }
    expect(passed).toEqual([]);
    expect(tried).toBeGreaterThan(2000);
    for (const nothing of [null, undefined, [], {}, 'receipt', 7]) expect(evaluateRevisionReceipt(nothing as unknown as RevisionReceipt).verdict).toBe('fail_closed');
  });

  test('NEG-1f: null where the contract allows it, an empty source, a repeated path or a doubtful entry never passes for proof', () => {
    const base = basePassReceipt();
    const [first, second] = [base.paths[0]!, base.paths[1]!];
    const git = base.effects.git;
    const weaker: Array<[Partial<RevisionReceipt>, string]> = [
      [{ paths: [], path_set: { ...base.path_set, covers: 'whole_source', requested_count: 0, returned_count: 0 } }, 'incomplete'],
      [{ paths: [first, first] }, 'incomplete'],
      [{ paths: [first, { ...second, page_id: null }] }, 'incomplete'],
      [{ paths: [first, { ...second, reason_code: 'text_not_in_file' }] }, 'incomplete'],
      [{ paths: [first, { ...second, applied_evidence: null }] }, 'incomplete'],
      [{ paths: [first, { ...second, hold_or_skip: { kind: 'held', reason_code: 'write_gate_hold', recoverable: true } }] }, 'incomplete'],
      [{ paths: [first, { ...second, content_sha256: null }] }, 'fail_closed'],
      [{ paths: [first, { ...second, bound_revision: null }] }, 'fail_closed'],
      [{ paths: [{ ...first, applied_evidence: { ...first.applied_evidence!, embed: { ...first.applied_evidence!.embed, model_id: null } } }, second] }, 'incomplete'],
      [{ path_set: { ...base.path_set, requested_count: 1, omitted_count: -1 } }, 'fail_closed'],
      [{ path_set: { ...base.path_set, cursor: 'offset:2' } }, 'fail_closed'],
      [{ requested_revision: 'a'.repeat(40) }, 'fail_closed'],
      [{ checkpoint_coverage: { ...base.checkpoint_coverage, head_revision: null } }, 'fail_closed'],
      [{ checkpoint_coverage: { ...base.checkpoint_coverage, git_published_rev: null } }, 'fail_closed'],
      [{ checkpoint_coverage: { ...base.checkpoint_coverage, head_revision: 'rev-other' } }, 'fail_closed'],
      [{ checkpoint_coverage: { ...base.checkpoint_coverage, covered_through_revision: 'rev-other' } }, 'fail_closed'],
      [{ checkpoint_coverage: { ...base.checkpoint_coverage, head_revision: 'rev-other', complete: false } }, 'incomplete'],
      [{ effects: { ...base.effects, git: { ...git, error_code: 'some_error' } } }, 'incomplete'],
      ...(['git', 'index', 'embed'] as const).map((name): [Partial<RevisionReceipt>, string] => [{ effects: { ...base.effects, [name]: { ...base.effects.loops } } }, 'fail_closed']),
      [{ resolved_revision: null }, 'fail_closed'],
      [{ write_request_id: null }, 'fail_closed'],
      [{ effects: { ...base.effects, git: { ...git, applied_version: null } } }, 'fail_closed'],
      [{ effects: { ...base.effects, git: { ...git, covered_revision: 'rev-other' } } }, 'fail_closed'],
      [{ effects: { ...base.effects, git: { ...git, updated_at: null } } }, 'fail_closed'],
      [{ verdict: 'incomplete', verified_complete: false }, 'fail_closed'],
      [{ verified_complete: false }, 'fail_closed'],
    ];
    expect(weaker.map(([change]) => evaluateRevisionReceipt(basePassReceipt(change)).verdict)).toEqual(weaker.map(([, verdict]) => verdict as 'incomplete'));
  });

  test('NEG-5b: a generation_seq that is not an exact integer fails closed', () => {
    const base = basePassReceipt();
    const ev = evaluateRevisionReceipt(basePassReceipt({ generation: { ...base.generation, generation_seq: 2 ** 53 } }));
    expect(ev.verdict).toBe('fail_closed');
  });

  test('NEG-7b: evidence for other content or another revision contradicts the path entry and fails closed', () => {
    const [first, second] = basePassReceipt().paths;
    expect(evaluateRevisionReceipt(basePassReceipt({ paths: [{ ...first!, content_sha256: HASH_9 }, second!] })).verdict).toBe('fail_closed');
    expect(evaluateRevisionReceipt(basePassReceipt({ paths: [{ ...first!, bound_revision: 'rev-other' }, second!] })).verdict).toBe('fail_closed');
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
        { path: 'notes/locked-conflict.md', bound_revision: 'rev-1042', kind: 'held', reason_code: 'write_gate_hold', recoverable: true },
        { path: 'notes/binary-skip.bin', bound_revision: 'rev-1042', kind: 'skipped', reason_code: 'unsupported_binary_ext', recoverable: false },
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
      path_set: { covers: 'named_paths', completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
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
      path_set: { covers: 'named_paths', completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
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
      path_set: { covers: 'named_paths', completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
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
      path_set: { covers: 'named_paths', completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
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
      path_set: { covers: 'named_paths', completeness: 'exhaustive', exhaustive: true, requested_count: 1, returned_count: 1, omitted_count: 0, truncated: false, cursor: null },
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
    await recordVectorInputs(engine, pageA!.id);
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

    // Clear raw_data -> all 6 derived_views_cleared true, and still no proof that every copy is gone.
    await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [delPage!.id]);
    const cleared = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/retracted-draft.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(cleared.verdict).toBe('incomplete');
    expect(cleared.verified_complete).toBe(false);
    expect(cleared.paths[0]!.reason_code).toBe('deleted_not_verified');
    expect(cleared.paths[0]!.deletion_proof!.derived_views_cleared).toEqual({
      chunks: true,
      timeline_entries: true,
      links_csr: true,
      vectors: true,
      takes_and_facts: true,
      raw_data: true,
    });
    expect(cleared.paths[0]!.deletion_proof!.verified_absent).toBe(false);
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
    await commitSource(engine, 'default');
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
    expect(queuedReceipt.paths.map((entry) => [entry.status, entry.reason_code])).toEqual([['held', 'write_not_published']]);
    // Until that write is published or withdrawn it holds the page, so it goes before the next case.
    await engine.executeRaw(`DELETE FROM persistence_requests WHERE id = $1::uuid`, [queuedRowId]);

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

    // 5. Operator-settled failed persistence_effects row (state='failed', data ? 'settled') must NOT trap receipt in incomplete
    const settledFailReqId = randomUUID();
    const settledFailRowId = randomUUID();
    await engine.executeRaw(
      `INSERT INTO persistence_requests (
         id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
         slug, digest, authority, state, intent_bytes, terminal_reservation
       ) VALUES ($1::uuid, 'local_cli', 'owner', $2::uuid, 'put_page', 'default', $3::uuid,
                 'companies/acme-example', 'dig-settled', '{"version":1}'::jsonb, 'committed', 10, 0)`,
      [settledFailRowId, settledFailReqId, sourceIncarnation],
    );
    await engine.executeRaw(
      `INSERT INTO persistence_effects (request_id, kind, state, data, source_id, source_incarnation)
       VALUES ($1::uuid, 'facts-backstop', 'failed', '{"settled":{"kind":"db_only"}}'::jsonb, 'default', $2::uuid)`,
      [settledFailRowId, sourceIncarnation],
    );
    const afterOperatorSettled = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['companies/acme-example.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(afterOperatorSettled.effects.facts_backstop.state).toBe('complete');
    expect(afterOperatorSettled.verdict).toBe('pass');
  });

  test('T-RC-7: remote=true handler auth/mutate scoping, OP_READ_TRUST labeled floor, canonical slug/lease preservation, DB-only re-edits, purges/holds/missing sources, and replay refusals', async () => {
    const getOp = operationsByName.get_revision_receipt!;
    const replayOp = operationsByName.replay_revision_effects!;

    // 1. OP_READ_TRUST must classify get_revision_receipt as 'labeled' (refused on trust-floored connections)
    expect(OP_READ_TRUST.get_revision_receipt).toBe('labeled');
    expect(() => enforceReadTrustFloor({ minTrust: 'user_confirmed' }, { name: 'get_revision_receipt', scope: 'read' })).toThrow();

    // 2. Seed a read-only federated source ('shared-ro') and verify remote=true handler scoping
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, last_commit, last_sync_at)
       VALUES ('shared-ro', 'Shared RO', '/tmp/shared-ro', 'rev-shared-1', now())
       ON CONFLICT (id) DO NOTHING`,
    );
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('shared-ro', 'notes/shared-awaiting', 'notes/shared-awaiting.md', 'note', 'Shared', 'Needs index', $1)`,
      [createHash('sha256').update('Needs index').digest('hex')],
    );

    // 2a. Non-owner remote caller via public handler fails closed with zero-oracle scope_filtered=true
    const nonOwnerCtx: OperationContext = {
      engine,
      config: { engine: 'pglite' } as GBrainConfig,
      remote: true,
      sourceId: 'default',
      dryRun: false,
      auth: { token: 'tok-member-cli', scopes: ['read'], clientId: 'member-cli', sourceId: 'default', allowedSources: ['default', 'shared-ro'], member: { id: 'm1', groups: [] } } as unknown as OperationContext['auth'],
      logger: { info() {}, warn() {}, error() {} },
    };
    const nonOwnerRes = await withCallerAccess({ identity: ['member:m1'], owner: false }, () =>
      getOp.handler(nonOwnerCtx, { source_id: 'shared-ro', paths: ['notes/shared-awaiting.md'] }),
    ) as RevisionReceipt;
    expect(nonOwnerRes.verdict).toBe('fail_closed');
    expect(nonOwnerRes.scope.scope_filtered).toBe(true);
    expect(nonOwnerRes.paths[0]!.status).toBe('absent');

    // 2b. A remote owner is refused like any other remote caller, on a source it may read and on its own write source.
    const remoteOwnerCtx: OperationContext = {
      engine,
      config: { engine: 'pglite' } as GBrainConfig,
      remote: true,
      sourceId: 'default',
      dryRun: false,
      auth: { token: 'tok-owner-oauth', scopes: ['read', 'write'], clientId: 'owner-oauth', sourceId: 'default', allowedSources: ['default', 'shared-ro'] } as unknown as OperationContext['auth'],
      logger: { info() {}, warn() {}, error() {} },
    };
    const ownerReadShared = await withCallerAccess({ identity: ['owner:u1'], owner: true }, () =>
      getOp.handler(remoteOwnerCtx, { source_id: 'shared-ro', revision: 'rev-shared-1', paths: ['notes/shared-awaiting.md'] }),
    ) as RevisionReceipt;
    expect(ownerReadShared.scope.scope_filtered).toBe(true);
    expect(ownerReadShared.verdict).toBe('fail_closed');
    expect(ownerReadShared.paths[0]!.status).toBe('absent');

    const ownerMutateShared = await withCallerAccess({ identity: ['owner:u1'], owner: true }, () =>
      replayOp.handler(remoteOwnerCtx, { source_id: 'shared-ro', revision: 'rev-shared-1', paths: ['notes/shared-awaiting.md'], dry_run: false }),
    ) as { refused: boolean; refusal_reason: string | null; executed_count: number };
    expect(ownerMutateShared.refused).toBe(true);
    expect(ownerMutateShared.refusal_reason).toBe('receipt_fail_closed');
    expect(ownerMutateShared.executed_count).toBe(0);
    const leakedSharedProj = await engine.executeRaw(
      `SELECT slug, reason FROM page_projection_jobs WHERE slug = 'notes/shared-awaiting' AND reason = 'replay_revision_effects'`,
    );
    expect(leakedSharedProj).toEqual([]);

    // 2c. invalid_params validation on bad source_id, unknown effect, negative limit
    const localCtx: OperationContext = {
      engine,
      config: { engine: 'pglite' } as GBrainConfig,
      remote: false,
      sourceId: 'default',
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    };
    await expect(getOp.handler(localCtx, { source_id: 'BAD SOURCE!!' })).rejects.toThrow(/Invalid source_id/);
    await expect(getOp.handler(localCtx, { limit: -5 })).rejects.toThrow(/non-negative integer/);
    await expect(getOp.handler(localCtx, { paths: ['a.md', 7] })).rejects.toThrow(/array of strings/);
    expect(((await getOp.handler(localCtx, { paths: ['   ', ' a.md'] })) as RevisionReceipt).paths.map((p) => p.path)).toEqual(['   ', ' a.md']);
    await expect(replayOp.handler(localCtx, { effects: ['bogus'] })).rejects.toThrow(/Unknown effect/);

    // 3. Uppercase/custom-slug source_path: replay enqueues canonical slug without clobbering active continuation lease,
    // and deleted proof probes surviving facts under canonical slug!
    const customSha = createHash('sha256').update('Custom slug body').digest('hex');
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('default', 'people/readme-custom', 'People/README.md', 'note', 'Readme', 'Custom slug body', $1)`,
      [customSha],
    );
    const replayCustom = await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['People/README.md'],
      embedding_enabled: false,
      dry_run: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(replayCustom.refused).toBe(false);
    expect(replayCustom.executed_count).toBe(1);
    const customProj = await engine.executeRaw<{ slug: string; reason: string }>(
      `SELECT slug, reason FROM page_projection_jobs WHERE slug = 'people/readme-custom'`,
    );
    expect(customProj).toHaveLength(1);
    expect(customProj[0]!.reason).toBe('replay_revision_effects');

    // Protect active segmented_projecting:* continuation lease from being clobbered on a newer content hash replay
    await engine.executeRaw(
      `UPDATE page_projection_jobs SET reason = 'segmented_projecting:run-active-1' WHERE slug = 'people/readme-custom'`,
    );
    await engine.executeRaw(
      `UPDATE pages SET content_hash = $1 WHERE source_id = 'default' AND slug = 'people/readme-custom'`,
      [createHash('sha256').update('Custom slug body v2').digest('hex')],
    );
    await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['People/README.md'],
      embedding_enabled: false,
      dry_run: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    const preservedLease = await engine.executeRaw<{ reason: string }>(
      `SELECT reason FROM page_projection_jobs WHERE slug = 'people/readme-custom'`,
    );
    expect(preservedLease[0]!.reason).toBe('segmented_projecting:run-active-1');

    // Deleted page with uppercase source_path & custom canonical slug: surviving fact on canonical slug blocks verified_absent!
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, deleted_at)
       VALUES ('default', 'people/old-custom', 'People/OldCustom.md', 'note', 'Old', 'Old body', $1, now())`,
      [createHash('sha256').update('Old body').digest('hex')],
    );
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source)
       VALUES ('default', 'people/old-custom', 'Surviving fact on canonical slug', 'preference', 'test')`,
    );
    const delCustomBlocked = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['People/OldCustom.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(delCustomBlocked.verdict).toBe('incomplete');
    expect(delCustomBlocked.paths[0]!.deletion_proof!.derived_views_cleared.takes_and_facts).toBe(false);
    expect(delCustomBlocked.paths[0]!.deletion_proof!.verified_absent).toBe(false);

    // 4. DB-only source (last_commit = NULL): editing page produces a new content_sha256 -> replay is NOT locked out!
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, last_commit)
       VALUES ('db-only-src', 'DB Only', '', NULL)
       ON CONFLICT (id) DO NOTHING`,
    );
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('db-only-src', 'notes/db-edit', 'notes/db-edit.md', 'note', 'DB Edit', 'v1', $1)`,
      [createHash('sha256').update('v1').digest('hex')],
    );
    const dbReplay1 = await replayRevisionEffects(engine, {
      source_id: 'db-only-src',
      paths: ['notes/db-edit.md'],
      embedding_enabled: false,
      dry_run: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(dbReplay1.executed_count).toBe(1);
    await engine.executeRaw(
      `UPDATE pages SET compiled_truth = 'v2', content_hash = $1 WHERE source_id = 'db-only-src' AND slug = 'notes/db-edit'`,
      [createHash('sha256').update('v2').digest('hex')],
    );
    const dbReplay2 = await replayRevisionEffects(engine, {
      source_id: 'db-only-src',
      paths: ['notes/db-edit.md'],
      embedding_enabled: false,
      dry_run: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(dbReplay2.executed_count).toBe(1);
    expect(dbReplay2.skipped_already_applied_count).toBe(0);

    // 5. Live SQL paths: physical_purge (page_purges), sync-hold (GitHoldRecord code), write_gate_holds, missing source, replay_lease_busy, effects filter
    const purgeReqId = randomUUID();
    await engine.executeRaw(
      `INSERT INTO page_purges (source_id, slug, content_hash, request_id)
       VALUES ('default', 'notes/purged-only', $1, $2::uuid)`,
      [createHash('sha256').update('purged').digest('hex'), purgeReqId],
    );
    const purgedReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/purged-only.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(purgedReceipt.verdict).toBe('incomplete');
    expect(purgedReceipt.paths[0]!.reason_code).toBe('purged_not_verified');
    expect(purgedReceipt.paths[0]!.deletion_proof!.kind).toBe('physical_purge');
    expect(purgedReceipt.paths[0]!.deletion_proof!.purge_receipt_id).toBe(purgeReqId);

    await engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
       VALUES ('sync-hold', 'hold-oversize-1', $1::text::jsonb)`,
      [JSON.stringify([{ source_id: 'default', incarnation: sourceIncarnation, path: 'assets/huge-file.md', source_path: 'assets/huge-file.md', code: 'over_size', meta: { reason: 'over_size' } }])],
    );
    await engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', 'default', 'notes/gated-page', 'fp-gated-1', 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
    );
    const holdsReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['assets/huge-file.md', 'notes/gated-page.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(holdsReceipt.verdict).toBe('incomplete');
    expect(holdsReceipt.paths[0]!.status).toBe('skipped');
    expect(holdsReceipt.paths[0]!.reason_code).toBe('over_size');
    expect(holdsReceipt.paths[1]!.status).toBe('held');
    expect(holdsReceipt.paths[1]!.reason_code).toBe('write_gate_secret_scan');

    const missingSrc = await buildRevisionReceipt(engine, {
      source_id: 'no-such-source-999',
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(missingSrc.verdict).toBe('fail_closed');
    expect(missingSrc.degraded).toBe(true);

    // replay_lease_busy + effects subset filtering
    const leaseMgr = new MonotonicLease(engine);
    const heldLease = await leaseMgr.acquire('replay-revision:default:rev-live-100', 'busy-holder', 30_000);
    expect(heldLease.acquired).toBe(true);
    try {
      const busyReplay = await replayRevisionEffects(engine, {
        source_id: 'default',
        revision: 'rev-live-100',
        paths: ['companies/beta-example.md'],
        effects: ['index'],
        embedding_enabled: true,
        dry_run: false,
        caller: { principals: ['owner:local'], role: 'owner', remote: false },
      });
      expect(busyReplay.refused).toBe(true);
      expect(busyReplay.refusal_reason).toBe('replay_lease_busy');
      expect(busyReplay.planned_actions.every((a) => a.effect === 'index')).toBe(true);
    } finally {
      if (heldLease.acquired) await leaseMgr.release(heldLease.handle);
    }
  });

  test('T-RC-8: page_id/slug hold matching survives renames, git_published_rev matches effects.git.applied_version, and activated_at_utc <= as_of_utc <= observed_at_utc', async () => {
    const [srcMeta] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
    const sourceIncarnation = srcMeta!.incarnation;

    // 1. Live fully-indexed page verified with full caller bindings (expected_brain_id, expected_source_incarnation, expected_min_generation_seq)
    const okBody = 'Clean live note verifying timestamp ordering and git token parity.';
    const okSha = createHash('sha256').update(okBody).digest('hex');
    const [okPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'notes/token-parity-example', 'notes/token-parity-example.md', 'note', 'Token Parity', $1, $2, now())
       RETURNING id`,
      [okBody, okSha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [okPage!.id]);
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector)
       VALUES ($1, 0, $2, to_tsvector('english', $2))`,
      [okPage!.id, okBody],
    );
    const boundPass = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/token-parity-example.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(boundPass.verdict).toBe('pass');
    expect(boundPass.verified_complete).toBe(true);
    expect(boundPass.effects.git.applied_version).toBe(boundPass.checkpoint_coverage.git_published_rev);
    expect(boundPass.effects.git.applied_version).toBe('rev-live-100');
    const activatedMs = Date.parse(boundPass.generation.activated_at_utc);
    const coverageMs = Date.parse(boundPass.checkpoint_coverage.as_of_utc);
    const observedMs = Date.parse(boundPass.observed_at_utc);
    expect(activatedMs).toBeLessThanOrEqual(coverageMs);
    expect(coverageMs).toBeLessThanOrEqual(observedMs);

    // 2. Quarantined page renamed to a new source_path and custom canonical slug:
    // write_gate_holds.page_id still binds the hold so receipt stays held/incomplete and replay refuses to project it.
    const renBody = 'Quarantined page after rename with distinct canonical slug.';
    const renSha = createHash('sha256').update(renBody).digest('hex');
    const [renPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'custom/canonical-renamed-slug', 'notes/renamed-target.md', 'note', 'Renamed Target', $1, $2, now())
       RETURNING id`,
      [renBody, renSha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [renPage!.id]);
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector)
       VALUES ($1, 0, $2, to_tsvector('english', $2))`,
      [renPage!.id, renBody],
    );
    await engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, page_id, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', 'default', 'notes/old-pre-rename-slug', $1, 'fp-renamed-hold', 1, 'hard', ARRAY['pii_leak'], '{}'::jsonb, 'held')`,
      [renPage!.id],
    );

    const heldAfterRename = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/renamed-target.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(heldAfterRename.verdict).toBe('incomplete');
    expect(heldAfterRename.verified_complete).toBe(false);
    expect(heldAfterRename.paths[0]!.status).toBe('held');
    expect(heldAfterRename.paths[0]!.reason_code).toBe('write_gate_pii_leak');

    const replayHeld = await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-live-100',
      paths: ['notes/renamed-target.md'],
      embedding_enabled: false,
      dry_run: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });
    expect(replayHeld.executed_count).toBe(0);
    const leakedHeldProj = await engine.executeRaw(
      `SELECT slug FROM page_projection_jobs WHERE slug = 'custom/canonical-renamed-slug' AND reason = 'replay_revision_effects'`,
    );
    expect(leakedHeldProj).toEqual([]);
  });

  test('T-RC-9: page ids and generation clocks above 2^53 stay exact, and no page or hold drops out of a receipt', async () => {
    expect(canonicalPageId(9007199254740993n)).toBe('9007199254740993');
    expect(canonicalPageId('9007199254740993')).toBe('9007199254740993');
    expect(canonicalPageId('9223372036854775807')).toBe('9223372036854775807');
    expect(canonicalPageId(42)).toBe('42');
    for (const bad of [2 ** 53, 0, -1, 1.5, NaN, 0n, -5n, '0', '007', '1.0', '1e3', '', null, undefined, {}]) {
      expect(canonicalPageId(bad)).toBeNull();
    }
    await proveExactReceiptBinding(engine, 'exact-binding-lite');
  });

  test('T-RC-11: evidence is bound to the page, revision and lifetime the receipt names', async () => {
    await proveReceiptEvidenceIdentity(engine, 'evidence-identity-lite');
  });

  test('T-RC-12: every claim describes the row the receipt returns, however it is batched, paged or raced', async () => {
    await proveReceiptDescribesReturnedRow(engine, 'returned-row-lite');
  });

  test('T-RC-13: a name or hold that cannot be tied to one page is refused, and replay keeps a rebuild already under way', async () => {
    await proveReceiptRefusesWhatItCannotTie(engine, 'untied-lite');
  });

  test('T-RC-15: the local command keeps sources apart, honours a limited caller, returns exact ids and says incomplete when it is', async () => {
    await proveLocalCommandKeepsSourcesApart(engine, 'apart-lite');
  });

  test('T-RC-14: every remote caller gets the redacted form, the brain owner included, over HTTP and over local stdio', async () => {
    const restricted = 'notes/bob-only';
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, frontmatter)
       VALUES ('default', $1, $1 || '.md', 'note', 'Bob only', 'Readable by one member', $2, '{"readable_by":["member:bob-example"]}'::jsonb)`,
      [restricted, HASH_1],
    );
    await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug = $1`, [restricted]);
    const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [restricted]);
    const secrets = [`pg-${page!.id}`, HASH_1, restricted];
    const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0]!.text);
    const auth = { token: 'test-only', clientId: 'owner-client', principal: { kind: 'oauth_client', id: 'owner-client' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', allowedSources: ['default'], member: { id: 'alice-example', groups: [] } } as unknown as NonNullable<OperationContext['auth']>;
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, last_commit) VALUES ('hidden-example', 'hidden-example', '/tmp/hidden-example', 'rev-hidden-secret')`);
    await addMember(engine, 'alice-example');
    await engine.setConfig('access.owner_member', 'alice-example');
    await engine.setConfig('mcp.stdio_member', 'alice-example');
    try {
      for (const [transport, opts] of [
        ['http', { remote: true, transport: 'http', sourceId: 'default', auth }],
        ['stdio', { remote: true, transport: 'stdio', sourceId: 'default' }],
        ['stdio --stdio-member', { remote: true, transport: 'stdio', sourceId: 'default', stdioMember: 'alice-example' }],
      ] as const) {
        const call = async (name: string, params: Record<string, unknown>) => parse(await dispatchToolCall(engine, name, params, opts as Parameters<typeof dispatchToolCall>[3]));
        const whole = await call('get_revision_receipt', {});
        expect([transport, whole.scope.caller_role, whole.verdict, whole.scope.scope_filtered, whole.paths]).toEqual([transport, 'owner', 'fail_closed', true, []]);
        for (const secret of secrets) expect(JSON.stringify(whole)).not.toContain(secret);
        const [known, unknown] = [await call('get_revision_receipt', { paths: [`${restricted}.md`] }), await call('get_revision_receipt', { paths: ['notes/never-existed.md'] })];
        expect({ ...known.paths[0], path: '' }).toEqual({ ...unknown.paths[0], path: '' });
        for (const [name, params] of [['get_revision_receipt', {}], ['get_revision_receipt', { paths: ['notes/a.md'] }], ['get_revision_receipt', { revision: 'rev-hidden' }], ['replay_revision_effects', {}]] as const) {
          const [hidden, missing] = await Promise.all(['hidden-example', 'absent-example'].map(async (source_id) => {
            const reply = await dispatchToolCall(engine, name, { ...params, source_id }, opts as Parameters<typeof dispatchToolCall>[3]);
            return JSON.stringify(reply).replaceAll(source_id, 'S').replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'T');
          }));
          expect(hidden).toBe(missing!);
          expect(hidden).not.toContain('rev-hidden-secret');
        }
        const replay = await call('replay_revision_effects', { paths: [`${restricted}.md`], dry_run: false });
        expect([replay.refused, replay.refusal_reason, replay.planned_actions, replay.executed_count]).toEqual([true, 'receipt_fail_closed', [], 0]);
      }
      const unmarked = await buildRevisionReceipt(engine, {
        source_id: 'default',
        embedding_enabled: false,
        caller: { principals: ['owner:local'], role: 'owner' } as unknown as Parameters<typeof buildRevisionReceipt>[1]['caller'],
      });
      expect([unmarked.verdict, unmarked.scope.scope_filtered]).toEqual(['fail_closed', true]);
      expect(await engine.executeRaw(`SELECT reason FROM page_projection_jobs WHERE slug = $1`, [restricted])).toEqual([]);
    } finally {
      await engine.unsetConfig('access.owner_member');
      await engine.unsetConfig('mcp.stdio_member');
    }
  });

  test('T-RC-10: hold ids delivered as JS bigint keep neighbours above 2^53 distinct', async () => {
    const stub = {
      executeRaw: async (sql: string) =>
        sql.includes('write_gate_holds')
          ? [9007199254740992n, 9007199254740993n].map((page_id) => ({ slug: '', reason_families: ['secret_scan'], page_id, page_candidates: null }))
          : [],
    } as unknown as PGLiteEngine;
    const holds = await readSourceHoldsSql(stub, 'default', randomUUID(), false);
    expect(holds.map((h) => h.page_ids)).toEqual([['9007199254740992'], ['9007199254740993']]);
  });
});

test('a path given on the command line is never trimmed into the name of another file', () => {
  for (const name of ['get_revision_receipt', 'replay_revision_effects']) {
    const paths = (text: string) => opStructuredValue('paths', operationsByName[name]!.params.paths!, text);
    expect(paths('note.md,notes/other.md')).toEqual(['note.md', 'notes/other.md']);
    expect(paths('[" note.md","a,b.md"]')).toEqual([' note.md', 'a,b.md']);
    for (const text of [' note.md', 'note.md ', 'note.md, other.md', ' ']) expect(() => paths(text)).toThrow('starts or ends with a space');
  }
});
