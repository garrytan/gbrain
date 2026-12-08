/**
 * Skill loop v2, retire and candidates, plus three review follow-ups.
 *
 * 1. Protects: retire keeps the live skill as a version before removing it,
 *    undo puts it back byte for byte; retire refuses a folder holding files a
 *    version leaves out; candidates offers retiring a skill skill loading has
 *    not surfaced for 30 days, says when it cannot tell, and never offers a
 *    dismissed one again; the undo history refuses a row whose id no longer
 *    matches its files; an evolve draft from before execute bits joined the
 *    version id still activates; diff names the execute bits of added files.
 * 2. Fails when: retire loses a file, removes a skill it could not keep, or
 *    an idle offer appears without enough history.
 * 3. Every run uses a scratch GBRAIN_HOME with no brain (repo-less, keyless)
 *    and a scratch HOME so no real harness folder is read.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { routeCommand } from '../src/cli/command-route.ts';
import { inventoryHash } from '../src/core/skills/check.ts';
import { listCandidates } from '../src/core/skills/candidates.ts';
import { dormancyRecorder } from '@gskills/core/dormancy';
import { noteSurfaced, readSurfaced } from '../src/core/skills/surfaced.ts';
import { versionsRoot } from '../src/core/skills/versions.ts';
import { readSaves } from '../src/commands/skill-save-log.ts';

const ROOT = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'skretire-')); dirs.push(d); return d; };

function sandbox() {
  const root = tmp();
  const env = { ...process.env, GBRAIN_HOME: join(root, 'gh'), HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'home', '.claude'), CLAUDECODE: '', CLAUDE_CODE_ENTRYPOINT: '', CODEX_HOME: '', CODEX_SANDBOX: '', CODEX_CI: '' };
  mkdirSync(env.GBRAIN_HOME, { recursive: true });
  mkdirSync(join(env.HOME, '.claude', 'skills'), { recursive: true });
  return { root, env, userSkills: join(env.HOME, '.claude', 'skills'), home: join(env.GBRAIN_HOME, '.gbrain') };
}
function cli(env: NodeJS.ProcessEnv, args: string[], cwd = ROOT) {
  const r = Bun.spawnSync([process.execPath, join(ROOT, 'src/cli.ts'), ...args], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const j = (r: { out: string; err: string }) => JSON.parse(r.out || r.err);
function skill(dir: string, name: string, body = 'Make the list.') {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'SKILL.md'), ['---', 'name: ' + name, 'description: "Make a packing list for a trip"', 'triggers:', '  - "packing list"', '---', '', '# ' + name, '', body, ''].join('\n'));
  writeFileSync(join(dir, name, '.gbrain-examples.json'), JSON.stringify({ examples: ['what should I pack for the beach', 'bring list for a ski week', 'pack for a work trip'] }));
  return join(dir, name);
}
/** A live skill with a script, activated through gbrain so it has a kept version. */
function liveWithScript(root: string, env: NodeJS.ProcessEnv, skillsDir: string, mode = 0o755) {
  const draft = skill(join(root, 'drafts'), 'pack-list');
  mkdirSync(join(draft, 'scripts'));
  writeFileSync(join(draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
  chmodSync(join(draft, 'scripts', 'list.sh'), mode);
  const r = cli(env, ['skills', 'activate', draft, '--skills-dir', skillsDir, '--json'], root);
  expect(r.code).toBe(0);
  return join(skillsDir, 'pack-list');
}
const ringIndex = (env: NodeJS.ProcessEnv, name: string) => join(versionsRoot(env), name, 'index.jsonl');
const DAY = 86_400_000;

describe('routing', () => {
  test('retire and candidates go to the skill loop and no longer refuse as planned', () => {
    expect(routeCommand('skills', ['retire']).command).toBe('skills-loop');
    expect(routeCommand('skills', ['candidates']).command).toBe('skills-loop');
    const { env } = sandbox();
    expect(j(cli(env, ['skills', 'retire', 'nope', '--skills-dir', join(env.HOME!, '.claude', 'skills'), '--json'])).code).toBe('skill_version_not_found');
  });
});

describe('retire', () => {
  test('keeps the live skill as a version, removes the folder, logs the deletion, and undo puts it back with its permissions', () => {
    const { root, env } = sandbox();
    mkdirSync(join(root, 'real-skills'));
    const linked = join(root, 'linked-skills');
    symlinkSync(join(root, 'real-skills'), linked);
    const live = liveWithScript(root, env, linked);
    const before = readFileSync(join(live, 'SKILL.md'), 'utf8');
    const r = cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', linked, '--json'], root);
    expect(r.code).toBe(0);
    const doc = j(r);
    expect(doc.recorded).toBe(true);
    expect(existsSync(live)).toBe(false);
    expect(readdirSync(join(root, 'real-skills'))).toEqual([]);
    const saves = readSaves({ env }).saves;
    expect(saves.at(-1)).toMatchObject({ event: 'deleted', saver: 'gbrain-retire', skill: 'pack-list', skill_md_sha256: null });
    const versions = j(cli(env, ['skills', 'versions', 'pack-list', '--skills-dir', linked, '--json'], root));
    expect(versions.live_version).toBeNull();
    expect(versions.versions[0]).toMatchObject({ event: 'retired', version: doc.retired, live: false });
    const undo = cli(env, ['skills', 'undo', 'pack-list', '--skills-dir', linked, '--json'], root);
    expect(undo.code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toBe(before);
    expect(statSync(join(live, 'scripts', 'list.sh')).mode & 0o777).toBe(0o755);
    expect(readSaves({ env }).saves.at(-1)!.event).toBe('restored');
  });

  test('a skill saved again after it was retired logs as created, not updated', () => {
    const { root, env, userSkills } = sandbox();
    const live = liveWithScript(root, env, userSkills);
    expect(cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--json'], root).code).toBe(0);
    rmSync(join(root, 'drafts'), { recursive: true, force: true });
    const again = cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'pack-list', 'Second life.'), '--skills-dir', userSkills, '--json'], root);
    expect(again.code).toBe(0);
    expect(existsSync(live)).toBe(true);
    expect(readSaves({ env }).saves.at(-1)!.event).toBe('created');
  });

  test('refuses a folder holding files a version leaves out (skillopt/ history, dot files), and changes nothing', () => {
    for (const extra of ['skillopt/opt-memory.jsonl', '.notes']) {
      const { root, env, userSkills } = sandbox();
      const live = liveWithScript(root, env, userSkills);
      mkdirSync(join(live, extra, '..'), { recursive: true });
      writeFileSync(join(live, extra), '{"schema_version":1}\n');
      const lines = readFileSync(ringIndex(env, 'pack-list'), 'utf8');
      const r = j(cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--json'], root));
      expect(r.code).toBe('skill_activate_conflict');
      expect(r.message).toContain(extra);
      expect(readFileSync(join(live, extra), 'utf8')).toContain('schema_version');
      expect(existsSync(join(live, 'SKILL.md'))).toBe(true);
      expect(readFileSync(ringIndex(env, 'pack-list'), 'utf8')).toBe(lines);
    }
  });

  test('refuses when the kept copy of a file is damaged, so the live skill is never removed without a good copy', () => {
    const { root, env, userSkills } = sandbox();
    const live = liveWithScript(root, env, userSkills);
    const blobs = join(versionsRoot(env), 'pack-list', 'blobs');
    for (const b of readdirSync(blobs)) writeFileSync(join(blobs, b), 'damaged');
    expect(j(cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--json'], root)).code).toBe('skill_version_not_found');
    expect(existsSync(join(live, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(live, 'scripts', 'list.sh'))).toBe(true);
  });

  test('refuses a folder undo could not recreate as it was: one narrower than undo makes it, or an empty one', () => {
    const { root, env, userSkills } = sandbox();
    const live = liveWithScript(root, env, userSkills);
    chmodSync(join(live, 'scripts'), 0o700);
    const narrow = j(cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--json'], root));
    expect(narrow.code).toBe('skill_activate_conflict');
    expect(narrow.message).toContain('scripts/ (permissions 700');
    chmodSync(join(live, 'scripts'), 0o755);
    mkdirSync(join(live, 'notes'));
    const empty = j(cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--json'], root));
    expect(empty.message).toContain('notes/ (an empty folder)');
    expect(existsSync(join(live, 'SKILL.md'))).toBe(true);
  });

  test('refuses a live skill folder that is a symlink, leaving it and where it points alone', () => {
    const { root, env, userSkills } = sandbox();
    const elsewhere = skill(join(root, 'installed'), 'pack-list');
    symlinkSync(elsewhere, join(userSkills, 'pack-list'));
    expect(j(cli(env, ['skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--json'], root)).code).toBe('skill_activate_conflict');
    expect(existsSync(join(elsewhere, 'SKILL.md'))).toBe(true);
  });
});

describe('candidates', () => {
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 10);
  /** A surfaced record whose claude-code lane started sinceDays ago and last wrote lastDays ago, with skill marks. */
  const surfacedSince = (home: string, sinceDays: number, skills: Record<string, number> = {}, lastDays = 0, harness = 'claude-code') => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'skill-surfaced.json'), JSON.stringify({ skill_surfaced: 1, since: day(sinceDays), harnesses: { [harness]: { since: day(sinceDays), last: day(lastDays) } }, skills: Object.fromEntries(Object.entries(skills).map(([k, v]) => [k, { last: day(v), days: 1 }])) }));
  };
  const laneOn = (home: string, resolver: Record<string, unknown> = {}, dirs: string[] = [], harnesses = ['claude-code']) => { mkdirSync(home, { recursive: true }); writeFileSync(join(home, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses, ...(dirs.length ? { per_harness: { 'claude-code': { dirs } } } : {}), ...resolver } } })); };
  const old = (dir: string, daysAgo: number) => { const t = new Date(Date.now() - daysAgo * DAY); utimesSync(join(dir, 'SKILL.md'), t, t); };
  const retireKind = (r: ReturnType<typeof listCandidates>) => r.kinds.find(k => k.kind === 'retire')!;

  test('says why retire cannot be checked (no harness, skill loading off, no record, a record from another harness) and offers nothing', () => {
    const { env, userSkills, home } = sandbox();
    old(skill(userSkills, 'pack-list'), 90);
    expect(retireKind(listCandidates(userSkills, env))).toMatchObject({ status: 'unavailable', reason: 'harness_unknown' });
    surfacedSince(home, 60, {}, 0, 'codex');
    expect(retireKind(listCandidates(userSkills, env, new Date(), 'claude-code'))).toMatchObject({ status: 'unavailable', reason: 'skill_loading_off', fix: { argv: ['gbrain', 'setup', 'claude-code', '--skill-loading', 'resolve'] } });
    laneOn(home, {}, [userSkills]);
    const r = listCandidates(userSkills, env, new Date(), 'claude-code');
    expect(r.status).toBe('unavailable');
    expect(retireKind(r)).toMatchObject({ status: 'unavailable', reason: 'no_surfaced_record' });
    expect(r.candidates).toEqual([]);
  });

  test('with under 30 days of record, or a record the lane stopped writing, it is partial and offers nothing', () => {
    const { env, userSkills, home } = sandbox();
    old(skill(userSkills, 'pack-list'), 90);
    laneOn(home, {}, [userSkills]);
    surfacedSince(home, 10);
    expect(retireKind(listCandidates(userSkills, env, new Date(), 'claude-code'))).toMatchObject({ status: 'partial', reason: 'window_not_covered' });
    surfacedSince(home, 60, {}, 20);
    const r = listCandidates(userSkills, env, new Date(), 'claude-code');
    expect(retireKind(r)).toMatchObject({ status: 'partial', reason: 'record_stale' });
    expect(r.candidates).toEqual([]);
  });

  test('offers a skill not surfaced for 30 days, not one surfaced or changed recently, and never a dismissed one again', () => {
    const { root, env, userSkills, home } = sandbox();
    old(skill(userSkills, 'pack-list'), 90);
    old(skill(userSkills, 'meeting-prep'), 90);
    skill(userSkills, 'fresh-one');
    const elsewhere = skill(join(root, 'installed'), 'linked-one');
    old(elsewhere, 90);
    symlinkSync(elsewhere, join(userSkills, 'linked-one'));
    laneOn(home);
    surfacedSince(home, 60, { 'meeting-prep': 2 });
    const r = j(cli(env, ['skills', 'candidates', '--skills-dir', userSkills, '--harness', 'claude-code', '--json'], root));
    expect(r.status).toBe('partial');
    expect(r.kinds.filter((k: { status: string }) => k.status === 'not_checked').map((k: { kind: string }) => k.kind)).toEqual(['repeat_task', 'repasted_context', 'correction', 'cue', 'evolve']);
    expect(r.candidates.map((c: { kind: string; skill: string }) => [c.kind, c.skill])).toEqual([['retire', 'pack-list']]);
    const c = r.candidates[0];
    expect(c.command).toEqual(['gbrain', 'skills', 'retire', 'pack-list', '--skills-dir', userSkills, '--harness', 'claude-code']);
    expect(c.id).toMatch(/^[0-9a-f]{16}$/);
    expect(cli(env, ['skills', 'candidates', '--dismiss', c.id, '--skills-dir', userSkills, '--json'], root).code).toBe(0);
    const after = j(cli(env, ['skills', 'candidates', '--skills-dir', userSkills, '--harness', 'claude-code', '--json'], root));
    expect(after.candidates).toEqual([]);
    expect(after.dismissed).toBe(1);
    expect(cli(env, ['skills', 'candidates', '--dismiss', 'not-an-id', '--skills-dir', userSkills, '--json'], root).code).toBe(2);
  });

  test('a folder skill loading does not watch reads unavailable and offers nothing', () => {
    const { root, env, home } = sandbox();
    const elsewhere = join(root, 'project', '.claude', 'skills');
    old(skill(elsewhere, 'pack-list'), 90);
    laneOn(home);
    surfacedSince(home, 60);
    const r = listCandidates(elsewhere, env, new Date(), 'claude-code');
    expect(retireKind(r)).toMatchObject({ status: 'unavailable', reason: 'folder_not_watched' });
    expect(r.candidates).toEqual([]);
  });

  test('the printed retire command is quoted so a skills path with spaces or shell characters pastes safely', () => {
    const { root, env, home } = sandbox();
    const spaced = join(root, 'my skills $(x)');
    old(skill(spaced, 'pack-list'), 90);
    laneOn(home, {}, [spaced]);
    surfacedSince(home, 60);
    const out = cli(env, ['skills', 'candidates', '--skills-dir', spaced, '--harness', 'claude-code'], root).out;
    expect(out).toContain("--skills-dir '" + spaced + "' --harness claude-code");
  });

  test('a skill surfaced under its frontmatter name is not idle, and pinned or hand-only skills are never offered', () => {
    const { env, userSkills, home } = sandbox();
    const write = (folder: string, extra: string[]) => { mkdirSync(join(userSkills, folder), { recursive: true }); writeFileSync(join(userSkills, folder, 'SKILL.md'), ['---', ...extra, 'description: "Something useful"', '---', '', 'Body.', ''].join('\n')); old(join(userSkills, folder), 90); };
    write('pack-list', ['name: packing_list']);
    write('deploy-widget', ['name: deploy-widget']);
    write('slash-only', ['name: slash-only', 'disable-model-invocation: true']);
    write('briefing', ['name: briefing']);
    write('idle-one', ['name: idle-one']);
    surfacedSince(home, 60, { packing_list: 1 });
    laneOn(home, { pinned: ['deploy-widget'], pins: { 'claude-code-user': [{ name: 'briefing' }] } }, [userSkills]);
    const r = listCandidates(userSkills, env, new Date(), 'claude-code');
    expect(r.candidates.map(c => c.skill)).toEqual(['idle-one']);
    expect(r.unobservable).toBe(3);
  });

  test('two lanes marking different skills at once both land, and each harness keeps its own window', async () => {
    const { home } = sandbox();
    mkdirSync(home, { recursive: true });
    await noteSurfaced(home, ['seed'], 'claude-code', new Date('2026-11-01T10:00:00Z'));
    expect(await Promise.all([noteSurfaced(home, ['a'], 'claude-code', new Date('2026-11-02T10:00:00Z')), noteSurfaced(home, ['b'], 'codex', new Date('2026-11-02T10:00:00Z'))])).toEqual([true, true]);
    const rec = readSurfaced(home)!;
    expect(Object.keys(rec.skills).sort()).toEqual(['a', 'b', 'seed']);
    expect(rec.harnesses).toEqual({ 'claude-code': { since: '2026-11-01', last: '2026-11-02' }, codex: { since: '2026-11-02', last: '2026-11-02' } });
  });

  test('the surfaced record marks each skill once a day and counts the days', async () => {
    const { home } = sandbox();
    mkdirSync(home, { recursive: true });
    const d1 = new Date('2026-11-01T10:00:00Z');
    expect(await noteSurfaced(home, ['pack-list', 'meeting-prep'], 'claude-code', d1)).toBe(true);
    expect(await noteSurfaced(home, ['pack-list'], 'claude-code', new Date('2026-11-01T20:00:00Z'))).toBe(false);
    expect(await noteSurfaced(home, ['pack-list'], 'claude-code', new Date('2026-11-03T08:00:00Z'))).toBe(true);
    expect(readSurfaced(home)!.skills).toEqual({ 'pack-list': { last: '2026-11-03', days: 2 }, 'meeting-prep': { last: '2026-11-01', days: 1 } });
    writeFileSync(join(home, 'skill-surfaced.json'), 'not json');
    expect(readSurfaced(home)).toBeNull();
    expect(await noteSurfaced(home, ['pack-list'], 'claude-code', new Date('2026-11-04T08:00:00Z'))).toBe(true);
    expect(readSurfaced(home)!.since).toBe('2026-11-04');
  });
});

describe('review follow-ups', () => {
  test('a history row whose stored id no longer matches its file list (a file dropped by hand) is not offered for undo', () => {
    const { root, env, userSkills } = sandbox();
    const live = liveWithScript(root, env, userSkills);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', '--skills-dir', userSkills, '--json'], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('Make the list.', 'Make a better list.'));
    expect(cli(env, ['skills', 'activate', 'pack-list', '--skills-dir', userSkills, '--json'], root).code).toBe(0);
    const rows = readFileSync(ringIndex(env, 'pack-list'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    rows[0].files = rows[0].files.filter((f: { path: string }) => f.path === 'SKILL.md');
    rows[1].files = rows[1].files.filter((f: { path: string }) => f.path === 'SKILL.md');
    writeFileSync(ringIndex(env, 'pack-list'), rows.map(r => JSON.stringify(r) + '\n').join(''));
    expect(j(cli(env, ['skills', 'versions', 'pack-list', '--skills-dir', userSkills, '--json'], root)).versions).toHaveLength(1);
    expect(j(cli(env, ['skills', 'undo', 'pack-list', '--skills-dir', userSkills, '--json'], root)).code).toBe('skill_version_not_found');
    expect(existsSync(join(live, 'scripts', 'list.sh'))).toBe(true);
  });

  test('an evolve draft made before execute bits joined the version id still activates for a skill with a script', () => {
    const { root, env, userSkills } = sandbox();
    const live = liveWithScript(root, env, userSkills);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', '--skills-dir', userSkills, '--json'], root));
    const rows = readFileSync(ringIndex(env, 'pack-list'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    for (const r of rows) r.inventory_sha256 = inventoryHash(r.files);
    writeFileSync(ringIndex(env, 'pack-list'), rows.map(r => JSON.stringify(r) + '\n').join(''));
    writeFileSync(join(ev.draft, '.gbrain-evolve-base'), rows.at(-1).inventory_sha256 + '\n');
    expect(rows.at(-1).inventory_sha256).not.toBe(ev.base_version);
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('Make the list.', 'Make a better list.'));
    const r = cli(env, ['skills', 'activate', 'pack-list', '--skills-dir', userSkills, '--json'], root);
    expect(r.code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('better');
    expect(statSync(join(live, 'scripts', 'list.sh')).mode & 0o777).toBe(0o755);
    expect(cli(env, ['skills', 'undo', 'pack-list', '--skills-dir', userSkills, '--json'], root).code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).not.toContain('better');
  });

  test('diff names the execute bits of a script the draft adds or removes', () => {
    const { root, env, userSkills } = sandbox();
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'pack-list'), '--skills-dir', userSkills, '--json'], root);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', '--skills-dir', userSkills, '--json'], root));
    mkdirSync(join(ev.draft, 'scripts'));
    writeFileSync(join(ev.draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
    writeFileSync(join(ev.draft, 'scripts', 'notes.txt'), 'plain\n');
    chmodSync(join(ev.draft, 'scripts', 'list.sh'), 0o755);
    chmodSync(join(ev.draft, 'scripts', 'notes.txt'), 0o644);
    const d = j(cli(env, ['skills', 'diff', 'pack-list', '--skills-dir', userSkills, '--json'], root));
    const byPath = Object.fromEntries(d.files.map((f: { path: string }) => [f.path, f]));
    expect(byPath['scripts/list.sh']).toMatchObject({ status: 'added', executable: true });
    expect(byPath['scripts/list.sh'].diff).toContain('mode scripts/list.sh: execute bits 0 -> 111');
    expect(byPath['scripts/notes.txt'].executable).toBeUndefined();
    expect(cli(env, ['skills', 'diff', 'pack-list', '--skills-dir', userSkills], root).out).toContain('execute bits 0 -> 111');
  });

  test('candidates reads skill-activated.json dormancy sidecar alongside skill-surfaced.json (Decision E1)', async () => {
    const { env, userSkills, home } = sandbox();
    const deployDir = skill(userSkills, 'deploy-prod');
    const dormantDir = skill(userSkills, 'dormant-old');
    const startDate = new Date('2026-01-01T12:00:00Z');
    const nowDate = new Date('2026-03-01T12:00:00Z');
    utimesSync(join(deployDir, 'SKILL.md'), startDate, startDate);
    utimesSync(join(dormantDir, 'SKILL.md'), startDate, startDate);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'], per_harness: { 'claude-code': { dirs: [userSkills] } } } } }));
    // Harness surfacing history spans >30 days via skill-surfaced.json; deploy-prod was last surfaced 60d ago
    await noteSurfaced(home, ['other-skill', 'deploy-prod'], 'claude-code', startDate);
    await noteSurfaced(home, ['other-skill'], 'claude-code', nowDate);
    // deploy-prod was NOT surfaced recently, but WAS activated via skill-activated.json yesterday
    await dormancyRecorder.noteActivated(home, 'deploy-prod', 'openclaw', new Date('2026-02-28T12:00:00Z'));

    const res = listCandidates(userSkills, env, nowDate, 'claude-code');
    const retireNames = res.candidates.filter(c => c.kind === 'retire').map(c => c.skill);
    expect(retireNames).toContain('dormant-old');
    expect(retireNames).not.toContain('deploy-prod');
    // readSurfaced still preserves last_surfaced independently of skill-activated.json
    const surfaced = readSurfaced(home);
    expect(surfaced?.skills['deploy-prod']?.last).toBe('2026-01-01');

    // Invalid calendar date (e.g. 2026-99-99 -> NaN) must fail closed instead of treating recently edited/surfaced skills as dormant
    writeFileSync(join(home, 'skill-activated.json'), JSON.stringify({
      skill_activated: 1,
      since: '2026-01-01',
      harnesses: { 'claude-code': { since: '2026-01-01', last: '2026-03-01', observable: true } },
      skills: { 'deploy-prod': { last: '2026-99-99', days: 1 } },
    }));
    const badDate = listCandidates(userSkills, env, nowDate, 'claude-code');
    expect(badDate.candidates).toEqual([]);
    expect(badDate.kinds.find(k => k.kind === 'retire')).toMatchObject({ status: 'unavailable', reason: 'activation_record_unreadable' });

    // Corrupt/unreadable skill-activated.json must fail closed (withhold retire offers instead of treating active skills as dormant)
    writeFileSync(join(home, 'skill-activated.json'), '{broken-json');
    const corrupt = listCandidates(userSkills, env, nowDate, 'claude-code');
    expect(corrupt.candidates).toEqual([]);
    expect(corrupt.kinds.find(k => k.kind === 'retire')).toMatchObject({ status: 'unavailable', reason: 'activation_record_unreadable' });
  });
});
