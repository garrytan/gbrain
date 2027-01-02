/**
 * `gbrain autopilot` on the opt-in rust-next engine: a timer. It runs the commands that keep a brain up to date, each as a process of its own, and says
 * how they went in its log and in `autopilot.json` in the brain's folder. There is no queue: what failed is done by the next round, which starts from
 * what the brain has. Installing, pausing and status are the other engines'.
 */
import { mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomic-write.ts';
import { autopilotLockPath, autopilotPauseReason } from '../../core/autopilot-paths.ts';
import { loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
import { onePasswordSyncDue, resumeOnePassword, SYNC_ARGS } from '../../core/creds/onepassword-schedule.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { registerSignalOwner } from '../../core/process-cleanup.ts';
import { isDue } from '../../core/rust-next/backup-settings.ts';
import { isRustNext } from '../../core/rust-next/kind.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { spawn } from '../../core/spawn.ts';
import { archiveState, savesByItself } from './archive.ts';
import { keeper, rustNextConfig } from './client.ts';
import { onlyTheHost, read, usage } from './sources.ts';

const HOUR = 3_600_000;
/** A first reading of a mailbox takes hours. After that a command hangs. */
const MOST_MS = 6 * HOUR;
interface Step { name: string; args: string[]; everyMs: number; when?: (dir: string, config: GBrainConfig) => boolean }
const STEPS: Step[] = [
  { name: 'sync', args: ['sync'], everyMs: 0 },
  // Once a day. One that failed is tried again later that day, not each hour: a disk without room stays so.
  { name: 'backup', args: ['engine', 'backup'], everyMs: 6 * HOUR, when: (dir, config) => isDue(config, dir) },
  // Once it's turned on or was run by hand.
  { name: 'chats', args: ['transcripts', 'archive', 'run'], everyMs: HOUR, when: dir => savesByItself(archiveState(dir)) },
  // Once `gbrain creds 1password sync` was run. The sync keeps its own hour, and waits longer after a failure.
  { name: '1password', args: [...SYNC_ARGS], everyMs: 0, when: onePasswordSyncDue },
];
export interface Went { at: string; ok: boolean; seconds: number; /** What it said when it failed. */ said?: string }
const file = (dir: string) => join(dir, 'autopilot.json');
/** How each command went the last time. */
export function lastRounds(dir: string): Record<string, Went> {
  // silent-read-ok: without the file, or with one that can't be read, everything is due.
  try { return JSON.parse(readFileSync(file(dir), 'utf8')) as Record<string, Went>; } catch { return {}; }
}

const HELP = `Usage: gbrain autopilot [--interval <seconds>]
       gbrain autopilot --install [--target macos|linux-systemd|ephemeral-container|linux-cron] | --uninstall
       gbrain autopilot --status [--json] | pause [--reason <text>] | resume

Keeps the brain up to date: every five minutes, or every --interval seconds, it runs \`gbrain sync\`, which takes in what is new in your
folders, at Google and at the services you added, and has it embedded. Once an hour it saves your chats, when \`gbrain transcripts archive on\` was run, and brings in
keys that changed in 1Password, when it is connected. Once a day it backs up the whole brain and keeps the last seven
(\`gbrain engine backup --help\`).
--install starts it with the machine. While it runs, the engine stays open, so questions don't wait for it. That takes about 0.2 GB of
memory with 50,000 pages, and 2 to 3 GB with a million.

This is the opt-in rust-next engine. It needs no worker and has no nightly upkeep yet.
`;
const say = (text: string) => process.stdout.write(`[autopilot] ${new Date().toISOString()} ${text}\n`);

export async function runRustNextAutopilot(config: GBrainConfig, args: string[]): Promise<void> {
  if (args[0] === 'help' || args.some(a => a === '--help' || a === '-h')) { process.stdout.write(HELP); return; }
  onlyTheHost('`gbrain autopilot`');
  if (args.includes('--retry-global')) throw rustNextRefusal('`gbrain autopilot --retry-global`');
  const { dir } = rustNextConfig(config);
  const { runAutopilot, acquireAutopilotLock } = { ...await import('../../commands/autopilot.ts'), ...await import('../../commands/autopilot-daemon.ts') };
  // The installer asks its engine only for its kind and one setting that this one hasn't. The folder it watches for is the brain's.
  if (args.includes('--install')) { await runAutopilot({ kind: 'rust-next', getConfig: async () => null } as unknown as BrainEngine, args.includes('--repo') ? args : [...args, '--repo', dir]); return; }

  // An installed job names the folder of the engine it was made for.
  const { flags } = read('gbrain autopilot', args, ['--repo', '--interval'], ['--json', '--no-worker', '--inline'], 0);
  const every = Number(flags.get('--interval') ?? 300) * 1000;
  if (!(every >= 1000)) throw usage('--interval takes the seconds from one round to the next.', 'Such as --interval 300.');
  const lock = autopilotLockPath();
  mkdirSync(dirname(lock), { recursive: true });
  acquireAutopilotLock(lock);
  // `--status` goes by the age of the lock.
  const beat = () => { try { utimesSync(lock, new Date(), new Date()); } catch { writeFileSync(lock, String(process.pid)); } };
  const stop = new AbortController();
  // The command that runs is ended first, then the lock goes.
  registerSignalOwner('autopilot', () => stop.abort());

  const run = async ({ name, args: command }: Step, before: Went | undefined): Promise<{ went: Went; line: string }> => {
    const started = Date.now();
    const runtime = /[/\\](bun|node)(\.exe)?$/.test(process.execPath) ? [process.argv[1]!] : [];
    const child = spawn(process.execPath, [...runtime, '--brain', 'host', ...command], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Which of the two comes first changes from round to round. What went wrong is on stderr, and `gbrain doctor` shows how it begins.
    const said = { err: '', out: '' };
    const bothEnds = (text: string) => text.length > 8000 ? `${text.slice(0, 4000)}\n…\n${text.slice(-3900)}` : text;
    child.stderr?.on('data', (part: Buffer) => { said.err = bothEnds(said.err + part.toString()); });
    child.stdout?.on('data', (part: Buffer) => { said.out = bothEnds(said.out + part.toString()); });
    const kill = () => { child.kill('SIGTERM'); };
    stop.signal.addEventListener('abort', kill, { once: true });
    const alive = setInterval(beat, 60_000), tooLong = setTimeout(kill, MOST_MS);
    const code = await new Promise<number | string>(done => { child.on('error', e => done(e.message)); child.on('close', (n, signal) => done(n ?? signal ?? 'ended')); });
    clearInterval(alive); clearTimeout(tooLong); stop.signal.removeEventListener('abort', kill);
    const went: Went = { at: new Date().toISOString(), ok: code === 0, seconds: Math.round((Date.now() - started) / 1000), ...(code === 0 ? {} : { said: `${said.err.trim()}\n${said.out.trim()}`.trim() || String(code) }) };
    // The same trouble isn't written out again every five minutes.
    return { went, line: went.ok ? `${name}: done in ${went.seconds} s` : `${name}: failed (${code})${went.said === before?.said ? ', as before' : `\n${went.said}`}` };
  };

  await resumeOnePassword();
  // Otherwise the engine would open the brain anew each round, and so would whoever asks between two.
  const kept = keeper(rustNextConfig(config));
  say(`starting, a round every ${every / 1000} s`);
  // Nothing syncs Slack or the chats here, so this is what encrypts a sign-in from before encryption and tries it.
  void import('../../core/connectors/sign-in-custody.ts').then(m => m.tendSignIns()).catch(() => { /* silent-read-ok: doctor names what is still readable */ });
  for (let paused = false; !stop.signal.aborted;) {
    beat();
    const now = loadConfigFileOnly();
    if (!isRustNext(now) || rustNextConfig(now!).dir !== dir) { say('the brain in config.json is another one now, so this ends'); break; }
    const why = autopilotPauseReason();
    if (why === null) for (const step of STEPS) {
      const last = lastRounds(dir)[step.name];
      if (stop.signal.aborted || last && Date.now() - Date.parse(last.at) < step.everyMs) continue;
      let ended: Awaited<ReturnType<typeof run>> | null;
      try { ended = step.when && !step.when(dir, now!) ? null : await run(step, last); } catch (e) { const said = (e as Error).message; ended = { went: { at: new Date().toISOString(), ok: false, seconds: 0, said }, line: `${step.name}: ${said}` }; }
      await kept.again();
      if (!ended || stop.signal.aborted) continue;
      atomicWriteFileSync(file(dir), `${JSON.stringify({ ...lastRounds(dir), [step.name]: ended.went }, null, 1)}\n`, { mode: 0o600 });
      // Only now: whoever reads that line finds the round in the file.
      say(ended.line);
    } else if (!paused) { kept.letGo(); say(`paused: ${why}`); }
    paused = why !== null;
    if (!stop.signal.aborted) await new Promise<void>(done => { const timer = setTimeout(done, every); stop.signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true }); });
  }
  kept.letGo();
  if (readFileSync(lock, 'utf8').trim() === String(process.pid)) unlinkSync(lock);
}
