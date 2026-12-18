/**
 * gskills G5: the save folder (gbrain skills save-dir), the local save log
 * (gbrain skills saved / saves), skills.save_dir and skillify scaffold in a
 * harness folder.
 *
 * 1. Protects: the save-dir precedence and its JSON contract, created/updated/
 *    pending events, cursors across rotation, gap on a lost or unknown cursor,
 *    torn-tail and corrupt-line handling, unsafe log refusals, 20 concurrent
 *    savers, lock-free reads, exit codes, and scaffold writing only the skill's
 *    own files in a harness folder.
 *    The JSON documents validate against docs/schemas/skill-save-dir.v1.json and
 *    docs/schemas/skill-saves.v1.json.
 * 2. Fails when: any of those drift.
 * 3. Every run uses scratch HOME and GBRAIN_HOME folders with no brain
 *    (repo-less and brainless); nothing reads the real home.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { routeCommand } from '../src/cli/command-route.ts';
import { loadSchema, validate } from './helpers/json-schema-lite.ts';
import { resolveSkillSaveDir, SaveDirUnresolved } from '../src/commands/skill-save-dir.ts';
import { readSaves, recordSkillSave, saveLogDir } from '../src/commands/skill-save-log.ts';
import { acquireNativeLockSync } from '../src/core/persistence/native-lock.ts';
import { applyScaffoldLocked, planScaffold, SkillifyScaffoldError } from '../src/core/skillify/generator.ts';
import { acquireFileLock, workspaceLockPath } from '../src/core/skillpack/file-lock.ts';

const ROOT = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) { try { chmodSync(d, 0o700); } catch { /* gone */ } rmSync(d, { recursive: true, force: true }); } });
const TMP = realpathSync(tmpdir()).startsWith(ROOT + '/') ? '/tmp' : tmpdir();
const tmp = () => { const d = realpathSync(mkdtempSync(join(TMP, 'skill-saves-'))); dirs.push(d); return d; };

/** A sandbox: HOME, GBRAIN_HOME and a working folder, all scratch. */
function box() {
  const root = tmp();
  const home = join(root, 'home'), gh = join(root, 'gh'), cwd = join(root, 'work');
  for (const d of [home, gh, cwd]) mkdirSync(d, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: home, GBRAIN_HOME: gh, PATH: process.env.PATH };
  return { root, home, gh, cwd, env };
}
const skill = (dir: string, name = 'demo', body = 'Do the thing.') => {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\n${body}\n`);
  writeFileSync(join(dir, 'scripts', 'run.mjs'), 'export {}\n');
  return dir;
};
const code = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

function cli(env: NodeJS.ProcessEnv, cwd: string, args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(ROOT, 'src/cli.ts'), ...args], { cwd, env: env as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe('save-dir precedence', () => {
  test('--skills-dir wins and is reported as a realpath', async () => {
    const b = box();
    const real = join(b.root, 'real'); mkdirSync(real);
    symlinkSync(real, join(b.root, 'link'));
    const a = await resolveSkillSaveDir({ skillsDir: join(b.root, 'link'), cwd: b.cwd, env: { ...b.env, CLAUDECODE: '1' } });
    expect(a).toMatchObject({ schema_version: 1, dir: real, source: 'flag', scope: 'explicit', harness: 'claude-code', agent: null, loaded_by: [] });
  });

  test('GBRAIN_SKILLS_DIR with an index file, then OPENCLAW_WORKSPACE', async () => {
    const b = box();
    const g = join(b.root, 'g'); mkdirSync(g); writeFileSync(join(g, 'RESOLVER.md'), '# r\n');
    const ws = join(b.root, 'ws'); mkdirSync(join(ws, 'skills'), { recursive: true }); writeFileSync(join(ws, 'AGENTS.md'), '# a\n');
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env: { ...b.env, GBRAIN_SKILLS_DIR: g, OPENCLAW_WORKSPACE: ws } })).toMatchObject({ dir: g, scope: 'explicit', source: 'env_explicit' });
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env: { ...b.env, OPENCLAW_WORKSPACE: ws } })).toMatchObject({ dir: join(ws, 'skills'), scope: 'openclaw_workspace', loaded_by: ['openclaw'] });
  });

  test('a project skills/ counts only with its own index file or a RESOLVER.md beside it', async () => {
    const b = box();
    const env = { ...b.env, CLAUDECODE: '1' };
    const proj = join(b.cwd, 'repo'); mkdirSync(join(proj, 'skills', 'x'), { recursive: true });
    const user = join(b.home, '.claude', 'skills');
    expect((await resolveSkillSaveDir({ cwd: join(proj, 'skills', 'x'), env })).dir).toBe(user);
    writeFileSync(join(proj, 'AGENTS.md'), '# repo\n');
    expect((await resolveSkillSaveDir({ cwd: proj, env })).dir).toBe(user);
    expect(await resolveSkillSaveDir({ cwd: proj, env, scaffold: true })).toMatchObject({ dir: join(proj, 'skills'), scope: 'project', project_layout: true });
    writeFileSync(join(proj, 'skills', 'RESOLVER.md'), '# r\n');
    expect(await resolveSkillSaveDir({ cwd: join(proj, 'skills', 'x'), env })).toMatchObject({ dir: join(proj, 'skills'), scope: 'project', source: 'cwd_walk_up' });
  });

  test('~/.openclaw/workspace applies with no harness and is skipped when another harness runs', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace'); mkdirSync(join(ws, 'skills'), { recursive: true }); writeFileSync(join(ws, 'AGENTS.md'), '# a\n');
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env: b.env })).toMatchObject({ dir: join(ws, 'skills'), scope: 'openclaw_workspace' });
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env: { ...b.env, CLAUDECODE: '1' } })).toMatchObject({ dir: join(b.home, '.claude', 'skills'), scope: 'harness_user' });
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env: b.env, harness: 'codex' })).toMatchObject({ dir: join(b.home, '.agents', 'skills'), loaded_by: ['codex', 'openclaw', 'pi'] });
  });

  test('skills.save_dir replaces only the harness default and never wins over a tier above it', async () => {
    const b = box();
    const chosen = join(b.root, 'chosen');
    mkdirSync(join(b.gh, '.gbrain'), { recursive: true });
    writeFileSync(join(b.gh, '.gbrain', 'config.json'), JSON.stringify({ skills: { save_dir: chosen } }));
    const env = { ...b.env, CLAUDE_CONFIG_DIR: join(b.root, 'cc') };
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env })).toMatchObject({ dir: chosen, scope: 'configured', source: 'config' });
    const proj = join(b.cwd, 'p'); mkdirSync(join(proj, 'skills'), { recursive: true }); writeFileSync(join(proj, 'skills', 'AGENTS.md'), '# a\n');
    expect((await resolveSkillSaveDir({ cwd: proj, env })).scope).toBe('project');
    writeFileSync(join(b.gh, '.gbrain', 'config.json'), JSON.stringify({ skills: { save_dir: 'relative/dir' } }));
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env }).catch((e) => e.code)).toBe('skill_save_dir_invalid');
    rmSync(join(b.gh, '.gbrain', 'config.json'));
    expect(await resolveSkillSaveDir({ cwd: b.cwd, env: { ...env, CLAUDECODE: '1' } })).toMatchObject({ dir: join(b.root, 'cc', 'skills'), loaded_by: ['claude-code'] });
  });

  test('the gbrain repo tier never follows a skills/ symlink out of the checkout', async () => {
    const b = box();
    const repo = join(b.root, 'repo'), outside = join(b.root, 'outside');
    mkdirSync(join(repo, 'src'), { recursive: true }); writeFileSync(join(repo, 'src', 'cli.ts'), '');
    mkdirSync(outside); writeFileSync(join(outside, 'AGENTS.md'), '# global\n');
    symlinkSync(outside, join(repo, 'skills'));
    const a = await resolveSkillSaveDir({ cwd: repo, env: { ...b.env, CLAUDECODE: '1' } });
    expect(a).toMatchObject({ scope: 'harness_user', dir: join(b.home, '.claude', 'skills'), project_layout: false });
  });

  test('unresolved names the harness and every tier checked, and creates nothing', async () => {
    const b = box();
    const e = await resolveSkillSaveDir({ cwd: b.cwd, env: b.env }).catch((x) => x);
    expect(e).toBeInstanceOf(SaveDirUnresolved);
    expect(e.error.code).toBe('skill_save_dir_unresolved');
    expect(e.harness).toBeNull();
    expect(e.checked).toContain('skills.save_dir');
    expect(readdirSync(b.home)).toEqual([]);
  });
});

describe('save log', () => {
  test('created, then updated; pending never turns a first save into updated', () => {
    const b = box();
    const dir = skill(join(b.root, 'skills', 'demo'));
    const p = recordSkillSave({ saver: 'skillify-scaffold', event: 'pending', dir, env: b.env });
    expect(p).toMatchObject({ event: 'pending', skill_md_sha256: null, files: null, cursor: expect.stringMatching(/^v1\.[0-9a-f]{12}\.1$/) });
    const c = recordSkillSave({ saver: 'skill-creator', event: 'saved', dir, env: b.env });
    expect(c).toMatchObject({ event: 'created', skill: 'demo', files: ['SKILL.md', 'scripts/run.mjs'], target: { kind: 'folder' } });
    expect(c.skill_md_sha256).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(dir, 'scripts', 'more.mjs'), 'export {}\n');
    const u = recordSkillSave({ saver: 'skill-creator', event: 'saved', dir, env: b.env });
    expect(u).toMatchObject({ event: 'updated', skill_md_sha256: c.skill_md_sha256 });
    const r = readSaves({ env: b.env });
    expect(r.saves.map((s) => s.event)).toEqual(['pending', 'created', 'updated']);
    expect(r).toMatchObject({ schema_version: 1, gap: false, skipped_corrupt: 0, next_cursor: u.cursor });
    expect(readSaves({ env: b.env, after: c.cursor }).saves.map((s) => s.id)).toEqual([u.id]);
    expect(readSaves({ env: b.env, after: u.cursor })).toMatchObject({ saves: [], next_cursor: u.cursor, gap: false });
  });

  test('saved refuses an unfinished skill and writes no line', () => {
    const b = box();
    const d = join(b.root, 'x'); mkdirSync(d);
    expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir: d, env: b.env }))).toBe('skill_save_invalid');
    writeFileSync(join(d, 'SKILL.md'), '');
    expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir: d, env: b.env }))).toBe('skill_save_invalid');
    writeFileSync(join(d, 'SKILL.md'), '---\ndescription: no name\n---\n');
    expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir: d, env: b.env }))).toBe('skill_save_invalid');
    writeFileSync(join(d, 'SKILL.md'), `---\nname: big\n---\n${'x'.repeat(300 * 1024)}`);
    expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir: d, env: b.env }))).toBe('skill_save_invalid');
    expect(code(() => recordSkillSave({ saver: 'Bad Saver', event: 'pending', dir: d, env: b.env }))).toBe('skill_save_invalid');
    expect(existsSync(join(saveLogDir(b.env), 'saves.jsonl'))).toBe(false);
  });

  test('a symlinked skill folder records its realpath and the named link_path', () => {
    const b = box();
    const real = skill(join(b.root, 'real-demo'));
    const link = join(b.root, 'demo-link'); symlinkSync(real, link);
    expect(recordSkillSave({ saver: 'manual', event: 'saved', dir: link, env: b.env })).toMatchObject({ dir: real, link_path: link });
  });

  test('cursors survive rotation; a cursor into a dropped generation reports a gap', () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    const save = () => recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env, rotateBytes: 1500 });
    const first = save();
    const all = [first, ...Array.from({ length: 8 }, save)];
    const gens = new Set(all.map((s) => s.cursor.split('.')[1]));
    expect(gens.size).toBeGreaterThan(2);
    const r = readSaves({ env: b.env });
    expect(r.gap).toBe(true);
    expect(r.saves.at(-1)!.id).toBe(all.at(-1)!.id);
    const mid = r.saves[0]!;
    const after = readSaves({ env: b.env, after: mid.cursor });
    expect(after.gap).toBe(false);
    expect(after.saves.map((s) => s.id)).toEqual(r.saves.slice(1).map((s) => s.id));
    const lost = readSaves({ env: b.env, after: first.cursor });
    expect(lost).toMatchObject({ gap: true });
    expect(lost.saves.map((s) => s.id)).toEqual(r.saves.map((s) => s.id));
  });

  test('a torn final line is left to its writer, then closed and counted by the next save', () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    const a = recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env });
    const file = join(saveLogDir(b.env), 'saves.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8') + '{"id":"half');
    expect(readSaves({ env: b.env })).toMatchObject({ gap: false, skipped_corrupt: 0, next_cursor: a.cursor });
    const c = recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env });
    expect(c.cursor.endsWith('.3')).toBe(true);
    const r = readSaves({ env: b.env });
    expect(r.saves.map((s) => s.id)).toEqual([a.id, c.id]);
    expect(r).toMatchObject({ gap: true, skipped_corrupt: 1 });
    expect(readSaves({ env: b.env, after: r.saves[0]!.cursor.replace(/\.1$/, '.2') })).toMatchObject({ gap: false, skipped_corrupt: 1 });
  });

  test('a damaged header rotates the log and readers from the start see a gap', () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    const a = recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env });
    const file = join(saveLogDir(b.env), 'saves.jsonl');
    writeFileSync(file, 'garbage\n' + readFileSync(file, 'utf8').split('\n').slice(1).join('\n'));
    const c = recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env });
    const r = readSaves({ env: b.env });
    expect(r.saves.map((s) => s.id)).toEqual([c.id]);
    expect(r.gap).toBe(true);
    expect(readSaves({ env: b.env, after: a.cursor }).gap).toBe(true);
  });

  test('an empty current log left by a crash never replaces the previous generation', () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    const save = () => recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env, rotateBytes: 1500 });
    for (let i = 0; i < 4; i++) save();
    const logDir = saveLogDir(b.env);
    expect(existsSync(join(logDir, 'saves.1.jsonl'))).toBe(true);
    const gen = (c: string) => c.split('.')[1];
    const all = readSaves({ env: b.env }).saves;
    const kept = all.filter((s) => gen(s.cursor) === gen(all.at(-1)!.cursor));
    renameSync(join(logDir, 'saves.jsonl'), join(logDir, 'saves.1.jsonl'));
    writeFileSync(join(logDir, 'saves.jsonl'), '', { mode: 0o600 });
    const next = save();
    const r = readSaves({ env: b.env, after: kept[0]!.cursor });
    expect(r.gap).toBe(false);
    expect(r.saves.map((s) => s.id)).toEqual([...kept.slice(1).map((s) => s.id), next.id]);
    expect(readdirSync(logDir).filter((n) => n.endsWith('.new'))).toEqual([]);
  });

  test('cursor formats: start, unknown future format, malformed', () => {
    const b = box();
    expect(readSaves({ env: b.env, limit: 0 })).toEqual({ schema_version: 1, saves: [], next_cursor: 'v1.0.0', gap: false, earliest_cursor: 'v1.0.0', skipped_corrupt: 0, retained_dirs: [] });
    expect(readSaves({ env: b.env, after: 'v9.a.1' }).gap).toBe(true);
    expect(readSaves({ env: b.env, after: 'v0.x' }).gap).toBe(true);
    expect(code(() => readSaves({ env: b.env, after: 'bogus' }))).toBe('skill_saves_cursor_invalid');
    expect(code(() => readSaves({ env: b.env, after: 'v1.zz.1' }))).toBe('skill_saves_cursor_invalid');
  });

  test.skipIf(process.platform === 'win32')('an unsafe log folder or file is refused and left unchanged', () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env });
    const log = saveLogDir(b.env);
    chmodSync(log, 0o755);
    expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env }))).toBe('skill_save_log_unsafe');
    expect(code(() => readSaves({ env: b.env }))).toBe('skill_save_log_unsafe');
    chmodSync(log, 0o700);
    const file = join(log, 'saves.jsonl');
    const before = readFileSync(file, 'utf8');
    rmSync(file); symlinkSync(join(b.root, 'elsewhere.jsonl'), file);
    expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env }))).toBe('skill_save_log_unsafe');
    expect(existsSync(join(b.root, 'elsewhere.jsonl'))).toBe(false);
    expect(before.split('\n').length).toBe(3);
  });

  test('readers need no lock; a held lock makes a save fail fast as skill_save_log_locked', () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env });
    const lock = acquireNativeLockSync(join(saveLogDir(b.env), '.lock'), { timeoutMs: 0 })!;
    try {
      expect(readSaves({ env: b.env }).saves.length).toBe(1);
      expect(code(() => recordSkillSave({ saver: 'manual', event: 'saved', dir, env: b.env, lockWaitMs: 100 }))).toBe('skill_save_log_locked');
    } finally { lock.release(); }
  });

  test('20 concurrent savers write 20 whole lines with ordinals 1-20', async () => {
    const b = box();
    const dir = skill(join(b.root, 'demo'));
    const script = `import { recordSkillSave } from ${JSON.stringify(join(ROOT, 'src/commands/skill-save-log.ts'))}; recordSkillSave({ saver: 'manual', event: 'saved', dir: ${JSON.stringify(dir)} });`;
    const procs = Array.from({ length: 20 }, () => Bun.spawn([process.execPath, '-e', script], { env: b.env as Record<string, string>, stdout: 'ignore', stderr: 'pipe' }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes).toEqual(Array(20).fill(0));
    const r = readSaves({ env: b.env });
    expect(r.saves.length).toBe(20);
    expect(r.skipped_corrupt).toBe(0);
    expect(r.saves.map((s) => Number(s.cursor.split('.')[2]))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(r.saves.filter((s) => s.event === 'created').length).toBe(1);
  }, 60_000);
});

describe('gbrain skills save-dir|saved|saves (CLI)', () => {
  test('routing: every non-flag verb but list goes to the resolver command', () => {
    for (const v of ['save-dir', 'saved', 'saves', 'frobnicate']) expect(routeCommand('skills', [v]).command).toBe('skill-resolver');
    expect(routeCommand('skills', ['list']).command).toBe('skills');
    expect(routeCommand('skills', ['--json']).command).toBe('skills');
  });

  test('both JSON schemas are checked in', () => {
    for (const f of ['docs/schemas/skill-save-dir.v1.json', 'docs/schemas/skill-saves.v1.json']) expect(JSON.parse(readFileSync(join(ROOT, f), 'utf8')).$schema).toContain('json-schema.org');
  });

  test('save-dir prints only the folder; --json carries the contract; usage errors exit 2', () => {
    const b = box();
    const env = { ...b.env, CLAUDECODE: '1' };
    const plain = cli(env, b.cwd, ['skills', 'save-dir']);
    expect(plain.code).toBe(0);
    expect(plain.out).toBe(`${join(b.home, '.claude', 'skills')}\n`);
    const j = cli(env, b.cwd, ['skills', 'save-dir', '--harness', 'codex', '--json']);
    expect(validate(loadSchema('skill-save-dir.v1'), JSON.parse(j.out))).toEqual([]);
    expect(JSON.parse(j.out)).toEqual({ schema_version: 1, dir: join(b.home, '.agents', 'skills'), source: 'harness_user', scope: 'harness_user', harness: 'codex', agent: null, loaded_by: ['codex', 'openclaw', 'pi'] });
    expect(cli(env, b.cwd, ['skills', 'save-dir', '--agent', 'main']).code).toBe(2);
    expect(cli(env, b.cwd, ['skills', 'save-dir', '--harness', 'cursor']).code).toBe(2);
    expect(cli(env, b.cwd, ['skills', 'frobnicate', 'x']).code).toBe(2);
    const none = cli(b.env, b.cwd, ['skills', 'save-dir', '--json']);
    expect(none.code).toBe(1);
    expect(JSON.parse(none.out)).toMatchObject({ code: 'skill_save_dir_unresolved', schema_version: 1, dir: null, harness: null });
    expect(existsSync(join(b.gh, '.gbrain', 'skill-saves'))).toBe(false);
  });

  test('save-dir --agent picks that OpenClaw agent\'s workspace and refuses an unknown one', () => {
    const b = box();
    const state = join(b.root, 'oc'); mkdirSync(state);
    const wsA = join(b.root, 'ws-a'), wsB = join(b.root, 'ws-b');
    mkdirSync(wsA); mkdirSync(wsB);
    writeFileSync(join(state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'alpha', workspace: wsA }, { id: 'beta', workspace: wsB }] } }));
    const env = { ...b.env, OPENCLAW_STATE_DIR: state };
    const r = cli(env, b.cwd, ['skills', 'save-dir', '--harness', 'openclaw', '--agent', 'beta', '--json']);
    expect(JSON.parse(r.out)).toMatchObject({ dir: join(wsB, 'skills'), scope: 'openclaw_workspace', agent: 'beta', harness: 'openclaw' });
    const bad = cli(env, b.cwd, ['skills', 'save-dir', '--harness', 'openclaw', '--agent', 'gamma', '--json']);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out).code).toBe('skill_save_agent_unknown');
  });

  test('save-dir --agent with no OpenClaw agent list accepts only main', () => {
    const b = box();
    const state = join(b.root, 'oc'); mkdirSync(join(state, 'workspace', 'skills'), { recursive: true });
    const env = { ...b.env, OPENCLAW_STATE_DIR: state };
    const bad = cli(env, b.cwd, ['skills', 'save-dir', '--harness', 'openclaw', '--agent', 'mian', '--json']);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out).code).toBe('skill_save_agent_unresolved');
    const main = cli(env, b.cwd, ['skills', 'save-dir', '--harness', 'openclaw', '--agent', 'main', '--json']);
    expect(main.code).toBe(0);
    expect(JSON.parse(main.out)).toMatchObject({ agent: 'main', scope: 'openclaw_workspace' });
  });

  test('save-dir --skill records a pending line; saved and the saves probe', () => {
    const b = box();
    const env = { ...b.env, CLAUDECODE: '1' };
    const p = JSON.parse(cli(env, b.cwd, ['skills', 'save-dir', '--skill', 'demo', '--saver', 'skill-creator', '--json']).out);
    expect(p).toMatchObject({ skill: 'demo', skill_dir: join(b.home, '.claude', 'skills', 'demo'), recorded: true });
    skill(p.skill_dir);
    const s = cli(env, b.cwd, ['skills', 'saved', p.skill_dir, '--saver', 'skill-creator', '--json']);
    expect(s.code).toBe(0);
    expect(JSON.parse(s.out)).toMatchObject({ schema_version: 1, recorded: true, save: { event: 'created', saver: 'skill-creator' } });
    const probe = JSON.parse(cli(env, b.cwd, ['skills', 'saves', '--json', '--limit', '0']).out);
    expect(probe).toMatchObject({ schema_version: 1, saves: [], next_cursor: 'v1.0.0', next: null });
    expect(validate(loadSchema('skill-save-dir.v1'), p)).toEqual([]);
    expect(validate(loadSchema('skill-saves.v1'), probe)).toEqual([]);
    const all = JSON.parse(cli(env, b.cwd, ['skills', 'saves', '--json']).out);
    expect(validate(loadSchema('skill-saves.v1'), all)).toEqual([]);
    expect(all.saves.map((x: { event: string }) => x.event)).toEqual(['pending', 'created']);
    expect(cli(env, b.cwd, ['skills', 'saves', '--after', 'bogus']).code).toBe(2);
    expect(cli(env, b.cwd, ['skills', 'saved', join(b.root, 'nope')]).code).toBe(1);
    const later = join(b.root, 'later');
    const pend = JSON.parse(cli(env, b.cwd, ['skills', 'saved', later, '--pending', '--json']).out);
    expect(pend).toMatchObject({ recorded: true, save: { event: 'pending', skill_md_sha256: null } });
  });

  test('config set skills.save_dir: absolute only, engine-free, and an unreadable config.json is never replaced', () => {
    const b = box();
    expect(cli(b.env, b.cwd, ['config', 'set', 'skills.save_dir', 'rel/dir']).code).toBe(2);
    const target = join(b.root, 'saves-here', 'skills');
    const ok = cli(b.env, b.cwd, ['config', 'set', 'skills.save_dir', target]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(readFileSync(join(b.gh, '.gbrain', 'config.json'), 'utf8')).skills.save_dir).toBe(target);
    expect(cli(b.env, b.cwd, ['config', 'get', 'skills.save_dir']).out.trim()).toBe(target);
    expect(cli(b.env, b.cwd, ['skills', 'save-dir']).out.trim()).toBe(target);
    writeFileSync(join(b.gh, '.gbrain', 'config.json'), '{ not json');
    expect(cli(b.env, b.cwd, ['config', 'set', 'skills.save_dir', target]).code).toBe(1);
    expect(readFileSync(join(b.gh, '.gbrain', 'config.json'), 'utf8')).toBe('{ not json');
  });

  test('config unset skills.save_dir removes the key and deletes config.json only when nothing is left', () => {
    const b = box();
    const cfg = join(b.gh, '.gbrain', 'config.json');
    const target = join(b.root, 'saves-here');
    expect(cli(b.env, b.cwd, ['config', 'set', 'skills.save_dir', target]).code).toBe(0);
    expect(cli(b.env, b.cwd, ['config', 'unset', 'skills.save_dir']).code).toBe(0);
    expect(existsSync(cfg)).toBe(false);
    expect(cli(b.env, b.cwd, ['config', 'unset', 'skills.save_dir']).code).toBe(1);
    writeFileSync(cfg, JSON.stringify({ engine: 'pglite', skills: { save_dir: target } }));
    expect(cli(b.env, b.cwd, ['config', 'unset', 'skills.save_dir']).code).toBe(0);
    expect(JSON.parse(readFileSync(cfg, 'utf8'))).toEqual({ engine: 'pglite' });
  });
});

describe('skillify scaffold in a harness folder', () => {
  const args = ['skillify', 'scaffold', 'webhook-verify', '--description', 'Verify webhook signatures'];

  test('writes only the skill\'s own files, leaves CODEX_HOME alone, and records a pending save', () => {
    const b = box();
    const codexHome = join(b.home, '.codex'); mkdirSync(codexHome); writeFileSync(join(codexHome, 'AGENTS.md'), '# mine\n');
    const env = { ...b.env, CODEX_HOME: codexHome };
    const r = cli(env, b.cwd, [...args, '--json']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    const sd = join(b.home, '.agents', 'skills');
    expect(out).toMatchObject({ ok: true, skillsDir: sd, scope: 'harness_user', resolverFile: null, resolverAppended: false, recorded: true });
    expect(out.files.map((f: { path: string }) => f.path).sort()).toEqual([join(sd, 'webhook-verify', 'SKILL.md'), join(sd, 'webhook-verify', 'routing-eval.jsonl'), join(sd, 'webhook-verify', 'scripts', 'webhook-verify.mjs')]);
    expect(existsSync(join(b.home, '.agents', 'test'))).toBe(false);
    expect(readFileSync(join(codexHome, 'AGENTS.md'), 'utf8')).toBe('# mine\n');
    expect(readSaves({ env }).saves).toMatchObject([{ event: 'pending', saver: 'skillify-scaffold', skill: 'webhook-verify', harness: 'codex' }]);
    expect(cli(env, b.cwd, args).code).toBe(1);
  });

  test('--skills-dir inside CODEX_HOME never gets a resolver row in CODEX_HOME/AGENTS.md', () => {
    const b = box();
    const codexHome = join(b.home, '.codex'); mkdirSync(join(codexHome, 'skills'), { recursive: true }); writeFileSync(join(codexHome, 'AGENTS.md'), '# mine\n');
    const r = cli({ ...b.env, CODEX_HOME: codexHome }, b.cwd, [...args, '--skills-dir', join(codexHome, 'skills'), '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ resolverFile: null, resolverAppended: false });
    expect(readFileSync(join(codexHome, 'AGENTS.md'), 'utf8')).toBe('# mine\n');
  });

  test('a log it cannot write still exits 0 with skill_save_unrecorded', () => {
    const b = box();
    const env = { ...b.env, CLAUDECODE: '1' };
    mkdirSync(join(b.gh, '.gbrain', 'skill-saves'), { recursive: true, mode: 0o755 });
    chmodSync(join(b.gh, '.gbrain', 'skill-saves'), 0o755);
    const r = cli(env, b.cwd, [...args, '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, recorded: false });
    expect(r.err).toContain('skill_save_unrecorded');
    expect(existsSync(join(b.home, '.claude', 'skills', 'webhook-verify', 'SKILL.md'))).toBe(true);
  });

  test('a dry run with no skills folder lists the files under a placeholder, says how to name one, and writes nothing', () => {
    const b = box();
    const r = cli(b.env, b.cwd, [...args, '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('[new] <skills folder>/webhook-verify/SKILL.md');
    expect(r.out).toContain('No folder to save a skill in (no harness detected)');
    expect(r.out).toContain('or add --skills-dir <folder>');
    const j = cli(b.env, b.cwd, [...args, '--dry-run', '--json']);
    expect(j.code).toBe(0);
    expect(JSON.parse(j.out)).toMatchObject({ ok: true, dryRun: true, skillsDir: null, scope: null, skipped: [], folder_unresolved: { code: 'skill_save_dir_unresolved' } });
    expect(cli(b.env, b.cwd, args).code).toBe(2);
    expect(existsSync(join(b.home, '.claude'))).toBe(false);
    expect(existsSync(join(b.home, '.agents'))).toBe(false);
    expect(existsSync(join(b.gh, '.gbrain', 'skill-saves'))).toBe(false);
  });

  test('an explicit --skills-dir with no index file that no harness loads fails with no_resolver', () => {
    const b = box();
    const bare = join(b.root, 'bare'); mkdirSync(bare);
    const r = cli(b.env, b.cwd, [...args, '--skills-dir', bare, '--json']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: 'no_resolver' });
    expect(readdirSync(bare)).toEqual([]);
  });

  test('a collision on a later file removes the files this scaffold already wrote', async () => {
    const b = box();
    const sd = join(b.root, 'skills'); mkdirSync(sd);
    const vars = { name: 'race-skill', description: 'x', triggers: [], writesTo: [], writesPages: false, mutating: false };
    const p = planScaffold({ skillsDir: sd, vars, projectLayout: false });
    mkdirSync(join(sd, 'race-skill', 'scripts'), { recursive: true });
    writeFileSync(join(sd, 'race-skill', 'scripts', 'race-skill.mjs'), 'theirs');
    expect(await applyScaffoldLocked(p, sd, vars).catch((e) => e instanceof SkillifyScaffoldError && e.code)).toBe('exists');
    expect(existsSync(join(sd, 'race-skill', 'SKILL.md'))).toBe(false);
    expect(readFileSync(join(sd, 'race-skill', 'scripts', 'race-skill.mjs'), 'utf8')).toBe('theirs');
  });

  test('on a project path no file is written until the skillpack workspace lock is held', async () => {
    const b = box();
    const sd = join(b.root, 'skills'); mkdirSync(sd); writeFileSync(join(sd, 'RESOLVER.md'), '# Resolver\n');
    const vars = { name: 'locked-skill', description: 'x', triggers: [], writesTo: [], writesPages: false, mutating: false };
    const p = planScaffold({ skillsDir: sd, vars, projectLayout: true });
    expect(p.resolverFile).not.toBeNull();
    const held = await acquireFileLock(workspaceLockPath(sd), { code: 'skillpack_workspace_locked' });
    const run = applyScaffoldLocked(p, sd, vars);
    await Bun.sleep(300);
    expect(existsSync(join(sd, 'locked-skill', 'SKILL.md'))).toBe(false);
    held.release();
    expect(await run).toBe(true);
    expect(existsSync(join(sd, 'locked-skill', 'SKILL.md'))).toBe(true);
  });

  test('skillify passes the save-dir folder to scaffold, which writes there even beside a repo-level AGENTS.md', () => {
    expect(readFileSync(join(ROOT, 'skills', 'skillify', 'SKILL.md'), 'utf8')).toContain('gbrain skillify scaffold <slug> --skills-dir <folder>');
    const b = box();
    const repo = join(b.root, 'proj'); mkdirSync(join(repo, 'skills'), { recursive: true }); writeFileSync(join(repo, 'AGENTS.md'), '# agents\n');
    const env = { ...b.env, CLAUDECODE: '1' };
    const folder = cli(env, repo, ['skills', 'save-dir']).out.trim();
    expect(folder).toBe(join(b.home, '.claude', 'skills'));
    const r = cli(env, repo, [...args, '--skills-dir', folder, '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).skillsDir).toBe(folder);
    expect(readdirSync(join(repo, 'skills'))).toEqual([]);
  });

  test('the skills.save_dir folder passed back as --skills-dir keeps scope configured and scaffolds there', () => {
    const b = box();
    const target = join(b.root, 'my-skills'); mkdirSync(target);
    expect(cli(b.env, b.cwd, ['config', 'set', 'skills.save_dir', target]).code).toBe(0);
    const doc = JSON.parse(cli(b.env, b.cwd, ['skills', 'save-dir', '--json']).out);
    expect(doc).toMatchObject({ dir: target, scope: 'configured' });
    expect(JSON.parse(cli(b.env, b.cwd, ['skills', 'save-dir', '--skills-dir', target, '--json']).out)).toMatchObject({ dir: target, scope: 'configured', source: 'flag' });
    const r = cli(b.env, b.cwd, [...args, '--skills-dir', doc.dir, '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, skillsDir: target, scope: 'configured', resolverFile: null });
    expect(readdirSync(target)).toEqual(['webhook-verify']);
  });

  test('two scaffolds of one name: the second never overwrites the first', async () => {
    const b = box();
    const sd = join(b.root, 'skills'); mkdirSync(sd);
    const vars = { name: 'race-skill', description: 'x', triggers: [], writesTo: [], writesPages: false, mutating: false };
    const p1 = planScaffold({ skillsDir: sd, vars, projectLayout: false });
    const p2 = planScaffold({ skillsDir: sd, vars: { ...vars, description: 'second' }, projectLayout: false });
    await applyScaffoldLocked(p1, sd, vars);
    const first = readFileSync(join(sd, 'race-skill', 'SKILL.md'), 'utf8');
    expect(await applyScaffoldLocked(p2, sd, vars).catch((e) => e instanceof SkillifyScaffoldError && e.code)).toBe('exists');
    expect(readFileSync(join(sd, 'race-skill', 'SKILL.md'), 'utf8')).toBe(first);
  });
});

describe('gbrain skills saves --refresh cursor validation', () => {
  test('--refresh with malformed --after fails before observing edits', () => {
    const b = box();
    const env = { ...b.env, CLAUDE_CONFIG_DIR: join(b.home, '.claude') };
    skill(join(b.home, '.claude', 'skills', 'weekly-report'), 'weekly-report');
    const freshBad = cli(env, b.cwd, ['skills', 'saves', '--refresh', '--harness', 'claude-code', '--after', 'bogus', '--json']);
    expect(freshBad.code).toBe(2);
    expect(JSON.parse(freshBad.out)).toMatchObject({ code: 'skill_saves_cursor_invalid' });
    expect(existsSync(join(b.gh, '.gbrain', 'skill-observe'))).toBe(false);
    expect(cli(env, b.cwd, ['skills', 'saves', '--refresh', '--harness', 'claude-code', '--limit', '0', '--json']).code).toBe(0);
    const statePath = join(b.gh, '.gbrain', 'skill-observe', 'state.json');
    const beforeState = readFileSync(statePath, 'utf8');
    skill(join(b.home, '.claude', 'skills', 'hand-edited'), 'hand-edited');
    const bad = cli(env, b.cwd, ['skills', 'saves', '--refresh', '--harness', 'claude-code', '--after', 'v1.zz.1', '--json']);
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.out)).toMatchObject({ code: 'skill_saves_cursor_invalid' });
    expect(readSaves({ env }).saves).toEqual([]);
    expect(readFileSync(statePath, 'utf8')).toBe(beforeState);
    const ok = cli(env, b.cwd, ['skills', 'saves', '--refresh', '--harness', 'claude-code', '--after', 'v1.0.0', '--json']);
    expect(ok.code, ok.err).toBe(0);
    expect(JSON.parse(ok.out).refresh.logged.map((l: { event: string; skill: string }) => [l.event, l.skill])).toEqual([['created', 'hand-edited']]);
  });
});
