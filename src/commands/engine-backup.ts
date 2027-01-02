/**
 * `gbrain engine backup`: the whole brain of the opt-in rust-next engine into a folder of backups, also while it's in use. `gbrain autopilot` runs it once
 * a day. `gbrain engine restore`: the brain made again from there, in a new folder or in the place of the one that is there. Both are the engine's work.
 * What is added here is what the brain's folder doesn't have: the settings in config.json, without any key or password, and the hashes of its agents' keys.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { keysFolder } from '../cli/rust-next/auth.ts';
import { ask, rustNextConfig } from '../cli/rust-next/client.ts';
import { atomicWriteFileSync } from '../core/atomic-write.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';
import { configPath, loadConfigFileOnly, saveConfig, type GBrainConfig } from '../core/config.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { backupSettings, checkFolder, notInIt, type NotInIt } from '../core/rust-next/backup-settings.ts';
import { isRustNext } from '../core/rust-next/kind.ts';
import { engineProgram } from '../core/rust-next/program.ts';
import { spawn } from '../core/spawn.ts';
import { reason } from './engine-copy.ts';

const HELP = {
  backup: `Usage: gbrain engine backup [--to <folder>] [--json]
       gbrain engine backup --list [--to <folder>] [--json]

Backs up this brain on the opt-in Rust engine: every page with its history, facts, chats, who is in, embeddings, and the commits of its
repositories. Saves and searches go on meanwhile. Only what is new since the last backup takes room, and the last seven stay. It leaves room
on the disk: if there's too little, the oldest backup goes first, and the newest never.

If the commits of a repository can't be read, the backup has everything else, and this says so and ends with 1. The last backup that has them stays.

gbrain autopilot does it once a day. Settings:
  gbrain config set backup.folder <folder>   Where they go. Without it, <brain>-backups beside the brain, which a lost disk takes along
  gbrain config set backup.daily false       None by itself

The folder has your private pages too. Only you can read it on this machine; keep a copy of it as you would keep them. Passwords and the keys
of your models aren't in it.
`,
  restore: `Usage: gbrain engine restore <folder> --from <folder of backups> [--at <name>] [--replace] [--json]

Makes the brain again in a new folder, from the newest backup or the one named with --at (gbrain engine backup --list --to <folder> shows them).
On a machine without a config.json it sets gbrain up for it. Your own repositories that are still where they were go on as they are, and the
others are made again in the brain's folder.

--replace puts it in the place of the brain that is there. What was purged, forgotten or made private there since stays so. The old brain stays
beside it, in a folder of another name. Stop gbrain serve and gbrain autopilot first.
`,
};
/** What a restored brain needs of config.json. Nothing in it opens anything. */
const TAKEN = ['embedding_model', 'embedding_dimensions', 'embedding_disabled', 'expansion_model', 'chat_model', 'chat_fallback_chain', 'chat_fallback_on_refusal', 'azure_openai_endpoint', 'azure_openai_deployment', 'azure_openai_use_entra', 'search', 'context', 'cycle', 'backup', 'http_tokens'];
const FILE = 'from-gbrain.json';
interface Along { config: Record<string, unknown>; keys: Record<string, unknown> }
const KEY_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.json$/;

/** An address can have a password in it. One that has is left out. */
const isOpen = (url: unknown) => { try { const { username, password, search } = new URL(String(url)); return !username && !password && !search; } catch { return false; } };
function writeAlong(dir: string): void {
  const config = loadConfigFileOnly() as unknown as Record<string, unknown>;
  const addresses = Object.entries((config.provider_base_urls ?? {}) as Record<string, unknown>).filter(([, url]) => isOpen(url));
  const files = existsSync(keysFolder()) ? readdirSync(keysFolder()).filter(f => KEY_FILE.test(f)) : [];
  const along: Along = {
    config: { ...Object.fromEntries(TAKEN.filter(k => config[k] !== undefined).map(k => [k, config[k]])), ...(addresses.length ? { provider_base_urls: Object.fromEntries(addresses) } : {}) },
    keys: Object.fromEntries(files.map(f => [f, JSON.parse(readFileSync(join(keysFolder(), f), 'utf8'))])),
  };
  atomicWriteFileSync(join(dir, FILE), `${JSON.stringify(along, null, 1)}\n`, { mode: 0o600 });
}

const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`);
const day = (at: number) => new Date(at * 1000).toISOString().replace(/\.000Z$/, 'Z');
interface Options { folder?: string; to?: string; from?: string; at?: string; replace: boolean; list: boolean; json: boolean }
type Say = (line: string) => void;

/** Runs the engine's program and gives the last line that it said. */
async function program(args: string[]): Promise<Record<string, unknown>> {
  const bin = await engineProgram(loadConfigFileOnly());
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const said = ['', ''];
  [child.stdout, child.stderr].forEach((out, i) => out?.on('data', (part: Buffer) => { said[i] += part.toString(); }));
  const code = await new Promise<number | string>((done, failed) => { child.on('error', failed); child.on('close', (n, signal) => done(n ?? signal ?? 'ended')); });
  if (code !== 0) {
    const why = reason(said[1]!);
    throw opError('config_error', `${why.message}.`, HINTS[why.code] ?? 'Nothing was changed.', { reason: why.code || String(code) });
  }
  return JSON.parse(said[0]!.trim().split('\n').at(-1) || '{}');
}
const HINTS: Record<string, string> = {
  brain_in_use: 'Stop every `gbrain serve` and `gbrain autopilot` of this brain, then run the same again. Nothing was changed.',
  folder_not_empty: 'Name a new folder, or add --replace if the brain in this one is to be replaced.',
  not_found: 'Name the folder that has the backups.',
};

async function backup(o: Options, say: Say): Promise<object> {
  const config = loadConfigFileOnly();
  if (o.list && o.to) return program(['backups', o.to]);
  if (!config || !isRustNext(config)) throw opError('config_error', 'This brain isn\'t on the opt-in Rust engine.', 'For a PGLite or Postgres brain: gbrain backup create.');
  const engine = rustNextConfig(config);
  const settings = o.to ? { daily: true, folder: resolve(o.to), chosen: false } : backupSettings(config, engine.dir);
  if (o.list) return existsSync(settings.folder) ? program(['backups', settings.folder]) : { backups: [], damaged: [] };
  checkFolder(settings);
  if (!existsSync(engine.dir)) throw opError('config_error', `There is no brain in ${engine.dir}.`, `To make it again: gbrain engine restore ${engine.dir} --from ${settings.folder}`);
  writeAlong(engine.dir);
  const said = await ask(engine, { op: 'backup', to: settings.folder }) as { backed_up: string; backup: { name: string; bytes: number; new_bytes: number }; removed: string[]; kept: number; repositories_not_in_it?: NotInIt[]; commits_were_damaged?: string };
  say(`${said.backup.name} is in ${said.backed_up}: ${size(said.backup.bytes)}, of which ${size(said.backup.new_bytes)} are new. There ${said.kept === 1 ? 'is 1 backup' : `are ${said.kept} backups`}.`);
  if (said.commits_were_damaged) say(`A part of the commits in ${said.backed_up} was damaged, so they were written anew from your repositories (${said.commits_were_damaged}). An older backup can lack commits that your repositories don't have any more. If this happens again, that disk is failing.`);
  // On stderr: `gbrain doctor` shows that of a daily backup that didn't go well.
  for (const r of said.repositories_not_in_it ?? []) process.stderr.write(`${notInIt(r)}\n`);
  return said;
}

async function restore(o: Options, say: Say): Promise<object> {
  const [dir, from] = [resolve(o.folder!), resolve(o.from!)];
  const had = loadConfigFileOnly();
  if (o.replace && existsSync(dir)) await program(['stop', dir]);
  else if (!existsSync(dirname(dir))) mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  const said = await program(['restore', dir, '--from', from, ...(o.at ? ['--at', o.at] : []), ...(o.replace ? ['--replace'] : [])]) as {
    from: string; made_at: number; repositories: Array<{ source: string; is: string; path: string; why?: string | null; last_in?: string | null; without_history?: string }>; embeddings_missing: Record<string, number | object>; from_the_backup: string; was_there?: string;
    forgotten_since?: { pages: string[]; facts: number; facts_about: string[]; perhaps_forgotten: string[]; private: string[]; still_there: string[]; still_open: string[] }; not_known_what_was_forgotten_since?: string; status: { pages_indexed: number };
  };
  say(`The brain is in ${dir}, as it was at ${day(said.made_at)}: ${said.status.pages_indexed} pages.`);
  if (said.was_there) say(`The one that was there is in ${said.was_there}. Delete that folder once you don't need it: it has your private pages, and what you purged before may be in it.`);
  const again = said.forgotten_since;
  if (again && (again.pages.length || again.facts || again.private.length)) say(`Since that backup ${again.pages.length} of its pages were purged, ${again.facts} of its facts forgotten and ${again.private.length} of its pages made private. That stays so.`);
  if (again?.facts) say(`Those facts were about ${again.facts_about.join(', ')}.`);
  if (again?.perhaps_forgotten.length) say(`Facts that are there again, that the other brain didn't have any more, and whose words you had asked to forget, perhaps about something else. Forget them if you meant them: ${again.perhaps_forgotten.join('; ')}`);
  if (again?.still_there.length) say(`Facts that you had forgotten since and that are there again, because they couldn't be taken out of their page. Forget them once more: ${again.still_there.join('; ')}`);
  if (again?.still_open.length) say(`On these pages somebody had made a fact private since, and their repository has lost that commit, so their text says it openly: ${again.still_open.join(', ')}. Change them before anybody else connects.`);
  if (said.not_known_what_was_forgotten_since) say(`The brain that was there can't be read, so whatever was purged, forgotten or made private since the backup is open again: ${said.not_known_what_was_forgotten_since}`);
  for (const r of said.repositories) {
    if (r.is === 'from_the_backup') say(`The repository of ${r.source} was made again in ${resolve(dir, r.path)}${r.without_history ? `, with its newest files but without its history, because that part of the backup is damaged: ${r.without_history}` : '.'}`);
    if (r.is === 'not_in_the_backup') say(`The repository of ${r.source} couldn't be made again, because its commits aren't in this backup${r.why ? `: ${r.why}` : '.'}\nIts pages and facts are there. ${r.last_in ? `The backup ${r.last_in} has its commits (--at ${r.last_in}). ` : ''}Once you have its repository, gbrain sources add ${r.source} --path <folder> says where it is.`);
  }
  say(said.from_the_backup);

  const along = existsSync(join(dir, FILE)) ? JSON.parse(readFileSync(join(dir, FILE), 'utf8')) as Along : { config: {}, keys: {} };
  let settings = 'as_they_were';
  if (!had) {
    const given = Object.fromEntries(Object.entries(along.config).filter(([k]) => TAKEN.includes(k) || k === 'provider_base_urls'));
    mkdirSync(keysFolder(), { recursive: true, mode: 0o700 });
    for (const [name, key] of Object.entries(along.keys)) if (KEY_FILE.test(name)) writeFileSync(join(keysFolder(), name), `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    saveConfig({ ...given, engine: 'rust-next', database_path: dir } as unknown as GBrainConfig);
    settings = 'from_the_backup';
    say(`gbrain on this machine uses this brain from now on (${configPath()}), with its settings and its ${Object.keys(along.keys).length} agent keys. No backup has the keys of your models: set those again. gbrain autopilot --install backs it up each day.`);
    if (existsSync(join(dir, 'google'))) say('To read from Google again, connect it on this machine: gbrain google connect.');
  } else if (!isRustNext(had) || resolve(had.database_path ?? '') !== dir) {
    settings = 'of_another_brain';
    say(`${configPath()} names another brain and stays as it is. To use this one, set engine to "rust-next" and database_path to ${dir} there, or give it a home of its own with GBRAIN_HOME.`);
  }
  return { ...said, settings };
}

function read(command: 'backup' | 'restore', args: string[]): Options | string {
  const o: Options = { replace: false, list: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!, value = () => { const v = args[++i]; return v === undefined || v.startsWith('--') ? undefined : v; };
    if (flag === '--json') o.json = true;
    else if (command === 'backup' && flag === '--list') o.list = true;
    else if (command === 'backup' && flag === '--to') { if (!(o.to = value())) return '--to needs a folder.'; }
    else if (command === 'restore' && flag === '--from') { if (!(o.from = value())) return '--from needs a folder.'; }
    else if (command === 'restore' && flag === '--at') { if (!(o.at = value())) return '--at needs the name of a backup.'; }
    else if (command === 'restore' && flag === '--replace') o.replace = true;
    else if (command === 'restore' && !flag.startsWith('-') && !o.folder) o.folder = flag;
    else return `unknown argument ${flag}.`;
  }
  return command === 'restore' && !(o.folder && o.from) ? 'it needs the brain\'s new folder, and --from with the folder of backups.' : o;
}

export async function runEngineBackup(command: 'backup' | 'restore', args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { process.stdout.write(HELP[command]); return 0; }
  const o = read(command, args);
  if (typeof o === 'string') { process.stderr.write(`engine ${command}: ${o}\n\n${HELP[command]}`); return 2; }
  const say: Say = line => (o.json ? process.stderr : process.stdout).write(`${line}\n`);
  try {
    const said: { repositories_not_in_it?: NotInIt[] } = await (command === 'backup' ? backup : restore)(o, say);
    if (o.json) await writeJsonDocument(JSON.stringify(said));
    else if (o.list) {
      const { backups, damaged } = said as { backups: Array<{ name: string; bytes: number; was_at: string; without_the_commits_of?: string[] | null }>; damaged: string[] };
      for (const b of backups) say(`${b.name}  ${size(b.bytes).padStart(8)}  ${b.was_at}${b.without_the_commits_of?.length ? `  without the commits of ${b.without_the_commits_of.join(', ')}` : ''}`);
      for (const name of damaged) say(`${name}  can't be read`);
      if (!backups.length && !damaged.length) say('No backups yet: gbrain engine backup makes one.');
    }
    return said.repositories_not_in_it?.some(r => !r.is_over) ? 1 : 0;
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    if (o.json) await writeJsonDocument(JSON.stringify({ ok: false, error: e.toJSON() }));
    else { process.stderr.write(`${e.message}\n`); if (e.suggestion) process.stderr.write(`${e.suggestion}\n`); }
    return 1;
  }
}
