import { describe, expect, test } from 'bun:test';
import { OperationError } from '../src/core/ops/contract.ts';
import { ERROR_SCHEMA, RESPONSE_SCHEMAS } from '../src/core/verbs.ts';
import { validateAgainstSchema } from '../src/core/verbs/conformance.ts';
import { parseMutationPrecondition } from '../src/core/persistence/preconditions.ts';
import { committedVerbOutcome, frozenVerbWriteError } from '../src/core/persistence/verb-errors.ts';
import { isWriteDeferred, isWriteReceipt, publicWriteReceipt, WORKTREE_REFRESH_STATES, type WriteReceipt } from '../src/core/persistence/types.ts';
import { ACTIVE_REFRESH_STATES } from '../src/core/persistence/worktree-refresh-schema.ts';
import { receiptFor } from '../src/core/persistence/journal.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { matchWriteHealthFacts, writeHealth, pendingWriteHint, type WriteHealthRow } from '../src/core/persistence/health.ts';

const REQUEST_ID = 'd7599b95-65c2-4d54-aa4e-cb5745af90cf';
const receipt = (state: WriteReceipt['state']): WriteReceipt => ({
  request_id: REQUEST_ID,
  state,
  retry_after_ms: ['queued', 'running', 'recovering'].includes(state) ? 1000 : null,
});

describe('mutation preconditions', () => {
  test('accepts create-only, revision and force requests without inventing a revision', () => {
    expect(parseMutationPrecondition({})).toEqual({});
    expect(parseMutationPrecondition({ expected_revision: REQUEST_ID.toUpperCase(), request_id: REQUEST_ID.toUpperCase() }))
      .toEqual({ expected_revision: REQUEST_ID, request_id: REQUEST_ID });
    expect(parseMutationPrecondition({ force: true })).toEqual({ force: true });
    expect(parseMutationPrecondition({ expected_revision: REQUEST_ID, force: false }))
      .toEqual({ expected_revision: REQUEST_ID, force: false });
  });

  test.each([
    { request_id: 'two words' }, { request_id: null }, { expected_revision: '' },
    { expected_revision: 42 }, { force: 'true' }, { expected_revision: REQUEST_ID, force: true },
  ])('rejects invalid preconditions before mutation: %j', (params) => {
    expect(() => parseMutationPrecondition(params)).toThrow(OperationError);
  });
});

describe('public write receipts', () => {
  test.each([[0, 1000], [29999, 1000], [30000, 5000], [30001, 5000], [119999, 5000], [120000, 30000], [120001, 30000]])('age %d has advisory poll %d', (age, retry) => {
    const health = writeHealth({ state: 'running', created_at: new Date(0) }, {}, age);
    expect(health.retry_after_ms).toBe(retry);
    expect(health.diagnostic?.age_ms).toBe(age);
    expect(health.diagnostic?.next_action).toBe(age >= 120000 ? 'inspect_owner' : 'poll');
  });

  test('clock movement, terminal state and unknown internal reasons remain conservative', () => {
    expect(writeHealth({ state: 'queued', created_at: new Date(1000) }, {}, 0).diagnostic?.age_ms).toBe(0);
    expect(writeHealth({ state: 'committed', created_at: new Date(0) }, {}, 999999)).toEqual({ retry_after_ms: null });
    const health = writeHealth({ state: 'queued', created_at: new Date(0), blocked_reason: 'PRIVATE_UNKNOWN_MARKER' }, {}, 120000);
    expect(health.diagnostic?.reason).toBe('cause_unknown');
    expect(JSON.stringify(health)).not.toContain('PRIVATE_');
    expect(health.diagnostic).not.toHaveProperty('observed_at');
  });

  test('nested diagnostics are validated and explicitly redacted', () => {
    const health = writeHealth({ state: 'queued', created_at: new Date(0), blocked_reason: 'unexpected_file_bytes' }, { observed_at: '2026-01-01T00:00:00.000Z' }, 100);
    const value = { ...receipt('queued'), ...health };
    expect(isWriteReceipt(value)).toBe(true);
    expect(value.diagnostic?.next_action).toBe('inspect_owner');
    expect(pendingWriteHint(value)).toContain('inspect');
    expect(frozenVerbWriteError(value).suggestion).toBe(pendingWriteHint(value));
    expect(validateAgainstSchema(frozenVerbWriteError(value).toJSON(), ERROR_SCHEMA)).toEqual([]);
    for (const patch of [{ age_ms: -1 }, { age_ms: 1.5 }, { age_ms: NaN }, { age_ms: Infinity },
      { age_ms: '1' }, { assessment: 'dead' }, { reason: 'PRIVATE' }, { next_action: 'transfer' },
      { observed_at: 'yesterday' }, { observed_at: '2026-02-30T00:00:00.000Z' }]) {
      expect(isWriteReceipt({ ...value, diagnostic: { ...value.diagnostic, ...patch } })).toBe(false);
    }
    for (const diagnostic of [null, [], 'pending']) expect(isWriteReceipt({ ...value, diagnostic })).toBe(false);
    expect(isWriteReceipt({ ...receipt('committed'), diagnostic: value.diagnostic })).toBe(false);
    const extra = { ...value, diagnostic: { ...value.diagnostic!, path: 'PRIVATE_MARKER' } };
    expect(JSON.stringify(publicWriteReceipt(extra))).not.toContain('PRIVATE_MARKER');
  });
  test('accepted contention survives public serialization with actionable polling', () => {
    const row = { request_id: REQUEST_ID, state: 'queued', blocked_reason: 'database_contention',
      created_at: new Date(), updated_at: new Date() } as WriteRequest;
    expect(publicWriteReceipt(receiptFor(row))).toMatchObject({ retry_after_ms: 5000,
      diagnostic: { assessment: 'blocked', reason: 'database_contention', next_action: 'poll' } });
  });

  test('renewed aged requests request inspection without inventing owner failure', () => {
    const row = { request_id: REQUEST_ID, state: 'running', created_at: new Date(Date.now() - 130_000),
      updated_at: new Date() } as WriteRequest;
    expect(publicWriteReceipt(receiptFor(row))).toMatchObject({ retry_after_ms: 30000,
      diagnostic: { assessment: 'stalled', reason: 'cause_unknown', next_action: 'inspect_owner' } });
  });
  test.each([29999, 30000, 119999, 120000, 120001])('known contention remains blocked while its advice ages at %d', age => {
    expect(writeHealth({ state: 'queued', created_at: new Date(0), blocked_reason: 'database_contention' }, {}, age))
      .toMatchObject({ retry_after_ms: age >= 120000 ? 30000 : 5000,
        diagnostic: { assessment: 'blocked', reason: 'database_contention', next_action: age >= 120000 ? 'inspect_owner' : 'poll' } });
  });
  test('serialization excludes journal payload and execution details', () => {
    const internal = { ...receipt('recovering'), payload: 'private content', claim_token: 'private token', recovery_path: '/private/root' };
    const error = new OperationError('recovery_required', 'Publication is recovering.');
    error.writeRequest = internal;
    error.writeError = 'recovery_required';
    const body = JSON.parse(JSON.stringify(error));
    expect(body.write_request).toEqual(receipt('recovering'));
    expect(body.write_error).toBe('recovery_required');
    expect(JSON.stringify(body)).not.toContain('private');
  });

  test('non-write errors retain the existing wire shape', () => {
    expect(JSON.parse(JSON.stringify(new OperationError('invalid_params', 'Bad input.'))))
      .toEqual({ error: 'invalid_params', code: 'invalid_params', message: 'Bad input.' });
  });

  test('receipt parsing refuses invented completion states and unsafe polling intervals', () => {
    expect(isWriteReceipt(receipt('queued'))).toBe(true);
    expect(isWriteReceipt(receipt('committed'))).toBe(true);
    for (const patch of [{ state: 'done' }, { request_id: 'unknown' }, { retry_after_ms: -1 },
      { retry_after_ms: Infinity }, { retry_after_ms: 1.5 }, { retry_after_ms: undefined },
      { persistence: { mode: 'remote' } }, { outcome: [] }]) {
      expect(isWriteReceipt({ ...receipt('queued'), ...patch })).toBe(false);
    }
    expect(isWriteReceipt({ ...receipt('committed'), retry_after_ms: 1000 })).toBe(false);
  });

  test('public persistence details preserve mode without adding private fields', () => {
    const persisted = { ...receipt('committed'), revision: REQUEST_ID, compacted: true,
      outcome: { status: 'imported' }, persistence: { mode: 'filesystem' as const, file_written: true, git_state: 'pending', path: '/private' } };
    expect(publicWriteReceipt(persisted).persistence).toEqual({ mode: 'filesystem', file_written: true, git_state: 'pending' });
  });

  test('deferred receipt transport validation rejects malformed or terminal deferred metadata and strips private keys', () => {
    expect([...WORKTREE_REFRESH_STATES]).toEqual([...ACTIVE_REFRESH_STATES, 'completed', 'aborted']);
    const valid = { ...receipt('queued'), deferred: { refresh_id: 'r1', refresh_state: 'syncing' as const, refresh_released: false, refresh_resumed: true } };
    expect(isWriteDeferred(valid.deferred)).toBe(true);
    expect(isWriteReceipt(valid)).toBe(true);
    for (const deferred of [null, [], 'draining', { refresh_id: '' }, { refresh_id: 42 }, { refresh_state: 'PRIVATE_STATE' },
      { refresh_released: 'false' }, { refresh_resumed: 'yes' }, { pending_import: 1 }]) {
      expect(isWriteDeferred(deferred)).toBe(false);
      expect(isWriteReceipt({ ...receipt('queued'), deferred })).toBe(false);
      expect(publicWriteReceipt({ ...receipt('queued'), deferred: deferred as WriteReceipt['deferred'] }).deferred).toBeUndefined();
    }
    expect(isWriteReceipt({ ...receipt('committed'), deferred: { refresh_id: 'r1' } })).toBe(false);
    const leaked = { ...valid, deferred: { ...valid.deferred, holder: { hostname: 'PRIVATE_HOST', pid: 42 }, previous_holder: { pid: 99 } } };
    const clean = publicWriteReceipt(leaked);
    expect(clean.deferred).toEqual(valid.deferred);
    expect(JSON.stringify(clean)).not.toContain('PRIVATE_HOST');
    expect(JSON.stringify(clean)).not.toContain('previous_holder');
  });

  test.each([
    [0, 1000, 'poll'],
    [29_999, 1000, 'poll'],
    [30_000, 5000, 'poll'],
    [119_999, 5000, 'poll'],
    [120_000, 30_000, 'inspect_owner'],
  ] as const)('writeHealth unreleased refresh at age %d advises %d ms / %s', (age, retry, action) => {
    const unreleased = { refresh: { state: 'syncing' as const, released: false, resumed: false } };
    expect(writeHealth({ state: 'queued', created_at: new Date(0) }, unreleased, age))
      .toMatchObject({ retry_after_ms: retry, diagnostic: { assessment: 'blocked', reason: 'writer_busy', next_action: action } });
  });

  test('writeHealth refreshWait respects higher-priority blockers and ages out once released', () => {
    const unreleased = { refresh: { state: 'draining' as const, released: false, resumed: false } };
    expect(writeHealth({ state: 'queued', created_at: new Date(0) }, { ...unreleased, earlier_write: true }, 1000))
      .toMatchObject({ retry_after_ms: 5000, diagnostic: { assessment: 'blocked', reason: 'waiting_on_earlier_write', next_action: 'poll' } });
    expect(writeHealth({ state: 'queued', created_at: new Date(0) }, { ...unreleased, owner_unavailable: true }, 1000))
      .toMatchObject({ retry_after_ms: 30_000, diagnostic: { assessment: 'blocked', reason: 'owner_unavailable', next_action: 'inspect_owner' } });
    expect(writeHealth({ state: 'queued', created_at: new Date(0) }, { ...unreleased, owner: { worktree_id: 'wt-a', owner_host_id: 'host-a', live: false, foreign_file_holder: false, stale: true, last_active: '2026-01-01T00:00:00.000Z' } }, 1000))
      .toMatchObject({ retry_after_ms: 30_000, diagnostic: { assessment: 'blocked', reason: 'owner_unavailable', next_action: 'inspect_owner' } });
    expect(writeHealth({ state: 'queued', created_at: new Date(0), blocked_reason: 'database_contention' }, unreleased, 1000))
      .toMatchObject({ retry_after_ms: 5000, diagnostic: { assessment: 'blocked', reason: 'database_contention', next_action: 'poll' } });
    expect(writeHealth({ state: 'queued', created_at: new Date(0) }, { refresh: { state: 'completed', released: true, resumed: false } }, 120_000))
      .toMatchObject({ retry_after_ms: 30_000, diagnostic: { assessment: 'stalled', reason: 'cause_unknown', next_action: 'inspect_owner' } });
  });

  test('matchWriteHealthFacts scopes linked refreshes by worktree and tracks head across unreleased vs released deferred rows', () => {
    const rows = [
      { id: 'req-released', state: 'deferred', worktree_id: 'wt-a', source_incarnation: 'inc-a', sequence: '10', operation: 'put_page', deferred_refresh_id: 'ref-a1', deferred_import_from: null },
      { id: 'req-import', state: 'deferred', worktree_id: 'wt-a', source_incarnation: 'inc-a', sequence: '11', operation: 'put_page', deferred_refresh_id: 'ref-a1', deferred_import_from: 'deadbeef' },
      { id: 'req-active', state: 'deferred', worktree_id: 'wt-a', source_incarnation: 'inc-a', sequence: '12', operation: 'put_page', deferred_refresh_id: 'ref-a2', deferred_import_from: null },
      { id: 'req-cross', state: 'deferred', worktree_id: 'wt-a', source_incarnation: 'inc-a', sequence: '13', operation: 'put_page', deferred_refresh_id: 'ref-b1', deferred_import_from: null },
    ] as WriteRequest[];
    const facts: WriteHealthRow[] = [
      { root: 'wt-a', sequence: '5', started_sequence: null, started_unlaned: null, recovery_required: false, owner_unavailable: false, inspect_owner: false, refresh_id: 'ref-a1', refresh_state: 'completed', refresh_released: true, refresh_resumed: false },
      { root: 'wt-a', sequence: '5', started_sequence: null, started_unlaned: null, recovery_required: false, owner_unavailable: false, inspect_owner: false, refresh_id: 'ref-a2', refresh_state: 'draining', refresh_released: false, refresh_resumed: null },
      { root: 'wt-b', sequence: null, started_sequence: null, started_unlaned: null, recovery_required: false, owner_unavailable: false, inspect_owner: false, refresh_id: 'ref-b1', refresh_state: 'syncing', refresh_released: false, refresh_resumed: true },
    ];
    const out = matchWriteHealthFacts(rows, facts, new Map(), '2026-01-01T00:00:00.000Z');
    expect(out.get('req-released')).toMatchObject({ earlier_write: true, refresh: { state: 'completed', released: true, resumed: false } });
    expect(out.get('req-import')).toMatchObject({ earlier_write: false, refresh: { state: 'completed', released: true, resumed: false } });
    expect(out.get('req-active')).toMatchObject({ earlier_write: false, refresh: { state: 'draining', released: false, resumed: false } });
    expect(out.get('req-cross')?.refresh).toBeUndefined();

    // Unreleased refresh ignores an earlier running foreground claim so diagnostics stay on writer_busy instead of flickering.
    const drainingFacts: WriteHealthRow[] = [
      { root: 'wt-a', sequence: '5', started_sequence: '5', started_unlaned: '5', recovery_required: false, owner_unavailable: false, inspect_owner: false, refresh_id: 'ref-a2', refresh_state: 'draining', refresh_released: false, refresh_resumed: false },
    ];
    const drainingOut = matchWriteHealthFacts([rows[2]!], drainingFacts, new Map(), '2026-01-01T00:00:00.000Z');
    expect(drainingOut.get('req-active')?.earlier_write).toBe(false);
    expect(writeHealth({ state: 'queued', created_at: new Date(0) }, drainingOut.get('req-active'), 1000))
      .toMatchObject({ retry_after_ms: 1000, diagnostic: { assessment: 'blocked', reason: 'writer_busy', next_action: 'poll' } });
  });
});

describe('frozen memory write errors', () => {
  test.each(['queued', 'running', 'recovering'] as const)('%s can never report a frozen write success', (state) => {
    const pending = receipt(state);
    expect(() => committedVerbOutcome(pending)).toThrow(OperationError);
    const body = frozenVerbWriteError(pending).toJSON();
    expect(body.error).toBe('unavailable');
    expect(body.protocol_version).toBe(1);
    expect(body.suggestion).toContain(REQUEST_ID);
    expect(body.write_request).toEqual(pending);
    expect(validateAgainstSchema(body, ERROR_SCHEMA)).toEqual([]);
    expect(validateAgainstSchema(body, RESPONSE_SCHEMAS.remember).length).toBeGreaterThan(0);
    expect(validateAgainstSchema(body, RESPONSE_SCHEMAS.forget).length).toBeGreaterThan(0);
  });

  test('committed receipts preserve the original frozen result', () => {
    const outcome = { id: '17', expired: true, reason: 'user correction', protocol_version: 1 };
    expect(committedVerbOutcome({ ...receipt('committed'), outcome })).toBe(outcome);
    expect(() => committedVerbOutcome(receipt('committed'))).toThrow('no result');
  });

  test.each([
    ['conflict', 'revision_conflict', 'invalid_params'],
    ['failed', 'idempotency_conflict', 'invalid_params'],
    ['failed', 'source_changed', 'scope_denied'],
    ['cancelled', 'cancelled', 'unavailable'],
    ['failed', 'storage_error', 'unavailable'],
  ] as const)('%s/%s uses the frozen %s code', (state, reason, code) => {
    const body = frozenVerbWriteError(receipt(state), reason).toJSON();
    expect(body.error).toBe(code);
    expect(body.write_error).toBe(reason);
    expect(body.write_request?.retry_after_ms).toBeNull();
    expect(body.suggestion).not.toContain('after 1000');
    expect(validateAgainstSchema(body, ERROR_SCHEMA)).toEqual([]);
  });
});
