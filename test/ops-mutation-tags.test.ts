/**
 * Agent operator contract v1 (A2) + GST-4935: every op declares `mutating`,
 * `idempotent`, and `destructive`. MCP annotations (`readOnlyHint`,
 * `destructiveHint`, `idempotentHint`), `--tools-json` and the safe-recovery
 * rule (`retryable` only for idempotent writes) all read these tags, so an
 * untagged op would silently fall back to "unknown effect".
 */
import { describe, expect, test } from 'bun:test';
import { operations } from '../src/core/operations.ts';
import { isPersistenceIpcMutation } from '../src/core/persistence/ipc.ts';
import { OP_DESTRUCTIVE } from '../src/core/ops/destructive.ts';

describe('op mutation tags', () => {
  test('every op sets mutating, idempotent, and destructive as booleans', () => {
    const missing = operations.filter(
      op => typeof op.mutating !== 'boolean' || typeof op.idempotent !== 'boolean' || typeof op.destructive !== 'boolean',
    ).map(op => op.name);
    expect(missing).toEqual([]);
  });

  test('a non-mutating op is idempotent and non-destructive by definition', () => {
    expect(operations.filter(op => op.mutating === false && op.idempotent !== true).map(op => op.name)).toEqual([]);
    expect(operations.filter(op => op.mutating === false && op.destructive !== false).map(op => op.name)).toEqual([]);
  });

  test('journaled persistence mutations are mutating and idempotent (same request_id, same effect)', () => {
    const wrong = operations.filter(op => isPersistenceIpcMutation(op.name) && 'request_id' in op.params && !(op.mutating && op.idempotent));
    expect(wrong.map(op => op.name)).toEqual([]);
  });

  test('OP_DESTRUCTIVE has no stale or non-mutating entries', () => {
    const mutatingNames = new Set(operations.filter(op => op.mutating === true).map(op => op.name));
    const stale = Object.keys(OP_DESTRUCTIVE).filter(name => !mutatingNames.has(name));
    expect(stale).toEqual([]);
  });

  test('ops that enqueue or spend are not idempotent', () => {
    for (const name of ['submit_job', 'submit_agent', 'think', 'sync_brain', 'migrate_embeddings']) {
      const op = operations.find(o => o.name === name)!;
      expect({ name, mutating: op.mutating, idempotent: op.idempotent }).toEqual({ name, mutating: true, idempotent: false });
    }
  });
});
