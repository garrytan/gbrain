#!/usr/bin/env bun
/**
 * scripts/fix-wave-gate.ts — the decision behind .github/workflows/fix-wave-gate.yml.
 *
 * A pull request into master passes ONLY when its head repository is
 * garrytan/gbrain with a matching positive integer repository id to the
 * garrytan/gbrain base repository and fork !== true (only maintainers can push
 * there; covers capy/* and garrytan/* branches).
 *
 * Everything else fails closed: outside forks (regardless of labels, branch
 * name, author, or doc/typo scope), missing/null/empty/ambiguous head or base
 * repository metadata, and non-pull-request events. No label or override can
 * bypass this gate.
 *
 * The workflow runs on pull_request_target, so both this file and the workflow
 * come from the default branch: a PR that edits either cannot change its own
 * result. This file reads only the event payload (and PR comments through the
 * REST API in --comment mode); it never sees PR code. It imports nothing
 * outside the runtime so the workflow can sparse-check-out this one file.
 *
 *   bun scripts/fix-wave-gate.ts [--event <payload.json>] [--comment]
 *
 * --event defaults to $GITHUB_EVENT_PATH. Without --comment it is the gate
 * (exit 0 pass, 1 fail). With --comment it posts the welcome comment once on a
 * failing PR (marker COMMENT_MARKER) and always exits 0.
 * Docs: docs/RELEASING.md#fix-wave-gate, CONTRIBUTING.md.
 */
import { appendFileSync, readFileSync } from 'node:fs';

export const TRUSTED_HEAD_REPO = 'garrytan/gbrain';
export const COMMENT_MARKER = '<!-- fix-wave-gate -->';
const CONTRIBUTING_URL = 'https://github.com/garrytan/gbrain/blob/master/CONTRIBUTING.md#how-an-outside-pull-request-is-handled';
const WELCOME_URL = 'https://github.com/garrytan/gbrain/blob/master/CONTRIBUTING.md#welcome-prs';

interface Repo { id?: number; full_name?: string; fork?: boolean }
interface Actor { login?: string; type?: string }
export interface GateEvent {
  action?: string;
  pull_request?: {
    number: number;
    user?: Actor;
    labels?: Array<{ name?: string }>;
    head?: { repo?: Repo | null };
    base?: { repo?: Repo | null };
  };
}
export type Reason = 'same_repo' | 'fork' | 'head_repo_missing' | 'head_repo_ambiguous' | 'not_a_pull_request';
export interface Decision { pass: boolean; reason: Reason; log: string[] }
export interface GateClient {
  commentBodies(pr: number): Promise<string[]>;
  createComment(pr: number, body: string): Promise<void>;
}

export function gateMessage(handle: string): string {
  const credit = 'crediting you in full (`Contributed by @' + handle + '`, a `Co-Authored-By:` trailer, and a `CHANGELOG.md` entry)';
  return [
    COMMENT_MARKER,
    `Thanks for this pull request, @${handle}. Here is how we handle outside contributions, so you know what to expect:`,
    '',
    '- **Responsiveness is open; the code supply chain is closed.** We triage outside issues and pull requests quickly, and we treat outside PRs as high-signal bug reports, repros, and reference implementations rather than direct merges.',
    '- **Small fixes may be used as written after our checks.** Small means at most 50 changed lines of ordinary GBrain source, plus the test. We copy the reviewed lines onto our own branch, name the author, and run our own tests.',
    `- **Larger or sensitive changes are rebuilt by us.** Anything larger—and anything touching sign-in and access, release and CI, dependencies, build and package settings, install and update code, scripts, files that instruct agents, generated or binary files, or anything that starts a program, contacts a network, reads keys, or decodes hidden text—is rebuilt on current \`master\` through our full test, evaluation, and security checks.`,
    `- **Closed, not merged.** We never execute or directly merge outside branches. Either way, accepted changes land on our own branch on \`master\`, ${credit}, closing this PR cleanly with a link to the verified commit (reporting \`master\` landing separately from prerelease, verified release attestation, and \`stable\` promotion).`,
    '',
    'For outside PRs, "closed, not merged" is the normal happy outcome and does not mean your contribution was turned down. When we do not take a change, we close the PR with a short note saying why and what would change our answer.',
    '',
    'To help us triage and verify your contribution quickly, please include:',
    '',
    '- a minimal reproduction on current `master`, or a failing test;',
    '- what goes wrong for someone using gbrain without the change;',
    '- the version you saw it on (`gbrain version`).',
    '',
    'A limit of 3 open pull requests applies only to accounts whose recent pull requests have mostly been closed without being taken. It never applies to anyone who has had a contribution accepted in the last 90 days.',
    '',
    `How we welcome contributions and which areas should start with an issue: ${WELCOME_URL}`,
    `Full details in CONTRIBUTING.md ("How an outside pull request is handled"): ${CONTRIBUTING_URL}`,
    '',
    'This comment comes from the fix-wave gate check. It is red on every outside pull request by design and is not a negative judgment of your work; accepted changes land on our own verified branch on `master` with full credit.',
  ].join('\n');
}

function hasValidRepoIdentity(repo: Repo | null | undefined): repo is { id: number; full_name: string; fork?: boolean } {
  return (
    !!repo &&
    typeof repo.full_name === 'string' &&
    repo.full_name.trim().length > 0 &&
    typeof repo.id === 'number' &&
    Number.isInteger(repo.id) &&
    repo.id > 0
  );
}

/** Pure. Fails closed for everything except an unambiguous same-repo garrytan/gbrain head. */
export function decide(event: GateEvent): Decision {
  const pr = event.pull_request;
  if (!pr) return { pass: false, reason: 'not_a_pull_request', log: ['The event has no pull_request; failing closed.'] };
  const head = pr.head?.repo;
  const base = pr.base?.repo;
  const headLabel = typeof head?.full_name === 'string' && head.full_name.trim().length > 0 ? head.full_name : 'missing/empty';
  const log = [`PR #${pr.number} by @${pr.user?.login ?? 'unknown'}; head repository ${headLabel}.`];

  if (!hasValidRepoIdentity(head) || !hasValidRepoIdentity(base)) {
    return {
      pass: false,
      reason: 'head_repo_missing',
      log: [...log, 'Missing, null, or incomplete head/base repository metadata; failing closed.'],
    };
  }

  const headIsTrustedName = head.full_name === TRUSTED_HEAD_REPO;
  const headLooksTrustedCaseInsensitive = head.full_name.toLowerCase() === TRUSTED_HEAD_REPO.toLowerCase();
  const baseIsTrusted = base.full_name === TRUSTED_HEAD_REPO;
  const sameId = head.id === base.id;

  if (headIsTrustedName && baseIsTrusted && sameId && head.fork !== true) {
    return {
      pass: true,
      reason: 'same_repo',
      log: [...log, `Head repository is ${TRUSTED_HEAD_REPO}: only maintainers can push there. Pass.`],
    };
  }

  if (!baseIsTrusted || headLooksTrustedCaseInsensitive || sameId) {
    return {
      pass: false,
      reason: 'head_repo_ambiguous',
      log: [...log, `Ambiguous repository metadata (head=${head.full_name}#${head.id} fork=${String(head.fork)}, base=${base.full_name}#${base.id}); failing closed.`],
    };
  }

  return {
    pass: false,
    reason: 'fork',
    log: [...log, `Outside head repository (${head.full_name}) cannot merge directly; accepted changes land via an independent internal implementation on ${TRUSTED_HEAD_REPO}. Fail.`],
  };
}

export interface Output { line(s: string): void; summary(s: string): void }

export async function runGate(event: GateEvent, client: GateClient, out: Output, mode: 'gate' | 'comment'): Promise<number> {
  const d = decide(event);
  for (const l of d.log) out.line(l);
  out.summary(`### Fix-wave gate: ${d.pass ? 'pass' : 'fail'} (${d.reason})\n\n${d.log.map(l => `- ${l}`).join('\n')}\n`);
  const handle = event.pull_request?.user?.login ?? 'contributor';
  if (mode === 'comment') {
    if (d.pass || !event.pull_request) return 0;
    try {
      const bodies = await client.commentBodies(event.pull_request.number);
      if (bodies.some(b => b.includes(COMMENT_MARKER))) { out.line('Welcome comment already posted.'); return 0; }
      await client.createComment(event.pull_request.number, gateMessage(handle));
      out.line('Posted the welcome comment.');
    } catch (e) {
      out.line(`::warning title=Fix-wave gate::Could not post the welcome comment: ${e instanceof Error ? e.message : String(e)}`);
    }
    return 0;
  }
  if (d.pass) return 0;
  out.line(`::error title=Fix-wave gate::${gateMessage(handle).replace(COMMENT_MARKER + '\n', '').replace(/\n+/g, ' ')}`);
  out.line('Maintainers: accepted outside contributions land through an independent internal implementation on a garrytan/gbrain branch; see docs/RELEASING.md#fix-wave-gate.');
  return 1;
}

function restClient(): GateClient {
  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const repo = process.env.GITHUB_REPOSITORY ?? TRUSTED_HEAD_REPO;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${api}/repos/${repo}${path}`, {
      ...init,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`GitHub API ${init.method ?? 'GET'} ${path} returned ${res.status}`);
    return res.json();
  };
  const pages = async <T>(path: string): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const batch = await call(`${path}?per_page=100&page=${page}`) as T[];
      all.push(...batch);
      if (batch.length < 100) return all;
    }
    throw new Error(`${path} has more than 5000 entries`);
  };
  return {
    commentBodies: async pr => (await pages<{ body?: string }>(`/issues/${pr}/comments`)).map(c => c.body ?? ''),
    createComment: async (pr, body) => { await call(`/issues/${pr}/comments`, { method: 'POST', body: JSON.stringify({ body }), headers: { 'content-type': 'application/json' } }); },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--event');
  const path = at >= 0 ? args[at + 1] : process.env.GITHUB_EVENT_PATH;
  if (!path) {
    console.log('::error title=Fix-wave gate::No event payload. Why: neither --event nor GITHUB_EVENT_PATH is set. Fix: run inside the fix-wave-gate workflow or pass --event <payload.json>.');
    process.exit(1);
  }
  const event = JSON.parse(readFileSync(path, 'utf8')) as GateEvent;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const out: Output = { line: s => console.log(s), summary: s => { if (summaryPath) appendFileSync(summaryPath, s); } };
  process.exit(await runGate(event, restClient(), out, args.includes('--comment') ? 'comment' : 'gate'));
}
