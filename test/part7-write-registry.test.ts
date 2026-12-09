/**
 * Part 7.2's six typed maintenance/locking members (src/shadow/write-map.ts): keep their production unmapped
 * registry entries and their report families, without promoting any write into the comparison pilot.
 * Protects: every member's capability_missing count stays separately visible after the unnamed-family cap fills.
 * Regression: a missing registry entry folds that member into `other`, even though its sampler still runs.
 * Existing coverage enumerates the whole engine (including held prerequisite omissions), but does not saturate the
 * real persisted tally for these six members. No database/addon: a recording primary runs through the real wrapper
 * and sampler; WriteTally saves and reloads real files. Membership, reservation and saturation fail independently.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { ensureEpoch } from '../src/shadow/evidence-epoch.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { createWriteSampler } from '../src/shadow/write-capture.ts';
import { memberKind, UNMAPPED_WRITE_MEMBERS } from '../src/shadow/write-map.ts';
import { PILOT_WRITES, reservedWriteFamily, WriteTally, writeTallyPath } from '../src/shadow/write-compare.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';

const MEMBERS = [
  'restoreRedactedFactTexts', 'lockFactRows', 'expireFactWithNote', 'expirePageFactsBySource',
  'pruneHoldingPageVersions', 'pruneInlineVersionsById',
] as const;

describe('part 7 typed maintenance members retain their unmapped report families', () => {
  test.each(MEMBERS)('%s has its production registry membership', (member) => {
    expect(UNMAPPED_WRITE_MEMBERS.has(member)).toBe(true);
    expect(memberKind(member)).toBe('unmapped');
    expect(PILOT_WRITES.has(member)).toBe(false);
  });

  test.each(MEMBERS)('%s independently reserves its report family', (member) => {
    expect(reservedWriteFamily(`unmapped:${member}`)).toBe(true);
  });

  test.each(MEMBERS)('%s keeps its exact durable count after real family saturation', async (member) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-part7-write-registry-'));
    try {
      const epoch = ensureEpoch(dir, {
        seed_id: 'registry-fixture', rust_addon_sha256: 'fixture', comparator_version: 1,
        adapter_version: 'fixture', capability_set_hash: null, readiness_policy_hash: 'fixture',
      }).epoch_id;
      // Explicit save batches exercise the real persisted cap, without a flushed rename per filler entry.
      const queued: Array<() => void> = [];
      const open = () => new WriteTally(dir, () => epoch, () => true, process.pid, '', Date.now,
        (save) => { queued.push(save); });
      const flush = (tally: WriteTally) => {
        while (queued.length) queued.shift()!();
        expect(tally.save()).toBe(true);
      };
      let tally = open();
      for (let i = 0; i < 128; i++) tally.note('capability_missing', `scratch_family_${i}`, 1);
      tally.note('capability_missing', 'scratch_overflow', 1);
      flush(tally);
      const saturated = JSON.parse(readFileSync(writeTallyPath(dir), 'utf8'));
      expect(saturated.capability_missing).toBe(129);
      expect(saturated.capability_missing_by_family.scratch_family_127).toBe(1);
      expect(saturated.capability_missing_by_family.scratch_overflow).toBeUndefined();
      expect(saturated.capability_missing_by_family.other).toBe(1);
      expect(Object.keys(saturated.capability_missing_by_family)).toHaveLength(129);

      const lines: Array<{ t: string; op: string; outcome: 'capability_missing'; family: string }> = [];
      let ran = 0;
      const primary = {
        kind: 'postgres', connectedDatabaseUrl: 'postgresql://fixture@127.0.0.1:1/fixture',
        registerBeforeDisconnect: () => () => {},
        [member]: async () => { ran++; return 'primary-result'; },
      };
      const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line) => {
        const event = JSON.parse(line);
        lines.push(event);
        tally.note(event.outcome, event.family, 1);
        return true;
      } });
      const wrapped = wrapShadowEngine(primary as unknown as BrainEngine, {
        counters: newMirrorCounters(), offer: () => {}, active: () => true,
      }, { sampleRate: 0, writes: sampler });
      const call = () => (wrapped as unknown as Record<string, () => Promise<string>>)[member]!();
      expect(await call()).toBe('primary-result');
      flush(tally);
      // A new writer must preserve both saturation and named counts loaded from the first writer's file.
      tally = open();
      expect(await call()).toBe('primary-result');
      expect(await call()).toBe('primary-result');
      flush(tally);
      expect(ran).toBe(3);
      expect(lines).toEqual(Array.from({ length: 3 }, () => ({
        t: 'write', op: member, outcome: 'capability_missing', family: `unmapped:${member}`,
      })));
      const saved = JSON.parse(readFileSync(writeTallyPath(dir), 'utf8'));
      expect(saved.capability_missing_by_family[`unmapped:${member}`]).toBe(3);
      expect(saved.capability_missing_by_family.other).toBe(1);
      expect(Object.keys(saved.capability_missing_by_family)).toHaveLength(130);
      expect([saved.comparable, saved.unexplained_difference, saved.uncomparable, saved.capability_missing])
        .toEqual([0, 0, 0, 132]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
