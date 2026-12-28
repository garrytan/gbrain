import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { EpisodeScope } from '../src/core/episodes/types.ts';
import {
  buildEpisodeReport,
  EpisodeReportError,
  type EpisodeReportJob,
} from '../src/core/episodes/report.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const FIXTURE_JOB_PATH = join(REPO_ROOT, 'test/fixtures/episodes/job.json');

const SCOPE: EpisodeScope = {
  source_id: 'build',
  tenant: 'lab',
  project: 'demo',
  room: 'dev',
};

const DICTIONARY: string[] = [
  'junit',
  'test_failed',
  'test_error',
  'pglite-v1',
  'postgres-v1',
  'serial-ci-v1',
  'cache-keeps-pinned',
  'cache-evicts-expired',
  'cache-throws-boom',
  'cache-skipped-case',
  'cache-todo-case',
  'top-level-pass',
  'nested-inner-pass',
  'reduce-p95-latency',
  'lru-eviction-cuts-tail',
  'fifo-baseline',
  'pglite-in-memory',
  'baseline-v1',
  'eviction-window',
  'ms',
  'ratio',
  'latency-regression',
  'fixed-eviction-order',
  'single-node-pglite',
  'skill-cache-tune',
  'bun-1.4',
];

function runRealBunJUnit(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ep-junit-'));
  try {
    const testPaths: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      const p = join(dir, name);
      writeFileSync(p, content, 'utf8');
      testPaths.push(p);
    }
    const outPath = join(dir, 'junit.xml');
    spawnSync('bun', ['test', ...testPaths, '--reporter=junit', `--reporter-outfile=${outPath}`], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });
    return readFileSync(outPath, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeBaseJob(overrides: Partial<EpisodeReportJob['manifest']> = {}): EpisodeReportJob {
  return {
    schema_version: 'engineering-report-job/v1',
    manifest: {
      release_order: 1,
      producer_stream: 'ci-junit-main',
      producer: 'junit',
      scope: { ...SCOPE },
      run_id: 'r-junit-1',
      parent_run_id: null,
      session_id: 's-junit-1',
      worker_id: 'w-ci-1',
      attempt: 1,
      variant: 'pglite-v1',
      commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      before_commit: '0000000000000000000000000000000000000000',
      predecessor_event_id: null,
      occurred_at: '2026-01-02T00:00:00Z',
      artifact_ref: 'art-build-1',
      artifact_hash: '1111111111111111111111111111111111111111111111111111111111111111',
      ...overrides,
    },
    test_map: {
      'cache suite > keeps pinned entries': 'cache-keeps-pinned',
      'cache suite > evicts expired entries': 'cache-evicts-expired',
      'cache suite > throws unexpected error': 'cache-throws-boom',
      'cache suite > skipped check': 'cache-skipped-case',
      'cache suite > todo check': 'cache-todo-case',
      'outer > inner > nested-inner-pass': 'nested-inner-pass',
    },
  };
}

describe('buildEpisodeReport — real Bun JUnit native conversion', () => {
  test('converts actual Bun JUnit XML (pass, fail, skip, todo, nested describe) without recipe', () => {
    const xml = runRealBunJUnit({
      'cache.test.ts': `
        import { describe, expect, test } from 'bun:test';
        test('top-level-pass', () => { expect(1).toBe(1); });
        describe('cache suite', () => {
          test('keeps pinned entries', () => { expect(2).toBe(2); });
          test('evicts expired entries', () => { expect(1).toBe(2); });
          test.skip('skipped check', () => { expect(true).toBe(true); });
          test.todo('todo check');
        });
        describe('outer', () => {
          describe('inner', () => {
            test('nested-inner-pass', () => { expect(3).toBe(3); });
          });
        });
      `,
    });

    const job = makeBaseJob();
    const events = buildEpisodeReport(xml, job, SCOPE, DICTIONARY);
    expect(events.length).toBe(6);

    // Every row is a native-only test event with no invented experiment_attempt or reason
    for (const ev of events) {
      expect(ev.schema_version).toBe('engineering-event/v1');
      expect(ev.kind).toBe('test');
      expect(ev.provenance).toBe('observed');
      expect(ev.source_id).toBe(SCOPE.source_id);
      expect(ev.tenant).toBe(SCOPE.tenant);
      expect(ev.project).toBe(SCOPE.project);
      expect(ev.room).toBe(SCOPE.room);
      expect(ev.producer_stream).toBe('ci-junit-main');
      expect(ev.run_id).toBe('r-junit-1');
      expect(ev.session_id).toBe('s-junit-1');
      expect(ev.worker_id).toBe('w-ci-1');
      expect(ev.attempt).toBe(1);
      expect(ev.variant).toBe('pglite-v1');
      expect(ev.after_commit).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(ev.before_commit).toBe('0000000000000000000000000000000000000000');
      expect(ev.tool).toBe('junit');
      expect(ev.event_id).toMatch(/^id-[0-9a-f]{32}$/);
      expect(ev.reason).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(ev), 'utf8')).toBeLessThanOrEqual(4096);
    }

    // Monotonic seq within stream
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);

    // Check individual statuses
    const byTest = new Map(events.map((e) => [e.test_id, e]));
    expect(byTest.get('top-level-pass')?.status).toBe('passed');
    expect(byTest.get('top-level-pass')?.tool_exit_ok).toBe(true);
    expect(byTest.get('top-level-pass')?.error_code).toBeUndefined();

    expect(byTest.get('cache-keeps-pinned')?.status).toBe('passed');
    expect(byTest.get('nested-inner-pass')?.status).toBe('passed');

    const failed = byTest.get('cache-evicts-expired')!;
    expect(failed.status).toBe('failed');
    expect(failed.tool_exit_ok).toBe(false);
    expect(failed.error_code).toBe('test_failed');
    expect(failed.reason).toBeUndefined();
    expect(failed.unknown_fields).toContain('reason');

    // Skipped and todo NEVER pass -> status must be unknown
    const skipped = byTest.get('cache-skipped-case')!;
    expect(skipped.status).toBe('unknown');
    expect(skipped.tool_exit_ok).toBeUndefined();
    expect(skipped.result?.skipped).toBe(true);
    expect(skipped.result?.todo).toBeUndefined();

    const todo = byTest.get('cache-todo-case')!;
    expect(todo.status).toBe('unknown');
    expect(todo.result?.skipped).toBe(true);
    expect(todo.result?.todo).toBe(true);

    // Deterministic event_id on identical replay
    const replay = buildEpisodeReport(xml, job, SCOPE, DICTIONARY);
    expect(replay).toEqual(events);
  });

  test('distinguishes JUnit <error> from <failure> structurally', () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2" failures="1" errors="1" skipped="0" time="0.02">',
      '  <testsuite name="suite.test.ts" file="suite.test.ts" tests="2" failures="1" errors="1" skipped="0" time="0.02">',
      '    <testcase name="cache-evicts-expired" time="0.01"><failure type="AssertionError" message="mismatch">trace</failure></testcase>',
      '    <testcase name="cache-throws-boom" time="0.01"><error type="RuntimeError" message="crash">trace</error></testcase>',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');

    const events = buildEpisodeReport(xml, makeBaseJob(), SCOPE, DICTIONARY);
    expect(events.length).toBe(2);
    expect(events[0]!.status).toBe('failed');
    expect(events[0]!.error_code).toBe('test_failed');
    expect(events[0]!.unknown_fields).toContain('reason');
    expect(events[1]!.status).toBe('error');
    expect(events[1]!.error_code).toBe('test_error');
    expect(events[1]!.unknown_fields).toContain('reason');
  });

  test('preserves null occurred_at without inventing timestamps', () => {
    const xml = runRealBunJUnit({
      'simple.test.ts': `
        import { expect, test } from 'bun:test';
        test('top-level-pass', () => { expect(1).toBe(1); });
      `,
    });
    const job = makeBaseJob({ occurred_at: null });
    const events = buildEpisodeReport(xml, job, SCOPE, DICTIONARY);
    expect(events.length).toBe(1);
    expect(events[0]!.occurred_at).toBeNull();
    expect(events[0]!.unknown_fields).toContain('occurred_at');
  });
});

describe('buildEpisodeReport — pass-fail paired case with vs without producer-declared reason', () => {
  test('same real Bun JUnit XML + recipe: declared reason is cited; omitted reason stays unknown even when threshold fails', () => {
    const xml = runRealBunJUnit({
      'paired.test.ts': `
        import { describe, expect, test } from 'bun:test';
        describe('cache suite', () => {
          test('keeps pinned entries', () => { expect(1).toBe(1); });
          test('evicts expired entries', () => { expect(1).toBe(2); });
        });
      `,
    });

    const fixtureJob = JSON.parse(readFileSync(FIXTURE_JOB_PATH, 'utf8')) as EpisodeReportJob;

    // 1. With producer-declared rejection reason
    const withReasonEvents = buildEpisodeReport(xml, fixtureJob, SCOPE, DICTIONARY);
    const testEvents1 = withReasonEvents.filter((e) => e.kind === 'test');
    const attempt1 = withReasonEvents.find((e) => e.kind === 'experiment_attempt')!;
    const derived1 = withReasonEvents.find((e) => e.kind === 'verification' && e.provenance === 'derived')!;

    expect(testEvents1.length).toBe(2);
    expect(testEvents1.find((e) => e.test_id === 'cache-keeps-pinned')?.status).toBe('passed');
    expect(testEvents1.find((e) => e.test_id === 'cache-evicts-expired')?.status).toBe('failed');

    expect(attempt1).toBeDefined();
    expect(attempt1.provenance).toBe('observed');
    expect(attempt1.experiment_id).toBe('exp-cache-1');
    expect(attempt1.objective).toBe('reduce-p95-latency');
    expect(attempt1.hypothesis).toBe('lru-eviction-cuts-tail');
    expect(attempt1.alternative).toBe('fifo-baseline');
    expect(attempt1.setup).toBe('pglite-in-memory');
    expect(attempt1.control).toBe('baseline-v1');
    expect(attempt1.variable).toBe('eviction-window');
    expect(attempt1.measurement).toBe(142.5);
    expect(attempt1.unit).toBe('ms');
    expect(attempt1.status).toBe('discarded');
    expect(attempt1.reason).toBe('latency-regression');
    expect(attempt1.applicability).toBe('single-node-pglite');
    expect(attempt1.valid_until).toBe('2026-02-01T00:00:00Z');
    expect(attempt1.unknown_fields).not.toContain('reason');
    expect(attempt1.cited_event_ids).toEqual(testEvents1.map((e) => e.event_id));

    // Derived threshold check is separate, cited, and NEVER a stated reason
    expect(derived1).toBeDefined();
    expect(derived1.provenance).toBe('derived');
    expect(derived1.target_id).toBe(attempt1.event_id);
    expect(derived1.cited_event_ids).toEqual([attempt1.event_id]);
    expect(derived1.verdict).toBe('contradicts');
    expect(derived1.status).toBe('failed');
    expect(derived1.reason).toBeUndefined();
    expect(derived1.unknown_fields).toContain('reason');
    expect(derived1.verifier_id).toBeUndefined();

    // 2. Identical input WITHOUT producer-declared reason
    const withoutReasonJob: EpisodeReportJob = structuredClone(fixtureJob);
    delete withoutReasonJob.recipe!.reason;
    const withoutReasonEvents = buildEpisodeReport(xml, withoutReasonJob, SCOPE, DICTIONARY);
    const attempt2 = withoutReasonEvents.find((e) => e.kind === 'experiment_attempt')!;
    const derived2 = withoutReasonEvents.find((e) => e.kind === 'verification' && e.provenance === 'derived')!;

    expect(attempt2).toBeDefined();
    expect(attempt2.status).toBe('discarded');
    expect(attempt2.measurement).toBe(142.5);
    expect(attempt2.unit).toBe('ms');
    expect(attempt2.reason).toBeUndefined();
    expect(attempt2.unknown_fields).toContain('reason');
    expect(attempt2.cited_event_ids).toEqual(
      withoutReasonEvents.filter((e) => e.kind === 'test').map((e) => e.event_id),
    );

    // Threshold breach still derived, still never invents a reason
    expect(derived2.verdict).toBe('contradicts');
    expect(derived2.reason).toBeUndefined();
    expect(derived2.unknown_fields).toContain('reason');
  });
});

describe('buildEpisodeReport — A fail -> B pass -> C fail succession and non-repeat controls', () => {
  test('binds variant, commits, predecessor ancestry, and distinguishes parallel/unrelated/missing-join runs from real Bun JUnit', () => {
    const xmlFail = runRealBunJUnit({
      'a.test.ts': `
        import { describe, expect, test } from 'bun:test';
        describe('cache suite', () => {
          test('evicts expired entries', () => { expect('stale').toBe('fresh'); });
        });
      `,
    });
    const xmlPass = runRealBunJUnit({
      'b.test.ts': `
        import { describe, expect, test } from 'bun:test';
        describe('cache suite', () => {
          test('evicts expired entries', () => { expect('fresh').toBe('fresh'); });
        });
      `,
    });

    const commitA = '1111111111111111111111111111111111111111';
    const commitB = '2222222222222222222222222222222222222222';
    const commitC = '3333333333333333333333333333333333333333';

    // Run A: fails
    const eventsA = buildEpisodeReport(
      xmlFail,
      makeBaseJob({
        release_order: 1,
        run_id: 'r-a',
        session_id: 's-a',
        commit: commitA,
        before_commit: undefined,
        predecessor_event_id: null,
        parent_run_id: null,
      }),
      SCOPE,
      DICTIONARY,
    );
    const evA = eventsA[0]!;
    expect(evA.status).toBe('failed');
    expect(evA.tool).toBe('junit');
    expect(evA.error_code).toBe('test_failed');
    expect(evA.test_id).toBe('cache-evicts-expired');
    expect(evA.variant).toBe('pglite-v1');

    // Run B: successor passes with explicit correction linked to A
    const jobB: EpisodeReportJob = {
      ...makeBaseJob({
        release_order: 2,
        run_id: 'r-b',
        parent_run_id: 'r-a',
        session_id: 's-b',
        commit: commitB,
        before_commit: commitA,
        predecessor_event_id: evA.event_id,
      }),
      correction: {
        target_id: evA.event_id,
        reason: 'fixed-eviction-order',
      },
    };
    const eventsB = buildEpisodeReport(xmlPass, jobB, SCOPE, DICTIONARY);
    const evBTest = eventsB.find((e) => e.kind === 'test')!;
    const evBCorrection = eventsB.find((e) => e.kind === 'correction')!;
    expect(evBTest.status).toBe('passed');
    expect(evBTest.parent_event_id).toBe(evA.event_id);
    expect(evBTest.parent_run_id).toBe('r-a');
    expect(evBTest.before_commit).toBe(commitA);
    expect(evBTest.after_commit).toBe(commitB);
    expect(evBCorrection.target_id).toBe(evA.event_id);
    expect(evBCorrection.status).toBe('passed');
    expect(evBCorrection.reason).toBe('fixed-eviction-order');
    expect(evBCorrection.cited_event_ids).toEqual([evBTest.event_id]);

    // Run C: true successor fails again on same variant after B
    const eventsC = buildEpisodeReport(
      xmlFail,
      makeBaseJob({
        release_order: 3,
        run_id: 'r-c',
        parent_run_id: 'r-b',
        session_id: 's-c',
        commit: commitC,
        before_commit: commitB,
        predecessor_event_id: evBCorrection.event_id,
      }),
      SCOPE,
      DICTIONARY,
    );
    const evC = eventsC[0]!;
    expect(evC.status).toBe('failed');
    expect(evC.variant).toBe(evA.variant);
    expect(evC.test_id).toBe(evA.test_id);
    expect(evC.error_code).toBe(evA.error_code);
    expect(evC.parent_event_id).toBe(evBCorrection.event_id);
    expect(evC.parent_run_id).toBe('r-b');
    expect(evC.before_commit).toBe(commitB);
    expect(evC.after_commit).toBe(commitC);
    expect(evC.seq!).toBeGreaterThan(evBCorrection.seq!);

    // Control 1: Parallel old checkout (higher release_order, old commitA, NO ancestry to B)
    const eventsParallelOld = buildEpisodeReport(
      xmlFail,
      makeBaseJob({
        release_order: 4,
        run_id: 'r-parallel-old',
        parent_run_id: null,
        session_id: 's-parallel-old',
        commit: commitA,
        before_commit: undefined,
        predecessor_event_id: null,
      }),
      SCOPE,
      DICTIONARY,
    );
    expect(eventsParallelOld[0]!.parent_event_id).toBeNull();
    expect(eventsParallelOld[0]!.parent_run_id).toBeNull();
    expect(eventsParallelOld[0]!.after_commit).toBe(commitA);

    // Control 2: Unrelated arm (different variant postgres-v1)
    const eventsUnrelatedArm = buildEpisodeReport(
      xmlFail,
      makeBaseJob({
        release_order: 5,
        run_id: 'r-pg-arm',
        parent_run_id: 'r-b',
        session_id: 's-pg-arm',
        variant: 'postgres-v1',
        commit: commitC,
        before_commit: commitB,
        predecessor_event_id: evBCorrection.event_id,
      }),
      SCOPE,
      DICTIONARY,
    );
    expect(eventsUnrelatedArm[0]!.variant).toBe('postgres-v1');
    expect(eventsUnrelatedArm[0]!.variant).not.toBe(evA.variant);

    // Control 3: Missing join (no predecessor_event_id, no parent_run_id, no before_commit)
    const eventsMissingJoin = buildEpisodeReport(
      xmlFail,
      makeBaseJob({
        release_order: 6,
        run_id: 'r-orphan',
        parent_run_id: null,
        session_id: 's-orphan',
        commit: commitC,
        before_commit: undefined,
        predecessor_event_id: null,
      }),
      SCOPE,
      DICTIONARY,
    );
    expect(eventsMissingJoin[0]!.parent_event_id).toBeNull();
    expect(eventsMissingJoin[0]!.parent_run_id).toBeNull();
    expect(eventsMissingJoin[0]!.before_commit).toBeUndefined();
  });
});

describe('buildEpisodeReport — negative controls & strict rejection', () => {
  const validXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites name="bun test" tests="1" failures="0" skipped="0" time="0.001">',
    '  <testsuite name="a.test.ts" file="a.test.ts" tests="1" failures="0" skipped="0" time="0.001">',
    '    <testcase name="top-level-pass" time="0.001" assertions="1" />',
    '  </testsuite>',
    '</testsuites>',
  ].join('\n');

  test('rejects TAP-only output as unsupported (never passes)', () => {
    const tap = 'TAP version 14\n1..2\nok 1 - cache-keeps-pinned\nnot ok 2 - cache-evicts-expired\n';
    expect(() => buildEpisodeReport(tap, makeBaseJob(), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);
    try {
      buildEpisodeReport(tap, makeBaseJob(), SCOPE, DICTIONARY);
    } catch (err) {
      expect(err).toBeInstanceOf(EpisodeReportError);
      expect((err as EpisodeReportError).code).toBe('unsupported_format');
    }
  });

  test('rejects empty, non-XML, truncated, unbalanced, DTD, zero-test, count-mismatched, and unsupported-marker XML', () => {
    const badInputs: Array<[string, string]> = [
      ['empty', '   '],
      ['json', '{"tests":1}'],
      ['bare testsuite root', '<testsuite name="x" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"/></testsuite>'],
      ['truncated before closing root', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"/>'],
      ['unbalanced closing tag', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"></testsuite></testsuites>'],
      ['trailing garbage', validXml + '<extra/>'],
      ['dtd declaration', '<!DOCTYPE testsuites><testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"/></testsuite></testsuites>'],
      ['zero tests', '<testsuites tests="0" failures="0" skipped="0"></testsuites>'],
      ['declared tests mismatch', '<testsuites tests="2" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"/></testsuite></testsuites>'],
      ['declared failures mismatch', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"><failure message="x"/></testcase></testsuite></testsuites>'],
      ['declared skipped mismatch', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"><skipped/></testcase></testsuite></testsuites>'],
      ['nested suite count mismatch', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="2" failures="0" skipped="0"><testcase name="top-level-pass"/></testsuite></testsuites>'],
      ['contradictory failure and skipped', '<testsuites tests="1" failures="1" skipped="1"><testsuite name="a" tests="1" failures="1" skipped="1"><testcase name="top-level-pass"><failure/><skipped/></testcase></testsuite></testsuites>'],
      ['unsupported testcase marker', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"><flakyFailure/></testcase></testsuite></testsuites>'],
      ['negative time', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass" time="-1"/></testsuite></testsuites>'],
      ['testcase without name', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase time="0.1"/></testsuite></testsuites>'],
      ['duplicate attribute', '<testsuites tests="1" tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-level-pass"/></testsuite></testsuites>'],
      ['unknown XML entity', '<testsuites tests="1" failures="0" skipped="0"><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="top-&custom;-pass"/></testsuite></testsuites>'],
    ];

    for (const [label, xml] of badInputs) {
      expect(() => buildEpisodeReport(xml, makeBaseJob(), SCOPE, DICTIONARY), label).toThrow(EpisodeReportError);
    }
  });

  test('rejects malformed job, scope mismatch, unknown keys, unit mismatch, non-finite metrics, and unmapped dictionary tokens', () => {
    // Missing / bad schema_version
    expect(() => buildEpisodeReport(validXml, { schema_version: 'wrong' }, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Scope mismatch
    const wrongScopeJob = makeBaseJob({ scope: { ...SCOPE, room: 'other-room' } });
    expect(() => buildEpisodeReport(validXml, wrongScopeJob, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Extra undeclared key
    const extraKeyJob = { ...makeBaseJob(), notes: 'free-text prose not allowed' };
    expect(() => buildEpisodeReport(validXml, extraKeyJob, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Invalid commit SHA (not 40-hex)
    expect(() => buildEpisodeReport(validXml, makeBaseJob({ commit: 'not-a-sha' }), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Invalid artifact_hash (not 64-hex)
    expect(() => buildEpisodeReport(validXml, makeBaseJob({ artifact_hash: 'abcd' }), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Path-like artifact_ref rejected
    expect(() => buildEpisodeReport(validXml, makeBaseJob({ artifact_ref: '/tmp/secret/build.tar' }), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Non-UTC occurred_at rejected
    expect(() => buildEpisodeReport(validXml, makeBaseJob({ occurred_at: '2026-01-02T00:00:00+02:00' }), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Unmapped variant rejected
    expect(() => buildEpisodeReport(validXml, makeBaseJob({ variant: 'unlisted-variant' }), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Recipe threshold unit mismatch rejected (no unit conversion!)
    const unitMismatchJob: EpisodeReportJob = {
      ...makeBaseJob(),
      recipe: {
        experiment_id: 'exp-1',
        hypothesis: 'lru-eviction-cuts-tail',
        control: 'baseline-v1',
        measurement: 100,
        unit: 'ms',
        threshold: { op: 'lte', value: 1, unit: 'ratio' },
      },
    };
    expect(() => buildEpisodeReport(validXml, unitMismatchJob, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Non-finite measurement rejected
    const nanJob: EpisodeReportJob = {
      ...makeBaseJob(),
      recipe: {
        experiment_id: 'exp-1',
        hypothesis: 'lru-eviction-cuts-tail',
        control: 'baseline-v1',
        measurement: Number.NaN,
        unit: 'ms',
      },
    };
    expect(() => buildEpisodeReport(validXml, nanJob, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Skill applied without step_id rejected
    const badSkillJob: EpisodeReportJob = {
      ...makeBaseJob(),
      skill: {
        skill_id: 'skill-cache-tune',
        revision: 'rev-1',
        stage: 'applied',
      },
    };
    expect(() => buildEpisodeReport(validXml, badSkillJob, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);
  });
});

describe('buildEpisodeReport — privacy canaries, unmapped cases, bounds, verification & skill', () => {
  test('never leaks inert synthetic canaries in emitted events or error messages', () => {
    const canaries = [
      'CANARY_FILE_9182',
      'CANARY_HOST_7364',
      'CANARY_FAIL_MSG_5541',
      'CANARY_STACK_3329',
      'CANARY_STDOUT_2219',
      'CANARY_UNMAPPED_8812',
      'CANARY_MALFORMED_6610',
      'CANARY_BAD_TOK_4491',
    ];

    const xmlWithCanaries = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2" failures="1" skipped="0" time="0.01">',
      '  <testsuite name="/private/CANARY_FILE_9182.test.ts" file="/private/CANARY_FILE_9182.test.ts" hostname="CANARY_HOST_7364" tests="2" failures="1" skipped="0" time="0.01">',
      '    <testcase name="cache-evicts-expired" file="/private/CANARY_FILE_9182.test.ts" time="0.005" assertions="1">',
      '      <failure type="Error" message="CANARY_FAIL_MSG_5541">CANARY_STACK_3329</failure>',
      '      <system-out>CANARY_STDOUT_2219</system-out>',
      '    </testcase>',
      '    <testcase name="CANARY_UNMAPPED_8812" file="/private/CANARY_FILE_9182.test.ts" time="0.005" assertions="1" />',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');

    const events = buildEpisodeReport(xmlWithCanaries, makeBaseJob(), SCOPE, DICTIONARY);
    const serialized = JSON.stringify(events);
    for (const c of canaries) {
      expect(serialized).not.toContain(c);
    }

    // Unmapped testcase has no test_id, reports unknown_fields: ['test_id'], and event_id does not hash raw name
    const unmapped = events[1]!;
    expect(unmapped.test_id).toBeUndefined();
    expect(unmapped.unknown_fields).toContain('test_id');

    const renamedXml = xmlWithCanaries.replace('CANARY_UNMAPPED_8812', 'DIFFERENT_RAW_NAME_9999');
    const renamedEvents = buildEpisodeReport(renamedXml, makeBaseJob(), SCOPE, DICTIONARY);
    expect(renamedEvents[1]!.event_id).toBe(unmapped.event_id);

    // Malformed XML error never echoes raw XML canary
    try {
      buildEpisodeReport('<testsuites CANARY_MALFORMED_6610', makeBaseJob(), SCOPE, DICTIONARY);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EpisodeReportError);
      expect((err as Error).message).not.toContain('CANARY_MALFORMED_6610');
    }

    // Unmapped dictionary token error never echoes raw token canary
    try {
      buildEpisodeReport(xmlWithCanaries, makeBaseJob({ variant: 'CANARY_BAD_TOK_4491' }), SCOPE, DICTIONARY);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EpisodeReportError);
      expect((err as Error).message).not.toContain('CANARY_BAD_TOK_4491');
    }

    // strict_dictionary rejects unmapped testcase without leaking its name
    try {
      buildEpisodeReport(xmlWithCanaries, makeBaseJob({ strict_dictionary: true }), SCOPE, DICTIONARY);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EpisodeReportError);
      expect((err as Error).message).not.toContain('CANARY_UNMAPPED_8812');
    }
  });

  test('omits tool when junit is absent from dictionary and enforces 32-link citation bound without silent truncation', () => {
    const cases: string[] = [];
    const extraDict = [...DICTIONARY];
    for (let i = 0; i < 36; i++) {
      const tok = `case-token-${i}`;
      extraDict.push(tok);
      if (i === 35) {
        cases.push(`    <testcase name="${tok}" time="0.001"><failure message="f"/></testcase>`);
      } else {
        cases.push(`    <testcase name="${tok}" time="0.001" />`);
      }
    }
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="36" failures="1" skipped="0" time="0.036">',
      '  <testsuite name="many.test.ts" file="many.test.ts" tests="36" failures="1" skipped="0" time="0.036">',
      ...cases,
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');

    const jobWithRecipe: EpisodeReportJob = {
      ...makeBaseJob(),
      recipe: {
        experiment_id: 'exp-many-1',
        hypothesis: 'lru-eviction-cuts-tail',
        control: 'baseline-v1',
        measurement: 42,
        unit: 'ms',
      },
    };

    const events = buildEpisodeReport(xml, jobWithRecipe, SCOPE, extraDict);
    const attempt = events.find((e) => e.kind === 'experiment_attempt')!;
    const failingTest = events.find((e) => e.test_id === 'case-token-35')!;

    expect(attempt.cited_event_ids.length).toBe(32);
    // Failing test is prioritized into the 32-link citation budget
    expect(attempt.cited_event_ids).toContain(failingTest.event_id);
    // Truncation is explicitly marked, never silent
    expect(attempt.unknown_fields).toContain('cited_event_ids');
    for (const ev of events) {
      expect(Buffer.byteLength(JSON.stringify(ev), 'utf8')).toBeLessThanOrEqual(4096);
    }

    // Missing 'junit' in dictionary omits tool and records 'tool' in unknown_fields
    const noJunitDict = extraDict.filter((d) => d !== 'junit');
    const noJunitEvents = buildEpisodeReport(xml, makeBaseJob(), SCOPE, noJunitDict);
    expect(noJunitEvents[0]!.tool).toBeUndefined();
    expect(noJunitEvents[0]!.unknown_fields).toContain('tool');
  });

  test('supports explicit verification and instrumented skill_event bindings without self-declaring verifier_id', () => {
    const xml = runRealBunJUnit({
      'verify.test.ts': `
        import { expect, test } from 'bun:test';
        test('top-level-pass', () => { expect(1).toBe(1); });
      `,
    });
    const job: EpisodeReportJob = {
      ...makeBaseJob({ runtime: 'bun-1.4' }),
      verification: {
        target_id: 'id-00000000000000000000000000000001',
        applicability: 'single-node-pglite',
        valid_until: '2026-03-01T00:00:00Z', // expiry-clock-ok: static JUnit verification fixture metadata
      },
      skill: {
        skill_id: 'skill-cache-tune',
        revision: 'rev-42',
        stage: 'applied',
        step_id: 'step-9',
      },
    };
    const events = buildEpisodeReport(xml, job, SCOPE, DICTIONARY);
    const ver = events.find((e) => e.kind === 'verification')!;
    const skill = events.find((e) => e.kind === 'skill_event')!;

    expect(ver.provenance).toBe('observed');
    expect(ver.target_id).toBe('id-00000000000000000000000000000001');
    expect(ver.verdict).toBe('supports');
    expect(ver.verifier_id).toBeUndefined();
    expect(ver.applicability).toBe('single-node-pglite');
    expect(ver.valid_until).toBe('2026-03-01T00:00:00Z');
    expect(ver.cited_event_ids.length).toBe(1);

    expect(skill.skill_id).toBe('skill-cache-tune');
    expect(skill.revision).toBe('rev-42');
    expect(skill.stage).toBe('applied');
    expect(skill.step_id).toBe('step-9');
    expect(skill.runtime).toBe('bun-1.4');
  });
});

describe('buildEpisodeReport — adversarial edge cases & strict contracts', () => {
  test('handles real Bun beforeAll hook failure and multi-file JUnit reports safely', () => {
    const xml = runRealBunJUnit({
      'hook.test.ts': `
        import { beforeAll, describe, expect, test } from 'bun:test';
        describe('hook-suite', () => {
          beforeAll(() => { throw new Error('CANARY_HOOK_7712'); });
          test('never-reached', () => { expect(1).toBe(1); });
        });
      `,
      'ok.test.ts': `
        import { expect, test } from 'bun:test';
        test('top-level-pass', () => { expect(1).toBe(1); });
      `,
    });

    const events = buildEpisodeReport(xml, makeBaseJob(), SCOPE, DICTIONARY);
    expect(events.length).toBe(2);
    expect(JSON.stringify(events)).not.toContain('CANARY_HOOK_7712');
    const hookFail = events.find((e) => e.status === 'failed')!;
    const okCase = events.find((e) => e.test_id === 'top-level-pass')!;
    expect(hookFail).toBeDefined();
    expect(hookFail.error_code).toBe('test_failed');
    expect(hookFail.test_id).toBeUndefined();
    expect(hookFail.unknown_fields).toContain('test_id');
    expect(hookFail.unknown_fields).toContain('reason');
    expect(okCase.status).toBe('passed');
  });

  test('rejects XML comments containing --, prototype-keyed XML attrs work safely, and enforces job size/depth bounds', () => {
    const badComment = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- illegal -- comment -->',
      '<testsuites tests="1" failures="0" skipped="0">',
      '  <testsuite name="a.test.ts" file="a.test.ts" tests="1" failures="0" skipped="0">',
      '    <testcase name="top-level-pass" />',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');
    expect(() => buildEpisodeReport(badComment, makeBaseJob(), SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    const protoAttrXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites tests="1" failures="0" skipped="0">',
      '  <testsuite name="a.test.ts" file="a.test.ts" tests="1" failures="0" skipped="0">',
      '    <testcase __proto__="ignored" name="top-level-pass" />',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');
    const protoEvents = buildEpisodeReport(protoAttrXml, makeBaseJob(), SCOPE, DICTIONARY);
    expect(protoEvents.length).toBe(1);
    expect(protoEvents[0]!.test_id).toBe('top-level-pass');

    // Deeply nested job rejected (> 8 levels)
    let nested: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 10; i++) nested = { child: nested };
    expect(() => buildEpisodeReport(protoAttrXml, nested, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Oversized job (> 64 KiB) rejected
    const hugeMap: Record<string, string> = {};
    for (let i = 0; i < 1500; i++) hugeMap[`suite-name-${'x'.repeat(40)}-${i}`] = 'top-level-pass';
    expect(() =>
      buildEpisodeReport(protoAttrXml, { ...makeBaseJob(), test_map: hugeMap }, SCOPE, DICTIONARY),
    ).toThrow(EpisodeReportError);
  });

  test('validates cited_test_ids membership, recipe omitted outcome under threshold breach, negative-zero, and verification verdicts', () => {
    const passXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2" failures="0" skipped="0" time="0.002">',
      '  <testsuite name="a.test.ts" file="a.test.ts" tests="2" failures="0" skipped="0" time="0.002">',
      '    <testcase name="top-level-pass" time="0.001" assertions="1" />',
      '    <testcase name="cache-keeps-pinned" time="0.001" assertions="1" />',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');

    // cited_test_ids referencing non-existent test is rejected
    const badCiteJob: EpisodeReportJob = {
      ...makeBaseJob(),
      recipe: {
        experiment_id: 'exp-cite-1',
        hypothesis: 'lru-eviction-cuts-tail',
        control: 'baseline-v1',
        measurement: 10,
        unit: 'ms',
        cited_test_ids: ['cache-evicts-expired'],
      },
    };
    expect(() => buildEpisodeReport(passXml, badCiteJob, SCOPE, DICTIONARY)).toThrow(EpisodeReportError);

    // Omitted outcome when all tests pass but threshold fails stays unknown (never silently passed)
    const thresholdFailJob: EpisodeReportJob = {
      ...makeBaseJob(),
      recipe: {
        experiment_id: 'exp-thresh-1',
        hypothesis: 'lru-eviction-cuts-tail',
        control: 'baseline-v1',
        measurement: 200,
        unit: 'ms',
        threshold: { op: 'lt', value: 100, unit: 'ms' },
        cited_test_ids: ['cache-keeps-pinned'],
      },
    };
    const threshEvents = buildEpisodeReport(passXml, thresholdFailJob, SCOPE, DICTIONARY);
    const attempt = threshEvents.find((e) => e.kind === 'experiment_attempt')!;
    const derived = threshEvents.find((e) => e.kind === 'verification' && e.provenance === 'derived')!;
    expect(attempt.status).toBe('unknown');
    expect(attempt.reason).toBeUndefined();
    expect(attempt.unknown_fields).toContain('reason');
    expect(attempt.cited_event_ids.length).toBe(1);
    // Only the cited test event carries experiment_id
    expect(threshEvents.find((e) => e.test_id === 'cache-keeps-pinned')?.experiment_id).toBe('exp-thresh-1');
    expect(threshEvents.find((e) => e.test_id === 'top-level-pass')?.experiment_id).toBeUndefined();
    expect(derived.verdict).toBe('contradicts');

    // Passing threshold + -0 normalization + passing tests -> attempt passes, derived supports
    const passThreshJob: EpisodeReportJob = {
      ...makeBaseJob(),
      recipe: {
        experiment_id: 'exp-zero-1',
        hypothesis: 'lru-eviction-cuts-tail',
        control: 'baseline-v1',
        measurement: -0,
        unit: 'ms',
        threshold: { op: 'eq', value: -0, unit: 'ms' },
      },
    };
    const zeroEvents = buildEpisodeReport(passXml, passThreshJob, SCOPE, DICTIONARY);
    const zeroAttempt = zeroEvents.find((e) => e.kind === 'experiment_attempt')!;
    const zeroDerived = zeroEvents.find((e) => e.kind === 'verification' && e.provenance === 'derived')!;
    expect(Object.is(zeroAttempt.measurement, 0)).toBe(true);
    expect(zeroAttempt.status).toBe('passed');
    expect(zeroDerived.verdict).toBe('supports');

    // Skipped-only JUnit yields verification verdict 'unknown' (never 'supports')
    const skippedXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="1" failures="0" skipped="1" time="0">',
      '  <testsuite name="s.test.ts" file="s.test.ts" tests="1" failures="0" skipped="1" time="0">',
      '    <testcase name="cache-skipped-case" time="0"><skipped /></testcase>',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n');
    const skipVerifyEvents = buildEpisodeReport(
      skippedXml,
      { ...makeBaseJob(), verification: { target_id: 'id-00000000000000000000000000000002' } },
      SCOPE,
      DICTIONARY,
    );
    const skipVer = skipVerifyEvents.find((e) => e.kind === 'verification')!;
    expect(skipVer.verdict).toBe('unknown');
    expect(skipVer.status).toBe('unknown');

    // Skill stage 'read' does not require step_id; correction keeps distinct predecessor_event_id
    const readSkillEvents = buildEpisodeReport(
      passXml,
      {
        ...makeBaseJob({ predecessor_event_id: 'e-prev-attempt' }),
        skill: { skill_id: 'skill-cache-tune', revision: 'rev-2', stage: 'read' },
        correction: { target_id: 'e-orig-failure' },
      },
      SCOPE,
      DICTIONARY,
    );
    const readSkill = readSkillEvents.find((e) => e.kind === 'skill_event')!;
    const corr = readSkillEvents.find((e) => e.kind === 'correction')!;
    expect(readSkill.stage).toBe('read');
    expect(readSkill.step_id).toBeUndefined();
    expect(corr.target_id).toBe('e-orig-failure');
    expect(corr.parent_event_id).toBe('e-prev-attempt');
    expect(corr.unknown_fields).toContain('reason');
  });
});
