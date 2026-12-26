/**
 * .github/workflows/fix-wave-gate.yml + scripts/fix-wave-gate.ts — the contributor gate.
 *
 * Protects: PRs into master pass ONLY when head.repo is unambiguously
 * garrytan/gbrain (matching positive integer repo id with base.repo and
 * fork !== true); no label (including the retired `maintainer-override` label),
 * allowlist, doc/typo label, or outside author can admit an external PR;
 * missing/null/empty/ambiguous repository metadata fails closed; a PR cannot
 * change its own result by editing the workflow or script.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import * as gateModule from '../../scripts/fix-wave-gate.ts';
import {
  COMMENT_MARKER, decide, gateMessage, runGate,
  type GateClient, type GateEvent,
} from '../../scripts/fix-wave-gate.ts';

const ROOT = join(import.meta.dir, '..', '..');
const FIXTURES = join(ROOT, 'test', 'fixtures', 'fix-wave-gate');
const load = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as GateEvent;

interface LegacyTimelineEvent {
  id: number;
  event: string;
  label: { name: string };
  actor: { login: string; type: string };
  created_at: string;
}

const legacyLabeled = (login: string, type: string, id: number): LegacyTimelineEvent =>
  ({ id, event: 'labeled', label: { name: 'maintainer-override' }, actor: { login, type }, created_at: `2026-10-05T0${id}:00:00Z` });

function fakeClient(legacyTimeline: LegacyTimelineEvent[] = [], comments: string[] = []) {
  const calls: string[] = [];
  const client = {
    labelEvents: async () => { calls.push('labelEvents'); return legacyTimeline; },
    commentBodies: async () => { calls.push('commentBodies'); return comments; },
    createComment: async (_pr: number, body: string) => { calls.push('createComment'); comments.push(body); },
  } as GateClient;
  return { client, calls, comments };
}

async function gate(event: GateEvent, client: GateClient, mode: 'gate' | 'comment' = 'gate') {
  const lines: string[] = [];
  const summary: string[] = [];
  const code = await runGate(event, client, { line: s => lines.push(s), summary: s => summary.push(s) }, mode);
  return { code, out: lines.join('\n'), summary: summary.join('') };
}

describe('fix-wave gate decision', () => {
  test('a fork PR with a GBRA-looking branch name fails with the outside-PR handling message', async () => {
    const { client, calls } = fakeClient();
    const r = await gate(load('fork-gbra-branch.opened.json'), client);
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('stays open');
    expect(r.out).not.toContain('within 48 hours of the label going on');
    expect(r.out).not.toContain('small-fix');
    expect(r.out).toContain('Responsiveness is open; the code supply chain is closed.');
    expect(r.out).toContain('Small fixes may be used as written after our checks.');
    expect(r.out).toContain('at most 50 changed lines of ordinary GBrain source, plus the test');
    expect(r.out).toContain('Larger or sensitive changes are rebuilt by us.');
    expect(r.out).toContain('We never execute or directly merge outside branches.');
    expect(r.out).toContain('closing this PR cleanly with a link to the verified commit');
    expect(r.out).toContain('what would change our answer');
    expect(r.out).toContain('a failing test');
    expect(r.out).toContain('You can have at most 20 pull requests open, drafts included.');
    expect(r.out).not.toContain('3 open pull requests');
    expect(r.out).toContain('Contributed by @alice-example');
    expect(r.out).toContain('Co-Authored-By:');
    expect(r.out).toContain('CHANGELOG.md');
    expect(r.out).toContain('CONTRIBUTING.md#how-an-outside-pull-request-is-handled');
    expect(r.out).toContain('CONTRIBUTING.md#welcome-prs');
    expect(r.out).not.toContain('maintainer-override');
    expect(r.out).not.toContain('direct-merge exception');
    expect(r.out).not.toContain('signed-release pipeline');
    expect(r.out).not.toContain('attested-release');
    expect(r.summary).toContain('fail (fork)');
    expect(calls).toEqual([]);
  });

  test('former maintainer-override label CANNOT admit an external PR, even when labeled by garrytan', async () => {
    const event = load('fork-override.labeled.json');
    const { client, calls } = fakeClient([legacyLabeled('garrytan', 'User', 1)]);
    const r = await gate(event, client);
    expect(r.code).toBe(1);
    expect(r.summary).toContain('fail (fork)');
    expect(r.out).not.toContain('::notice title=Fix-wave gate override::');
    expect(r.out).not.toContain('maintainer-override');
    expect(calls).toEqual([]);
    expect(decide(event)).toMatchObject({ pass: false, reason: 'fork' });

    // Neither docs/typo labels, bots, nor a trusted maintainer opening from a fork can bypass the gate.
    const docsFork: GateEvent = {
      ...event,
      pull_request: {
        ...event.pull_request!,
        user: { login: 'garrytan', type: 'User' },
        labels: [{ name: 'docs' }, { name: 'typo' }, { name: 'maintainer-override' }],
      },
    };
    expect(decide(docsFork)).toMatchObject({ pass: false, reason: 'fork' });
  });

  test('override symbols and maintainer allowlist are removed from scripts/fix-wave-gate.ts', () => {
    expect('OVERRIDE_LABEL' in gateModule).toBe(false);
    expect('MAINTAINERS' in gateModule).toBe(false);
    expect('isHumanMaintainer' in gateModule).toBe(false);
    expect('needsTimeline' in gateModule).toBe(false);
    const script = readFileSync(join(ROOT, 'scripts', 'fix-wave-gate.ts'), 'utf8');
    expect(script).not.toContain('maintainer-override');
    expect(script).not.toContain('maintainer_override');
    expect(script).not.toContain('override_not_by_maintainer');
  });

  test('genuine internal same-repo rewrite branches pass cleanly without any API call', async () => {
    const { client, calls } = fakeClient();
    const capyBranch = await gate(load('same-repo.synchronize.json'), client);
    expect(capyBranch.code).toBe(0);
    expect(capyBranch.summary).toContain('pass (same_repo)');
    expect(calls).toEqual([]);

    const maintainerBranch = load('same-repo.synchronize.json');
    (maintainerBranch.pull_request!.head as { ref?: string }).ref = 'garrytan/fix-rewrite-only';
    expect(decide(maintainerBranch)).toMatchObject({ pass: true, reason: 'same_repo' });
  });

  test('missing, null, empty, or ambiguous head/base repository metadata fails closed', async () => {
    const deleted = await gate(load('deleted-fork.synchronize.json'), fakeClient().client);
    expect(deleted.code).toBe(1);
    expect(deleted.summary).toContain('head_repo_missing');
    expect(decide({})).toMatchObject({ pass: false, reason: 'not_a_pull_request' });

    const baseTrusted = { id: 1001, full_name: 'garrytan/gbrain' };
    const missingCases: Array<[string, GateEvent]> = [
      ['missing head', { pull_request: { number: 1, base: { repo: baseTrusted } } }],
      ['empty head.repo', { pull_request: { number: 2, head: { repo: {} }, base: { repo: baseTrusted } } }],
      ['empty full_name', { pull_request: { number: 3, head: { repo: { id: 1001, full_name: '' } }, base: { repo: baseTrusted } } }],
      ['whitespace full_name', { pull_request: { number: 4, head: { repo: { id: 1001, full_name: '   ' } }, base: { repo: baseTrusted } } }],
      ['missing head id', { pull_request: { number: 5, head: { repo: { full_name: 'garrytan/gbrain' } }, base: { repo: baseTrusted } } }],
      ['zero head id', { pull_request: { number: 6, head: { repo: { id: 0, full_name: 'garrytan/gbrain' } }, base: { repo: baseTrusted } } }],
      ['negative head id', { pull_request: { number: 7, head: { repo: { id: -5, full_name: 'garrytan/gbrain' } }, base: { repo: baseTrusted } } }],
      ['null base.repo', { pull_request: { number: 8, head: { repo: { ...baseTrusted, fork: false } }, base: { repo: null } } }],
      ['missing base id', { pull_request: { number: 9, head: { repo: { ...baseTrusted, fork: false } }, base: { repo: { full_name: 'garrytan/gbrain' } } } }],
    ];
    for (const [label, ev] of missingCases) {
      expect(decide(ev), label).toMatchObject({ pass: false, reason: 'head_repo_missing' });
    }

    const ambiguousCases: Array<[string, GateEvent]> = [
      ['spoofed name different id', { pull_request: { number: 10, head: { repo: { id: 2002, full_name: 'garrytan/gbrain', fork: false } }, base: { repo: baseTrusted } } }],
      ['trusted name with fork=true', { pull_request: { number: 11, head: { repo: { id: 1001, full_name: 'garrytan/gbrain', fork: true } }, base: { repo: baseTrusted } } }],
      ['matching id different name', { pull_request: { number: 12, head: { repo: { id: 1001, full_name: 'alice-example/gbrain', fork: true } }, base: { repo: baseTrusted } } }],
      ['case mismatch on trusted name', { pull_request: { number: 13, head: { repo: { id: 1001, full_name: 'GARRYTAN/GBRAIN', fork: false } }, base: { repo: baseTrusted } } }],
      ['untrusted base repo', { pull_request: { number: 14, head: { repo: { id: 1001, full_name: 'other-org/gbrain', fork: false } }, base: { repo: { id: 1001, full_name: 'other-org/gbrain' } } } }],
    ];
    for (const [label, ev] of ambiguousCases) {
      expect(decide(ev), label).toMatchObject({ pass: false, reason: 'head_repo_ambiguous' });
    }
  });

  test('gateMessage states small-fix reuse and rebuild rules with contributor credit and no override or internal jargon', () => {
    const body = gateMessage('alice-example');
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain('Small fixes may be used as written after our checks.');
    expect(body).toContain('at most 50 changed lines of ordinary GBrain source, plus the test');
    expect(body).toContain('We copy the reviewed lines onto our own branch, name the author, and run our own tests.');
    expect(body).toContain('Larger or sensitive changes are rebuilt by us.');
    expect(body).toContain('sign-in and access, release and CI, dependencies, build and package settings, install and update code, scripts, files that instruct agents, generated or binary files');
    expect(body).toContain('We never execute or directly merge outside branches.');
    expect(body).toContain('crediting you in full (`Contributed by @alice-example`, a `Co-Authored-By:` trailer, and a `CHANGELOG.md` entry)');
    expect(body).toContain('reporting `master` landing separately from prerelease, verified release attestation, and `stable` promotion');
    expect(body).toContain('accepted changes land on our own verified branch on `master` with full credit');

    // Never advertise direct-merge exceptions, unverified signing claims, or internal bookkeeping jargon.
    for (const forbidden of [
      'maintainer-override',
      'direct-merge exception',
      'Direct external merges are rare exceptions',
      'signed-release pipeline',
      'attested-release',
      'origin-proof',
      'owning_gbra_thread',
      'r151_text_only_verified',
      'OSS-INTAKE',
      'R151',
    ]) {
      expect(body, forbidden).not.toContain(forbidden);
    }
  });

  test('the welcome comment posts once on a failing PR and never on a same-repo PR', async () => {
    const fake = fakeClient();
    const first = await gate(load('fork-gbra-branch.opened.json'), fake.client, 'comment');
    expect(first.code).toBe(0);
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]).toBe(gateMessage('alice-example'));
    expect(fake.comments[0].startsWith(COMMENT_MARKER)).toBe(true);
    await gate(load('fork-gbra-branch.opened.json'), fake.client, 'comment');
    expect(fake.comments).toHaveLength(1);

    const overrideFake = fakeClient([legacyLabeled('garrytan', 'User', 1)]);
    const overrideComment = await gate(load('fork-override.labeled.json'), overrideFake.client, 'comment');
    expect(overrideComment.code).toBe(0);
    expect(overrideFake.comments).toHaveLength(1);

    const same = fakeClient();
    await gate(load('same-repo.synchronize.json'), same.client, 'comment');
    expect(same.calls).toEqual([]);
  });
});

describe('fix-wave gate workflow', () => {
  const text = readFileSync(join(ROOT, '.github', 'workflows', 'fix-wave-gate.yml'), 'utf8');
  type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  const wf = loadYaml(text) as { on: Record<string, { types: string[] }>; permissions: unknown; jobs: Record<string, { permissions: Record<string, string>; steps: Step[]; if?: string }> };

  test('a PR that edits the workflow or the gate script cannot change its own result', async () => {
    // pull_request_target runs the default-branch copy of both files; a pull_request trigger would run the PR's copy.
    expect(Object.keys(wf.on)).toEqual(['pull_request_target']);
    // An outside PR opened against another branch can carry a passing job of its own named contributor-gate. Moving that PR
    // to master starts nothing, so the real check must have run, and failed, before the move.
    expect(Object.keys(wf.on.pull_request_target)).toEqual(['types']);
    expect(wf.jobs['contributor-gate'].if).toBeUndefined();
    expect([...wf.on.pull_request_target.types].sort()).toEqual(['opened', 'reopened', 'synchronize']);
    const scripts: Record<string, string> = { 'contributor-gate': 'scripts/fix-wave-gate.ts\nscripts/ci-doc-deletion-guard.ts\n', 'welcome-comment': 'scripts/fix-wave-gate.ts' };
    for (const [name, job] of Object.entries(wf.jobs)) {
      const checkouts = job.steps.filter(s => s.uses?.startsWith('actions/checkout@'));
      expect(checkouts).toHaveLength(2);
      for (const checkout of checkouts) expect(checkout.with).toEqual({ 'persist-credentials': false, 'sparse-checkout': scripts[name], 'sparse-checkout-cone-mode': false });
    }
    // Only the steps that fetch or compare the PR's commits as Git data may name them (test/scripts/rust-master-preserved-workflow.test.ts).
    const readsCommits = wf.jobs['contributor-gate'].steps.filter(s => /pull_request\.head|refs\/pull|head\.sha|head_ref/.test(JSON.stringify(s)));
    expect(readsCommits.map(s => s.name)).toEqual(['Fetch master and the PR as Git data', 'Refuse a Rust PR that undoes master', 'Refuse a large CHANGELOG.md deletion or move']);
    const decide = wf.jobs['contributor-gate'].steps.findIndex(s => s.run === 'bun scripts/fix-wave-gate.ts');
    expect(decide).toBeGreaterThan(0);
    expect(decide).toBeLessThan(wf.jobs['contributor-gate'].steps.indexOf(readsCommits[0]!));
    expect(text).not.toMatch(/\bref:/);
    expect(text).not.toContain('maintainer-override');
    for (const job of Object.values(wf.jobs)) for (const s of job.steps) expect(s.run ?? '').not.toContain('${{');
    // The decision never reads the PR's files, so a fork PR that rewrites the gate still fails.
    expect((await gate(load('fork-edits-gate.synchronize.json'), fakeClient().client)).code).toBe(1);
  });

  test('permissions are minimal, actions are pinned by SHA and the script needs no dependencies', () => {
    expect(wf.permissions).toEqual({});
    expect(wf.jobs['contributor-gate'].permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(wf.jobs['welcome-comment'].permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
    expect(wf.jobs['welcome-comment'].if).toBe("github.event.action == 'opened' && github.event.pull_request.base.ref == 'master' && github.event.pull_request.head.repo.full_name != 'garrytan/gbrain'");
    for (const job of Object.values(wf.jobs)) for (const s of job.steps) if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    const script = readFileSync(join(ROOT, 'scripts', 'fix-wave-gate.ts'), 'utf8');
    const imports = [...script.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]);
    expect(imports.every(i => i.startsWith('node:'))).toBe(true);
  });

  test('the CLI entry decides offline from an event payload and refuses maintainer-override', () => {
    const run = (name: string) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'fix-wave-gate.ts'), '--event', join(FIXTURES, name)], {
      encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_API_URL: 'http://127.0.0.1:9' },
    });
    const same = run('same-repo.synchronize.json');
    expect(same.status).toBe(0);
    expect(same.stdout).toContain('Pass.');
    const fork = run('fork-edits-gate.synchronize.json');
    expect(fork.status).toBe(1);
    expect(fork.stdout).toContain('::error title=Fix-wave gate::');
    const override = run('fork-override.labeled.json');
    expect(override.status).toBe(1);
    expect(override.stdout).toContain('::error title=Fix-wave gate::');
    expect(override.stdout).not.toContain('maintainer-override');
  });
});
