/**
 * GST-5715 Part 1D + Appendix A §4.4: cross-transport error contract, not_admitted/retryable wire fidelity,
 * remember replay prose truth (Loop 3 #9), terminal-classify origin routing, exit codes, and CLI --pages 64 KiB cap.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { OperationError, markNotAdmitted, opError, provesNotAdmitted } from '../src/core/ops/contract.ts';
import { RemoteMcpError } from '../src/core/remote-mcp-error.ts';
import { extractToolErrorDetail } from '../src/core/mcp-client.ts';
import { cliRenderContext, toAgentError } from '../src/core/agent-output.ts';
import { restoreRecoveryContract } from '../src/core/persistence/ipc.ts';
import { uncommittedWaitRefusal } from '../src/core/persistence/uncommitted-precheck.ts';
import { frozenVerbWriteError, PENDING_IMPORT_MESSAGE, runMemoryWrite, writeFailureDiagnostic } from '../src/core/persistence/verb-errors.ts';
import { pendingImportRefusal } from '../src/core/persistence/pending-import.ts';
import { classifyTerminal, faultOperation } from '../src/core/persistence/terminal-classify.ts';
import { replayWhilePending, retryableNotAdmittedDelayMs, writeErrorExitCode } from '../src/core/persistence/write-wait.ts';
import { CLI_PUT_PAGES_ARG_MAX_BYTES, opFlagValue } from '../src/cli/op-param-values.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { WriteReceipt } from '../src/core/persistence/types.ts';

function fakeReceipt(over: Partial<WriteReceipt> = {}): WriteReceipt {
  return {
    request_id: randomUUID(),
    operation: 'remember',
    source_id: 'default',
    slug: 'people/alice-example',
    state: 'conflict',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    error_code: 'source_changed',
    error_message: PENDING_IMPORT_MESSAGE,
    ...over,
  } as WriteReceipt;
}

describe('GST-5715 error contract v1 across CLI, IPC, and remote MCP', () => {
  test('uncommittedWaitRefusal carries not_admitted: true, retryable: true, retry_after_ms, and fix.next: wait', () => {
    const reqId = randomUUID();
    const err = uncommittedWaitRefusal({ sourceId: 'default', slug: 'people/alice-example', requestId: reqId, delayMs: 5000, remote: false });
    expect(provesNotAdmitted(err)).toBe(true);
    expect(err.retryable).toBe(true);
    expect(err.reason).toBe('uncommitted_local_edit');
    expect(err.detail).toBe('retry_after_ms=5000');

    const json = err.toJSON() as Record<string, unknown>;
    expect(json.not_admitted).toBe(true);
    expect(json.retryable).toBe(true);
    expect(json.reason).toBe('uncommitted_local_edit');
    expect(json.detail).toBe('retry_after_ms=5000');
    expect(json.request_id).toBe(reqId);

    // Mutating non-idempotent context still keeps retryable: true when not_admitted: true.
    const env = toAgentError(err, { transport: 'cli', op: 'remember', mutating: true, idempotent: false, render: cliRenderContext() });
    expect(env.code).toBe('source_changed');
    expect(env.reason).toBe('uncommitted_local_edit');
    expect(env.retryable).toBe(true);
    expect(env.not_admitted).toBe(true);
    expect(env.fix?.next).toBe('wait');

    // CLI exit code is 1 (never 10 = write_pending).
    expect(writeErrorExitCode(err, false)).toBe(1);
    expect(writeErrorExitCode(err, true)).toBe(1);
  });

  test('RemoteMcpError preserves not_admitted and retryable across HTTP/MCP thin client even on mutating non-idempotent ops', () => {
    const reqId = randomUUID();
    const waitErr = uncommittedWaitRefusal({ sourceId: 'default', slug: 'people/alice-example', requestId: reqId, delayMs: 5000, remote: true });
    const serverEnv = toAgentError(waitErr, { transport: 'http', op: 'remember', mutating: true, idempotent: false, render: cliRenderContext() });
    const detail = extractToolErrorDetail(JSON.stringify(serverEnv));
    expect(detail.retryable).toBe(true);
    expect(detail.not_admitted).toBe(true);
    expect(detail.reason).toBe('uncommitted_local_edit');
    expect(detail.server_detail).toBe('retry_after_ms=5000');

    const remoteErr = new RemoteMcpError('tool_error', serverEnv.message, { ...detail, mcp_url: 'https://example.invalid/mcp' });
    const remoteJson = remoteErr.toJSON() as Record<string, unknown>;
    expect(remoteJson.not_admitted).toBe(true);
    expect(remoteJson.retryable).toBe(true);
    expect(retryableNotAdmittedDelayMs(remoteErr)).toBe(5000);

    // Line 900 guard in agent-output.ts must preserve retryable: true when parts.not_admitted === true.
    const clientEnv = toAgentError(remoteErr, { transport: 'cli', op: 'remember', mutating: true, idempotent: false, render: cliRenderContext() });
    expect(clientEnv.retryable).toBe(true);
    expect(clientEnv.not_admitted).toBe(true);
    expect(writeErrorExitCode(remoteErr, false)).toBe(1);

    // Terminal refusal WITHOUT not_admitted stays retryable: false on mutating non-idempotent op.
    const termErr = opError('source_changed', 'The canonical file has an uncommitted local edit.', 'Retry with a new request_id.', { reason: 'uncommitted_local_edit', detail: 'file_database_drift' });
    const termEnv = toAgentError(termErr, { transport: 'cli', op: 'remember', mutating: true, idempotent: false, render: cliRenderContext() });
    expect(termEnv.retryable).toBe(false);
    expect(termEnv.not_admitted).toBeUndefined();
    expect(retryableNotAdmittedDelayMs(termErr)).toBeNull();
  });

  test('IPC restoreRecoveryContract restores markNotAdmitted, retryable, detail, and wait fix', () => {
    const reqId = randomUUID();
    const src = uncommittedWaitRefusal({ sourceId: 'default', slug: 'people/alice-example', requestId: reqId, delayMs: 10000, remote: false });
    const wire = src.toJSON() as Record<string, unknown>;
    const rebuilt = new OperationError(String(wire.error), String(wire.message), String(wire.suggestion));
    rebuilt.reason = String(wire.reason);
    restoreRecoveryContract(rebuilt, wire);

    expect(provesNotAdmitted(rebuilt)).toBe(true);
    expect(rebuilt.retryable).toBe(true);
    expect(rebuilt.detail).toBe('retry_after_ms=10000');
    expect(rebuilt.fix).toBeDefined();
    expect(retryableNotAdmittedDelayMs(rebuilt)).toBe(10000);
  });

  test('runMemoryWrite preserves pre-admission uncommitted_local_edit wait and keeps terminal refusal non-retryable', async () => {
    const reqId = randomUUID();
    let caught: OperationError | null = null;
    try {
      await runMemoryWrite(async () => {
        throw uncommittedWaitRefusal({ sourceId: 'default', slug: 'people/alice-example', requestId: reqId, delayMs: 5000, remote: false });
      });
    } catch (e) { caught = e as OperationError; }
    expect(caught).toBeInstanceOf(OperationError);
    expect(caught!.code).toBe('unavailable');
    expect(caught!.canonical).toBe('source_changed');
    expect(caught!.reason).toBe('uncommitted_local_edit');
    expect(caught!.retryable).toBe(true);
    expect(provesNotAdmitted(caught!)).toBe(true);
    expect(caught!.detail).toBe('retry_after_ms=5000');
    expect(caught!.requestId).toBe(reqId);

    // Terminal uncommitted_local_edit stays non-retryable.
    let termCaught: OperationError | null = null;
    try {
      await runMemoryWrite(async () => {
        const e = opError('source_changed', 'The canonical file has an uncommitted local edit.', 'Commit or reconcile.', { reason: 'uncommitted_local_edit', detail: 'file_database_drift' });
        e.writeRequest = fakeReceipt();
        throw e;
      });
    } catch (e) { termCaught = e as OperationError; }
    expect(termCaught).toBeInstanceOf(OperationError);
    expect(termCaught!.reason).toBe('uncommitted_local_edit');
    expect(termCaught!.retryable).toBe(false);
    expect(provesNotAdmitted(termCaught!)).toBe(false);
  });

  test('Loop 3 #9: pending_import remember prose matches authoritative replay eligibility and never appends contradictory new-ID trailer on retained replay', () => {
    const pinnedReceipt = fakeReceipt({ target: { slug: 'people/alice-example', entity_slug: 'people/alice-example' } });
    const pinnedErr = frozenVerbWriteError(pinnedReceipt, 'source_changed', PENDING_IMPORT_MESSAGE);
    expect(pinnedErr.suggestion).toContain('replayed once');
    expect(pinnedErr.suggestion).not.toContain('Submit any corrected write with a new request_id');

    const unpinnedReceipt = fakeReceipt({ target: { slug: 'memory/unattributed', entity_slug: null } });
    const unpinnedErr = frozenVerbWriteError(unpinnedReceipt, 'source_changed', PENDING_IMPORT_MESSAGE);
    expect(unpinnedErr.suggestion).toContain('not eligible for automatic sync replay');
    expect(unpinnedErr.suggestion).toContain('new request_id');

    // pendingImportRefusal honors replayable: false for unpinned remember.
    const directUnpinned = pendingImportRefusal({ source_id: 'default', slug: 'memory/unattributed', operation: 'remember' }, false, 'abc123', undefined, { replayable: false });
    expect(directUnpinned.suggestion).toContain('not eligible for automatic sync replay');
    expect(directUnpinned.suggestion).toContain('new request_id');

    const directPinned = pendingImportRefusal({ source_id: 'default', slug: 'people/alice-example', operation: 'remember' }, false, 'abc123', undefined, { replayable: true });
    expect(directPinned.suggestion).toContain('first sync that imports the file makes one replay attempt');
  });

  test('replayWhilePending retries pre-admission not_admitted waits (OperationError & RemoteMcpError) and stops on terminal refusals', async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const reqId = randomUUID();
    const result = await replayWhilePending(async () => {
      attempts++;
      if (attempts === 1) throw uncommittedWaitRefusal({ sourceId: 'default', slug: 'people/alice-example', requestId: reqId, delayMs: 500, remote: false });
      if (attempts === 2) {
        throw new RemoteMcpError('tool_error', 'wait', { code: 'source_changed', reason: 'uncommitted_local_edit', server_detail: 'retry_after_ms=600', retryable: true, not_admitted: true });
      }
      return { ok: true, attempts };
    }, 5_000, async ms => { sleeps.push(ms); });

    expect(result).toEqual({ ok: true, attempts: 3 });
    expect(sleeps).toEqual([500, 600]);

    // Never retries terminal non-retryable refusal.
    let termAttempts = 0;
    await expect(replayWhilePending(async () => {
      termAttempts++;
      throw opError('source_changed', 'The canonical file has an uncommitted local edit.', 'Reconcile.', { reason: 'uncommitted_local_edit', retryable: false });
    }, 5_000, async () => {})).rejects.toThrow();
    expect(termAttempts).toBe(1);

    // Never catches unrelated not_admitted retryable errors (e.g. worktree_refreshing / identityUnavailable).
    const refreshErr = markNotAdmitted(opError('unavailable', 'Source is refreshing.', 'Retry after refresh.', {
      reason: 'refresh_in_progress', detail: 'retry_after_ms=150000', retryable: true,
    }));
    expect(retryableNotAdmittedDelayMs(refreshErr)).toBeNull();
    const refreshSleeps: number[] = [];
    let refreshAttempts = 0;
    await expect(replayWhilePending(async () => {
      refreshAttempts++;
      throw refreshErr;
    }, 30_000, async ms => { refreshSleeps.push(ms); })).rejects.toThrow();
    expect(refreshAttempts).toBe(1);
    expect(refreshSleeps).toEqual([]);

    // Throws immediately with zero sleep when retry_after_ms exceeds remaining wait budget.
    const overBudgetSleeps: number[] = [];
    let overBudgetAttempts = 0;
    await expect(replayWhilePending(async () => {
      overBudgetAttempts++;
      throw uncommittedWaitRefusal({ sourceId: 'default', slug: 'people/alice-example', requestId: reqId, delayMs: 15_000, remote: false });
    }, 5_000, async ms => { overBudgetSleeps.push(ms); })).rejects.toThrow();
    expect(overBudgetAttempts).toBe(1);
    expect(overBudgetSleeps).toEqual([]);
  });

  test('terminal-classify routes compacted origin receipts without diagnosis_required fallback and maps fast_import_head', () => {
    const base = {
      request_id: randomUUID(), source_id: 'default', slug: 'people/alice-example', operation: 'remember',
      state: 'conflict' as const, error_code: 'source_changed', recovery: null, blocked_reason: null, compacted: true, error_message: null,
    };

    const unc = classifyTerminal({ ...base, error_detail: { origin: 'uncommitted_local_edit', reason: 'uncommitted_local_edit' } });
    expect(unc?.category).toBe('file_conflict');
    expect(unc?.origin).toBe('uncommitted_local_edit');
    expect(unc?.safe_actions).toEqual(['retry']);

    const pend = classifyTerminal({ ...base, error_detail: { origin: 'pending_import' } });
    expect(pend?.category).toBe('sync_fault');
    expect(pend?.origin).toBe('pending_import');
    expect(pend?.safe_actions).toEqual(['retry']);

    const held = classifyTerminal({ ...base, error_detail: { origin: 'sync_held' } });
    expect(held?.category).toBe('file_conflict');
    expect(held?.origin).toBe('sync_held');
    expect(held?.needs_human).toBe(true);

    const drift = classifyTerminal({ ...base, error_detail: { origin: 'file_database_drift' } });
    expect(drift?.category).toBe('file_conflict');
    expect(drift?.origin).toBe('file_database_drift');

    expect(faultOperation('fast_import_head', null)).toBe('managed_fast_import_head');
    expect(writeFailureDiagnostic('source_changed', 'The canonical file has an uncommitted local edit.').reason).toBe('uncommitted_local_edit');
  });

  test('CLI --pages cap rejects payloads > 64 KiB with request_too_large while allowing <= 64 KiB', () => {
    const op = operationsByName.put_pages!;
    const okPayload = JSON.stringify([{ slug: 'people/alice-example', content: '# Alice\n' }]);
    expect(opFlagValue(op, 'pages', op.params.pages, okPayload, undefined)).toBe(okPayload);

    const hugePayload = 'x'.repeat(CLI_PUT_PAGES_ARG_MAX_BYTES + 1);
    let err: OperationError | null = null;
    try { opFlagValue(op, 'pages', op.params.pages, hugePayload, undefined); } catch (e) { err = e as OperationError; }
    expect(err).toBeInstanceOf(OperationError);
    expect(err!.code).toBe('request_too_large');
  });
});
