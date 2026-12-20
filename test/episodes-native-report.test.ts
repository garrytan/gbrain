import { afterAll, beforeAll, expect, test } from 'bun:test';
import { withEnv } from './helpers/with-env.ts';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { episodeTransaction } from '../src/core/engine-sql/episodes.ts';
import { runIdleUpkeep } from '../src/core/maintenance/idle.ts';
import { MAINTENANCE_LAST_RUN_KEY } from '../src/core/maintenance/run.ts';
import type { EpisodeObservation } from '../src/core/episodes/types.ts';
import type { EpisodeReportJob } from '../src/core/episodes/report.ts';

const REPO = resolve(import.meta.dir, '..');
const FIXTURE_JOB = JSON.parse(readFileSync(join(REPO, 'test/fixtures/episodes/job.json'), 'utf8')) as EpisodeReportJob;
const DICT = [
  'pglite-v1', 'postgres-v1', 'cache-keeps-pinned', 'cache-evicts-expired',
  'reduce-p95-latency', 'lru-eviction-cuts-tail', 'fifo-baseline', 'pglite-in-memory',
  'baseline-v1', 'eviction-window', 'latency-regression', 'fixed-eviction-order', 'single-node-pglite',
];
const COMMIT_A = '1111111111111111111111111111111111111111';
const COMMIT_B = '2222222222222222222222222222222222222222';
const COMMIT_C = '3333333333333333333333333333333333333333';
const HASH_1 = '1111111111111111111111111111111111111111111111111111111111111111';

async function runCli(home: string, args: string[]) {
  const proc = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], {
    cwd: REPO, env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

async function generateBunJUnit(dir: string, tag: string, failEvict: boolean): Promise<string> {
  const testPath = join(dir, `cache-${tag}.test.ts`);
  const xmlPath = join(dir, `junit-${tag}.xml`);
  writeFileSync(testPath, [
    "import { describe, expect, test } from 'bun:test';",
    "describe('cache suite', () => {",
    "  test('keeps pinned entries', () => { expect(1).toBe(1); });",
    `  test('evicts expired entries', () => { expect(${failEvict ? 1 : 2}).toBe(2); });`,
    '});',
  ].join('\n'));
  const proc = Bun.spawn(['bun', 'test', testPath, '--reporter=junit', `--reporter-outfile=${xmlPath}`], {
    cwd: dir, env: { PATH: process.env.PATH ?? '' }, stdout: 'pipe', stderr: 'pipe',
  });
  await proc.exited;
  return xmlPath;
}

function makeJob(
  manifest: Partial<EpisodeReportJob['manifest']> & { release_order: number; run_id: string; session_id: string; commit: string },
  extra: Pick<EpisodeReportJob, 'recipe' | 'correction'> = {},
): EpisodeReportJob {
  return {
    schema_version: 'engineering-report-job/v1',
    manifest: {
      producer_stream: 'ci-junit-main', producer: 'junit',
      scope: { source_id: 'build', tenant: 'lab', project: 'demo', room: 'dev' },
      worker_id: 'w1', attempt: 1, variant: 'pglite-v1',
      occurred_at: '2026-01-02T00:00:00Z', artifact_ref: 'art1', artifact_hash: HASH_1,
      ...manifest,
    },
    test_map: FIXTURE_JOB.test_map,
    ...extra,
  };
}

let engine: PGLiteEngine;
beforeAll(() => { engine = new PGLiteEngine(); });
afterAll(async () => { await engine.disconnect(); });

test('real Bun JUnit A->B->C + decoys + paired recipe through public CLI and scheduled maintenance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-ep-native-'));
  try {
    expect((await runCli(home, ['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
    const dbPath = join(home, '.gbrain', 'brain.pglite');
    expect(existsSync(dbPath)).toBe(true);
    expect((await runCli(home, ['sources', 'add', 'build'])).exitCode).toBe(0);

    const jsonlPath = join(home, 'junit-events.jsonl');
    const policyPath = join(home, 'policy.json');
    writeFileSync(jsonlPath, '');
    writeFileSync(policyPath, JSON.stringify({
      source_id: 'build', tenant: 'lab', project: 'demo', room: 'dev',
      inputs: [{ id: 'ci-junit-main', origin: 'junit', producer: 'junit', principal: 'ci', path: jsonlPath }],
      dictionary: DICT, readers: [],
    }));
    expect((await runCli(home, ['episodes', 'enable', '--source', 'build', '--project', 'demo', '--policy', policyPath, '--json'])).exitCode).toBe(0);

    const xmlFail = await generateBunJUnit(home, 'fail', true);
    const xmlPass = await generateBunJUnit(home, 'pass', false);
    const readAppended = () => readFileSync(jsonlPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
    const emitReport = async (name: string, xml: string, job: EpisodeReportJob) => {
      const jobPath = join(home, `job-${name}.json`);
      writeFileSync(jobPath, JSON.stringify(job));
      const res = await runCli(home, ['episodes', 'report', '--source', 'build', '--project', 'demo', '--input', 'ci-junit-main', '--junit', xml, '--job', jobPath, '--json']);
      expect(res.exitCode, `${name}: ${res.stderr}`).toBe(0);
      return JSON.parse(res.stdout) as { emitted: number; searchable: boolean };
    };

    // TAP-only negative control rejected via public CLI
    const tapPath = join(home, 'tap.txt');
    const tapJobPath = join(home, 'job-tap.json');
    writeFileSync(tapPath, 'TAP version 14\n1..1\nnot ok 1 - cache-evicts-expired\n');
    writeFileSync(tapJobPath, JSON.stringify(makeJob({ release_order: 99, run_id: 'r99', session_id: 's99', commit: COMMIT_A })));
    expect((await runCli(home, ['episodes', 'report', '--source', 'build', '--project', 'demo', '--input', 'ci-junit-main', '--junit', tapPath, '--job', tapJobPath, '--json'])).exitCode).not.toBe(0);
    expect(readAppended().length).toBe(0);

    // A fails (native-only), B successor passes + correction, C successor fails again
    expect((await emitReport('a', xmlFail, makeJob({ release_order: 1, run_id: 'r1', session_id: 's1', commit: COMMIT_A, parent_run_id: null, predecessor_event_id: null }))).emitted).toBe(2);
    const evAFailId = String(readAppended().find(r => r.run_id === 'r1' && r.status === 'failed')!.event_id);
    expect((await emitReport('b', xmlPass, makeJob(
      { release_order: 2, run_id: 'r2', parent_run_id: 'r1', session_id: 's2', before_commit: COMMIT_A, commit: COMMIT_B, predecessor_event_id: evAFailId },
      { correction: { target_id: evAFailId, reason: 'fixed-eviction-order' } },
    ))).emitted).toBe(3);
    const evBCorrId = String(readAppended().find(r => r.run_id === 'r2' && r.kind === 'correction')!.event_id);
    expect((await emitReport('c', xmlFail, makeJob({ release_order: 3, run_id: 'r3', parent_run_id: 'r2', session_id: 's3', before_commit: COMMIT_B, commit: COMMIT_C, predecessor_event_id: evBCorrId }))).emitted).toBe(2);

    // Decoys: parallel old checkout (higher release_order, old commitA), unrelated arm (postgres-v1), missing join
    await emitReport('d-old', xmlFail, makeJob({ release_order: 4, run_id: 'r4', session_id: 's4', commit: COMMIT_A, parent_run_id: null, predecessor_event_id: null }));
    await emitReport('d-arm', xmlFail, makeJob({ release_order: 5, run_id: 'r5', parent_run_id: 'r2', session_id: 's5', variant: 'postgres-v1', before_commit: COMMIT_B, commit: COMMIT_C, predecessor_event_id: evBCorrId }));
    await emitReport('d-orphan', xmlFail, makeJob({ release_order: 6, run_id: 'r6', session_id: 's6', commit: COMMIT_C, parent_run_id: null, predecessor_event_id: null }));

    // Paired recipe sidecar: with producer-declared reason vs identical without reason
    const baseRecipe = { ...FIXTURE_JOB.recipe!, experiment_id: 'exp1' };
    expect((await emitReport('r-with', xmlFail, makeJob({ release_order: 7, run_id: 'r7', session_id: 's7', commit: COMMIT_C }, { recipe: baseRecipe }))).emitted).toBe(4);
    const { reason: _drop, ...noReasonRecipe } = baseRecipe;
    expect((await emitReport('r-none', xmlFail, makeJob({ release_order: 8, run_id: 'r8', session_id: 's8', commit: COMMIT_C }, { recipe: { ...noReasonRecipe, experiment_id: 'exp2' } }))).emitted).toBe(4);

    // Actual scheduled maintenance sync (archive off, daily upkeep not due -> real episodes_sync, no mocks)
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.connect({ database_url: '', database_path: dbPath });
      const now = new Date();
      await engine.setConfig('transcripts.archive.enabled', 'false');
      await engine.setConfig(MAINTENANCE_LAST_RUN_KEY, JSON.stringify({
        at: new Date(now.getTime() - 3_600_000).toISOString(), runner: 'serve', status: 'ok', steps: [], held: [],
        cursor: null, next_due_at: new Date(now.getTime() + 82_800_000).toISOString(), consecutive_failures: [],
      }));

      const tick = await runIdleUpkeep(engine, { runner: 'serve', signal: new AbortController().signal, now: () => now });
      expect(tick).toMatchObject({ status: 'ran', episodes: { ran: true, code: 'ok' } });

      const stored = await episodeTransaction(engine, async (store): Promise<EpisodeObservation[]> => {
        const e = await store.enrollment('build');
        return e ? store.read(e, e.revision) : [];
      });
      expect(stored.length).toBe(21);
      expect(JSON.stringify(stored)).not.toContain('cache-fail.test.ts');
      for (const row of stored) {
        expect(row).toMatchObject({ origin: 'junit', producer_stream: 'ci-junit-main', redacted: false });
        expect(row.event_id).toMatch(/^id-[0-9a-f]{32}$/);
      }

      const failOf = (run: string) => stored.find(r => r.run_id === run && r.kind === 'test' && r.status === 'failed')!;
      const evA = failOf('r1');
      const evBCorr = stored.find(r => r.run_id === 'r2' && r.kind === 'correction')!;
      const evC = failOf('r3');
      expect(evA).toMatchObject({ tool: 'junit', error_code: 'test_failed', test_id: 'cache-evicts-expired', variant: 'pglite-v1', after_commit: COMMIT_A });
      expect(evA.unknown_fields).toContain('reason');
      expect(evBCorr).toMatchObject({ status: 'passed', target_id: evA.event_id, reason: 'fixed-eviction-order', before_commit: COMMIT_A, after_commit: COMMIT_B });
      expect(evBCorr.cited_event_ids.length).toBe(2);
      expect(evC).toMatchObject({ tool: 'junit', error_code: 'test_failed', test_id: 'cache-evicts-expired', variant: 'pglite-v1', parent_event_id: evBCorr.event_id, parent_run_id: 'r2', before_commit: COMMIT_B, after_commit: COMMIT_C });

      const dOld = failOf('r4');
      expect([dOld.after_commit, dOld.parent_event_id, dOld.parent_run_id]).toEqual([COMMIT_A, undefined, undefined]);
      expect(failOf('r5')).toMatchObject({ variant: 'postgres-v1', parent_event_id: evBCorr.event_id });
      const dOrphan = failOf('r6');
      expect([dOrphan.after_commit, dOrphan.before_commit, dOrphan.parent_event_id]).toEqual([COMMIT_C, undefined, undefined]);

      const attWith = stored.find(r => r.run_id === 'r7' && r.kind === 'experiment_attempt')!;
      const derWith = stored.find(r => r.run_id === 'r7' && r.kind === 'verification' && r.provenance === 'derived')!;
      const attNone = stored.find(r => r.run_id === 'r8' && r.kind === 'experiment_attempt')!;
      const derNone = stored.find(r => r.run_id === 'r8' && r.kind === 'verification' && r.provenance === 'derived')!;
      expect(attWith).toMatchObject({ experiment_id: 'exp1', status: 'discarded', reason: 'latency-regression', measurement: 142.5, unit: 'ms', applicability: 'single-node-pglite', valid_until: '2026-02-01T00:00:00Z' });
      expect(attWith.unknown_fields).not.toContain('reason');
      expect(derWith).toMatchObject({ target_id: attWith.event_id, verdict: 'contradicts', cited_event_ids: [attWith.event_id] });
      expect(derWith.unknown_fields).toContain('reason');
      expect(attNone).toMatchObject({ experiment_id: 'exp2', status: 'discarded', measurement: 142.5, unit: 'ms' });
      expect(attNone.reason).toBeUndefined();
      expect(attNone.unknown_fields).toContain('reason');
      expect(derNone).toMatchObject({ target_id: attNone.event_id, verdict: 'contradicts', cited_event_ids: [attNone.event_id] });
      expect(derNone.unknown_fields).toContain('reason');
      const rec = projectEpisodes(stored, { source_id: 'build', project: 'demo', view: 'recurrence', event: evA.event_id }, now.toISOString());
      const match = rec.items.find(r => r.event_id === evA.event_id)!.recurrence_group!;
      expect(match.later_event_ids).toEqual([evC.event_id]);
      expect(match.intermediate_event_ids).toContain(evBCorr.event_id);
      const history = projectEpisodes(stored, { source_id: 'build', project: 'demo', view: 'timeline' }, now.toISOString());
      expect(history.items.find(r => r.event_id === attWith.event_id)?.reason_evidence).toBe('stated');
      expect(history.items.find(r => r.event_id === attNone.event_id)?.reason_evidence).toBe('unknown');
      });
    } finally {
      await engine.disconnect();
    }

    const status = await runCli(home, ['episodes', 'status', '--source', 'build', '--project', 'demo', '--json']);
    expect(status.exitCode).toBe(0);
    expect((JSON.parse(status.stdout) as { count: number }).count).toBe(21);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 90000);
