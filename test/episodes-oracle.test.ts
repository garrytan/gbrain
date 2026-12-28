import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_FIXTURE_POLICY,
  buildSnapshot,
  loadEpisodeFixture,
  parseEventsJsonl,
  projectConclusions,
  projectRecurrence,
  projectSkills,
  projectTimeline,
  projectTree,
  replayFixture,
  validateFixtureData,
  type OracleEvent,
  type OracleFixtureManifest,
  type OraclePolicy,
} from './helpers/episode-oracle.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = resolve(TEST_DIR, 'fixtures', 'episodes');

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const rand = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

describe('independent offline synthetic episode oracle', () => {
  test('has zero production imports in oracle helper and test file', () => {
    const helperSrc = readFileSync(resolve(TEST_DIR, 'helpers', 'episode-oracle.ts'), 'utf8');
    const selfSrc = readFileSync(resolve(TEST_DIR, 'episodes-oracle.test.ts'), 'utf8');
    const forbidden = /(?:from|import)\s+['"](?:\.\.\/src|@\/|src\/)/;
    expect(forbidden.test(helperSrc)).toBe(false);
    expect(forbidden.test(selfSrc)).toBe(false);
  });

  test('bundled fixture satisfies v1 interchange schema, safe tokens, digests, and date bounds', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);

    expect(manifest.schema_version).toBe('engineering-fixture/v1');
    expect(manifest.source_id).toBe('build');
    expect(manifest.tenant).toBe('lab');
    expect(manifest.room).toBe('dev');
    expect(manifest.project).toBe('demo');
    expect(manifest.file).toBe('events.jsonl');
    expect(manifest.from).toBe('2026-01-01T00:00:00Z');
    expect(manifest.until).toBe('2026-01-03T00:00:00Z');

    const validation = validateFixtureData(manifest, events, DEFAULT_FIXTURE_POLICY);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);

    for (const token of manifest.dictionary) {
      expect(token).toMatch(/^[a-z][a-z0-9-]*$/);
    }

    const rawLines = readFileSync(resolve(FIXTURE_DIR, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(rawLines.length).toBe(events.length);
    for (const line of rawLines) {
      const obj = JSON.parse(line) as Record<string, unknown>;
      expect('principal' in obj).toBe(false);
      expect('origin' in obj).toBe(false);
      expect('producer' in obj).toBe(false);
      expect('verifier' in obj).toBe(false);
      expect('first_available_at' in obj).toBe(false);
    }

    for (const ev of events) {
      if (ev.occurred_at !== null) {
        expect(Date.parse(ev.occurred_at)).toBeGreaterThanOrEqual(Date.parse('2026-01-01T00:00:00Z'));
        expect(Date.parse(ev.occurred_at)).toBeLessThan(Date.parse('2026-01-03T00:00:00Z'));
      }
      if (ev.artifact_hash !== undefined) {
        expect(ev.artifact_hash).toMatch(/^[0-9a-f]{64}$/);
      }
      if (ev.revision !== undefined) {
        expect(ev.revision).toMatch(/^[0-9a-f]{64}$/);
      }
      if (ev.before_commit !== undefined) {
        expect(ev.before_commit).toMatch(/^[0-9a-f]{40}$/);
      }
      if (ev.after_commit !== undefined) {
        expect(ev.after_commit).toMatch(/^[0-9a-f]{40}$/);
      }
    }

    const releaseById = new Map(manifest.releases.map((r) => [r.event_id, r]));
    const lateOlder = events.filter((ev) => {
      const rel = releaseById.get(ev.event_id);
      return (
        rel !== undefined &&
        Date.parse(rel.first_available_at) > Date.parse('2026-01-03T00:00:00Z') &&
        ev.occurred_at !== null &&
        Date.parse(ev.occurred_at) < Date.parse('2026-01-01T00:03:00Z')
      );
    });
    expect(lateOlder.length).toBe(1);
    expect(lateOlder[0]!.event_id).toBe('e21');

    const streams = new Set(events.map((e) => e.producer_stream));
    expect([...streams].sort()).toEqual(['check', 'main']);

    expect(events.some((e) => e.event_id === 'e1' && e.run_id === 'r1' && e.kind === 'run')).toBe(true);
    expect(events.some((e) => e.event_id === 'e2' && e.run_id === 'r1' && e.status === 'error')).toBe(true);
  });

  test('matches expected.json exactly across all 7 deterministic replay scenarios', () => {
    const { manifest, events, expected } = loadEpisodeFixture(FIXTURE_DIR);
    expect(expected.schema_version).toBe('engineering-expected/v1');
    expect(expected.scope).toEqual(DEFAULT_FIXTURE_POLICY.scope);

    for (const [name, scenario] of Object.entries(expected.scenarios)) {
      const actual = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
        availableThrough: scenario.input.available_through,
        asOf: scenario.input.as_of,
        removedEventIds: scenario.input.removed_event_ids,
        treeRuns: scenario.input.tree_runs,
        recurrenceAnchors: scenario.input.recurrence_anchors,
      });
      expect(actual, `scenario ${name}`).toEqual(scenario.expected);
    }
  });

  test('cutoff replay equals physically truncated input with zero future ID leaks', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);
    const cutoffs = [
      { availableThrough: '2026-01-01T10:00:00Z', forbiddenIds: ['e10', 'e11', 'e18', 'e21', 'r0', 'r3'] },
      { availableThrough: '2026-01-01T18:00:00Z', forbiddenIds: ['e15', 'e18', 'e20', 'e21', 'r0', 'r2', 'r3', 'r4'] },
      { availableThrough: '2026-01-03T00:00:00Z', forbiddenIds: ['e21', 'r0'] },
    ];

    for (const { availableThrough, forbiddenIds } of cutoffs) {
      const cutoffMs = Date.parse(availableThrough);
      const allowedReleases = manifest.releases.filter((r) => Date.parse(r.first_available_at) <= cutoffMs);
      const allowedIds = new Set(allowedReleases.map((r) => r.event_id));
      const truncatedManifest: OracleFixtureManifest = {
        ...manifest,
        releases: allowedReleases,
      };
      const truncatedEvents = events.filter((e) => allowedIds.has(e.event_id));

      const fullReplay = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
        availableThrough,
        asOf: availableThrough,
        treeRuns: ['r1'],
        recurrenceAnchors: ['e2'],
      });
      const truncatedReplay = replayFixture(truncatedManifest, truncatedEvents, DEFAULT_FIXTURE_POLICY, {
        availableThrough,
        asOf: availableThrough,
        treeRuns: ['r1'],
        recurrenceAnchors: ['e2'],
      });

      const fullSnap = buildSnapshot(manifest, events, DEFAULT_FIXTURE_POLICY, { availableThrough, asOf: availableThrough });
      const truncSnap = buildSnapshot(truncatedManifest, truncatedEvents, DEFAULT_FIXTURE_POLICY, { availableThrough, asOf: availableThrough });
      expect(fullReplay.timeline.event_ids).toEqual(truncatedReplay.timeline.event_ids);
      expect(projectTimeline(fullSnap).events).toEqual(projectTimeline(truncSnap).events);
      expect(fullReplay.trees).toEqual(truncatedReplay.trees);
      expect(fullReplay.conclusions).toEqual(truncatedReplay.conclusions);
      expect(fullReplay.skills).toEqual(truncatedReplay.skills);
      expect(fullReplay.recurrence).toEqual(truncatedReplay.recurrence);

      const serialized = JSON.stringify(fullReplay);
      for (const id of forbiddenIds) {
        expect(serialized).not.toContain(`"${id}"`);
      }
    }
  });

  test('is completely invariant to event and release ordering permutations', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);
    const baseline = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-05T00:00:00Z',
      asOf: '2026-01-05T00:00:00Z',
      treeRuns: ['r1'],
      recurrenceAnchors: ['e2', 'e18'],
    });

    const idxE10 = baseline.timeline.event_ids.indexOf('e10');
    const idxE12 = baseline.timeline.event_ids.indexOf('e12');
    expect(idxE10).toBeGreaterThan(-1);
    expect(idxE12).toBe(idxE10 + 1);
    expect(baseline.timeline.event_ids.at(-1)).toBe('e20');

    for (let seed = 1; seed <= 30; seed += 1) {
      const shuffledEvents = seededShuffle(events, seed * 101);
      const shuffledManifest: OracleFixtureManifest = {
        ...manifest,
        releases: seededShuffle(manifest.releases, seed * 313),
      };
      const permuted = replayFixture(shuffledManifest, shuffledEvents, DEFAULT_FIXTURE_POLICY, {
        availableThrough: '2026-01-05T00:00:00Z',
        asOf: '2026-01-05T00:00:00Z',
        treeRuns: ['r1'],
        recurrenceAnchors: ['e2', 'e18'],
      });
      expect(permuted).toEqual(baseline);
    }
  });

  test('distinguishes independent enrolled verifier from same-origin or spoofed claims', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);

    const pre = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T10:00:00Z',
      asOf: '2026-01-01T10:00:00Z',
      treeRuns: ['r1'],
      recurrenceAnchors: ['e2'],
    });
    const preE7 = pre.conclusions.targets.find((t) => t.target_id === 'e7')!;
    expect(preE7.original_status).toBe('passed');
    expect(preE7.state).toBe('claimed');
    expect(preE7.disputed).toBe(false);
    expect(preE7.independent_verified).toBe(false);

    const post = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T18:00:00Z',
      asOf: '2026-01-01T18:00:00Z',
      treeRuns: ['r1'],
      recurrenceAnchors: ['e2'],
    });
    const postE7 = post.conclusions.targets.find((t) => t.target_id === 'e7')!;
    expect(postE7.original_status).toBe('passed');
    expect(postE7.state).toBe('disputed');
    expect(postE7.disputed).toBe(true);
    expect(postE7.independent_contradicted).toBe(true);
    expect(postE7.supporting_citations).toEqual(['e7', 'e8', 'e9']);
    expect(postE7.contradicting_citations).toEqual(['e10']);

    const claimE8 = post.conclusions.claims.find((c) => c.event_id === 'e8')!;
    const claimE9 = post.conclusions.claims.find((c) => c.event_id === 'e9')!;
    const claimE10 = post.conclusions.claims.find((c) => c.event_id === 'e10')!;
    expect(claimE8.independent).toBe(false);
    expect(claimE8.claim_state).toBe('disputed');
    expect(claimE8.contradicting_citations).toEqual(['e10']);
    expect(claimE9.independent).toBe(false);
    expect(claimE9.verifier_id).toBeNull();
    expect(claimE9.claim_state).toBe('disputed');
    expect(claimE9.contradicting_citations).toEqual(['e10']);
    expect(claimE10.independent).toBe(true);
    expect(claimE10.trust_level).toBe('independent_verified');
    expect(claimE10.verifier_id).toBe('v1');
    expect(claimE10.enrolled_principal).toBe('p-check');

    const spoofedEvents: OracleEvent[] = events.map((ev) =>
      ev.event_id === 'e8'
        ? { ...ev, provenance: 'observed', verifier_id: 'v1', worker_id: 'v1' }
        : ev,
    );
    const spoofSnap = buildSnapshot(manifest, spoofedEvents, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T10:00:00Z',
    });
    const spoofClaim = projectConclusions(spoofSnap).claims.find((c) => c.event_id === 'e8')!;
    expect(spoofClaim.independent).toBe(false);
    expect(spoofClaim.trust_level).toBe('same_origin_observed');

    const mismatchEvents: OracleEvent[] = events.map((ev) =>
      ev.event_id === 'e10'
        ? { ...ev, artifact_hash: '0'.repeat(64) }
        : ev,
    );
    const mismatchSnap = buildSnapshot(manifest, mismatchEvents, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T18:00:00Z',
    });
    const mismatchClaim = projectConclusions(mismatchSnap).claims.find((c) => c.event_id === 'e10')!;
    expect(mismatchClaim.independent).toBe(false);
  });

  test('separates applicability expiry from storage retention and never extends retention', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);

    const appExpired = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T10:00:00Z',
      asOf: '2026-01-02T06:00:00Z',
      treeRuns: ['r1'],
      recurrenceAnchors: ['e2'],
    });
    expect(appExpired.timeline.event_ids).toContain('e7');
    expect(appExpired.timeline.event_ids).toContain('e8');
    const claimE8 = appExpired.conclusions.claims.find((c) => c.event_id === 'e8')!;
    expect(claimE8.applicability).toBe('cond-linux-x64');
    expect(claimE8.valid_until).toBe('2026-01-02T00:00:00Z');
    expect(claimE8.applicability_status).toBe('expired');

    const claimE9Before = appExpired.conclusions.claims.find((c) => c.event_id === 'e9')!;
    expect(claimE9Before.valid_until).toBe('2026-03-01T00:00:00Z');
    expect(claimE9Before.applicability_status).toBe('active');

    const retExpired = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-05T00:00:00Z',
      asOf: '2026-02-05T00:00:00Z',
      treeRuns: ['r1'],
      recurrenceAnchors: ['e2'],
    });
    expect(retExpired.timeline.counts.visible).toBe(0);
    expect(retExpired.timeline.counts.expired_retention).toBe(events.length);
    expect(retExpired.conclusions.claims).toEqual([]);
    expect(retExpired.conclusions.targets).toEqual([]);
  });

  test('suppresses direct, transitive, and cyclic derivations on evidence removal with zero ID leaks', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);

    const removed = replayFixture(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-03T00:00:00Z',
      asOf: '2026-01-03T00:00:00Z',
      removedEventIds: ['e7'],
      treeRuns: ['r1'],
      recurrenceAnchors: ['e2'],
    });
    expect(removed.timeline.incomplete).toBe(true);
    expect(removed.timeline.counts.suppressed_derived).toBe(3);
    expect(JSON.stringify(removed)).not.toContain('"e7"');
    expect(removed.conclusions.claims.find((c) => c.event_id === 'e8')!.claim_state).toBe('unknown');
    expect(removed.conclusions.claims.find((c) => c.event_id === 'e10')!.claim_state).toBe('unknown');

    const chainEvents: OracleEvent[] = [
      ...events,
      {
        schema_version: 'engineering-event/v1',
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        event_id: 'e99',
        producer_stream: 'main',
        seq: 99,
        occurred_at: '2026-01-01T04:00:00Z',
        kind: 'verification',
        status: 'passed',
        provenance: 'derived',
        run_id: 'r1',
        target_id: 'e9',
        verdict: 'supports',
        cited_event_ids: ['e9'],
        unknown_fields: [],
      },
    ];
    const chainManifest: OracleFixtureManifest = {
      ...manifest,
      releases: [
        ...manifest.releases,
        { event_id: 'e99', first_available_at: '2026-01-01T04:00:05Z', producer_stream: 'main' },
      ],
    };
    const transSnap = buildSnapshot(chainManifest, chainEvents, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T10:00:00Z',
      removedEventIds: ['e7'],
    });
    const transTl = projectTimeline(transSnap);
    expect(transTl.event_ids).not.toContain('e9');
    expect(transTl.event_ids).not.toContain('e99');
    expect(transTl.counts.suppressed_derived).toBe(2);
    expect(JSON.stringify(transTl)).not.toContain('"e7"');

    const cyclicEvents: OracleEvent[] = [
      ...events.slice(0, 1),
      {
        schema_version: 'engineering-event/v1',
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        event_id: 'e90',
        producer_stream: 'main',
        seq: 90,
        occurred_at: '2026-01-01T05:00:00Z',
        kind: 'regression_link',
        status: 'failed',
        provenance: 'derived',
        run_id: 'r1',
        cited_event_ids: ['e91'],
        unknown_fields: [],
      },
      {
        schema_version: 'engineering-event/v1',
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        event_id: 'e91',
        producer_stream: 'main',
        seq: 91,
        occurred_at: '2026-01-01T05:01:00Z',
        kind: 'regression_link',
        status: 'failed',
        provenance: 'derived',
        run_id: 'r1',
        cited_event_ids: ['e90'],
        unknown_fields: [],
      },
    ];
    const cyclicManifest: OracleFixtureManifest = {
      ...manifest,
      releases: [
        manifest.releases[0]!,
        { event_id: 'e90', first_available_at: '2026-01-01T05:00:05Z', producer_stream: 'main' },
        { event_id: 'e91', first_available_at: '2026-01-01T05:01:05Z', producer_stream: 'main' },
      ],
    };
    const cycSnap = buildSnapshot(cyclicManifest, cyclicEvents, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-01T10:00:00Z',
    });
    const cycTl = projectTimeline(cycSnap);
    expect(cycTl.event_ids).toEqual(['e1']);
    expect(cycTl.counts.suppressed_derived).toBe(2);
    expect(cycTl.incomplete).toBe(true);
  });

  test('enforces strict recurrence rules: ancestry, prior/later/unordered, retries, variants, duplicate provenance, and conflicts', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);

    const snap = buildSnapshot(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-05T00:00:00Z',
    });
    const recE2 = projectRecurrence(snap, 'e2');
    expect(recE2.recurrence_count).toBe(1);
    expect(recE2.prior.map((m) => m.event_id)).toEqual(['e21']);
    expect(recE2.later.map((m) => m.event_id)).toEqual(['e18']);
    expect(recE2.unordered.map((m) => m.event_id)).toEqual(['e20']);
    expect(recE2.excluded.map((e) => e.event_id)).toEqual(['e5']);

    const recE18 = projectRecurrence(snap, 'e18');
    expect(recE18.recurrence_count).toBe(0);
    expect(recE18.prior.map((m) => m.event_id)).toEqual(['e21', 'e2']);
    expect(recE18.later).toEqual([]);
    expect(recE18.unordered.map((m) => m.event_id)).toEqual(['e20']);

    const e2 = events.find((e) => e.event_id === 'e2')!;
    const e18 = events.find((e) => e.event_id === 'e18')!;
    const extraEvents: OracleEvent[] = [
      ...events,
      { ...e18, event_id: 'e30', run_id: 'r5', seq: 30, variant: 'variant-alt', occurred_at: '2026-01-02T10:00:00Z' },
      { ...e18, event_id: 'e31', run_id: 'r3', seq: 31, occurred_at: '2026-01-02T08:06:00Z' },
      { ...e18, event_id: 'e32', run_id: 'r6', seq: 32, parent_run_id: 'r1', occurred_at: '2026-01-01T00:01:00Z' },
      { ...e2, event_id: 'e33', run_id: 'r7', seq: 33, parent_run_id: null, parent_event_id: null, occurred_at: '2026-01-02T11:00:00Z' },
    ];
    const extraManifest: OracleFixtureManifest = {
      ...manifest,
      dictionary: [...manifest.dictionary, 'variant-alt'].sort(),
      releases: [
        ...manifest.releases,
        { event_id: 'e30', first_available_at: '2026-01-02T10:00:05Z', producer_stream: 'main' },
        { event_id: 'e31', first_available_at: '2026-01-02T08:06:05Z', producer_stream: 'main' },
        { event_id: 'e32', first_available_at: '2026-01-02T10:05:05Z', producer_stream: 'main' },
        { event_id: 'e33', first_available_at: '2026-01-02T11:00:05Z', producer_stream: 'main' },
      ],
    };
    const extraPolicy: OraclePolicy = { ...DEFAULT_FIXTURE_POLICY, dictionary: extraManifest.dictionary };
    const extraSnap = buildSnapshot(extraManifest, extraEvents, extraPolicy, {
      availableThrough: '2026-01-05T00:00:00Z',
    });
    const extraRec = projectRecurrence(extraSnap, 'e2');
    expect(extraRec.recurrence_count).toBe(1);
    expect(extraRec.later.map((m) => m.event_id)).toEqual(['e18']);
    expect(extraRec.unordered.map((m) => m.event_id)).toEqual(['e32', 'e33', 'e20']);
    expect(extraRec.excluded.map((e) => ({ id: e.event_id, reason: e.reason }))).toEqual([
      { id: 'e5', reason: 'same_run_retry' },
      { id: 'e31', reason: 'duplicate_run_or_provenance' },
    ]);
  });

  test('enforces skill application proof, bounded tree traversal, and partition isolation', () => {
    const { manifest, events } = loadEpisodeFixture(FIXTURE_DIR);

    const withUnprovedSkill: OracleEvent[] = [
      ...events,
      {
        schema_version: 'engineering-event/v1',
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        event_id: 'e40',
        producer_stream: 'main',
        seq: 40,
        occurred_at: '2026-01-01T14:30:00Z',
        kind: 'skill_event',
        status: 'completed',
        provenance: 'observed',
        run_id: 'r1',
        skill_id: 'skill-cache-fix',
        revision: events.find((e) => e.event_id === 'e13')!.revision,
        stage: 'applied',
        cited_event_ids: [],
        unknown_fields: ['step_id'],
      },
    ];
    const withUnprovedManifest: OracleFixtureManifest = {
      ...manifest,
      releases: [
        ...manifest.releases,
        { event_id: 'e40', first_available_at: '2026-01-01T14:30:05Z', producer_stream: 'main' },
      ],
    };
    const skillSnap = buildSnapshot(withUnprovedManifest, withUnprovedSkill, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-03T00:00:00Z',
    });
    const skills = projectSkills(skillSnap);
    expect(skills.applied.map((s) => s.event_id)).toEqual(['e13']);
    expect(skills.not_applied.map((s) => s.event_id)).toEqual(['e12', 'e40']);

    const baseSnap = buildSnapshot(manifest, events, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-03T00:00:00Z',
    });
    const capped = projectTree(baseSnap, 'r1', { maxDepth: 2, maxVisited: 3 });
    expect(capped.partial).toBe(true);
    expect(capped.visited).toBe(3);
    expect(capped.continuation).not.toBeNull();

    const e18 = events.find((e) => e.event_id === 'e18')!;
    const foreignEvents: OracleEvent[] = [
      ...events,
      { ...e18, event_id: 'e50', run_id: 'r50', room: 'staging', seq: 50 },
      { ...e18, event_id: 'e51', run_id: 'r51', project: 'other', seq: 51 },
      { ...e18, event_id: 'e52', run_id: 'r52', tenant: 'other', seq: 52 },
      { ...e18, event_id: 'e53', run_id: 'r53', source_id: 'other', seq: 53 },
      { ...e18, event_id: 'e54', run_id: 'r54', producer_stream: 'rogue', seq: 1 },
    ];
    const foreignManifest: OracleFixtureManifest = {
      ...manifest,
      releases: [
        ...manifest.releases,
        { event_id: 'e50', first_available_at: '2026-01-02T09:10:00Z', producer_stream: 'main' },
        { event_id: 'e51', first_available_at: '2026-01-02T09:10:00Z', producer_stream: 'main' },
        { event_id: 'e52', first_available_at: '2026-01-02T09:10:00Z', producer_stream: 'main' },
        { event_id: 'e53', first_available_at: '2026-01-02T09:10:00Z', producer_stream: 'main' },
        { event_id: 'e54', first_available_at: '2026-01-02T09:10:00Z', producer_stream: 'rogue' },
      ],
    };
    const isoSnap = buildSnapshot(foreignManifest, foreignEvents, DEFAULT_FIXTURE_POLICY, {
      availableThrough: '2026-01-03T00:00:00Z',
    });
    const isoTl = projectTimeline(isoSnap);
    expect(isoTl.counts.out_of_scope).toBe(5);
    const isoSerialized = JSON.stringify({
      timeline: isoTl,
      recurrence: projectRecurrence(isoSnap, 'e2'),
    });
    for (const id of ['e50', 'e51', 'e52', 'e53', 'e54']) {
      expect(isoSerialized).not.toContain(`"${id}"`);
    }
  });

  test('parseEventsJsonl rejects malformed lines and empty input gracefully', () => {
    expect(parseEventsJsonl('')).toEqual([]);
    expect(() => parseEventsJsonl('{not-json}\n')).toThrow();
  });
});
