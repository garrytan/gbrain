import { describe, expect, test } from 'bun:test';
import { classifyMcpWriteResult, waitForPendingRecoveryWork, type PendingRecoverySnapshot } from './helpers/convergence-brain.ts';

const RID = '30000000-0000-4000-8000-000000000001';
const OTHER_RID = '30000000-0000-4000-8000-000000000002';

describe('busy-agent MCP write result classification (GST-6514 mode m)', () => {
  test('immediate non-pending success classifies as committed', () => {
    expect(classifyMcpWriteResult({ isError: false, body: { slug: 'ops/daily-board', revision: 'rev-2' } }, RID))
      .toEqual({ kind: 'committed' });
  });

  test('refresh-deferred pending response (isError: false) classifies as pending for the matching request_id', () => {
    expect(classifyMcpWriteResult({
      isError: false,
      body: { status: 'pending', request_id: RID, receipt: { request_id: RID, state: 'queued', retry_after_ms: 1000, deferred: { refresh_id: 'r1' } } },
    }, RID)).toEqual({ kind: 'pending', requestId: RID });
  });

  test('standard admitted write_pending (isError: true with non-terminal write_request) classifies as pending, never as a refusal', () => {
    for (const state of ['queued', 'running', 'recovering'] as const) {
      expect(classifyMcpWriteResult({
        isError: true,
        body: { error: 'write_pending', code: 'write_pending', write_request: { request_id: RID, state, retry_after_ms: 1000 } },
      }, RID)).toEqual({ kind: 'pending', requestId: RID });
    }
    // Frozen verb shape: error=unavailable + write_error=write_pending + non-terminal receipt.
    expect(classifyMcpWriteResult({
      isError: true,
      body: { error: 'unavailable', write_error: 'write_pending', write_request: { request_id: RID, state: 'queued', retry_after_ms: 1000 } },
    }, RID)).toEqual({ kind: 'pending', requestId: RID });
  });

  test('pre-admission write_pending (no receipt), terminal receipt, or mismatched request_id stays a refusal', () => {
    expect(classifyMcpWriteResult({
      isError: true,
      body: { error: 'write_pending', code: 'write_pending', message: 'busy before admission' },
    }, RID)).toEqual({ kind: 'refused', code: 'write_pending' });

    expect(classifyMcpWriteResult({
      isError: true,
      body: { error: 'write_pending', code: 'write_pending', write_request: { request_id: RID, state: 'failed', retry_after_ms: null } },
    }, RID)).toEqual({ kind: 'refused', code: 'write_pending' });

    expect(classifyMcpWriteResult({
      isError: true,
      body: { error: 'write_pending', code: 'write_pending', write_request: { request_id: OTHER_RID, state: 'queued', retry_after_ms: 1000 } },
    }, RID)).toEqual({ kind: 'refused', code: 'write_pending' });

    expect(classifyMcpWriteResult({
      isError: false,
      body: { status: 'pending', request_id: OTHER_RID, receipt: { request_id: OTHER_RID, state: 'queued', retry_after_ms: 1000 } },
    }, RID)).toEqual({ kind: 'refused', code: 'write_pending_unmatched' });
  });

  test('real refusals preserve their refusal code', () => {
    expect(classifyMcpWriteResult({ isError: true, body: { code: 'revision_conflict', error: 'revision_conflict' } }, RID))
      .toEqual({ kind: 'refused', code: 'revision_conflict' });
    expect(classifyMcpWriteResult({ isError: true, body: { error: 'source_changed' } }, RID))
      .toEqual({ kind: 'refused', code: 'source_changed' });
    expect(classifyMcpWriteResult({ isError: true, body: { code: 'storage_error', error: 'storage_error' } }, RID))
      .toEqual({ kind: 'refused', code: 'storage_error' });
  });
});

describe('convergence recovery open-request and git-effect settling (GST-6514 mode h)', () => {
  test('waits across an open request publishing into a git effect before returning (no TOCTOU window)', async () => {
    const snapshots: PendingRecoverySnapshot[] = [
      { openRequests: 1, gitEffects: 0 },
      { openRequests: 0, gitEffects: 7 },
      { openRequests: 0, gitEffects: 3 },
      { openRequests: 0, gitEffects: 0 },
    ];
    let reads = 0;
    await waitForPendingRecoveryWork(async () => snapshots[Math.min(reads++, snapshots.length - 1)]!, { timeoutMs: 2_000, pollMs: 5 });
    expect(reads).toBe(4);
  });

  test('fails loudly when open requests or pending git effects never settle within timeout (no silent relaxation)', async () => {
    await expect(waitForPendingRecoveryWork(async () => ({ openRequests: 1, gitEffects: 0 }), { timeoutMs: 40, pollMs: 5 }))
      .rejects.toThrow('in-flight persistence requests and git effects to settle');
    await expect(waitForPendingRecoveryWork(async () => ({ openRequests: 0, gitEffects: 2 }), { timeoutMs: 40, pollMs: 5 }))
      .rejects.toThrow('in-flight persistence requests and git effects to settle');
  });
});
