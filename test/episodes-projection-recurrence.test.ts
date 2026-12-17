import { describe, expect, test } from 'bun:test';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import type { EpisodeObservation, EpisodeQuery } from '../src/core/episodes/types.ts';

const NOW = '2026-01-20T00:00:00Z';

function junitObs(overrides: Partial<EpisodeObservation> & { event_id: string }): EpisodeObservation {
  return {
    schema_version: 'engineering-event/v1',
    source_id: 'build',
    tenant: 'acme-example',
    project: 'demo',
    room: 'eng-room-1',
    producer_stream: 'ci-main',
    seq: 1,
    occurred_at: '2026-01-01T00:00:00Z',
    kind: 'test',
    status: 'failed',
    provenance: 'observed',
    run_id: 'id-run-a',
    tool: 'junit',
    error_code: 'test_failed',
    test_id: 'suite/cache::eviction',
    variant: 'linux-x64',
    cited_event_ids: [],
    unknown_fields: [],
    origin: 'junit',
    producer: 'ci-runner',
    principal: 'ci-example',
    verifier: false,
    input_id: 'inp-junit',
    first_available_at: '2026-01-01T00:05:00Z',
    redacted: false,
    ...overrides,
  };
}

function query(overrides: Partial<EpisodeQuery> = {}): EpisodeQuery {
  return {
    view: 'recurrence',
    source_id: 'build',
    project: 'demo',
    ...overrides,
  };
}

describe('episode recurrence classification and ordering proofs', () => {
  test('classifies A fails -> B successor passes -> C successor fails again, plus reverse query', () => {
    const a = junitObs({
      event_id: 'id-a',
      run_id: 'id-r-a',
      seq: 1,
      before_commit: 'c0',
      after_commit: 'c1',
      status: 'failed',
      occurred_at: '2026-01-01T01:00:00Z',
    });
    const bPass = junitObs({
      event_id: 'id-b',
      run_id: 'id-r-b',
      seq: 2,
      before_commit: 'c1',
      after_commit: 'c2',
      status: 'passed',
      error_code: undefined,
      occurred_at: '2026-01-01T02:00:00Z',
    });
    const cFail = junitObs({
      event_id: 'id-c',
      run_id: 'id-r-c',
      seq: 3,
      before_commit: 'c2',
      after_commit: 'c3',
      status: 'failed',
      occurred_at: '2026-01-01T03:00:00Z',
    });

    const fromA = projectEpisodes([a, bPass, cFail], query({ event: 'id-a' }), NOW);
    const aItem = fromA.items.find((i) => i.event_id === 'id-a')!;
    const cItem = fromA.items.find((i) => i.event_id === 'id-c')!;
    expect(aItem.recurrence_class).toBe('anchor');
    expect(cItem.recurrence_class).toBe('later');
    expect(aItem.recurrence_group?.later_event_ids).toEqual(['id-c']);
    expect(aItem.recurrence_group?.prior_event_ids).toEqual([]);
    expect(cItem.recurrence_group?.intermediate_event_ids).toEqual(['id-b']);
    expect(cItem.recurrence_group?.cited_event_ids).toEqual(['id-a', 'id-b', 'id-c']);

    const fromC = projectEpisodes([a, bPass, cFail], query({ event: 'id-c' }), NOW);
    const aRev = fromC.items.find((i) => i.event_id === 'id-a')!;
    const cRev = fromC.items.find((i) => i.event_id === 'id-c')!;
    expect(cRev.recurrence_class).toBe('anchor');
    expect(aRev.recurrence_class).toBe('prior');
    expect(cRev.recurrence_group?.prior_event_ids).toEqual(['id-a']);
    expect(cRev.recurrence_group?.later_event_ids).toEqual([]);
  });

  test('rejects parallel old checkout, unrelated arm variant, missing join, equal times, and job ordinal without revision', () => {
    const a = junitObs({
      event_id: 'id-a',
      run_id: 'id-r-a',
      producer_stream: 'stream-1',
      seq: 1,
      before_commit: 'c0',
      after_commit: 'c1',
      occurred_at: '2026-01-01T01:00:00Z',
    });
    const parallelOld = junitObs({
      event_id: 'id-old',
      run_id: 'id-r-old',
      producer_stream: 'stream-2',
      seq: 5,
      before_commit: 'c0',
      after_commit: 'c1',
      occurred_at: '2026-01-01T05:00:00Z',
      first_available_at: '2026-01-01T05:05:00Z',
    });
    const otherArm = junitObs({
      event_id: 'id-arm',
      run_id: 'id-r-arm',
      producer_stream: 'stream-1',
      seq: 2,
      before_commit: 'c1',
      after_commit: 'c2',
      variant: 'darwin-arm64',
      occurred_at: '2026-01-01T02:00:00Z',
    });
    const missingJoin = junitObs({
      event_id: 'id-nojoin',
      run_id: 'id-r-nojoin',
      producer_stream: 'stream-3',
      seq: 9,
      before_commit: undefined,
      after_commit: 'c99',
      occurred_at: '2026-01-01T09:00:00Z',
    });
    const equalTime = junitObs({
      event_id: 'id-eq',
      run_id: 'id-r-eq',
      producer_stream: 'stream-4',
      seq: 1,
      before_commit: undefined,
      after_commit: 'c88',
      occurred_at: '2026-01-01T01:00:00Z',
    });
    const ordinalOnly = junitObs({
      event_id: 'id-ord',
      run_id: 'id-r-ord',
      producer_stream: 'stream-1',
      seq: 10,
      before_commit: undefined,
      after_commit: undefined,
      occurred_at: '2026-01-01T10:00:00Z',
    });

    const res = projectEpisodes([a, parallelOld, otherArm, missingJoin, equalTime, ordinalOnly], query({ event: 'id-a' }), NOW);
    const byId = new Map(res.items.map((i) => [i.event_id, i]));
    expect(byId.has('id-arm')).toBe(false);
    expect(byId.get('id-old')!.recurrence_class).toBe('unordered');
    expect(byId.get('id-nojoin')!.recurrence_class).toBe('unordered');
    expect(byId.get('id-eq')!.recurrence_class).toBe('unordered');
    expect(byId.get('id-ord')!.recurrence_class).toBe('unordered');
    expect(byId.get('id-a')!.recurrence_group?.later_event_ids).toEqual([]);
  });

  test('handles late-arriving old results, certified serial order with revision evidence, and contradictory order', () => {
    const lateOld = junitObs({
      event_id: 'id-old-late',
      args: { certified_serial: true },
      run_id: 'id-r1',
      producer_stream: 'ci-serial',
      seq: 1,
      before_commit: 'c0',
      after_commit: 'c1',
      occurred_at: '2026-01-01T01:00:00Z',
      first_available_at: '2026-01-05T00:00:00Z',
    });
    const newerEarlyIngest = junitObs({
      event_id: 'id-new-early',
      args: { certified_serial: true },
      run_id: 'id-r2',
      producer_stream: 'ci-serial',
      seq: 2,
      before_commit: undefined,
      after_commit: 'c2',
      occurred_at: '2026-01-01T02:00:00Z',
      first_available_at: '2026-01-01T02:05:00Z',
    });
    const resSerial = projectEpisodes([newerEarlyIngest, lateOld], query({ event: 'id-old-late' }), NOW);
    expect(resSerial.items.find((i) => i.event_id === 'id-new-early')!.recurrence_class).toBe('later');
    const uncertified = projectEpisodes([{ ...newerEarlyIngest, args: {} }, lateOld], query({ event: 'id-old-late' }), NOW);
    expect(uncertified.items.find(i => i.event_id === 'id-new-early')!.recurrence_class).toBe('unordered');

    const contraA = junitObs({
      event_id: 'id-ca',
      args: { certified_serial: true },
      run_id: 'id-rca',
      producer_stream: 'ci-bad',
      seq: 1,
      before_commit: 'c1',
      after_commit: 'c2',
      occurred_at: '2026-01-01T01:00:00Z',
    });
    const contraB = junitObs({
      event_id: 'id-cb',
      args: { certified_serial: true },
      run_id: 'id-rcb',
      producer_stream: 'ci-bad',
      seq: 2,
      before_commit: 'c0',
      after_commit: 'c1',
      occurred_at: '2026-01-01T02:00:00Z',
    });
    const resContra = projectEpisodes([contraA, contraB], query({ event: 'id-ca' }), NOW);
    const cbItem = resContra.items.find((i) => i.event_id === 'id-cb')!;
    expect(cbItem.recurrence_class).toBe('unordered');
    expect(cbItem.recurrence_group?.order_conflict).toBe(true);
    expect(resContra.gaps.order_conflict).toBeGreaterThanOrEqual(1);
  });

  test('excludes same-run retries and nulls, treats skill revision as context, and supports explicit regression edge', () => {
    const a = junitObs({
      event_id: 'id-a',
      run_id: 'id-r1',
      seq: 1,
      before_commit: 'c0',
      after_commit: 'c1',
      skill_id: 'sk-fix',
      revision: 'sk-v1',
    });
    const sameRunRetry = junitObs({
      event_id: 'id-retry',
      run_id: 'id-r1',
      seq: 2,
      attempt: 2,
      retry_of: 'id-a',
      after_commit: 'c1',
    });
    const nullRun = junitObs({
      event_id: 'id-null-run',
      run_id: null,
      seq: 3,
      before_commit: 'c1',
      after_commit: 'c2',
    });
    const fix = junitObs({
      event_id: 'id-fix',
      kind: 'correction',
      run_id: 'id-r2',
      seq: 4,
      target_id: 'id-a',
      status: 'passed',
      error_code: undefined,
      before_commit: 'c1',
      after_commit: 'c2',
    });
    const laterSkillChanged = junitObs({
      event_id: 'id-c',
      run_id: 'id-r3',
      seq: 5,
      before_commit: 'c2',
      after_commit: 'c3',
      skill_id: 'sk-fix',
      revision: 'sk-v2',
    });
    const regEdge = junitObs({
      event_id: 'id-reg-edge',
      kind: 'regression_link',
      run_id: 'id-r3',
      seq: 6,
      target_id: 'id-a',
      cited_event_ids: ['id-a', 'id-fix', 'id-c'],
      status: 'failed',
      after_commit: 'c3',
    });

    const res = projectEpisodes([a, sameRunRetry, nullRun, fix, laterSkillChanged, regEdge], query({ event: 'id-a' }), NOW);
    const byId = new Map(res.items.map((i) => [i.event_id, i]));
    expect(byId.has('id-retry')).toBe(false);
    expect(byId.has('id-null-run')).toBe(false);
    const cItem = byId.get('id-c')!;
    expect(cItem.recurrence_class).toBe('later');
    expect(cItem.recurrence_group?.match_type).toBe('both');
    expect(cItem.recurrence_group?.intermediate_event_ids).toContain('id-fix');
    expect(cItem.recurrence_group?.context_changes).toContain('skill_revision:sk-fix:sk-v1->sk-v2');

    const byCorr = projectEpisodes([a, fix, laterSkillChanged], query({ event: 'id-fix' }), NOW);
    expect(byCorr.items.find((i) => i.event_id === 'id-fix')!.recurrence_class).toBe('anchor');
    expect(byCorr.items.find((i) => i.event_id === 'id-c')!.recurrence_class).toBe('later');
  });

  test('enforces exact unit matching for experiment metric recurrence without unit conversion', () => {
    const e1 = junitObs({
      event_id: 'id-m1',
      origin: 'portable',
      kind: 'experiment_attempt',
      run_id: 'id-r1',
      test_id: undefined,
      experiment_id: 'exp-lat',
      tool: 'bench',
      error_code: 'slo_breach',
      measurement: 250,
      unit: 'ms',
      before_commit: 'c0',
      after_commit: 'c1',
    });
    const e2SameUnit = junitObs({
      event_id: 'id-m2',
      origin: 'portable',
      kind: 'experiment_attempt',
      run_id: 'id-r2',
      test_id: undefined,
      experiment_id: 'exp-lat',
      tool: 'bench',
      error_code: 'slo_breach',
      measurement: 300,
      unit: 'ms',
      before_commit: 'c1',
      after_commit: 'c2',
    });
    const e3DiffUnit = junitObs({
      event_id: 'id-m3',
      origin: 'portable',
      kind: 'experiment_attempt',
      run_id: 'id-r3',
      test_id: undefined,
      experiment_id: 'exp-lat',
      tool: 'bench',
      error_code: 'slo_breach',
      measurement: 0.3,
      unit: 's',
      before_commit: 'c1',
      after_commit: 'c3',
    });

    const res = projectEpisodes([e1, e2SameUnit, e3DiffUnit], query({ event: 'id-m1' }), NOW);
    expect(res.items.map((i) => i.event_id)).toEqual(['id-m1', 'id-m2']);
    expect(res.items.find((i) => i.event_id === 'id-m2')!.recurrence_class).toBe('later');
  });

  test('projects full lifecycle: delegate -> tool fail -> experiment reject -> correction pass -> verifier contradicts -> regression -> skill change -> recurrence', () => {
    const rows: EpisodeObservation[] = [
      junitObs({
        event_id: 'id-e1-run',
        origin: 'portable',
        kind: 'run',
        run_id: 'id-r1',
        status: 'running',
        test_id: undefined,
        tool: undefined,
        error_code: undefined,
        worker_id: 'w-parent',
        principal: 'alice-example',
        seq: 1,
        occurred_at: '2026-01-01T00:00:00Z',
      }),
      junitObs({
        event_id: 'id-e2-del',
        origin: 'portable',
        kind: 'delegation',
        run_id: 'id-r2',
        parent_run_id: 'id-r1',
        parent_event_id: 'id-e1-run',
        status: 'running',
        test_id: undefined,
        tool: undefined,
        error_code: undefined,
        worker_id: 'w-child',
        principal: 'alice-example',
        seq: 2,
        occurred_at: '2026-01-01T00:01:00Z',
      }),
      junitObs({
        event_id: 'id-e3-fail',
        origin: 'junit',
        kind: 'test',
        run_id: 'id-r2',
        parent_event_id: 'id-e2-del',
        status: 'failed',
        tool: 'junit',
        error_code: 'test_failed',
        test_id: 'suite/lock::retry',
        before_commit: 'c0',
        after_commit: 'c1',
        skill_id: 'sk-lock',
        revision: 'v1',
        worker_id: 'w-child',
        principal: 'alice-example',
        seq: 3,
        occurred_at: '2026-01-01T00:02:00Z',
      }),
      junitObs({
        event_id: 'id-e4-exp',
        origin: 'portable',
        kind: 'experiment_attempt',
        run_id: 'id-r2',
        parent_event_id: 'id-e3-fail',
        experiment_id: 'exp-lock-backoff',
        status: 'discarded',
        test_id: undefined,
        tool: 'bench',
        error_code: 'p95_regression',
        measurement: 410,
        unit: 'ms',
        reason: 'exceeds_latency_budget',
        worker_id: 'w-child',
        principal: 'alice-example',
        seq: 4,
        occurred_at: '2026-01-01T00:03:00Z',
      }),
      junitObs({
        event_id: 'id-e5-corr',
        origin: 'portable',
        kind: 'correction',
        run_id: 'id-r3',
        parent_run_id: 'id-r2',
        target_id: 'id-e3-fail',
        cited_event_ids: ['id-e3-fail', 'id-e4-exp'],
        status: 'passed',
        test_id: 'suite/lock::retry',
        tool: undefined,
        error_code: undefined,
        artifact_hash: 'sha256-fix-c2',
        before_commit: 'c1',
        after_commit: 'c2',
        applicability: 'linux-x64',
        valid_until: '2026-02-01T00:00:00Z', // expiry-clock-ok: evaluated against injected fixed asOf clock
        worker_id: 'w-child',
        principal: 'alice-example',
        seq: 5,
        occurred_at: '2026-01-01T00:04:00Z',
      }),
      junitObs({
        event_id: 'id-e6-contra',
        origin: 'portable',
        kind: 'verification',
        run_id: 'id-r4',
        target_id: 'id-e5-corr',
        cited_event_ids: ['id-e5-corr'],
        status: 'failed',
        verdict: 'contradicts',
        test_id: 'suite/lock::retry',
        tool: undefined,
        error_code: undefined,
        artifact_hash: 'sha256-fix-c2',
        verifier_id: 'independent-ci',
        verifier: true,
        worker_id: 'w-verifier',
        principal: 'verifier-example',
        seq: 6,
        occurred_at: '2026-01-01T00:05:00Z',
      }),
      junitObs({
        event_id: 'id-e7-skill',
        origin: 'portable',
        kind: 'skill_event',
        run_id: 'id-r5',
        status: 'ok',
        test_id: undefined,
        tool: undefined,
        error_code: undefined,
        skill_id: 'sk-lock',
        revision: 'v2',
        stage: 'applied',
        step_id: 'step-apply-1',
        seq: 7,
        occurred_at: '2026-01-01T00:06:00Z',
      }),
      junitObs({
        event_id: 'id-e8-recur',
        origin: 'junit',
        kind: 'test',
        run_id: 'id-r5',
        status: 'failed',
        tool: 'junit',
        error_code: 'test_failed',
        test_id: 'suite/lock::retry',
        before_commit: 'c2',
        after_commit: 'c3',
        worker_id: 'w-ci',
        principal: 'ci-example',
        seq: 8,
        occurred_at: '2026-01-01T00:07:00Z',
      }),
      junitObs({
        event_id: 'id-e9-reg',
        origin: 'portable',
        kind: 'regression_link',
        run_id: 'id-r5',
        target_id: 'id-e3-fail',
        cited_event_ids: ['id-e3-fail', 'id-e5-corr', 'id-e8-recur'],
        status: 'failed',
        test_id: undefined,
        tool: undefined,
        error_code: undefined,
        after_commit: 'c3',
        seq: 9,
        occurred_at: '2026-01-01T00:08:00Z',
      }),
    ];

    const tree = projectEpisodes(rows, { view: 'tree', source_id: 'build', project: 'demo', run: 'id-r1' }, NOW);
    expect(tree.items.map((i) => i.event_id)).toEqual(['id-e1-run', 'id-e2-del', 'id-e3-fail', 'id-e4-exp']);
    const evView = projectEpisodes(rows, { view: 'event', source_id: 'build', project: 'demo', event: 'id-e5-corr' }, NOW);
    const corr = evView.items[0]!;
    expect(corr.status).toBe('passed');
    expect(corr.disputed).toBe(true);
    expect(corr.verification_state).toBe('contradicted');
    expect(corr.contradicting_event_ids).toEqual(['id-e6-contra']);
    expect(corr.applicability_status).toBe('applicable');

    const rec = projectEpisodes(rows, query({ event: 'id-e3-fail' }), NOW);
    const e3 = rec.items.find((i) => i.event_id === 'id-e3-fail')!;
    const e8 = rec.items.find((i) => i.event_id === 'id-e8-recur')!;
    expect(e3.recurrence_class).toBe('anchor');
    expect(e8.recurrence_class).toBe('later');
    expect(e8.recurrence_group?.match_type).toBe('both');
    expect(e8.recurrence_group?.intermediate_event_ids).toContain('id-e5-corr');
    expect(e8.recurrence_group?.context_changes).toContain('skill_revision:sk-lock:v1->v2');
  });
});
