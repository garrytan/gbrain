/**
 * setup-gskills.ts: gbrain's side of GSkills (github.com/garrytan/gskills), the skills an agent runs when asked.
 * A person who is new to gbrain gets them from `gbrain setup claude-code` or `codex`; everybody else gets one offer
 * line, once. `gbrain setup <program> --gskills` adds them later and does nothing else.
 *
 * gbrain is connected and checked before any of this runs. Nothing here throws, asks, waits longer than its limit or
 * changes setup's exit code: what went wrong is one line in the outcome.
 *
 * Only the release named in GSKILLS_PIN is ever run, after its SHA-256 matched the one in this file. Usage counts:
 * GSkills hears "new" only when gbrain's own new-install check said so (core/telemetry/new-install.ts); in every
 * other case it hears "upgrade" and keeps its counts off.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDir, configPath, loadConfig, loadConfigFileOnly, saveConfig, type GBrainConfig } from '../core/config.ts';
import { readConfigFileStrict } from '../core/gbrain-home-guard.ts';
import { claudeSetupPaths, readSetupReceipt } from '../core/setup/claude-code.ts';
import { codexSetupPaths, readCodexSetupReceipt } from '../core/setup/codex.ts';
import { spawn } from '../core/spawn.ts';
import { forcedOff, inCi, telemetryDir } from '../core/telemetry/client.ts';
import { firstRunNoted, inTestRun } from '../core/telemetry/new-install.ts';
import type { UsageCounts } from './usage-counts.ts';

export type GskillsProgram = 'claude-code' | 'codex';
interface GskillsPin { tag: string; sha256: string; url?: string }

/**
 * The GSkills release gbrain installs: its tag and the SHA-256 of gskills-install-<tag>.tar.gz. Null switches all of
 * this off: gbrain then says and does nothing about GSkills.
 */
export const GSKILLS_PIN: GskillsPin | null = { tag: 'v1.9.0', sha256: '905eb349f54c1455cbfd821cc57064ddb4e9c0d25686eaa212769525f90bc34e' };

export const GSKILLS_INSTALL_KEY = 'gskills.install';
/** Set on the installer: the `gbrain setup` it starts in turn writes only the skill resolver (setup.ts), with this launcher. */
export const SETUP_FOR_GSKILLS = 'GBRAIN_SETUP_FOR_GSKILLS';
const LABEL: Record<GskillsProgram, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };
const DAY_MS = 24 * 3_600_000;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Milliseconds: the download, download and installer together, and SIGTERM to SIGKILL. */
interface Limits { download: number; all: number; kill: number }
const LIMITS: Limits = { download: 20_000, all: 60_000, kill: 3_000 };
const ASKED_LIMITS: Limits = { download: 120_000, all: 300_000, kill: 3_000 };

let testPin: { pin: GskillsPin; limits?: Partial<Limits> } | null = null;
/** A test run never downloads the real release. */
const activePin = (): GskillsPin | null => testPin?.pin ?? (inTestRun() || process.env.GBRAIN_TEST_BLOCK_LIVE_TELEMETRY === '1' ? null : GSKILLS_PIN); // cwd-dotenv-ok: it can only keep GSkills out

export interface GskillsOutcome {
  /** installed, current, skipped and failed as GSkills answers them; skipped also when gbrain left it alone; planned under --dry-run. */
  status: 'installed' | 'current' | 'skipped' | 'failed' | 'offered' | 'planned';
  reason: string | null;
  message: string;
  /** What to run to add GSkills now. */
  command?: string;
  version?: string | null;
  skills?: number | null;
  next?: string[];
  /** GSkills' own notice or question about its usage counts, shown word for word. */
  usage_counts?: { state: string; text: string | null; agent: string | null } | null;
  /** The installer's last line on stderr, when it failed. */
  detail?: string;
  seconds?: number;
}

export const addCommand = (program: GskillsProgram): string => `gbrain setup ${program} --gskills`;

/** `only`: --gskills, add GSkills and change nothing else. `off`: --no-gskills, saved. A string is the exit-2 refusal. */
export type GskillsChoice = 'auto' | 'only' | 'off';
export function parseGskillsFlag(args: string[], harness: string | undefined): GskillsChoice | { error: string } {
  const only = args.includes('--gskills'), off = args.includes('--no-gskills');
  if (!only && !off) return 'auto';
  if (only && off) return { error: 'pass --gskills or --no-gskills, not both' };
  if (harness !== 'claude-code' && harness !== 'codex') return { error: `--${only ? '' : 'no-'}gskills applies to gbrain setup claude-code or codex; nothing was written` };
  if (off) return ['--remove', '--instructions-only', '--skills-index-only'].some(f => args.includes(f)) ? { error: '--no-gskills applies to a setup that connects the brain, not --remove, --instructions-only or --skills-index-only; nothing was written' } : 'off';
  const other = args.find(a => a.startsWith('-') && !['--gskills', '--json', '--dry-run', '--gbrain-bin'].includes(a));
  return other ? { error: `--gskills adds GSkills and changes nothing else, so it can't be combined with ${other}; nothing was written` } : 'only';
}

const statePath = () => join(configDir(), 'gskills.json');
/** `setup_at`: the first setup after a new install. Only that one may turn GSkills' counts on. */
interface State { new_install_at?: string; setup_at?: string; offered_at?: string }
function readState(): State {
  try { return JSON.parse(readFileSync(statePath(), 'utf8')) as State; } catch { return {}; } // silent-read-ok: no readable note means not new and not offered yet
}
function writeState(change: State): void {
  try { writeFileSync(statePath(), `${JSON.stringify({ ...readState(), ...change })}\n`, { mode: 0o600 }); } catch { /* silent-read-ok: without the note nothing is installed by itself and the offer shows again */ }
}
const inLastDay = (at: string | undefined): boolean => { const age = Date.now() - Date.parse(at ?? ''); return age >= 0 && age < DAY_MS; };

/** Called by `gbrain init` once it knows this is a really new install, so the `gbrain setup` that follows knows it too. */
export function noteNewInstallForGskills(): void {
  if (activePin() && existsSync(configPath())) writeState({ new_install_at: new Date().toISOString() });
}

const settingOff = (): boolean => {
  try { return loadConfigFileOnly()?.gskills?.install === 'off'; } catch { return true; } // silent-read-ok: a config that cannot be read may say no
};
/** --no-gskills: saved for good. False when it could not be. */
export function saveGskillsOff(): boolean {
  try {
    const cfg = readConfigFileStrict(configPath) as GBrainConfig | null;
    if (!cfg) return false;
    if (cfg.gskills?.install !== 'off') saveConfig({ ...cfg, gskills: { ...cfg.gskills, install: 'off' } });
    return true;
  } catch { return false; } // silent-read-ok: the outcome says that the setting was not saved
}

const onlyFile = (dir: string, name: string): boolean => {
  try { const names = readdirSync(dir); return names.length === 1 && names[0] === name; } catch { return false; } // silent-read-ok: a folder that cannot be read counts as GSkills being here
};
const gskillsHome = () => process.env.GSKILLS_HOME?.trim() || join(homedir(), '.gskills');
/** `unfinished`: an earlier try of ours stopped halfway, and calling again finishes it. `removed`: `gskills uninstall` leaves only the choice about usage counts. */
function gskillsHere(): 'no' | 'unfinished' | 'removed' | 'yes' {
  if (!existsSync(gskillsHome())) return 'no';
  if (onlyFile(gskillsHome(), 'telemetry') && onlyFile(join(gskillsHome(), 'telemetry'), 'choice.json')) return 'removed';
  return existsSync(join(gskillsHome(), 'from-gbrain.json')) ? 'unfinished' : 'yes';
}

/** GSkills' own list says this program has it already. */
function gskillsHas(program: GskillsProgram): boolean {
  try { return !!JSON.parse(readFileSync(join(gskillsHome(), 'state.json'), 'utf8')).harnesses?.[program]; } catch { return false; } // silent-read-ok: then the line about adding it is said
}

/** Where gbrain never starts GSkills by itself. */
function blocked(): { reason: string; why: string } | null {
  if (process.env.GBRAIN_NO_GSKILLS?.trim() && !/^(0|false|no|off)$/i.test(process.env.GBRAIN_NO_GSKILLS.trim())) return { reason: 'env_off', why: 'GBRAIN_NO_GSKILLS is set' };
  if (settingOff()) return { reason: 'setting_off', why: `${GSKILLS_INSTALL_KEY} is off` };
  if (loadConfigFileOnly()?.remote_mcp) return { reason: 'hosted_brain', why: 'the brain is hosted' };
  if (inCi()) return { reason: 'ci', why: 'this is a CI run' };
  if (process.platform === 'win32') return { reason: 'unsupported_system', why: "GSkills doesn't run on Windows" };
  return null;
}

/** One line, once per person. */
function offer(program: GskillsProgram): GskillsOutcome | null {
  if (readState().offered_at) return null;
  writeState({ offered_at: new Date().toISOString() });
  return { status: 'offered', reason: null, command: addCommand(program),
    message: `GSkills gives ${LABEL[program]} ready-made skills (research, fact checks, saving web pages, book and meeting notes). Add them: ${addCommand(program)}. This is said once.` };
}

export interface GskillsStep {
  program: GskillsProgram;
  launcher: string;
  choice: GskillsChoice;
  dryRun: boolean;
  scope: 'user' | 'project';
  /** Setup's own check of the connection passed. */
  connected: boolean;
  /** The person said no to hooks, or chose another way to load skills: GSkills would add a hook, so it waits for a yes. */
  keepAsIs: boolean;
  /** What this run's `gbrain init` said about usage counts; null when it made no new install. */
  counts: UsageCounts | null;
}

/** The GSkills step of one `gbrain setup claude-code|codex`, after gbrain itself is connected. Null when there is nothing to say. */
export async function gskillsFor(step: GskillsStep): Promise<GskillsOutcome | null> {
  try {
    const { program } = step;
    const first = !readState().setup_at;
    if (first && !step.dryRun && inLastDay(readState().new_install_at)) writeState({ setup_at: new Date().toISOString() });
    if (step.choice === 'off') {
      if (step.dryRun) return { status: 'planned', reason: 'flag_off', message: `GSkills: would not be added, and ${GSKILLS_INSTALL_KEY} would be set to off (--no-gskills).` };
      return { status: 'skipped', reason: 'flag_off', message: saveGskillsOff() ? `GSkills: not added, now or later (--no-gskills). Add it any time: ${addCommand(program)}` : `GSkills: not added (--no-gskills), but that could not be saved. Run: gbrain config set ${GSKILLS_INSTALL_KEY} off` };
    }
    if (!activePin() || process.env.GSKILLS_INSTALLING || !step.connected) return null;
    const here = gskillsHere();
    const fresh = inLastDay(readState().new_install_at);
    const isNew = step.dryRun ? firstRunNoted() || fresh : step.counts !== null || fresh || here === 'unfinished';
    if (here === 'yes') return isNew && !gskillsHas(program) ? { status: 'skipped', reason: 'earlier_gskills', command: addCommand(program), message: `GSkills is already on this computer, so gbrain left it alone. Add it to ${LABEL[program]}: ${addCommand(program)}` } : null;
    const stop = blocked() ?? (step.scope === 'project' ? { reason: 'project_scope', why: 'this setup is for one project' } : null);
    if (stop) return isNew ? { status: 'skipped', reason: stop.reason, command: addCommand(program), message: `GSkills wasn't added (${stop.why}). Add it: ${addCommand(program)}` } : null;
    if (here === 'removed') return { status: 'skipped', reason: 'removed', command: addCommand(program), message: `GSkills was removed from this computer, so gbrain didn't add it again. Add it to ${LABEL[program]}: ${addCommand(program)}` };
    if (!isNew || step.keepAsIs) return step.dryRun ? null : offer(program);
    if (step.dryRun) return { status: 'planned', reason: null, message: `GSkills: would add its skills to ${LABEL[program]} (about 8 MB, a minute at most). Without them: --no-gskills` };
    const counts = here === 'unfinished' ? null : step.counts?.state === 'on' || (step.counts === null && first && countsJustTurnedOn()) ? 'on' : step.counts?.state === 'off_until_yes' ? 'ask' : null;
    return await install(program, step.launcher, counts, LIMITS);
  } catch (e) {
    return failed(step.program, 'error', (e as Error).message);
  }
}

/** `gbrain setup <program> --gskills`: the person asked, so an earlier GSkills or a saved "off" doesn't stop it; GSkills answers what it finds. */
export async function gskillsAsked(program: GskillsProgram, launcher: string, dryRun: boolean): Promise<GskillsOutcome> {
  try {
    if (!activePin()) return { status: 'failed', reason: 'not_released', message: "GSkills can't be added by this gbrain version yet. Upgrade gbrain, or install it from https://github.com/garrytan/gskills#quickstart" };
    if (process.env.GSKILLS_INSTALLING) return { status: 'skipped', reason: 'called_by_gskills', message: 'GSkills is being installed right now.' };
    if (process.platform === 'win32') return { status: 'skipped', reason: 'unsupported_system', message: "GSkills doesn't run on Windows." };
    if (loadConfigFileOnly()?.remote_mcp) return { status: 'skipped', reason: 'hosted_brain', message: 'Your brain is hosted, so GSkills is installed on its own: https://github.com/garrytan/gskills#quickstart' };
    if (!loadConfig()) return { status: 'failed', reason: 'no_brain', command: `gbrain setup ${program}`, message: `There is no brain on this computer yet, so set up GBrain first: gbrain setup ${program}` };
    if (dryRun) return { status: 'planned', reason: null, message: `GSkills: would add its skills to ${LABEL[program]} (about 8 MB).` };
    return await install(program, launcher, null, ASKED_LIMITS);
  } catch (e) {
    return failed(program, 'error', (e as Error).message);
  }
}

/** The offer `gbrain post-upgrade` makes, for a program gbrain setup connected. */
export function gskillsUpgradeOffer(): GskillsOutcome | null {
  try {
    if (!activePin() || process.env.GSKILLS_INSTALLING || blocked() || ['yes', 'removed'].includes(gskillsHere())) return null;
    const program: GskillsProgram | null = readSetupReceipt(claudeSetupPaths({ name: 'gbrain', scope: 'user' }).receiptPath).setup ? 'claude-code'
      : readCodexSetupReceipt(codexSetupPaths('gbrain').receiptPath).setup ? 'codex' : null;
    return program ? offer(program) : null;
  } catch { return null; } // silent-read-ok: an offer is never worth a failed upgrade
}

/** What a run prints for a person or an agent reading plain text; GSkills' usage notice comes later, after gbrain's own. */
export const gskillsLines = (o: GskillsOutcome): string[] => [o.message, ...(o.next ?? [])];
export function gskillsNotice(o: GskillsOutcome | null, person: boolean): string {
  const u = o?.usage_counts;
  return u?.text ? `\n${u.text}\n${person || !u.agent ? '' : `\n${u.agent}\n`}` : '';
}

/** After a separate `gbrain init`: whether that init turned gbrain's own counts on in the last day. */
function countsJustTurnedOn(): boolean {
  try {
    const s = JSON.parse(readFileSync(join(telemetryDir(), 'settings.json'), 'utf8')) as { tier?: string; default_on_at?: string };
    return s.tier === 'anonymous' && inLastDay(s.default_on_at) && !forcedOff();
  } catch { return false; } // silent-read-ok: unreadable means the counts stay off
}

const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const text = (v: unknown, max = 4_000): string | null => (typeof v === 'string' && v.trim() ? v.replace(control, '').slice(0, max) : null);
const line = (v: unknown): string | null => text(v)?.replace(/\s+/g, ' ').trim().slice(0, 300) || null;

function failed(program: GskillsProgram, reason: string, why: string, detail?: string): GskillsOutcome {
  const short = (line(why) ?? 'unknown reason').replace(/[.\s]+$/, '');
  return { status: 'failed', reason, command: addCommand(program), ...(detail ? { detail } : {}),
    message: `GSkills wasn't added (${short}). GBrain works without it. Try again: ${addCommand(program)}` };
}

async function install(program: GskillsProgram, launcher: string, counts: 'on' | 'ask' | null, limits: Limits): Promise<GskillsOutcome> {
  const { tag, sha256, url } = activePin()!;
  const limit = { ...limits, ...testPin?.limits };
  const started = Date.now();
  const deadline = started + limit.all;
  process.stderr.write(`GBrain is connected. Adding GSkills (up to ${Math.round(limit.all / 1000)} seconds; Ctrl-C skips it)...\n`);
  const stopper = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const onSignal = () => stopper.abort();
  for (const s of signals) process.on(s, onSignal);
  let dir: string | null = null;
  try {
    const archive = await download(url ?? `https://github.com/garrytan/gskills/releases/download/${tag}/gskills-install-${tag}.tar.gz`, limit.download, stopper.signal);
    if (stopper.signal.aborted) return failed(program, 'stopped', 'it was stopped');
    if ('why' in archive) return failed(program, 'download_failed', archive.why);
    if (createHash('sha256').update(archive.bytes).digest('hex') !== sha256) return failed(program, 'checksum_mismatch', 'the download is not the release gbrain expects, so nothing of it was run');
    dir = mkdtempSync(join(tmpdir(), 'gbrain-gskills-'));
    writeFileSync(join(dir, 'gskills.tar.gz'), archive.bytes);
    const unpacked = await run('tar', ['-xzof', 'gskills.tar.gz'], dir, process.env, deadline, limit.kill, stopper.signal);
    if (unpacked.code !== 0) return failed(program, unpacked.stopped ?? 'unpack_failed', unpacked.stopped ? STOPPED[unpacked.stopped] : 'its archive could not be unpacked', unpacked.lastError);
    const seconds = Math.min(600, Math.max(5, Math.floor((deadline - Date.now()) / 1000) - 5));
    const answer = await run('sh', ['./install.mjs', '--from-gbrain', counts ? 'new' : 'upgrade', '--harness', program, '--usage-counts', counts ?? 'off', '--time-limit', String(seconds)],
      join(dir, `gskills-install-${tag}`), { ...process.env, GBRAIN_BIN: launcher, [SETUP_FOR_GSKILLS]: launcher }, deadline, limit.kill, stopper.signal);
    return { ...readAnswer(program, answer), seconds: Math.round((Date.now() - started) / 100) / 10 };
  } finally {
    for (const s of signals) process.off(s, onSignal);
    if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* silent-read-ok: the system clears its temporary folder */ }
  }
}

const STOPPED = { timed_out: 'it took too long', stopped: 'it was stopped' } as const;
const EXITS: Record<string, readonly number[]> = { installed: [0], current: [10], skipped: [11], failed: [1, 2] };

function readAnswer(program: GskillsProgram, r: RunResult): GskillsOutcome {
  if (r.stopped) return failed(program, r.stopped, STOPPED[r.stopped], r.lastError);
  let doc: Record<string, any> | null = null;
  try { doc = JSON.parse(r.stdout) as Record<string, any> | null; } catch { /* silent-read-ok: no readable answer is a failure, said below */ }
  const status = doc?.status as string;
  if (!doc || typeof doc !== 'object' || doc.product !== 'gskills' || !Object.hasOwn(EXITS, status) || !EXITS[status]!.includes(r.code ?? -1)) return failed(program, 'no_answer', 'its installer gave no readable answer', r.lastError);
  const u = doc.usage_counts;
  const usage = u && typeof u === 'object' && typeof u.state === 'string' ? { usage_counts: { state: u.state, text: text(u.text), agent: text(u.agent) } } : {};
  if (status === 'failed') return { ...failed(program, line(doc.error?.code) ?? 'installer_failed', line(doc.error?.message) ?? 'its installer failed', r.lastError), ...usage };
  return {
    status: status as GskillsOutcome['status'], reason: line(doc.reason),
    message: line(doc.message) ?? `GSkills: ${status}.`,
    version: line(doc.version), skills: typeof doc.skills === 'number' ? doc.skills : null,
    next: status === 'installed' && Array.isArray(doc.next) ? doc.next.map(line).filter((l): l is string => l !== null).slice(0, 5) : [],
    ...usage,
  };
}

async function download(url: string, limitMs: number, stop: AbortSignal): Promise<{ bytes: Uint8Array } | { why: string }> {
  const late = AbortSignal.timeout(limitMs);
  try {
    const res = await fetch(url, { signal: AbortSignal.any([late, stop]) });
    if (!res.ok || !res.body) return { why: `the download answered ${res.status}` };
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.byteLength;
      if (size > MAX_ARCHIVE_BYTES) return { why: 'the download is larger than it should be' };
      parts.push(part);
    }
    return { bytes: Buffer.concat(parts) };
  } catch {
    return { why: late.aborted ? 'the download took too long' : 'it could not be downloaded' };
  }
}

interface RunResult { code: number | null; stdout: string; lastError?: string; stopped?: 'timed_out' | 'stopped' }

/** Runs one program in a process group of its own, with nothing on standard input, and leaves no process of that group behind. */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, deadline: number, killAfterMs: number, stop: AbortSignal): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = '', err = '', over = false;
    let stopped: RunResult['stopped'];
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const signal = (name: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, name); } catch { /* silent-read-ok: the group is gone */ } };
    const timers: ReturnType<typeof setTimeout>[] = [];
    const done = (code: number | null) => {
      if (over) return;
      over = true;
      for (const t of timers) clearTimeout(t);
      stop.removeEventListener('abort', onStop);
      signal('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      const lastError = line(err.trim().split('\n').at(-1));
      resolve({ code, stdout: out, ...(lastError ? { lastError } : {}), ...(stopped ? { stopped } : {}) });
    };
    const end = (why: NonNullable<RunResult['stopped']>) => {
      if (stopped || over) return;
      stopped = why;
      signal('SIGTERM');
      timers.push(setTimeout(() => done(null), killAfterMs));
    };
    const onStop = () => end('stopped');
    child.stdout?.on('data', (d) => { if (out.length < 1_000_000) out += d; });
    child.stderr?.on('data', (d) => { err = (err + d).slice(-8_000); });
    child.on('error', (e) => { err = e.message; done(null); });
    child.on('close', done);
    child.on('exit', (code) => { timers.push(setTimeout(() => done(code), 500)); });
    timers.push(setTimeout(() => end('timed_out'), Math.max(0, deadline - Date.now())));
    if (stop.aborted) onStop(); else stop.addEventListener('abort', onStop);
  });
}

export const __testing = { setPin: (pin: typeof testPin) => { testPin = pin; } };
