import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';

// On the Ubicloud runners a git fetch from GitHub sometimes stops moving data, against about 8 s for a healthy
// checkout. So every workflow that runs there makes git end such a fetch itself (GIT_HTTP_LOW_SPEED_*), actions/checkout
// then tries again, and every checkout is a pair: a first attempt with a wall-clock bound that may fail, a pause, then
// the same checkout again only when the first failed (it recreates the folder).
type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; 'timeout-minutes'?: number; 'continue-on-error'?: boolean };
type Job = { 'runs-on'?: unknown; strategy?: unknown; env?: Record<string, string>; steps?: Step[] };
type Workflow = { env?: Record<string, string>; jobs: Record<string, Job> };
const dir = join(import.meta.dir, '../../.github/workflows');
const workflows = readdirSync(dir).filter(f => f.endsWith('.yml')).sort()
  .map(file => ({ file, text: readFileSync(join(dir, file), 'utf8') }))
  .filter(({ text }) => /ubicloud-/.test(text) && /actions\/checkout@/.test(text))
  .map(({ file, text }) => ({ file, parsed: load(text) as Workflow }));
const isCheckout = (step: Step) => step.uses?.startsWith('actions/checkout@') ?? false;
const onUbicloud = (job: Job) => JSON.stringify([job['runs-on'], job.strategy]).includes('ubicloud-');
const stallEnv = { GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '40' };

describe('a stalled checkout is bounded and tried again', () => {
  test('the scan finds the workflows that run the full suites', () => {
    expect(workflows.map(w => w.file)).toEqual(expect.arrayContaining(['e2e.yml', 'persistence-validation.yml', 'test.yml']));
  });

  test.each(workflows.map(w => [w.file, w] as const))('%s makes git end a checkout fetch that stops moving data', (_file, w) => {
    for (const [job, spec] of Object.entries(w.parsed.jobs).filter(([, spec]) => onUbicloud(spec))) {
      for (const step of (spec.steps ?? []).filter(isCheckout)) {
        expect({ job, env: { ...w.parsed.env, ...spec.env, ...step.env } }).toMatchObject({ job, env: stallEnv });
      }
    }
  });

  test.each(workflows.map(w => [w.file, w] as const))('%s pairs every checkout with a bounded retry after a pause', (_file, w) => {
    for (const [job, spec] of Object.entries(w.parsed.jobs).filter(([, spec]) => onUbicloud(spec))) {
      const steps = spec.steps ?? [];
      for (let i = 0; i < steps.length; i++) {
        const first = steps[i];
        if (!isCheckout(first)) continue;
        const where = `${w.file} job ${job} step ${i + 1}`;
        expect({ where, id: typeof first.id, continueOnError: first['continue-on-error'], bounded: (first['timeout-minutes'] ?? 0) > 0 })
          .toEqual({ where, id: 'string', continueOnError: true, bounded: true });
        const pause = steps[i + 1];
        const retry = steps[i + 2];
        // A retry may fail quietly only when the next step runs on a successful checkout alone.
        const guarded = `steps.${first.id}.outcome == 'success' || steps.${retry?.id}.outcome == 'success'`;
        // A checkout that runs only under a condition may repeat it on the retry: skipped is never a failure, so it says the same.
        const failed = `steps.${first.id}.outcome == 'failure'`;
        const condition = first.if && retry?.if === `${first.if} && ${failed}` ? retry.if : failed;
        const continueOnError = retry?.id && steps[i + 3]?.if === guarded ? true : undefined;
        expect({ where, pause: pause && { if: pause.if, run: pause.run } }).toEqual({ where, pause: { if: condition, run: 'sleep 60' } });
        expect({ where, retry: retry && { if: retry.if, uses: retry.uses, with: retry.with, timeout: retry['timeout-minutes'], continueOnError: retry['continue-on-error'] } })
          .toEqual({ where, retry: { if: condition, uses: first.uses, with: first.with, timeout: first['timeout-minutes'], continueOnError } });
        i += 2;
      }
    }
  });

  test('those settings end a fetch from a server that stops answering', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const temp = mkdtempSync(join(tmpdir(), 'gbrain-stalled-fetch-'));
    try {
      execFileSync('git', ['init', '-q', temp]);
      const fetch = Bun.spawn(['git', '-C', temp, 'fetch', `http://127.0.0.1:${server.port}/repo`], {
        env: { PATH: process.env.PATH!, HOME: temp, ...stallEnv, GIT_HTTP_LOW_SPEED_TIME: '2' }, stderr: 'pipe', timeout: 20_000,
      });
      expect(await new Response(fetch.stderr).text()).toContain('Operation too slow');
      expect(await fetch.exited).toBe(128);
    } finally {
      server.stop(true);
      rmSync(temp, { recursive: true, force: true });
    }
  }, 30_000);

  test('gitleaks downloads the range it scans first, and a failed download fails the job before the scan', () => {
    const steps = (workflows.find(w => w.file === 'test.yml')!.parsed.jobs.gitleaks.steps ?? []);
    expect(steps.filter(isCheckout).map(s => s.with)).toEqual([{ 'fetch-depth': 0, filter: 'blob:none' }, { 'fetch-depth': 0, filter: 'blob:none' }]);
    const temp = mkdtempSync(join(tmpdir(), 'gbrain-gitleaks-history-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const commit = (file: string, text: string) => {
        writeFileSync(join(temp, 'server', file), text);
        git('-C', 'server', 'add', '-A'); git('-C', 'server', 'commit', '-qm', text);
        return git('-C', 'server', 'rev-parse', 'HEAD');
      };
      git('init', '-q', '-b', 'master', 'server');
      git('-C', 'server', 'config', 'uploadpack.allowFilter', 'true');
      git('-C', 'server', 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      const before = commit('a.txt', 'one'); commit('b.txt', 'added then removed'); git('-C', 'server', 'rm', '-q', 'b.txt');
      const head = commit('a.txt', 'two');

      // The stub stands in for gitleaks: it succeeds only if every file it would read is already here.
      writeFileSync(join(temp, 'gitleaks'), '#!/bin/sh\nfor last; do :; done\nGIT_NO_LAZY_FETCH=1 git log -p "$last" > "$HOME/scanned"\n');
      writeFileSync(join(temp, 'sleep'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(temp, 'gitleaks'), 0o755); chmodSync(join(temp, 'sleep'), 0o755);
      const script = steps.find(s => s.name?.startsWith('Scan for secrets'))!.run!
        .replaceAll('${{ github.event_name }}', 'pull_request')
        .replaceAll('${{ github.event.pull_request.base.sha }}', before)
        .replaceAll('${{ github.event.pull_request.head.sha }}', head);
      for (const reachable of [true, false]) {
        const clone = reachable ? 'healthy' : 'broken';
        git('clone', '-q', '--filter=blob:none', `file://${temp}/server`, clone);
        if (!reachable) git('-C', clone, 'remote', 'set-url', 'origin', `file://${temp}/gone`);
        const run = Bun.spawnSync(['bash', '-c', script], { cwd: join(temp, clone), env: { PATH: `${temp}:${process.env.PATH}`, HOME: temp } });
        expect({ reachable, ok: run.exitCode === 0, scanned: existsSync(join(temp, 'scanned')) }).toEqual({ reachable, ok: reachable, scanned: reachable });
        if (reachable) expect(readFileSync(join(temp, 'scanned'), 'utf8')).toContain('+added then removed');
        rmSync(join(temp, 'scanned'), { force: true });
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
