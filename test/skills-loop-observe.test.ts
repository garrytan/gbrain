/**
 * Skill loop v2: the skill-saved hook folder and observed capture.
 *
 * 1. Protects: an owner-only executable in GBRAIN_HOME/.gbrain/hooks/skill-saved.d/
 *    gets each finished save line on stdin with only PATH, HOME, GBRAIN_HOME and
 *    GBRAIN_SKILL_SAVE_CURSOR, once per save, killed (with its process group) at
 *    the limit, its outcome recorded; an unsafe hook or folder never runs; a
 *    save never waits on a hook. Observed capture records skills created,
 *    changed (helper files too) or deleted by hand in the folders a harness
 *    loads, once per change, never a save gbrain itself recorded, never a
 *    folder a save is still filling, never a symlinked skill, and records
 *    nothing on its first look at a folder; the hook lane's SessionStart
 *    starts it.
 * 2. Fails when: a hook sees the parent's environment, runs twice, outlives
 *    its limit or slows a save; capture misses a hand edit, logs one change
 *    twice, or logs gbrain's own saves again.
 * 3. Scratch GBRAIN_HOME and HOME, no brain, no key (repo-less).
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readSaves, recordSkillSave } from '../src/commands/skill-save-log.ts';
import { observedRoots, type ObserveResult } from '../src/commands/skill-observe.ts';
import { hookRunnerArgv, listSaveHooks, readHookBatchFile, readHookOutcomes, removeHookBatchFile, runSaveHooks, startSaveHooks } from '../src/core/skills/save-hooks.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { skillSaveHooksEntry } from '../src/commands/doctor/checks/skill-save-hooks.ts';
import type { Check } from '../src/commands/doctor.ts';

setDefaultTimeout(60_000);
const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'skobserve-'));
  dirs.push(root);
  const home = join(root, 'home');
  const env: Record<string, string> = { ...process.env as Record<string, string>, HOME: home, GBRAIN_HOME: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'), GBRAIN_TEST_PARENT_ONLY: 'parent-only-value' };
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  return { root, home, env, skills: join(home, '.claude', 'skills'), gb: join(home, '.gbrain') };
}
function skill(dir: string, name: string, body = 'Steps.') {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} things.\n---\n${body}\n`);
  return join(dir, name);
}
function hook(gb: string, name: string, script: string, mode = 0o700) {
  const d = join(gb, 'hooks', 'skill-saved.d');
  mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(join(gb, 'hooks'), 0o700);
  writeFileSync(join(d, name), '#!/bin/sh\n' + script + '\n');
  chmodSync(join(d, name), mode);
  return join(d, name);
}
const saves = (env: NodeJS.ProcessEnv) => readSaves({ limit: 1000, env }).saves;
async function until<T>(f: () => T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await Bun.sleep(50); }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function holdLock(code: string, env?: NodeJS.ProcessEnv) {
  const holder = Bun.spawn([process.execPath, '-e', `${code}; console.log(l ? 'held' : 'busy'); await new Promise(r => setTimeout(r, 15000)); l?.release();`], { env, stdout: 'pipe', stderr: 'ignore' });
  const { value } = await holder.stdout.getReader().read();
  expect(new TextDecoder().decode(value).trim()).toBe('held');
  return async () => { holder.kill(); await holder.exited; };
}

describe('skill-saved hooks', () => {
  test('a hook gets the save line on stdin with a scrubbed environment, once per save, and its outcome is recorded', async () => {
    const s = sandbox();
    hook(s.gb, '50-capture', 'cat > "$GBRAIN_HOME/line.json"; /usr/bin/env > "$GBRAIN_HOME/env.txt"');
    const dir = skill(s.skills, 'weekly-report');
    const saved = recordSkillSave({ saver: 'manual', event: 'saved', dir, env: s.env });
    const line = JSON.parse(await until(() => existsSync(join(s.home, 'line.json')) && readFileSync(join(s.home, 'line.json'), 'utf8')));
    expect(line).toMatchObject({ id: saved.id, event: 'created', skill: 'weekly-report', tree_sha256: saved.tree_sha256 });
    const keys = (await until(() => { const t = existsSync(join(s.home, 'env.txt')) && readFileSync(join(s.home, 'env.txt'), 'utf8'); return t && t.length ? t : false; })).trim().split('\n').map(l => l.split('=')[0]);
    for (const k of ['PATH', 'HOME', 'GBRAIN_HOME', 'GBRAIN_SKILL_SAVE_CURSOR']) expect(keys).toContain(k);
    expect(keys).not.toContain('GBRAIN_TEST_PARENT_ONLY');
    expect(keys.filter(k => !['PATH', 'HOME', 'GBRAIN_HOME', 'GBRAIN_SKILL_SAVE_CURSOR', 'PWD', 'SHLVL', '_', 'OLDPWD'].includes(k))).toEqual([]);
    const outcome = await until(() => readHookOutcomes(s.env).find(r => 'hook' in r && r.cursor === saved.cursor));
    expect(outcome).toMatchObject({ hook: '50-capture', outcome: 'ok' });
    const again = await runCli(['skills', 'hooks', 'run', saved.cursor, '--json'], { env: s.env, cwd: ROOT });
    expect(JSON.parse(again.stdout)).toMatchObject({ already_run: true, outcomes: [] });
    const listed = JSON.parse((await runCli(['skills', 'hooks', '--json'], { env: s.env, cwd: ROOT })).stdout);
    expect(listed.hooks).toEqual([expect.objectContaining({ name: '50-capture', runs: true, last: expect.objectContaining({ outcome: 'ok', cursor: saved.cursor }) })]);
  });

  test('a busy outcomes file runs no hook and reports busy, not already run, so a later run still runs them', async () => {
    const s = sandbox();
    hook(s.gb, '50-ok', 'exit 0');
    mkdirSync(join(s.gb, 'skill-save-hooks'), { recursive: true, mode: 0o700 });
    const release = await holdLock(`const { acquireNativeLockSync } = await import(${JSON.stringify(join(ROOT, 'src/core/persistence/native-lock.ts'))}); const l = acquireNativeLockSync(${JSON.stringify(join(s.gb, 'skill-save-hooks', 'outcomes.jsonl.lock'))}, { timeoutMs: 5000 })`);
    try {
      expect(await runSaveHooks('v1.0123456789ab.1', '{}', s.env)).toEqual({ already_run: false, busy: true, outcomes: [] });
    } finally { await release(); }
    expect(await runSaveHooks('v1.0123456789ab.1', '{}', s.env)).toMatchObject({ already_run: false, outcomes: [expect.objectContaining({ hook: '50-ok', outcome: 'ok' })] });
  });

  test('a trimmed claim still counts: hooks never run again for a save whose claim left the outcomes file', async () => {
    const s = sandbox();
    for (let i = 1; i <= 450; i++) await runSaveHooks(`v1.0123456789ab.${i}`, '{}', s.env);
    expect(readHookOutcomes(s.env).some(r => r.cursor === 'v1.0123456789ab.1')).toBe(false);
    expect(await runSaveHooks('v1.0123456789ab.1', '{}', s.env)).toEqual({ already_run: true, outcomes: [] });
    expect(await runSaveHooks('v1.0123456789ab.451', '{}', s.env)).toMatchObject({ already_run: false });
  });

  test('hooks run refuses a save that is not finished', async () => {
    const s = sandbox();
    hook(s.gb, '50-ok', 'exit 0');
    const pending = recordSkillSave({ saver: 'skill-creator', event: 'pending', dir: join(s.skills, 'draft'), env: s.env });
    const r = await runCli(['skills', 'hooks', 'run', pending.cursor, '--json'], { env: s.env, cwd: ROOT });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('skill_saves_cursor_invalid');
    expect(readHookOutcomes(s.env)).toEqual([]);
  });

  test('the runner starts a compiled binary as itself, and runs from GBRAIN_HOME so a project bunfig.toml never loads', async () => {
    const entry = process.argv[1]!;
    process.argv[1] = '/$bunfs/root/gbrain';
    try {
      expect(hookRunnerArgv('v1.0123456789ab.1')).toEqual([process.execPath, 'skills', 'hooks', 'run', 'v1.0123456789ab.1']);
    } finally { process.argv[1] = entry; }
    expect(hookRunnerArgv('v1.0123456789ab.1')[1]).toBe(CLI);
    const s = sandbox();
    hook(s.gb, '50-ok', 'exit 0');
    const project = join(s.root, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'preload.ts'), `require('node:fs').writeFileSync(${JSON.stringify(join(s.root, 'preloaded'))}, '1');\n`);
    writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    const dir = skill(s.skills, 'weekly-report');
    const r = Bun.spawnSync([process.execPath, '--config=/dev/null', '-e', `const { recordSkillSave } = await import(${JSON.stringify(join(ROOT, 'src/commands/skill-save-log.ts'))}); console.log(recordSkillSave({ saver: 'manual', event: 'saved', dir: ${JSON.stringify(dir)}, env: process.env }).cursor);`], { cwd: project, env: s.env, stdout: 'pipe', stderr: 'pipe' });
    const cursor = r.stdout.toString().trim();
    expect(cursor, r.stderr.toString()).toMatch(/^v1\./);
    await until(() => readHookOutcomes(s.env).find(o => 'hook' in o && o.cursor === cursor));
    expect(existsSync(join(s.root, 'preloaded'))).toBe(false);
  });

  test('a hook past its limit is killed with its process group, and the save did not wait for it', async () => {
    const s = sandbox();
    const env = { ...s.env, GBRAIN_TEST_SKILL_HOOK_TIMEOUT_MS: '400' };
    hook(s.gb, '10-slow', 'sleep 30 & echo $! > "$GBRAIN_HOME/child.pid"; wait');
    const dir = skill(s.skills, 'weekly-report');
    const t0 = performance.now();
    const saved = recordSkillSave({ saver: 'manual', event: 'saved', dir, env });
    expect(performance.now() - t0).toBeLessThan(1000);
    const outcome = await until(() => readHookOutcomes(env).find(r => 'hook' in r && r.cursor === saved.cursor));
    expect(outcome).toMatchObject({ hook: '10-slow', outcome: 'timeout' });
    const pid = Number(readFileSync(join(s.home, 'child.pid'), 'utf8'));
    await until(() => !alive(pid));
  });

  test('a hook that is group-writable, a symlink, not executable or badly named never runs, nor does any hook in an unsafe folder', async () => {
    const s = sandbox();
    const good = hook(s.gb, '50-good', 'exit 0');
    hook(s.gb, '20-wide', 'exit 0', 0o770);
    hook(s.gb, '30-plain', 'exit 0', 0o600);
    symlinkSync(good, join(s.gb, 'hooks', 'skill-saved.d', '40-link'));
    hook(s.gb, 'bad name', 'exit 0');
    const listing = listSaveHooks(s.env);
    expect(listing.state).toBe('present');
    expect(Object.fromEntries(listing.hooks.map(h => [h.name, h.runs]))).toEqual({ '20-wide': false, '30-plain': false, '40-link': false, '50-good': true, 'bad name': false });
    expect(listing.hooks.find(h => h.name === '20-wide')!.why).toContain('writable by group or others');
    chmodSync(join(s.gb, 'hooks', 'skill-saved.d'), 0o777);
    const unsafe = listSaveHooks(s.env);
    expect(unsafe.state).toBe('unsafe');
    expect(unsafe.hooks).toEqual([]);
    expect(startSaveHooks('v1.000000000000.1', s.env)).toBe(false);
  });

  test('doctor skill_save_hooks warns on an unsafe hook and on a hook whose last run failed', async () => {
    const s = sandbox();
    await withEnv({ GBRAIN_HOME: s.home }, async () => {
      const doctor = async () => (await skillSaveHooksEntry.run({} as never) as Check[])[0]!;
      expect(await doctor()).toMatchObject({ name: 'skill_save_hooks', status: 'ok', readiness_state: 'not_applicable' });
      hook(s.gb, '20-wide', 'exit 0', 0o770);
      hook(s.gb, '30-fails', 'exit 3');
      const dir = skill(s.skills, 'weekly-report');
      const rec = recordSkillSave({ saver: 'manual', event: 'saved', dir, env: s.env });
      await until(() => readHookOutcomes(s.env).find(r => 'hook' in r && r.cursor === rec.cursor));
      const check = await doctor();
      expect(check.status).toBe('warn');
      expect((check.issues as Array<{ type: string; skill: string }>).map(i => [i.type, i.skill])).toEqual([['hook_unsafe', '20-wide'], ['hook_failed', '30-fails']]);
    });
  });

  test('with no hook folder a save starts nothing', () => {
    const s = sandbox();
    expect(listSaveHooks(s.env).state).toBe('absent');
    expect(startSaveHooks('v1.000000000000.1', s.env)).toBe(false);
    expect(existsSync(join(s.gb, 'skill-save-hooks'))).toBe(false);
  });

  test('no MCP or operation module reaches the save log, the hooks or observed capture', () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []);
    const hits = [...walk(join(ROOT, 'src', 'mcp')), ...walk(join(ROOT, 'src', 'core', 'ops'))].filter(f => /skill-save-log|save-hooks|skill-observe/.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});

describe('observed capture', () => {
  const argv = (harness: string) => [process.execPath, CLI, 'skills', 'saves', '--refresh', '--harness', harness, '--limit', '0', '--json'];
  const run = (env: NodeJS.ProcessEnv, harness = 'claude-code'): ObserveResult => {
    const r = Bun.spawnSync(argv(harness), { env, cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return JSON.parse(r.stdout.toString()).refresh;
  };
  const observed = (env: NodeJS.ProcessEnv) => saves(env).filter(r => r.saver === 'observed').map(r => [r.event, r.skill]);

  test('records nothing on the first look, then each created, changed and deleted skill once', () => {
    const s = sandbox();
    skill(s.skills, 'weekly-report');
    const first = run(s.env);
    expect(first.roots[0]).toMatchObject({ status: 'first_seen', skills: 1 });
    expect(first.logged).toEqual([]);
    skill(s.skills, 'meeting-prep');
    writeFileSync(join(s.skills, 'weekly-report', 'notes.md'), 'a helper file\n');
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['created', 'meeting-prep'], ['updated', 'weekly-report']]);
    expect(run(s.env).logged).toEqual([]);
    rmSync(join(s.skills, 'meeting-prep'), { recursive: true });
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['deleted', 'meeting-prep']]);
    expect(run(s.env).logged).toEqual([]);
    expect(observed(s.env)).toEqual([['created', 'meeting-prep'], ['updated', 'weekly-report'], ['deleted', 'meeting-prep']]);
  });

  test('a save gbrain recorded is not observed again, and a folder a save is filling is left alone', () => {
    const s = sandbox();
    const dir = skill(s.skills, 'weekly-report');
    run(s.env);
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: weekly-report\ndescription: changed.\n---\nNew steps.\n');
    recordSkillSave({ saver: 'skill-creator', event: 'saved', dir, env: s.env });
    expect(run(s.env).logged).toEqual([]);
    recordSkillSave({ saver: 'skill-creator', event: 'pending', dir: join(s.skills, 'draft-in-progress'), env: s.env });
    skill(s.skills, 'draft-in-progress', 'half written');
    const r = run(s.env);
    expect(r.logged).toEqual([]);
    expect(r.skipped).toEqual([{ dir: join(s.skills, 'draft-in-progress'), reason: 'a save into this folder is in progress' }]);
    expect(observed(s.env)).toEqual([]);
  });

  test('a change that could not be logged is logged by the next capture', async () => {
    const s = sandbox();
    const dir = skill(s.skills, 'weekly-report');
    run(s.env);
    writeFileSync(join(dir, 'notes.md'), 'a helper file\n');
    const release = await holdLock(`const { lockSkill } = await import(${JSON.stringify(join(ROOT, 'src/core/skills/versions.ts'))}); const l = lockSkill('weekly-report', process.env)`, s.env);
    try {
      expect(run(s.env)).toMatchObject({ status: 'partial', logged: [], skipped: [{ dir, reason: 'skill_busy' }] });
    } finally { await release(); }
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['updated', 'weekly-report']]);
    expect(observed(s.env)).toEqual([['updated', 'weekly-report']]);
  });

  test('a skill put back by hand after gbrain recorded its deletion is logged as created', () => {
    const s = sandbox();
    const dir = skill(s.skills, 'weekly-report');
    run(s.env);
    rmSync(dir, { recursive: true });
    recordSkillSave({ saver: 'skill-creator', event: 'deleted', dir, env: s.env });
    skill(s.skills, 'weekly-report');
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['created', 'weekly-report']]);
  });

  test('a skill gbrain saved and then removed by hand before the next capture is logged as deleted', () => {
    const s = sandbox();
    run(s.env);
    const dir = skill(s.skills, 'weekly-report');
    recordSkillSave({ saver: 'skill-creator', event: 'saved', dir, env: s.env });
    rmSync(dir, { recursive: true });
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['deleted', 'weekly-report']]);
  });

  test('a refresh for one harness keeps the other harness\'s empty folder, so its first skill is logged', () => {
    const s = sandbox();
    const codex = join(s.home, '.agents', 'skills');
    mkdirSync(codex, { recursive: true });
    expect(run(s.env, 'codex').roots).toContainEqual(expect.objectContaining({ status: 'first_seen', skills: 0 }));
    run(s.env);
    skill(codex, 'weekly-report');
    expect(run(s.env, 'codex').logged.map(l => [l.event, l.skill])).toEqual([['created', 'weekly-report']]);
  });

  test('an edit that keeps the size and puts the old mtime back is still logged', () => {
    const s = sandbox();
    const dir = skill(s.skills, 'weekly-report');
    const file = join(dir, 'SKILL.md');
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    run(s.env);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Steps.', 'Stepz.'));
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['updated', 'weekly-report']]);
  });

  test('every configured folder of every harness is observed', () => {
    const s = sandbox();
    const extra = Array.from({ length: 32 }, (_, i) => join(s.root, 'extra', String(i)));
    mkdirSync(s.gb, { recursive: true });
    writeFileSync(join(s.gb, 'config.json'), JSON.stringify({ skills: { resolver: { per_harness: { 'claude-code': { dirs: extra } } } } }));
    const roots = observedRoots(['claude-code', 'codex'], s.env).map(r => r.dir);
    expect(roots).toContain(join(s.home, '.agents', 'skills'));
    expect(roots).toHaveLength(1 + 32 + 2);
  });

  test('a folder that changes while capture waits for its lock is looked at again, not logged from the old scan', async () => {
    const s = sandbox();
    const dir = skill(s.skills, 'weekly-report');
    run(s.env);
    writeFileSync(join(dir, 'notes.md'), 'a helper file\n');
    const stateLock = join(s.gb, 'skill-observe', 'state.json.lock');
    const native = JSON.stringify(join(ROOT, 'src/core/persistence/native-lock.ts'));
    const release = await holdLock(`const { lockSkill } = await import(${JSON.stringify(join(ROOT, 'src/core/skills/versions.ts'))}); const { acquireNativeLockSync } = await import(${native}); const l = lockSkill('weekly-report', process.env); (async () => { for (;;) { const p = acquireNativeLockSync(${JSON.stringify(stateLock)}, { timeoutMs: 0 }); if (!p) break; p.release(); await new Promise(r => setTimeout(r, 20)); } await new Promise(r => setTimeout(r, 300)); require('node:fs').rmSync(${JSON.stringify(dir)}, { recursive: true }); l.release(); })()`, s.env);
    try {
      const child = Bun.spawn(argv('claude-code'), { env: s.env, cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
      expect(await child.exited).toBe(0);
      const first = JSON.parse(await new Response(child.stdout).text()).refresh as ObserveResult;
      expect(first.logged).toEqual([]);
      expect(first.skipped).toEqual([{ dir, reason: 'the folder changed during capture' }]);
    } finally { await release(); }
    expect(run(s.env).logged.map(l => [l.event, l.skill])).toEqual([['deleted', 'weekly-report']]);
  });

  test('a symlinked skill folder is not observed', () => {
    const s = sandbox();
    run(s.env);
    const elsewhere = skill(join(s.root, 'plugin-cache'), 'from-plugin');
    symlinkSync(elsewhere, join(s.skills, 'from-plugin'));
    expect(run(s.env).logged).toEqual([]);
  });

  test('a second capture while one runs returns busy and logs nothing', async () => {
    const s = sandbox();
    run(s.env);
    skill(s.skills, 'weekly-report');
    const lock = join(s.gb, 'skill-observe', 'state.json.lock');
    const holder = Bun.spawn([process.execPath, '-e', `const { acquireNativeLockSync } = await import(${JSON.stringify(join(ROOT, 'src/core/persistence/native-lock.ts'))}); const l = acquireNativeLockSync(${JSON.stringify(lock)}, { timeoutMs: 5000 }); console.log(l ? 'held' : 'busy'); await new Promise(r => setTimeout(r, 8000)); l?.release();`], { stdout: 'pipe', stderr: 'ignore' });
    try {
      const { value } = await holder.stdout.getReader().read();
      expect(new TextDecoder().decode(value).trim()).toBe('held');
      expect(run(s.env)).toMatchObject({ status: 'busy', logged: [] });
    } finally { holder.kill(); }
  });

  test('the Claude Code SessionStart hook starts a capture that records a hand-made skill', async () => {
    const s = sandbox();
    const bin = join(s.root, 'gbrain');
    writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
    chmodSync(bin, 0o755);
    const env: Record<string, string> = { ...s.env, PATH: '/usr/bin:/bin', GBRAIN_SKIP_STARTUP_HOOKS: '1', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' };
    for (const k of Object.keys(env)) if (env[k] === '') delete env[k];
    skill(s.skills, 'weekly-report');
    const setup = await runCli(['setup', 'claude-code', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', bin], { env, cwd: s.root });
    expect(setup.exitCode, setup.stderr + setup.stdout).toBe(0);
    const doc = JSON.parse(readFileSync(join(s.home, '.claude', 'settings.json'), 'utf8'));
    const start = (doc.hooks.SessionStart as any[]).flatMap(g => g.hooks).map(h => h.command as string).find(c => c.includes('GBRAIN_HOOK_LANE=skill-resolver'))!;
    const fire = async () => {
      const p = Bun.spawn(['sh', '-c', start], { env, cwd: s.root, stdin: new TextEncoder().encode(JSON.stringify({ source: 'startup', session_id: 's1', hook_event_name: 'SessionStart', cwd: s.root })), stdout: 'pipe', stderr: 'pipe' });
      expect(await p.exited).toBe(0);
    };
    await fire();
    const state = join(s.gb, 'skill-observe', 'state.json');
    await until(() => existsSync(state));
    skill(s.skills, 'hand-made');
    unlinkSync(join(s.gb, 'skill-index', 'logs', 'spawn-observe-claude-code.stamp'));
    await fire();
    await until(() => observed(env).length > 0);
    expect(observed(env)).toEqual([['created', 'hand-made']]);
  });

  test('observed capture caps concurrent detached hook runners per capture while delivering every save', async () => {
    const s = sandbox();
    run(s.env); // seed baseline
    const logFile = join(s.home, 'runner-pids.log');
    hook(s.gb, '50-track', 'printf "%s %s\n" "$PPID" "$GBRAIN_SKILL_SAVE_CURSOR" >> ' + JSON.stringify(logFile));
    for (let i = 1; i <= 12; i++) skill(s.skills, 'batch-skill-' + String(i).padStart(2, '0'));
    const res = run(s.env);
    expect(res.logged).toHaveLength(12);
    const lines = await until(() => {
      if (!existsSync(logFile)) return false;
      const rows = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
      return rows.length >= 12 ? rows : false;
    }, 60_000);
    const seenCursors = new Set(lines.map(l => l.split(' ')[1]));
    const runnerPids = new Set(lines.map(l => l.split(' ')[0]));
    expect(seenCursors.size).toBe(12);
    for (const entry of res.logged) expect(seenCursors.has(entry.cursor)).toBe(true);
    expect(runnerPids.size).toBeLessThanOrEqual(4);
    const okCount = await until(() => {
      const outcomes = readHookOutcomes(s.env).filter((o): o is Extract<typeof o, { hook: string }> => 'hook' in o && o.hook === '50-track');
      const ok = outcomes.filter(o => o.outcome === 'ok').length;
      return ok >= 12 ? ok : false;
    }, 60_000);
    expect(okCount).toBeGreaterThanOrEqual(12);
  });

  test('out-of-order save-id burst across outcome trim preserves contiguous horizon within active window AND bounds stale gaps past 2100 saves', async () => {
    const s = sandbox();
    const outFile = join(s.home, 'horizon-hits.log');
    hook(s.gb, '50-horizon', 'printf "%s\n" "$GBRAIN_SKILL_SAVE_CURSOR" >> ' + JSON.stringify(outFile));
    const hookState = join(s.gb, 'skill-save-hooks');
    mkdirSync(hookState, { recursive: true });
    const gen = 'deadbeef0001';
    const cur = (id: number) => `v1.${gen}.${id}`;
    const makeSaveLine = (id: number) => JSON.stringify({
      v: 1,
      at: '2026-12-01T00:00:00.000Z',
      saver: 'gbrain-observe',
      event: 'saved',
      skill: `s-${id}`,
      dir: join(s.skills, `s-${id}`),
      cursor: cur(id),
    });

    // Part A: Active out-of-order gap within MAX_OUT_OF_ORDER_GAP=128 (gap at 420 while dropped reaches 460 -> 40 < 128)
    const priorActive: string[] = [];
    for (let id = 1; id <= 660; id++) {
      if (id === 420) continue;
      priorActive.push(JSON.stringify({ at: '2026-12-01T00:00:00.000Z', cursor: cur(id), claimed: true }));
    }
    writeFileSync(join(hookState, 'outcomes.jsonl'), priorActive.join('\n') + '\n');
    const rHigh = await runSaveHooks(cur(661), makeSaveLine(661), s.env);
    expect(rHigh.already_run).toBe(false);
    const afterTrimA = readHookOutcomes(s.env);
    const horizonA = afterTrimA.find((o): o is Extract<typeof o, { horizon: true }> => 'horizon' in o && o.horizon === true);
    expect(horizonA?.cursor).toBe(cur(419));
    expect(afterTrimA.length).toBeLessThan(400);
    // Save 420 (active gap above 419) MUST still run; save 1 (<= 419) MUST NOT replay!
    const rGap = await runSaveHooks(cur(420), makeSaveLine(420), s.env);
    expect(rGap.already_run).toBe(false);
    const rOld = await runSaveHooks(cur(1), makeSaveLine(1), s.env);
    expect(rOld.already_run).toBe(true);
    expect(readFileSync(outFile, 'utf8').trim().split('\n').filter(Boolean)).toEqual([cur(661), cur(420)]);

    // Part B (p2/red-team#4): Stale/abandoned save at ordinal 1 followed by 2100+ saves advances lowWater past stale gap,
    // keeps outcomes.jsonl strictly bounded below OUTCOMES_TRIM_AT (400), and NEVER replays claimed saves (2, 100, 1500)!
    const priorStale: string[] = [];
    for (let id = 2; id <= 2105; id++) {
      priorStale.push(JSON.stringify({ at: '2026-12-01T00:00:00.000Z', cursor: cur(id), claimed: true }));
    }
    writeFileSync(join(hookState, 'outcomes.jsonl'), priorStale.join('\n') + '\n');
    const rStaleHigh = await runSaveHooks(cur(2106), makeSaveLine(2106), s.env);
    expect(rStaleHigh.already_run).toBe(false);
    const afterTrimB = readHookOutcomes(s.env);
    expect(afterTrimB.length).toBeLessThan(400);
    for (const replayId of [2, 100, 1500, 2105]) {
      expect((await runSaveHooks(cur(replayId), makeSaveLine(replayId), s.env)).already_run).toBe(true);
    }
  });

  test('hooks run --batch executes every cursor in order, unlinks the batch file, and rejects missing files', async () => {
    const s = sandbox();
    const outFile = join(s.home, 'batch-hits.log');
    const d1 = skill(s.skills, 'batch-one');
    const d2 = skill(s.skills, 'batch-two');
    const c1 = recordSkillSave({ saver: 'gbrain-activate', event: 'saved', dir: d1, extra: { skill: 'batch-one' }, env: s.env })!.cursor;
    const c2 = recordSkillSave({ saver: 'gbrain-activate', event: 'saved', dir: d2, extra: { skill: 'batch-two' }, env: s.env })!.cursor;
    hook(s.gb, '50-batch', 'printf "%s\n" "$GBRAIN_SKILL_SAVE_CURSOR" >> ' + JSON.stringify(outFile));
    const batchName = 'batch-112233445566aabb.json';
    const hookState = join(s.gb, 'skill-save-hooks');
    mkdirSync(hookState, { recursive: true, mode: 0o700 });
    const batchPath = join(hookState, batchName);
    writeFileSync(batchPath, JSON.stringify([c1, c2]), { mode: 0o600 });
    expect(readHookBatchFile(batchName, s.env)).toEqual([c1, c2]);

    const res = await runCli(['skills', 'hooks', 'run', '--batch', batchName, '--json'], { env: s.env, cwd: s.root });
    expect(res.exitCode, res.stderr + res.stdout).toBe(0);
    expect(existsSync(batchPath)).toBe(false);
    expect(readFileSync(outFile, 'utf8').trim().split('\n')).toEqual([c1, c2]);

    // Missing batch file exits non-zero cleanly
    const missing = await runCli(['skills', 'hooks', 'run', '--batch', batchName, '--json'], { env: s.env, cwd: s.root });
    expect(missing.exitCode).not.toBe(0);
    removeHookBatchFile(batchName, s.env); // no-op when already gone
  });

  test('Pass 3 regression: active batch file prevents outcome-trim horizon from advancing past lagging batch cursors', async () => {
    const s = sandbox();
    const outFile = join(s.home, 'lagging-batch.log');
    hook(s.gb, '50-lag', 'printf "%s\n" "$GBRAIN_SKILL_SAVE_CURSOR" >> ' + JSON.stringify(outFile));
    const hookState = join(s.gb, 'skill-save-hooks');
    mkdirSync(hookState, { recursive: true, mode: 0o700 });
    const gen = 'cafebabe0002';
    const cur = (id: number) => `v1.${gen}.${id}`;
    const makeSaveLine = (id: number) => JSON.stringify({
      v: 1,
      at: '2026-12-01T00:00:00.000Z',
      saver: 'gbrain-observe',
      event: 'saved',
      skill: `lag-${id}`,
      dir: join(s.skills, `lag-${id}`),
      cursor: cur(id),
    });

    // Lagging batch runner still holds cursor 5 while 600 later cursors (6..605) finish and trigger trim!
    const batchName = 'batch-aabbccdd00112233.json';
    writeFileSync(join(hookState, batchName), JSON.stringify([cur(5), cur(9)]), { mode: 0o600 });
    const prior: string[] = [];
    for (let id = 1; id <= 605; id++) {
      if (id === 5 || id === 9) continue;
      prior.push(JSON.stringify({ at: '2026-12-01T00:00:00.000Z', cursor: cur(id), claimed: true }));
    }
    writeFileSync(join(hookState, 'outcomes.jsonl'), prior.join('\n') + '\n');

    // Trigger trim at 606 -> horizon MUST stay <= 4 (activeMin - 1) so lagging cursor 5 is NOT dropped!
    const rHigh = await runSaveHooks(cur(606), makeSaveLine(606), s.env);
    expect(rHigh.already_run).toBe(false);
    const afterTrim = readHookOutcomes(s.env);
    const horizon = afterTrim.find((o): o is Extract<typeof o, { horizon: true }> => 'horizon' in o && o.horizon === true);
    expect(horizon?.cursor).toBe(cur(4));

    const rLag5 = await runSaveHooks(cur(5), makeSaveLine(5), s.env);
    expect(rLag5.already_run).toBe(false);
    const rLag9 = await runSaveHooks(cur(9), makeSaveLine(9), s.env);
    expect(rLag9.already_run).toBe(false);
    // Already-claimed cursor 1 (<= 4) still dedupes!
    expect((await runSaveHooks(cur(1), makeSaveLine(1), s.env)).already_run).toBe(true);
    removeHookBatchFile(batchName, s.env);
  });
});
