/**
 * Whether this is a really new gbrain install, for the usage-count default
 * (docs/guides/telemetry.md). Every check answers "new" only on positive
 * evidence; anything unreadable, unknown or older counts as not new, and not
 * new never turns anything on.
 *
 * The first `gbrain setup` or `gbrain init` looks before anything of gbrain's
 * is written (`noteFirstRun`) and leaves telemetry/new-install.json. Init
 * reads that note back once it has created a brain in an empty database, so a
 * dry run or setup's own files in between do not look like an earlier install.
 * The next init takes the note away whatever it does, so only the first one can
 * be new, and it looks again at everything setup has not written itself by then.
 * A folder that was there without the note is an earlier install.
 *
 * `rememberInstall` leaves one empty file outside ~/.gbrain, so an install
 * whose folder was deleted, with or without an "off" in it, is not new again.
 *
 * GBRAIN_HOME keeps a brain and its answer in another folder. A brain in a
 * folder of the home folder is an earlier install, and so is a shell profile
 * that names a GBRAIN_ setting: the program that runs init may not have been
 * started from that shell. A brain gbrain cannot see is why one outside
 * ~/.gbrain gets the question at most.
 *
 * DO_NOT_TRACK or GBRAIN_TELEMETRY=off here, or DO_NOT_TRACK in a profile, says
 * no to the counts only. Such an install leaves its own note, new-no-counts.json,
 * and is new for everything else (GSkills): no notice, no question, nothing saved.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configDir, configPath } from '../config.ts';
import { spawnSync } from '../spawn.ts';
import { forcedOff, inCi, readSettings, telemetryDir } from './client.ts';
import { telemetryEndpoint } from './endpoint.ts';
import { asksLikeEurope, systemTimeZone } from './europe.ts';

/** False brings back the question for new installs too. */
export const ON_FOR_NEW_INSTALLS: boolean = true;

/** Tests may switch the default on for their own stand-in: only with the live address blocked in code. */
const switchedOn = (): boolean => ON_FOR_NEW_INSTALLS
  || (process.env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' && process.env.GBRAIN_TEST_ON_FOR_NEW_INSTALLS === '1');

const NOTE_TTL_MS = 24 * 3_600_000;
type Env = Record<string, string | undefined>;

const isSet = (v: string | undefined) => !!v && !/^(0|false|no|off)$/i.test(v.trim());

/** A test run: never new, unless it blocks the live address and sends to its own stand-in. */
export function inTestRun(env: Env = process.env): boolean {
  return env.NODE_ENV === 'test' || (env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' && telemetryEndpoint() === null);
}

/** True when `path` is there or cannot be checked. */
function mayExist(path: string): boolean {
  try { lstatSync(path); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code !== 'ENOENT' && (e as NodeJS.ErrnoException)?.code !== 'ENOTDIR'; }
}
/** The file's text, null when it is not there, undefined when it cannot be read. */
function textOf(path: string): string | null | undefined {
  try { return readFileSync(path, 'utf8'); } catch (e) { return ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException)?.code ?? '') ? null : undefined; }
}

export function seenPath(env: Env = process.env, home = homedir()): string {
  const state = env.XDG_STATE_HOME?.trim();
  return join(state?.startsWith('/') ? state : join(home, '.local', 'state'), 'gbrain', 'installed-before');
}

/** Agent settings that name a connected gbrain. */
function connectionFiles(env: Env, home: string): string[] {
  const claude = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const codex = env.CODEX_HOME?.trim() || join(home, '.codex');
  const config = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  const at = (p: string) => (/^~(?=\/|$)/.test(p) ? join(home, p.slice(1)) : p);
  return [
    ...['settings.json', 'settings.local.json', 'CLAUDE.md', '.claude.json', 'plugins/installed_plugins.json'].map(f => join(claude, f)),
    join(home, '.claude.json'),
    ...['config.toml', 'hooks.json', 'AGENTS.md'].map(f => join(codex, f)),
    join(home, '.cursor', 'mcp.json'),
    ...['opencode.json', 'opencode.jsonc', 'AGENTS.md'].flatMap(f => [join(config, 'opencode', f), ...(env.OPENCODE_CONFIG_DIR?.trim() ? [join(env.OPENCODE_CONFIG_DIR.trim(), f)] : [])]),
    ...(env.OPENCODE_CONFIG?.trim() ? [env.OPENCODE_CONFIG.trim()] : []),
    join(env.HERMES_HOME?.trim() || join(home, '.hermes'), 'config.yaml'),
    ...(env.OPENCLAW_CONFIG_PATH?.trim() ? [at(env.OPENCLAW_CONFIG_PATH.trim())] : []),
    ...(env.OPENCLAW_STATE_DIR?.trim() ? [join(at(env.OPENCLAW_STATE_DIR.trim()), 'openclaw.json')] : []),
    ...[home, ...(env.OPENCLAW_HOME?.trim() ? [at(env.OPENCLAW_HOME.trim())] : [])].flatMap(dir => entries(dir).filter(f => f.startsWith('.openclaw')).map(f => join(dir, f, 'openclaw.json'))),
    join(env.GEMINI_CONFIG_DIR?.trim() || join(env.GEMINI_CLI_HOME?.trim() || home, '.gemini'), 'settings.json'),
    ...['.mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.cursor/mcp.json', 'opencode.json', 'opencode.jsonc', '.codex/config.toml', '.gemini/settings.json'].map(f => join(process.cwd(), f)),
    join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    join(config, 'Claude', 'claude_desktop_config.json'),
  ];
}
/** Where zsh reads its files: the home folder, the folder ZDOTDIR names here or in ~/.zshenv, and the usual one below it. */
function zshFolders(env: Env, home: string, config: string): string[] {
  const named = [...(textOf(join(home, '.zshenv')) ?? '').matchAll(/\bZDOTDIR=["']?([^"'\s;#]+)/g)].map(m => m[1]!)
    .map(p => p.replace(/^~(?=\/|$)|\$HOME\b|\$\{HOME\}/g, home).replace(/\$XDG_CONFIG_HOME\b|\$\{XDG_CONFIG_HOME(?::-[^}]*)?\}/g, config));
  return [home, join(config, 'zsh'), ...(env.ZDOTDIR?.trim() ? [env.ZDOTDIR.trim()] : []), ...named];
}
/** Every file a shell or a login reads its settings from (listed in docs/guides/telemetry.md). */
function shellProfiles(env: Env, home: string): string[] {
  return [...new Set([env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), join(home, '.config')])].flatMap(config => [
    ...zshFolders(env, home, config).flatMap(dir => ['.zshenv', '.zprofile', '.zshrc', '.zlogin'].map(f => join(dir, f))),
    ...['.profile', '.bash_profile', '.bash_login', '.bashrc', '.bash_aliases'].map(f => join(home, f)),
    ...['config.fish', 'fish_variables'].map(f => join(config, 'fish', f)),
    ...[join(config, 'fish', 'conf.d'), join(config, 'environment.d')].flatMap(dir => entries(dir).filter(f => /\.(fish|conf)$/.test(f)).map(f => join(dir, f))),
  ]);
}
/** Whether a profile knows gbrain. One that cannot be read counts as knowing it. */
function profileNamesGbrain(path: string): boolean {
  const text = textOf(path);
  return text === undefined || /\bGBRAIN_[A-Z]/.test(text ?? '');
}
/** Whether a profile says no to every program: DO_NOT_TRACK with a value that means yes, outside a comment. */
function profileSaysNo(path: string): boolean {
  return (textOf(path) ?? '').split('\n').some(line =>
    isSet(/\bDO_NOT_TRACK(?:\s*[=:]\s*|\s+)["']?([^"'\s;]+)/.exec(line.replace(/(^|\s)#.*$/, ''))?.[1]));
}
/** macOS asks the person for permission before a program may look inside these. */
const MAC_ASKS_FIRST: ReadonlySet<string> = new Set(['Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures', 'Public']);

/** A brain GBRAIN_HOME put in another folder of the home folder, or a shell profile that tells of one. */
function hasBrainInAnotherFolder(env: Env, home: string): boolean {
  return shellProfiles(env, home).some(profileNamesGbrain)
    || entries(home).filter(f => process.platform !== 'darwin' || !MAC_ASKS_FIRST.has(f))
      .map(f => join(home, f, '.gbrain')).some(path => path !== configDir() && mayExist(path));
}
/** The home folder in this account's own record, whatever HOME says: Bun's `userInfo()` gives back HOME. Undefined when there is no record. */
export function accountHome(): string | undefined {
  const uid = String(process.getuid?.() ?? '');
  const record = (text: string | null | undefined) => text?.split('\n').map(line => line.trim().split(':')).find(fields => fields[2] === uid)?.at(-2) || undefined;
  const asked = (file: string, args: string[]) => record(spawnSync(file, args, { encoding: 'utf8', timeout: 2_000 }).stdout);
  return process.platform === 'darwin' ? asked('/usr/bin/id', ['-P']) : record(textOf('/etc/passwd')) ?? asked('getent', ['passwd', uid]);
}
/**
 * With HOME set to another folder, the home folder this account really has; and with sudo, a person whose answer lies in
 * a home folder this account may not even read. An account without a record counts as one with a brain. A test names its
 * own home, so that it never looks at the one it runs in.
 */
function hasBrainOfTheSamePerson(env: Env, home: string): boolean {
  if (process.platform === 'win32') return false;
  if (env.SUDO_USER?.trim() && env.SUDO_USER.trim() !== 'root') return true;
  const own = ownHome(env, home);
  if (!own) return true;
  return own !== home && (mayExist(join(own, '.gbrain')) || mayExist(seenPath({}, own)) || hasBrainInAnotherFolder({}, own));
}
// cwd-dotenv-ok: only read where a test has blocked every send
const ownHome = (env: Env, home: string): string | undefined => env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' ? env.GBRAIN_TEST_ACCOUNT_HOME ?? home : accountHome();
/** A no to usage counts, in this environment or in a shell profile of this person. It says nothing about an earlier install. */
function saysNoToCounts(env: Env = process.env, home = homedir()): boolean {
  if (forcedOff() || shellProfiles(env, home).some(profileSaysNo)) return true;
  const own = process.platform === 'win32' ? home : ownHome(env, home);
  return !!own && own !== home && shellProfiles({}, own).some(profileSaysNo);
}
const SERVICE_DIRS = (home: string) => [join(home, 'Library', 'LaunchAgents'), join(home, '.config', 'systemd', 'user')];

/** `mcpServers` anywhere in Claude Code's own state file; its project paths and history may name gbrain without a connection. */
function claudeStateNamesGbrain(text: string): boolean {
  const visit = (v: unknown): boolean => !!v && typeof v === 'object'
    && Object.entries(v).some(([k, inner]) => (k === 'mcpServers' ? /gbrain/i.test(JSON.stringify(inner)) : visit(inner)));
  try { return visit(JSON.parse(text)); } catch { return true; }
}

function namesGbrain(path: string): boolean {
  const text = textOf(path);
  if (text === null) return false;
  if (text === undefined) return true;
  if (path.endsWith('.claude.json')) return claudeStateNamesGbrain(text);
  return text.split('\n').some(line => /gbrain/i.test(line) && !/^\s*\[projects\./.test(line));
}

/** Empty when the folder is not there; one that cannot be listed throws, and its callers read that as not new. */
function entries(dir: string): string[] {
  try { return readdirSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return []; throw e; }
}

/** Anything outside ~/.gbrain an earlier gbrain could have left for this user, a database this shell names, or a check that failed. */
function hasStateElsewhere(env: Env = process.env, home = homedir()): boolean {
  if (env.GBRAIN_DATABASE_URL?.trim() || env.DATABASE_URL?.trim()) return true;
  return [seenPath(env, home), seenPath({}, home)].some(mayExist)
    || [...connectionFiles(env, home), ...connectionFiles({}, home)].some(namesGbrain)
    || SERVICE_DIRS(home).some(dir => entries(dir).some(f => /gbrain/i.test(f)))
    || hasBrainInAnotherFolder(env, home) || hasBrainOfTheSamePerson(env, home);
}
export const hasEarlierState = (env: Env = process.env, home = homedir()): boolean =>
  mayExist(configDir()) || entries(home).some(f => /^\.gbrain/i.test(f)) || hasStateElsewhere(env, home);

export interface MachineProbe { platform: string; env: Env; read(path: string): string | null; exists(path: string): boolean; macInVm(): boolean | null }
const realProbe = (): MachineProbe => ({
  platform: process.platform,
  env: process.env,
  read: p => textOf(p) ?? null,
  exists: mayExist,
  macInVm: () => {
    const r = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.hv_vmm_present'], { encoding: 'utf8', timeout: 2_000 });
    const out = r.status === 0 ? String(r.stdout).trim() : '';
    return out === '0' ? false : out === '1' ? true : null;
  },
});
const CLOUD_VARS = ['CODESPACES', 'GITPOD_WORKSPACE_ID', 'REPL_ID', 'KUBERNETES_SERVICE_HOST', 'REMOTE_CONTAINERS', 'CAPY_MACHINE_CONFIG', 'E2B_SANDBOX',
  'DAYTONA_SANDBOX_ID', 'CLAUDE_CODE_REMOTE', 'CLOUD_SHELL', 'AWS_EXECUTION_ENV', 'K_SERVICE', 'FLY_APP_NAME', 'RAILWAY_ENVIRONMENT', 'RENDER', 'MODAL_TASK_ID', 'container'];
/** SMBIOS chassis types of desktops, laptops, all-in-ones, tablets and mini PCs; servers and most virtual machines report others. */
const PERSONAL_CHASSIS: ReadonlySet<string> = new Set(['3', '4', '5', '6', '7', '8', '9', '10', '11', '13', '14', '15', '16', '24', '30', '31', '32', '35', '36']);

/** True only for a machine that shows it is somebody's own computer. A cloud machine, a container, WSL, Windows or an unknown one is not. */
export function isPersonalComputer(p: MachineProbe = realProbe()): boolean {
  if (CLOUD_VARS.some(k => isSet(p.env[k]))) return false;
  if (p.platform === 'darwin') return p.macInVm() === false;
  if (p.platform !== 'linux') return false;
  if (['/.dockerenv', '/run/.containerenv', '/run/systemd/container'].some(p.exists)) return false;
  if (!['systemd', 'init', 'runit', 'openrc-init', 's6-svscan'].includes(p.read('/proc/1/comm')?.trim() ?? '')) return false;
  if (/^flags\s*:.*\bhypervisor\b/m.test(p.read('/proc/cpuinfo') ?? 'flags: hypervisor')) return false;
  return PERSONAL_CHASSIS.has(p.read('/sys/class/dmi/id/chassis_type')?.trim() ?? '');
}

const notePath = () => join(telemetryDir(), 'new-install.json');
/** The same note for an install whose counts stay off: nothing that reads the first one can turn them on. */
const noCountsNotePath = () => join(telemetryDir(), 'new-no-counts.json');

/** These set up no brain, so they leave no note. After one that writes to ~/.gbrain, the next init is not new and stays off. */
const NO_NOTE_FLAGS = ['--help', '-h', '--instructions-only', '--skills-index-only', '--remove', '--status'];

/** Called before a `setup` or `init` writes anything: leaves the note when nothing of gbrain's was here. Never throws. */
export function noteFirstRun(command: string | undefined, argv: readonly string[]): void {
  try {
    if (!switchedOn() || (command !== 'setup' && command !== 'init') || NO_NOTE_FLAGS.some(f => argv.includes(f))) return;
    if (inCi() || inTestRun() || readSettings().answered_at || !telemetryEndpoint() || hasEarlierState()) return;
    const path = saysNoToCounts() ? noCountsNotePath() : notePath();
    mkdirSync(telemetryDir(), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({ at: new Date().toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
  } catch { /* silent-read-ok: no note means not new, so nothing turns on */ }
}

function noted(path: string, now = Date.now()): boolean {
  try {
    const age = now - Date.parse((JSON.parse(readFileSync(path, 'utf8')) as { at: string }).at);
    return age >= 0 && age < NOTE_TTL_MS;
  } catch { return false; } // silent-read-ok: no readable note means not new
}

/** Whether the next init would find the note, so a dry run can say what a new install gets. */
export const firstRunNoted = (): boolean => noted(notePath()) || noted(noCountsNotePath());

let firstInit: 'counts' | 'no_counts' | null = null;
/** Called once as an init starts: takes the note, so a later init is never new, and looks again outside ~/.gbrain. Never throws. */
export function takeFirstRunNote(): void {
  firstInit = null;
  try {
    const withCounts = noted(notePath()), isNoted = firstRunNoted();
    rmSync(notePath(), { force: true });
    rmSync(noCountsNotePath(), { force: true });
    if (isNoted && !existsSync(configPath()) && !hasStateElsewhere()) firstInit = withCounts && !saysNoToCounts() ? 'counts' : 'no_counts';
  } catch { /* silent-read-ok: a note that cannot be taken means not new */ }
}

/** Leaves the empty file that marks this user as having had gbrain, once a brain or an answer exists: also in the usual place when XDG_STATE_HOME names another, which a later shell may not. Never throws. */
export function rememberInstall(): void {
  try {
    if (inTestRun() || (!existsSync(configPath()) && !existsSync(join(telemetryDir(), 'settings.json')))) return;
  } catch { return; } // silent-read-ok: a folder that cannot be named holds no brain to remember
  for (const path of new Set([seenPath(), seenPath({})])) {
    try {
      if (existsSync(path)) continue;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, '', { mode: 0o600 });
    } catch { /* silent-read-ok: an unwritable state folder leaves only the other traces */ }
  }
}

/** `on`: new, outside Europe, in ~/.gbrain on somebody's own computer. `ask`: new, but nothing is sent without a yes. `no_counts`: new, but the person said no to counts already, so nothing is shown or saved about them. Null: not new, today's setting stays. */
export type NewInstall = 'on' | 'ask' | 'no_counts' | null;

/** Decided by init after it created a brain; `emptyDatabase` says the database held no gbrain table before. */
export function newInstall(facts: { emptyDatabase: boolean }): NewInstall {
  if (!switchedOn() || !facts.emptyDatabase) return null;
  if (inCi() || inTestRun() || process.env.GBRAIN_INIT_SKIP_FIRST_RUN === '1' || readSettings().answered_at || !telemetryEndpoint()) return null;
  if (existsSync(join(telemetryDir(), 'settings.json')) || !firstInit) return null;
  if (firstInit === 'no_counts' || forcedOff()) return 'no_counts';
  if (asksLikeEurope(systemTimeZone()) || configDir() !== join(homedir(), '.gbrain')) return 'ask';
  const testMachine = process.env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' && process.env.GBRAIN_TEST_PERSONAL_COMPUTER === '1';
  return testMachine || isPersonalComputer() ? 'on' : 'ask';
}
