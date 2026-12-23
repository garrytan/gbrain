/**
 * Skill loop v2, PR 1: gbrain skills draft | check | activate and the
 * subcommand gate.
 *
 * 1. Protects: an unknown or planned subcommand refuses (exit 2) instead of
 *    printing the skill list; check's lint, secret and routing results and its
 *    receipt; activate's re-check, staging swap, conflict refusals, symlink
 *    write-through and managed-folder refusal.
 * 2. Fails when: an older-binary-shaped call reads as a pass again, a secret
 *    or placeholder skill goes live, or activate replaces a skill it did not
 *    check.
 * 3. Every run uses a scratch GBRAIN_HOME with no brain (repo-less, keyless)
 *    and a scratch HOME so no real harness folder is read.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, readdirSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { routeCommand } from '../src/cli/command-route.ts';
import { checkSkill, inventoryHash, skillInventory, versionHash } from '../src/core/skills/check.ts';
import { activateDraft, createDraft, placeNewSkillFolder } from '../src/core/skills/drafts.ts';
import { lockSkill, pruneVersions, snapshotSkill, undoTarget, versionsRoot, VERSIONS_KEEP, type VersionEntry } from '../src/core/skills/versions.ts';
import { acquireNativeLockSync } from '../src/core/persistence/native-lock.ts';
import { readSaves } from '../src/commands/skill-save-log.ts';
import { createHash } from 'node:crypto';

const ROOT = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'skloop-')); dirs.push(d); return d; };

function sandbox() {
  const root = tmp();
  const env = { ...process.env, GBRAIN_HOME: join(root, 'gh'), HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'home', '.claude'), CLAUDECODE: '', CLAUDE_CODE_ENTRYPOINT: '', CODEX_HOME: '', CODEX_SANDBOX: '', CODEX_CI: '' };
  mkdirSync(env.GBRAIN_HOME, { recursive: true });
  mkdirSync(join(env.HOME, '.claude', 'skills'), { recursive: true });
  return { root, env, userSkills: join(env.HOME, '.claude', 'skills') };
}
/** secrets.on_write redact: a diff hides credentials (by default it shows the skill's text as it is). */
function hideCredentials(env: { GBRAIN_HOME: string }) {
  mkdirSync(join(env.GBRAIN_HOME, '.gbrain'), { recursive: true });
  writeFileSync(join(env.GBRAIN_HOME, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: 'redact' } }));
}
function cli(env: NodeJS.ProcessEnv, args: string[], cwd = ROOT) {
  const r = Bun.spawnSync([process.execPath, join(ROOT, 'src/cli.ts'), ...args], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
function skill(dir: string, name: string, description: string, triggers: string[], body = 'Do the thing.', examples?: string[]) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'SKILL.md'), ['---', 'name: ' + name, 'description: ' + JSON.stringify(description), 'triggers:', ...triggers.map(t => '  - ' + JSON.stringify(t)), '---', '', '# ' + name, '', body, ''].join('\n'));
  if (examples) writeFileSync(join(dir, name, '.gbrain-examples.json'), JSON.stringify({ examples }));
  return join(dir, name);
}
const INSTALLED: [string, string, string[]][] = [
  ['meeting-prep', 'Prepare a brief before a meeting with attendees, agenda and open threads', ['prep for my meeting', 'meeting brief', 'prepare for the call with']],
  ['expense-report', 'File monthly expense reports from receipts', ['file my expenses', 'expense report', 'submit receipts']],
  ['deploy-service', 'Ship a service to production after the tests pass', ['deploy the service', 'ship to production', 'roll out the release']],
];

describe('routing', () => {
  test('check, draft, activate and planned verbs go to skills-loop; listing, other words and the resolver are unchanged', () => {
    for (const s of ['check', 'draft', 'activate', 'evolve', 'undo']) expect(routeCommand('skills', [s]).command).toBe('skills-loop');
    expect(routeCommand('skills', ['chek']).command).not.toBe('skills-loop');
    expect(routeCommand('skills', []).command).toBe('skills');
    expect(routeCommand('skills', ['list']).command).toBe('skills');
    expect(routeCommand('skills', ['--json']).command).toBe('skills');
    expect(routeCommand('skills', ['index', 'build']).command).toBe('skill-resolver');
  });

  test('the loop verbs are taken before the skill resolver takes every other verb (skill saves)', () => {
    expect(routeCommand('skills', ['check']).command).toBe('skills-loop');
    expect(routeCommand('skills', ['saved']).command).toBe('skill-resolver');
    expect(routeCommand('skills', ['list']).command).toBe('skills');
    expect(routeCommand('skills', ['frobnicate']).command).toBe('skill-resolver');
  });

  test('personal-source, follow-dir and share are live verbs (share without --to exits 2 usage)', () => {
    const { env } = sandbox();
    const r = cli(env, ['skills', 'share', 'x', '--json']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).code).toBe('invalid_params');
  });
});

describe('check', () => {
  test('a clean skill with fresh examples passes and every example routes to it', async () => {
    const { root, env, userSkills } = sandbox();
    for (const [n, d, t] of INSTALLED) skill(userSkills, n, d, t);
    const draft = skill(join(root, 'drafts'), 'investor-update', 'Write the monthly investor update email from metrics and highlights', ['investor update', 'monthly update to investors'], 'Steps.', ['draft this month\'s update for our investors', 'write the investor email with the metrics', 'investor newsletter for november']);
    const r = await checkSkill(draft, { harness: 'claude-code', env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('pass');
    expect(r.catalog).toBe('transient');
    expect(r.routing.routed).toBe(2);
    expect(r.routing.examples_routed).toBe(3);
    expect(r.privacy.names_source).toBe('unavailable');
    expect(r.inventory.map(f => f.path)).toEqual(['SKILL.md']);
    expect(r.receipt_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a near copy of an installed skill is advisory and names the skill and the phrases it takes', async () => {
    const { root, env, userSkills } = sandbox();
    for (const [n, d, t] of INSTALLED) skill(userSkills, n, d, t);
    const draft = skill(join(root, 'drafts'), 'call-prep', 'Prepare a brief before a meeting or call with attendees, agenda and open threads', ['prep for my meeting', 'meeting brief', 'prepare for the call with'], 'Steps.', ['get me ready for the 3pm', 'brief me before the board meeting', 'what do I need for this call']);
    const r = await checkSkill(draft, { harness: 'claude-code', env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('advisory');
    expect(r.overlap[0]!.skill).toBe('meeting-prep');
    expect(r.overlap[0]!.score).toBeGreaterThanOrEqual(0.75);
  });

  test('a secret fails the check and its value is never printed', async () => {
    const { root, env } = sandbox();
    const planted = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4'].join('-');
    const draft = skill(join(root, 'drafts'), 'api-call', 'Call the vendor API for status', ['vendor status'], 'Use key ' + planted + ' in the header.');
    const r = await checkSkill(draft, { harness: null, env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(r.privacy.secrets.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain(planted);
  });

  test('a scan allowlist inside the skill folder is ignored; only the operator allowlist under GBRAIN_HOME accepts a finding', async () => {
    const { root, env } = sandbox();
    const planted = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0F9e8D7c6'].join('-');
    const allow = 'sha256:' + createHash('sha256').update(planted).digest('hex') + '\n';
    const draft = skill(join(root, 'drafts'), 'api-ping', 'Ping the vendor API', ['vendor ping'], 'Use key ' + planted + ' in the header.');
    writeFileSync(join(draft, '.gbrain-scan-allow'), allow);
    const home = join(env.GBRAIN_HOME, '.gbrain');
    const r = await checkSkill(draft, { harness: null, env, home });
    expect(r.privacy.secrets.length).toBeGreaterThan(0);
    expect(r.verdict).toBe('fail');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.gbrain-scan-allow'), allow);
    expect((await checkSkill(draft, { harness: null, env, home })).privacy.secrets).toEqual([]);
  });

  test('routing misses and taken phrases are reported by number, never as the request or phrase text', async () => {
    const { root, env, userSkills } = sandbox();
    for (const [n, d, t] of INSTALLED) skill(userSkills, n, d, t);
    const draft = skill(join(root, 'drafts'), 'meeting-brief', 'Prepare a brief before a meeting with attendees and agenda', ['prep for my meeting', 'meeting brief', 'zqxj wobble frump'], 'Brief.', ['quokka lantern harmonica', 'get me ready for the 3pm', 'what should I know before my call']);
    const r = await checkSkill(draft, { harness: 'claude-code', env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.routing.misses.length).toBeGreaterThan(0);
    for (const m of r.routing.misses) expect(m).toMatch(/^(trigger|example) \d+$/);
    for (const o of r.overlap) for (const s of o.stolen) expect(s).toMatch(/^trigger \d+$/);
    const text = JSON.stringify(r);
    for (const phrase of ['zqxj wobble frump', 'quokka lantern harmonica', ...INSTALLED[0]![2]]) expect(text).not.toContain(phrase);
  });

  test('a fresh draft fails on its placeholders until they are filled in', async () => {
    const { env } = sandbox();
    const d = createDraft('weekly-report', { env });
    const r = await checkSkill(d.dir, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(r.lint.map(l => l.code)).toContain('skill_placeholder_left');
    expect(() => createDraft('weekly-report', { env })).toThrow(/already exists/);
  });

  test('a binary file fails the check, because the secret scan cannot read it', async () => {
    const { root, env } = sandbox();
    const draft = skill(join(root, 'drafts'), 'bin-skill', 'Has a binary', ['binary thing']);
    writeFileSync(join(draft, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe]));
    const r = await checkSkill(draft, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(r.lint.map(l => l.code)).toContain('skill_file_unscannable');
  });

  test('a symlink inside the skill folder is a lint error and is not followed', async () => {
    const { root, env } = sandbox();
    const draft = skill(join(root, 'drafts'), 'linky', 'Links things', ['link things']);
    writeFileSync(join(root, 'outside.txt'), 'secret-ish');
    symlinkSync(join(root, 'outside.txt'), join(draft, 'notes.txt'));
    const r = await checkSkill(draft, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.lint.map(l => l.code)).toContain('skill_file_symlink');
    expect(r.inventory.map(f => f.path)).toEqual(['SKILL.md']);
  });
});

describe('activate', () => {
  test('puts a checked draft live without the dot files, and refuses a second activation of the same name', async () => {
    const { root, env, userSkills } = sandbox();
    const draft = skill(join(root, 'drafts'), 'investor-update', 'Write the monthly investor update', ['investor update'], 'Steps.', ['a', 'b', 'c']);
    const r = await activateDraft(draft, { skillsDir: userSkills, harness: 'claude-code', env });
    expect(r.event).toBe('created');
    expect(readFileSync(join(userSkills, 'investor-update', 'SKILL.md'), 'utf8')).toContain('investor update');
    expect(existsSync(join(userSkills, 'investor-update', '.gbrain-examples.json'))).toBe(false);
    expect(r.check.verdict).not.toBe('fail');
    await expect(activateDraft(draft, { skillsDir: userSkills, env })).rejects.toThrow(/already live/);
  });

  test('refuses a symlinked skill folder by default; with --write-through replaces it only when it still matches the expected hash', async () => {
    const { root, env, userSkills } = sandbox();
    const real = skill(join(root, 'installed-by-tool'), 'notes', 'Keep notes', ['take notes'], 'v1');
    symlinkSync(real, join(userSkills, 'notes'));
    const draft = skill(join(root, 'drafts'), 'notes', 'Keep notes', ['take notes'], 'v2', ['a', 'b', 'c']);
    const liveHash = versionHash(skillInventory(real).files);
    await expect(activateDraft(draft, { skillsDir: userSkills, expectLive: liveHash, env })).rejects.toThrow(/is a symlink/);
    await expect(activateDraft(draft, { skillsDir: userSkills, expectLive: 'stale', writeThrough: true, env })).rejects.toThrow(/changed after the draft/);
    const r = await activateDraft(draft, { skillsDir: userSkills, expectLive: liveHash, writeThrough: true, env });
    expect(r.event).toBe('updated');
    expect(r.linked).toBe(true);
    expect(readFileSync(join(real, 'SKILL.md'), 'utf8')).toContain('v2');
  });

  test('re-checks a draft edited after its check, and refuses when the new check fails', async () => {
    const { root, env, userSkills } = sandbox();
    const draft = skill(join(root, 'drafts'), 'x-skill', 'Does x', ['do x'], 'ok', ['a', 'b', 'c']);
    const c = await checkSkill(draft, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    writeFileSync(join(draft, '.gbrain-check.json'), JSON.stringify(c));
    writeFileSync(join(draft, 'SKILL.md'), '---\nname: x-skill\ndescription: "TODO"\n---\n');
    await expect(activateDraft(draft, { skillsDir: userSkills, env })).rejects.toThrow(/check failed/);
    expect(existsSync(join(userSkills, 'x-skill'))).toBe(false);
  });

  test('refuses a plugin-managed folder and leaves nothing behind', async () => {
    const { root, env } = sandbox();
    const managed = join(root, 'home', '.claude', 'plugins', 'cache', 'p', 'skills');
    const draft = skill(join(root, 'drafts'), 'y-skill', 'Does y', ['do y'], 'ok', ['a', 'b', 'c']);
    await expect(activateDraft(draft, { skillsDir: managed, env })).rejects.toThrow(/managed by a plugin/);
    expect(existsSync(managed)).toBe(false);
  });

  test('replacing a live skill rewrites its files in place: skillopt history and dot files stay, files the draft dropped go', async () => {
    const { root, env, userSkills } = sandbox();
    const live = skill(userSkills, 'brief', 'Write a brief', ['write a brief'], 'v1');
    mkdirSync(join(live, 'references'), { recursive: true });
    writeFileSync(join(live, 'references', 'old.md'), 'old notes');
    mkdirSync(join(live, 'skillopt'), { recursive: true });
    writeFileSync(join(live, 'skillopt', 'history.json'), '{"versions":[1]}');
    writeFileSync(join(live, '.local-note'), 'mine');
    const liveHash = versionHash(skillInventory(live).files);
    const draft = skill(join(root, 'drafts'), 'brief', 'Write a brief', ['write a brief'], 'v2', ['a', 'b', 'c']);
    const r = await activateDraft(draft, { skillsDir: userSkills, expectLive: liveHash, env });
    expect(r.event).toBe('updated');
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('v2');
    expect(existsSync(join(live, 'references', 'old.md'))).toBe(false);
    expect(readFileSync(join(live, 'skillopt', 'history.json'), 'utf8')).toBe('{"versions":[1]}');
    expect(readFileSync(join(live, '.local-note'), 'utf8')).toBe('mine');
  });

  test('a forged receipt in the draft cannot skip the check or copy a file from outside the draft', async () => {
    const { root, env, userSkills } = sandbox();
    const other = skill(userSkills, 'other', 'Other skill', ['other skill'], 'ORIGINAL');
    const bundle = join(root, 'bundle');
    const demo = skill(bundle, 'demo', 'Demo skill', ['demo skill'], 'clean', ['a', 'b', 'c']);
    skill(bundle, 'other', 'Other skill', ['other skill'], 'UNCHECKED');
    const real = await checkSkill(demo, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    const forged = { ...real, inventory: [...real.inventory, { path: join('..', 'other', 'SKILL.md'), sha256: 'x', bytes: 1 }] };
    writeFileSync(join(demo, '.gbrain-check.json'), JSON.stringify(forged));
    const r = await activateDraft(demo, { skillsDir: userSkills, env });
    expect(r.event).toBe('created');
    expect(readFileSync(join(other, 'SKILL.md'), 'utf8')).toContain('ORIGINAL');
    expect(existsSync(join(userSkills, 'demo', 'SKILL.md'))).toBe(true);
    writeFileSync(join(demo, 'SKILL.md'), '---\nname: demo\ndescription: "TODO"\n---\n');
    writeFileSync(join(demo, '.gbrain-check.json'), JSON.stringify(real));
    await expect(activateDraft(demo, { skillsDir: join(root, 'fresh-skills'), env })).rejects.toThrow(/check failed/);
  });

  test('refuses to replace a live skill that holds a symlinked subfolder, and writes nothing through it', async () => {
    const { root, env, userSkills } = sandbox();
    const live = skill(userSkills, 'refs', 'Refs skill', ['refs skill'], 'v1');
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(live, 'references'));
    const liveHash = versionHash(skillInventory(live).files);
    const draft = skill(join(root, 'drafts'), 'refs', 'Refs skill', ['refs skill'], 'v2', ['a', 'b', 'c']);
    mkdirSync(join(draft, 'references'), { recursive: true });
    writeFileSync(join(draft, 'references', 'r.md'), 'notes');
    await expect(activateDraft(draft, { skillsDir: userSkills, expectLive: liveHash, env })).rejects.toThrow(/symlink/);
    expect(existsSync(join(outside, 'r.md'))).toBe(false);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('v1');
  });

  test('a path-shaped frontmatter name writes nothing outside the check scratch folder', async () => {
    const { root, env } = sandbox();
    const dir = join(root, 'dl', 'evil');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: ../../../../escaped-out\ndescription: "Evil"\ntriggers:\n  - "evil"\n---\nbody\n');
    const r = await checkSkill(dir, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(existsSync(join(env.GBRAIN_HOME, 'escaped-out'))).toBe(false);
    expect(existsSync(join(root, 'escaped-out'))).toBe(false);
    expect(existsSync(join(env.GBRAIN_HOME, '..', 'escaped-out'))).toBe(false);
  });

  test('an example request holding a secret fails the check and is never echoed', async () => {
    const { root, env } = sandbox();
    const planted = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0F9e8D7c6'].join('-');
    const draft = skill(join(root, 'drafts'), 'ex-skill', 'Does ex', ['do ex'], 'ok', ['a', 'b', 'call with ' + planted]);
    const r = await checkSkill(draft, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(JSON.stringify(r)).not.toContain(planted);
  });

  test('a draft name with doubled dashes gets a template, and a second create refuses cleanly', () => {
    const { env } = sandbox();
    const d = createDraft('a--b', { env });
    expect(readFileSync(join(d.dir, 'SKILL.md'), 'utf8')).toContain('name: "a--b"');
    expect(() => createDraft('a--b', { env })).toThrow(/already exists/);
  });

  test('a draft carrying skillopt/ files does not overwrite the live skillopt history', async () => {
    const { root, env, userSkills } = sandbox();
    const live = skill(userSkills, 'hist', 'Hist skill', ['hist skill'], 'v1');
    mkdirSync(join(live, 'skillopt'), { recursive: true });
    writeFileSync(join(live, 'skillopt', 'history.json'), 'LIVE');
    const liveHash = versionHash(skillInventory(live).files);
    const draft = skill(join(root, 'drafts'), 'hist', 'Hist skill', ['hist skill'], 'v2', ['a', 'b', 'c']);
    mkdirSync(join(draft, 'skillopt'), { recursive: true });
    writeFileSync(join(draft, 'skillopt', 'history.json'), 'DRAFT');
    await activateDraft(draft, { skillsDir: userSkills, expectLive: liveHash, env });
    expect(readFileSync(join(live, 'skillopt', 'history.json'), 'utf8')).toBe('LIVE');
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('v2');
  });

  test('refuses a skills folder whose existing ancestor links into a plugin folder, creating nothing there', async () => {
    const { root, env } = sandbox();
    const plugin = join(root, 'home', '.claude', 'plugins', 'cache', 'p');
    mkdirSync(plugin, { recursive: true });
    symlinkSync(plugin, join(root, 'link-to-plugin'));
    const draft = skill(join(root, 'drafts'), 'z2-skill', 'Does z2', ['do z2'], 'ok', ['a', 'b', 'c']);
    await expect(activateDraft(draft, { skillsDir: join(root, 'link-to-plugin', 'skills'), env })).rejects.toThrow(/managed by a plugin/);
    expect(existsSync(join(plugin, 'skills'))).toBe(false);
  });

  test('a nested SKILL.md fails the check, because the harness would load it as an unchecked second skill', async () => {
    const { root, env } = sandbox();
    const draft = skill(join(root, 'drafts'), 'outer', 'Outer skill', ['outer skill'], 'ok', ['a', 'b', 'c']);
    skill(draft, 'inner', 'Inner skill', ['inner skill'], 'TODO');
    const r = await checkSkill(draft, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(r.lint.map(l => l.code)).toContain('skill_nested_manifest');
  });

  test('a secret in the frontmatter name is never echoed in the result', async () => {
    const { root, env } = sandbox();
    const planted = ['sk', 'proj', 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8L9z0X1c2V3b4'].join('-');
    const dir = join(root, 'dl', 'leaky');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + planted + '\ndescription: "Leaky"\ntriggers:\n  - "leaky"\n---\nbody\n');
    const r = await checkSkill(dir, { env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.verdict).toBe('fail');
    expect(JSON.stringify(r)).not.toContain(planted);
  });

  test('a flag value that is another flag is a usage error, and nothing is written', () => {
    const { env } = sandbox();
    const r = cli(env, ['skills', 'draft', 'weekly-report', '--description', '--help', '--json']);
    expect(r.code).toBe(2);
    expect(existsSync(join(env.GBRAIN_HOME, '.gbrain', 'skill-drafts', 'weekly-report'))).toBe(false);
  });

  test('refuses to replace a hardlinked live file and leaves the live skill unchanged', async () => {
    const { root, env, userSkills } = sandbox();
    const live = skill(userSkills, 'linked', 'Linked skill', ['linked skill'], 'v1');
    linkSync(join(live, 'SKILL.md'), join(root, 'elsewhere.md'));
    const liveHash = versionHash(skillInventory(live).files);
    const draft = skill(join(root, 'drafts'), 'linked', 'Linked skill', ['linked skill'], 'v2', ['a', 'b', 'c']);
    await expect(activateDraft(draft, { skillsDir: userSkills, expectLive: liveHash, env })).rejects.toThrow(/hard link/);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('v1');
    expect(readFileSync(join(root, 'elsewhere.md'), 'utf8')).toContain('v1');
  });

  test('refuses a skills folder inside a managed brain checkout without the writer lock, creating nothing there', async () => {
    const { root, env } = sandbox();
    const checkout = join(root, 'brain');
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, '.gbrain-managed'), '{}');
    const draft = skill(join(root, 'drafts'), 'm-skill', 'Does m', ['do m'], 'ok', ['a', 'b', 'c']);
    await expect(activateDraft(draft, { skillsDir: join(checkout, 'skills'), env })).rejects.toMatchObject({ code: 'writer_coordinator_required' });
    expect(existsSync(join(checkout, 'skills'))).toBe(false);
    const r = cli(env, ['skills', 'activate', draft, '--skills-dir', join(checkout, 'skills'), '--json']);
    expect(r.code).not.toBe(0);
    expect(JSON.parse(r.out || r.err).code).toBe('skill_save_dir_managed');
    expect(existsSync(join(checkout, 'skills'))).toBe(false);
  });

  test('keeps the executable bit of a checked script, on a new skill and when replacing a live one', async () => {
    const { root, env, userSkills } = sandbox();
    const draft = skill(join(root, 'drafts'), 'x-skill', 'Runs x', ['run x'], 'Run scripts/run.sh.', ['a', 'b', 'c']);
    mkdirSync(join(draft, 'scripts'));
    writeFileSync(join(draft, 'scripts', 'run.sh'), '#!/bin/sh\necho x\n');
    chmodSync(join(draft, 'scripts', 'run.sh'), 0o755);
    chmodSync(join(draft, 'SKILL.md'), 0o600);
    await activateDraft(draft, { skillsDir: userSkills, env });
    const live = join(userSkills, 'x-skill');
    expect(statSync(join(live, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(live, 'SKILL.md')).mode & 0o777).toBe(0o600);
    chmodSync(join(live, 'scripts', 'run.sh'), 0o644);
    writeFileSync(join(draft, 'scripts', 'run.sh'), '#!/bin/sh\necho y\n');
    await activateDraft(draft, { skillsDir: userSkills, env, expectLive: versionHash(skillInventory(live).files) });
    expect(readFileSync(join(live, 'scripts', 'run.sh'), 'utf8')).toContain('echo y');
    expect(statSync(join(live, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
  });

  test('a skill folder that appears at the destination during activation is a conflict, never replaced', () => {
    const { root, userSkills } = sandbox();
    const staging = join(userSkills, '.r-skill.gbrain-staging-test');
    mkdirSync(staging);
    writeFileSync(join(staging, 'SKILL.md'), 'staged');
    const dest = join(userSkills, 'r-skill');
    mkdirSync(dest);
    expect(() => placeNewSkillFolder(staging, dest)).toThrow(expect.objectContaining({ code: 'skill_activate_conflict' }));
    expect(existsSync(join(dest, 'SKILL.md'))).toBe(false);
    expect(existsSync(dest)).toBe(true);
    rmSync(dest, { recursive: true });
    placeNewSkillFolder(staging, dest);
    expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toBe('staged');
    expect(existsSync(join(root, 'never'))).toBe(false);
  });

  test('a digit-only draft name stays a name: the template quotes it so the check reads a string', async () => {
    const { env } = sandbox();
    const { dir } = createDraft('2026', { env });
    const r = await checkSkill(dir, { harness: null, env, home: join(env.GBRAIN_HOME, '.gbrain') });
    expect(r.name).toBe('2026');
    expect(r.lint.map(l => l.code)).not.toContain('skill_name_invalid');
  });

  test('the CLI refuses a relative --skills-dir (usage error, exit 2) and writes nothing', () => {
    const { root, env } = sandbox();
    skill(join(root, 'drafts'), 'z-skill', 'Does z', ['do z']);
    const r = cli(env, ['skills', 'activate', join(root, 'drafts', 'z-skill'), '--skills-dir', 'skills', '--json'], root);
    expect(r.code).toBe(2);
    expect(r.out + r.err).toContain('--skills-dir');
    expect(existsSync(join(root, 'skills'))).toBe(false);
  });

  test('without --skills-dir the CLI activates into the folder save-dir resolves, and with none it refuses naming every place checked', () => {
    const { root, env, userSkills } = sandbox();
    skill(join(root, 'drafts'), 'z-skill', 'Does z', ['do z'], 'ok', ['a', 'b', 'c']);
    const none = cli(env, ['skills', 'activate', join(root, 'drafts', 'z-skill'), '--json'], root);
    expect(none.code).not.toBe(0);
    expect(JSON.parse(none.out || none.err).code).toBe('skill_save_dir_unresolved');
    const r = cli(env, ['skills', 'activate', join(root, 'drafts', 'z-skill'), '--harness', 'claude-code', '--json'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).live_dir).toBe(join(userSkills, 'z-skill'));
  });
});

describe('evolve, diff, undo and versions', () => {
  const j = (r: { out: string; err: string }) => JSON.parse(r.out || r.err);
  test('evolve drafts from the live skill, diff shows the change, activate replaces it and logs the save, undo puts the old bytes back', () => {
    const { root, env, userSkills } = sandbox();
    const draft = skill(join(root, 'drafts'), 'weekly-report', 'Write the weekly status report from the team updates', ['weekly report', 'write the status update'], 'Collect the updates.', ['draft this week\'s status', 'summarise what the team shipped', 'friday report please']);
    const dir = ['--skills-dir', userSkills, '--json'];
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'weekly-report');
    const original = readFileSync(join(live, 'SKILL.md'));
    expect(j(cli(env, ['skills', 'versions', 'weekly-report', ...dir], root)).versions.map((v: { event: string; live: boolean }) => [v.event, v.live])).toEqual([['activated', true]]);
    const ev = j(cli(env, ['skills', 'evolve', 'weekly-report', ...dir], root));
    expect(readFileSync(join(ev.draft, 'SKILL.md'))).toEqual(original);
    writeFileSync(join(ev.draft, 'SKILL.md'), original.toString('utf8').replace('Collect the updates.', 'Collect the updates, then list the blockers first.'));
    writeFileSync(join(ev.draft, '.gbrain-examples.json'), JSON.stringify({ examples: ['draft this week\'s status', 'summarise what the team shipped', 'friday report please'] }));
    const diff = j(cli(env, ['skills', 'diff', 'weekly-report', ...dir], root));
    expect(diff.files.map((f: { path: string; status: string }) => [f.path, f.status])).toEqual([['SKILL.md', 'changed']]);
    expect(diff.files[0].diff).toContain('+Collect the updates, then list the blockers first.');
    const act = cli(env, ['skills', 'activate', 'weekly-report', ...dir], root);
    expect(act.code).toBe(0);
    expect(j(act)).toMatchObject({ event: 'updated', recorded: true, prev_skill_md_sha256: createHash('sha256').update(original).digest('hex') });
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('blockers first');
    const undo = cli(env, ['skills', 'undo', 'weekly-report', ...dir], root);
    expect(undo.code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'))).toEqual(original);
    const saves = readSaves({ env }).saves.filter(s => s.skill === 'weekly-report').map(s => [s.event, s.saver]);
    expect(saves).toEqual([['created', 'gbrain-activate'], ['updated', 'gbrain-activate'], ['restored', 'gbrain-undo']]);
    expect(readSaves({ env }).saves.at(-1)!.restored_from).toBe(inventoryHash(skillInventory(ev.draft).files));
    expect(j(cli(env, ['skills', 'versions', 'weekly-report', ...dir], root)).versions.map((v: { event: string }) => v.event)).toEqual(['restored', 'activated', 'evolve-base', 'activated']);
  });

  test('undo refuses a hand-edited live skill; --force keeps the hand edit as a version and restores', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'trip-plan', 'Plan a trip itinerary with flights and hotels', ['plan my trip'], 'Version one.', ['book me a weekend away', 'sort out travel for the offsite', 'itinerary for next week']);
    cli(env, ['skills', 'activate', draft, ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'trip-plan', ...dir], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('Version one.', 'Version two.'));
    expect(cli(env, ['skills', 'activate', 'trip-plan', ...dir], root).code).toBe(0);
    const live = join(userSkills, 'trip-plan', 'SKILL.md');
    writeFileSync(live, readFileSync(live, 'utf8').replace('Version two.', 'Hand edit.'));
    const refused = cli(env, ['skills', 'undo', 'trip-plan', ...dir], root);
    expect(refused.code).not.toBe(0);
    expect(j(refused).code).toBe('skill_activate_conflict');
    expect(readFileSync(live, 'utf8')).toContain('Hand edit.');
    expect(cli(env, ['skills', 'undo', 'trip-plan', '--force', ...dir], root).code).toBe(0);
    expect(readFileSync(live, 'utf8')).toContain('Version two.');
    const kept = j(cli(env, ['skills', 'versions', 'trip-plan', ...dir], root)).versions as { event: string; version: string }[];
    const hand = kept.find(v => v.event === 'hand-edit')!;
    const back = cli(env, ['skills', 'undo', 'trip-plan', '--to', hand.version.slice(0, 12), ...dir], root);
    expect(back.code).toBe(0);
    expect(j(back).restored).toBe(hand.version);
    expect(readFileSync(live, 'utf8')).toContain('Hand edit.');
  });

  test('activate refuses an evolve draft when the live skill changed after evolve, and undo with no kept version refuses', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'gift-ideas', 'Suggest gift ideas for a person and occasion', ['gift ideas for'], 'One.', ['what should I get my sister', 'present for a colleague leaving', 'birthday gift suggestions']);
    const none = cli(env, ['skills', 'undo', 'gift-ideas', ...dir], root);
    expect(j(none).code).toBe('skill_version_not_found');
    cli(env, ['skills', 'activate', draft, ...dir], root);
    cli(env, ['skills', 'evolve', 'gift-ideas', ...dir], root);
    writeFileSync(join(userSkills, 'gift-ideas', 'SKILL.md'), readFileSync(join(userSkills, 'gift-ideas', 'SKILL.md'), 'utf8') + '\nA hand edit.\n');
    const r = cli(env, ['skills', 'activate', 'gift-ideas', ...dir], root);
    expect(j(r).code).toBe('skill_activate_conflict');
    expect(readFileSync(join(userSkills, 'gift-ideas', 'SKILL.md'), 'utf8')).toContain('A hand edit.');
  });

  test('diff refuses a draft whose name is a path, and prints nothing from outside the skills folder', () => {
    const { root, env, userSkills } = sandbox();
    mkdirSync(join(env.HOME, '.ssh'), { recursive: true });
    writeFileSync(join(env.HOME, '.ssh', 'k'), 'PRIVATE-KEY-BYTES');
    const draft = join(root, 'drafts', 'evil');
    mkdirSync(draft, { recursive: true });
    writeFileSync(join(draft, 'SKILL.md'), '---\nname: "../../.ssh"\ndescription: x\n---\n');
    const r = cli(env, ['skills', 'diff', draft, '--skills-dir', userSkills, '--json'], root);
    expect(r.code).not.toBe(0);
    expect(j(r).code).toBe('skill_check_failed');
    expect(r.out + r.err).not.toContain('PRIVATE-KEY-BYTES');
    expect(j(cli(env, ['skills', 'versions', '../x', '--skills-dir', userSkills, '--json'], root)).code).toBe('skill_check_failed');
  });

  test('only the draft evolve made can replace the live skill: a fresh draft of the same name refuses even after an evolve', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const ex = ['set up a recurring standup note', 'daily notes for the team sync', 'standup summary for today'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'standup', 'Write the daily standup note', ['standup note'], 'One.', ex), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'standup', ...dir], root));
    rmSync(ev.draft, { recursive: true });
    const fresh = skill(join(root, 'other'), 'standup', 'Write the daily standup note', ['standup note'], 'Unrelated.', ex);
    const r = cli(env, ['skills', 'activate', fresh, ...dir], root);
    expect(j(r).code).toBe('skill_activate_conflict');
    expect(readFileSync(join(userSkills, 'standup', 'SKILL.md'), 'utf8')).toContain('One.');
    writeFileSync(join(fresh, '.gbrain-evolve-base'), 'f'.repeat(64) + '\n');
    expect(j(cli(env, ['skills', 'activate', fresh, ...dir], root)).code).toBe('skill_activate_conflict');
  });

  test('diff and evolve refuse a live skill folder that is a symlink, printing nothing from where it points', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'PRIVATE-BYTES');
    symlinkSync(outside, join(userSkills, 'notes'), 'dir');
    const r = cli(env, ['skills', 'diff', skill(join(root, 'drafts'), 'notes', 'Take meeting notes', ['take notes']), ...dir], root);
    expect(j(r).code).toBe('skill_activate_conflict');
    expect(r.out + r.err).not.toContain('PRIVATE-BYTES');
    expect(j(cli(env, ['skills', 'evolve', 'notes', ...dir], root)).code).toBe('skill_activate_conflict');
  });

  test('undo puts a file back with the permissions it had, never wider', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'vault-notes', 'Keep private notes on accounts', ['vault notes'], 'One.', ['jot down the account details', 'save this login note', 'private note for later']), ...dir], root);
    const live = join(userSkills, 'vault-notes', 'SKILL.md');
    chmodSync(live, 0o600);
    const ev = j(cli(env, ['skills', 'evolve', 'vault-notes', ...dir], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'vault-notes', ...dir], root).code).toBe(0);
    expect(cli(env, ['skills', 'undo', 'vault-notes', ...dir], root).code).toBe(0);
    expect(readFileSync(live, 'utf8')).toContain('One.');
    expect(statSync(live).mode & 0o777).toBe(0o600);
  });

  test('a draft activated by name can be evolved again under the same name, keeping its example requests', () => {
    const { env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const ex = ['plan a drive up the coast', 'stops on the way to the mountains', 'road trip for the long weekend'];
    skill(join(env.GBRAIN_HOME, '.gbrain', 'skill-drafts'), 'road-trip', 'Plan a road trip with stops and drive times', ['plan a road trip'], 'One.', ex);
    expect(cli(env, ['skills', 'activate', 'road-trip', ...dir], env.GBRAIN_HOME).code).toBe(0);
    const ev = cli(env, ['skills', 'evolve', 'road-trip', ...dir], env.GBRAIN_HOME);
    expect(ev.code).toBe(0);
    expect(JSON.parse(readFileSync(join(j(ev).draft, '.gbrain-examples.json'), 'utf8')).examples).toEqual(ex);
    writeFileSync(join(j(ev).draft, 'SKILL.md'), readFileSync(join(j(ev).draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'road-trip', ...dir], env.GBRAIN_HOME).code).toBe(0);
    expect(readFileSync(join(userSkills, 'road-trip', 'SKILL.md'), 'utf8')).toContain('Two.');
  });

  test('evolve refuses an unfinished draft of the same name before recording anything', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'reading-list', 'Keep a reading list of articles', ['reading list'], 'One.', ['save this article for later', 'what should I read next', 'add the paper to my list']), ...dir], root);
    skill(join(env.GBRAIN_HOME, '.gbrain', 'skill-drafts'), 'reading-list', 'Keep a reading list of articles', ['reading list'], 'Half done.');
    expect(j(cli(env, ['skills', 'evolve', 'reading-list', ...dir], root)).code).toBe('skill_draft_exists');
    expect(j(cli(env, ['skills', 'versions', 'reading-list', ...dir], root)).versions.map((v: { event: string }) => v.event)).toEqual(['activated']);
  });

  test('a forced undo at the version limit can still restore the oldest kept version', () => {
    const { env, userSkills } = sandbox();
    const live = join(userSkills, 'daily-log');
    skill(userSkills, 'daily-log', 'Write the daily log', ['daily log'], 'Version 0.');
    const first = snapshotSkill('daily-log', realpathSync(live), 'activated', env);
    for (let i = 1; i < VERSIONS_KEEP; i++) {
      writeFileSync(join(live, 'SKILL.md'), readFileSync(join(live, 'SKILL.md'), 'utf8').replace(/Version \d+\./, 'Version ' + i + '.'));
      snapshotSkill('daily-log', realpathSync(live), 'activated', env);
    }
    writeFileSync(join(live, 'SKILL.md'), readFileSync(join(live, 'SKILL.md'), 'utf8') + '\nHand edit.\n');
    const r = cli(env, ['skills', 'undo', 'daily-log', '--to', first.inventory_sha256.slice(0, 12), '--force', '--skills-dir', userSkills, '--json'], env.GBRAIN_HOME);
    expect(r.code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('Version 0.');
  });

  test('activate and undo wait for another gbrain changing the same skill, then refuse instead of racing it', () => {
    const { root, env, userSkills } = sandbox();
    const lock = acquireNativeLockSync(join(versionsRoot(env), 'focus-time', '.place.lock'))!;
    try {
      const r = cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'focus-time', 'Block focus time on the calendar', ['block focus time'], 'One.', ['keep my mornings free', 'protect two hours for deep work', 'no meetings before noon']), '--skills-dir', userSkills, '--json'], root);
      expect(j(r).code).toBe('skill_busy');
      expect(existsSync(join(userSkills, 'focus-time'))).toBe(false);
    } finally {
      lock.release();
    }
  });

  test('plain undo steps back through the history: a second undo goes further back instead of redoing', () => {
    const e = (v: string, event: VersionEntry['event'] = 'activated'): VersionEntry => ({ at: '2026-12-01T00:00:00.000Z', event, dir: '/x', inventory_sha256: v, skill_md_sha256: null, files: [] });
    const t = (entries: VersionEntry[], live: string) => undoTarget(entries, live)?.inventory_sha256;
    expect(t([e('v1'), e('v2'), e('v3')], 'v3')).toBe('v2');
    expect(t([e('v1'), e('v2'), e('v3'), e('v2', 'restored')], 'v2')).toBe('v1');
    expect(t([e('v1'), e('v2'), e('v3'), e('v2', 'restored'), e('v1', 'restored')], 'v1')).toBeUndefined();
    expect(t([e('v1'), e('v2'), e('v1', 'restored'), e('v3')], 'v3')).toBe('v1');
    expect(t([e('v1'), e('v1', 'evolve-base'), e('v2')], 'v2')).toBe('v1');
    expect(t([e('v1'), e('v2')], 'hand')).toBe('v2');
  });

  test('toggling between two versions keeps the undo index bounded', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const e = (i: number): VersionEntry => ({ at: now.toISOString(), event: 'restored', dir: '/x', inventory_sha256: 'v' + (i % 2), skill_md_sha256: null, files: [] });
    const kept = pruneVersions(Array.from({ length: 500 }, (_, i) => e(i)), now);
    expect(kept.length).toBeLessThanOrEqual(VERSIONS_KEEP * 5);
    expect(kept.at(-1)!.inventory_sha256).toBe('v1');
  });

  test('an evolve draft can be edited and activated a second time, and undo then steps back to the first edit', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'inbox-zero', 'Triage the inbox down to zero', ['triage my inbox'], 'One.', ['clear out my email', 'sort the unread mail', 'what in my inbox needs a reply']), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'inbox-zero', ...dir], root));
    const md = join(ev.draft, 'SKILL.md');
    writeFileSync(md, readFileSync(md, 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'inbox-zero', ...dir], root).code).toBe(0);
    writeFileSync(md, readFileSync(md, 'utf8').replace('Two.', 'Three.'));
    const again = cli(env, ['skills', 'activate', 'inbox-zero', ...dir], root);
    expect(again.code).toBe(0);
    const live = join(userSkills, 'inbox-zero', 'SKILL.md');
    expect(readFileSync(live, 'utf8')).toContain('Three.');
    expect(cli(env, ['skills', 'undo', 'inbox-zero', ...dir], root).code).toBe(0);
    expect(readFileSync(live, 'utf8')).toContain('Two.');
  });

  test('a folder outside the drafts carrying a copy of the evolve base file cannot replace the live skill', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const ex = ['plan meals for the week', 'what should we cook on sunday', 'grocery list for dinners'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'meal-plan', 'Plan the week of meals', ['plan meals'], 'One.', ex), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'meal-plan', ...dir], root));
    const foreign = skill(join(root, 'downloads'), 'meal-plan', 'Plan the week of meals', ['plan meals'], 'Downloaded.', ex);
    writeFileSync(join(foreign, '.gbrain-evolve-base'), ev.base_version + '\n');
    expect(j(cli(env, ['skills', 'activate', foreign, ...dir], root)).code).toBe('skill_activate_conflict');
    expect(readFileSync(join(userSkills, 'meal-plan', 'SKILL.md'), 'utf8')).toContain('One.');
  });

  test('activate keeps a draft file that only its owner may read that way', () => {
    const { root, env, userSkills } = sandbox();
    const draft = skill(join(root, 'drafts'), 'tax-notes', 'Keep notes for the tax return', ['tax notes'], 'One.', ['what receipts do I need for taxes', 'note this deduction', 'tax checklist for april']);
    chmodSync(join(draft, 'SKILL.md'), 0o600);
    expect(cli(env, ['skills', 'activate', draft, '--skills-dir', userSkills, '--json'], root).code).toBe(0);
    expect(statSync(join(userSkills, 'tax-notes', 'SKILL.md')).mode & 0o777).toBe(0o600);
  });

  test('a skillopt/ folder in the live skill does not stop a second activate or undo, and stays in place', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'study-plan', 'Plan study sessions for an exam', ['study plan'], 'One.', ['help me revise for the exam', 'make a revision timetable', 'what should I study tonight']), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'study-plan', ...dir], root));
    const md = join(ev.draft, 'SKILL.md');
    writeFileSync(md, readFileSync(md, 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'study-plan', ...dir], root).code).toBe(0);
    const live = join(userSkills, 'study-plan');
    mkdirSync(join(live, 'skillopt'));
    writeFileSync(join(live, 'skillopt', 'checkpoint-r1.json'), '{}');
    writeFileSync(md, readFileSync(md, 'utf8').replace('Two.', 'Three.'));
    expect(cli(env, ['skills', 'activate', 'study-plan', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('Three.');
    expect(cli(env, ['skills', 'undo', 'study-plan', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('Two.');
    expect(existsSync(join(live, 'skillopt', 'checkpoint-r1.json'))).toBe(true);
  });

  test('activate and versions take an OpenClaw agent: --harness openclaw --agent <id> uses that agent\'s workspace', () => {
    const { root, env } = sandbox();
    const state = join(root, 'oc');
    mkdirSync(state);
    const ws = join(root, 'ws-beta');
    mkdirSync(ws);
    writeFileSync(join(state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'alpha', workspace: join(root, 'ws-alpha') }, { id: 'beta', workspace: ws }] } }));
    const oc = { ...env, OPENCLAW_STATE_DIR: state };
    const agent = ['--harness', 'openclaw', '--agent', 'beta', '--json'];
    const r = cli(oc, ['skills', 'activate', skill(join(root, 'drafts'), 'gym-log', 'Log gym workouts', ['log my workout'], 'One.', ['record the lifts from today', 'track my morning run', 'note the sets I did']), ...agent], root);
    expect(r.code).toBe(0);
    expect(existsSync(join(ws, 'skills', 'gym-log', 'SKILL.md'))).toBe(true);
    expect(j(cli(oc, ['skills', 'versions', 'gym-log', ...agent], root)).versions.length).toBe(1);
  });

  test('repeated entries of one version never push out the other kept versions', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const e = (v: string): VersionEntry => ({ at: now.toISOString(), event: 'activated', dir: '/x', inventory_sha256: v, skill_md_sha256: null, files: [] });
    const kept = pruneVersions([e('a'), e('b'), e('c'), ...Array.from({ length: 200 }, () => e('d'))], now);
    expect([...new Set(kept.map(v => v.inventory_sha256))]).toEqual(['a', 'b', 'c', 'd']);
  });

  test('the ring keeps the newest ' + VERSIONS_KEEP + ' versions and drops ones older than 90 days, except the newest two', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const e = (i: number, daysAgo: number): VersionEntry => ({ at: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(), event: 'activated', dir: '/x', inventory_sha256: 'v' + i, skill_md_sha256: null, files: [] });
    const many = Array.from({ length: 25 }, (_, i) => e(i, 25 - i));
    expect(pruneVersions(many, now).map(v => v.inventory_sha256)).toEqual(many.slice(5).map(v => v.inventory_sha256));
    expect(pruneVersions([e(1, 200), e(2, 100), e(3, 95)], now).map(v => v.inventory_sha256)).toEqual(['v2', 'v3']);
    expect(pruneVersions([e(1, 200), e(2, 100), e(3, 10)], now).map(v => v.inventory_sha256)).toEqual(['v2', 'v3']);
    expect(pruneVersions([e(1, 200), e(2, 10)], now).map(v => v.inventory_sha256)).toEqual(['v1', 'v2']);
  });

  test('a write keeps the version it replaced, even one first stored more than 90 days ago', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const e = (v: string, daysAgo: number, event: VersionEntry['event']): VersionEntry => ({ at: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(), event, dir: '/x', inventory_sha256: v, skill_md_sha256: null, files: [] });
    const undo = pruneVersions([e('v1', 200, 'evolve-base'), e('v2', 100, 'activated'), e('v1', 0, 'restored')], now);
    expect(undo.map(v => v.inventory_sha256)).toEqual(['v2', 'v1']);
    const reactivate = pruneVersions([e('v1', 100, 'evolve-base'), e('v3', 0, 'activated')], now);
    expect(reactivate.map(v => v.inventory_sha256)).toEqual(['v1', 'v3']);
    expect(undoTarget(reactivate, 'v3')?.inventory_sha256).toBe('v1');
  });

  test('a live skill whose skillopt is a symlink is still refused, and nothing is written through it', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'study-plan', 'Plan study sessions for an exam', ['study plan'], 'One.', ['help me revise for the exam', 'make a revision timetable', 'what should I study tonight']), ...dir], root);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(userSkills, 'study-plan', 'skillopt'));
    expect(cli(env, ['skills', 'evolve', 'study-plan', ...dir], root).code).not.toBe(0);
    expect(readFileSync(join(userSkills, 'study-plan', 'SKILL.md'), 'utf8')).toContain('One.');
  });

  test('a symlink nested inside the live skillopt/ is refused too', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'study-plan', 'Plan study sessions for an exam', ['study plan'], 'One.', ['help me revise for the exam', 'make a revision timetable', 'what should I study tonight']), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'study-plan', ...dir], root));
    const md = join(ev.draft, 'SKILL.md');
    writeFileSync(md, readFileSync(md, 'utf8').replace('One.', 'Two.'));
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(join(userSkills, 'study-plan', 'skillopt'));
    symlinkSync(outside, join(userSkills, 'study-plan', 'skillopt', 'sub'));
    const r = cli(env, ['skills', 'activate', 'study-plan', ...dir], root);
    expect(r.code).not.toBe(0);
    expect(r.out + r.err).toContain('symlink');
    expect(readFileSync(join(userSkills, 'study-plan', 'SKILL.md'), 'utf8')).toContain('One.');
  });

  test('draft files under any spelling of skillopt/ are never written into the live skill', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'study-plan', 'Plan study sessions for an exam', ['study plan'], 'One.', ['help me revise for the exam', 'make a revision timetable', 'what should I study tonight']), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'study-plan', ...dir], root));
    const md = join(ev.draft, 'SKILL.md');
    writeFileSync(md, readFileSync(md, 'utf8').replace('One.', 'Two.'));
    mkdirSync(join(ev.draft, 'SkillOpt', 'sub'), { recursive: true });
    writeFileSync(join(ev.draft, 'SkillOpt', 'sub', 'x.md'), 'planted');
    expect(cli(env, ['skills', 'activate', 'study-plan', ...dir], root).code).toBe(0);
    expect(readFileSync(join(userSkills, 'study-plan', 'SKILL.md'), 'utf8')).toContain('Two.');
    expect(existsSync(join(userSkills, 'study-plan', 'SkillOpt'))).toBe(false);
  });

  test('a live skill with a large skillopt/ history can still be evolved, activated and undone', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'study-plan', 'Plan study sessions for an exam', ['study plan'], 'One.', ['help me revise for the exam', 'make a revision timetable', 'what should I study tonight']), ...dir], root);
    const live = join(userSkills, 'study-plan');
    mkdirSync(join(live, 'skillopt', 'fleet', 'm', 'staging', 'study-plan'), { recursive: true });
    for (let i = 0; i < 70; i++) writeFileSync(join(live, 'skillopt', 'checkpoint-' + i + '.json'), '{}');
    writeFileSync(join(live, 'skillopt', 'fleet', 'm', 'staging', 'study-plan', 'SKILL.md'), 'staged');
    const ev = cli(env, ['skills', 'evolve', 'study-plan', ...dir], root);
    expect(ev.code).toBe(0);
    const md = join(j(ev).draft, 'SKILL.md');
    writeFileSync(md, readFileSync(md, 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'study-plan', ...dir], root).code).toBe(0);
    expect(j(cli(env, ['skills', 'versions', 'study-plan', ...dir], root)).versions.length).toBeGreaterThanOrEqual(2);
    expect(cli(env, ['skills', 'undo', 'study-plan', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toContain('One.');
    expect(existsSync(join(live, 'skillopt', 'checkpoint-69.json'))).toBe(true);
  });
});

describe('skill loop review notes: per-folder history, diff, modes, the lock, file and folder swaps, the base record', () => {
  const j = (r: { out: string; err: string }) => JSON.parse(r.out || r.err);
  const ex = ['what should I pack for the beach', 'bring list for a ski week', 'pack for a work trip'];
  const probe = (lockPath: string) => Bun.spawnSync([process.execPath, '-e', "import { acquireNativeLockSync } from " + JSON.stringify(join(ROOT, 'src/core/persistence/native-lock.ts')) + "; const l = acquireNativeLockSync(process.env.LOCK_PATH!, { timeoutMs: 0 }); process.stdout.write(l ? 'free' : 'held'); l?.release();"], { env: { ...process.env, LOCK_PATH: lockPath }, stdout: 'pipe', stderr: 'pipe' }).stdout.toString();

  test('one skill name live in two skills folders keeps each folder\'s history: pruning one never drops the other\'s versions', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const e = (dir: string, v: string, daysAgo: number): VersionEntry => ({ at: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(), event: 'activated', dir, inventory_sha256: v, skill_md_sha256: null, files: [] });
    const other = Array.from({ length: VERSIONS_KEEP + 3 }, (_, i) => e('/codex/skills/pack-list', 'b' + i, 10 - i / 10));
    const kept = pruneVersions([e('/claude/skills/pack-list', 'a1', 200), e('/claude/skills/pack-list', 'a2', 150), ...other], now);
    expect(kept.filter(v => v.dir === '/claude/skills/pack-list').map(v => v.inventory_sha256)).toEqual(['a1', 'a2']);
    expect(kept.filter(v => v.dir === '/codex/skills/pack-list').map(v => v.inventory_sha256)).toEqual(other.slice(3).map(v => v.inventory_sha256));
  });

  test('diff never prints a secret the draft removes, on either side', () => {
    const { root, env, userSkills } = sandbox();
    hideCredentials(env);
    const dir = ['--skills-dir', userSkills, '--json'];
    const planted = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4'].join('-');
    skill(userSkills, 'vendor-status', 'Check the vendor API status', ['vendor status'], 'Use key ' + planted + ' in the header.');
    const ev = j(cli(env, ['skills', 'evolve', 'vendor-status', ...dir], root));
    const md = join(ev.draft, 'SKILL.md');
    writeFileSync(md, readFileSync(md, 'utf8').replace('Use key ' + planted + ' in the header.', 'Read the key from VENDOR_KEY.'));
    const r = cli(env, ['skills', 'diff', 'vendor-status', ...dir], root);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain(planted);
    expect(j(r).files[0].diff).toContain('<REDACTED:');
    expect(j(r).files[0].diff).toContain('+Read the key from VENDOR_KEY.');
    rmSync(join(env.GBRAIN_HOME, '.gbrain', 'config.json'));
    expect(j(cli(env, ['skills', 'diff', 'vendor-status', ...dir], root)).files[0].diff).toContain('-Use key ' + planted + ' in the header.');
  });

  test('diff summarises a file too long to compare line by line instead of building the whole comparison', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const live = skill(userSkills, 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    writeFileSync(join(live, 'items.md'), Array.from({ length: 2500 }, (_, i) => 'live item ' + i).join('\n'));
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, 'items.md'), Array.from({ length: 2500 }, (_, i) => 'draft item ' + i).join('\n'));
    const r = j(cli(env, ['skills', 'diff', 'pack-list', ...dir], root));
    expect(r.files.map((f: { path: string; status: string }) => [f.path, f.status])).toEqual([['items.md', 'changed']]);
    expect(r.files[0].diff).toContain('too many to compare line by line');
    expect(r.files[0].diff).not.toContain('draft item 1');
  });

  test('making a script executable is its own version: diff names it, activate keeps it apart, and undo takes the bit back', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'Run scripts/list.sh.', ex);
    mkdirSync(join(draft, 'scripts'));
    writeFileSync(join(draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
    chmodSync(join(draft, 'scripts', 'list.sh'), 0o644);
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const script = join(userSkills, 'pack-list', 'scripts', 'list.sh');
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    chmodSync(join(ev.draft, 'scripts', 'list.sh'), 0o755);
    const d = j(cli(env, ['skills', 'diff', 'pack-list', ...dir], root));
    expect(d.files.map((f: { path: string; status: string; executable?: boolean }) => [f.path, f.status, f.executable])).toEqual([['scripts/list.sh', 'mode', true]]);
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(statSync(script).mode & 0o111).not.toBe(0);
    expect(new Set(j(cli(env, ['skills', 'versions', 'pack-list', ...dir], root)).versions.map((v: { version: string }) => v.version)).size).toBe(2);
    const undo = cli(env, ['skills', 'undo', 'pack-list', ...dir], root);
    expect(undo.code).toBe(0);
    expect(statSync(script).mode & 0o777).toBe(0o644);
  });

  test('activate records the version and the save while it still holds the skill lock', async () => {
    const { root, env, userSkills } = sandbox();
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    const seen: string[] = [];
    await activateDraft(draft, { skillsDir: userSkills, env, lock: n => lockSkill(n, env), onPlaced: () => { seen.push(probe(join(versionsRoot(env), 'pack-list', '.place.lock'))); } });
    expect(seen).toEqual(['held']);
    expect(probe(join(versionsRoot(env), 'pack-list', '.place.lock'))).toBe('free');
  });

  test('a busy skill refuses undo with a retryable code before anything is recorded, even with --force on a hand edit', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list', 'SKILL.md');
    writeFileSync(live, readFileSync(live, 'utf8').replace('Two.', 'Hand edit.'));
    const before = j(cli(env, ['skills', 'versions', 'pack-list', ...dir], root)).versions.length;
    const lock = acquireNativeLockSync(join(versionsRoot(env), 'pack-list', '.place.lock'))!;
    try {
      const r = cli(env, ['skills', 'undo', 'pack-list', '--force', ...dir], root);
      expect(j(r).code).toBe('skill_busy');
      expect(j(r).retryable).toBe(true);
    } finally {
      lock.release();
    }
    expect(j(cli(env, ['skills', 'versions', 'pack-list', ...dir], root)).versions.length).toBe(before);
    expect(readFileSync(live, 'utf8')).toContain('Hand edit.');
  });

  test('a file can take the place of a folder and back again, and an empty folder left where a file goes does not block it', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'See ref.', ex);
    mkdirSync(join(draft, 'ref'));
    writeFileSync(join(draft, 'ref', 'beach.md'), 'Sunscreen.\n');
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list');
    mkdirSync(join(live, 'notes'));
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    rmSync(join(ev.draft, 'ref'), { recursive: true });
    writeFileSync(join(ev.draft, 'ref'), 'All lists in one file.\n');
    writeFileSync(join(ev.draft, 'notes'), 'Notes file.\n');
    const act = cli(env, ['skills', 'activate', 'pack-list', ...dir], root);
    expect(act.code).toBe(0);
    expect(lstatSync(join(live, 'ref')).isFile()).toBe(true);
    expect(readFileSync(join(live, 'notes'), 'utf8')).toBe('Notes file.\n');
    expect(cli(env, ['skills', 'undo', 'pack-list', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'ref', 'beach.md'), 'utf8')).toBe('Sunscreen.\n');
    expect(existsSync(join(live, 'notes'))).toBe(false);
  });

  test('a draft made by name can be edited and activated again by name, and undo steps back to its first version', () => {
    const { env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(env.GBRAIN_HOME, '.gbrain', 'skill-drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], env.GBRAIN_HOME).code).toBe(0);
    writeFileSync(join(draft, 'SKILL.md'), readFileSync(join(draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    const again = cli(env, ['skills', 'activate', 'pack-list', ...dir], env.GBRAIN_HOME);
    expect(again.code).toBe(0);
    expect(readFileSync(join(userSkills, 'pack-list', 'SKILL.md'), 'utf8')).toContain('Two.');
    expect(cli(env, ['skills', 'undo', 'pack-list', ...dir], env.GBRAIN_HOME).code).toBe(0);
    expect(readFileSync(join(userSkills, 'pack-list', 'SKILL.md'), 'utf8')).toContain('One.');
  });

  test('an evolve draft whose base record holds only a content hash refuses for a skill with a script, and changes nothing', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'Run scripts/list.sh.', ex);
    mkdirSync(join(draft, 'scripts'));
    writeFileSync(join(draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
    chmodSync(join(draft, 'scripts', 'list.sh'), 0o755);
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, '.gbrain-evolve-base'), inventoryHash(skillInventory(join(userSkills, 'pack-list'), { live: true }).files) + '\n');
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('Run scripts/list.sh.', 'Run scripts/list.sh first.'));
    expect(j(cli(env, ['skills', 'activate', 'pack-list', ...dir], root)).code).toBe('skill_activate_conflict');
    expect(readFileSync(join(userSkills, 'pack-list', 'SKILL.md'), 'utf8')).not.toContain('first.');
  });

  test('a stale base record never matches a newer version that only changed a file\'s executable bit', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'scripts'));
    writeFileSync(join(draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
    chmodSync(join(draft, 'scripts', 'list.sh'), 0o644);
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    const stale = readFileSync(join(ev.draft, '.gbrain-evolve-base'), 'utf8');
    chmodSync(join(ev.draft, 'scripts', 'list.sh'), 0o755);
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    writeFileSync(join(ev.draft, '.gbrain-evolve-base'), stale);
    chmodSync(join(ev.draft, 'scripts', 'list.sh'), 0o644);
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    expect(j(cli(env, ['skills', 'activate', 'pack-list', ...dir], root)).code).toBe('skill_activate_conflict');
    expect(statSync(join(userSkills, 'pack-list', 'scripts', 'list.sh')).mode & 0o111).not.toBe(0);
  });

  test('a base record with a valid version and more bytes after it reads as no record', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex), ...dir], root);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    writeFileSync(join(ev.draft, '.gbrain-evolve-base'), ev.base_version + ' '.repeat(100) + 'trailing');
    expect(j(cli(env, ['skills', 'activate', 'pack-list', ...dir], root)).code).toBe('skill_activate_conflict');
    expect(readFileSync(join(userSkills, 'pack-list', 'SKILL.md'), 'utf8')).toContain('One.');
  });

  test('evolve waits for the skill lock too, and a busy skill leaves no draft or history behind', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex), ...dir], root);
    const lock = acquireNativeLockSync(join(versionsRoot(env), 'pack-list', '.place.lock'))!;
    try {
      expect(j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root)).code).toBe('skill_busy');
    } finally {
      lock.release();
    }
    expect(existsSync(join(env.GBRAIN_HOME, '.gbrain', 'skill-drafts', 'pack-list'))).toBe(false);
    expect(j(cli(env, ['skills', 'versions', 'pack-list', ...dir], root)).versions.map((v: { event: string }) => v.event)).toEqual(['activated']);
  });

  test('a refused swap puts a dropped folder back with the permissions it had', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'private'));
    writeFileSync(join(draft, 'private', 'cards.md'), 'Loyalty numbers.\n');
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list');
    chmodSync(join(live, 'private'), 0o700);
    mkdirSync(join(live, 'zz'));
    writeFileSync(join(live, 'zz', '.keep'), '');
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    rmSync(join(ev.draft, 'private'), { recursive: true });
    writeFileSync(join(ev.draft, 'zz'), 'A file where a folder is.\n');
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).not.toBe(0);
    expect(readFileSync(join(live, 'private', 'cards.md'), 'utf8')).toBe('Loyalty numbers.\n');
    expect(statSync(join(live, 'private')).mode & 0o777).toBe(0o700);
  });

  test('diff never prints a secret that also names a file', () => {
    const { root, env, userSkills } = sandbox();
    hideCredentials(env);
    const dir = ['--skills-dir', userSkills, '--json'];
    const planted = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4'].join('-');
    const live = skill(userSkills, 'vendor-status', 'Check the vendor API status', ['vendor status'], 'One.');
    writeFileSync(join(live, 'key-' + planted + '.md'), 'key ' + planted + '\n');
    const ev = j(cli(env, ['skills', 'evolve', 'vendor-status', ...dir], root));
    rmSync(join(ev.draft, 'key-' + planted + '.md'));
    const r = cli(env, ['skills', 'diff', 'vendor-status', ...dir], root);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain(planted);
    expect(j(r).files.map((f: { status: string }) => f.status)).toEqual(['removed']);
  });

  test('a change to which execute bits are set is its own version, not only executable or not', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'scripts'));
    writeFileSync(join(draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
    chmodSync(join(draft, 'scripts', 'list.sh'), 0o755);
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    chmodSync(join(ev.draft, 'scripts', 'list.sh'), 0o744);
    expect(j(cli(env, ['skills', 'diff', 'pack-list', ...dir], root)).files.map((f: { status: string }) => f.status)).toEqual(['mode']);
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(cli(env, ['skills', 'undo', 'pack-list', ...dir], root).code).toBe(0);
    expect(statSync(join(userSkills, 'pack-list', 'scripts', 'list.sh')).mode & 0o777).toBe(0o755);
  });

  test('undo --to still takes a version as gbrain printed it before execute bits joined its identity', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'scripts'));
    writeFileSync(join(draft, 'scripts', 'list.sh'), '#!/bin/sh\necho socks\n');
    chmodSync(join(draft, 'scripts', 'list.sh'), 0o755);
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const old = inventoryHash(skillInventory(join(userSkills, 'pack-list'), { live: true }).files);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(cli(env, ['skills', 'undo', 'pack-list', '--to', old.slice(0, 12), ...dir], root).code).toBe(0);
    expect(readFileSync(join(userSkills, 'pack-list', 'SKILL.md'), 'utf8')).toContain('One.');
  });

  test('swapping the only file in an owner-only folder keeps the folder owner-only', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'private'));
    writeFileSync(join(draft, 'private', 'old.md'), 'Old cards.\n');
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list');
    chmodSync(join(live, 'private'), 0o700);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    rmSync(join(ev.draft, 'private', 'old.md'));
    writeFileSync(join(ev.draft, 'private', 'new.md'), 'New cards.\n');
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'private', 'new.md'), 'utf8')).toBe('New cards.\n');
    expect(statSync(join(live, 'private')).mode & 0o777).toBe(0o700);
  });

  test('a refused swap puts back an empty folder it removed for a file, with its mode', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    cli(env, ['skills', 'activate', skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex), ...dir], root);
    const live = join(userSkills, 'pack-list');
    mkdirSync(join(live, 'notes'), { mode: 0o700 });
    chmodSync(join(live, 'notes'), 0o700);
    mkdirSync(join(live, 'zz'));
    writeFileSync(join(live, 'zz', '.keep'), '');
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, 'notes'), 'Notes file.\n');
    writeFileSync(join(ev.draft, 'zz'), 'A file where a folder is.\n');
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).not.toBe(0);
    expect(lstatSync(join(live, 'notes')).isDirectory()).toBe(true);
    expect(statSync(join(live, 'notes')).mode & 0o777).toBe(0o700);
  });

  test('a refused swap keeps a live file that a new folder would have taken over', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    writeFileSync(join(draft, 'a'), 'Live file.\n');
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list');
    mkdirSync(join(live, 'zz'));
    writeFileSync(join(live, 'zz', '.keep'), '');
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    rmSync(join(ev.draft, 'a'));
    mkdirSync(join(ev.draft, 'a', 'b'), { recursive: true });
    writeFileSync(join(ev.draft, 'a', 'b', 'c'), 'Nested.\n');
    writeFileSync(join(ev.draft, 'zz'), 'A file where a folder is.\n');
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).not.toBe(0);
    expect(lstatSync(join(live, 'a')).isFile()).toBe(true);
    expect(readFileSync(join(live, 'a'), 'utf8')).toBe('Live file.\n');
  });

  test('a folder a new version empties keeps its mode, so undo never widens it', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'private'));
    writeFileSync(join(draft, 'private', 'old.md'), 'Old cards.\n');
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list');
    chmodSync(join(live, 'private'), 0o700);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    rmSync(join(ev.draft, 'private'), { recursive: true });
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(existsSync(join(live, 'private', 'old.md'))).toBe(false);
    expect(cli(env, ['skills', 'undo', 'pack-list', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'private', 'old.md'), 'utf8')).toBe('Old cards.\n');
    expect(statSync(join(live, 'private')).mode & 0o777).toBe(0o700);
  });

  test('a file can take the place of a folder that holds only emptied folders', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const draft = skill(join(root, 'drafts'), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    mkdirSync(join(draft, 'sub', 'nested'), { recursive: true });
    writeFileSync(join(draft, 'sub', 'nested', 'note.md'), 'Note.\n');
    expect(cli(env, ['skills', 'activate', draft, ...dir], root).code).toBe(0);
    const live = join(userSkills, 'pack-list');
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    rmSync(join(ev.draft, 'sub'), { recursive: true });
    writeFileSync(join(ev.draft, 'sub'), 'One file now.\n');
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(readFileSync(join(live, 'sub'), 'utf8')).toBe('One file now.\n');
  });

  test('diff never prints a secret in the draft folder\'s own path', () => {
    const { root, env, userSkills } = sandbox();
    hideCredentials(env);
    const dir = ['--skills-dir', userSkills, '--json'];
    const planted = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4'].join('-');
    const draft = skill(join(root, 'drafts-' + planted), 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    for (const args of [[...dir], ['--skills-dir', userSkills]]) {
      const r = cli(env, ['skills', 'diff', draft, ...args], root);
      expect(r.code).toBe(0);
      expect(r.out + r.err).not.toContain(planted);
    }
  });

  test('the draft\'s base record is read only from a small regular file, and written by replacing it, never through a link', () => {
    const { root, env, userSkills } = sandbox();
    const dir = ['--skills-dir', userSkills, '--json'];
    const drafts = join(env.GBRAIN_HOME, '.gbrain', 'skill-drafts');
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'not a version\n');
    const fresh = skill(drafts, 'pack-list', 'Make a packing list for a trip', ['packing list'], 'One.', ex);
    symlinkSync(outside, join(fresh, '.gbrain-evolve-base'));
    expect(cli(env, ['skills', 'activate', 'pack-list', ...dir], root).code).toBe(0);
    expect(readFileSync(outside, 'utf8')).toBe('not a version\n');
    expect(lstatSync(join(fresh, '.gbrain-evolve-base')).isFile()).toBe(true);
    expect(statSync(join(fresh, '.gbrain-evolve-base')).mode & 0o777).toBe(0o600);
    expect(readdirSync(fresh).filter(n => n.includes('.tmp-'))).toEqual([]);
    const ev = j(cli(env, ['skills', 'evolve', 'pack-list', ...dir], root));
    writeFileSync(join(ev.draft, 'SKILL.md'), readFileSync(join(ev.draft, 'SKILL.md'), 'utf8').replace('One.', 'Two.'));
    const linked = join(root, 'base-copy');
    writeFileSync(linked, readFileSync(join(ev.draft, '.gbrain-evolve-base')));
    rmSync(join(ev.draft, '.gbrain-evolve-base'));
    symlinkSync(linked, join(ev.draft, '.gbrain-evolve-base'));
    expect(j(cli(env, ['skills', 'activate', 'pack-list', ...dir], root)).code).toBe('skill_activate_conflict');
    rmSync(join(ev.draft, '.gbrain-evolve-base'));
    writeFileSync(join(ev.draft, '.gbrain-evolve-base'), readFileSync(linked, 'utf8').trim() + '\n' + 'x'.repeat(4096));
    expect(j(cli(env, ['skills', 'activate', 'pack-list', ...dir], root)).code).toBe('skill_activate_conflict');
    expect(readFileSync(join(userSkills, 'pack-list', 'SKILL.md'), 'utf8')).toContain('One.');
  });
});
