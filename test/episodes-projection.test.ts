import { describe, expect, test } from 'bun:test';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import type { EpisodeObservation, EpisodeQuery } from '../src/core/episodes/types.ts';

const NOW = '2026-01-10T00:00:00Z';

function obs(overrides: Partial<EpisodeObservation> & { event_id: string }): EpisodeObservation {
  return {
    schema_version: 'engineering-event/v1',
    source_id: 'build',
    tenant: 'acme-example',
    project: 'demo',
    room: 'eng-room-1',
    producer_stream: 'stream-1',
    seq: 1,
    occurred_at: '2026-01-01T00:00:00Z',
    kind: 'tool_result',
    status: 'ok',
    provenance: 'observed',
    run_id: 'id-run-1',
    cited_event_ids: [],
    unknown_fields: [],
    origin: 'portable',
    producer: 'prod-a',
    principal: 'alice-example',
    verifier: false,
    input_id: 'inp-1',
    first_available_at: '2026-01-01T00:00:05Z',
    redacted: false,
    ...overrides,
  };
}

function query(overrides: Partial<EpisodeQuery> = {}): EpisodeQuery {
  return {
    view: 'timeline',
    source_id: 'build',
    project: 'demo',
    ...overrides,
  };
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const arr = [...items];
  let state = seed >>> 0;
  for (let i = arr.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

describe('projectEpisodes core views, filters, scope, and deterministic sort', () => {
  test('enforces total sort tuple and is invariant across input permutations', () => {
    const rows: EpisodeObservation[] = [
      obs({ event_id: 'id-e4', occurred_at: null, producer_stream: 's-b', seq: 1 }),
      obs({ event_id: 'id-e3', occurred_at: null, producer_stream: 's-a', seq: null }),
      obs({ event_id: 'id-e2', occurred_at: '2026-01-02T00:00:00Z', producer_stream: 's-a', seq: 2 }),
      obs({ event_id: 'id-e1b', occurred_at: '2026-01-01T00:00:00Z', producer_stream: 's-a', seq: 1 }),
      obs({ event_id: 'id-e1a', occurred_at: '2026-01-01T00:00:00Z', producer_stream: 's-a', seq: 1 }),
      obs({ event_id: 'id-e1c', occurred_at: '2026-01-01T00:00:00Z', producer_stream: 's-a', seq: null }),
      obs({ event_id: 'id-e1d', occurred_at: '2026-01-01T00:00:00Z', producer_stream: 's-b', seq: 1 }),
    ];

    const baseline = projectEpisodes(rows, query(), NOW);
    expect(baseline.items.map((item) => item.event_id)).toEqual([
      'id-e1a',
      'id-e1b',
      'id-e1c',
      'id-e1d',
      'id-e2',
      'id-e3',
      'id-e4',
    ]);
    expect(baseline.partial).toBe(false);

    for (let seed = 1; seed <= 10; seed++) {
      const shuffled = seededShuffle(rows, seed);
      const res = projectEpisodes(shuffled, query(), NOW);
      expect(res).toEqual(baseline);
    }
  });

  test('applies exact field filters and excludes null occurred_at when time bounded', () => {
    const rows: EpisodeObservation[] = [
      obs({
        event_id: 'id-1',
        run_id: 'id-r1',
        tool: 'bash',
        skill_id: 'sk-deploy',
        revision: 'rev-1',
        status: 'failed',
        experiment_id: 'exp-1',
        error_code: 'exit_2',
        occurred_at: '2026-01-02T12:00:00Z',
      }),
      obs({
        event_id: 'id-2',
        run_id: 'id-r2',
        tool: 'bash',
        skill_id: 'sk-deploy',
        revision: 'rev-2',
        status: 'passed',
        experiment_id: 'exp-2',
        occurred_at: '2026-01-05T12:00:00Z',
      }),
      obs({
        event_id: 'id-3',
        run_id: 'id-r1',
        tool: 'bash',
        status: 'failed',
        occurred_at: null,
      }),
    ];

    const filtered = projectEpisodes(
      rows,
      query({
        view: 'search',
        run: 'id-r1',
        tool: 'bash',
        skill: 'sk-deploy',
        revision: 'rev-1',
        outcome: 'failed',
        experiment: 'exp-1',
        term: 'exit_2',
        since: '2026-01-02T00:00:00Z',
        until: '2026-01-03T00:00:00Z',
      }),
      NOW,
    );
    expect(filtered.items.map((item) => item.event_id)).toEqual(['id-1']);
    expect(filtered.partial).toBe(false);

    const timeBounded = projectEpisodes(
      rows,
      query({
        run: 'id-r1',
        tool: 'bash',
        outcome: 'failed',
        since: '2026-01-02T00:00:00Z',
        until: '2026-01-03T00:00:00Z',
      }),
      NOW,
    );
    expect(timeBounded.items.map((item) => item.event_id)).toEqual(['id-1']);
    expect(timeBounded.partial).toBe(true);
    expect(timeBounded.gaps.null_occurred_at_excluded).toBe(1);

    const tokenHit = projectEpisodes(rows, query({ view: 'search', term: 'exit' }), NOW);
    expect(tokenHit.items.map((item) => item.event_id)).toEqual(['id-1']);
    const noMidWordSubstr = projectEpisodes(rows, query({ view: 'search', term: 'exi' }), NOW);
    expect(noMidWordSubstr.items).toEqual([]);
  });

  test('isolates sources, projects, tenants, and rooms across joins and citations', () => {
    const rows: EpisodeObservation[] = [
      obs({ event_id: 'id-local', source_id: 'build', project: 'demo', room: 'room-a', status: 'passed', artifact_hash: 'h1', worker_id: 'w1' }),
      obs({
        event_id: 'id-other-room-verif',
        source_id: 'build',
        project: 'demo',
        room: 'room-b',
        kind: 'verification',
        target_id: 'id-local',
        verdict: 'contradicts',
        artifact_hash: 'h1',
        principal: 'verifier-example',
        worker_id: 'w2',
        verifier: true,
      }),
      obs({
        event_id: 'id-other-project',
        source_id: 'build',
        project: 'other',
        room: 'room-a',
        status: 'failed',
      }),
      obs({
        event_id: 'id-other-source',
        source_id: 'other-src',
        project: 'demo',
        room: 'room-a',
        status: 'failed',
      }),
    ];

    const res = projectEpisodes(rows, query({ view: 'event', event: 'id-local' }), NOW);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.disputed).toBe(false);
    expect(res.items[0]!.contradicting_event_ids).toEqual([]);
    expect(res.items[0]!.verification_state).toBe('unknown');
  });
});

describe('conflicts and cross-producer reconciliation', () => {
  test('overlap, reversal and repeated deliveries do not verify or multiply failures; ambiguous calls are not repeats', () => {
    const base = obs({
      event_id: 'id-old', origin: 'openclaw-file', session_id: 'id-s', call_id: 'id-old-call',
      run_id: 'id-r1', worker_id: 'id-worker', status: 'error', tool: 'bash', error_code: 'tool_failed',
      test_id: 'expiry', after_commit: 'a',
    });
    const fix = obs({ event_id: 'id-fix', kind: 'correction', status: 'passed', target_id: base.event_id,
      before_commit: 'a', after_commit: 'b', run_id: 'id-r2', worker_id: 'id-worker' });
    const check = obs({ event_id: 'id-check', kind: 'verification', status: 'passed', verdict: 'supports',
      target_id: fix.event_id, after_commit: 'b', run_id: 'id-check-run', worker_id: 'id-checker',
      verifier: true, principal: 'checker', cited_event_ids: [fix.event_id] });
    const later = { ...base, event_id: 'id-later', run_id: 'id-r3', call_id: 'id-later-call', before_commit: 'b', after_commit: 'c' };
    const other = { ...later, event_id: 'id-other', call_id: 'id-other-call' };
    const gateway = { ...later, origin: 'openclaw-gateway' as const, event_id: 'id-gw', principal: 'second', verifier: true };
    const read = (rows: EpisodeObservation[]) => projectEpisodes(rows, query({ view: 'recurrence', event: base.event_id }), NOW);
    const rows = [base, fix, check, later, other];
    for (const delivery of [rows, [...rows, gateway], [gateway, ...rows, ...rows, gateway].reverse()]) {
      const timeline = projectEpisodes(delivery, query(), NOW);
      expect(timeline.items).toHaveLength(5);
      expect(timeline.items.filter(i => i.verification_state === 'verified_independent').map(i => i.event_id).sort()).toEqual([check.event_id, fix.event_id]);
      expect(timeline.items.find(i => i.call_id === later.call_id)!.verified_by).toHaveLength(0);
      expect(read(delivery).items.filter(i => i.recurrence_class === 'later')).toHaveLength(1);
    }
    const ambiguous = [base, fix, later, gateway, { ...later, event_id: 'id-uncertain' }];
    expect(read(ambiguous).items.filter(i => i.recurrence_class === 'later')).toHaveLength(0);
    const dispute = [base, fix, later, { ...gateway, status: 'ok' as const }];
    expect(read(dispute).items.filter(i => i.recurrence_class === 'later')).toHaveLength(0);
    for (const missing of [{ call_id: null }, { session_id: null }]) {
      expect(read([base, fix, { ...later, ...missing }]).items.filter(i => i.recurrence_class === 'later')).toHaveLength(0);
    }
  });

  test('preserves conflicting same-event_id observations without last-write wins', () => {
    const rows: EpisodeObservation[] = [
      obs({
        event_id: 'id-same',
        input_id: 'inp-a',
        status: 'ok',
        tool_exit_ok: true,
        first_available_at: '2026-01-01T00:00:01Z',
      }),
      obs({
        event_id: 'id-same',
        input_id: 'inp-b',
        status: 'error',
        tool_exit_ok: false,
        error_code: 'boom',
        first_available_at: '2026-01-01T00:00:09Z',
      }),
    ];

    const res = projectEpisodes(rows, query({ view: 'event', event: 'id-same' }), NOW);
    expect(res.items).toHaveLength(2);
    expect(res.items.map((item) => item.status).sort()).toEqual(['error', 'ok']);
    expect(res.items.every((item) => item.conflict === true)).toBe(true);
    expect(res.items.every((item) => item.disputed === true)).toBe(true);
    expect(res.items[0]!.conflict_fields).toContain('status');
    expect(res.items[0]!.conflict_fields).toContain('tool_exit_ok');
    expect(res.gaps.observation_conflict).toBe(1);
  });

  test('reconciles unique file and gateway observations into one action while retaining both citations', () => {
    const fileObs = obs({
      event_id: 'id-file-1',
      origin: 'openclaw-file',
      producer: 'oc-prod-1',
      input_id: 'inp-file',
      session_id: 'id-sess-1',
      call_id: 'id-call-1',
      kind: 'tool_result',
      attempt: 1,
      tool: 'bash',
      status: 'unknown',
      args: { timeout: 30 },
      occurred_at: '2026-01-01T01:00:00Z',
    });
    const gwObs = obs({
      event_id: 'id-gw-1',
      origin: 'openclaw-gateway',
      producer: 'oc-prod-1',
      input_id: 'inp-gw',
      session_id: 'id-sess-1',
      call_id: 'id-call-1',
      kind: 'tool_result',
      attempt: 1,
      tool: 'bash',
      status: 'error',
      error_code: 'exit_1',
      tool_exit_ok: false,
      occurred_at: '2026-01-01T01:00:01Z',
    });

    const fwd = projectEpisodes([fileObs, gwObs], query(), NOW);
    const rev = projectEpisodes([gwObs, fileObs], query(), NOW);
    expect(fwd).toEqual(rev);
    expect(fwd.items).toHaveLength(1);
    const merged = fwd.items[0]!;
    expect(merged.reconciliation_status).toBe('reconciled');
    expect(merged.reconciled_event_ids).toEqual(['id-file-1', 'id-gw-1']);
    expect(merged.status).toBe('error');
    expect(merged.error_code).toBe('exit_1');
    expect(merged.args).toEqual({ timeout: 30 });
    expect(merged.conflict).toBe(false);

    const byGwId = projectEpisodes([fileObs, gwObs], query({ view: 'event', event: 'id-gw-1' }), NOW);
    expect(byGwId.items).toHaveLength(1);
    expect(byGwId.items[0]!.reconciled_event_ids).toEqual(['id-file-1', 'id-gw-1']);
  });

  test('excludes ambiguous merges and preserves conflicting file+gateway observations', () => {
    const rows: EpisodeObservation[] = [
      obs({
        event_id: 'id-amb-f1',
        origin: 'openclaw-file',
        producer: 'oc-1',
        session_id: 'id-s1',
        call_id: 'id-c1',
        kind: 'tool_call',
        tool: 'bash',
      }),
      obs({
        event_id: 'id-amb-f2',
        origin: 'openclaw-file',
        producer: 'oc-1',
        session_id: 'id-s1',
        call_id: 'id-c1',
        kind: 'tool_call',
        tool: 'bash',
      }),
      obs({
        event_id: 'id-amb-g1',
        origin: 'openclaw-gateway',
        producer: 'oc-1',
        session_id: 'id-s1',
        call_id: 'id-c1',
        kind: 'tool_call',
        tool: 'bash',
      }),
      obs({
        event_id: 'id-conf-f',
        origin: 'openclaw-file',
        producer: 'oc-1',
        session_id: 'id-s2',
        call_id: 'id-c2',
        kind: 'tool_result',
        tool: 'bash',
        status: 'ok',
        tool_exit_ok: true,
      }),
      obs({
        event_id: 'id-conf-g',
        origin: 'openclaw-gateway',
        producer: 'oc-1',
        session_id: 'id-s2',
        call_id: 'id-c2',
        kind: 'tool_result',
        tool: 'bash',
        status: 'error',
        tool_exit_ok: false,
      }),
    ];

    const res = projectEpisodes(rows, query(), NOW);
    expect(res.items).toHaveLength(5);
    expect(res.gaps.ambiguous_reconciliation).toBe(1);
    expect(res.gaps.reconciliation_conflict).toBe(1);
    const ambItems = res.items.filter((i) => i.event_id.startsWith('id-amb-'));
    expect(ambItems.every((i) => i.reconciliation_status === 'ambiguous')).toBe(true);
    const confItems = res.items.filter((i) => i.event_id.startsWith('id-conf-'));
    expect(confItems.every((i) => i.reconciliation_status === 'conflict' && i.conflict && i.disputed)).toBe(true);
  });

  test('prefers committed Capy observation over result.provisional=true frame with same event_id without conflict', () => {
    const provisional = obs({
      event_id: 'id-capy-call-1',
      origin: 'capy',
      kind: 'tool_call',
      status: 'running',
      tool: 'bash',
      result: { provisional: true },
      first_available_at: '2026-01-01T00:00:01Z',
    });
    const committed = obs({
      event_id: 'id-capy-call-1',
      origin: 'capy',
      kind: 'tool_call',
      status: 'ok',
      tool: 'bash',
      tool_exit_ok: true,
      duration_ms: 420,
      first_available_at: '2026-01-01T00:00:03Z',
    });

    const fwd = projectEpisodes([provisional, committed], query({ view: 'event', event: 'id-capy-call-1' }), NOW);
    const rev = projectEpisodes([committed, provisional], query({ view: 'event', event: 'id-capy-call-1' }), NOW);
    expect(fwd).toEqual(rev);
    expect(fwd.items).toHaveLength(1);
    expect(fwd.items[0]!.status).toBe('ok');
    expect(fwd.items[0]!.tool_exit_ok).toBe(true);
    expect(fwd.items[0]!.provisional_superseded).toBe(true);
    expect(fwd.items[0]!.conflict).toBe(false);
    expect(fwd.gaps.observation_conflict).toBeUndefined();

    const provisionalOnly = projectEpisodes([provisional], query({ view: 'event', event: 'id-capy-call-1' }), NOW);
    expect(provisionalOnly.items).toHaveLength(1);
    expect(provisionalOnly.items[0]!.status).toBe('running');
    expect(provisionalOnly.items[0]!.provisional_superseded).toBe(false);
  });

  test('does not reconcile when physical session_id is missing', () => {
    const rows: EpisodeObservation[] = [
      obs({ event_id: 'id-f', origin: 'openclaw-file', producer: 'oc-1', session_id: null, call_id: 'id-c1', kind: 'tool_call' }),
      obs({ event_id: 'id-g', origin: 'openclaw-gateway', producer: 'oc-1', session_id: null, call_id: 'id-c1', kind: 'tool_call' }),
    ];
    const res = projectEpisodes(rows, query(), NOW);
    expect(res.items).toHaveLength(2);
    expect(res.items.every((i) => i.reconciliation_status === 'none')).toBe(true);
  });
});

describe('derived provenance, transitive invalidation, and inactive link removal', () => {
  test('suppresses derived rows on missing citations, transitive invalidation, cycles, and depth caps while keeping applicability-expired evidence visible', () => {
    const rows: EpisodeObservation[] = [
      obs({ event_id: 'id-base', provenance: 'observed', status: 'ok' }),
      obs({ event_id: 'id-expired-concl', provenance: 'observed', status: 'passed', valid_until: '2026-01-05T00:00:00Z' }), // expiry-clock-ok: evaluated against injected NOW constant
      obs({ event_id: 'id-d-empty', provenance: 'derived', cited_event_ids: [] }),
      obs({ event_id: 'id-d-missing', provenance: 'derived', cited_event_ids: ['id-gone'] }),
      obs({ event_id: 'id-d-transitive', provenance: 'derived', cited_event_ids: ['id-d-missing'] }),
      obs({ event_id: 'id-d-from-expired', provenance: 'derived', cited_event_ids: ['id-expired-concl'] }),
      obs({ event_id: 'id-d-cyc-a', provenance: 'derived', cited_event_ids: ['id-d-cyc-b'] }),
      obs({ event_id: 'id-d-cyc-b', provenance: 'derived', cited_event_ids: ['id-d-cyc-a'] }),
      obs({ event_id: 'id-d-valid', provenance: 'derived', cited_event_ids: ['id-base'] }),
      obs({ event_id: 'id-obs-dangling', provenance: 'observed', parent_event_id: 'id-gone', cited_event_ids: ['id-base', 'id-gone', 'id-d-missing'] }),
    ];

    const res = projectEpisodes(rows, query(), NOW);
    const ids = res.items.map((i) => i.event_id);
    expect(ids).toEqual(['id-base', 'id-d-from-expired', 'id-d-valid', 'id-expired-concl', 'id-obs-dangling']);
    expect(res.items.find((i) => i.event_id === 'id-expired-concl')!.applicability_status).toBe('expired');
    expect(res.partial).toBe(true);
    expect(res.gaps.derived_missing_citation).toBe(1);
    expect(res.gaps.missing_citation).toBeGreaterThanOrEqual(2);
    expect(res.gaps.cyclic_citation).toBe(2);

    const dangling = res.items.find((i) => i.event_id === 'id-obs-dangling')!;
    expect(dangling.cited_event_ids).toEqual(['id-base']);
    expect(dangling.parent_event_id).toBeNull();
    expect(dangling.has_missing_evidence).toBe(true);
  });

  test('suppresses derived citation chain exceeding depth 8', () => {
    const rows: EpisodeObservation[] = [obs({ event_id: 'id-leaf', provenance: 'observed' })];
    let prev = 'id-leaf';
    for (let i = 1; i <= 9; i++) {
      const id = `id-chain-${i}`;
      rows.push(obs({ event_id: id, provenance: 'derived', cited_event_ids: [prev], seq: i + 1 }));
      prev = id;
    }

    const res = projectEpisodes(rows, query(), NOW);
    const ids = new Set(res.items.map((i) => i.event_id));
    expect(ids.has('id-chain-8')).toBe(true);
    expect(ids.has('id-chain-9')).toBe(false);
    expect(res.partial).toBe(true);
    expect(res.gaps.traversal_budget_exceeded).toBeGreaterThanOrEqual(1);
  });
});

describe('approved post-review acceptance checks: contradiction, applicability expiry, and evidence removal', () => {
  const evidence = obs({
    event_id: 'id-ev-1',
    kind: 'test',
    status: 'passed',
    test_id: 't-auth',
    artifact_hash: 'sha256-abc',
    worker_id: 'worker-a',
    principal: 'alice-example',
    occurred_at: '2026-01-01T00:00:00Z',
  });
  const conclusion = obs({
    event_id: 'id-concl-1',
    kind: 'correction',
    status: 'passed',
    test_id: 't-auth',
    artifact_hash: 'sha256-abc',
    worker_id: 'worker-a',
    principal: 'alice-example',
    applicability: 'linux-x64-pglite',
    valid_until: '2026-01-05T00:00:00Z', // expiry-clock-ok: evaluated against injected fixed asOf timestamps
    cited_event_ids: ['id-ev-1'],
    occurred_at: '2026-01-01T01:00:00Z',
  });
  const supportVerif = obs({
    event_id: 'id-verif-ok',
    kind: 'verification',
    status: 'ok',
    target_id: 'id-concl-1',
    verifier_id: 'ci-verifier-1',
    verdict: 'supports',
    test_id: 't-auth',
    artifact_hash: 'sha256-abc',
    worker_id: 'worker-v1',
    principal: 'verifier-a-example',
    verifier: true,
    cited_event_ids: ['id-concl-1'],
    occurred_at: '2026-01-01T02:00:00Z',
  });
  const dependentClaim = obs({
    event_id: 'id-claim-2',
    kind: 'experiment_attempt',
    status: 'passed',
    provenance: 'agent_reported',
    experiment_id: 'exp-auth',
    cited_event_ids: ['id-concl-1'],
    occurred_at: '2026-01-01T03:00:00Z',
  });
  const transitiveClaim = obs({
    event_id: 'id-claim-3',
    kind: 'correction',
    status: 'completed',
    provenance: 'agent_reported',
    cited_event_ids: ['id-claim-2'],
    occurred_at: '2026-01-01T04:00:00Z',
  });
  const derivedFromConclusion = obs({
    event_id: 'id-derived-1',
    kind: 'artifact',
    status: 'ok',
    provenance: 'derived',
    cited_event_ids: ['id-concl-1'],
    occurred_at: '2026-01-01T05:00:00Z',
  });
  const contradictVerif = obs({
    event_id: 'id-verif-no',
    kind: 'verification',
    status: 'failed',
    target_id: 'id-concl-1',
    verifier_id: 'ci-verifier-2',
    verdict: 'contradicts',
    test_id: 't-auth',
    artifact_hash: 'sha256-abc',
    worker_id: 'worker-v2',
    principal: 'verifier-b-example',
    verifier: true,
    cited_event_ids: ['id-concl-1'],
    occurred_at: '2026-01-02T00:00:00Z',
  });

  test('replays before contradiction, after contradiction, after applicability expiry, and after evidence removal', () => {
    const beforeNow = '2026-01-03T00:00:00Z';
    const before = projectEpisodes([evidence, conclusion, supportVerif, dependentClaim, transitiveClaim, derivedFromConclusion], query(), beforeNow);
    const c1Before = before.items.find((i) => i.event_id === 'id-concl-1')!;
    const c2Before = before.items.find((i) => i.event_id === 'id-claim-2')!;
    expect(c1Before.disputed).toBe(false);
    expect(c1Before.verification_state).toBe('verified_independent');
    expect(c1Before.applicability_status).toBe('applicable');
    expect(c1Before.applicability_conditions).toBe('linux-x64-pglite');
    expect(c1Before.applicability_valid_until).toBe('2026-01-05T00:00:00Z');
    expect(c1Before.verified_by).toHaveLength(1);
    expect(c1Before.verified_by[0]!.independent).toBe(true);
    expect(c1Before.verified_by[0]!.principal).toBe('verifier-a-example');
    expect(c2Before.disputed).toBe(false);
    expect(before.items.some((i) => i.event_id === 'id-derived-1')).toBe(true);

    const afterContra = projectEpisodes(
      [evidence, conclusion, supportVerif, dependentClaim, transitiveClaim, contradictVerif],
      query(),
      beforeNow,
    );
    const c1Contra = afterContra.items.find((i) => i.event_id === 'id-concl-1')!;
    const c2Contra = afterContra.items.find((i) => i.event_id === 'id-claim-2')!;
    const c3Contra = afterContra.items.find((i) => i.event_id === 'id-claim-3')!;
    expect(c1Contra.status).toBe('passed');
    expect(c1Contra.disputed).toBe(true);
    expect(c1Contra.verification_state).toBe('contradicted');
    expect(c1Contra.supporting_event_ids).toEqual(['id-verif-ok']);
    expect(c1Contra.contradicting_event_ids).toEqual(['id-verif-no']);
    expect(c1Contra.dispute_citations).toEqual(['id-concl-1', 'id-verif-no', 'id-verif-ok']);
    expect(c2Contra.disputed).toBe(true);
    expect(c2Contra.dispute_citations).toContain('id-concl-1');
    expect(c2Contra.dispute_citations).toContain('id-verif-no');
    expect(c3Contra.disputed).toBe(true);
    expect(c3Contra.dispute_citations).toContain('id-verif-no');

    const afterExpiry = projectEpisodes(
      [evidence, conclusion, supportVerif, contradictVerif, derivedFromConclusion],
      query(),
      '2026-01-06T00:00:00Z',
    );
    const evAfterExpiry = afterExpiry.items.find((i) => i.event_id === 'id-ev-1')!;
    const c1AfterExpiry = afterExpiry.items.find((i) => i.event_id === 'id-concl-1')!;
    const d1AfterExpiry = afterExpiry.items.find((i) => i.event_id === 'id-derived-1')!;
    expect(evAfterExpiry).toBeDefined();
    expect(c1AfterExpiry.applicability_status).toBe('expired');
    expect(d1AfterExpiry).toBeDefined();
    expect(d1AfterExpiry.disputed).toBe(true);

    const afterRemoval = projectEpisodes([conclusion, dependentClaim], query(), beforeNow);
    const c1Removed = afterRemoval.items.find((i) => i.event_id === 'id-concl-1')!;
    expect(c1Removed.cited_event_ids).toEqual([]);
    expect(c1Removed.has_missing_evidence).toBe(true);
    expect(c1Removed.verification_state).toBe('unknown');
    expect(c1Removed.disputed).toBe(false);
    expect(c1Removed.verified_by).toEqual([]);
    expect(afterRemoval.partial).toBe(true);
  });

  test('refuses independent verification label when principal, worker, verifier flag, or artifact binding is missing or identical', () => {
    const target = obs({
      event_id: 'id-t',
      status: 'passed',
      artifact_hash: 'sha256-1',
      test_id: 'test-1',
      principal: 'alice-example',
      worker_id: 'w1',
    });
    const samePrincipal = obs({
      event_id: 'id-v-same-p',
      kind: 'verification',
      target_id: 'id-t',
      verdict: 'supports',
      artifact_hash: 'sha256-1',
      test_id: 'test-1',
      principal: 'alice-example',
      worker_id: 'w2',
      verifier: true,
    });
    const sameWorker = obs({
      event_id: 'id-v-same-w',
      kind: 'verification',
      target_id: 'id-t',
      verdict: 'supports',
      artifact_hash: 'sha256-1',
      test_id: 'test-1',
      principal: 'bob-example',
      worker_id: 'w1',
      verifier: true,
    });
    const notEnrolledVerifier = obs({
      event_id: 'id-v-not-flag',
      kind: 'verification',
      target_id: 'id-t',
      verdict: 'supports',
      artifact_hash: 'sha256-1',
      test_id: 'test-1',
      principal: 'bob-example',
      worker_id: 'w2',
      verifier: false,
    });
    const wrongArtifact = obs({
      event_id: 'id-v-wrong-art',
      kind: 'verification',
      target_id: 'id-t',
      verdict: 'supports',
      artifact_hash: 'sha256-other',
      test_id: 'test-1',
      principal: 'bob-example',
      worker_id: 'w2',
      verifier: true,
    });

    for (const v of [samePrincipal, sameWorker, notEnrolledVerifier, wrongArtifact]) {
      const res = projectEpisodes([target, v], query({ view: 'event', event: 'id-t' }), NOW);
      expect(res.items[0]!.verification_state).not.toBe('verified_independent');
      expect(res.items[0]!.verified_by[0]!.independent).toBe(false);
    }
  });
});

describe('experiment grouping, skill/reason evidence, and bounded tree view', () => {
  test('groups experiments by explicit links only and preserves failed and abandoned attempts', () => {
    const rows: EpisodeObservation[] = [
      obs({
        event_id: 'id-exp-a1',
        kind: 'experiment_attempt',
        experiment_id: 'exp-cache',
        attempt: 1,
        status: 'failed',
        objective: 'cut-p95',
        hypothesis: 'lru-size-64',
        alternative: 'fifo-size-64',
        setup: 'pglite-1k',
        control: 'baseline',
        variable: 'cache_size',
        measurement: 142.5,
        unit: 'ms',
        reason: 'memory_budget_exceeded',
        occurred_at: '2026-01-01T00:00:00Z',
      }),
      obs({
        event_id: 'id-exp-a2',
        kind: 'experiment_attempt',
        experiment_id: 'exp-cache',
        attempt: 2,
        status: 'abandoned',
        error_code: 'timeout',
        occurred_at: '2026-01-01T00:00:10Z',
      }),
      obs({
        event_id: 'id-other-time-adjacent',
        kind: 'experiment_attempt',
        experiment_id: 'exp-unrelated',
        attempt: 1,
        status: 'passed',
        occurred_at: '2026-01-01T00:00:05Z',
      }),
    ];

    const res = projectEpisodes(rows, query({ experiment: 'exp-cache' }), NOW);
    expect(res.items).toHaveLength(2);
    const a1 = res.items.find((i) => i.event_id === 'id-exp-a1')!;
    const a2 = res.items.find((i) => i.event_id === 'id-exp-a2')!;
    expect(a1.reason_evidence).toBe('stated');
    expect(a2.reason_evidence).toBe('unknown');
    expect(a1.experiment_group?.attempt_event_ids).toEqual(['id-exp-a1', 'id-exp-a2']);
    expect(a1.experiment_group?.measurements).toEqual([
      { event_id: 'id-exp-a1', measurement: 142.5, unit: 'ms', variable: 'cache_size' },
    ]);
  });

  test('distinguishes skill applied vs read vs unverified', () => {
    const rows: EpisodeObservation[] = [
      obs({ event_id: 'id-sk-read', kind: 'skill_event', skill_id: 's1', revision: 'r1', stage: 'read' }),
      obs({ event_id: 'id-sk-nostep', kind: 'skill_event', skill_id: 's1', revision: 'r1', stage: 'applied' }),
      obs({ event_id: 'id-sk-applied', kind: 'skill_event', skill_id: 's1', revision: 'r1', stage: 'applied', step_id: 'step-3' }),
    ];

    const res = projectEpisodes(rows, query(), NOW);
    expect(res.items.find((i) => i.event_id === 'id-sk-read')!.skill_evidence).toBe('read_only');
    expect(res.items.find((i) => i.event_id === 'id-sk-nostep')!.skill_evidence).toBe('unverified');
    expect(res.items.find((i) => i.event_id === 'id-sk-applied')!.skill_evidence).toBe('applied');
  });

  test('traverses delegated runs in tree view and enforces depth 8 and cycle limits', () => {
    const rows: EpisodeObservation[] = [
      obs({ event_id: 'id-root', kind: 'run', run_id: 'id-r1', seq: 1 }),
      obs({ event_id: 'id-del', kind: 'delegation', run_id: 'id-r2', parent_run_id: 'id-r1', parent_event_id: 'id-root', seq: 2 }),
      obs({ event_id: 'id-tool', kind: 'tool_result', run_id: 'id-r2', parent_event_id: 'id-del', status: 'error', seq: 3 }),
    ];

    const successorRun = obs({
      event_id: 'id-succ-run',
      kind: 'run',
      run_id: 'id-r3',
      parent_run_id: 'id-r1',
      parent_event_id: 'id-tool',
      seq: 4,
    });
    const tree = projectEpisodes([...rows, successorRun], query({ view: 'tree', run: 'id-r1' }), NOW);
    expect(tree.items.map((i) => i.event_id)).toEqual(['id-root', 'id-del', 'id-tool']);
    expect(tree.partial).toBe(false);
    expect(tree.gaps.tree_cycle).toBeUndefined();

    const deepRows: EpisodeObservation[] = [];
    for (let i = 0; i <= 10; i++) {
      deepRows.push(obs({
        event_id: `id-d-${i}`,
        parent_event_id: i === 0 ? null : `id-d-${i - 1}`,
        seq: i + 1,
      }));
    }
    const capped = projectEpisodes(deepRows, query({ view: 'tree', event: 'id-d-0' }), NOW);
    expect(capped.items).toHaveLength(9);
    expect(capped.partial).toBe(true);
    expect(capped.gaps.tree_depth_exceeded).toBeGreaterThanOrEqual(1);

    const cyclicRows: EpisodeObservation[] = [
      obs({ event_id: 'id-c1', parent_event_id: 'id-c2', seq: 1 }),
      obs({ event_id: 'id-c2', parent_event_id: 'id-c1', seq: 2 }),
    ];
    const cyc = projectEpisodes(cyclicRows, query({ view: 'tree', event: 'id-c1' }), NOW);
    expect(cyc.items).toHaveLength(2);
    expect(cyc.partial).toBe(true);
    expect(cyc.gaps.tree_cycle).toBeGreaterThanOrEqual(1);

    const wideRows: EpisodeObservation[] = [obs({ event_id: 'id-w-root', seq: 0 })];
    for (let i = 1; i <= 1005; i++) {
      wideRows.push(obs({ event_id: 'id-w-' + String(i).padStart(4, '0'), parent_event_id: 'id-w-root', seq: i }));
    }
    const wide = projectEpisodes(wideRows, query({ view: 'tree', event: 'id-w-root' }), NOW);
    expect(wide.items).toHaveLength(1000);
    expect(wide.partial).toBe(true);
    expect(wide.gaps.tree_visited_exceeded).toBeGreaterThanOrEqual(1);
  });
});
