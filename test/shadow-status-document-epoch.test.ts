/**
 * The shadow status document reads one evidence epoch (docs/guides/engine-swap.md#readiness).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the swap verdict from mixing two Rust candidates: the follower's epoch
 * start, clean reconciles, probe and allocator checks (criteria 1 and 7) must come from the same evidence epoch as the
 * read, search and child evidence. (2) Fails when the document is assembled across an epoch rotation, e.g. the epoch
 * changes while the eligibility query is awaited and the follower fields keep the old epoch while the evidence fields
 * name the new one. (3) The builders' own tests each read one epoch; nothing tested their assembly. (4) Real shadow
 * files and the real epoch writer; the engine is a stub whose only job is to rotate the epoch while its query is
 * pending, then fail it (eligibility then reports `read_failed`, as designed).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { policyHash, READINESS_POLICY } from '../src/core/engine-swap/policy.ts';
import { renderEvidenceStatus } from '../src/shadow/evidence.ts';
import { capabilitySetHash, ensureEpoch, readEpoch, type EpochInputs } from '../src/shadow/evidence-epoch.ts';
import { buildProvisionalReport, renderProvisionalMarkdown } from '../src/shadow/report.ts';
import { shadowStatusDocument } from '../src/shadow/status-document.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

const INPUTS: EpochInputs = {
  seed_id: 'seed-1', rust_addon_sha256: 'a'.repeat(64), comparator_version: 1, adapter_version: 'abi1.catalog3',
  capability_set_hash: capabilitySetHash(['pages', 'search']), readiness_policy_hash: policyHash(READINESS_POLICY),
};
const STARTED = Date.parse('2026-11-24T00:00:00.000Z');
const NOW = new Date('2026-11-30T12:00:00.000Z');

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** An engine whose every query first opens a new epoch (a new Rust addon), then fails. */
function rotatingEngine(dir: string): BrainEngine {
  const rotate = async (): Promise<never> => {
    await new Promise(r => setTimeout(r, 5));
    ensureEpoch(dir, { ...INPUTS, rust_addon_sha256: 'b'.repeat(64) }, STARTED + 86_400_000);
    throw Object.assign(new Error('stub query failed'), { code: 'stub_failed' });
  };
  return new Proxy({ kind: 'pglite', capabilities: new Set<string>() } as unknown as BrainEngine, {
    get(target, prop) {
      if (prop in target) return (target as unknown as Record<PropertyKey, unknown>)[prop];
      if (prop === 'then') return undefined;
      return rotate;
    },
  });
}

describe('the shadow status document', () => {
  test('an epoch that rotates while the document is assembled never mixes two epochs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-status-epoch-'));
    dirs.push(dir);
    const first = ensureEpoch(dir, INPUTS, STARTED);
    const doc = await shadowStatusDocument({ key: 'pglite-test', dir }, NOW, rotatingEngine(dir));
    const current = readEpoch(dir)!;
    expect(current.epoch_id).not.toBe(first.epoch_id); // the stub did rotate it
    // Every epoch-bound field names the same epoch: the one current when the document was finished.
    expect(doc.epoch_id).toBe(current.epoch_id);
    expect(doc.epoch_started_at).toBe(current.started_at);
    expect(doc.evidence?.epoch_id).toBe(current.epoch_id);
    expect(doc.evidence?.epoch_started_at).toBe(current.started_at);
  });

  test('a stable epoch: the follower and the evidence fields name it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-status-epoch-'));
    dirs.push(dir);
    const e = ensureEpoch(dir, INPUTS, STARTED);
    const doc = await shadowStatusDocument({ key: 'pglite-test', dir }, NOW);
    expect(doc.epoch_id).toBe(e.epoch_id);
    expect(doc.evidence?.epoch_id).toBe(e.epoch_id);
  });
});

/**
 * The earliest READY date uses the same minimum the swap plan applies (policy.ts `policyInForce`): five days while
 * override c1-dec1-swap is in force, else 14. The plan reads the storage mode live and refuses a managed brain before
 * criterion 1, so the date is the one an unmanaged brain gets, whatever mode `start` recorded. Fails when the status
 * document keeps the 14-day default, so an operator would wait past the end of the override.
 */
describe('the earliest READY date follows the minimum in force', () => {
  const DAY = 86_400_000;
  async function docFor(started: string, now: string, managed: boolean | null | undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-status-min-'));
    dirs.push(dir);
    const state: ShadowState = {
      version: SHADOW_STATE_VERSION, enabled: true, started_at: started, sample_rate: 0.1, queue_bound: 64, plan_hash: 'h', brain: 'b',
      primary_engine: 'pglite', ...(managed === undefined ? {} : { storage: { managed, checked_at: started } }),
    };
    writeShadowState(dir, state);
    ensureEpoch(dir, INPUTS, Date.parse(started));
    return (await shadowStatusDocument({ key: 'pglite-test', dir }, new Date(now))).evidence;
  }

  test('an unmanaged brain gets five days while the override is in force, and 14 once it has expired', async () => {
    expect(await docFor('2026-12-03T00:00:00.000Z', '2026-12-05T00:00:00.000Z', false))
      .toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-08T00:00:00.000Z' });
    expect(await docFor('2026-12-03T00:00:00.000Z', '2026-12-09T08:00:00.000Z', false))
      .toMatchObject({ readiness_days: 14, earliest_ready_at: '2026-12-17T00:00:00.000Z' });
  });

  test('five days that would end at or after the expiry give the 14-day date, since the override is gone by then', async () => {
    const started = new Date(Date.parse('2026-12-09T08:00:00.000Z') - 5 * DAY).toISOString(); // five days end exactly at expiry
    expect(await docFor(started, '2026-12-05T00:00:00.000Z', false))
      .toMatchObject({ readiness_days: 14, earliest_ready_at: new Date(Date.parse(started) + 14 * DAY).toISOString() });
    const earlier = new Date(Date.parse(started) - 1).toISOString(); // one millisecond earlier still makes it
    expect(await docFor(earlier, '2026-12-05T00:00:00.000Z', false)).toMatchObject({ readiness_days: 5 });
  });

  test('the recorded storage mode does not change the date: an unread mode, an older state or a mode changed since start get the plan\'s five days', async () => {
    for (const managed of [true, null, undefined]) {
      expect(await docFor('2026-12-03T00:00:00.000Z', '2026-12-05T00:00:00.000Z', managed))
        .toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-08T00:00:00.000Z' });
    }
  });

  test('the saved report gives the same date as status, and the text keeps the hour that decides whether it beats the expiry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-report-min-'));
    dirs.push(dir);
    const started = '2026-12-04T07:00:00.000Z'; // five days end Dec 9 07:00 UTC, one hour before the expiry
    ensureEpoch(dir, INPUTS, Date.parse(started));
    const report = buildProvisionalReport(dir, 'pglite-test', null, new Date('2026-12-05T00:00:00.000Z'));
    expect(report.evidence.evidence).toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-09T07:00:00.000Z' });
    expect(renderProvisionalMarkdown(report)).toContain('earliest READY 2026-12-09 07:00 UTC (5 days after the start');
    expect(renderEvidenceStatus(report.evidence)[0]).toContain('earliest READY 2026-12-09 07:00 UTC');
  });

  test('the text rounds the earliest READY time up to the next minute, so no reader acts early; the JSON keeps the exact time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-report-min-'));
    dirs.push(dir);
    ensureEpoch(dir, INPUTS, Date.parse('2026-12-03T10:15:30.000Z')); // five days end Dec 8 10:15:30 UTC, far from the expiry
    const report = buildProvisionalReport(dir, 'pglite-test', null, new Date('2026-12-05T00:00:00.000Z'));
    expect(report.evidence.evidence).toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-08T10:15:30.000Z' });
    expect(renderEvidenceStatus(report.evidence)[0]).toContain('earliest READY 2026-12-08 10:16 UTC');
    expect(renderEvidenceStatus(report.evidence)[0]).not.toContain('10:15 UTC');
  });

  test('five days that end in the last minute before the expiry print the exact time to the millisecond, never the expiry itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-report-min-'));
    dirs.push(dir);
    ensureEpoch(dir, INPUTS, Date.parse('2026-12-04T07:59:30.000Z')); // five days end Dec 9 07:59:30 UTC; rounding up would give 08:00, the expiry
    const report = buildProvisionalReport(dir, 'pglite-test', null, new Date('2026-12-05T00:00:00.000Z'));
    expect(report.evidence.evidence).toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-09T07:59:30.000Z' });
    for (const text of [renderEvidenceStatus(report.evidence)[0]!, renderProvisionalMarkdown(report)]) {
      expect(text).toContain('earliest READY 2026-12-09 07:59:30.000 UTC (5 days after the start');
      expect(text).toContain('the 5-day override ends 2026-12-09 08:00:00.000 UTC, then 14 days apply');
      expect(text).not.toContain('08:00 UTC');
    }
  });

  // Started has the milliseconds of Date.now(): dropping them would print a time before the five days end.
  test('five days that end in the last millisecond before the expiry print that millisecond, never the second before it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-report-min-'));
    dirs.push(dir);
    ensureEpoch(dir, INPUTS, Date.parse('2026-12-04T07:59:59.999Z')); // five days end Dec 9 07:59:59.999 UTC
    const report = buildProvisionalReport(dir, 'pglite-test', null, new Date('2026-12-05T00:00:00.000Z'));
    expect(report.evidence.evidence).toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-09T07:59:59.999Z' });
    for (const text of [renderEvidenceStatus(report.evidence)[0]!, renderProvisionalMarkdown(report)]) {
      expect(text).toContain('earliest READY 2026-12-09 07:59:59.999 UTC (5 days after the start');
      expect(text).toContain('the 5-day override ends 2026-12-09 08:00:00.000 UTC, then 14 days apply');
      expect(text).not.toContain('07:59:59 UTC');
      expect(text).not.toContain('08:00 UTC');
    }
  });

  test('five days that end exactly at the expiry print the 14-day date in the text and the JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-report-min-'));
    dirs.push(dir);
    ensureEpoch(dir, INPUTS, Date.parse('2026-12-04T08:00:00.000Z')); // five days end Dec 9 08:00:00 UTC, the expiry
    const report = buildProvisionalReport(dir, 'pglite-test', null, new Date('2026-12-05T00:00:00.000Z'));
    expect(report.evidence.evidence).toMatchObject({ readiness_days: 14, earliest_ready_at: '2026-12-18T08:00:00.000Z' });
    for (const text of [renderEvidenceStatus(report.evidence)[0]!, renderProvisionalMarkdown(report)]) {
      expect(text).toContain('earliest READY 2026-12-18 08:00 UTC (14 days after the start');
      expect(text).not.toContain('2026-12-09');
    }
  });

  test('when start recorded managed storage, status and the report label the shortened date as applying only to brains without managed mode', async () => {
    const LABEL = 'applies only to brains without managed mode';
    for (const managed of [true, false, null]) {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-status-label-'));
      dirs.push(dir);
      const started = '2026-12-03T00:00:00.000Z';
      const state: ShadowState = {
        version: SHADOW_STATE_VERSION, enabled: true, started_at: started, sample_rate: 0.1, queue_bound: 64, plan_hash: 'h', brain: 'b',
        primary_engine: 'pglite', storage: { managed, checked_at: started },
      };
      writeShadowState(dir, state);
      ensureEpoch(dir, INPUTS, Date.parse(started));
      const now = new Date('2026-12-05T00:00:00.000Z');
      const doc = await shadowStatusDocument({ key: 'pglite-test', dir }, now);
      const report = buildProvisionalReport(dir, 'pglite-test', state, now);
      for (const ev of [doc, report.evidence]) {
        expect(ev.evidence).toMatchObject({ readiness_days: 5, earliest_ready_at: '2026-12-08T00:00:00.000Z' });
        expect(ev.evidence?.readiness_note ?? null).toBe(managed === true ? LABEL : null);
        expect(renderEvidenceStatus(ev)[0].includes(LABEL)).toBe(managed === true);
      }
      expect(renderProvisionalMarkdown(report).includes(LABEL)).toBe(managed === true);
    }
    // After the override has expired the date is the 14-day default for every brain, so there is nothing to label.
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-status-label-'));
    dirs.push(dir);
    writeShadowState(dir, {
      version: SHADOW_STATE_VERSION, enabled: true, started_at: '2026-12-03T00:00:00.000Z', sample_rate: 0.1, queue_bound: 64, plan_hash: 'h',
      brain: 'b', primary_engine: 'pglite', storage: { managed: true, checked_at: '2026-12-03T00:00:00.000Z' },
    });
    ensureEpoch(dir, INPUTS, Date.parse('2026-12-03T00:00:00.000Z'));
    const late = await shadowStatusDocument({ key: 'pglite-test', dir }, new Date('2026-12-09T08:00:00.000Z'));
    expect(late.evidence).toMatchObject({ readiness_days: 14 });
    expect(late.evidence?.readiness_note).toBeUndefined();
  });
});
