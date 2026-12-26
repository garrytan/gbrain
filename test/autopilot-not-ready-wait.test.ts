/**
 * The autopilot daemon's wait while its worker is not ready. A configuration
 * block is terminal until restart, so the loop must not spin at 250 ms writing
 * the lock mtime and heartbeat file forever; a retry backoff has a known
 * retry_at; only a genuine startup keeps the short poll.
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { notReadyPollMs, type OwnerProcessingStatus } from '../src/core/minions/processing-state.ts';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');

function snap(over: Partial<OwnerProcessingStatus>): OwnerProcessingStatus {
  return {
    processing_ready: false, processing_state: 'starting', processing_stage: 'startup_readiness', retry_at: null,
    reason_code: null, blocked_since: null, owner_pid: 1, runtime_id: 'r', worker_pid: null, worker_identity: null, child_identity: null,
    ...over,
  };
}

describe('notReadyPollMs', () => {
  test('configuration_blocked waits 5s, not 250ms', () => {
    expect(notReadyPollMs(snap({ processing_state: 'configuration_blocked', processing_stage: 'configuration_blocked' }), NOW)).toBe(5000);
  });

  test('retry_backoff waits until retry_at when it is within 5s', () => {
    expect(notReadyPollMs(snap({ processing_stage: 'retry_backoff', retry_at: new Date(NOW + 3000).toISOString() }), NOW)).toBe(3000);
  });

  test('retry_backoff further out is capped at 5s', () => {
    expect(notReadyPollMs(snap({ processing_stage: 'retry_backoff', retry_at: new Date(NOW + 40_000).toISOString() }), NOW)).toBe(5000);
  });

  test('a retry_at already past, or one under 250ms away, keeps the 250ms floor', () => {
    expect(notReadyPollMs(snap({ processing_stage: 'retry_backoff', retry_at: new Date(NOW - 1000).toISOString() }), NOW)).toBe(250);
    expect(notReadyPollMs(snap({ processing_stage: 'retry_backoff', retry_at: new Date(NOW + 100).toISOString() }), NOW)).toBe(250);
  });

  test('a startup in progress keeps the 250ms poll so readiness is seen quickly', () => {
    expect(notReadyPollMs(snap({}), NOW)).toBe(250);
    expect(notReadyPollMs(snap({ processing_stage: 'child_readiness' }), NOW)).toBe(250);
  });

  test('an unparseable retry_at falls back to 250ms', () => {
    expect(notReadyPollMs(snap({ processing_stage: 'retry_backoff', retry_at: 'not-a-date' }), NOW)).toBe(250);
  });

  test('the daemon loop waits through notReadyPollMs, not a fixed 250ms', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'commands', 'autopilot-daemon.ts'), 'utf8');
    const i = src.indexOf('!processingState.snapshot.processing_ready');
    expect(i).toBeGreaterThan(0);
    const branch = src.slice(i, i + 300);
    expect(branch).toContain('notReadyPollMs(');
    expect(branch).not.toMatch(/setTimeout\(r, 250\)/);
  });
});
