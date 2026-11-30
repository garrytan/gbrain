/**
 * The evidence epoch is only current for the build that opened it (src/shadow/evidence-epoch.ts, src/shadow/epoch-inputs.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects swap criterion 5 (the write bar) and the shadow-day count from crediting the evidence of an
 * older build. After an upgrade the manifest on disk still names the old build's epoch until a child of the new build opens a new one, and the
 * status used to count every row tagged with it. (2) Fails when a manifest whose inputs differ from the running build's (in any one input,
 * even only the addon digest) still gives the status an epoch id, a start time, a write count or a passing write bar. (3) The evidence
 * tests read manifests the same build wrote; nothing read an older build's manifest. (4) Real shadow files and the real status and readiness
 * code; only the running build's inputs are fixed (a seam), since a test has no addon to hash.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { policyHash, READINESS_POLICY } from '../src/core/engine-swap/policy.ts';
import type { RustAddon, RustEngineAddonLoad } from '../src/core/rust-engine/addon-loader.ts';
import { RUST_ENGINE_ABI } from '../src/core/rust-engine/addon-manifest.ts';
import { buildEpochInputs, computeRunningInputs, setRunningInputsForTests } from '../src/shadow/epoch-inputs.ts';
import { adapterIdentity, capabilitySetHash, ensureEpoch, epochWatch, readEpoch, readEpochRaw, readEpochState, SHADOW_ADAPTER_VERSION, type EpochInputs } from '../src/shadow/evidence-epoch.ts';
import { SHADOW_COMPARATOR_VERSION } from '../src/shadow/exactness.ts';
import { appendPass, NOT_RUN_PROBE, writeFollowerFile } from '../src/shadow/follow-status.ts';
import { managedCompareRules, managedModePath, writeManagedModeFile } from '../src/shadow/managed-members.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { shadowStatusDocument } from '../src/shadow/status-document.ts';
import { writeTallyPath } from '../src/shadow/write-compare.ts';

/** Criterion 5's largest bar (min(1000, max(100, window x W))): a tally this size passes whatever the brain's write rate. */
const MIN_WRITE_COMPARISONS = 1_000;

/** What the running build would record. */
const RUNNING: EpochInputs = {
  seed_id: 'seed-1', rust_addon_sha256: 'a'.repeat(64), comparator_version: SHADOW_COMPARATOR_VERSION,
  adapter_version: adapterIdentity(RUST_ENGINE_ABI, '3', SHADOW_ADAPTER_VERSION), capability_set_hash: capabilitySetHash(['pages', 'search']),
  readiness_policy_hash: policyHash(READINESS_POLICY),
};
const STARTED = Date.parse('2026-11-01T00:00:00.000Z');
const NOW = new Date('2026-11-30T12:00:00.000Z');

const dirs: string[] = [];
beforeEach(() => setRunningInputsForTests(() => RUNNING));
afterEach(() => { setRunningInputsForTests(null); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A seeded shadow directory whose epoch manifest was written with `manifestInputs` and whose write tally holds `comparable` comparable samples under that epoch. */
function shadowWith(manifestInputs: EpochInputs, comparable: number, started = STARTED): { dir: string; epoch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-epoch-running-'));
  dirs.push(dir);
  writeSeedRecord(dir, { version: 1, seed_id: 'seed-1', started_at: '2026-10-31T00:00:00.000Z', finished_at: '2026-10-31T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as never);
  const epoch = ensureEpoch(dir, manifestInputs, started).epoch_id;
  writeFollowerFile(dir, { // a caught-up follower of this epoch, so the shadow-day count is the only thing criterion 1 waits on
    version: 1, epoch_id: 'seed-1', seed_id: 'seed-1', evidence_epoch: epoch, epoch_started_at: new Date(started).toISOString(), updated_at: NOW.toISOString(), applied_rows: 40, queue_depth: 0, lag_ms: 0,
    last_seq: 7, watermark: { valid: true, through: NOW.toISOString(), invalidated_reason: null }, lag: { epoch: [5], hours: {} },
    fingerprints: { checked_rows: 900, mismatches: 0 }, probe: NOT_RUN_PROBE, allocators: { verified: true, checked_at: NOW.toISOString() },
  } as never);
  writeFileSync(writeTallyPath(dir), JSON.stringify({
    version: 1, epoch_id: epoch, updated_at: NOW.toISOString(), comparable, unexplained_difference: 0, uncomparable: 0, capability_missing: 0,
    capability_missing_by_family: {}, uncomparable_by_reason: {}, in_flight: [],
  }));
  return { dir, epoch };
}

const statusOf = async (dir: string): Promise<ShadowStatus> => (await shadowStatusDocument({ key: 'pglite-test', dir }, NOW)) as unknown as ShadowStatus;
const writeBar = (doc: ShadowStatus): { state: string; detail: string } => evaluateReadiness(doc, NOW).criteria.find((c) => c.n === 5)!;
const shadowDays = (doc: ShadowStatus): { state: string; detail: string } => evaluateReadiness(doc, NOW).criteria.find((c) => c.n === 1)!;

const V27 = adapterIdentity(RUST_ENGINE_ABI, '3', 27); // pregate-literal: SHADOW_ADAPTER_VERSION=27 the older build's adapter version, named on purpose
/** The pool-gate build (7c7073e9e8): adapter 37, and it still compared sampled Postgres writes. */
const V37 = adapterIdentity(RUST_ENGINE_ABI, '3', 37); // pregate-literal: SHADOW_ADAPTER_VERSION=37 the previous build's adapter version, named on purpose

describe('an evidence epoch an older build opened is no evidence for this build', () => {
  test('control: a manifest with the running build\'s inputs counts its write samples and passes the write bar', async () => {
    const { dir, epoch } = shadowWith(RUNNING, MIN_WRITE_COMPARISONS);
    const doc = await statusOf(dir);
    expect(doc.epoch_id).toBe(epoch);
    expect(doc.write_comparisons?.comparable).toBe(MIN_WRITE_COMPARISONS);
    expect(writeBar(doc).state).toBe('pass');
  });

  test('a version-27 manifest with 1,000 comparable write samples does not pass criterion 5 at the running build\'s version', async () => {
    expect(SHADOW_ADAPTER_VERSION).not.toBe(27); // pregate-literal: SHADOW_ADAPTER_VERSION=27 the older build's adapter version, named on purpose
    const { dir } = shadowWith({ ...RUNNING, adapter_version: V27 }, MIN_WRITE_COMPARISONS);
    const doc = await statusOf(dir);
    expect(writeBar(doc).state).not.toBe('pass');
    expect(writeBar(doc).state).toBe('missing'); // missing evidence, not a count below the bar
    expect(doc.write_comparisons?.comparable ?? 0).toBe(0); // the old build's samples are not this build's
  });

  test('the previous build\'s version-37 manifest (it compared Postgres writes) gives no comparable writes, no epoch and no shadow days to the sampling-off build (p19 review)', async () => {
    expect(SHADOW_ADAPTER_VERSION).not.toBe(37); // pregate-literal: SHADOW_ADAPTER_VERSION=37 the previous build's adapter version, named on purpose
    const { dir } = shadowWith({ ...RUNNING, adapter_version: V37 }, MIN_WRITE_COMPARISONS);
    const doc = await statusOf(dir);
    expect(doc.epoch_id ?? null).toBeNull();
    expect(doc.write_comparisons?.comparable ?? 0).toBe(0);
    expect(writeBar(doc).state).toBe('missing');
    expect(shadowDays(doc).state).toBe('missing');
  });

  test('a version-27 manifest gives no shadow-day count and no epoch at the running build\'s version', async () => {
    const { dir } = shadowWith({ ...RUNNING, adapter_version: V27 }, 0);
    const doc = await statusOf(dir);
    expect(doc.epoch_id ?? null).toBeNull();
    expect(doc.epoch_started_at ?? null).toBeNull();
    expect((doc as unknown as { evidence?: { epoch_id?: string } }).evidence?.epoch_id).toBeUndefined();
    expect(shadowDays(doc).state).toBe('missing');
    expect(shadowDays(doc).detail).not.toMatch(/days in the epoch/);
    // control: the same shadow, opened by this build, does count days from its start
    const twoDaysAgo = NOW.getTime() - 2 * 86_400_000;
    const now = await statusOf(shadowWith(RUNNING, 0, twoDaysAgo).dir);
    expect(now.epoch_started_at).toBe(new Date(twoDaysAgo).toISOString());
    expect(shadowDays(now).detail).toMatch(/2\.0 of \d+ days in the epoch/);
  });

  /** The older build's follower evidence: a passing probe, verified allocators, no fingerprint mismatch, and three clean full passes, all tagged with `epoch`. */
  function passingFollowEvidence(dir: string, epoch: string): void {
    writeFollowerFile(dir, {
      version: 1, epoch_id: 'seed-1', seed_id: 'seed-1', evidence_epoch: epoch, epoch_started_at: new Date(STARTED).toISOString(), updated_at: NOW.toISOString(), applied_rows: 40, queue_depth: 0, lag_ms: 0,
      last_seq: 7, watermark: { valid: true, through: NOW.toISOString(), invalidated_reason: null }, lag: { epoch: [5], hours: {} },
      fingerprints: { checked_rows: 900, mismatches: 0 }, probe: { ...NOT_RUN_PROBE, state: 'pass', checked_at: NOW.toISOString() }, allocators: { verified: true, checked_at: NOW.toISOString() },
    } as never);
    for (const n of [1, 2, 3]) appendPass(dir, { id: `full-${n}`, kind: 'full', started_at: new Date(STARTED + n * 3_600_000).toISOString(), finished_at: new Date(STARTED + n * 3_600_000 + 60_000).toISOString(), repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, epoch_id: epoch } as never);
  }
  const fingerprintsAndAllocators = (doc: ShadowStatus): { state: string; detail: string } => evaluateReadiness(doc, NOW).criteria.find((c) => c.n === 7)!;

  test('an older build\'s follower evidence does not pass criterion 7 or count clean passes (outside-voice p18 finding 5)', async () => {
    const { dir, epoch } = shadowWith({ ...RUNNING, adapter_version: V27 }, 0);
    passingFollowEvidence(dir, epoch);
    const doc = await statusOf(dir);
    expect(doc.epoch_id ?? null).toBeNull();
    expect(fingerprintsAndAllocators(doc).state).toBe('missing');
    expect(doc.reconcile?.consecutive_clean_full_passes).toBe(0);
    // control: the same evidence under this build's epoch passes criterion 7 and counts its three clean passes
    const current = shadowWith(RUNNING, 0);
    passingFollowEvidence(current.dir, current.epoch);
    const now = await statusOf(current.dir);
    expect(fingerprintsAndAllocators(now).state).toBe('pass');
    expect(now.reconcile?.consecutive_clean_full_passes).toBe(3);
  });

  test('a manifest that differs only in rust_addon_sha256 is missing evidence too', async () => {
    const { dir } = shadowWith({ ...RUNNING, rust_addon_sha256: 'b'.repeat(64) }, MIN_WRITE_COMPARISONS);
    const doc = await statusOf(dir);
    expect(doc.epoch_id ?? null).toBeNull();
    expect(doc.epoch_started_at ?? null).toBeNull();
    expect(doc.write_comparisons?.comparable ?? 0).toBe(0);
    expect(writeBar(doc).state).toBe('missing');
    expect(shadowDays(doc).state).toBe('missing');
  });
});

describe('how the readers treat a manifest of another build, and how the running inputs are computed', () => {
  test('the raw read still returns the old manifest; the checked read says absent (not unreadable)', () => {
    const { dir, epoch } = shadowWith({ ...RUNNING, adapter_version: V27 }, 0);
    expect(readEpochRaw(dir)?.epoch_id).toBe(epoch); // writers and the child keep tagging under the epoch on disk
    expect(readEpochState(dir)).toEqual({ kind: 'absent' });
    expect(readEpoch(dir)).toBeNull();
    expect(epochWatch(dir)()).toBe(epoch); // the watch a worker uses to notice a rotation stays on the manifest as the file has it
    expect(readEpochState(shadowWith(RUNNING, 0).dir).kind).toBe('epoch'); // control
  });

  test('running inputs that cannot be computed (null) make every manifest no evidence', () => {
    const { dir } = shadowWith(RUNNING, 0);
    setRunningInputsForTests(() => null);
    expect(readEpochState(dir)).toEqual({ kind: 'absent' });
    expect(readEpoch(dir)).toBeNull();
  });

  test('a new epoch over a manifest of another build chains from it, keeps it in the history, and is then the one the checked read returns', () => {
    const { dir, epoch: old } = shadowWith({ ...RUNNING, adapter_version: V27 }, 0);
    const next = ensureEpoch(dir, RUNNING, STARTED + 86_400_000);
    expect(next.epoch_id).not.toBe(old);
    expect(readEpoch(dir)?.epoch_id).toBe(next.epoch_id);
    const history = readFileSync(join(dir, 'evidence', 'epochs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { epoch_id: string });
    expect(history.map((m) => m.epoch_id)).toContain(old);
    // it chains from the manifest on disk: the same inputs at the same instant, over another old epoch, give another id
    const other = shadowWith({ ...RUNNING, rust_addon_sha256: 'b'.repeat(64) }, 0);
    expect(other.epoch).not.toBe(old);
    expect(ensureEpoch(other.dir, RUNNING, STARTED + 86_400_000).epoch_id).not.toBe(next.epoch_id);
  });

  const addon = { catalogVersion: 3 } as unknown as RustAddon;
  const loaded: RustEngineAddonLoad = { ok: true, addon };
  const deps = { addonSha256: () => 'a'.repeat(64), capabilities: () => ['pages', 'search'] };

  test('computeRunningInputs equals what the child opens its epoch with (one function builds both)', () => {
    const { dir } = shadowWith(RUNNING, 0);
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => loaded })).toEqual(buildEpochInputs('seed-1', loaded, deps));
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => loaded })).toEqual(RUNNING);
  });

  test('no seed, an addon that does not load, or one whose file cannot be read: the inputs are null', () => {
    const { dir } = shadowWith(RUNNING, 0);
    const refused: RustEngineAddonLoad = { ok: false, code: 'rust_engine_addon_missing', reason: 'not_installed', message: 'no addon' };
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => refused })).toBeNull();
    expect(computeRunningInputs(dir, { ...deps, addonSha256: () => null, loadAddon: () => loaded })).toBeNull();
    const bare = mkdtempSync(join(tmpdir(), 'gbrain-epoch-running-'));
    dirs.push(bare);
    expect(computeRunningInputs(bare, { ...deps, loadAddon: () => loaded })).toBeNull();
  });

  test('a managed brain: the running inputs carry the managed rules, so the epoch its child opened stays current', () => {
    const managedInputs: EpochInputs = { ...RUNNING, managed_compare_rules: managedCompareRules() };
    const { dir, epoch } = shadowWith(managedInputs, MIN_WRITE_COMPARISONS);
    writeManagedModeFile(dir, true);
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => loaded })).toEqual(managedInputs);
    setRunningInputsForTests((d) => computeRunningInputs(d, { ...deps, loadAddon: () => loaded }));
    expect(readEpoch(dir)?.epoch_id).toBe(epoch);
    // the brain left managed mode: the managed epoch is no longer the running build's, until the child opens the next one
    writeManagedModeFile(dir, false);
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => loaded })).toEqual(RUNNING);
    expect(readEpochState(dir).kind).toBe('absent');
  });

  test('a brain that is not managed keeps its inputs; an unreadable managed-mode file makes them null (no evidence)', () => {
    const { dir } = shadowWith(RUNNING, 0);
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => loaded })).toEqual(RUNNING); // no managed-mode file: not managed
    writeFileSync(managedModePath(dir), '{torn');
    expect(computeRunningInputs(dir, { ...deps, loadAddon: () => loaded })).toBeNull();
  });
});
