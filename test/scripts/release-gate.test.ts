/**
 * scripts/release-gate.ts + release.yml wiring: publication and the
 * latest-stable move wait for Test and E2E Tests success on the release
 * commit and for a green macOS run on its code; a failed or cancelled run publishes nothing with the next step (no
 * later commit is published in its place); dispatch backfills through the
 * same gate; non-master refs are refused.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { load } from 'js-yaml';
import { apiDeps, dispatchTarget, evaluate, gate, GATED, MACOS, reuseOutputs, type CommitDeps, type GateDeps, type GateRun, type MacosResult, type Provenance } from '../../scripts/release-gate.ts';
import type { GitHubClient } from '../../scripts/lib/gh-issue.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const run = (id: number, n: number, sha: string, status: string, conclusion: string | null, attempt = 1): GateRun => ({ id, run_number: n, run_attempt: attempt, status, conclusion, head_sha: sha, head_branch: 'master', event: 'push' });

/** The macOS run passed unless a test says otherwise. */
const macRun = (status = 'completed', conclusion: string | null = 'success'): GateRun => ({ ...run(3, 30, B, status, conclusion), event: 'workflow_dispatch', head_branch: 'release/0.60.70.0' });
function deps(runs: Record<string, GateRun[]>, reused: Record<number, Provenance> = {}, mac: MacosResult = { state: 'passed', run: macRun() }): GateDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async runsFor(file, sha) { calls.push(`runs ${file} ${sha.slice(0, 1)}`); return (runs[file] ?? []).filter(r => r.head_sha === sha); },
    async provenance(_file, r) { return reused[r.id] ?? { reused: false }; },
    async macos() { return mac; },
  };
}

describe('release gate', () => {
  test('publishes the release commit only when Test and E2E Tests both succeeded on it', async () => {
    expect(GATED.map(g => g.file)).toEqual(['test.yml', 'e2e.yml']);
    const green = deps({ 'test.yml': [run(1, 10, A, 'completed', 'success')], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] });
    expect(await evaluate(green, A, '0.60.70.0')).toMatchObject({ kind: 'publish', sha: A });
    const pending = deps({ 'test.yml': [run(1, 10, A, 'in_progress', null)], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] });
    expect(await evaluate(pending, A, '0.60.70.0')).toMatchObject({ kind: 'wait' });
    const missing = deps({ 'e2e.yml': [run(2, 20, A, 'completed', 'success')] });
    expect((await evaluate(missing, A, '0.60.70.0')).why).toContain('Test has no push run yet');
  });

  test('publishes only with a macOS run of the release\'s code; a machine that never came free reads differently from a failure', async () => {
    const green = { 'test.yml': [run(1, 10, A, 'completed', 'success')], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] };
    const mac = (result: MacosResult) => evaluate(deps(green, {}, result), A, '0.60.70.0');
    const passed = await mac({ state: 'passed', run: macRun() });
    expect(passed.kind).toBe('publish');
    expect(passed.why).toContain('macOS 26 validation passed on the same code in run 3');
    expect(await mac({ state: 'running', run: macRun('queued', null) })).toMatchObject({ kind: 'wait', why: 'macOS 26 validation run 3 is queued, waiting for a free Mac' });
    const missing = await mac({ state: 'missing' });
    expect(missing.kind).toBe('fail');
    if (missing.kind === 'fail') expect(missing.next).toContain('gh workflow run macos-validation.yml');
    const failed = await mac({ state: 'failed', run: macRun('completed', 'cancelled') });
    expect(failed.kind).toBe('fail');
    if (failed.kind === 'fail') { expect(failed.why).toContain('did not pass both macOS jobs (cancelled)'); expect(failed.next).toContain('gh run rerun 3 --failed'); }
    let t = 0;
    const noMac = await gate(deps(green, {}, { state: 'running', run: macRun('queued', null) }), { sha: A, version: '0.60.70.0', timeoutMs: 3 * 60_000, pollMs: 60_000, log: () => {}, sleep: async ms => { t += ms; }, now: () => t });
    expect(noMac.why).toContain('No check failed');
    expect(noMac.why).toContain('waiting for a free Mac');
  });

  test('a macOS run counts when it tested the release commit\'s files but for notes, with both jobs green, and never from a pull request event', async () => {
    const code = [['src/a.ts', '1'], ['package.json', '2'], ['CHANGELOG.md', '3'], ['docs/x.md', '4']];
    const macos = async (runs: GateRun[], trees: Record<string, string[][]>, jobs: Array<[string, string]> = MACOS.jobs.map(name => [name, 'success'])) => {
      const client = { async request(_method: string, path: string) {
        if (path.includes(`/workflows/${MACOS.file}/runs`)) return { workflow_runs: runs };
        const commit = /git\/trees\/(\w+)\?recursive=1$/.exec(path)?.[1];
        if (commit) return { truncated: false, tree: trees[commit]!.map(([file, sha]) => ({ path: file, sha, mode: '100644', type: 'blob' })) };
        if (path.includes('/jobs?')) return { total_count: jobs.length, jobs: jobs.map(([name, conclusion]) => ({ name, conclusion })) };
        throw new Error(path);
      } } as unknown as GitHubClient;
      return apiDeps(client).macos(A);
    };
    const same = { [A]: code, [B]: code };
    expect(await macos([macRun()], same)).toMatchObject({ state: 'passed', run: { id: 3 } });
    expect((await macos([macRun()], { [A]: code, [B]: [['src/a.ts', '1'], ['package.json', '2'], ['CHANGELOG.md', '9']] })).state).toBe('passed');
    expect((await macos([macRun()], { [A]: code, [B]: [['src/a.ts', '9'], ...code.slice(1)] })).state).toBe('missing');
    expect((await macos([macRun()], { [A]: code, [B]: [...code, ['src/b.ts', '5']] })).state).toBe('missing');
    expect((await macos([macRun()], { [A]: code, [B]: code.slice(1) })).state).toBe('missing');
    expect((await macos([{ ...macRun(), event: 'pull_request' }], same)).state).toBe('missing');
    expect((await macos([{ ...macRun(), event: 'schedule', head_branch: 'master' }], same)).state).toBe('passed');
    expect((await macos([macRun('in_progress', null)], same)).state).toBe('running');
    expect((await macos([macRun('completed', 'failure')], same)).state).toBe('failed');
    expect((await macos([macRun()], same, [[MACOS.jobs[0], 'success'], [MACOS.jobs[1], 'skipped']])).state).toBe('failed');
    // An earlier green run of the same code still counts after a newer one froze.
    expect(await macos([{ ...macRun('completed', 'cancelled'), id: 4 }, macRun()], same)).toMatchObject({ state: 'passed', run: { id: 3 } });
    const workflow = load(readFileSync(join(import.meta.dir, '../../.github/workflows', MACOS.file), 'utf8')) as { name: string; jobs: Record<string, { name: string }> };
    expect(workflow.name).toBe(MACOS.name);
    expect(Object.values(workflow.jobs).map(job => job.name)).toEqual([...MACOS.jobs]);
  });

  test('a failed run publishes nothing and names the repair and the re-run of the Release run', async () => {
    const red = deps({ 'test.yml': [run(1, 10, A, 'completed', 'failure')], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] });
    const v = await evaluate(red, A, '0.60.70.0');
    expect(v.kind).toBe('fail');
    if (v.kind !== 'fail') return;
    expect(v.why).toContain('v0.60.70.0 is not published and latest-stable does not move');
    expect(v.next).toContain('Master red: Test');
    expect(v.next).toContain('gh run rerun 1');
    expect(v.next).toContain('re-run this Release run');
    expect(v.next).not.toContain('gh workflow run release.yml');
    const rerunGreen = deps({ 'test.yml': [run(1, 10, A, 'completed', 'failure'), run(1, 10, A, 'completed', 'success', 2)], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] });
    expect((await evaluate(rerunGreen, A, '0.60.70.0')).kind).toBe('publish');
  });

  test('a cancelled or skipped run publishes nothing, and no later master commit is published in its place', async () => {
    for (const conclusion of ['cancelled', 'skipped']) {
      const d = deps({
        'test.yml': [run(1, 10, A, 'completed', conclusion), run(3, 11, B, 'completed', 'success')],
        'e2e.yml': [run(2, 20, A, 'completed', 'success'), run(4, 21, B, 'completed', 'success')],
      });
      const v = await evaluate(d, A, '0.60.70.0');
      expect(v).toMatchObject({ kind: 'fail', sha: A });
      expect(v.kind === 'fail' && v.next).toContain('gh run rerun 1');
      expect(v.kind === 'fail' && v.next).not.toContain('gh workflow run release.yml');
      expect(d.calls.some(c => c.endsWith(' b'))).toBe(false);
    }
  });

  test('a publish names the full-suite run each workflow reused, and writes both ids', async () => {
    const d = deps({ 'test.yml': [run(1, 10, A, 'completed', 'success')], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] }, { 1: { reused: true, run_id: 900, run_attempt: 2, sha: B } });
    const v = await evaluate(d, A, '0.60.70.0');
    expect(v).toMatchObject({ kind: 'publish', sha: A, sources: [{ workflow: 'Test', run_id: 1, reused: { run_id: 900, run_attempt: 2, sha: B } }, { workflow: 'E2E Tests', run_id: 2 }] });
    expect(v.why).toContain('Test reused full-suite run 900 attempt 2');
    expect(v.why).toContain('E2E Tests ran in full in run 2');
    if (v.kind !== 'publish') return;
    expect(reuseOutputs(v.sources)).toBe('test_reused_run_id=900\ne2e_reused_run_id=\n');
  });

  test('a reused push run whose reuse record cannot be read publishes nothing and names the re-run', async () => {
    const d = deps({ 'test.yml': [run(1, 10, A, 'completed', 'success')], 'e2e.yml': [run(2, 20, A, 'completed', 'success')] }, { 2: { problem: "run 2 has no 'reused-full-suite' artifact" } });
    const v = await evaluate(d, A, '0.60.70.0');
    expect(v.kind).toBe('fail');
    if (v.kind !== 'fail') return;
    expect(v.why).toContain('E2E Tests run 2');
    expect(v.why).toContain("no 'reused-full-suite' artifact");
    expect(v.why).toContain('v0.60.70.0 is not published');
    expect(v.next).toContain('gh run rerun 2');
    expect(v.next).toContain('re-run this Release run');
    expect(v.next).not.toContain('gh workflow run release.yml');
  });

  test('the poller waits while CI runs and fails naming the re-run of the Release run at its deadline', async () => {
    let t = 0;
    const lines: string[] = [];
    const states = [run(1, 10, A, 'queued', null), run(1, 10, A, 'in_progress', null), run(1, 10, A, 'completed', 'success')];
    let i = 0;
    const d: GateDeps = {
      async runsFor(file) { return file === 'test.yml' ? [states[Math.min(i++, 2)]!] : [run(2, 20, A, 'completed', 'success')]; },
      async provenance() { return { reused: false }; },
      async macos() { return { state: 'passed', run: macRun() }; },
    };
    const v = await gate(d, { sha: A, version: '0.60.70.0', timeoutMs: 10 * 60_000, pollMs: 60_000, log: l => lines.push(l), sleep: async ms => { t += ms; }, now: () => t });
    expect(v.kind).toBe('publish');
    expect(lines).toHaveLength(2);
    const stuck = deps({ 'test.yml': [run(1, 10, A, 'in_progress', null)], 'e2e.yml': [] });
    t = 0;
    const late = await gate(stuck, { sha: A, version: '0.60.70.0', timeoutMs: 3 * 60_000, pollMs: 60_000, log: () => {}, sleep: async ms => { t += ms; }, now: () => t });
    expect(late.kind).toBe('fail');
    if (late.kind === 'fail') expect(late.next).toContain('re-run this Release run');
  });
});

describe('a workflow_dispatch gates only the release commit', () => {
  const D = 'd'.repeat(40);
  const E = 'e'.repeat(40);
  /** Master's first-parent line, newest first: C and B landed after the release commit A of 0.60.71.0; D is 0.60.70.0. */
  const history = (): CommitDeps & { reads: string[] } => {
    const parent: Record<string, string | null> = { [C]: B, [B]: A, [A]: D, [D]: E, [E]: null };
    const version: Record<string, string> = { [C]: '0.60.71.0', [B]: '0.60.71.0', [A]: '0.60.71.0', [D]: '0.60.70.0', [E]: '0.60.69.0' };
    const reads: string[] = [];
    return { reads, async firstParent(sha) { reads.push(sha.slice(0, 1)); return parent[sha]!; }, async versionAt(sha) { return version[sha]!; } };
  };

  test('a dispatch whose HEAD is the commit that last changed VERSION gates that commit', async () => {
    expect(await dispatchTarget(history(), A, '0.60.71.0')).toEqual({ kind: 'gate', sha: A });
  });

  test('a dispatch on a later master HEAD resolves the release commit and refuses with the re-run of its Release run', async () => {
    const h = history();
    const v = await dispatchTarget(h, C, '0.60.71.0');
    expect(v).toMatchObject({ kind: 'fail', sha: A });
    expect(h.reads).toEqual(['c', 'b', 'a']);
    if (v.kind !== 'fail') return;
    expect(v.why).toContain(`master HEAD ${C.slice(0, 12)}`);
    expect(v.why).toContain(`v0.60.71.0's release commit is ${A.slice(0, 12)}`);
    expect(v.next).toContain(`gh run list --workflow release.yml --commit ${A} --event push`);
    expect(v.next).toContain('gh run rerun');
    expect(v.next).not.toContain('gh workflow run release.yml');
  });

  test('the API deps read the first parent and VERSION at a commit', async () => {
    const paths: string[] = [];
    const client: GitHubClient = {
      async request<T>(_m: string, path: string): Promise<T> {
        paths.push(path);
        if (path === `repos/{repo}/commits/${C}`) return { parents: [{ sha: B }, { sha: D }] } as T;
        if (path === `repos/{repo}/commits/${E}`) return { parents: [] } as T;
        if (path === `repos/{repo}/contents/VERSION?ref=${B}`) return { encoding: 'base64', content: Buffer.from('0.60.71.0\n').toString('base64') } as T;
        throw new Error(`unexpected ${path}`);
      },
    };
    const api = apiDeps(client);
    expect(await api.firstParent(C)).toBe(B);
    expect(await api.firstParent(E)).toBeNull();
    expect(await api.versionAt(B)).toBe('0.60.71.0');
  });
});

/** A one-entry zip, enough for readZipEntry. */
function zipOf(name: string, content: string): Uint8Array {
  const data = Buffer.from(content);
  const body = deflateRawSync(data);
  const file = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28); central.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + file.length, 12); end.writeUInt32LE(30 + file.length + body.length, 16);
  return new Uint8Array(Buffer.concat([local, file, body, central, file, end]));
}

describe('release gate reads reuse provenance from the push run', () => {
  const client = (jobs: Array<{ name: string; conclusion: string | null }>, record?: unknown): GitHubClient & { paths: string[] } => {
    const paths: string[] = [];
    return {
      paths,
      async request<T>(_m: string, path: string): Promise<T> {
        paths.push(path);
        if (path.includes('/attempts/3/jobs')) return { total_count: jobs.length, jobs } as T;
        if (path.includes('/artifacts?name=reused-full-suite')) return { artifacts: record === undefined ? [] : [{ id: 77, name: 'reused-full-suite', expired: false }] } as T;
        throw new Error(`unexpected ${path}`);
      },
      async download() { return zipOf('reuse.json', JSON.stringify(record)); },
    };
  };
  const pushRun = run(5, 50, A, 'completed', 'success', 3);
  const rec = { reuse: true, workflow: 'Test', push_sha: A, tree: C, source_run_id: 900, source_run_attempt: 1, source_sha: B };

  test('a succeeded reused-full-suite job in the latest attempt yields the validated source run', async () => {
    const c = client([{ name: 'test-status', conclusion: 'success' }, { name: 'reused-full-suite', conclusion: 'success' }], rec);
    expect(await apiDeps(c).provenance('test.yml', pushRun)).toEqual({ reused: true, run_id: 900, run_attempt: 1, sha: B });
    expect(c.paths[0]).toBe('repos/{repo}/actions/runs/5/attempts/3/jobs?per_page=100&page=1');
  });

  test('no reused-full-suite job, or a skipped one, means the push ran in full', async () => {
    expect(await apiDeps(client([{ name: 'test-status', conclusion: 'success' }])).provenance('test.yml', pushRun)).toEqual({ reused: false });
    expect(await apiDeps(client([{ name: 'reused-full-suite', conclusion: 'skipped' }])).provenance('test.yml', pushRun)).toEqual({ reused: false });
  });

  test('a reused job without a valid record for this workflow and push is a problem, never a full run', async () => {
    const missing = await apiDeps(client([{ name: 'reused-full-suite', conclusion: 'success' }])).provenance('test.yml', pushRun);
    expect('problem' in missing && missing.problem).toContain("no 'reused-full-suite' artifact");
    const otherPush = await apiDeps(client([{ name: 'reused-full-suite', conclusion: 'success' }], { ...rec, push_sha: B })).provenance('test.yml', pushRun);
    expect('problem' in otherPush && otherPush.problem).toContain('not ' + A);
    const otherWorkflow = await apiDeps(client([{ name: 'reused-full-suite', conclusion: 'success' }], rec)).provenance('e2e.yml', pushRun);
    expect('problem' in otherWorkflow && otherWorkflow.problem).toContain('not E2E Tests');
    const failed = await apiDeps(client([{ name: 'reused-full-suite', conclusion: 'failure' }], rec)).provenance('test.yml', pushRun);
    expect('problem' in failed && failed.problem).toContain('concluded failure');
  });
});

describe('release.yml waits for the CI gate', () => {
  const wf = load(readFileSync(join(import.meta.dir, '../../.github/workflows/release.yml'), 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, { needs?: string[] | string; if?: string; steps: Array<{ run?: string; with?: Record<string, string>; env?: Record<string, string> }>; permissions?: Record<string, string> }> };
  test('build, release, latest-stable and the publish jobs need ci-gate and use its commit', () => {
    expect(wf.on.workflow_dispatch).toBeDefined();
    const gateJob = wf.jobs['ci-gate']!;
    expect(gateJob.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(gateJob.steps.some(s => s.run?.includes('bun scripts/release-gate.ts --sha "$GITHUB_SHA"') && s.run.includes('--ref "$GITHUB_REF"') && s.run.includes('--event "$GITHUB_EVENT_NAME"'))).toBe(true);
    for (const job of ['build', 'release', 'publish-template', 'publish-codex-plugin']) {
      expect(wf.jobs[job]!.needs).toContain('ci-gate');
      expect(wf.jobs[job]!.if).toContain("needs.ci-gate.outputs.publish == 'true'");
      // A release dry run (addon_dry_run) skips ci-gate and builds the dispatched commit; every real run builds ci-gate's commit.
      expect(wf.jobs[job]!.steps[0]!.with?.ref).toBe(job === 'build' ? '${{ inputs.addon_dry_run && github.sha || needs.ci-gate.outputs.sha }}' : '${{ needs.ci-gate.outputs.sha }}');
    }
    const steps = wf.jobs.release!.steps;
    expect(steps.find(s => s.with?.target_commitish)!.with!.target_commitish).toBe('${{ needs.ci-gate.outputs.sha }}');
    const advance = steps.find(s => s.run?.includes('refs/tags/latest-stable'))!;
    expect(advance.run).toContain('git push --force-with-lease="$lease_arg" origin "${RELEASE_SHA}:refs/tags/latest-stable"');
    expect(advance.env!.RELEASE_SHA).toBe('${{ needs.ci-gate.outputs.sha }}');
  });

  test('publish-template takes the template tree hash from the gated commit, not github.sha', () => {
    const push = wf.jobs['publish-template']!.steps.find(s => s.run?.includes('git push --force-with-lease='))!;
    expect(push.env!.RELEASE_SHA).toBe('${{ needs.ci-gate.outputs.sha }}');
    expect(push.run).toContain('TEMPLATE_TREE_HASH="$(git rev-parse "${RELEASE_SHA}:templates/bootstrap/template-repo" 2>/dev/null || true)"');
    expect(push.run!.indexOf('TEMPLATE_TREE_HASH="$(git rev-parse')).toBeLessThan(push.run!.indexOf('cd /tmp/template-tree'));
    expect(push.env!.TEMPLATE_TREE_HASH).toBeUndefined();
    expect(readFileSync(join(import.meta.dir, '../../.github/workflows/release.yml'), 'utf8')).not.toContain('template_tree_hash');
  });
});
