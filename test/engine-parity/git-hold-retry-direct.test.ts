import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('engine parity: git sync hold retry checkpoint', () => {
  parityTest('requestGitHoldRetry persists a deduplicated byte-ordered union and isolates source incarnations', {
    methods: ['requestGitHoldRetry', 'readOpCheckpointRecord', 'readSourceMembership'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'retry-other');
    const source = await engine.readSourceMembership('default');
    const otherSource = await engine.readSourceMembership('retry-other');
    expect(source).not.toBeNull();
    expect(otherSource).not.toBeNull();
    const incarnation = source!.incarnation;
    const otherIncarnation = otherSource!.incarnation;
    const op = 'sync-hold-retry';
    const fingerprint = `default:${incarnation}`;
    const staleFingerprint = `default:${incarnation}-previous`;
    const otherFingerprint = `retry-other:${otherIncarnation}`;
    const firstAt = '2026-01-01T00:00:00.000Z';
    const mergedAt = '2026-01-02T00:00:00.000Z';
    const finalAt = '2026-01-03T00:00:00.000Z';

    const absent = await engine.readOpCheckpointRecord(op, fingerprint);
    expect(absent).toBeNull();
    await engine.requestGitHoldRetry('default', incarnation, ['b.md', 'B.md', 'b.md', 'a/z.md'], firstAt);
    const first = await engine.readOpCheckpointRecord(op, fingerprint);
    const firstKeys = [{ version: 1, source_id: 'default', incarnation,
      paths: ['B.md', 'a/z.md', 'b.md'], requested_at: firstAt }];
    expect(first?.completed_keys).toEqual(firstKeys);
    expect(first?.fresh).toBeNull();
    expect(first?.updated_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    await engine.requestGitHoldRetry('default', incarnation, ['a.md', 'b.md', 'Z.md'], mergedAt);
    const merged = await engine.readOpCheckpointRecord(op, fingerprint);
    const mergedKeys = [{ version: 1, source_id: 'default', incarnation,
      paths: ['B.md', 'Z.md', 'a.md', 'a/z.md', 'b.md'], requested_at: mergedAt }];
    expect(merged?.completed_keys).toEqual(mergedKeys);
    // A different source and an old incarnation get independent requests, not entries in this union.
    await engine.requestGitHoldRetry('retry-other', otherIncarnation, ['other.md'], mergedAt);
    await engine.requestGitHoldRetry('default', `${incarnation}-previous`, ['stale.md'], mergedAt);
    const other = await engine.readOpCheckpointRecord(op, otherFingerprint);
    const stale = await engine.readOpCheckpointRecord(op, staleFingerprint);
    expect(other?.completed_keys).toEqual([{ version: 1, source_id: 'retry-other', incarnation: otherIncarnation,
      paths: ['other.md'], requested_at: mergedAt }]);
    expect(stale?.completed_keys).toEqual([{ version: 1, source_id: 'default', incarnation: `${incarnation}-previous`,
      paths: ['stale.md'], requested_at: mergedAt }]);
    expect((await engine.readOpCheckpointRecord(op, fingerprint))?.completed_keys).toEqual(mergedKeys);
    expect(await engine.readOpCheckpointRecord('another-op', fingerprint)).toBeNull();

    // An empty retry request must retain prior paths while replacing the caller-supplied request stamp.
    await engine.requestGitHoldRetry('default', incarnation, [], finalAt);
    const retained = await engine.readOpCheckpointRecord(op, fingerprint);
    expect(retained?.completed_keys).toEqual([{ ...mergedKeys[0], requested_at: finalAt }]);
    expect((await engine.readOpCheckpointRecord(op, otherFingerprint))?.completed_keys).toEqual(other?.completed_keys);
    // Incarnations and database-clock stamps are generated; the semantic results remain equal across arms.
    return { absent,
      first: JSON.stringify(first?.completed_keys).replaceAll(incarnation, '<default-incarnation>'),
      merged: JSON.stringify(merged?.completed_keys).replaceAll(incarnation, '<default-incarnation>'),
      retained: JSON.stringify(retained?.completed_keys).replaceAll(incarnation, '<default-incarnation>'),
      other: JSON.stringify(other?.completed_keys).replaceAll(otherIncarnation, '<other-incarnation>'),
      stale: JSON.stringify(stale?.completed_keys).replaceAll(incarnation, '<default-incarnation>') };
  });
});
