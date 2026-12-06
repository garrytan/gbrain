/**
 * The nightly gbrain check: one gbrain ref per invocation, the dev set's suites for a tier, outcome rows appended to
 * <night dir>/outcomes.jsonl as each suite finishes, then the report (report.ts).
 *
 *   bun eval/runner/nightly/run.ts --ref master|stable|<sha> --tier nightly|matrix|smoke --out <dir> [--night YYYY-MM-DD]
 *     [--suites a,b] [--items x,y] [--readers m1,m2] [--k N] [--gbrain-clone <path>] [--devset <file>] [--cache <dir>]
 *     [--fake | --paid --budget-ledger <path> (--budget-run-id <id> | --night-cap-usd <n> --month-cap-usd <n>)]
 *     [--pg-admin <url> [--pg-template <database>]] [--pg15-admin <url>] [--previous-ref <ref>] [--old-ref <ref>]
 *     [--cat40-slot-allowance-usd <n>]
 *   bun eval/runner/nightly/run.ts --resume <night dir>
 *   bun eval/runner/nightly/run.ts --ref <sha> --tier bisect --suites <id> --items a,b [--readers m] --gbrain-clone <path> --night-dir <dir>
 *
 * The ref resolves to a commit in the gbrain clone, which is built into a verified
 * overlay (gbrain-under-test.ts); the refresh-barrier harness gets a Git worktree of the same commit, because it reads the
 * root's HEAD. A suite whose requires.gbrain_commit is not an ancestor of the commit is skipped, and the report says why;
 * each item of a skipped or unbuilt suite gets a skipped outcome row with the reason, which a resume replaces once it runs.
 *
 * Tiers:
 *   nightly  tool-contract-replay, concurrent-writers and system-smokes, all keyless. The two write-agent suites
 *            (refresh-barrier-agents, refused-write-agents) passed every trial night after night, so they run weekly, on
 *            the matrix tier only
 *   matrix   every suite; claude-opus-5-5 and gemini-4-neon; k = 3 on agent suites, 1 on QA, except that a suite whose config
 *            names stable_trials runs that many on --ref stable (Cat 40 world M runs one trial on stable and three on
 *            master; report.ts then compares the two at pass^1 and files no strong flip between unequal trial counts).
 *            The stable leg is skipped when stable is within STABLE_SKIP_RELEASES releases of master (stableLegSkip): it
 *            writes a night with every suite skipped and the reason, exits 0, and master's report compares with last
 *            week's matrix master night instead. `bun eval/runner/nightly/run.ts --stable-leg-check` prints the decision
 *            without a VM.
 *   smoke    every item once on master with both readers
 *   bisect   one suite's firing items on one commit (bisect.ts calls it)
 * Keyless suites (replay, trials, smokes) never call a model and run without keys on every tier. Suites that call models
 * need --fake (every runner's own keyless path: Cat 40's scripted agents on keyword-only slots, Part C's fake provider,
 * memory-qa's fake system) or --paid with the night's ledger run, which run.ts opens itself from --night-cap-usd and
 * --month-cap-usd (ledger.ts) when no --budget-run-id is given.
 *
 * The Postgres trials clone their brains from --pg-template, or from a template the night builds with the commit's own
 * schema. The system smokes upgrade from the previous master night's commit (else --previous-ref, else the commit's first parent)
 * and from the old release (--old-ref, default the smokes' OLD_RELEASE).
 *
 * Suites run in parallel, each in its own child processes (adapters.ts). The night directory is <out>/<night>/<ref>
 * (the first 12 characters of a sha), holding night.json, outcomes.jsonl, each suite's work under suites/, and the report.
 * --ref stable reads gbrain's stable release at launch: the peeled commit of the `stable` tag on the clone's origin,
 * fetched into the clone when it lacks it (resolveStable), recorded in night.json's stable field. It fails closed when
 * the remote can't be read, has no stable tag or the commit can't be fetched, and never falls back to the clone's own
 * stable tag, which a plain fetch doesn't move.
 * --resume reruns what is missing, skipped or recorded as a harness failure, except an answer cut off at its output limit,
 * which a rerun would only repeat (outcome.ts resumable), on the gbrain commit the night started on (its ref may have
 * moved since), after settling the stopped run's open ledger reservations (ledger.ts reconcile), at most twice per night;
 * run it only once every child of the stopped run has exited. A fresh run into a night directory that already holds
 * night.json is refused and points to --resume. A ledger run this night opened itself (from --night-cap-usd and
 * --month-cap-usd) is closed when the night, or a later resume of it, ends without a stop; a run passed in with
 * --budget-run-id belongs to its opener, which closes it (ledger.ts close). A stop exits with a code and the line to resume:
 *   3 NIGHTLY_CAP_STOP  the night's ledger run or the 30-night cap is spent; paid suites stopped where they were
 *   4 NIGHTLY_VM_LOST   the runner was signalled (the machine is going away); running children were killed
 *   5 NIGHTLY_HARNESS   a suite failed to run or recorded harness or provider failures other than cut-off answers; its
 *                       rows are counted apart
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { ledgerStatus } from '../budget-ledger.ts';
import { PaidArmRefusal, requirePaidArm } from '../paid-arm.ts';
import { ADAPTERS, callsModels, skippedRows, suiteJudges, type NightContext, type SuiteRun, type Tier, worktreeAt } from './adapters.ts';
import { DEVSET_PATH, loadDevSet, suiteDigest, type DevSet } from './devset.ts';
import { NightlyCache } from './judge-cache.ts';
import { closeOwnedNightRun, NIGHTLY_RUNNER_PREFIX, NightlyCapStop, openNightRun, reconcileNightRun } from './ledger.ts';
import { appendOutcome, outcomeKey, qualifiedModel, readOutcomes, resumable, type Outcome } from './outcome.ts';
import { findPreviousMatrixNight, findPreviousNight, writeReport, type NightManifest, type StableLeg, type StableResolution, type SuiteStatus } from './report.ts';
import { OLD_RELEASE } from './smokes/upgrade-from-old.ts';

const REPO = resolve(import.meta.dir, '../../..');
export const EXIT = { NIGHTLY_CAP_STOP: 3, NIGHTLY_VM_LOST: 4, NIGHTLY_HARNESS: 5 } as const;
/** Retries of one night (resumes after the first invocation). */
export const MAX_RETRIES = 2;
const FRONTIER = ['claude-opus-5-5', 'gemini-4-neon'];

export const TIERS: Record<Tier, { suites: string[] | null; readers: string[] | null; k: number | null }> = {
  nightly: { suites: ['tool-contract-replay', 'concurrent-writers', 'system-smokes'], readers: ['gemini-4-neon'], k: null },
  matrix: { suites: null, readers: FRONTIER, k: null },
  smoke: { suites: null, readers: FRONTIER, k: 1 },
  bisect: { suites: null, readers: null, k: null },
};

export interface NightArgs {
  ref: string; tier: Tier; out: string | null; night: string; nightDir: string | null; clone: string; devset: string | null; cache: string | null;
  suites: string[] | null; items: string[] | null; readers: string[] | null; k: number | null;
  fake: boolean; paid: boolean; budgetRunId: string | null; budgetLedger: string | null; nightCapUsd: number | null; monthCapUsd: number | null;
  pgAdmin: string | null; pgTemplate: string | null; pg15Admin: string | null; previousRef: string | null; oldRef: string; cat40SlotAllowanceUsd: number | null;
}

export function parseArgs(argv: readonly string[]): NightArgs {
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1] : undefined; };
  const list = (name: string) => flag(name)?.split(',').map(s => s.trim()).filter(Boolean) ?? null;
  const num = (name: string) => { const v = flag(name); if (v === undefined) return null; const n = Number(v); if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`); return n; };
  const tier = (flag('--tier') ?? 'nightly') as Tier;
  if (!(tier in TIERS)) throw new Error(`--tier must be nightly, matrix, smoke or bisect (got ${tier})`);
  const ref = flag('--ref') ?? 'master';
  if (tier === 'smoke' && ref !== 'master') throw new Error('the smoke tier runs on master; pass --ref master');
  const nightDir = flag('--night-dir') ? resolve(flag('--night-dir')!) : null;
  const out = flag('--out') ? resolve(flag('--out')!) : null;
  if (!out && !nightDir) throw new Error('--out <dir> is required (or --night-dir <dir> for one bisect step)');
  if (tier === 'bisect' && (!nightDir || list('--suites')?.length !== 1 || !list('--items'))) throw new Error('--tier bisect takes one --suites id, --items and --night-dir');
  const fake = argv.includes('--fake');
  return {
    ref, tier, out, nightDir, night: flag('--night') ?? new Date().toISOString().slice(0, 10),
    clone: resolve(flag('--gbrain-clone') ?? process.env.GBRAIN_REPO ?? join(REPO, '../gbrain')), devset: flag('--devset') ? resolve(flag('--devset')!) : null,
    cache: flag('--cache') ? resolve(flag('--cache')!) : null,
    suites: list('--suites'), items: list('--items'), readers: list('--readers'), k: num('--k'),
    fake, paid: argv.includes('--paid'), budgetRunId: flag('--budget-run-id') ?? null, budgetLedger: flag('--budget-ledger') ? resolve(flag('--budget-ledger')!) : null,
    nightCapUsd: num('--night-cap-usd'), monthCapUsd: num('--month-cap-usd'),
    pgAdmin: flag('--pg-admin') ?? null, pgTemplate: flag('--pg-template') ?? null, pg15Admin: flag('--pg15-admin') ?? null,
    previousRef: flag('--previous-ref') ?? null, oldRef: flag('--old-ref') ?? OLD_RELEASE, cat40SlotAllowanceUsd: num('--cat40-slot-allowance-usd'),
  };
}

/**
 * Whether a suite's runner can run a reader. Agent suites take Claude, Gemini and GPT readers only: Part C's worker
 * refuses any other provider, and the Cat 40 Hard runner refuses particle-1 (amendment A6) and would fail the whole cell run with it.
 */
export const runsReader = (s: Pick<DevSet['suites'][number], 'kind'>, reader: string) => s.kind !== 'agent' || /^(anthropic|openai|gemini):/.test(qualifiedModel(reader));

/** A suite's trial count on a matrix night's stable leg (its config's stable_trials), or null when it runs the tier's k. */
export const stableTrials = (s: Pick<DevSet['suites'][number], 'config'>, a: { tier: Tier; ref?: string }): number | null =>
  a.tier === 'matrix' && a.ref === 'stable' && Number.isInteger(s.config?.stable_trials) ? Number(s.config!.stable_trials) : null;

/** The suites a night runs, with their items, readers and k; a reader goes only to the suites whose runner runs it. */
export function planSuites(devset: DevSet, a: Pick<NightArgs, 'tier' | 'suites' | 'items' | 'readers' | 'k'> & Partial<Pick<NightArgs, 'ref'>>): SuiteRun[] {
  const tier = TIERS[a.tier];
  const known = new Set(devset.suites.map(s => s.id));
  const unknown = (a.suites ?? []).filter(id => !known.has(id));
  if (unknown.length) throw new Error(`unknown suites ${unknown.join(', ')}; the dev set has ${[...known].join(', ')}`);
  return devset.suites
    .filter(s => (tier.suites === null || tier.suites.includes(s.id)) && (a.suites === null || a.suites.includes(s.id)))
    .map(s => ({ suite: s, digest: suiteDigest(s), items: s.items.filter(i => a.items === null || a.items.some(x => x === i.id || x.endsWith(`:${i.id}`))),
      readers: callsModels(s) ? (a.readers ?? tier.readers ?? devset.readers).filter(r => runsReader(s, r)) : [null], k: a.k ?? stableTrials(s, a) ?? tier.k ?? devset.k[s.kind] }))
    .filter(r => r.items.length > 0 && r.readers.length > 0);
}

/** On --resume, keep each model-calling suite's recorded readers so a default-roster change never swaps readers mid-night. */
export function resumePlan(plan: SuiteRun[], saved: Pick<NightManifest, 'suites' | 'fake'> | null): SuiteRun[] {
  if (!saved || saved.fake) return plan;
  const byId = new Map(saved.suites.map(s => [s.id, s]));
  return plan.map(r => {
    const prev = byId.get(r.suite.id);
    if (!prev || !callsModels(r.suite)) return r;
    const kept = prev.readers.filter((x): x is string => typeof x === 'string' && x !== 'fake');
    return kept.length ? { ...r, readers: kept } : r;
  });
}

/**
 * The night's ledger run, or null when it calls no model. Refuses a night with model-calling suites that is neither
 * --fake nor --paid with a ledger run, and any paid flag without one (the paid-arm guard's rule: environment variables
 * never turn on spending). A --budget-run-id must be an open nightly run; `opened` says this night opened the run itself.
 */
export function paidGate(a: NightArgs, plan: SuiteRun[]): { runId: string; ledger: string; opened: boolean } | null {
  const calling = plan.filter(r => callsModels(r.suite)).map(r => r.suite.id);
  if (a.fake) {
    if (a.paid || a.budgetRunId) throw new PaidArmRefusal('--fake makes no paid call; drop --paid and --budget-run-id');
    return null;
  }
  if (!calling.length && !a.paid && !a.budgetRunId) return null;
  if (!a.paid || !a.budgetLedger) {
    throw new PaidArmRefusal(`${calling.join(', ') || 'this night'} calls models: pass --fake for a keyless run, or --paid --budget-ledger <path> with --budget-run-id <id> (or --night-cap-usd and --month-cap-usd to open the night's run)`);
  }
  let runId = a.budgetRunId;
  const opened = !runId;
  if (!runId) {
    if (a.nightCapUsd === null || a.monthCapUsd === null) throw new PaidArmRefusal('--paid needs the night\'s ledger run: --budget-run-id <id>, or --night-cap-usd and --month-cap-usd to open it');
    runId = openNightRun({ ledgerPath: a.budgetLedger, night: a.night, ref: a.ref, nightCapUsd: a.nightCapUsd, monthCapUsd: a.monthCapUsd }).runId;
  } else {
    const given = ledgerStatus({ ledgerPath: a.budgetLedger, runId }).run;
    if (given && !given.runner.startsWith(NIGHTLY_RUNNER_PREFIX)) throw new PaidArmRefusal(`--budget-run-id ${runId} belongs to ${given.runner}, not to a nightly run; open one with \`bun eval/runner/nightly/ledger.ts open\``);
    if (given && given.finished_at !== null) throw new PaidArmRefusal(`--budget-run-id ${runId} is a closed nightly run; open a new one with \`bun eval/runner/nightly/ledger.ts open\``);
  }
  requirePaidArm(['--paid', '--budget-run-id', runId], { arm: 'the nightly run', estimateUsd: null, ledgerPath: a.budgetLedger });
  return { runId, ledger: a.budgetLedger, opened };
}

const git = (clone: string, ...args: string[]) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' }).trim();

/**
 * gbrain's stable release, read at launch: the peeled commit of the `stable` tag on the clone's origin (the soaked
 * release; `latest-stable` is the alpha channel), fetched into the clone when it lacks it. The clone's own tag is never
 * read, because a plain fetch doesn't move a tag the clone already has. Any failure throws, so a night never runs on an
 * older stable than the remote's.
 */
export function resolveStable(clone: string): { sha: string; stable: StableResolution } {
  const fail = (why: string): never => { throw new Error(`--ref stable: ${why}. The night does not start: it never falls back to the clone's own stable tag`); };
  const firstLine = (s: string | undefined) => (s ?? '').trim().split('\n')[0] || 'no output';
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const origin = spawnSync('git', ['-C', clone, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const remote = origin.status === 0 ? origin.stdout.trim() : '';
  if (!remote) fail(`${clone} has no origin remote to read gbrain's stable tag from (${firstLine(origin.stderr)})`);
  const shown = remote.replace(/\/\/[^/@]*@/, '//');
  const ls = spawnSync('git', ['-C', clone, 'ls-remote', remote, 'refs/tags/stable', 'refs/tags/stable^{}'], { encoding: 'utf8', env, timeout: 120_000 });
  if (ls.status !== 0) fail(`git ls-remote ${shown} failed: ${firstLine(ls.stderr || ls.error?.message)}`);
  const refs = new Map<string, string>();
  for (const line of ls.stdout.split('\n').filter(Boolean)) {
    const m = /^([0-9a-f]{40})\t(refs\/tags\/stable(?:\^\{\})?)$/.exec(line);
    if (!m || refs.has(m[2]!)) fail(`git ls-remote ${shown} printed an unexpected line: ${JSON.stringify(line.slice(0, 160))}`);
    refs.set(m![2]!, m![1]!);
  }
  const tag = refs.get('refs/tags/stable');
  if (!tag) fail(`${shown} has no stable tag`);
  const peeled = refs.get('refs/tags/stable^{}');
  const commit = peeled ?? tag!;
  if (spawnSync('git', ['-C', clone, 'cat-file', '-e', `${commit}^{commit}`]).status !== 0) {
    const fetch = spawnSync('git', ['-C', clone, 'fetch', '--quiet', '--no-tags', remote, commit], { encoding: 'utf8', env, timeout: 600_000 });
    if (fetch.status !== 0) fail(`the clone lacks ${commit}, which ${shown}'s stable tag names, and fetching it failed: ${firstLine(fetch.stderr || fetch.error?.message)}`);
  }
  const sha = spawnSync('git', ['-C', clone, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { encoding: 'utf8' });
  if (sha.status !== 0) fail(`${commit}, which ${shown}'s stable tag names, is not a commit in ${clone}`);
  return { sha: sha.stdout.trim(), stable: { remote: shown, tag_object: peeled ? tag! : null, resolved_at: new Date().toISOString() } };
}

/** A matrix night's stable leg runs only when stable is more than this many releases behind master. */
export const STABLE_SKIP_RELEASES = 2;

const versionOf = (tag: string) => /^v(\d+(?:\.\d+)*)$/.exec(tag)?.[1]?.split('.').map(Number) ?? null;
const newerVersion = (a: number[], b: number[]) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); return false; };

/**
 * Whether to skip tonight's stable leg, from `git ls-remote --tags` output: stable's release is the newest version tag
 * on stable's commit, and every newer version tag is a release master has that stable lacks (gbrain releases from
 * master). The leg is skipped when STABLE_SKIP_RELEASES or fewer are newer, and runs when stable carries no version tag.
 */
export function stableLegSkip(lsRemote: string): { skip: boolean; leg: StableLeg | null; stable_version: string | null; newer_releases: string[] } {
  const peeled = new Map<string, string>();
  for (const line of lsRemote.split('\n')) {
    const m = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
    if (m && (m[3] || !peeled.has(m[2]!))) peeled.set(m[2]!, m[1]!);
  }
  const stableCommit = peeled.get('stable');
  const releases = [...peeled].flatMap(([tag, sha]) => { const v = versionOf(tag); return v ? [{ tag, sha, v }] : []; });
  const mine = releases.filter(r => r.sha === stableCommit).sort((x, y) => (newerVersion(x.v, y.v) ? -1 : 1))[0];
  if (!mine) return { skip: false, leg: null, stable_version: null, newer_releases: [] };
  const newer = releases.filter(r => newerVersion(r.v, mine.v)).sort((x, y) => (newerVersion(x.v, y.v) ? 1 : -1)).map(r => r.tag);
  const skip = newer.length <= STABLE_SKIP_RELEASES;
  const stable_version = mine.tag.slice(1);
  return { skip, stable_version, newer_releases: newer, leg: skip ? { skipped: true, stable_version, newer_releases: newer,
    reason: `stable ${mine.tag} is ${newer.length} release${newer.length === 1 ? '' : 's'} behind master (${newer.join(', ') || 'none'}), within the ${STABLE_SKIP_RELEASES} that skip it` } : null };
}

/** The tags on a gbrain remote, as `git ls-remote --tags` prints them; throws when the remote can't be read. */
export function remoteTags(remote: string): string {
  const ls = spawnSync('git', ['ls-remote', '--tags', remote], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const redact = (s: string) => s.replace(/\/\/[^/@\s]*@/g, '//');
  if (ls.status !== 0) throw new Error(`git ls-remote --tags ${redact(remote)} failed: ${redact((ls.stderr || ls.error?.message || '').split('\n')[0]!)}`);
  return ls.stdout;
}

/** A ref's commit in the clone; stable is read from the remote's tag (resolveStable). */
export function resolveRef(clone: string, ref: string): string {
  return ref === 'stable' ? resolveStable(clone).sha : git(clone, 'rev-parse', `${ref}^{commit}`);
}

/** The commit a night runs on: a resume keeps the one the night started on, and a fresh stable night reads the remote's tag. */
export function nightCommit(clone: string, ref: string, saved: Pick<NightManifest, 'sha' | 'stable'> | null): { sha: string; stable: StableResolution | null } {
  if (saved) return { sha: resolveRef(clone, saved.sha), stable: saved.stable ?? null };
  return ref === 'stable' ? resolveStable(clone) : { sha: resolveRef(clone, ref), stable: null };
}

/** Why a suite cannot run on sha, or null: its required gbrain commit is missing from the clone or not an ancestor. */
export function requirementGap(clone: string, sha: string, required: string | undefined): string | null {
  if (!required) return null;
  const r = spawnSync('git', ['-C', clone, 'merge-base', '--is-ancestor', required, sha]);
  if (r.status === 0) return null;
  return r.status === 1 ? `gbrain ${sha.slice(0, 12)} predates ${required.slice(0, 12)}, which this suite needs` : `the clone does not have ${required.slice(0, 12)}, which this suite needs`;
}

const refLabel = (ref: string, sha: string) => (ref === 'master' || ref === 'stable' ? ref : sha.slice(0, 12));

function fixLine(code: keyof typeof EXIT, what: string, dir: string, partial: string[]): void {
  console.error(`${code}: ${what}`);
  if (partial.length) console.error(`partial: ${partial.join('; ')}`);
  console.error(`fix: bun eval/runner/nightly/run.ts --resume ${dir}`);
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === '--stable-leg-check') {
    const i = argv.indexOf('--remote');
    const { leg: _leg, ...decision } = stableLegSkip(remoteTags(i >= 0 ? argv[i + 1]! : 'https://github.com/garrytan/gbrain.git'));
    console.log(JSON.stringify({ ...decision, rule: `skip when stable is ${STABLE_SKIP_RELEASES} or fewer releases behind master` }));
    return 0;
  }
  const resumeAt = argv.indexOf('--resume');
  let saved: NightManifest | null = null;
  let a: NightArgs;
  if (resumeAt >= 0) {
    const dir = resolve(argv[resumeAt + 1] ?? '');
    if (!existsSync(join(dir, 'night.json'))) throw new Error(`--resume ${dir}: no night.json there`);
    saved = JSON.parse(readFileSync(join(dir, 'night.json'), 'utf8')) as NightManifest;
    if ((saved.attempts ?? 1) > MAX_RETRIES) throw new Error(`${dir} has been retried ${MAX_RETRIES} times; it stays partial, and the report says what is missing`);
    a = { ...parseArgs(saved.argv ?? []), nightDir: dir };
    if (saved.budget) a.budgetRunId = saved.budget.run_id;
  } else a = parseArgs(argv);

  const { sha, stable } = nightCommit(a.clone, a.ref, saved);
  const devset = a.devset ? loadDevSet(dirname(a.devset), basename(a.devset)) : loadDevSet();
  const plan = resumePlan(planSuites(devset, a), saved);
  if (!plan.length) throw new Error('no suite and item matches the tier, --suites and --items');
  const dir = a.nightDir ?? join(a.out!, a.night, refLabel(a.ref, sha));
  if (!saved && existsSync(join(dir, 'night.json'))) throw new Error(`${dir} already holds a night; resume it with \`bun eval/runner/nightly/run.ts --resume ${dir}\`, or pass another --out or --night`);
  const plannedJudges = new Map<string, Record<string, string> | undefined>();
  if (!a.fake) {
    for (const r of plan) {
      const expected = suiteJudges(r.suite, r.readers);
      const before = saved?.suites.find(s => s.id === r.suite.id);
      if (saved) {
        if (before?.judges && expected && JSON.stringify(before.judges) !== JSON.stringify(expected)) {
          throw new Error(`--resume ${dir}: ${r.suite.id} recorded judges ${JSON.stringify(before.judges)}, but current rules select ${JSON.stringify(expected)}; start a fresh night instead of mixing judges`);
        }
        plannedJudges.set(r.suite.id, before?.judges);
      } else {
        plannedJudges.set(r.suite.id, expected);
      }
    }
  }
  mkdirSync(dir, { recursive: true });
  if (!saved && a.tier === 'matrix' && a.ref === 'stable') {
    const remote = spawnSync('git', ['-C', a.clone, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout.trim();
    const { leg } = stableLegSkip(remoteTags(remote || a.clone));
    if (leg) {
      const reason = `stable leg skipped: ${leg.reason}`;
      const manifest: NightManifest = {
        schema: 'nightly-night/1', night: a.night, ref: a.ref, sha, version: leg.stable_version, stable, tier: a.tier, fake: a.fake,
        devset: { path: a.devset ?? DEVSET_PATH, digest: devset.digest }, suites: plan.map(r => ({ id: r.suite.id, digest: r.digest, k: r.k, readers: r.readers, items: r.items.length, status: 'skipped', reason })),
        started_at: new Date().toISOString(), finished_at: new Date().toISOString(), budget: null, argv: [...argv], attempts: 1, exit: null, stable_leg: leg,
      };
      writeFileSync(join(dir, 'night.json'), JSON.stringify(manifest, null, 2) + '\n');
      writeReport({ dir });
      console.log(JSON.stringify({ night: dir, sha, exit: null, flags: 0, stable_leg: leg, report: join(dir, 'report.md') }));
      return 0;
    }
  }
  const lock = join(dir, 'run.lock');
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'));
    try { process.kill(pid, 0); throw new Error(`another run.ts (pid ${pid}) is running ${dir}`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
  }
  writeFileSync(lock, String(process.pid));
  try {
    if (saved?.budget) {
      const r = reconcileNightRun(saved.budget.ledger, saved.budget.run_id);
      if (r.finished) throw new NightlyCapStop(`the night's ledger run ${saved.budget.run_id} is finished, so no paid suite reruns`);
      console.error(`ledger: settled ${r.settled} open reservations of the stopped run before the retry`);
    }
    const paid = paidGate(a, plan);
    const gut = resolveGbrainUnderTest(`${a.clone}@${sha}`);
    const outRoot = a.out ?? dirname(dir);
    const cacheRoot = a.cache ?? join(a.out ?? dirname(dir), 'cache');
    const previousDir = a.tier === 'bisect' || a.ref !== 'master' || !a.out ? null : findPreviousNight(outRoot, a.night, 'master');
    const previousSha = a.previousRef ? resolveRef(a.clone, a.previousRef) : previousDir ? (JSON.parse(readFileSync(join(previousDir, 'night.json'), 'utf8')) as NightManifest).sha : resolveRef(a.clone, `${sha}^`);
    const statuses: SuiteStatus[] = plan.map(r => {
      const gap = requirementGap(a.clone, sha, r.suite.requires?.gbrain_commit);
      const before = saved?.suites.find(s => s.id === r.suite.id);
      const judges = plannedJudges.get(r.suite.id);
      return gap ? { id: r.suite.id, digest: r.digest, k: r.k, readers: r.readers, ...(judges ? { judges } : {}), items: r.items.length, status: 'skipped', reason: gap }
        : { id: r.suite.id, digest: r.digest, k: r.k, readers: a.fake && callsModels(r.suite) ? ['fake'] : r.readers, ...(judges ? { judges } : {}), items: r.items.length, status: before?.status === 'not_built' ? 'not_built' : 'pending' };
    });
    const manifest: NightManifest = {
      schema: 'nightly-night/1', night: a.night, ref: a.ref, sha, version: gut.version, stable, tier: a.tier, fake: a.fake,
      devset: { path: a.devset ?? DEVSET_PATH, digest: devset.digest }, suites: statuses, started_at: saved?.started_at ?? new Date().toISOString(),
      budget: paid ? { run_id: paid.runId, ledger: paid.ledger, opened_by_night: saved?.budget ? saved.budget.opened_by_night === true : paid.opened } : null,
      argv: saved?.argv ?? [...argv], attempts: (saved?.attempts ?? 0) + 1,
    };
    const writeManifest = () => writeFileSync(join(dir, 'night.json'), JSON.stringify(manifest, null, 2) + '\n');
    writeManifest();

    const outcomesPath = join(dir, 'outcomes.jsonl');
    const have = new Map(readOutcomes(outcomesPath).map(o => [outcomeKey(o), o]));
    const abort = new AbortController();
    let signalled: string | null = null;
    const onSignal = (s: string) => () => { signalled = s; abort.abort(); };
    const handlers = (['SIGTERM', 'SIGHUP', 'SIGINT'] as const).map(s => [s, onSignal(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    const memo = new Map<string, Promise<string>>();
    const once = (key: string, make: () => string) => { if (!memo.has(key)) memo.set(key, Promise.resolve().then(make)); return memo.get(key)!; };
    const ctx: NightContext = {
      night: a.night, ref: a.ref, sha, dir, tier: a.tier, fake: a.fake, clone: a.clone, overlayRoot: gut.root,
      worktree: () => once(`worktree:${sha}`, () => worktreeAt(a.clone, sha, cacheRoot)),
      overlayFor: s => once(`overlay:${s}`, () => resolveGbrainUnderTest(`${a.clone}@${s}`).root),
      cache: new NightlyCache(cacheRoot), paid,
      pg: { admin: a.pgAdmin, template: a.pgTemplate, pg15Admin: a.pg15Admin },
      smokeRefs: { previous: previousSha, old: (() => { try { return resolveRef(a.clone, a.oldRef); } catch { return null; } })() }, cat40SlotAllowanceUsd: a.cat40SlotAllowanceUsd,
      log: line => console.error(`[nightly] ${line}`), signal: abort.signal,
    };
    let capStop = false;
    const record = (rows: Outcome[]) => {
      for (const o of rows) {
        const before = have.get(outcomeKey(o));
        if (before && !resumable(before)) continue;
        appendOutcome(outcomesPath, o);
        have.set(outcomeKey(o), o);
      }
    };
    await Promise.all(plan.map(async run => {
      const status = statuses.find(s => s.id === run.suite.id)!;
      if (status.status === 'skipped') { record(skippedRows(run, ctx, status.reason!)); return; }
      ctx.log(`${run.suite.id}: ${run.items.length} items, k ${run.k}, ${a.fake && callsModels(run.suite) ? 'fake' : run.readers.map(r => r ?? 'keyless').join(', ')}`);
      const adapter = ADAPTERS[run.suite.id];
      if (!adapter) {
        Object.assign(status, { status: 'not_built', reason: 'no nightly adapter runs this suite yet' });
        record(skippedRows(run, ctx, status.reason!));
        writeManifest();
        return;
      }
      try {
        const r = await adapter(run, ctx);
        record(r.status === 'not_built' ? skippedRows(run, ctx, r.reason ?? 'not built') : r.rows);
        Object.assign(status, { status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...(r.dev_set ? { dev_set: r.dev_set } : {}) });
        capStop ||= r.capStop === true;
      } catch (error) {
        Object.assign(status, { status: 'error', reason: (error as Error).message.split('\n')[0]!.slice(0, 300) });
      }
      ctx.log(`${run.suite.id}: ${status.status}${status.reason ? ` (${status.reason})` : ''}`);
      writeManifest();
    }));
    for (const [s, h] of handlers) process.off(s, h);
    for (const s of statuses) if (s.status === 'pending') Object.assign(s, { status: 'error', reason: 'did not finish' });
    manifest.finished_at = new Date().toISOString();
    const harnessRows = [...have.values()].filter(o => o.harness && resumable(o)).length;
    const partial = [...statuses.filter(s => s.status === 'partial' || s.status === 'error').map(s => `${s.id} ${s.status}${s.reason ? `: ${s.reason}` : ''}`),
      ...(harnessRows ? [`${harnessRows} harness rows`] : [])];
    const exit = signalled ? 'NIGHTLY_VM_LOST' : capStop ? 'NIGHTLY_CAP_STOP' : partial.length ? 'NIGHTLY_HARNESS' : null;
    manifest.exit = exit;
    if (closeOwnedNightRun(manifest.budget, exit !== null)) manifest.budget!.closed_at = new Date().toISOString();
    writeManifest();
    const stableDir = a.tier === 'matrix' && a.ref === 'master' && a.out ? join(a.out, a.night, 'stable') : null;
    const stableNight = stableDir && existsSync(join(stableDir, 'night.json')) ? JSON.parse(readFileSync(join(stableDir, 'night.json'), 'utf8')) as NightManifest : null;
    const stableLeg: StableLeg | null = !stableDir || (stableNight && !stableNight.stable_leg) ? null
      : stableNight?.stable_leg ?? { skipped: true, reason: 'no stable night ran before master tonight', stable_version: null, newer_releases: [] };
    const summary = writeReport({ dir, previous: previousDir, stable: stableLeg ? null : stableDir, lastWeek: stableLeg ? findPreviousMatrixNight(outRoot, a.night) : null, stableLeg, gbrainClone: a.clone });
    console.log(JSON.stringify({ night: dir, sha, exit, flags: (summary.flags as unknown[]).length, report: join(dir, 'report.md') }));
    if (!exit) return 0;
    const what = exit === 'NIGHTLY_VM_LOST' ? `stopped by ${signalled}; running suites were killed`
      : exit === 'NIGHTLY_CAP_STOP' ? 'the night\'s ledger run or the 30-night cap is spent; paid suites stopped where they were'
        : 'some suites did not finish or recorded harness or provider failures';
    fixLine(exit, what, dir, partial);
    return EXIT[exit];
  } finally {
    rmSync(lock, { force: true });
  }
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error((error as Error).message);
    if (error instanceof NightlyCapStop) process.exit(EXIT.NIGHTLY_CAP_STOP);
    process.exit(error instanceof PaidArmRefusal ? 2 : 1);
  }
}
