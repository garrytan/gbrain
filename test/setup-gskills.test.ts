/**
 * GSkills from `gbrain setup claude-code|codex` (src/commands/setup-gskills.ts), through the real CLI in a temp home,
 * with a stand-in GSkills archive on a loopback server.
 *
 * 1. Protects: gbrain's setup ends 0 in its usual way whatever GSkills does; only the checked archive runs; a new
 *    install gets it, everybody else one offer; a person's choices stay; usage counts are never "new" for an earlier
 *    install; --json stays one document.
 * 2. Fails when: a hanging, failing or wrong GSkills changes setup's result, leaves a process behind, or runs at all
 *    where it was turned off.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from '../src/core/spawn.ts';
import { parseGskillsFlag } from '../src/commands/setup-gskills.ts';
import { USAGE_NOTICE } from '../src/commands/usage-counts.ts';

const REPO = resolve(import.meta.dir, '..');
const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-setup-gskills-'));
const TAG = 'v9.9.9';
const SKILLS_NOTICE = 'GSkills counts how it is used.\nTurn it off: gskills telemetry off';
type Vars = Record<string, string | undefined>;

/** Runs as `sh ./install.mjs ...`; $GSKILLS_MODE says how it behaves. */
const INSTALLER = `#!/bin/sh
echo "$@" >> "$HOME/gskills-calls"
answer() { printf '{"schema_version":1,"product":"gskills","status":"%s","reason":%s,"message":"%s","version":"9.9.9","skills":62,"usage_counts":%s,"next":["Start a new session to load the skills."],"error":%s}\\n' "$1" "$2" "$3" "$4" "$5"; }
echo "working" >&2
case "$GSKILLS_MODE" in
  hang) trap '' TERM; (trap '' TERM; exec sleep 987) & echo $! > "$HOME/leftover"; while :; do sleep 1; done ;;
  leftover) (exec sleep 987) & echo $! > "$HOME/leftover"; answer installed null "GSkills added: 62 skills." null null ;;
  silent) echo "disk full" >&2; exit 1 ;;
  text) echo "All good!"; exit 0 ;;
  exit) answer installed null "GSkills added." null null; exit 7 ;;
  current) answer current null "GSkills is already installed." null null; exit 10 ;;
  skipped) answer skipped '"earlier_gskills"' "GSkills was here before, so it was left alone." null null; exit 11 ;;
  failed) answer failed null "no" null '{"code":"GSKILLS_X","message":"No space\\nleft.","fix":"x"}'; exit 1 ;;
  nested) mkdir -p "$HOME/.claude/skills/pdf" && printf -- '---\\nname: pdf\\ndescription: Make a PDF from notes\\n---\\nDo it.\\n' > "$HOME/.claude/skills/pdf/SKILL.md"
    "$GBRAIN_BIN" setup claude-code --skill-loading resolve --json > "$HOME/nested.json" 2> "$HOME/nested.err"; echo $? > "$HOME/nested.code"
    answer installed null "GSkills added: 1 skill." null null ;;
  *) mkdir -p "$HOME/.gskills"; answer installed null "GSkills added: 62 skills for you. Remove: gskills uninstall" '{"state":"on","text":"${SKILLS_NOTICE.replaceAll('\n', '\\n')}","agent":"Agent: show it."}' null ;;
esac
`;

let archive: Uint8Array<ArrayBuffer>;
let sha256: string;
let server: ReturnType<typeof Bun.serve>;
let served: 'good' | 'changed' | 'slow' | 'missing' = 'good';
let downloads = 0;
beforeAll(() => {
  const dir = join(ROOT, 'archive');
  mkdirSync(join(dir, `gskills-install-${TAG}`), { recursive: true });
  writeFileSync(join(dir, `gskills-install-${TAG}`, 'install.mjs'), INSTALLER);
  expect(spawnSync('tar', ['-czf', 'a.tar.gz', `gskills-install-${TAG}`], { cwd: dir }).status).toBe(0);
  archive = new Uint8Array(readFileSync(join(dir, 'a.tar.gz')));
  sha256 = createHash('sha256').update(archive).digest('hex');
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, async fetch() {
    downloads++;
    if (served === 'missing') return new Response('no', { status: 404 });
    if (served === 'slow') { await Bun.sleep(8_000); return new Response(archive); }
    if (served === 'changed') { const other = archive.slice(); other[other.length - 1]! ^= 1; return new Response(other); }
    return new Response(archive);
  } });
});
beforeEach(() => { served = 'good'; downloads = 0; });
afterAll(() => { server.stop(true); rmSync(ROOT, { recursive: true, force: true }); });

const CI_NAMES = ['CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'JENKINS_URL', 'TEAMCITY_VERSION', 'TF_BUILD'];
let homes = 0;
function box(): { home: string; bin: string } {
  const root = join(ROOT, `box-${homes++}`);
  const home = join(root, 'home');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const bin = join(root, 'bin', 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file --preload '${REPO}/test/helpers/gskills-stand-in.ts' '${REPO}/src/cli.ts' "$@"\n`);
  chmodSync(bin, 0o755);
  return { home, bin };
}
type Box = ReturnType<typeof box>;
async function cli(b: Box, args: string[], extra: Vars = {}) {
  const { limits, ...vars } = extra as Vars & { limits?: string };
  const env: Vars = {
    ...process.env, ...Object.fromEntries(CI_NAMES.map(k => [k, undefined])),
    ...Object.fromEntries(['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'NODE_ENV', 'GBRAIN_HOME', 'GBRAIN_INIT_SKIP_FIRST_RUN', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HERMES_HOME', 'DO_NOT_TRACK', 'GBRAIN_TELEMETRY', 'ZDOTDIR', 'SUDO_USER',
      'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GBRAIN_SOURCE', 'GBRAIN_SURFACE', 'GBRAIN_HOOKS', 'GBRAIN_SKILL_LOADING', 'GSKILLS_HOME', 'GSKILLS_INSTALLING', 'GBRAIN_NO_GSKILLS'].map(k => [k, undefined])),
    HOME: b.home, PATH: `${dirname(b.bin)}:${process.env.PATH}`, TZ: 'America/Los_Angeles', GBRAIN_SKIP_STARTUP_HOOKS: '1',
    GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1', GBRAIN_TEST_ON_FOR_NEW_INSTALLS: '1', GBRAIN_TEST_PERSONAL_COMPUTER: '1', GBRAIN_TELEMETRY_URL: 'http://127.0.0.1:9',
    TEST_GSKILLS_PIN: JSON.stringify({ pin: { tag: TAG, sha256, url: `http://127.0.0.1:${server.port}/a.tar.gz` }, limits: JSON.parse(limits ?? '{}') }),
    ...vars,
  };
  const started = Date.now();
  const child = Bun.spawn([b.bin, ...args], { cwd: b.home, env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  let doc: any = null;
  try { doc = JSON.parse(stdout); } catch { /* the test looks at the text */ }
  return { stdout, stderr, code, doc, ms: Date.now() - started };
}
const calls = (b: Box) => (existsSync(join(b.home, 'gskills-calls')) ? readFileSync(join(b.home, 'gskills-calls'), 'utf8').trim().split('\n') : []);
const alive = (b: Box) => { try { process.kill(Number(readFileSync(join(b.home, 'leftover'), 'utf8')), 0); return true; } catch { return false; } };
const files = (b: Box) => ({ claude: readFileSync(join(b.home, '.claude.json'), 'utf8'), settings: existsSync(join(b.home, '.claude', 'settings.json')) ? readFileSync(join(b.home, '.claude', 'settings.json'), 'utf8') : null });
const SETUP = ['setup', 'claude-code', '--history', 'none'];
const temps = () => readdirSync(tmpdir()).filter(f => f.startsWith('gbrain-gskills-')).length;

describe('a new install', () => {
  test('gets GSkills once: one line, both notices word for word with gbrain\'s first, and nothing again on a rerun', async () => {
    const b = box();
    const before = temps();
    const r = await cli(b, SETUP);
    expect(r.code).toBe(0);
    expect(calls(b)).toHaveLength(1);
    expect(calls(b)[0]).toMatch(/^--from-gbrain new --harness claude-code --usage-counts on --time-limit \d+$/);
    expect(r.stdout).toContain('GSkills added: 62 skills for you. Remove: gskills uninstall\nStart a new session to load the skills.');
    expect(r.stdout.indexOf(USAGE_NOTICE)).toBeGreaterThan(0);
    expect(r.stdout.trimEnd().endsWith(`${SKILLS_NOTICE}\n\nAgent: show it.`)).toBe(true);
    expect(r.stdout.indexOf(SKILLS_NOTICE)).toBeGreaterThan(r.stdout.indexOf(USAGE_NOTICE));
    expect(temps()).toBe(before);

    const again = await cli(b, [...SETUP, '--json']);
    expect(again.code).toBe(0);
    expect(again.doc.gskills).toMatchObject({ status: 'skipped', reason: 'earlier_gskills' });
    expect(calls(b)).toHaveLength(1);
  }, 300_000);

  test('removed with `gskills uninstall`, which keeps only the choice about counts: not added again, and setup says how', async () => {
    const b = box();
    expect((await cli(b, SETUP)).code).toBe(0);
    const home = join(b.home, '.gskills');
    mkdirSync(join(home, 'telemetry'), { recursive: true });
    writeFileSync(join(home, 'telemetry', 'choice.json'), '{"schema":1,"choice":"off","by":"install"}');
    const removed = { status: 'skipped', reason: 'removed', command: 'gbrain setup claude-code --gskills',
      message: "GSkills was removed from this computer, so gbrain didn't add it again. Add it to Claude Code: gbrain setup claude-code --gskills" };
    expect((await cli(b, [...SETUP, '--json'])).doc.gskills).toEqual(removed);
    rmSync(join(b.home, '.gbrain', 'gskills.json'));
    expect((await cli(b, ['post-upgrade', '--json'])).doc.gskills).toBeUndefined();
    expect((await cli(b, [...SETUP, '--json'])).doc.gskills).toEqual(removed);
    expect(calls(b)).toHaveLength(1);
    expect((await cli(b, ['setup', 'claude-code', '--gskills', '--json'])).doc.gskills).toMatchObject({ status: 'installed' });
    writeFileSync(join(home, 'state.json'), '{"harnesses":{}}');
    expect((await cli(b, [...SETUP, '--json'])).doc.gskills).toBeUndefined();
  }, 300_000);

  test('codex, --json: one document with a gskills field', async () => {
    const b = box();
    const r = await cli(b, ['setup', 'codex', '--history', 'none', '--json']);
    expect(r.code).toBe(0);
    expect(r.doc.gskills).toMatchObject({ status: 'installed', skills: 62, version: '9.9.9', usage_counts: { state: 'on', text: SKILLS_NOTICE } });
    expect(calls(b)[0]).toContain('--from-gbrain new --harness codex --usage-counts on');
  }, 300_000);

  test('after a separate gbrain init; in Europe the question, and then the counts stay off', async () => {
    const la = box();
    expect((await cli(la, ['init', '--pglite', '--no-embedding'])).code).toBe(0);
    await cli(la, SETUP);
    expect(calls(la)[0]).toContain('--from-gbrain new --harness claude-code --usage-counts on');

    const berlin = box();
    await cli(berlin, ['init', '--pglite', '--no-embedding'], { TZ: 'Europe/Berlin' });
    await cli(berlin, SETUP, { TZ: 'Europe/Berlin' });
    expect(calls(berlin)[0]).toContain('--from-gbrain upgrade --harness claude-code --usage-counts off');
  }, 300_000);

  test('DO_NOT_TRACK keeps the counts off and nothing else: GSkills is added, no notice, and off also without it later', async () => {
    const said: Array<[Vars, string | null]> = [[{ DO_NOT_TRACK: '1' }, null], [{ GBRAIN_TELEMETRY: 'off' }, null], [{}, 'export DO_NOT_TRACK=1\n']];
    for (const [vars, profile] of said) {
      const b = box();
      if (profile) writeFileSync(join(b.home, '.bashrc'), profile);
      expect((await cli(b, [...SETUP, '--dry-run', '--json'], vars)).doc.gskills).toMatchObject({ status: 'planned' });
      const r = await cli(b, [...SETUP, '--json'], vars);
      expect(r.code).toBe(0);
      expect(r.doc.gskills).toMatchObject({ status: 'installed' });
      expect(r.doc.usage_counts).toBeUndefined();
      expect(r.stdout + r.stderr).not.toContain('gbrain telemetry');
      await cli(b, ['setup', 'codex', '--history', 'none']);
      expect(calls(b)).toEqual([expect.stringContaining('--from-gbrain upgrade --harness claude-code --usage-counts off')]);
      expect(JSON.parse((await cli(b, ['telemetry', 'show', '--json'])).stdout)).toMatchObject({ tier: 'off' });
    }
    const separate = box();
    expect((await cli(separate, ['init', '--pglite', '--no-embedding'], { DO_NOT_TRACK: '1' })).stdout).not.toContain(USAGE_NOTICE);
    await cli(separate, SETUP);
    expect(calls(separate)).toEqual([expect.stringContaining('--from-gbrain upgrade --harness claude-code --usage-counts off')]);
  }, 300_000);

  test('after a first setup without GSkills, the next one adds it with the counts off', async () => {
    for (const how of [['--no-hooks'], []]) {
      const b = box();
      served = how.length ? 'good' : 'missing';
      expect((await cli(b, [...SETUP, ...how])).code).toBe(0);
      expect(calls(b)).toHaveLength(0);
      served = 'good';
      expect((await cli(b, ['setup', 'codex', '--history', 'none'])).code).toBe(0);
      expect(calls(b)).toEqual([expect.stringContaining('--from-gbrain upgrade --harness codex --usage-counts off')]);
    }
  }, 300_000);

  test('an installer that hangs and ignores SIGTERM: setup ends 0 in the limit, one line, no process left', async () => {
    const b = box();
    const r = await cli(b, [...SETUP, '--json'], { GSKILLS_MODE: 'hang', limits: '{"all":6000,"kill":1000}' });
    expect(r.code).toBe(0);
    expect(r.doc.states).toContain('connection-verified');
    expect(r.doc.gskills).toMatchObject({ status: 'failed', reason: 'timed_out', command: 'gbrain setup claude-code --gskills' });
    expect(r.doc.gskills.message).toBe("GSkills wasn't added (it took too long). GBrain works without it. Try again: gbrain setup claude-code --gskills");
    expect(alive(b)).toBe(false);
  }, 300_000);

  test('--no-hooks: not installed, offered, and the hooks stay off', async () => {
    const b = box();
    const r = await cli(b, [...SETUP, '--no-hooks', '--json']);
    expect(r.code).toBe(0);
    expect(r.doc.gskills).toMatchObject({ status: 'offered', command: 'gbrain setup claude-code --gskills' });
    expect(downloads).toBe(0);
    expect(files(b).settings ?? '').not.toContain('gbrain');
  }, 300_000);

  test('--no-gskills, CI, one project and a dry run: nothing is downloaded, and off holds', async () => {
    const b = box();
    const dry = await cli(b, [...SETUP, '--dry-run', '--json']);
    expect(dry.doc.gskills).toMatchObject({ status: 'planned' });
    const r = await cli(b, [...SETUP, '--no-gskills', '--json']);
    expect(r.code).toBe(0);
    expect(r.doc.gskills).toMatchObject({ status: 'skipped', reason: 'flag_off' });
    expect(JSON.parse(readFileSync(join(b.home, '.gbrain', 'config.json'), 'utf8')).gskills).toEqual({ install: 'off' });
    expect((await cli(b, [...SETUP, '--json'])).doc.gskills).toMatchObject({ status: 'skipped', reason: 'setting_off' });
    expect(JSON.parse((await cli(b, ['post-upgrade', '--json'])).stdout).gskills).toBeUndefined();

    const p = box();
    expect((await cli(p, [...SETUP, '--scope', 'project', '--json'])).doc.gskills).toMatchObject({ status: 'skipped', reason: 'project_scope' });
    expect(downloads).toBe(0);
  }, 300_000);
});

describe('somebody who had gbrain already', () => {
  test('gets one offer, never an install; --gskills adds it with counts off and changes nothing else', async () => {
    const b = box();
    const first = await cli(b, [...SETUP, '--no-hooks', '--source', 'default', '--json'], { GSKILLS_INSTALLING: '1' });
    expect(first).toMatchObject({ code: 0 });
    expect(first.doc.gskills).toBeUndefined();
    rmSync(join(b.home, '.gbrain', 'gskills.json'), { force: true });
    const before = files(b);

    const up = await cli(b, ['post-upgrade', '--json']);
    expect(up.doc.gskills).toMatchObject({ status: 'offered', command: 'gbrain setup claude-code --gskills' });
    expect((await cli(b, ['post-upgrade', '--json'])).doc.gskills).toBeUndefined();
    rmSync(join(b.home, '.gbrain', 'gskills.json'));
    const rerun = await cli(b, [...SETUP, '--no-hooks', '--source', 'default', '--json']);
    expect(rerun.doc.gskills).toMatchObject({ status: 'offered' });
    expect(downloads).toBe(0);

    const only = await cli(b, ['setup', 'claude-code', '--gskills', '--json'], { GSKILLS_MODE: 'nested' });
    expect(only.code).toBe(0);
    expect(only.doc).toMatchObject({ gskills_only: true, gskills: { status: 'installed' } });
    expect(calls(b)).toHaveLength(1);
    expect(calls(b)[0]).toContain('--from-gbrain upgrade --harness claude-code --usage-counts off');
    expect(readFileSync(join(b.home, 'nested.code'), 'utf8').trim()).toBe('0');
    expect(JSON.parse(readFileSync(join(b.home, 'nested.json'), 'utf8'))).toMatchObject({ skills_index_only: true, skill_resolver: { mode: 'on' } });
    expect(files(b).claude).toBe(before.claude);
    const commands = Object.values<any[]>(JSON.parse(files(b).settings!).hooks).flat().flatMap(g => g.hooks.map((h: { command: string }) => h.command));
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c).toContain('GBRAIN_HOOK_LANE=skill-resolver');
  }, 300_000);

});

describe('what GSkills or the network can do wrong', () => {
  const only = (b: Box, vars: Vars) => cli(b, ['setup', 'claude-code', '--gskills', '--json'], vars);
  const withBrain = async () => {
    const b = box();
    expect((await cli(b, ['init', '--pglite', '--no-embedding'])).code).toBe(0);
    return b;
  };

  test('a changed byte, no archive, a slow download and no network run nothing', async () => {
    const b = await withBrain();
    served = 'changed';
    expect((await only(b, {})).doc.gskills).toMatchObject({ status: 'failed', reason: 'checksum_mismatch' });
    served = 'missing';
    expect((await only(b, {})).doc.gskills.message).toContain('the download answered 404');
    served = 'slow';
    const slow = await only(b, { limits: '{"download":500}' });
    expect(slow.doc.gskills).toMatchObject({ status: 'failed', reason: 'download_failed' });
    expect(slow.ms).toBeLessThan(7_000);
    const none = await only(b, { TEST_GSKILLS_PIN: JSON.stringify({ pin: { tag: TAG, sha256, url: 'http://127.0.0.1:9/a' } }) });
    expect(none).toMatchObject({ code: 1, doc: { gskills: { status: 'failed', reason: 'download_failed' } } });
    expect(calls(b)).toHaveLength(0);
  }, 120_000);

  test('every answer, and no readable one', async () => {
    const b = await withBrain();
    for (const [mode, code, want] of [
      ['silent', 1, { status: 'failed', reason: 'no_answer', detail: 'disk full' }], ['text', 1, { status: 'failed', reason: 'no_answer' }], ['exit', 1, { status: 'failed', reason: 'no_answer' }],
      ['failed', 1, { status: 'failed', reason: 'GSKILLS_X', message: "GSkills wasn't added (No space left). GBrain works without it. Try again: gbrain setup claude-code --gskills" }],
      ['current', 0, { status: 'current', message: 'GSkills is already installed.' }], ['skipped', 0, { status: 'skipped', reason: 'earlier_gskills' }],
      ['leftover', 0, { status: 'installed' }],
    ] as const) {
      const r = await only(b, { GSKILLS_MODE: mode });
      expect(r.doc.gskills).toMatchObject(want);
      expect(r.code).toBe(code);
    }
    expect(alive(b)).toBe(false);
  }, 120_000);

  test('Ctrl-C stops GSkills and its processes, and gbrain still answers', async () => {
    const b = await withBrain();
    const running = only(b, { GSKILLS_MODE: 'hang', limits: '{"kill":500}' });
    while (!existsSync(join(b.home, 'leftover'))) await Bun.sleep(50);
    const pid = spawnSync('pgrep', ['-f', `${b.bin.replace('/bin/gbrain', '')}|setup claude-code --gskills --json`], { encoding: 'utf8' }).stdout.trim().split('\n').map(Number);
    for (const p of pid) if (p) try { process.kill(p, 'SIGINT'); } catch { /* it ended */ }
    expect((await running).doc.gskills).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(alive(b)).toBe(false);
  }, 60_000);
});

test('--gskills before there is a brain: the command that sets one up, and nothing is downloaded', async () => {
  const b = box();
  const r = await cli(b, ['setup', 'claude-code', '--gskills', '--json']);
  expect({ code: r.code, reason: r.doc?.gskills?.reason, command: r.doc?.gskills?.command, downloads }).toEqual({ code: 1, reason: 'no_brain', command: 'gbrain setup claude-code', downloads: 0 });
  expect(r.stderr).not.toContain('GBrain is connected');
});

test('the flags', () => {
  expect(parseGskillsFlag(['claude-code'], 'claude-code')).toBe('auto');
  expect(parseGskillsFlag(['codex', '--gskills', '--json'], 'codex')).toBe('only');
  expect(parseGskillsFlag(['codex', '--no-gskills', '--no-hooks'], 'codex')).toBe('off');
  for (const [args, harness] of [[['--gskills', '--no-gskills'], 'codex'], [['--gskills', '--no-hooks'], 'codex'], [['--gskills'], 'cursor'], [['--no-gskills', '--remove'], 'codex']] as const) {
    expect(parseGskillsFlag([...args], harness)).toHaveProperty('error');
  }
});
