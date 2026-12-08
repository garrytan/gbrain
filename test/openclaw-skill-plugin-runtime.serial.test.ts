/**
 * GBRA-435 PR 1: gbrain setup openclaw --skill-loading resolve|shadow|off and
 * the generated gbrain-skill-resolver plugin (src/core/setup/openclaw-skill-plugin.ts,
 * openclaw-skill-plugin-code.ts), plus gbrain skills pin (skill-pins.ts).
 *
 * Protects: a failed or partial OpenClaw install never exits 0
 * (skill_resolver_plugin_not_installed, exit 3, with the commands still to
 * run); a mode flip or a pin change runs no OpenClaw command (state file
 * only, so nothing reloads); pins are validated against the catalog, never
 * render an unknown name, are never also suggested, and survive --skill-loading
 * off; the plugin under Node injects the pinned block and up to 3 suggestions
 * on live turns, nothing on shadow, internal or off turns, commits a retried
 * turn once, refuses a library writable by others, gives up on a stuck worker
 * within the deadline and logs each miss; a catalog over 200 skills (by its
 * receipt) gets the 100 ms warm deadline and a smaller one keeps 50 ms; a
 * brainless home stays brainless.
 * PR 2: a skill OpenClaw hides from the agent's model, or does not list, is
 * excluded and never suggested; a failed list or one naming none of the
 * catalog filters nothing.
 * Every skill source OpenClaw loads (extra dirs, bundled, workspace) is
 * indexed with OpenClaw's precedence, from the gateway's skills.status or the
 * CLI fallback; the state names roots, paths and the gbrain home; a read of a
 * SKILL.md path or a dispatched skills_read counts once with its source and
 * session class; workspaceOnly leads with skills_read for a skill outside the
 * workspace; doctor reads "listing off, resolver live".
 *
 * Session classes and the session-start brief live in
 * openclaw-skill-plugin-session-classes.serial.test.ts and
 * openclaw-skill-plugin-session-state.serial.test.ts (split so each file stays
 * well under the serial lane's 300 s per-file timeout). Shared fixture:
 * test/helpers/openclaw-skill-plugin-fixture.ts.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { openclawCatalogName } from '../src/core/setup/openclaw-skill-plugin.ts';
import { runOpenclawCli } from '../src/core/setup/openclaw-turn-plugin.ts';
import { OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION, OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION, OPENCLAW_ROUTER_PLUGIN_VERSION, OPENCLAW_SKILL_PLUGIN_CODE_VERSION } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import { SEND_GUARD_LIST, SEND_GUARD_LIST_DIGEST } from '../src/core/setup/openclaw-send-guard.ts';
import { LARGE_CATALOG_DEADLINE_MS, LARGE_CATALOG_SKILLS, WARM_DEADLINE_MS } from '../src/core/skills/resolver/limits.ts';
import { NODE, cleanupBoxes, type Box, skill, box, setup, expectExit, calls, gbrainHome, statePath, pluginDir, readState, OWNER, WITHDRAWN, CONVERSATION, drive, logLines } from './helpers/openclaw-skill-plugin-fixture.ts';

setDefaultTimeout(120_000);
afterAll(cleanupBoxes);

describe.skipIf(!NODE)('the gbrain-skill-resolver plugin under Node', () => {
  test('a retried attempt of the same run resolves nothing new: its own text gets the first block back, other text (OpenClaw\'s continuation) gets none', async () => {
    const b = box({ skills: 250 });
    await setup(b, ['--skill-loading', 'resolve']);
    const cont = 'Continue the current task from the existing transcript, preserving completed work and the user constraints.';
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', run: 'r1' }],
      ['turn', { text: cont, run: 'r1' }],
      ['turn', { text: 'filler task number 7 with nothing to match', run: 'r2', session: 'agent:main:s2' }],
      ['turn', { text: 'triage the email inbox', run: 'r2', session: 'agent:main:s2' }],
      ['turn', { text: 'triage the email inbox', run: 'r3', session: 'agent:main:s3' }],
    ], undefined, { DRIVE_LOG_LINES: '5' });
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1]?.appendContext ?? '').toBe('');
    expect(out[3]?.appendContext ?? '').toBe('');
    expect(out[4].appendContext).toContain('email-triage');
    expect(logLines(b).map((l) => l.outcome)).toEqual(['suggested', 'retry', out[2]?.appendContext ? 'suggested' : 'no_match', 'retry', 'suggested']);
  });

  test('a retried attempt whose transcript already carries the first attempt\'s block gets no second copy', async () => {
    const b = box({ skills: 250 });
    await setup(b, ['--skill-loading', 'resolve']);
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', run: 'r1', carry: true }],
      ['turn', { text: 'triage the email inbox', run: 'r1', carry: true }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1]?.appendContext ?? '').toBe('');
    expect(logLines(b).map((l) => l.outcome)).toEqual(['suggested', 'retry']);
  });

  test('live: pins every owner turn, up to 3 suggestions, pinned never suggested, retry commits once; skips internal turns; shadow and off inject nothing', async () => {
    const b = box({ skills: 250 });
    await setup(b, ['--skill-loading', 'resolve']);
    await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env });
    const out = drive(b, [
      ['turn', { text: 'deploy the service to production and triage the email inbox', run: 'r1', ctx: OWNER }],
      ['turn', { text: 'deploy the service to production and triage the email inbox', run: 'r1', ctx: OWNER }],
      ['turn', { text: 'sync the calendar', provenance: 'inter_session' }],
      ['turn', { text: 'filler task number 249', session: 'agent:main:s9' }],
      ['read', { name: 'email-triage' }],
      ['state', { mode: 'shadow' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:s2' }],
      ['state', { mode: 'off' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:s3' }],
    ], '--max-old-space-size=256', { DRIVE_LOG_LINES: '6' });
    expect(out[0].appendSystemContext).toContain('<pinned_skills>');
    expect(out[0].appendContext).toContain('<relevant_skills>');
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[0].appendContext).not.toContain('"deploy-service"');
    expect((out[0].appendContext.match(/^- id:/gm) ?? []).length).toBeLessThanOrEqual(3);
    expect(out[1]).toEqual(out[0]);
    expect(out[2]).toBeNull();
    expect(out[3].appendContext).toContain('zz-filler-249');
    expect(out[3].appendSystemContext).toBeUndefined();
    expect(out[6]).toBeNull();
    expect(out[8]).toBeNull();
    const lines = logLines(b);
    expect(lines.map((l) => l.outcome)).toEqual(['suggested', 'retry', 'skipped_provenance', 'suggested', 'read', 'would_suggest']);
    expect(lines.find((l) => l.outcome === 'read')).toMatchObject({ skill: 'email-triage', suggested: true, pinned: false });
    expect(JSON.stringify(lines)).not.toContain('production');
    const sessions = readdirSync(join(gbrainHome(b), 'skill-index', 'sessions'));
    expect(sessions.length).toBeGreaterThan(0);
  });

  test('real OpenClaw event shape: the first turn is ranked, each later turn on its own message, in live and shadow', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const out = drive(b, [
      ['turn', { text: 'deploy the service to production' }],
      ['turn', { text: 'triage the email inbox' }],
      ['asserts', {}],
      ['state', { mode: 'shadow' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:s2' }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:s2' }],
    ], undefined, { DRIVE_LOG_LINES: '4' });
    expect(out[0].appendContext).toContain('"deploy-service"');
    expect(out[1].appendContext).toContain('"email-triage"');
    expect(out[1].appendContext).not.toContain('"deploy-service"');
    expect(out[2]).toBe(2);
    expect(out[4]).toBeNull();
    expect(out[5]).toBeNull();
    expect(logLines(b).map((l) => [l.outcome, l.suggested])).toEqual([
      ['suggested', ['deploy-service']], ['suggested', ['email-triage']], ['would_suggest', ['calendar-sync']], ['would_suggest', ['email-triage']],
    ]);
  });

  test('a turn whose run is no longer active (ctx.hookInvocation.assertActive throws) commits nothing to the session', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const sessions = () => { try { return readdirSync(join(gbrainHome(b), 'skill-index', 'sessions')).length; } catch { return 0; } };
    drive(b, [['turn', { text: 'triage the email inbox', inactive: true }]], undefined, { DRIVE_LOG_LINES: '1' });
    expect(sessions()).toBe(0);
    drive(b, [['turn', { text: 'triage the email inbox' }]], undefined, { DRIVE_LOG_LINES: '2' });
    expect(sessions()).toBe(1);
  });

  test('the daily log keeps event order when a skill read follows a turn at once', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const steps: unknown[] = [];
    const want: string[] = [];
    for (let i = 0; i < 4; i++) {
      steps.push(['turn', { text: 'triage the email inbox', session: 'agent:main:o' + i }]);
      want.push('suggested');
      for (let j = 0; j < 40; j++) { steps.push(['read', { name: 'skill-' + i + '-' + j }]); want.push('skill-' + i + '-' + j); }
    }
    drive(b, steps, undefined, { DRIVE_LOG_LINES: String(want.length) });
    expect(logLines(b).filter((l) => l.agent === 'main').map((l) => l.skill ?? l.outcome)).toEqual(want);
  });

  test('the description floor holds: body-only matches are never suggested', async () => {
    const b = box();
    const skills = join(b.state, 'workspace', 'skills');
    mkdirSync(join(skills, 'zeta-notes'), { recursive: true });
    writeFileSync(join(skills, 'zeta-notes', 'SKILL.md'), '---\nname: zeta-notes\ndescription: Use when you keep a journal\n---\nAlso covers quarterly xylophone tuning.\n');
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const out = drive(b, [
      ['turn', { text: 'xylophone tuning' }],
      ['turn', { text: 'triage the email inbox and the xylophone tuning', session: 'agent:main:s2' }],
    ]);
    expect(out[0]).toBeNull();
    expect(out[1].appendContext).toContain('email-triage');
    expect(out[1].appendContext).not.toContain('zeta-notes');
    const lines = logLines(b).filter((l) => l.agent === 'main');
    expect(lines[0]).toMatchObject({ outcome: 'no_match', suggested: [] });
    expect(lines[1].strengths.every((s: string) => ['named', 'name', 'triggers', 'routing', 'description'].includes(s))).toBe(true);
  });

  test('rollout knobs: control arm, owner senders, first-turn pins and compaction', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve', '--pins-route', 'first_turn', '--owner-sender', 'owner-1']);
    await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env });
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', sender: 'owner-1', ctx: OWNER }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1', ctx: OWNER }],
      ['turn', { text: 'sync the calendar', sender: 'stranger', session: 'agent:main:s5' }],
      ['compact', {}],
      ['turn', { text: 'sync the calendar please', sender: 'owner-1', ctx: OWNER }],
      ['state', { live_fraction: 0 }],
      ['turn', { text: 'triage the email inbox', sender: 'owner-1', session: 'agent:main:s6', ctx: OWNER }],
    ]);
    expect(out[0].appendSystemContext).toBeUndefined();
    expect(out[0].appendContext).toContain('<pinned_skills>');
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1].appendContext).not.toContain('<pinned_skills>');
    expect(out[2]).toBeNull();
    expect(out[4].appendContext).toContain('<pinned_skills>');
    expect(out[6]?.appendContext ?? '').not.toContain('<relevant_skills>');
    const lines = logLines(b);
    expect(lines.find((l) => l.outcome === 'skipped_sender')).toBeTruthy();
    expect(lines.at(-1)).toMatchObject({ arm: 'control', outcome: 'would_suggest' });
  });

  test('fails closed: a turn with no sender under an owner allowlist, and a remembered block once the arm is no longer live', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve', '--owner-sender', 'owner-1']);
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox' }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1' }],
      ['state', { mode: 'shadow' }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1' }],
      ['state', { mode: 'live', live_fraction: 0 }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1' }],
    ]);
    expect(out[0]?.appendContext ?? '').not.toContain('<relevant_skills>');
    expect(out[1].appendContext).toContain('calendar-sync');
    expect(out[3]?.appendContext ?? '').not.toContain('<relevant_skills>');
    expect(out[5]?.appendContext ?? '').not.toContain('<relevant_skills>');
    expect(logLines(b)[0]).toMatchObject({ outcome: 'skipped_sender' });
  });

  test('the version-skew refresh never inherits GBRAIN_SKILL_LOADING, so a gateway env cannot turn the plugin off', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const rec = join(b.root, 'gbrain-calls.log');
    writeFileSync(b.bin, '#!/bin/sh\necho "skill_loading=[$GBRAIN_SKILL_LOADING] $*" >> \'' + rec + '\'\n[ "$1" = "--version" ] && echo "gbrain 99.0.0"\nexit 0\n');
    drive(b, [['turn', { text: 'triage the email inbox' }], ['sleep', { ms: 1500 }]], undefined, { GBRAIN_SKILL_LOADING: 'spring' });
    const lines = readFileSync(rec, 'utf8').trim().split('\n');
    expect(lines).toContain('skill_loading=[] setup openclaw --skills-index-only');
  });

  test('refuses a library writable by others, and survives a process-only NODE_OPTIONS flag', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const sha = readState(b).library_sha256;
    chmodSync(join(gbrainHome(b), 'lib', sha + '.mjs'), 0o666);
    const out = drive(b, [['turn', { text: 'triage the email inbox' }]], '--max-old-space-size=256 --title=gateway');
    expect(out[0]).toBeNull();
    expect(logLines(b).map((l) => l.code)).toContain('skill_resolver_library_mismatch');
  });

  test('a stuck worker: every turn returns within the deadline, misses are logged, the worker is restarted', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const slow = 'export const GBRAIN_VERSION = "test"; export async function resolveSkills() { const end = Date.now() + 400; while (Date.now() < end) {} return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; } export async function commitSessionAsync() {} export async function buildSkillIndex() {}\n';
    const sha = createHash('sha256').update(slow).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), slow, { mode: 0o644 });
    const st = readState(b);
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const t0 = Date.now();
    drive(b, [1, 2, 3].map((i) => ['turn', { text: 'triage the email inbox ' + i }]), undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '' });
    const outcomes = logLines(b).map((l) => l.code ?? l.outcome);
    expect(outcomes.filter((c) => c === 'skill_resolve_timeout').length).toBe(3);
    expect(outcomes).toContain('skill_resolver_worker_stuck');
    expect(logLines(b).filter((l) => l.outcome === 'timeout').every((l) => l.ms < 200)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(30_000);
  });

  test('a catalog over 200 skills gets the 100 ms warm deadline: a 65 ms resolve is suggested and committed there, times out on a smaller catalog, and a wedged worker still times out and commits nothing', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const commits = join(b.root, 'commits');
    mkdirSync(commits);
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const useLibrary = (waitMs: number, growOnRebuild = false) => {
      const lib = 'import { writeFileSync } from "node:fs";\nexport const GBRAIN_VERSION = "test";\nlet n = 0;\n'
        + 'export async function resolveSkills(input, opts) { await new Promise((r) => setTimeout(r, ' + waitMs + ')); const name = "deadline-" + opts.deadlineMs; '
        + 'return { output: { block: "<skills>" + name + "</skills>", suggestions: [{ name, path: null, match_strength: "name" }], deduped: [], meta: {} }, pending: { key: name + "-" + n++, delta: {} } }; }\n'
        + 'export async function commitSessionAsync(home, key) { writeFileSync(' + JSON.stringify(commits + '/') + ' + key, ""); }\n'
        + (growOnRebuild ? 'import { readFileSync } from "node:fs";\nexport async function buildSkillIndex() { const r = JSON.parse(readFileSync(' + JSON.stringify(receipt) + ', "utf8")); r.catalog.skill_count = ' + (LARGE_CATALOG_SKILLS + 1) + '; writeFileSync(' + JSON.stringify(receipt) + ', JSON.stringify(r)); }\n' : 'export async function buildSkillIndex() {}\n');
      const sha = createHash('sha256').update(lib).digest('hex');
      writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), lib, { mode: 0o644 });
      const st = readState(b);
      st.library_sha256 = sha;
      writeFileSync(statePath(b), JSON.stringify(st));
    };
    const setSkills = (n: number) => { const r = JSON.parse(readFileSync(receipt, 'utf8')); r.catalog.skill_count = n; writeFileSync(receipt, JSON.stringify(r)); };
    const turn = (text: string) => {
      const before = existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).length : 0;
      drive(b, [['turn', { text }]], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '', DRIVE_LOG_LINES: String(before + 1) });
      return logLines(b).slice(before).find((l) => l.session_class !== undefined);
    };
    expect(JSON.parse(readFileSync(receipt, 'utf8')).catalog.skill_count).toBeLessThanOrEqual(LARGE_CATALOG_SKILLS);
    useLibrary(0);
    expect(turn('triage the email inbox')).toMatchObject({ outcome: 'suggested', suggested: ['deadline-' + (WARM_DEADLINE_MS - 5)] });
    useLibrary(65);
    expect(turn('triage the email inbox')).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', deadline_ms: WARM_DEADLINE_MS });
    setSkills(LARGE_CATALOG_SKILLS + 1);
    expect(turn('triage the email inbox')).toMatchObject({ outcome: 'suggested', suggested: ['deadline-' + (LARGE_CATALOG_DEADLINE_MS - 5)] });
    useLibrary(400);
    const wedged = turn('triage the email inbox');
    expect(wedged).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', deadline_ms: LARGE_CATALOG_DEADLINE_MS });
    expect(wedged.ms).toBeLessThan(LARGE_CATALOG_DEADLINE_MS + 200); // gstack-timing-ok: the turn ending at its deadline is the contract under test
    expect(readdirSync(commits).sort()).toEqual(['deadline-' + (WARM_DEADLINE_MS - 5) + '-0', 'deadline-' + (LARGE_CATALOG_DEADLINE_MS - 5) + '-0'].sort());
    setSkills(3);
    useLibrary(65, true);
    const before = logLines(b).length;
    drive(b, [['turn', { text: 'triage the email inbox' }], ['changed', {}], ['sleep', { ms: 150 }], ['turn', { text: 'triage the email inbox again' }]], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '', DRIVE_LOG_LINES: String(before + 3) });
    expect(logLines(b).slice(before).filter((l) => l.session_class !== undefined).map((l) => l.deadline_ms ?? l.suggested[0])).toEqual([WARM_DEADLINE_MS, 'deadline-' + (LARGE_CATALOG_DEADLINE_MS - 5)]);
  });
});

describe.skipIf(!NODE)('doctor skill_resolver: the OpenClaw plugin', () => {
  test('re-checks OpenClaw\'s skill list: a skill it no longer lists or now hides warns, its fix stops suggesting it without installing anything, and no OpenClaw config changes', async () => {
    const b = box();
    const list = (skills: object[]) => { const f = join(b.root, 'skills-list-' + Math.random().toString(36).slice(2) + '.json'); writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills })); return { SKILLS_LIST_JSON: f }; };
    const all = ['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, modelVisible: true }));
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', 'owner-1'], list(all)), 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    const config = readFileSync(join(b.state, 'openclaw.json'), 'utf8');
    const before = readFileSync(b.calls, 'utf8');
    const doctor = async (env: Record<string, string>) => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, ...env } })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect((await doctor(list(all))).status).toBe('ok');
    const cut = await doctor(list(all.filter((s) => s.name !== 'email-triage')));
    expect(cut).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_host_load_cut' } });
    expect(cut.message).toContain('skills.limits.maxCandidatesPerRoot');
    expect(cut.message).toContain('skills.limits.maxSkillsLoadedPerSource');
    expect(cut.message).toContain('email-triage');
    expect(cut.fix.argv).toEqual(['gbrain', 'setup', 'openclaw', '--skills-index-only']);
    const hidden = await doctor(list(all.map((s) => (s.name === 'calendar-sync' ? { ...s, modelVisible: false } : s))));
    expect(hidden).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_host_hidden' } });
    expect(hidden.message).toContain('calendar-sync');
    expect(hidden.fix.argv).toEqual(cut.fix.argv);
    const hiddenList = list(all.map((s) => (s.name === 'calendar-sync' ? { ...s, modelVisible: false } : s)));
    const turnRule = readFileSync(join(b.state, 'gbrain', 'gbrain-turn-rule', 'index.js'), 'utf8');
    const fixed = await runCli([...hidden.fix.argv.slice(1), '--gbrain-bin', b.bin], { env: { ...b.env, ...hiddenList } });
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    expect(readState(b).agents.main.exclude_ids).toEqual(['calendar-sync']);
    expect((await doctor(hiddenList)).status).toBe('ok');
    expect(readFileSync(join(b.state, 'gbrain', 'gbrain-turn-rule', 'index.js'), 'utf8')).toBe(turnRule);
    expect(readFileSync(join(b.state, 'openclaw.json'), 'utf8')).toBe(config);
    expect(readFileSync(b.calls, 'utf8').slice(before.length).split('\n').filter((l) => l && !l.startsWith('skills list') && !l.startsWith('gateway call skills.status'))).toEqual([]);
  });

  test('reports p50, p95 and p99 turn durations and names the deadline it judges misses against: 50 ms, 100 ms once the catalog holds more than 200 skills', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const file = join(dir, 'openclaw-' + at.slice(0, 10) + '.jsonl');
    const write = (ms: number, outcome: string, extra = {}) => writeFileSync(file, JSON.stringify({ at, outcome, ms, ...extra }) + '\n', { flag: 'a' });
    for (let ms = 1; ms <= 100; ms++) write(ms, 'would_suggest');
    write(900, 'skipped_provenance');
    write(900, 'retry');
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    const ok = await doctor();
    expect(ok.status).toBe('ok');
    expect(ok.details.openclaw.recent.latency).toEqual({ p50_ms: 50, p95_ms: 95, p99_ms: 99 });
    expect(ok.details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
    expect(ok.message).toContain('p50/p95/p99 50/95/99 ms');
    for (let i = 0; i < 10; i++) write(WARM_DEADLINE_MS, 'timeout', { code: 'skill_resolve_timeout', deadline_ms: WARM_DEADLINE_MS });
    const small = await doctor();
    expect(small).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout' } });
    expect(small.details.openclaw.recent.missed_deadlines_ms).toEqual([WARM_DEADLINE_MS]);
    expect(small.message).toContain('missed the 50 ms deadline');
    expect(small.message).toContain('p99');
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const r = JSON.parse(readFileSync(receipt, 'utf8'));
    r.catalog.skill_count = LARGE_CATALOG_SKILLS + 1;
    writeFileSync(receipt, JSON.stringify(r));
    const rebuilt = await doctor();
    expect(rebuilt.details.openclaw.agents[0].deadline_ms).toBe(LARGE_CATALOG_DEADLINE_MS);
    // Pre-v16 running gateway (v15) still enforces the legacy 500-skill threshold, so a 201..500 catalog reports 50 ms until upgraded.
    const savedBeforeV15 = readFileSync(file, 'utf8');
    writeFileSync(file, savedBeforeV15 + JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), plugin: OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION - 1, agent: 'main', outcome: 'no_match', ms: 2 }) + '\n');
    const preUpgrade = await doctor();
    expect(preUpgrade.details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
    writeFileSync(file, savedBeforeV15);
    expect(rebuilt.message).toContain('missed the 50 ms deadline');
    for (let i = 0; i < 10; i++) write(LARGE_CATALOG_DEADLINE_MS, 'error', { code: 'skill_resolve_timeout', deadline_ms: LARGE_CATALOG_DEADLINE_MS });
    const large = await doctor();
    expect(large).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout' } });
    expect(large.details.openclaw.recent.deadline_misses).toBe(20);
    expect(large.message).toContain('missed the 50 ms or 100 ms deadline');
  });

  test('misses logged by plugin code that recorded no deadline are judged against each agent\'s current deadline', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const file = join(dir, 'openclaw-' + at.slice(0, 10) + '.jsonl');
    for (let i = 0; i < 20; i++) writeFileSync(file, JSON.stringify({ at, outcome: 'would_suggest', ms: 10 }) + '\n', { flag: 'a' });
    for (let i = 0; i < 5; i++) writeFileSync(file, JSON.stringify({ at, outcome: 'timeout', code: 'skill_resolve_timeout', ms: 60 }) + '\n', { flag: 'a' });
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const r = JSON.parse(readFileSync(receipt, 'utf8'));
    r.catalog.skill_count = LARGE_CATALOG_SKILLS + 1;
    writeFileSync(receipt, JSON.stringify(r));
    const d = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(d).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout', openclaw: { recent: { missed_deadlines_ms: [] } } } });
    expect(d.message).toContain('missed the 100 ms deadline');
  });

  test('an install from before the large-catalog deadline (plugin code 8) reads as outdated, and setup writes the current code', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(OPENCLAW_SKILL_PLUGIN_CODE_VERSION).toBeGreaterThan(8); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=8 the installed code from before the large-catalog deadline
    const index = join(pluginDir(b), 'index.js');
    const current = 'const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";';
    expect(readFileSync(index, 'utf8')).toContain(current);
    writeFileSync(index, readFileSync(index, 'utf8').replace(current, 'const PLUGIN_VERSION = "8";'));
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    const old = await doctor();
    expect(old).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_plugin_outdated', openclaw: { loader_version: 8 } } });
    expect(old.message).toContain(`catalogs over ${LARGE_CATALOG_SKILLS} skills`);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readFileSync(index, 'utf8')).toContain(current);
    expect((await doctor()).details.code).not.toBe('skill_resolver_plugin_outdated');
  });

  test('reports the deadline-miss rate from the daily logs and warns above 5% once there are 20 turns', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const file = join(dir, 'openclaw-' + at.slice(0, 10) + '.jsonl');
    const write = (n: number, outcome: string, extra = {}) => { for (let i = 0; i < n; i++) writeFileSync(file, JSON.stringify({ at, outcome, ...extra }) + '\n', { flag: 'a' }); };
    const old = new Date(Date.now() - 30 * 3600 * 1000).toISOString();
    writeFileSync(file, JSON.stringify({ at: old, outcome: 'timeout', code: 'skill_resolve_timeout' }) + '\n');
    write(20, 'would_suggest');
    write(3, 'skipped_provenance');
    write(1, 'timeout', { code: 'skill_resolve_timeout' });
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    const ok = await doctor();
    expect(ok.status).toBe('ok');
    expect(ok.details.openclaw.recent).toMatchObject({ turns: 24, deadline_misses: 1, miss_rate: 1 / 21 });
    expect(ok.message).toContain('deadline misses 4.8%');
    write(1, 'timeout', { code: 'skill_resolve_timeout' });
    const warn = await doctor();
    expect(warn).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout' } });
    expect(warn.details.openclaw.recent.miss_rate).toBeCloseTo(2 / 22);
  });
});


describe.skipIf(!NODE)('owner senders in shared group sessions (plugin code 10)', () => {
  const OWNER_ID = 'owner-sender-7731';
  const STRANGER_ID = 'stranger-4410';
  const GROUP = 'agent:main:chatapp:group:-100';
  const at = (id: string) => ({ messageProvider: 'chatapp', channelContext: { sender: { id }, chat: { id: '-100', type: 'group' } } });
  const dm = { messageProvider: 'chatapp', channelContext: { sender: { id: OWNER_ID }, chat: { id: OWNER_ID, type: 'private' } } };
  const ownerSkills = (b: Box) => {
    const dir = join(b.state, 'workspace', 'skills');
    for (const [name, description] of [['private-ledger', 'Use when you review the private household ledger'], ['contacts-book', 'Use when you look up a phone number in the contacts book']]) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description + '\naudience: owner\n---\nSteps.\n');
    }
  };
  const pin = async (b: Box, name: string, ...extra: string[]) => expect((await runCli(['skills', 'pin', 'add', name, '--catalog', 'openclaw-main', ...extra], { env: b.env })).exitCode).toBe(0);
  const turns = (b: Box) => logLines(b).filter((l) => l.session_class !== undefined);
  const logText = (b: Box) => { const dir = join(gbrainHome(b), 'skill-index', 'logs'); return readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join(''); };
  const doctor = async (b: Box) => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');

  test('every turn line says owner_sender as a boolean, true only for a verified owner sender, on owner, group, skipped, silent, no-match and timeout turns, and no line names a sender', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    const text = 'review the private household ledger';
    drive(b, [
      ['turn', { text, sender: OWNER_ID, session: 'agent:main:main', ctx: dm }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }],
      ['turn', { text, sender: STRANGER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, session: GROUP, ctx: { channelContext: { chat: { id: '-100', type: 'group' } } } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), senderIsOwner: false } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), trigger: 'cron' } }],
      ['turn', { text: 'zzqx plorb vintle', sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, provenance: 'inter_session', ctx: at(OWNER_ID) }],
    ], undefined, { DRIVE_LOG_LINES: '9' });
    const lines = turns(b);
    expect(lines.map((l) => [l.session_class, l.owner_sender, l.outcome])).toEqual([
      ['owner', true, 'suggested'], ['group', true, 'suggested'], ['group', false, 'skipped_sender'], ['group', false, 'skipped_sender'],
      ['group', false, expect.any(String)], ['group', false, expect.any(String)], ['cron', false, 'skipped_provenance'], ['group', true, 'no_match'], ['relay', false, 'skipped_provenance'],
    ]);
    expect(lines.every((l) => typeof l.owner_sender === 'boolean')).toBe(true);
    const slow = 'export const GBRAIN_VERSION = "test"; export async function resolveSkills() { const end = Date.now() + 400; while (Date.now() < end) {} return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; } export async function commitSessionAsync() {} export async function buildSkillIndex() {}\n';
    const sha = createHash('sha256').update(slow).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), slow, { mode: 0o644 });
    const st = readState(b);
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const late = drive(b, [
      ['turn', { text, sender: OWNER_ID, session: 'agent:main:main', ctx: dm }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
    ], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '', DRIVE_LOG_LINES: '13' });
    expect(turns(b).slice(9).map((l) => [l.session_class, l.owner_sender, l.outcome, !!l.withdrawn])).toEqual([['owner', true, 'timeout', false], ['group', true, 'timeout', false], ['group', false, 'timeout', true]]);
    expect(late[1]).toBeNull();
    expect(late[2]).toEqual({ appendSystemContext: WITHDRAWN });
    const raw = logText(b);
    expect(raw).not.toContain(OWNER_ID);
    expect(raw).not.toContain(STRANGER_ID);
  });

  test('a verified owner sender\'s group turn gets owner-only skills (by front matter and by --owner-skill) but never the owner\'s rule, pins or session-start brief', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID, '--owner-skill', 'calendar-sync', '--operator-rule', 'Owner rule.', '--conversation-operator-rule', 'Group rule.']), 0);
    await pin(b, 'deploy-service');
    await pin(b, 'email-triage', '--brief');
    const text = 'sync the calendar and review the private household ledger';
    const hostGroup = 'agent:main:chatapp:group:-200';
    const out = drive(b, [
      ['turn', { text, sender: OWNER_ID, session: 'agent:main:main', ctx: { ...dm, sessionId: 'dm-sess' } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), sessionId: 'grp-sess' } }],
      ['turn', { text, sender: OWNER_ID, session: hostGroup, ctx: { ...CONVERSATION(hostGroup), ...at(OWNER_ID), sessionId: 'grp-sess-2' } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(STRANGER_ID), sessionId: 'grp-sess' } }],
    ], undefined, { DRIVE_LOG_LINES: '4' });
    expect(out[0].appendSystemContext).toContain('Owner rule.');
    expect(out[0].appendSystemContext).toContain('"deploy-service"');
    expect(out[0].appendContext).toContain('<session_brief>');
    for (const i of [1, 2]) {
      expect(out[i].appendSystemContext, 'turn ' + i).toBe('<operator_rule>\nGroup rule.\n</operator_rule>');
      expect(out[i].appendContext, 'turn ' + i).toContain('private-ledger');
      expect(out[i].appendContext, 'turn ' + i).toContain('calendar-sync');
      for (const leak of ['Owner rule.', 'deploy-service', 'session_brief', 'email-triage', 'owner_context_withdrawn']) expect(JSON.stringify(out[i]), 'turn ' + i).not.toContain(leak);
    }
    expect(out[3].appendSystemContext.startsWith(WITHDRAWN + '\n\n<operator_rule>\nGroup rule.')).toBe(true);
    for (const leak of ['private-ledger', 'calendar-sync', 'deploy-service', 'Owner rule.', 'session_brief']) expect(JSON.stringify(out[3])).not.toContain(leak);
    expect(turns(b).map((l) => [l.session_class, l.audience, l.owner_sender, !!l.brief, !!l.withdrawn])).toEqual([
      ['owner', 'sender', true, true, false], ['group', 'unknown', true, false, false], ['group', 'host', true, false, false], ['group', 'unknown', false, false, true],
    ]);
    expect(readFileSync(join(gbrainHome(b), 'openclaw-session-briefs.jsonl'), 'utf8').trim().split('\n').length).toBe(1);
  });

  test('fail closed: a stranger, a contradicted or missing sender, senderIsOwner false, a non-user turn, a channel and an install with no owner sender never get owner-only skills in a group', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    const text = 'review the private household ledger';
    const channel = 'agent:main:chatapp:channel:c-1';
    const hostGroup = 'agent:main:chatapp:group:-300';
    const out = drive(b, [
      ['turn', { text, sender: STRANGER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), senderIsOwner: false } }],
      ['turn', { text, session: GROUP, ctx: { channelContext: { chat: { id: '-100', type: 'group' } } } }],
      ['turn', { text, sender: OWNER_ID, session: hostGroup, ctx: { ...CONVERSATION(hostGroup), ...at(OWNER_ID), senderIsOwner: false } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), trigger: '' } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, provenance: 'inter_session', ctx: at(OWNER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: channel, ctx: { messageProvider: 'chatapp', channelContext: { sender: { id: OWNER_ID }, chat: { id: 'c-1', type: 'channel' } } } }],
    ], undefined, { DRIVE_LOG_LINES: '8' });
    for (let i = 0; i < out.length; i++) expect(JSON.stringify(out[i] ?? {}), 'turn ' + i).not.toContain('private-ledger');
    for (const i of [0, 1, 2, 3, 4, 5]) expect(out[i].appendSystemContext.startsWith(WITHDRAWN), 'turn ' + i).toBe(true);
    expect(out[6]).toBeNull();
    expect(JSON.stringify(out[7] ?? {})).not.toContain('owner_context_withdrawn');
    expect(turns(b).map((l) => [l.session_class, l.owner_sender])).toEqual([
      ['group', false], ['group', false], ['group', false], ['group', false], ['group', false], ['group', false], ['relay', false], ['channel', true],
    ]);
    const open = box();
    ownerSkills(open);
    expectExit(await setup(open, ['--skill-loading', 'resolve', '--require-owner-sender']), 0);
    const none = drive(open, [['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }]], undefined, { DRIVE_LOG_LINES: '1' });
    expect(JSON.stringify(none[0] ?? {})).not.toContain('private-ledger');
    expect(JSON.stringify(none[0] ?? {})).not.toContain('owner_context_withdrawn');
    expect(turns(open)[0]).toMatchObject({ session_class: 'group', owner_sender: false });
  });

  test('alternating speakers in one group session: the owner\'s suggestions are withdrawn on every other turn, a retry never hands them on, the others\' dedupe is untouched by the owner\'s, and the owner gets owner-only skills again', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    await pin(b, 'calendar-sync', '--class', 'conversation');
    const both = 'review the private household ledger and triage the email inbox';
    const g = (id: string) => ({ ...at(id), sessionId: 'grp-sess' });
    const out = drive(b, [
      ['turn', { text: both, run: 'r1', sender: OWNER_ID, session: GROUP, ctx: g(OWNER_ID), carry: true }],
      ['sleep', { ms: 400 }],
      ['turn', { text: both, run: 'r1', sender: OWNER_ID, session: GROUP, ctx: g(STRANGER_ID) }],
      ['turn', { text: both, run: 'r2', sender: STRANGER_ID, session: GROUP, ctx: g(STRANGER_ID) }],
      ['turn', { text: 'zzqx plorb vintle', run: 'r3', sender: OWNER_ID, session: GROUP, ctx: g(STRANGER_ID) }],
      ['turn', { text: 'look up a phone number in the contacts book', run: 'r4', sender: OWNER_ID, session: GROUP, ctx: g(OWNER_ID) }],
    ], undefined, { DRIVE_LOG_LINES: '5' });
    const [owner1, , spoofed, stranger, quiet, owner2] = out;
    expect(owner1.appendContext).toContain('private-ledger');
    expect(owner1.appendContext).toContain('email-triage');
    expect(owner1.appendSystemContext).not.toContain('owner_context_withdrawn');
    expect(spoofed.appendSystemContext.startsWith(WITHDRAWN + '\n\n<pinned_skills>')).toBe(true);
    expect(spoofed.appendContext).toContain('email-triage');
    expect(spoofed.appendContext).not.toContain('private-ledger');
    expect(stranger).toEqual({ appendSystemContext: spoofed.appendSystemContext });
    expect(quiet).toEqual({ appendSystemContext: spoofed.appendSystemContext });
    expect(owner2.appendSystemContext).toBe(spoofed.appendSystemContext.slice(WITHDRAWN.length + 2));
    expect(owner2.appendContext).toContain('contacts-book');
    expect(turns(b).map((l) => [l.owner_sender, l.outcome, !!l.withdrawn])).toEqual([
      [true, 'suggested', false], [false, 'suggested', true], [false, 'skipped_sender', true], [false, 'no_match', true], [true, 'suggested', false],
    ]);
    expect(turns(b)[1].suggested).not.toContain('private-ledger');
    const d = await doctor(b);
    expect(d.details.openclaw.recent).toMatchObject({ group_owner_turns: 2, owner_skills_outside_owner: 0, by_owner_sender: { owner: 2, other: 3, unrecorded: 0 } });
    expect(d.message).toContain('2 group turns from a verified owner sender');
    expect(d.details.code).not.toBe('skill_resolver_owner_skill_outside_owner');
  });

  test('plugin code 10: a version 9 install reads as outdated until setup rewrites it, and doctor reads lines without owner_sender as unrecorded and warns on owner-only suggestions outside the owner\'s turns', async () => {
    expect(OPENCLAW_SKILL_PLUGIN_CODE_VERSION).toBeGreaterThan(9); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=9 the installed code from before owner_sender turn lines
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    const index = join(pluginDir(b), 'index.js');
    const current = 'const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";';
    expect(readFileSync(index, 'utf8')).toContain(current);
    writeFileSync(index, readFileSync(index, 'utf8').replace(current, 'const PLUGIN_VERSION = "9";'));
    const old = await doctor(b);
    expect(old).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_plugin_outdated', openclaw: { loader_version: 9 } } });
    expect(old.message).toContain('owner_sender');
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readFileSync(index, 'utf8')).toContain(current);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    const file = join(dir, 'openclaw-' + now.slice(0, 10) + '.jsonl');
    const row = (plugin: string, extra: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ at: now, plugin, agent: 'main', audience: 'unknown', ...extra }) + '\n', { flag: 'a' });
    row('9', { outcome: 'suggested', session_class: 'group', suggested: ['email-triage'] });
    expect((await doctor(b)).details.code).toBe('skill_resolver_plugin_outdated');
    const v = String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION);
    row(v, { outcome: 'suggested', session_class: 'group', owner_sender: true, suggested: ['private-ledger'] });
    row(v, { outcome: 'suggested', session_class: 'owner', owner_sender: false, suggested: ['contacts-book'] });
    row(v, { outcome: 'would_suggest', session_class: 'direct', owner_sender: false, suggested: ['email-triage'] });
    row(v, { outcome: 'suggested', session_class: 'channel', owner_sender: true, suggested: ['private-ledger'] });
    row(v, { outcome: 'suggested', session_class: 'group', owner_sender: false, suggested: ['contacts-book', 'email-triage'] });
    const d = await doctor(b);
    expect(d).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_owner_skill_outside_owner' }, fix: { actor: 'user' } });
    expect(d.fix.docs).toEndWith('docs/guides/skill-resolver.md#skill_resolver_owner_skill_outside_owner');
    expect(d.details.openclaw.recent).toMatchObject({ by_owner_sender: { owner: 2, other: 3, unrecorded: 1 }, group_owner_turns: 1, owner_skills_outside_owner: 2, owner_skills_outside_owner_ids: ['private-ledger', 'contacts-book'] });
    expect(d.message).toContain('2 owner-only suggestions outside the owner\'s turns');
  });

  test('plugin code 10: an agent anyone can reach through its main session still reports skill_resolver_owner_unverified when owner-only suggestions also went outside the owner\'s turns', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, 'openclaw-' + now.slice(0, 10) + '.jsonl'), JSON.stringify({ at: now, plugin: String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION), agent: 'main', audience: 'unknown', outcome: 'suggested', session_class: 'channel', owner_sender: false, suggested: ['private-ledger'] }) + '\n'); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=10 the 10 is the date slice, not the plugin version
    const d = await doctor(b);
    expect(d.details.code).toBe('skill_resolver_owner_unverified');
    expect(d.details.openclaw.recent.owner_skills_outside_owner).toBe(1);
  });
});

describe.skipIf(!NODE)('GST-4377: gbrain setup openclaw --send-guard', () => {
  test('saves the mode and allow list per agent with the pinned list, records the opt-in, and shows them in --status --json and doctor; bad values refuse', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask', '--send-guard-allow', 'send_email']), 0);
    expect(readState(b).agents.main).toMatchObject({ send_guard: 'ask', send_guard_allow: ['send_email'], send_guard_list: { version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST } });
    const optin = join(gbrainHome(b), 'openclaw-send-guard.json');
    expect(Object.keys(JSON.parse(readFileSync(optin, 'utf8')).agents)).toEqual(['main']);
    expect((statSync(optin).mode & 0o777).toString(8)).toBe('600');
    const status = async () => { const r = await runCli(['setup', 'openclaw', '--status', '--json'], { env: b.env }); expectExit(r, 0); return JSON.parse(r.stdout); };
    const first = await status();
    expect(first.plugin).toMatchObject({ installed_code_version: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, running_code_version: null, send_guard_min_code_version: 13 }); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=13 send_guard_min_code_version stays at SEND_GUARD_PLUGIN_VERSION (13)
    expect(first.send_guard_list).toMatchObject({ version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST });
    expect(first.agents).toEqual([expect.objectContaining({ id: 'main', send_guard: 'ask', effective: 'ask', send_guard_allow: ['send_email'], plugin_code_version: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, enforced: false, summary: 'reminder only' })]);
    const human = await runCli(['setup', 'openclaw', '--status'], { env: b.env });
    expect(human.stdout).toContain('agent main: reminder only; send guard ask; scheduled runs may use send_email');

    const od = await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'owner-direct', '--json'], { env: b.env, timeoutMs: 110_000 });
    expectExit(od, 0);
    expect(od.stdout).toContain('no --owner-sender is set, so every listed call asks');
    expect(readState(b).agents.main).toMatchObject({ send_guard: 'owner-direct', send_guard_allow: ['send_email'] });
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'off', '--send-guard-allow', 'none', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    expect(readState(b).agents.main).toMatchObject({ send_guard: 'off', send_guard_allow: [] });
    expect(Object.keys(JSON.parse(readFileSync(optin, 'utf8')).agents)).toEqual(['main']);

    for (const [argv, said] of [
      [['setup', 'openclaw', '--skills-index-only', '--send-guard', 'strict'], "unknown --send-guard 'strict'"],
      [['setup', 'openclaw', '--skills-index-only', '--send-guard-allow', 'label_email'], 'label_email is not'],
      [['setup', 'claude-code', '--instructions-only', '--send-guard', 'ask'], 'are for openclaw only'],
      [['setup', 'openclaw', '--skill-loading', 'off', '--send-guard', 'ask'], 'cannot be set while turning the OpenClaw skill resolver off'],
    ] as const) {
      const r = await runCli([...argv], { env: b.env });
      expectExit(r, 2);
      expect(r.stderr).toContain(said);
    }

    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'ask', '--send-guard-allow', 'message', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    const index = join(pluginDir(b), 'index.js');
    writeFileSync(index, readFileSync(index, 'utf8').replace(/const PLUGIN_VERSION = "\d+";/, 'const PLUGIN_VERSION = "12";'));
    const refresh = await runCli(['setup', 'openclaw', '--skills-index-only', '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(refresh.stdout).toContain('skill_resolver_send_guard_outdated');
    const doctor = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(doctor).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_send_guard_outdated' } });
    expect(doctor.message).toContain('--send-guard ask is set (--send-guard-allow message)');
    expect(doctor.message).toContain('send guard ask (scheduled runs may use message)');
    expect(doctor.fix.actor).toBe('user');
    expect(doctor.fix.argv).toBeUndefined();
    expect(doctor.fix.user_message).toContain('run gbrain setup openclaw --skill-loading resolve --agent main (keep the --workspace and --name flags');
    expect(doctor.fix.user_message).toContain('restart the OpenClaw gateway');
    expect((await status()).agents[0]).toMatchObject({ plugin_code_version: 12, enforced: false, summary: 'reminder only' });

    const before = readFileSync(statePath(b), 'utf8');
    const off = await setup(b, ['--skill-loading', 'off']);
    expectExit(off, 3);
    expect(off.stdout + off.stderr).toContain('skill_resolver_send_guard_set');
    expect(off.stdout + off.stderr).toContain('gbrain setup openclaw --skill-loading off --send-guard off');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);
    expect(existsSync(optin)).toBe(true);
    expect(existsSync(index)).toBe(true);
    for (const extra of [['--dry-run'], ['--skill-loading', 'spring']]) {
      const r = await setup(b, extra[0] === '--dry-run' ? ['--skill-loading', 'off', '--dry-run'] : extra);
      expectExit(r, 3);
      expect(r.stdout + r.stderr).toContain('skill_resolver_send_guard_set');
    }
    const unset = readState(b);
    delete unset.agents.main.send_guard;
    writeFileSync(statePath(b), JSON.stringify(unset));
    expectExit(await setup(b, ['--skill-loading', 'off']), 3);
    expect(existsSync(index)).toBe(true);
    rmSync(statePath(b));
    expectExit(await setup(b, ['--skill-loading', 'off']), 3);
    expect(existsSync(optin)).toBe(true);
    expect(existsSync(index)).toBe(true);
    writeFileSync(statePath(b), before);
    const mixed = await runCli(['setup', 'openclaw', '--status', '--skills-index-only', '--send-guard', 'off'], { env: b.env });
    expectExit(mixed, 2);
    expect(mixed.stderr).toContain('--status only reads the send guard state');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);
    const envOff = { ...b.env, GBRAIN_SKILL_LOADING: 'off' };
    expectExit(await runCli(['setup', 'openclaw', '--status', '--json'], { env: envOff }), 0);
    const envDrop = await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'off'], { env: envOff, timeoutMs: 110_000 });
    expectExit(envDrop, 2);
    expect(envDrop.stderr).toContain('cannot be set while turning the OpenClaw skill resolver off');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);

    rmSync(statePath(b));
    expect((await status()).agents).toEqual([expect.objectContaining({ id: 'main', send_guard: null, effective: 'ask', effective_reason: 'send_guard_state_missing' })]);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask']), 0);
    expectExit(await setup(b, ['--remove']), 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(optin)).toBe(false);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask']), 0);
    expectExit(await setup(b, ['--skill-loading', 'off', '--send-guard', 'off']), 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(optin)).toBe(false);
    expect(existsSync(index)).toBe(false);
  });
});
