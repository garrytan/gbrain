/**
 * GBRA-377 PR B: the skill-resolver hook lane (`GBRAIN_HOOK_LANE=skill-resolver`,
 * src/core/skills/resolver/hook-lane.ts) as the harness runs it: each test
 * wires the lane with `gbrain setup <claude-code|codex> --skill-loading
 * resolve` against a temp HOME, then runs the exact command setup wrote.
 *
 * Protects: the block names each skill with the harness's own load line
 * (Codex adds the SKILL.md path); dedupe and the compaction reset; the 500 ms
 * deadline, measured from outside the process, for a blocking, hung and late
 * worker (exit 0, no output, no dedupe commit), counted from the worker's
 * ready message and the end of the stdin read, so a slow worker start or a
 * history still arriving down the pipe still delivers, and a worker that
 * never starts or a stdin that never ends ends at the start bound; a brainless install stays
 * brainless; an unreadable config fails open with its code; a block over the
 * payload budget is dropped whole and counted; one owner per event; the
 * project catalog (Claude Code's .claude/skills, Codex's .agents/skills from the
 * project root down to cwd) is built out of the turn and merged at rank time;
 * a built claude-code-plugins catalog is searched; no built catalog ends the
 * turn as no_catalog; Hermes reads extra.user_message from a stream of any size
 * and answers {"context"}, starts a session fresh on its first turn or when
 * its history shrinks (in-place compaction), and honours
 * per_harness.hermes.owner_sender_ids; with the lane off it prints and writes
 * nothing. Claude Code and Codex SessionStart (startup, resume, clear,
 * compact) prints <harness>-user's pins and per_harness.<harness>.session_start,
 * nothing when neither is set, the lane is off or the value is bad, under the
 * harness's own output cap rather than lane_payload_chars; a pin added
 * mid-session stays suggestible, and an outdated install is told to rerun setup.
 * With skill vectors, the deadline waits for the message's embedding (a
 * no-word-match message is delivered by meaning) and a hung provider costs at
 * most the vector wait before the words block is delivered.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runCli } from './helpers/cli-spawn.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';
import { BOOK_MIRROR_REQUESTS, seedBookMirrorSkills } from './helpers/book-mirror-skills.ts';
import { CLAUDE_PLUGINS_CATALOG, HERMES_HOOK_FIELDS, LANE_DEADLINE_MS, LANE_WORKER_START_MS, projectCatalogPrefix, runSkillResolverLane, skillResolverOwner, WORKER_SRC_PATH } from '../src/core/skills/resolver/hook-lane.ts';
import { cpuMsAsync } from './helpers/cpu-time.ts';
import { LARGE_CATALOG_DEADLINE_MS, LARGE_CATALOG_SKILLS, WARM_DEADLINE_MS, warmDeadlineMs } from '../src/core/skills/resolver/limits.ts';
import { readHookFields } from '@gskills/core/hooks';
import { MESSAGE_CAP_BYTES } from '../src/core/skills/resolver/resolve.ts';
const HOOK_FIELD_CAP = MESSAGE_CAP_BYTES;
const readJsonFields = async (stream: AsyncIterable<Buffer | Uint8Array | string>, paths: string[], cap = HOOK_FIELD_CAP) =>
  (await readHookFields(stream, { strings: paths }, cap))?.strings ?? null;
const sessionKey = (scope: 'on' | 'shadow', harness: string | undefined, sessionId: string) =>
  createHash('sha256').update(JSON.stringify(['gbrain-skill-resolver-session', 1, scope, harness ?? '', sessionId])).digest('hex');
import { RANKER_VERSION } from '../src/core/skills/resolver/index-format.ts';
import { dailyLogFile, LANE_LOG } from '../src/core/skills/resolver/daily-log.ts';
import { renderPinnedBlock } from '../src/core/skills/resolver/pinned-block.ts';

setDefaultTimeout(60_000);
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const CLAUDE_LOAD = 'To use: call Skill tool(id).';
const CODEX_LOAD = 'To use: open path.';
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

interface Box { root: string; home: string; project: string; bin: string; env: Record<string, string | undefined> }
function box(): Box {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-skill-lane-'));
  roots.push(root);
  const home = join(root, 'home'), project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(join(root, 'bin'));
  const bin = join(root, 'bin', 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  return { root, home, project, bin, env: {
    HOME: home, GBRAIN_HOME: home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined,
    CLAUDE_PROJECT_DIR: undefined, GBRAIN_HOOKS: undefined, GBRAIN_HOOK_LANE: undefined, GBRAIN_SKILLS_NO_AUTOREBUILD: undefined,
    GBRAIN_TEST_SKILL_LANE_STALL: undefined, GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
  } };
}

function skill(dir: string, name: string, description: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nSteps for ${name}.\n`);
}
const claudeSkills = (b: Box) => join(b.home, '.claude', 'skills');
const codexSkills = (b: Box) => join(b.home, '.agents', 'skills');
function seedSkills(dir: string): void {
  skill(dir, 'deploy-widget', 'Deploy the widget service to staging or production.');
  skill(dir, 'write-changelog', 'Write a changelog entry for a release.');
  skill(dir, 'triage-bug', 'Triage a bug report: reproduce it and find the owner.');
}

async function setup(b: Box, harness: string, extra: string[] = []) {
  const r = await runCli(['setup', harness, '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', b.bin, ...extra], { env: b.env, cwd: b.project });
  expect(r.exitCode, r.stderr + r.stdout).toBe(0);
  return r;
}
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
/** The lane command setup wrote for this harness and event. */
function wired(b: Box, harness: 'claude-code' | 'codex', event: 'UserPromptSubmit' | 'SessionStart' = 'UserPromptSubmit'): string {
  const doc = readJson(harness === 'codex' ? join(b.home, '.codex', 'hooks.json') : join(b.home, '.claude', 'settings.json'));
  const cmds = (doc.hooks?.[event] ?? []).flatMap((g: any) => g.hooks).map((h: any) => h.command as string).filter((c: string) => c.includes('GBRAIN_HOOK_LANE=skill-resolver'));
  expect(cmds).toHaveLength(1);
  return cmds[0];
}

interface Run { stdout: string; stderr: string; exitCode: number; wallMs: number }
/** Run a hook command the way the harness does: sh -c, the event JSON on stdin. Wall time is measured outside the process. */
function hookEnv(b: Box, env: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...b.env, GBRAIN_SKIP_STARTUP_HOOKS: '1', ...env })) if (v !== undefined) merged[k] = v;
  return merged;
}
async function hook(b: Box, command: string, payload: Record<string, unknown> | string, env: Record<string, string | undefined> = {}, cwd = b.project): Promise<Run> {
  const t0 = performance.now();
  const stdin = new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify({ cwd, ...payload }));
  const proc = Bun.spawn(['sh', '-c', command], { env: hookEnv(b, env), cwd, stdin, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode, wallMs: performance.now() - t0 };
}
/** hook() over a real pipe whose last byte is held back for holdMs (or until the process exits): a harness still writing a long history to stdin. */
async function hookHeld(b: Box, command: string, payload: Record<string, unknown>, holdMs: number, env: Record<string, string | undefined> = {}, cwd = b.project): Promise<Run> {
  const bytes = new TextEncoder().encode(JSON.stringify({ cwd, ...payload }));
  const t0 = performance.now();
  const proc = Bun.spawn(['sh', '-c', command], { env: hookEnv(b, env), cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const out = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  proc.stdin.write(bytes.subarray(0, -1));
  await proc.stdin.flush();
  if (!(await Promise.race([Bun.sleep(holdMs).then(() => false), proc.exited.then(() => true)]))) {
    proc.stdin.write(bytes.subarray(-1));
    await proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await out;
  return { stdout, stderr, exitCode, wallMs: performance.now() - t0 };
}
const WIDE = { GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000' };
const laneLog = (b: Box): any[] => [Date.now() - 86_400_000, Date.now()].flatMap((ms) => {
  const p = join(b.home, '.gbrain', 'skill-index', 'logs', dailyLogFile(LANE_LOG, ms));
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
});
const sessions = (b: Box) => { const d = join(b.home, '.gbrain', 'skill-index', 'sessions'); return existsSync(d) ? readdirSync(d) : []; };
const contextOf = (r: Run) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string;

describe('skill-resolver lane: delivery per harness', () => {
  test('claude-code: the wired command names each skill and gives the Skill tool load line; a repeat is deduped', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const first = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-a' }, WIDE);
    expect(first.exitCode).toBe(0);
    const block = contextOf(first);
    expect(JSON.parse(first.stdout).hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(block).toContain('<relevant_skills>');
    expect(block).toContain('id: "deploy-widget"');
    expect(block).toContain(CLAUDE_LOAD);
    expect(block).not.toContain('path: ');
    expect(sessions(b)).toHaveLength(1);
    const again = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-a' }, WIDE);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toBe('');
    expect(laneLog(b).map((l) => l.outcome)).toEqual(['delivered', 'empty']);
  });

  test('a delivered turn records the skills it surfaced by name and day only, which gbrain skills candidates reads', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const before = new Date().toISOString().slice(0, 10);
    const first = await hook(b, wired(b, 'claude-code'), { prompt: 'please deploy the widget to staging', session_id: 'sess-s' }, WIDE);
    const after = new Date().toISOString().slice(0, 10);
    expect(contextOf(first)).toContain('id: "deploy-widget"');
    const rec = readJson(join(b.home, '.gbrain', 'skill-surfaced.json'));
    expect(rec.skill_surfaced).toBe(1);
    expect([before, after]).toContain(rec.skills['deploy-widget'].last);
    expect(rec.skills['deploy-widget'].days).toBe(1);
    expect(JSON.stringify(rec)).not.toContain('staging');
  });

  test('codex: the wired command passes --harness codex; the block carries each SKILL.md path and the Codex load line', async () => {
    const b = box();
    seedSkills(codexSkills(b));
    await setup(b, 'codex');
    const cmd = wired(b, 'codex');
    expect(cmd).toContain('hook user-prompt --harness codex');
    const r = await hook(b, cmd, { prompt: 'write the changelog for this release', session_id: 'sess-c', hook_event_name: 'UserPromptSubmit' }, WIDE);
    expect(r.exitCode).toBe(0);
    const block = contextOf(r);
    expect(block).toContain('id: "write-changelog"');
    expect(block).toContain(`path: ${JSON.stringify(join(codexSkills(b), 'write-changelog', 'SKILL.md'))}`);
    expect(block).toContain(CODEX_LOAD);
    expect(block).not.toContain(CLAUDE_LOAD);
  });

  test('claude-code SessionStart after a compaction resets the session, so the skill is offered again', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const turn = { prompt: 'triage this bug report', session_id: 'sess-r' };
    expect(contextOf(await hook(b, cmd, turn, WIDE))).toContain('triage-bug');
    expect((await hook(b, cmd, turn, WIDE)).stdout).toBe('');
    const start = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 'sess-r' }, WIDE);
    expect(start.stdout).toBe('');
    expect((await hook(b, cmd, turn, WIDE)).stdout).toBe('');
    const reset = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'compact', session_id: 'sess-r' }, WIDE);
    expect(reset.exitCode).toBe(0);
    expect(reset.stdout).toBe('');
    expect(contextOf(await hook(b, cmd, turn, WIDE))).toContain('triage-bug');
  });

  test('codex SessionStart after a compaction (Codex 0.165 sends source "compact") resets the session, so the skill is offered again', async () => {
    const b = box();
    seedSkills(codexSkills(b));
    await setup(b, 'codex');
    const cmd = wired(b, 'codex');
    const start = wired(b, 'codex', 'SessionStart');
    expect(start).toContain('hook session-start --harness codex');
    const toml = readFileSync(join(b.home, '.codex', 'config.toml'), 'utf8');
    expect(toml).toContain(':session_start:');
    expect(toml).toContain(':user_prompt_submit:');
    const turn = { prompt: 'triage this bug report', session_id: 'sess-cx', hook_event_name: 'UserPromptSubmit' };
    expect(contextOf(await hook(b, cmd, turn, WIDE))).toContain('triage-bug');
    expect((await hook(b, cmd, turn, WIDE)).stdout).toBe('');
    expect((await hook(b, start, { source: 'resume', session_id: 'sess-cx', hook_event_name: 'SessionStart' }, WIDE)).stdout).toBe('');
    expect((await hook(b, cmd, turn, WIDE)).stdout).toBe('');
    const reset = await hook(b, start, { source: 'compact', session_id: 'sess-cx', hook_event_name: 'SessionStart' }, WIDE);
    expect(reset.exitCode).toBe(0);
    expect(reset.stdout).toBe('');
    expect(contextOf(await hook(b, cmd, turn, WIDE))).toContain('triage-bug');
  });
});

describe('skill-resolver lane: a request for a book mirror', () => {
  for (const harness of ['claude-code', 'codex'] as const) {
    test(`${harness}: the wired hook puts book-mirror ahead of its follow-up skill, also from an index an older gbrain built, which it then rebuilds`, async () => {
      const b = box();
      seedBookMirrorSkills(harness === 'codex' ? codexSkills(b) : claudeSkills(b));
      await setup(b, harness);
      const cmd = wired(b, harness);
      const ask = async (tag: string, env: Record<string, string | undefined> = WIDE) => {
        for (const [i, prompt] of BOOK_MIRROR_REQUESTS.entries()) {
          const r = await hook(b, cmd, { prompt, session_id: `sess-${tag}-${i}`, hook_event_name: 'UserPromptSubmit' }, env);
          expect({ prompt, first: /- id: "([^"]*)"/.exec(contextOf(r))?.[1] }).toEqual({ prompt, first: 'book-mirror' });
        }
      };
      await ask('fresh');
      const dir = join(catalogRoot(b), `${harness}-user`);
      const receipt = readJson(join(dir, 'receipt.json'));
      const { applicability, lesson_policy: _policy, ...catalog } = receipt.catalog;
      expect(applicability.file).toBe('skills-applicability.json');
      rmSync(join(dir, applicability.file));
      writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ ...receipt, catalog }));
      await ask('older', { ...WIDE, GBRAIN_SKILLS_NO_AUTOREBUILD: '1' });
      expect(readJson(join(dir, 'receipt.json')).catalog.applicability).toBeUndefined();
      await ask('upgrading');
      await waitFor(() => readJson(join(dir, 'receipt.json')).catalog.applicability !== undefined, { label: 'the older index is rebuilt' });
      await ask('rebuilt');
    });
  }
});

describe('skill-resolver lane: deadline, measured outside the process', () => {
  for (const stall of ['block', 'hang', 'late'] as const) {
    test(`${stall}: exits 0 at the deadline with no output and no dedupe commit`, async () => {
      const b = box();
      seedSkills(claudeSkills(b));
      await setup(b, 'claude-code');
      const cmd = wired(b, 'claude-code');
      const baseline = await hook(b, cmd, { prompt: 'hello there', session_id: 'warm' }, WIDE);
      const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-t' }, { GBRAIN_TEST_SKILL_LANE_STALL: stall });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe('');
      const last = laneLog(b).at(-1);
      expect(last).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout' });
      expect(last.ms).toBeGreaterThanOrEqual(LANE_DEADLINE_MS - 1);
      expect(last.ms).toBeLessThan(LANE_DEADLINE_MS + 250);
      // A blocking worker would hold the process 10 s and a hung one forever; the
      // process ends within the deadline plus the same startup cost as a normal turn.
      expect(r.wallMs).toBeLessThan(baseline.wallMs + 1500);
      expect(sessions(b).some((s) => readFileSync(join(b.home, '.gbrain', 'skill-index', 'sessions', s), 'utf8').includes('deploy-widget'))).toBe(false);
    });
  }

  test('a turn gets 500 ms; the warm deadline is 50 ms for 200 skills or fewer (or an unknown count) and 100 ms for more', () => {
    expect(LANE_DEADLINE_MS).toBe(500);
    expect(LARGE_CATALOG_SKILLS).toBe(200);
    expect(warmDeadlineMs(200)).toBe(50);
    expect(warmDeadlineMs(201)).toBe(100);
    expect([0, 3, LARGE_CATALOG_SKILLS, LARGE_CATALOG_SKILLS + 1, 2000].map(warmDeadlineMs)).toEqual([50, 50, 50, 100, 100]);
  });

  test('catalogs of more than 200 skills in all (by their receipts) give the turn 50 ms more; a wedged worker still ends there with no output and no dedupe commit', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    await hook(b, cmd, { prompt: 'hello there', session_id: 'warm' }, WIDE);
    const small = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-small' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'hang' });
    expect(small.stdout).toBe('');
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', deadline_ms: LANE_DEADLINE_MS });
    const receipt = join(b.home, '.gbrain', 'skill-index', 'claude-code-user', 'receipt.json');
    const doc = readJson(receipt);
    writeFileSync(receipt, JSON.stringify({ ...doc, catalog: { ...doc.catalog, skill_count: LARGE_CATALOG_SKILLS + 1 } }));
    const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-large' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'hang' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('');
    const last = laneLog(b).at(-1);
    const largeMs = LANE_DEADLINE_MS + LARGE_CATALOG_DEADLINE_MS - WARM_DEADLINE_MS;
    expect(last).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', deadline_ms: largeMs });
    // gstack-timing-ok: the turn ending at the large-catalog deadline, not before and not long after, is the contract under test
    expect(last.ms).toBeGreaterThanOrEqual(largeMs - 1);
    expect(last.ms).toBeLessThan(largeMs + 250); // gstack-timing-ok: same contract
    expect(sessions(b).some((s) => readFileSync(join(b.home, '.gbrain', 'skill-index', 'sessions', s), 'utf8').includes('deploy-widget'))).toBe(false);
  });

  test('slow-start: a worker that starts slower than the turn deadline still delivers; the deadline counts the turn, not the start', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-slow' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'slow-start', GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '1000', GBRAIN_TEST_SKILL_LANE_START_MS: '10000' });
    expect(r.exitCode).toBe(0);
    expect(contextOf(r)).toContain('id: "deploy-widget"');
    const last = laneLog(b).at(-1);
    expect(last).toMatchObject({ outcome: 'delivered' });
    expect(last.worker_ms).toBeGreaterThanOrEqual(1400);
  });

  test('start-hang: a worker that never starts ends the turn at the start budget with no output', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-sh' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'start-hang' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('');
    const last = laneLog(b).at(-1);
    expect(last).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout' });
    expect(last.worker_ms).toBeUndefined();
    expect(last.ms).toBeGreaterThanOrEqual(LANE_WORKER_START_MS - 1);
    expect(last.ms).toBeLessThan(LANE_WORKER_START_MS + 250);
  });

  test('start-race: a ready message handled after the start bound has passed does not restart the turn', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-race' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'start-race', GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000', GBRAIN_TEST_SKILL_LANE_START_MS: '100' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('');
    expect(sessions(b).some((s) => readFileSync(join(b.home, '.gbrain', 'skill-index', 'sessions', s), 'utf8').includes('deploy-widget'))).toBe(false);
  });

  for (const stall of ['load-error', 'exit'] as const) {
    test(`${stall}: a worker that fails before answering is logged as skill_resolver_internal, not as a timeout`, async () => {
      const b = box();
      seedSkills(claudeSkills(b));
      await setup(b, 'claude-code');
      const cmd = wired(b, 'claude-code');
      const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-l' }, { ...WIDE, GBRAIN_TEST_SKILL_LANE_STALL: stall });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe('');
      expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'error', code: 'skill_resolver_internal' });
    });
  }
});

describe('skill-resolver lane: turn settings from config', () => {
  const config = async (b: Box, ...args: string[]) => {
    const r = await runCli(['config', ...args], { env: b.env, cwd: b.project });
    return r;
  };
  test('top_k, min_match and pinned apply; per_harness overrides one harness; Claude Code and Codex default to 5 with no floor', async () => {
    const b = box();
    for (const dir of [claudeSkills(b), codexSkills(b)]) {
      seedSkills(dir);
      skill(dir, 'deploy-docs', 'Deploy the docs site.');
      skill(dir, 'deploy-api', 'Deploy the api service.');
    }
    await setup(b, 'claude-code');
    await setup(b, 'codex');
    const claude = wired(b, 'claude-code'), codex = wired(b, 'codex');
    expect((await config(b, 'set', 'skills.resolver.top_gate', '0')).exitCode).toBe(0);
    const ids = (r: Run) => [...contextOf(r).matchAll(/id: "([^"]+)"/g)].map((m) => m[1]);
    const ask = (cmd: string, s: string) => hook(b, cmd, { prompt: 'deploy the widget service', session_id: s, hook_event_name: 'UserPromptSubmit' }, WIDE);
    expect(ids(await ask(claude, 'd1')).length).toBeGreaterThanOrEqual(3);
    for (const [k, v] of [['skills.resolver.top_k', '1'], ['skills.resolver.per_harness.codex.top_k', '2'], ['skills.resolver.pinned', 'deploy-widget']]) {
      const r = await config(b, 'set', k, v);
      expect(r.exitCode, r.stderr).toBe(0);
    }
    const c = ids(await ask(claude, 'd2'));
    expect(c).toHaveLength(1);
    expect(c).not.toContain('deploy-widget');
    const x = ids(await ask(codex, 'd3'));
    expect(x).toHaveLength(2);
    expect(x).not.toContain('deploy-widget');
    expect((await config(b, 'set', 'skills.resolver.min_match', 'named')).exitCode).toBe(0);
    expect((await ask(claude, 'd4')).stdout).toBe('');
    const bad = await config(b, 'set', 'skills.resolver.per_harness.vim.top_k', '2');
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain('names no harness');
    const inherited = await config(b, 'set', 'skills.resolver.per_harness.constructor.top_k', '2');
    expect(inherited.exitCode).not.toBe(0);
    expect(inherited.stderr).toContain('names no harness');
    expect((await config(b, 'set', 'skills.resolver.top_k', '9')).exitCode).not.toBe(0);
    const cfg = JSON.parse(readFileSync(join(b.home, '.gbrain', 'config.json'), 'utf8')).skills.resolver;
    expect([cfg.top_k, cfg.min_match, cfg.pinned, cfg.per_harness]).toEqual([1, 'named', ['deploy-widget'], { codex: { top_k: 2 } }]);
    cfg.top_k = 99;
    writeFileSync(join(b.home, '.gbrain', 'config.json'), JSON.stringify({ skills: { resolver: cfg } }));
    const invalid = await ask(claude, 'd5');
    expect([invalid.exitCode, invalid.stdout]).toEqual([0, '']);
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'error', code: 'skill_resolver_config_invalid' });
  });
});

describe('skill-resolver lane: the model picker', () => {
  const NO_KEYS = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: undefined };
  test('claude-code and codex with skills.resolver.router on: a turn the picker cannot answer delivers the words block and logs why', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    seedSkills(codexSkills(b));
    await setup(b, 'claude-code');
    await setup(b, 'codex');
    const cfgPath = join(b.home, '.gbrain', 'config.json');
    const cfg = readJson(cfgPath);
    cfg.skills.resolver.router = true;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const ask = (cmd: string, s: string) => hook(b, cmd, { prompt: 'deploy the widget service', session_id: s, hook_event_name: 'UserPromptSubmit' }, { ...WIDE, ...NO_KEYS });
    expect(contextOf(await ask(wired(b, 'claude-code'), 'r1'))).toContain('id: "deploy-widget"');
    expect(contextOf(await ask(wired(b, 'codex'), 'r2'))).toContain('deploy-widget');
    expect(laneLog(b).map((l) => [l.harness, l.outcome, l.router?.by, l.router?.code])).toEqual([['claude-code', 'delivered', 'words', 'missing_key'], ['codex', 'delivered', 'words', 'missing_key']]);
    cfg.skills.resolver.router_timeout_ms = 5;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    expect(contextOf(await ask(wired(b, 'claude-code'), 'r3'))).toContain('id: "deploy-widget"');
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'delivered', router: { by: 'words', code: 'config_invalid' } });
  });

  test('hermes never calls the picker, even with the setting on', async () => {
    const b = box();
    const dir = join(b.home, '.hermes', 'skills');
    seedSkills(dir);
    await buildCatalog(b, 'hermes-user', dir, 'hermes');
    writeFileSync(join(b.home, '.gbrain', 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['hermes'], router: true } } }));
    const cmd = `env GBRAIN_HOOK_LANE=skill-resolver GBRAIN_HOME='${b.home}' '${b.bin}' hook user-prompt --harness hermes`;
    const r = await hook(b, cmd, { session_id: 'h1', extra: { user_message: 'please deploy the widget to staging', conversation_history: [] } }, { ...WIDE, ...NO_KEYS });
    expect(JSON.parse(r.stdout).context).toContain('id: "deploy-widget"');
    expect(laneLog(b).at(-1)).toMatchObject({ harness: 'hermes', outcome: 'delivered' });
    expect(laneLog(b).at(-1).router).toBeUndefined();
  });
});

describe('skill-resolver lane: top_gate from config', () => {
  test('a gate above every score empties the block; per_harness 0 turns it off for one harness; a bad value is refused', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const config = (...args: string[]) => runCli(['config', ...args], { env: b.env, cwd: b.project });
    const ask = (s: string) => hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: s }, WIDE);
    expect((await config('set', 'skills.resolver.top_gate', '100')).exitCode).toBe(0);
    const gated = await ask('tg1');
    expect([gated.exitCode, gated.stdout]).toEqual([0, '']);
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'empty' });
    expect((await config('set', 'skills.resolver.per_harness.claude-code.top_gate', '0')).exitCode).toBe(0);
    expect(contextOf(await ask('tg2'))).toContain('deploy-widget');
    for (const bad of ['high', '101']) {
      const r = await config('set', 'skills.resolver.top_gate', bad);
      expect(r.exitCode, bad).not.toBe(0);
      expect(r.stderr).toContain('must be a number from 0 to 100');
    }
    expect((await config('set', 'skills.resolver.top_gate', '-1')).exitCode).not.toBe(0);
    expect(JSON.parse(readFileSync(join(b.home, '.gbrain', 'config.json'), 'utf8')).skills.resolver).toMatchObject({ top_gate: 100, per_harness: { 'claude-code': { top_gate: 0 } } });
  });
});

describe('skill-resolver lane: session GC before the process exits', () => {
  test('a delivered turn deletes idle session files and stamps the pass; a turn within the interval leaves new ones', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const dir = join(b.home, '.gbrain', 'skill-index', 'sessions');
    mkdirSync(dir, { recursive: true });
    const old = (Date.now() - 8 * 86_400_000) / 1000;
    const plant = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => { const p = join(dir, `${prefix}${String(i).padStart(63, '0')}.json`); writeFileSync(p, '{}'); utimesSync(p, old, old); return p; });
    const idle = plant('a', 40);
    const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'gc-a' }, WIDE);
    expect(contextOf(r)).toContain('deploy-widget');
    expect(idle.filter((p) => existsSync(p))).toEqual([]);
    expect(existsSync(join(b.home, '.gbrain', 'skill-index', 'logs', 'session-gc.stamp'))).toBe(true);
    const later = plant('b', 3);
    await hook(b, cmd, { prompt: 'write a changelog entry for the release', session_id: 'gc-b' }, WIDE);
    expect(later.filter((p) => existsSync(p))).toHaveLength(3);
  });
});

describe('skill-resolver lane: a deadline during the session GC pass', () => {
  test('the delivered turn is logged as delivered, the process still exits at the deadline, and the commit landed', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const r = await hook(b, cmd, { prompt: 'please deploy the widget to staging', session_id: 'sess-gc-stall' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'gc', GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '3000' });
    expect(r.exitCode).toBe(0);
    expect(contextOf(r)).toContain('id: "deploy-widget"');
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'delivered' });
    expect(sessions(b).filter((s) => s.endsWith('.json'))).toHaveLength(1);
  });
});

describe('skill-resolver lane: a deadline during the dedupe commit', () => {
  for (const stall of ['commit-held', 'commit-written'] as const) {
    test(`${stall}: the exit releases the session lease and removes the temp file, so the next turn commits`, async () => {
      const b = box();
      seedSkills(claudeSkills(b));
      await setup(b, 'claude-code');
      const cmd = wired(b, 'claude-code');
      const turn = { prompt: 'please deploy the widget to staging', session_id: 'sess-l' };
      const r = await hook(b, cmd, turn, { GBRAIN_TEST_SKILL_LANE_STALL: stall, GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '3000' });
      expect(r.exitCode).toBe(0);
      expect(contextOf(r)).toContain('id: "deploy-widget"');
      expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout' });
      expect(sessions(b)).toEqual([]);
      const again = await hook(b, cmd, turn, WIDE);
      expect(contextOf(again)).toContain('id: "deploy-widget"');
      expect(sessions(b).filter((s) => !s.startsWith('.')).map((s) => s.endsWith('.json'))).toEqual([true]);
      expect((await hook(b, cmd, turn, WIDE)).stdout).toBe('');
    });
  }
});

describe('skill-resolver lane: the CLI fast path keeps the hook contract', () => {
  test('GBRAIN_HOOKS=0 silences the lane, whether exported or set in the env file the CLI preflight loads', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const turn = { prompt: 'please deploy the widget to staging', session_id: 'sess-off' };
    const exported = await hook(b, cmd, turn, { ...WIDE, GBRAIN_HOOKS: '0' });
    expect(exported.exitCode).toBe(0);
    expect(exported.stdout).toBe('');
    writeFileSync(join(b.home, '.gbrain', '.env'), 'GBRAIN_HOOKS=0\n');
    const fromFile = await hook(b, cmd, turn, WIDE);
    expect(fromFile.exitCode).toBe(0);
    expect(fromFile.stdout).toBe('');
    expect(laneLog(b)).toEqual([]);
    expect(sessions(b)).toEqual([]);
    rmSync(join(b.home, '.gbrain', '.env'));
    const on = await hook(b, cmd, turn, WIDE);
    expect(contextOf(on)).toContain('id: "deploy-widget"');
  });
});

describe('skill-resolver lane: fail open', () => {
  test('lane off (no config): prints nothing and writes nothing', async () => {
    const b = box();
    const cmd = `env GBRAIN_HOOK_LANE=skill-resolver '${b.bin}' hook user-prompt`;
    const r = await hook(b, cmd, { prompt: 'deploy the widget', session_id: 's' });
    expect(r).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
  });

  test('a brainless install stays brainless and the lane needs no brain or serve', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect(Object.keys(readJson(join(b.home, '.gbrain', 'config.json')))).toEqual(['skills']);
    expect(readdirSync(join(b.home, '.gbrain')).filter((n) => /pglite|brain/.test(n))).toEqual([]);
    const r = await hook(b, wired(b, 'claude-code'), { prompt: 'deploy the widget', session_id: 's' }, WIDE);
    expect(contextOf(r)).toContain('deploy-widget');
  });

  test('an unreadable config prints nothing, exits 0 and logs skill_resolver_config_unreadable', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    writeFileSync(join(b.home, '.gbrain', 'config.json'), '{ not json');
    const r = await hook(b, wired(b, 'claude-code'), { prompt: 'deploy the widget', session_id: 's' }, WIDE);
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'error', code: 'skill_resolver_config_unreadable' });
  });

  test('a block over the payload budget is dropped whole and counted', async () => {
    const b = box();
    const long = (w: string) => `Deploy the widget ${w}: ${'deploy widget release steps and checks '.repeat(5)}`;
    for (const n of ['deploy-widget-a', 'deploy-widget-b', 'deploy-widget-c']) skill(claudeSkills(b), n, long(n));
    await setup(b, 'claude-code');
    const set = await runCli(['config', 'set', 'skills.resolver.lane_payload_chars', '500'], { env: b.env, cwd: b.project }); // pregate-literal: LARGE_CATALOG_SKILLS=500 lane_payload_chars minimum is 500 chars
    expect(set.exitCode, set.stderr).toBe(0);
    expect((await runCli(['config', 'set', 'skills.resolver.top_gate', '0'], { env: b.env, cwd: b.project })).exitCode).toBe(0);
    const r = await hook(b, wired(b, 'claude-code'), { prompt: 'deploy the widget please', session_id: 's' }, WIDE);
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
    const last = laneLog(b).at(-1);
    expect(last.outcome).toBe('payload_dropped');
    expect(last.dropped_chars).toBeGreaterThan(500); // pregate-literal: LARGE_CATALOG_SKILLS=500 lane_payload_chars budget of 500 chars
    expect(sessions(b)).toEqual([]);
  });
  test('one owner per event: user scope, workspace and plugin wired at once give exactly one block and one dedupe commit', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const user = wired(b, 'claude-code');
    // A second home with the lane on, wired in the workspace's settings.local.json (earlier in carrier order).
    const other = join(b.root, 'other-home');
    mkdirSync(join(other, '.gbrain'), { recursive: true });
    writeFileSync(join(other, '.gbrain', 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } }));
    const build = await runCli(['skills', 'index', 'build', '--catalog', 'claude-code-user', '--dir', claudeSkills(b), '--harness', 'claude-code'], { env: { ...b.env, GBRAIN_HOME: other }, cwd: b.project });
    expect(build.exitCode, build.stderr).toBe(0);
    const workspace = user.replace(`GBRAIN_HOME=${b.home}`, `GBRAIN_HOME=${other}`);
    expect(workspace).not.toBe(user);
    mkdirSync(join(b.project, '.claude'), { recursive: true });
    writeFileSync(join(b.project, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: workspace, _gbrain: 'skill-resolver-v1' }] }] } }));
    const plugin = `env GBRAIN_HOOK_LANE=plugin GBRAIN_HOME=${b.home} '${b.bin}' hook user-prompt`;
    const turn = { prompt: 'please deploy the widget to staging', session_id: 'sess-o' };
    const runs = await Promise.all([user, workspace, plugin].map((c) => hook(b, c, turn, WIDE)));
    expect(runs.map((r) => r.exitCode)).toEqual([0, 0, 0]);
    expect(runs.filter((r) => r.stdout.includes('<relevant_skills>')).length).toBe(1);
    expect(runs[1]!.stdout).toContain('<relevant_skills>');
    const commits = [b.home, other].flatMap((h) => { const d = join(h, '.gbrain', 'skill-index', 'sessions'); return existsSync(d) ? readdirSync(d) : []; });
    expect(commits).toHaveLength(1);
    expect(laneLog(b)).toEqual([]);
  });

  test('a wiring whose home has the lane off owns nothing', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    mkdirSync(join(b.project, '.claude'), { recursive: true });
    writeFileSync(join(b.project, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: cmd.replace(`GBRAIN_HOME=${b.home}`, `GBRAIN_HOME=${join(b.root, 'off-home')}`), _gbrain: 'skill-resolver-v1' }] }] } }));
    expect(contextOf(await hook(b, cmd, { prompt: 'deploy the widget', session_id: 's' }, WIDE))).toContain('deploy-widget');
  });
});

describe('skill-resolver lane: compiled binaries', () => {
  // A compiled binary bundles src/ into one entry; a worker it starts must be a second
  // entrypoint (bun build --compile src/cli.ts <worker>), found at its src-relative path.
  test('every shipped binary build carries the worker entry at the path the lane starts', () => {
    const root = join(import.meta.dir, '..');
    expect(existsSync(join(root, 'src', WORKER_SRC_PATH))).toBe(true);
    const pkg = readJson(join(root, 'package.json')) as { scripts: Record<string, string> };
    const release = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
    const builds = [pkg.scripts.build!, ...pkg.scripts['build:all']!.split('&&'), ...release.split('\n').filter((l) => l.includes('bun build --compile'))];
    expect(builds.length).toBe(4);
    for (const b of builds) expect(b).toContain(`src/cli.ts src/${WORKER_SRC_PATH}`);
  });
});

describe('skill-resolver lane: project catalog', () => {
  test("claude-code: the project's .claude/skills is built out of the turn, keyed by the root, then merged by name", async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    skill(join(b.project, '.claude', 'skills'), 'rotate-fixtures', 'Rotate the fixture files for the nightly widget run.');
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    const turn = { prompt: 'rotate the fixture files', session_id: 'sess-p' };
    const first = await hook(b, cmd, turn, WIDE);
    expect(first.exitCode).toBe(0);
    const root = join(b.home, '.gbrain', 'skill-index');
    let built: string | undefined;
    for (let i = 0; i < 100 && !built; i++) {
      built = readdirSync(root).find((n) => n.startsWith(projectCatalogPrefix('claude-code')) && existsSync(join(root, n, 'receipt.json')));
      if (!built) await Bun.sleep(100);
    }
    expect(built).toMatch(/^claude-code-project-[0-9a-f]{16}$/);
    const r = await hook(b, cmd, { prompt: 'rotate the fixture files', session_id: 'sess-p2' }, WIDE);
    const block = contextOf(r);
    expect(block).toContain('- id: "rotate-fixtures" name: "rotate-fixtures"');
    expect(block).not.toContain('Rotate the fixture files for the nightly');
    expect(laneLog(b).at(-1).catalogs).toEqual(['claude-code-user', built]);
  });

  test('GBRAIN_SKILLS_NO_AUTOREBUILD=1 never starts a build', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    skill(join(b.project, '.claude', 'skills'), 'rotate-fixtures', 'Rotate the fixture files.');
    await setup(b, 'claude-code');
    await hook(b, wired(b, 'claude-code'), { prompt: 'rotate the fixture files', session_id: 's' }, { ...WIDE, GBRAIN_SKILLS_NO_AUTOREBUILD: '1' });
    await Bun.sleep(1500);
    expect(readdirSync(join(b.home, '.gbrain', 'skill-index')).filter((n) => n.startsWith('claude-code-project-'))).toEqual([]);
  });

  test('skill_index_incompatible without stale.stamp rebuilds only the incompatible v1 catalog and leaves a healthy v2 sibling untouched', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    skill(join(b.project, '.claude', 'skills'), 'rotate-fixtures', 'Rotate the fixture files.');
    await setup(b, 'claude-code');
    const cmd = wired(b, 'claude-code');
    // Build the project catalog first so two healthy v2 catalogs exist side by side.
    await hook(b, cmd, { prompt: 'rotate the fixture files', session_id: 'inc-0' }, WIDE);
    const projCat = await waitForCatalog(b, projectCatalogPrefix('claude-code'));
    expect(projCat).toBeDefined();
    // Downgrade ONLY the user catalog's receipt to v1 (no stale.stamp), leaving projCat healthy at v2.
    const userReceiptPath = join(catalogRoot(b), 'claude-code-user', 'receipt.json');
    const projReceiptPath = join(catalogRoot(b), projCat!, 'receipt.json');
    const projGenBefore = readJson(projReceiptPath).build.generation;
    const userRec = readJson(userReceiptPath);
    userRec.ranker.version = 1;
    writeFileSync(userReceiptPath, JSON.stringify(userRec, null, 2));
    expect(existsSync(join(catalogRoot(b), 'claude-code-user', 'stale.stamp'))).toBe(false);
    // Clear prior spawn stamps so we can verify exactly which catalog gets scheduled.
    for (const s of spawnStamps(b)) rmSync(join(catalogRoot(b), 'logs', s), { force: true });
    const r = await hook(b, cmd, { prompt: 'deploy the widget', session_id: 'inc-1' }, WIDE);
    expect(r.exitCode).toBe(0);
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'error', code: 'skill_index_incompatible' });
    // Wait for background rebuild of claude-code-user to restore the current ranker version.
    let rebuilt = false;
    for (let i = 0; i < 100 && !rebuilt; i++) {
      try { rebuilt = readJson(userReceiptPath).ranker.version === RANKER_VERSION; } catch { /* mid-write */ }
      if (!rebuilt) await Bun.sleep(100);
    }
    expect(rebuilt).toBe(true);
    expect(spawnStamps(b)).toEqual(['spawn-claude-code-user.stamp']);
    expect(readJson(projReceiptPath).build.generation).toBe(projGenBefore);
  });
});

const catalogRoot = (b: Box) => join(b.home, '.gbrain', 'skill-index');
async function waitForCatalog(b: Box, prefix: string): Promise<string | undefined> {
  for (let i = 0; i < 100; i++) {
    const built = readdirSync(catalogRoot(b)).find((n) => n.startsWith(prefix) && existsSync(join(catalogRoot(b), n, 'receipt.json')));
    if (built) return built;
    await Bun.sleep(100);
  }
  return undefined;
}
const spawnStamps = (b: Box) => { const d = join(catalogRoot(b), 'logs'); return existsSync(d) ? readdirSync(d).filter((n) => n.startsWith('spawn-')) : []; };
async function buildCatalog(b: Box, catalog: string, dir: string, harness: string) {
  const r = await runCli(['skills', 'index', 'build', '--catalog', catalog, '--dir', dir, '--harness', harness], { env: b.env, cwd: b.project });
  expect(r.exitCode, r.stderr).toBe(0);
}

describe('skill-resolver lane: codex project catalog', () => {
  test("a repo's .agents/skills at the root and in a subdir get one catalog over both, root first, keyed by the dir list", async () => {
    const b = box();
    seedSkills(codexSkills(b));
    mkdirSync(join(b.project, '.git'));
    const sub = join(b.project, 'packages', 'widget');
    skill(join(b.project, '.agents', 'skills'), 'rotate-fixtures', 'Rotate the fixture files for the nightly widget run.');
    skill(join(sub, '.agents', 'skills'), 'bump-widget-schema', 'Bump the widget schema version.');
    await setup(b, 'codex');
    const cmd = wired(b, 'codex');
    const turn = { prompt: 'rotate the fixture files and bump the widget schema', hook_event_name: 'UserPromptSubmit' };
    expect((await hook(b, cmd, { ...turn, session_id: 'cp1' }, WIDE, sub)).exitCode).toBe(0);
    const built = await waitForCatalog(b, projectCatalogPrefix('codex'));
    expect(built).toMatch(/^codex-project-[0-9a-f]{16}$/);
    const receipt = readJson(join(catalogRoot(b), built!, 'receipt.json'));
    expect(receipt.catalog).toMatchObject({ source: { dirs: [join(b.project, '.agents', 'skills'), join(sub, '.agents', 'skills')] }, scope: 'project', harness: 'codex' });
    const block = contextOf(await hook(b, cmd, { ...turn, session_id: 'cp2' }, WIDE, sub));
    expect(block).toContain('id: "rotate-fixtures"');
    expect(block).toContain('id: "bump-widget-schema"');
    expect(block).toContain(CODEX_LOAD);
    expect(laneLog(b).at(-1).catalogs).toEqual(['codex-user', built]);
  });

  test('no .agents/skills below the project root, or only the home directory\'s own, means no project catalog', async () => {
    const b = box();
    seedSkills(codexSkills(b));
    mkdirSync(join(b.project, '.git'));
    await setup(b, 'codex');
    const cmd = wired(b, 'codex');
    const turn = { prompt: 'write the changelog for this release', hook_event_name: 'UserPromptSubmit' };
    expect(contextOf(await hook(b, cmd, { ...turn, session_id: 'cn1' }, WIDE))).toContain('write-changelog');
    mkdirSync(join(b.home, '.git'));
    const fromHome = await hook(b, cmd, { ...turn, session_id: 'cn2' }, WIDE, b.home);
    expect(contextOf(fromHome)).toContain('write-changelog');
    expect(laneLog(b).map((l) => l.catalogs)).toEqual([['codex-user'], ['codex-user']]);
    expect(spawnStamps(b)).toEqual([]);
  });
});

describe('skill-resolver lane: built catalogs only', () => {
  test('claude-code: a built claude-code-plugins catalog is searched, between the user and the project catalog', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect(CLAUDE_PLUGINS_CATALOG).toBe('claude-code-plugins');
    const plugins = join(b.root, 'plugin-fixtures');
    skill(plugins, 'audit-widget-licenses', 'Audit the widget dependency licenses.');
    await buildCatalog(b, CLAUDE_PLUGINS_CATALOG, plugins, 'claude-code');
    const r = await hook(b, wired(b, 'claude-code'), { prompt: 'audit the widget licenses', session_id: 'pl1' }, WIDE);
    expect(contextOf(r)).toContain('id: "audit-widget-licenses"');
    expect(laneLog(b).at(-1).catalogs).toEqual(['claude-code-user', CLAUDE_PLUGINS_CATALOG]);
  });

  test('claude-code with only plugin skills: the plugins catalog alone delivers', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    rmSync(join(catalogRoot(b), 'claude-code-user'), { recursive: true });
    const plugins = join(b.root, 'plugin-fixtures');
    skill(plugins, 'audit-widget-licenses', 'Audit the widget dependency licenses.');
    await buildCatalog(b, CLAUDE_PLUGINS_CATALOG, plugins, 'claude-code');
    const r = await hook(b, wired(b, 'claude-code'), { prompt: 'audit the widget licenses', session_id: 'pl2' }, WIDE);
    expect(contextOf(r)).toContain('id: "audit-widget-licenses"');
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'delivered', catalogs: [CLAUDE_PLUGINS_CATALOG] });
  });

  for (const harness of ['claude-code', 'codex'] as const) {
    test(`${harness}: no built catalog ends the turn with no output and outcome no_catalog, never skill_index_missing`, async () => {
      const b = box();
      seedSkills(harness === 'codex' ? codexSkills(b) : claudeSkills(b));
      await setup(b, harness);
      rmSync(join(catalogRoot(b), `${harness}-user`), { recursive: true });
      const r = await hook(b, wired(b, harness), { prompt: 'please deploy the widget to staging', session_id: 'nc', hook_event_name: 'UserPromptSubmit' }, WIDE);
      expect(r).toMatchObject({ exitCode: 0, stdout: '' });
      const last = laneLog(b).at(-1);
      expect(last.outcome).toBe('no_catalog');
      expect(last.code).toBeUndefined();
    });
  }
});

describe('skill-resolver lane: hermes', () => {
  const HERMES_LOAD = 'To use one, load it with skill_view(name) using its id before acting.';
  const hermesCmd = (b: Box) => `env GBRAIN_HOOK_LANE=skill-resolver GBRAIN_HOME='${b.home}' '${b.bin}' hook user-prompt --harness hermes`;
  async function hermesBox(extra: Record<string, unknown> = {}): Promise<Box> {
    const b = box();
    const dir = join(b.home, '.hermes', 'skills');
    seedSkills(dir);
    await buildCatalog(b, 'hermes-user', dir, 'hermes');
    writeFileSync(join(b.home, '.gbrain', 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['hermes'], ...extra } } }));
    return b;
  }
  const history = (bytes: number) => {
    const turns: unknown[] = [];
    const item = { role: 'user', content: 'An earlier turn with "quotes", a \\ backslash, \u00e9t\u00e9 and \ud83d\ude80, plus a decoy.', user_message: 'decoy: rotate the fixtures' };
    const size = JSON.stringify(item).length + 1;
    for (let n = 0; n * size < bytes; n++) turns.push(item);
    return turns;
  };

  test('without --harness the turn is never routed to hermes, even with a stray hermes argument', async () => {
    const b = await hermesBox();
    const cmd = `env GBRAIN_HOOK_LANE=skill-resolver GBRAIN_HOME='${b.home}' '${b.bin}' hook user-prompt hermes`;
    const r = await hook(b, cmd, { session_id: 'h0', extra: { user_message: 'please deploy the widget to staging' } }, WIDE);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('');
    expect(laneLog(b).filter((l) => l.harness === 'hermes')).toEqual([]);
    expect(sessions(b)).toEqual([]);
  });

  test('a pre_llm_call turn reads extra.user_message and answers {"context": block}; a repeat in the session is deduped', async () => {
    const b = await hermesBox();
    const turn = { session_id: 'h1', extra: { user_message: 'please deploy the widget to staging', conversation_history: [] } };
    const r = await hook(b, hermesCmd(b), turn, WIDE);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out)).toEqual(['context']);
    expect(out.context).toContain('id: "deploy-widget"');
    expect(out.context).toContain(HERMES_LOAD);
    expect((await hook(b, hermesCmd(b), turn, WIDE)).stdout).toBe('');
    expect(laneLog(b).map((l) => [l.harness, l.outcome])).toEqual([['hermes', 'delivered'], ['hermes', 'empty']]);
  });

  test('a 5 MB conversation_history before and after user_message is read, never refused, and still delivers within a turn budget', async () => {
    const b = await hermesBox();
    const before = history(2.5e6), after = history(2.5e6);
    const small = { session_id: 'h2a', extra: { user_message: 'please deploy the widget to staging' } };
    const turn = { session_id: 'h2', extra: { conversation_history: before, user_message: 'please deploy the widget to staging', later_history: after } };
    expect(JSON.stringify(turn).length).toBeGreaterThan(5e6);
    const r = await hook(b, hermesCmd(b), turn, WIDE);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout).context).toContain('id: "deploy-widget"');
    expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'delivered' });
    // Reading 5 MB adds less than one lane deadline of work to a small turn; a buffering or quadratic reader would not.
    // The work is the lane's own read of the same bytes in pipe-sized chunks, timed in thread CPU (test/helpers/cpu-time.ts):
    // a turn's wall time on a loaded runner also counts the time the process sat descheduled (51.8 ms against this bound
    // on a GitHub shard, 91.6 ms beside 32 busy loops on 4 cores), and a process's CPU time counts the engine's JIT and GC
    // threads, which moved a 5 MB turn by more than the bound from one run to the next. Each side's least of three.
    const readCpuMs = async (payload: Record<string, unknown>) => {
      const bytes = Buffer.from(JSON.stringify({ cwd: b.project, ...payload }));
      const pipe = () => Readable.from(Array.from({ length: Math.ceil(bytes.length / 65_536) }, (_, i) => bytes.subarray(i * 65_536, (i + 1) * 65_536)));
      const ms: number[] = [];
      for (let n = 0; n < 3; n++) ms.push(await cpuMsAsync(async () => expect((await readHookFields(pipe(), HERMES_HOOK_FIELDS, HOOK_FIELD_CAP))?.strings['extra.user_message']).toBe('please deploy the widget to staging')));
      return Math.min(...ms);
    };
    const [bigCpu, smallCpu] = [await readCpuMs(turn), await readCpuMs(small)];
    expect(bigCpu - smallCpu).toBeLessThan(LANE_DEADLINE_MS);
  });

  test('a history still arriving down the pipe after the worker loaded does not spend the turn deadline (#10334)', async () => {
    const b = await hermesBox();
    const turn = { session_id: 'h-slow-pipe', extra: { conversation_history: history(256 * 1024), user_message: 'please deploy the widget to staging' } };
    // The last byte lands 1.5 s after spawn, long after the worker loaded; the 300 ms turn clock runs from the read, inside a 10 s start bound.
    const r = await hookHeld(b, hermesCmd(b), turn, 1500, { GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '300', GBRAIN_TEST_SKILL_LANE_START_MS: '10000' });
    expect(r.exitCode).toBe(0);
    expect(laneLog(b).at(-1)).toMatchObject({ harness: 'hermes', outcome: 'delivered' });
    expect(JSON.parse(r.stdout).context).toContain('id: "deploy-widget"');
  });

  test('stdin that never finishes still ends at the start bound: exit 0, no output, logged as a timeout', async () => {
    const b = await hermesBox();
    const turn = { session_id: 'h-stuck-pipe', extra: { user_message: 'please deploy the widget to staging', conversation_history: [] } };
    const r = await hookHeld(b, hermesCmd(b), turn, 30_000, { GBRAIN_TEST_SKILL_LANE_START_MS: '300' });
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
    expect(r.wallMs).toBeLessThan(10_000);
    expect(laneLog(b).at(-1)).toMatchObject({ harness: 'hermes', outcome: 'timeout', code: 'skill_resolve_timeout' });
  });

  test('malformed Hermes JSON fails open: exit 0, no stdout, skill_resolve_no_input', async () => {
    const b = await hermesBox();
    for (const raw of ['{"session_id": "h3", "extra": {"user_message": "deploy the widget"', '{"extra": {"user_message": "deploy the widget"}} trailing', '[1, 2]', '']) {
      const r = await hook(b, hermesCmd(b), raw, WIDE);
      expect(r).toMatchObject({ exitCode: 0, stdout: '' });
      expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'error', code: 'skill_resolve_no_input' });
    }
  });

  test('in-place compaction: a history shorter than the last turn saw offers a deduped skill again; a longer or unknown one does not', async () => {
    const b = await hermesBox();
    const ask = (n: number | null) => hook(b, hermesCmd(b), { session_id: 'h5', extra: { user_message: 'please deploy the widget to staging', ...(n === null ? {} : { conversation_history: history(n * 200).slice(0, n) }) } }, WIDE);
    expect(JSON.parse((await ask(4)).stdout).context).toContain('id: "deploy-widget"');
    expect((await ask(6)).stdout).toBe('');
    expect((await ask(null)).stdout).toBe('');
    expect(JSON.parse((await ask(2)).stdout).context).toContain('id: "deploy-widget"');
    expect((await ask(3)).stdout).toBe('');
  });

  test('is_first_turn starts the session fresh even when the history did not shrink', async () => {
    const b = await hermesBox();
    const turn = (first: boolean) => ({ session_id: 'h6', extra: { user_message: 'please deploy the widget to staging', conversation_history: [], is_first_turn: first } });
    expect(JSON.parse((await hook(b, hermesCmd(b), turn(true), WIDE)).stdout).context).toContain('id: "deploy-widget"');
    expect((await hook(b, hermesCmd(b), turn(false), WIDE)).stdout).toBe('');
    expect(JSON.parse((await hook(b, hermesCmd(b), turn(true), WIDE)).stdout).context).toContain('id: "deploy-widget"');
  });

  test('owner_sender_ids: a listed sender gets the block; an unlisted, empty or missing sender gets none, as in the OpenClaw plugin', async () => {
    const b = await hermesBox({ per_harness: { hermes: { owner_sender_ids: ['alice-example'] } } });
    const ask = (id: string, sender?: string) => hook(b, hermesCmd(b), { session_id: id, extra: { user_message: 'please deploy the widget to staging', ...(sender === undefined ? {} : { sender_id: sender }) } }, WIDE);
    expect((await ask('h7a', '')).stdout).toBe('');
    expect((await ask('h7b')).stdout).toBe('');
    expect((await ask('h7c', 'bob-example')).stdout).toBe('');
    expect(laneLog(b).map((l) => l.outcome)).toEqual(['skipped_sender', 'skipped_sender', 'skipped_sender']);
    expect(sessions(b)).toEqual([]);
    expect(JSON.parse((await ask('h7d', 'alice-example')).stdout).context).toContain('id: "deploy-widget"');
    const open = await hermesBox({ per_harness: { hermes: { owner_sender_ids: [] } } });
    expect(JSON.parse((await hook(open, hermesCmd(open), { session_id: 'h7e', extra: { user_message: 'please deploy the widget to staging', sender_id: '' } }, WIDE)).stdout).context).toContain('id: "deploy-widget"');
  });

  test('a stored session from before the history field, or a turn with no history, never resets', async () => {
    const b = await hermesBox();
    const key = sessionKey('on', 'hermes', 'h8');
    const sessFile = join(b.home, '.gbrain', 'skill-index', 'sessions', key + '.json');
    mkdirSync(join(b.home, '.gbrain', 'skill-index', 'sessions'), { recursive: true });
    writeFileSync(sessFile, JSON.stringify({ v: 1, turn: 3, spent: 10, last: { 'deploy-widget': 3 }, again: {} }));
    // Pre-history session with 0-item history or missing history stays deduped (does not reset)
    expect((await hook(b, hermesCmd(b), { session_id: 'h8', extra: { user_message: 'please deploy the widget to staging', conversation_history: [] } }, WIDE)).stdout).toBe('');
    writeFileSync(sessFile, JSON.stringify({ v: 1, turn: 3, spent: 10, last: { 'deploy-widget': 3 }, again: {} }));
    expect((await hook(b, hermesCmd(b), { session_id: 'h8', extra: { user_message: 'please deploy the widget to staging' } }, WIDE)).stdout).toBe('');
    // Equal history length stays deduped
    writeFileSync(sessFile, JSON.stringify({ v: 1, turn: 3, spent: 10, last: { 'deploy-widget': 3 }, again: {}, history: 5 }));
    expect((await hook(b, hermesCmd(b), { session_id: 'h8', extra: { user_message: 'please deploy the widget to staging', conversation_history: [1, 2, 3, 4, 5] } }, WIDE)).stdout).toBe('');
    // Shrinking history (5 -> 4) triggers in-place compaction reset and re-suggests deploy-widget
    writeFileSync(sessFile, JSON.stringify({ v: 1, turn: 3, spent: 10, last: { 'deploy-widget': 3 }, again: {}, history: 5 }));
    const shrank = await hook(b, hermesCmd(b), { session_id: 'h8', extra: { user_message: 'please deploy the widget to staging', conversation_history: [1, 2, 3, 4] } }, WIDE);
    expect(JSON.parse(shrank.stdout).context).toContain('id: "deploy-widget"');
  });

  test('invalid relative GBRAIN_HOME fails open returning 0, and Codex owner election ignores untrusted standalone hooks in config.toml (GST-5215)', async () => {
    expect(await runSkillResolverLane('user-prompt', 'codex', { env: { GBRAIN_HOME: 'relative/path' } })).toBe(0);

    // Codex owner election must check config.toml trust approvals so an untrusted earlier standalone hook does not steal ownership
    const root = mkdtempSync(join(tmpdir(), 'codex-elect-'));
    roots.push(root);
    const codexHome = join(root, '.codex');
    const gskillsHome = join(root, 'gskills-home');
    const gbrainHome = join(root, 'gbrain-home');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(gskillsHome, { recursive: true });
    mkdirSync(join(gbrainHome, '.gbrain'), { recursive: true });
    writeFileSync(join(gskillsHome, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'] } } }));
    writeFileSync(join(gbrainHome, '.gbrain', 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'] } } }));

    const hooksFile = join(codexHome, 'hooks.json');
    const configFile = join(codexHome, 'config.toml');
    const gbrainCmd = `env GBRAIN_HOOK_LANE=skill-resolver GSKILLS_CORE_ROUTER=1 GBRAIN_HOME=${gbrainHome} /usr/local/bin/gbrain hook user-prompt --harness codex`;
    const untrustedStandaloneCmd = `env GSKILLS_HOOK_LANE=skill-resolver GSKILLS_HOME=${gskillsHome} /usr/local/bin/gskills hook user-prompt --harness codex`;
    const { codexSetupTrustEntry } = await import('../src/core/bootstrap/codex-hooks.ts');
    const gbrainGroup = { hooks: [{ type: 'command' as const, command: gbrainCmd, timeout: 5 }] };
    writeFileSync(hooksFile, JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: untrustedStandaloneCmd, timeout: 5 }] },
          gbrainGroup,
        ],
      },
    }));
    // Approve ONLY index 1 (gbrain) in config.toml; index 0 (standalone) is NOT trusted
    const trust = codexSetupTrustEntry(hooksFile, 'UserPromptSubmit', 1, gbrainGroup);
    writeFileSync(configFile, `[features]\ncodex_hooks = true\n\n[hooks.state."${trust.key}"]\ntrusted_hash = "${trust.trusted_hash}"\n`);

    await withEnv({ CODEX_HOME: codexHome, GBRAIN_HOME: gbrainHome }, async () => {
      const owner = await skillResolverOwner('codex', 'user-prompt', root);
      expect(owner).toBe(join(gbrainHome, '.gbrain'));
    });
  });

  test('skills.resolver.lane_payload_chars caps the Hermes JSON too', async () => {
    const b = await hermesBox({ lane_payload_chars: 500 }); // pregate-literal: LARGE_CATALOG_SKILLS=500 lane_payload_chars minimum is 500 chars
    const r = await hook(b, hermesCmd(b), { session_id: 'h4', extra: { user_message: 'deploy the widget, write the changelog and triage the bug' } }, WIDE);
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
    expect(laneLog(b).at(-1).outcome).toBe('payload_dropped');
  });
});

describe('readJsonFields: the bounded streaming hook reader', () => {
  const chunks = (text: string, size: number) => { const bytes = Buffer.from(text); return Readable.from(Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size))); };
  const PATHS = ['session_id', 'cwd', 'extra.user_message'];

  test('keeps only the string values at the paths, decoding escapes across any chunk boundary; nested decoys do not match', async () => {
    const doc = { cwd: '/w/acme-example', extra: { conversation_history: [{ user_message: 'decoy', extra: { user_message: 'decoy' } }], user_message: 'say "hi" \\ \u00e9 \ud83d\ude80\n', n: -1.5e3, ok: [true, false, null] }, session_id: 's-1', user_message: 'top-level decoy' };
    const text = JSON.stringify(doc);
    for (const size of [1, 3, 7, 64 * 1024]) {
      expect(await readJsonFields(chunks(text, size), PATHS, HOOK_FIELD_CAP)).toEqual({ cwd: '/w/acme-example', 'extra.user_message': doc.extra.user_message, session_id: 's-1' });
    }
  });

  test('caps each kept value and refuses no payload size', async () => {
    expect(HOOK_FIELD_CAP).toBe(MESSAGE_CAP_BYTES);
    const text = JSON.stringify({ extra: { conversation_history: 'x'.repeat(6e6), user_message: 'y'.repeat(20_000) } });
    const got = await readJsonFields(chunks(text, 64 * 1024), PATHS, 100);
    expect(got).toEqual({ 'extra.user_message': 'y'.repeat(100) });
    const escaped = `{"session_id":"a${'\\u00e9'.repeat(200)}"}`;
    expect(await readJsonFields(chunks(escaped, 5), PATHS, 100)).toEqual({ session_id: `a${'\u00e9'.repeat(99)}` });
  });

  test('null for malformed JSON (a kept string fully checked, discarded ones for nesting and ends), a non-object document; a non-string value is skipped', async () => {
    for (const bad of ['', '{', '{"a":}', '{"a":1,}', '{"session_id":"\\x"}', '{"cwd":"\\u12"}', '{"extra":{"user_message":"line\nbreak"}}', '{"a":01}', '{"a":tru}', '{} {}', '"x"', '[]', '{"a":[{"b":"x"]}', '{"a":"open}']) {
      expect(await readJsonFields(chunks(bad, 2), PATHS, 100)).toBeNull();
    }
    expect(await readJsonFields(chunks('{"session_id": 7, "extra": {"user_message": ["x"]}}', 4), PATHS, 100)).toEqual({});
  });
});

describe('readHookFields: counts and flags in the same streaming pass', () => {
  const chunks = (text: string, size: number) => { const bytes = Buffer.from(text); return Readable.from(Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size))); };
  const SPEC = { strings: ['extra.user_message'], counts: ['extra.conversation_history'], flags: ['extra.is_first_turn'] };

  test('counts top-level items only (nested arrays and commas inside strings do not count) across any chunk boundary, and reads booleans', async () => {
    const history = [{ role: 'user', content: 'a, b, [c], {d}' }, [1, [2, 3]], 'x,y', 4, null, { content: '\\",' }];
    const text = JSON.stringify({ extra: { conversation_history: history, is_first_turn: false, user_message: 'hi' } });
    for (const size of [1, 2, 5, 64 * 1024]) {
      expect(await readHookFields(chunks(text, size), SPEC, 100)).toEqual({ strings: { 'extra.user_message': 'hi' }, counts: { 'extra.conversation_history': history.length }, flags: { 'extra.is_first_turn': false } });
    }
    for (const [doc, n] of [['[]', 0], ['[ ]', 0], [' [5]', 1], ['[{}]', 1], ['["",""]', 2]] as const) {
      expect((await readHookFields(chunks('{"extra":{"conversation_history":' + doc + '}}', 1), SPEC, 100))?.counts).toEqual({ 'extra.conversation_history': n });
    }
  });

  test('a 5 MB history is counted; a stream cut off inside it yields null; a non-array or non-boolean value is left out', async () => {
    const item = { role: 'user', content: 'An earlier turn, with "quotes" and a , comma.' };
    const big = Array.from({ length: Math.ceil(5e6 / JSON.stringify(item).length) }, () => item);
    const text = JSON.stringify({ extra: { conversation_history: big, user_message: 'deploy', is_first_turn: true } });
    expect(text.length).toBeGreaterThan(5e6);
    expect(await readHookFields(chunks(text, 64 * 1024), SPEC, 100)).toEqual({ strings: { 'extra.user_message': 'deploy' }, counts: { 'extra.conversation_history': big.length }, flags: { 'extra.is_first_turn': true } });
    expect(await readHookFields(chunks(text.slice(0, 3e6), 64 * 1024), SPEC, 100)).toBeNull();
    expect(await readHookFields(chunks('{"extra":{"conversation_history":"many","is_first_turn":1}}', 3), SPEC, 100)).toEqual({ strings: {}, counts: {}, flags: {} });
  });
});

describe('skill-resolver lane: pins and session_start at SessionStart', () => {
  const cli = (b: Box, args: string[]) => runCli(args, { env: b.env, cwd: b.project });
  const RULE = 'Team rule: run the tests before you push.';
  const configFile = (b: Box) => join(b.home, '.gbrain', 'config.json');
  const editConfig = (b: Box, edit: (resolver: any) => void) => { const doc = readJson(configFile(b)); edit(doc.skills.resolver); writeFileSync(configFile(b), JSON.stringify(doc)); };
  const startContext = (r: Run) => { const out = JSON.parse(r.stdout).hookSpecificOutput; expect(out.hookEventName).toBe('SessionStart'); return out.additionalContext as string; };

  for (const harness of ['claude-code', 'codex'] as const) {
    test(`${harness}: startup, resume, clear and compact each carry the user catalog's pins and the session_start text; compact still resets the session`, async () => {
      const b = box();
      const dir = harness === 'codex' ? codexSkills(b) : claudeSkills(b);
      seedSkills(dir);
      await setup(b, harness);
      const pin = await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', `${harness}-user`, '--line', 'Before any deploy']);
      expect(pin.exitCode, pin.stderr).toBe(0);
      expect(pin.stdout).toContain(`${harness === 'codex' ? 'Codex' : 'Claude Code'} gets these pins at its next session start`);
      editConfig(b, (r) => { r.pins[`${harness}-user`].push({ name: 'gone-skill' }); });
      const set = await cli(b, ['config', 'set', `skills.resolver.per_harness.${harness}.session_start`, RULE]);
      expect(set.exitCode, set.stderr).toBe(0);
      const cmd = wired(b, harness);
      const start = wired(b, harness, 'SessionStart');
      const turn = { prompt: 'triage this bug report', session_id: 'sess-p', hook_event_name: 'UserPromptSubmit' };
      expect(contextOf(await hook(b, cmd, turn, WIDE))).toContain('triage-bug');
      for (const source of ['startup', 'resume', 'clear', 'compact']) {
        const r = await hook(b, start, { source, session_id: 'sess-p', hook_event_name: 'SessionStart' }, WIDE);
        expect(r.exitCode).toBe(0);
        const context = startContext(r);
        expect(context).toContain('<pinned_skills>');
        expect(context).toContain('id: "deploy-widget" when: "Before any deploy"');
        expect(context).toContain(harness === 'codex' ? CODEX_LOAD : CLAUDE_LOAD);
        if (harness === 'codex') expect(context).toContain(`path: ${JSON.stringify(join(dir, 'deploy-widget', 'SKILL.md'))}`);
        else expect(context).not.toContain('path: ');
        expect(context).not.toContain('gone-skill');
        expect(context.endsWith(RULE)).toBe(true);
      }
      expect(contextOf(await hook(b, cmd, turn, WIDE))).toContain('triage-bug');
      expect(laneLog(b).filter((l) => l.event === 'session-start').map((l) => l.outcome)).toEqual(['delivered', 'delivered', 'delivered', 'delivered']);
    });
  }

  for (const harness of ['claude-code', 'codex'] as const) {
    test(`${harness}: a session start that hangs or answers late ends at the same 500 ms limit as a turn, and the next start delivers the pins`, async () => {
      const b = box();
      seedSkills(harness === 'codex' ? codexSkills(b) : claudeSkills(b));
      await setup(b, harness);
      expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', `${harness}-user`])).exitCode).toBe(0);
      const start = wired(b, harness, 'SessionStart');
      const event = { source: 'startup', session_id: 'sess-slow-core', hook_event_name: 'SessionStart' };
      for (const stall of ['hang', 'late']) {
        const missed = await hook(b, start, event, { GBRAIN_TEST_SKILL_LANE_STALL: stall });
        expect(missed.exitCode).toBe(0);
        expect(missed.stdout).toBe('');
        expect(laneLog(b).at(-1)).toMatchObject({ event: 'session-start', outcome: 'timeout', deadline_ms: 500 });
      }
      const next = await hook(b, start, event, WIDE);
      expect(laneLog(b).at(-1)).toMatchObject({ event: 'session-start', outcome: 'delivered' });
      expect(startContext(next)).toContain('id: "deploy-widget"');
      const turn = await hook(b, wired(b, harness), { prompt: 'triage this bug report', session_id: 'sess-slow-core', hook_event_name: 'UserPromptSubmit' }, { GBRAIN_TEST_SKILL_LANE_STALL: 'late' });
      expect(turn.stdout).toBe('');
      expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'timeout', deadline_ms: 500 });
    });
  }

  test('a Claude Code pin from a configured extra directory names its SKILL.md, since the Skill tool loads only the native folder', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    const extra = join(b.home, 'team-skills');
    skill(extra, 'triage-extra', 'Triage an incoming bug report for the team.');
    await setup(b, 'claude-code');
    editConfig(b, (r) => { r.per_harness = { 'claude-code': { dirs: [extra] } }; });
    await setup(b, 'claude-code');
    expect((await cli(b, ['skills', 'pin', 'add', 'triage-extra', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    const context = startContext(await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 's' }, WIDE));
    expect(context).toContain(`id: "triage-extra" path: ${JSON.stringify(join(realpathSync(extra), 'triage-extra', 'SKILL.md'))}`);
    expect(context).toContain('read the SKILL.md at its path instead');
    expect(context).toMatch(/id: "deploy-widget"\n/);
  });

  test('a Claude Code skills folder reached through a symlink still loads its pins by name', async () => {
    const b = box();
    const real = join(b.home, 'dotfiles', 'claude-skills');
    seedSkills(real);
    mkdirSync(join(b.home, '.claude'), { recursive: true });
    symlinkSync(real, claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    const context = startContext(await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 's' }, WIDE));
    expect(context).toMatch(/id: "deploy-widget"\n/);
    expect(context).not.toContain('read the SKILL.md at its path instead');
  });

  test('a pin line too long for the cap is skipped and the pins after it still render', () => {
    const r = renderPinnedBlock([{ name: 'long-path' }, { name: 'deploy-widget' }], { harness: 'codex', known: new Set(['long-path', 'deploy-widget']), paths: new Map([['long-path', `/${'a'.repeat(3000)}/SKILL.md`], ['deploy-widget', '/skills/deploy-widget/SKILL.md']]) });
    expect(r.ids).toEqual(['deploy-widget']);
    expect(r.cut).toEqual(['long-path']);
    expect(r.block).toContain('id: "deploy-widget" path: "/skills/deploy-widget/SKILL.md"');
  });

  test('a pin added mid-session stays suggestible on the next turn, before any SessionStart shows it', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    const after = await hook(b, wired(b, 'claude-code'), { prompt: 'please deploy the widget to staging', session_id: 'mid' }, WIDE);
    expect(contextOf(after)).toContain('id: "deploy-widget"');
  });

  test('an install whose SessionStart entry is missing (outdated) is told to rerun setup, not promised delivery', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const settings = join(b.home, '.claude', 'settings.json');
    const doc = readJson(settings);
    delete doc.hooks.SessionStart;
    writeFileSync(settings, JSON.stringify(doc));
    const pin = await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user']);
    expect(pin.exitCode, pin.stderr).toBe(0);
    expect(pin.stdout).not.toContain('gets these pins at its next session start (');
    expect(pin.stdout).toContain('gbrain setup claude-code --skill-loading resolve');
  });

  test('session_start alone (no pins) is printed by itself', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['config', 'set', 'skills.resolver.per_harness.claude-code.session_start', RULE])).exitCode).toBe(0);
    expect(startContext(await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 's' }, WIDE))).toBe(RULE);
  });

  test('nothing set for this harness prints nothing: pins and session_start of another harness stay there', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    seedSkills(codexSkills(b));
    await setup(b, 'claude-code');
    await setup(b, 'codex');
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'codex-user'])).exitCode).toBe(0);
    expect((await cli(b, ['config', 'set', 'skills.resolver.per_harness.codex.session_start', RULE])).exitCode).toBe(0);
    for (const source of ['startup', 'compact']) {
      const r = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source, session_id: 's' }, WIDE);
      expect(r).toMatchObject({ exitCode: 0, stdout: '' });
    }
  });

  test('a bad session_start (not text, or over the cap) prints nothing and logs skill_resolver_config_invalid', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    for (const bad of [42, 'x'.repeat(4000)]) {
      editConfig(b, (r) => { r.per_harness = { 'claude-code': { session_start: bad } }; });
      const r = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 's' }, WIDE);
      expect(r).toMatchObject({ exitCode: 0, stdout: '' });
      expect(laneLog(b).at(-1)).toMatchObject({ event: 'session-start', outcome: 'error', code: 'skill_resolver_config_invalid' });
    }
  });

  test('a lane that is off prints nothing at SessionStart, pins and session_start notwithstanding', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    expect((await cli(b, ['config', 'set', 'skills.resolver.per_harness.claude-code.session_start', RULE])).exitCode).toBe(0);
    const start = wired(b, 'claude-code', 'SessionStart');
    editConfig(b, (r) => { r.enabled = false; });
    expect(await hook(b, start, { source: 'startup', session_id: 's' }, WIDE)).toMatchObject({ exitCode: 0, stdout: '' });
  });

  test('lane_payload_chars does not drop a SessionStart block: pins plus a note at its cap, full of quotes, still arrive', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['config', 'set', 'skills.resolver.lane_payload_chars', '500'])).exitCode).toBe(0); // pregate-literal: LARGE_CATALOG_SKILLS=500 lane_payload_chars minimum is 500 chars
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);
    const note = `Quote ${'"\\'.repeat(1190)} end`;
    expect((await cli(b, ['config', 'set', 'skills.resolver.per_harness.claude-code.session_start', note])).exitCode).toBe(0);
    const r = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 's' }, WIDE);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(4000);
    const context = startContext(r);
    expect(context).toContain('id: "deploy-widget"');
    expect(context.endsWith(note)).toBe(true);
  });

  test('SessionStart still delivers pinned skills from a v1 index and schedules a background rebuild to v2', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    expect((await cli(b, ['skills', 'pin', 'add', 'deploy-widget', '--catalog', 'claude-code-user'])).exitCode).toBe(0);

    // Downgrade claude-code-user index.bin and receipt.json to ranker v1 with no stale.stamp.
    const catDir = join(catalogRoot(b), 'claude-code-user');
    const rp = join(catDir, 'receipt.json');
    const rec = readJson(rp);
    rec.ranker.version = 1;
    rec.ranker.tokenizer = 'gbrain-skill-lex-v1';
    writeFileSync(rp, JSON.stringify(rec));
    const ip = join(catDir, 'index.bin');
    const bytes = Buffer.from(readFileSync(ip));
    const hLen = bytes.readUInt32LE(8);
    const hdr = JSON.parse(bytes.subarray(44, 44 + hLen).toString('utf8')) as { ranker: { version: number }; tokenizer: string };
    hdr.ranker.version = 1;
    hdr.tokenizer = 'gbrain-skill-lex-v1';
    const v1Hdr = Buffer.from(JSON.stringify(hdr), 'utf8');
    expect(v1Hdr.length).toBe(hLen);
    v1Hdr.copy(bytes, 44);
    createHash('sha256').update(v1Hdr).digest().copy(bytes, 12);
    writeFileSync(ip, bytes);
    rmSync(join(catDir, 'stale.stamp'), { force: true });
    for (const s of spawnStamps(b)) rmSync(join(catalogRoot(b), 'logs', s), { force: true });

    const r = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 'v1-start' }, WIDE);
    expect(r.exitCode).toBe(0);
    expect(startContext(r)).toContain('id: "deploy-widget"');
    expect(spawnStamps(b)).toContain('spawn-claude-code-user.stamp');
  });

  test('SessionStart rebuilds incompatible claude-code-plugins with >1 MiB receipt, and UserPromptSubmit skips healthy siblings when an incompatible catalog lacks rebuild_argv', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const plugDir = join(b.root, 'plug-skills');
    seedSkills(plugDir);
    await buildCatalog(b, CLAUDE_PLUGINS_CATALOG, plugDir, 'claude-code');

    // Downgrade claude-code-plugins to ranker v1 and pad receipt.json past the 1 MiB config cap.
    const plugCat = join(catalogRoot(b), CLAUDE_PLUGINS_CATALOG);
    const rp = join(plugCat, 'receipt.json');
    const rec = readJson(rp);
    rec.ranker.version = 1;
    rec.ranker.tokenizer = 'gbrain-skill-lex-v1';
    rec.extra_pad = 'p'.repeat(1_150_000);
    writeFileSync(rp, JSON.stringify(rec));
    const ip = join(plugCat, 'index.bin');
    const bytes = Buffer.from(readFileSync(ip));
    const hLen = bytes.readUInt32LE(8);
    const hdr = JSON.parse(bytes.subarray(44, 44 + hLen).toString('utf8')) as { ranker: { version: number }; tokenizer: string };
    hdr.ranker.version = 1;
    hdr.tokenizer = 'gbrain-skill-lex-v1';
    const v1Hdr = Buffer.from(JSON.stringify(hdr), 'utf8');
    expect(v1Hdr.length).toBe(hLen);
    v1Hdr.copy(bytes, 44);
    createHash('sha256').update(v1Hdr).digest().copy(bytes, 12);
    writeFileSync(ip, bytes);
    rmSync(join(plugCat, 'stale.stamp'), { force: true });
    for (const s of spawnStamps(b)) rmSync(join(catalogRoot(b), 'logs', s), { force: true });

    // 1. SessionStart must schedule claude-code-plugins even though its receipt is >1 MiB and user catalog is already v2.
    const rStart = await hook(b, wired(b, 'claude-code', 'SessionStart'), { source: 'startup', session_id: 'v1-plug-start' }, WIDE);
    expect(rStart.exitCode).toBe(0);
    expect(spawnStamps(b)).toContain(`spawn-${CLAUDE_PLUGINS_CATALOG}.stamp`);
    expect(spawnStamps(b)).not.toContain('spawn-claude-code-user.stamp');

    // 2. If the incompatible catalog has no rebuild_argv, UserPromptSubmit must NOT spuriously rebuild the healthy v2 user catalog.
    delete rec.build.rebuild_argv;
    writeFileSync(rp, JSON.stringify(rec));
    for (const s of spawnStamps(b)) rmSync(join(catalogRoot(b), 'logs', s), { force: true });
    const rPrompt = await hook(b, wired(b, 'claude-code'), { prompt: 'deploy the widget', session_id: 'v1-plug-turn', hook_event_name: 'UserPromptSubmit' }, WIDE);
    expect(rPrompt.exitCode).toBe(0);
    expect(spawnStamps(b)).not.toContain('spawn-claude-code-user.stamp');
    expect(spawnStamps(b)).not.toContain(`spawn-${CLAUDE_PLUGINS_CATALOG}.stamp`);
  });

  test('UserPromptSubmit does not rebuild healthy sibling catalogs when another catalog has a hand-corrupted receipt.json', async () => {
    const b = box();
    seedSkills(claudeSkills(b));
    await setup(b, 'claude-code');
    const plugDir = join(b.root, 'plug-skills-corrupt');
    seedSkills(plugDir);
    await buildCatalog(b, CLAUDE_PLUGINS_CATALOG, plugDir, 'claude-code');

    const plugCat = join(catalogRoot(b), CLAUDE_PLUGINS_CATALOG);
    const origPlugReceipt = readJson(join(plugCat, 'receipt.json'));
    writeFileSync(join(plugCat, 'receipt.json'), '{not-valid-json');
    rmSync(join(plugCat, 'stale.stamp'), { force: true });
    rmSync(join(catalogRoot(b), 'claude-code-user', 'stale.stamp'), { force: true });
    for (const s of spawnStamps(b)) rmSync(join(catalogRoot(b), 'logs', s), { force: true });

    const rPrompt = await hook(b, wired(b, 'claude-code'), { prompt: 'deploy the widget', session_id: 'corrupt-rec-turn', hook_event_name: 'UserPromptSubmit' }, WIDE);
    expect(rPrompt.exitCode).toBe(0);
    expect(spawnStamps(b)).not.toContain('spawn-claude-code-user.stamp');
    expect(spawnStamps(b)).not.toContain(`spawn-${CLAUDE_PLUGINS_CATALOG}.stamp`);

    // A parseable receipt with valid schema_version + ranker but missing index (and no rebuild_argv) must also count as incompatible rather than rebuilding healthy siblings.
    writeFileSync(join(plugCat, 'receipt.json'), JSON.stringify({
      schema_version: origPlugReceipt.schema_version,
      ranker: origPlugReceipt.ranker,
      catalog: origPlugReceipt.catalog,
    }));
    for (const s of spawnStamps(b)) rmSync(join(catalogRoot(b), 'logs', s), { force: true });
    const rPartial = await hook(b, wired(b, 'claude-code'), { prompt: 'deploy the widget', session_id: 'partial-rec-turn', hook_event_name: 'UserPromptSubmit' }, WIDE);
    expect(rPartial.exitCode).toBe(0);
    expect(spawnStamps(b)).not.toContain('spawn-claude-code-user.stamp');
    expect(spawnStamps(b)).not.toContain(`spawn-${CLAUDE_PLUGINS_CATALOG}.stamp`);
  });
});


describe('skill-resolver lane: skill vectors', () => {
  const AXES: [RegExp, number][] = [[/deploy|ship|release|production|go live/i, 0], [/changelog|release notes/i, 1], [/bug|crash|broken/i, 2]];
  const vec = (text: string) => { const v = [0, 0, 0, 0.05]; for (const [re, i] of AXES) if (re.test(text)) v[i] = 1; return v; };
  /** An OpenAI-shaped embeddings endpoint on localhost: skill texts answer at once, a message's vector after queryDelayMs. */
  function fakeEmbedder(queryDelayMs: number) {
    const queries: string[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) {
      const body = await req.json() as { input: string[] };
      if (!body.input.some(t => t.includes('Steps for'))) { queries.push(...body.input); await Bun.sleep(queryDelayMs); }
      return Response.json({ data: body.input.map((t, index) => ({ index, embedding: vec(t) })) });
    } });
    return { server, queries };
  }
  async function withVectors(b: Box, harness: 'claude-code' | 'codex', port: number) {
    b.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
    b.env.OPENAI_API_KEY = 'test-key';
    const cfgPath = join(b.home, '.gbrain', 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ ...readJson(cfgPath), embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 4 }));
    await buildCatalog(b, `${harness}-user`, harness === 'codex' ? codexSkills(b) : claudeSkills(b), harness);
    expect(readJson(join(b.home, '.gbrain', 'skill-index', `${harness}-user`, 'receipt.json')).vectors).toEqual({ model: 'openai:text-embedding-3-small', dims: 4, count: 3 });
  }

  test('claude-code: a message that shares no word with any skill is delivered by meaning, inside the real deadline, which waits for the embedding', async () => {
    const fake = fakeEmbedder(300);
    try {
      const b = box();
      seedSkills(claudeSkills(b));
      await setup(b, 'claude-code');
      const cmd = wired(b, 'claude-code');
      const prompt = { prompt: 'can we go live with it today?', hook_event_name: 'UserPromptSubmit' };
      expect((await hook(b, cmd, { ...prompt, session_id: 'v0' }, WIDE)).stdout).toBe('');
      await withVectors(b, 'claude-code', fake.server.port!);
      const r = await hook(b, cmd, { ...prompt, session_id: 'v1' });
      expect(r.exitCode).toBe(0);
      expect(contextOf(r)).toContain('id: "deploy-widget"');
      expect(r.wallMs).toBeGreaterThan(300);
      expect(fake.queries).toEqual(['can we go live with it today?']);
      expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'delivered', vectors: { used: true } });
      expect(laneLog(b).at(-1).vectors.ms).toBeGreaterThanOrEqual(250);
    } finally { fake.server.stop(true); }
  });

  test('codex: a provider that never answers costs at most the vector wait; the words block is delivered and the log says timeout', async () => {
    const fake = fakeEmbedder(30_000);
    try {
      const b = box();
      seedSkills(codexSkills(b));
      await setup(b, 'codex');
      await withVectors(b, 'codex', fake.server.port!);
      const r = await hook(b, wired(b, 'codex'), { prompt: 'write the changelog for this release', session_id: 'v2', hook_event_name: 'UserPromptSubmit' });
      expect(r.exitCode).toBe(0);
      expect(contextOf(r)).toContain('write-changelog');
      expect(r.wallMs).toBeLessThan(3000);
      expect(laneLog(b).at(-1)).toMatchObject({ outcome: 'delivered', vectors: { used: false, code: 'timeout' } });
    } finally { fake.server.stop(true); }
  });
});

