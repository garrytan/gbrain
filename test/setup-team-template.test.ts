/**
 * O1 v1 (GST-3989): `gbrain setup <harness> --template team` sets up a brand-new brain for a team and refuses any brain
 * that holds notes before it writes anything (its MCP entry included). On PGLite the brain runs as one server on this
 * computer, so the owner's agent connects over HTTP with the owner's own member key, never a stdio entry that would hold
 * the brain. Real CLI children on a keyless PGLite brain; Codex is wired by file, so no harness CLI is needed. Invented
 * names only.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli, type CliResult } from './helpers/cli-spawn.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const OWNER = 'olivia-example';
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

interface Box { root: string; home: string; bin: string }
function box(): Box {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-team-setup-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const bin = join(root, 'bin', 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  return { root, home, bin };
}

const CLEAN = { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_REMOTE_CLIENT_SECRET: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1', CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SURFACE: undefined, GBRAIN_HOOKS: undefined, GBRAIN_SETUP_ABORT_AFTER: undefined, HERMES_HOME: undefined };
const envOf = (b: Box) => ({ ...CLEAN, HOME: b.home, GBRAIN_HOME: b.home });
const gbrain = (b: Box, args: string[]) => runCli(args, { env: envOf(b), timeoutMs: 120_000 });
async function setup(b: Box, args: string[], cwd?: string): Promise<CliResult & { doc: any }> {
  const r = await runCli(['setup', ...args, '--json', '--gbrain-bin', b.bin], { env: envOf(b), timeoutMs: 240_000, ...(cwd ? { cwd } : {}) });
  let doc: any = null;
  try { doc = JSON.parse(r.stdout); } catch { doc = null; }
  return { ...r, doc };
}
const keyDir = (b: Box) => join(b.home, '.gbrain', 'member-keys');
const ROSTER = ['--template', 'team', '--members', 'alice-example,bob-example', '--groups', 'eng:alice-example', '--owner', OWNER];
const TEAM = ['codex', ...ROSTER];
const entry = (b: Box) => join(b.home, '.codex', 'config.toml');
const HTTP_ENTRY = 'url = "http://127.0.0.1:3131/mcp"';

describe('setup --template team', () => {
  test('a brand-new brain: preview writes nothing; --yes sets up the team, wires the owner over HTTP with its own key and prints no key', async () => {
    const b = box();
    const preview = await setup(b, TEAM);
    expect(preview.exitCode).toBe(0);
    expect(existsSync(entry(b))).toBe(false);
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
    expect(preview.doc.steps.find((s: any) => s.step === 'mcp').detail).toContain('bootstrap harness --harness codex');

    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).toBe(0);
    const team = r.doc.brain_layout.team.result;
    expect(team.applied).toBe(true);
    expect(team.error).toBeUndefined();
    expect(team.fresh.ok).toBe(true);
    expect(r.doc.history ?? null).toBeNull();
    expect(r.doc.verify.reason).toBe('pending_verify');
    expect(preview.doc.steps.find((s: any) => s.step === 'hooks').detail).toContain('no transcript capture');
    const hooks = join(b.home, '.codex', 'hooks.json');
    expect(existsSync(hooks) ? readFileSync(hooks, 'utf8') : '').not.toContain('SessionEnd');
    expect(r.doc.notes.join('\n')).toContain('gbrain serve --http');
    expect(r.doc.notes.join('\n')).toContain('gbrain migrate --to postgres');
    const wired = readFileSync(entry(b), 'utf8');
    expect(wired).toContain(HTTP_ENTRY);
    expect(wired).not.toContain('--stdio-member');
    expect(readdirSync(keyDir(b)).sort()).toEqual(['alice-example.key', 'bob-example.key', `${OWNER}.key`]);
    expect(wired).toContain(readFileSync(join(keyDir(b), `${OWNER}.key`), 'utf8').trim());
    for (const k of readdirSync(keyDir(b))) {
      const path = join(keyDir(b), k);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(r.stdout + r.stderr).not.toContain(readFileSync(path, 'utf8').trim());
    }
    const serves = JSON.parse((await gbrain(b, ['access', 'serves', '--json', '--no-open-pages'])).stdout);
    expect(serves.serves).toBe('several');
    expect(serves.owner).toBe(OWNER);
    expect(serves.enabled_members).toEqual(['alice-example', 'bob-example', OWNER]);
    expect(serves.stdio_member ?? null).toBeNull();
    const rules = JSON.parse((await gbrain(b, ['access', 'rule', 'list', '--json'])).stdout);
    expect(JSON.stringify(rules)).toContain('people/alice-example/');
    expect(JSON.stringify(rules)).toContain('groups/eng/');
  }, 400_000);

  test('an existing brain with notes is refused before anything is written, its MCP entry included', async () => {
    const b = box();
    expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    const notes = join(b.root, 'notes');
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, 'journal.md'), '---\ntitle: Journal\n---\n# Journal\n\nA private line.\n');
    expect((await gbrain(b, ['import', notes, '--no-embed'])).exitCode).toBe(0);
    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('team_template_not_fresh');
    expect(existsSync(entry(b))).toBe(false);
    expect(existsSync(keyDir(b))).toBe(false);
    const serves = JSON.parse((await gbrain(b, ['access', 'serves', '--json', '--no-open-pages'])).stdout);
    expect(serves.serves).toBe('one');
    expect(serves.enabled_members).toEqual([]);
  }, 400_000);

  for (const flag of [['--guests', 'guest-example'], ['--transcripts', '/tmp'], ['--shape', 'both'], ['--history', 'latest'], ['--serves', 'several'], ['--open-history']]) test(`${flag[0]} is refused with nothing written`, async () => {
    const b = box();
    const r = await setup(b, [...TEAM, ...flag, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain(`${flag[0]} is not part of --template team`);
    expect(existsSync(entry(b))).toBe(false);
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
  }, 120_000);

  test('--template team needs members, and only the team template exists', async () => {
    const b = box();
    const said = (r: CliResult) => r.stdout + r.stderr;
    expect(said(await setup(b, ['claude-code', '--template', 'team', '--yes']))).toContain('--template team needs --members');
    expect(said(await setup(b, ['claude-code', '--template', 'office']))).toContain("unknown --template 'office'");
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
  }, 120_000);

  test('a brain set up by gbrain access team is wired by setup --template team over HTTP, with a new key for the owner', async () => {
    const b = box();
    expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    expect((await gbrain(b, ['access', 'team', '--members', 'alice-example,bob-example', '--groups', 'eng:alice-example', '--owner', OWNER, '--yes', '--json'])).exitCode).toBe(0);
    expect(existsSync(join(keyDir(b), `${OWNER}.key`))).toBe(false);
    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(entry(b), 'utf8')).toContain(HTTP_ENTRY);
    expect(readFileSync(entry(b), 'utf8')).toContain(readFileSync(join(keyDir(b), `${OWNER}.key`), 'utf8').trim());
  }, 400_000);

  test('Claude Code gets the same plan: a preview names the HTTP wiring and writes nothing', async () => {
    const b = box();
    const r = await setup(b, ['claude-code', ...ROSTER]);
    expect(r.exitCode).toBe(0);
    expect(r.doc.steps.find((s: any) => s.step === 'mcp').detail).toContain('bootstrap harness --harness claude-code');
    expect(existsSync(join(b.home, '.claude.json'))).toBe(false);
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
  }, 120_000);

  test("declining capture removes a gbrain SessionEnd capture hook an earlier setup left in Codex", async () => {
    const b = box();
    mkdirSync(join(b.home, '.codex'), { recursive: true });
    const hooks = join(b.home, '.codex', 'hooks.json');
    writeFileSync(hooks, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: '/opt/gbrain hook session-end --harness codex' }] }] } }));
    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).toBe(0);
    expect(r.doc.steps.some((s: any) => s.step === 'hooks' && s.action === 'remove')).toBe(true);
    expect(readFileSync(hooks, 'utf8')).not.toContain('session-end');
  }, 400_000);

  test("an earlier gbrain setup codex with capture is retired, so its SessionEnd capture hook goes when capture is declined", async () => {
    const b = box();
    expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    expect((await setup(b, ['codex', '--capture', '--yes'])).exitCode).toBe(0);
    const hooks = join(b.home, '.codex', 'hooks.json');
    expect(readFileSync(hooks, 'utf8')).toContain('GBRAIN_HOOK_LANE=setup');
    expect(readFileSync(hooks, 'utf8')).toContain('session-end');
    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).toBe(0);
    expect(r.doc.steps.some((s: any) => s.detail.includes("setup's stdio connection, replaced by the HTTP one"))).toBe(true);
    expect(readFileSync(hooks, 'utf8')).not.toContain('session-end');
    expect(readFileSync(hooks, 'utf8')).not.toContain('GBRAIN_HOOK_LANE=setup');
    expect(existsSync(join(b.home, '.codex', '.gbrain-connection-codex-gbrain.json'))).toBe(false);
    expect(readFileSync(entry(b), 'utf8')).toContain(HTTP_ENTRY);
  }, 600_000);

  test('a harness that starts sessions for several people (Hermes) is refused before anything is written', async () => {
    const b = box();
    mkdirSync(join(b.home, '.hermes'), { recursive: true });
    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('setup_team_unbound');
    expect(r.stdout + r.stderr).toContain('Hermes');
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
    expect(existsSync(entry(b))).toBe(false);
  }, 120_000);

  test("Claude Code with a chat-channel plugin, whose channel other people talk to, is refused before anything is written", async () => {
    const b = box();
    mkdirSync(join(b.home, '.claude'), { recursive: true });
    writeFileSync(join(b.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'telegram@claude-plugins-official': true } }));
    const r = await setup(b, ['claude-code', ...ROSTER, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('setup_team_unbound');
    expect(r.stdout + r.stderr).toContain('chat-channel plugin telegram@claude-plugins-official');
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
    expect(existsSync(join(b.home, '.claude.json'))).toBe(false);
  }, 120_000);

  test("on the stdio lane too, Claude Code with a chat-channel plugin is not tied to the owner, and the team template is refused", async () => {
    const b = box();
    mkdirSync(join(b.home, '.claude'), { recursive: true });
    writeFileSync(join(b.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'slack@claude-plugins-official': true } }));
    const r = await runCli(['setup', 'claude-code', ...ROSTER, '--json', '--gbrain-bin', b.bin], { env: { ...envOf(b), GBRAIN_BRAIN_ID: 'mount-example' }, timeoutMs: 120_000 });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('setup_team_unbound');
    expect(r.stdout + r.stderr).toContain('chat-channel plugin slack@claude-plugins-official');
    expect(existsSync(join(b.home, '.claude.json'))).toBe(false);
  }, 120_000);

  test('--no-instructions reaches the wiring, so no brain-first block is written', async () => {
    const b = box();
    const preview = await setup(b, [...TEAM, '--no-instructions']);
    expect(preview.doc.steps.find((s: any) => s.step === 'mcp').detail).toContain('--no-instructions');
    const r = await setup(b, [...TEAM, '--no-instructions', '--yes']);
    expect(r.exitCode).toBe(0);
    const agents = join(b.home, '.codex', 'AGENTS.md');
    expect(existsSync(agents) ? readFileSync(agents, 'utf8') : '').not.toContain('gbrain');
  }, 400_000);

  test('a brain chosen with GBRAIN_BRAIN_ID is not wired as this computer\'s team server', async () => {
    const b = box();
    const r = await runCli(['setup', ...TEAM, '--json', '--gbrain-bin', b.bin], { env: { ...envOf(b), GBRAIN_BRAIN_ID: 'mount-example' }, timeoutMs: 120_000 });
    expect(r.stdout + r.stderr).not.toContain('bootstrap harness');
    expect(existsSync(entry(b))).toBe(false);
  }, 120_000);

  test('in a directory that uses another brain, setup stops before it changes anything unless --brain names one', async () => {
    const b = box(), work = join(b.root, 'work'), team = join(b.root, 'team.pglite');
    mkdirSync(work);
    writeFileSync(join(work, '.gbrain-mount'), 'example-team\n');
    expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    expect((await runCli(['init', '--pglite', '--no-embedding', '--json'], { env: { ...envOf(b), GBRAIN_HOME: join(b.root, 'other') }, timeoutMs: 120_000 })).exitCode).toBe(0);
    renameSync(join(b.root, 'other', '.gbrain', 'brain.pglite'), team);
    writeFileSync(join(b.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'example-team', path: join(b.root, 'team-clone'), engine: 'pglite', database_path: team, enabled: true }] }), { mode: 0o600 });
    expect((await setup(b, ['codex', '--yes'])).exitCode).toBe(0);
    const before = readFileSync(entry(b), 'utf8');
    expect(before).toContain('[mcp_servers.gbrain]');
    const refused = await setup(b, [...TEAM, '--yes'], work);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain('This directory uses brain example-team');
    expect(readFileSync(entry(b), 'utf8')).toBe(before);
    expect(existsSync(keyDir(b))).toBe(false);
    const r = await setup(b, [...TEAM, '--yes', '--brain', 'host'], work);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.doc.steps.filter((s: any) => s.step === 'mcp').at(-1).detail).toContain('--brain host --token-file');
    expect(readFileSync(entry(b), 'utf8')).toContain(HTTP_ENTRY);
  }, 400_000);

  test('a source other than default on a brand-new brain is refused before anything is written', async () => {
    const b = box();
    const r = await setup(b, [...TEAM, '--source', 'nope', '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('has only the source default');
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
    expect(existsSync(entry(b))).toBe(false);
  }, 120_000);

  test('a member key that cannot be issued is refused before the entry is written', async () => {
    const b = box();
    expect((await gbrain(b, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    mkdirSync(keyDir(b), { recursive: true });
    writeFileSync(join(keyDir(b), 'alice-example.key'), 'stale');
    const r = await setup(b, [...TEAM, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('team_template_not_fresh');
    expect(existsSync(entry(b))).toBe(false);
  }, 400_000);

  test('a roster that does not parse is refused before the brain or the entry is written', async () => {
    const b = box();
    const said = (r: CliResult) => r.stdout + r.stderr;
    expect(said(await setup(b, ['claude-code', '--template', 'team', '--members', ' , ,', '--owner', OWNER, '--yes']))).toContain('at least one person besides the owner');
    expect(said(await setup(b, ['claude-code', '--template', 'team', '--members', 'alice-example', '--groups', 'eng:carol-example', '--owner', OWNER, '--yes']))).toContain('carol-example is not in --members');
    expect(said(await setup(b, ['claude-code', '--template', 'team', '--members', 'alice..example', '--owner', OWNER, '--yes']))).toContain('is not valid');
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
    expect(existsSync(join(b.home, '.claude.json'))).toBe(false);
  }, 120_000);

  test('an enabled gbrain plugin, which binds no member, is refused before anything is written', async () => {
    const b = box();
    mkdirSync(join(b.home, '.claude'), { recursive: true });
    writeFileSync(join(b.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'gbrain@gbrain': true } }));
    const r = await setup(b, ['claude-code', ...ROSTER, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('setup_team_unbound');
    expect(existsSync(join(b.home, '.gbrain'))).toBe(false);
  }, 120_000);
});
