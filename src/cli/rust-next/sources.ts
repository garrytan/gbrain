/** `gbrain sources` and `gbrain sync` on the opt-in rust-next engine: the Git repositories a brain follows. The engine reads and lists them; this reads the arguments. */
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runAttach, runDetach } from '../../commands/sources-dry-run.ts';
import { setCliExitVerdict, writeJsonDocument } from '../../core/cli-force-exit.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { gitChildEnv } from '../../core/git-env.ts';
import { cloneRepo, parseRemoteUrl } from '../../core/git-remote.ts';
import { opError, type OperationError } from '../../core/ops/contract.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { isValidSourceId } from '../../core/source-id.ts';
import { resolveSourceIdEngineFree } from '../../core/source-resolver.ts';
import { execFileSync } from '../../core/spawn.ts';
import { ask, rustNextConfig, type RustNextConfig } from './client.ts';
import { embedLater } from './embed.ts';

interface Health {
  pushes?: boolean; not_pushed_because?: string | null; trouble?: string | null; waits_for_a_person?: Record<string, string>; held_saves?: number;
  unread?: { count: number; first: Array<{ path: string; why: string; partly: boolean }> };
}
interface Source extends Health { id: string; pages: number; archived: boolean; open: boolean; owners: string[]; readers: string[]; path?: string; branch?: string; commit?: string | null }
interface Synced extends Health { source: string; error?: string; before?: string | null; commit?: string | null; added?: number; changed?: number; deleted?: number; pulled?: boolean | null; not_pulled_because?: string | null }

const HELP = `Usage: gbrain sources <command>

  list [--json]                     Every source: its folder, its pages, and who reads it
  status [<id>] [--json]            How each one is doing: files that can't be read, trouble with Git, pushing
  add <id> [--path <folder> | --url <https-url>] [--clone-dir <folder>] [--federated] [--push] [--json]
                                    Follow one more Git repository from now on. With neither --path nor --url, a new and
                                    empty one in the brain's folder. Only you read it, unless you say --federated.
                                    Its commits stay on this machine, unless you say --push.
  archive <id> | restore <id>       Hide a source from every search, or show it again. Its files and pages stay
  federate <id> | unfederate <id>   Let everybody in the brain read what isn't private in it, or keep it to you
  attach <id> | detach | current    The source that commands in this folder use

This is the opt-in rust-next engine. It doesn't have the other commands yet.
`;
const SYNC_HELP = `Usage: gbrain sync [--source <id> | --repo <folder> | --all] [--no-pull] [--no-embed] [--json]

Takes in what is new in the brain's Git repositories, and in their remotes, and returns once a search finds it. Without --source it
does so for every source that isn't archived. Only what is committed is read. While \`gbrain serve\` or a command runs, the
engine also looks by itself.

This is the opt-in rust-next engine.
`;
const usage = (why: string, instead: string) => opError('invalid_params', why, instead);
const needsHelp = (args: string[]) => args.some(a => a === '--help' || a === '-h');

/** The words and flags. `takes` have a value, `has` don't. Any other flag is refused by its name. */
function read(command: string, args: string[], takes: string[], has: string[], most: number) {
  const [words, flags] = [[] as string[], new Map<string, string>()];
  for (let i = 0; i < args.length; i++) {
    const [name, ...rest] = args[i]!.split('=');
    if (!name!.startsWith('-')) words.push(args[i]!);
    else if (has.includes(args[i]!)) flags.set(name!, '');
    else if (takes.includes(name!)) {
      const value = rest.length > 0 ? rest.join('=') : args[++i];
      if (!value || value.startsWith('--')) throw usage(`${name} names nothing.`, `Put a value after ${name}.`);
      flags.set(name!, value);
    } else throw rustNextRefusal(`\`${command}\` with ${name}`);
  }
  if (words.length > most) throw usage(`\`${command}\` takes ${most === 0 ? 'no name' : 'one name'}, and got ${words.join(', ')}.`, 'See `gbrain sources --help`.');
  return { word: words[0], flags, json: flags.has('--json') };
}
function named(command: string, id: string | undefined): string {
  if (!id) throw usage(`\`${command}\` needs the name of a source.`, '`gbrain sources list` shows them.');
  validId(id);
  return id;
}
function validId(id: string): void {
  if (!isValidSourceId(id)) throw usage(`${id} is no name for a source.`, 'Use 1 to 32 lowercase letters, digits and hyphens inside, such as team-notes.');
}
const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitChildEnv({}), maxBuffer: 1 << 28 });
const gitOr = <T>(other: T, at: string, ...args: string[]) => { try { return git(at, ...args); } catch { return other; } };
/** Pages that were changed or made and not committed, so nobody reads them yet. */
const uncommitted = (at: string) => (gitOr('', at, 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--', '.')).split('\0').filter(f => /\.mdx?$/i.test(f)).length;
const say = (text: string) => process.stdout.write(`${text}\n`);
const note = (text: string) => process.stderr.write(`${text}\n`);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

async function all(config: RustNextConfig): Promise<Source[]> {
  return (await ask(config, { op: 'sources' })).sources as Source[];
}

/** What a person has to know or do, one line each. */
function troubles(s: Health): string[] {
  const { count = 0, first = [] } = s.unread ?? {};
  return [
    ...(s.trouble ? [`trouble: ${s.trouble}`] : []),
    ...Object.entries(s.waits_for_a_person ?? {}).map(([path, why]) => `waits for you: ${path}: ${why}`),
    ...(s.held_saves ? [`${plural(s.held_saves, 'save')} held, because the file changed meanwhile`] : []),
    ...(s.not_pushed_because ? [`not pushed: ${s.not_pushed_because}`] : []),
    ...first.map(u => `${u.partly ? 'read in part' : 'not read'}: ${u.path}: ${u.why}`),
    ...(count > first.length ? [`and ${count - first.length} more files that can't be read`] : []),
  ];
}
const whoReads = (s: Source) => (s.archived ? 'archived' : s.open ? 'federated' : s.readers.length > 0 ? `shared with ${s.readers.join(', ')}` : s.owners.length > 0 ? `only ${s.owners.join(', ')}` : 'only you');

async function list(config: RustNextConfig, args: string[]) {
  const { json } = read('gbrain sources list', args, [], ['--json'], 0);
  const sources = await all(config);
  if (json) {
    await writeJsonDocument(JSON.stringify({ sources: sources.map(s => ({ id: s.id, name: s.id, local_path: s.path ?? null, federated: s.open, page_count: s.pages, last_commit: s.commit ?? null, archived: s.archived })) }, null, 2));
    return;
  }
  say('SOURCES\n───────');
  for (const s of sources) say(`  ${s.id.padEnd(20)}  ${whoReads(s).padEnd(12)}  ${String(s.pages).padStart(6)} pages  ${s.path ?? '(no folder)'}`);
  if (sources.length === 0) say('  (none yet: gbrain sources add <id> --path <folder>)');
}

async function status(config: RustNextConfig, args: string[]) {
  const { word, json } = read('gbrain sources status', args, [], ['--json'], 1);
  if (word) validId(word);
  const sources = (await all(config)).filter(s => (word ? s.id === word : !s.archived));
  if (word && sources.length === 0) throw opError('unknown_source', `There is no source ${word}.`, '`gbrain sources list` shows them.');
  const known = sources.map(s => ({ ...s, uncommitted_pages: s.path && existsSync(s.path) ? uncommitted(s.path) : 0 }));
  if (json) {
    await writeJsonDocument(JSON.stringify({ schema_version: 1, sources: known.map(({ id, path, pages, open, ...s }) => ({ source_id: id, local_path: path ?? null, page_count: pages, federated: open, ...s })) }, null, 2));
    return;
  }
  for (const s of known) {
    say(`${s.id}: ${plural(s.pages, 'page')}, ${whoReads(s)}, ${s.path ? `${s.path} (${s.branch}${s.commit ? ` at ${s.commit.slice(0, 12)}` : ''})` : 'no folder'}${s.path ? `, ${s.pushes ? 'pushed' : 'not pushed'}` : ''}`);
    for (const line of troubles(s)) say(`  ${line}`);
    if (s.uncommitted_pages) say(`  not committed, so not read: ${plural(s.uncommitted_pages, 'page')}`);
  }
}

/** The branch that is checked out there. */
function branchOf(path: string): string {
  if (!existsSync(path)) throw usage(`There is no folder ${path}.`, 'Correct --path. Without it the source gets a new folder.');
  if (gitOr('', path, 'rev-parse', '--is-inside-work-tree').trim() !== 'true') {
    throw usage(`${path} is no Git repository, and the rust-next engine reads pages from one.`, `Run \`git init\` there, commit the pages, and add it again.`);
  }
  const branch = gitOr('', path, 'symbolic-ref', '--short', 'HEAD').trim();
  if (!branch) throw usage(`${path} has no branch checked out, so a save would have nowhere to go.`, 'Run `git switch <branch>` there, then add it again.');
  return branch;
}

const NOT_CLONED = 'Check the address, and that git on this machine may read it. Nothing was added.';
function parsed(url: string): string {
  try { return parseRemoteUrl(url).url; } catch (e) { throw usage((e as Error).message.trim(), NOT_CLONED); }
}
/** Makes the folder. Of two that make the same one, only one has made it, and only that one may take it away again. */
function isNew(folder: string): boolean {
  mkdirSync(dirname(folder), { recursive: true });
  try { mkdirSync(folder); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}
/** The engine says these before it follows or writes down anything. */
const NOT_FOLLOWED = new Set(['same_source_twice', 'overlapping_path', 'source_exists', 'invalid_source', 'relative_path', 'no_sources', 'repository_shared', 'push_differs']);

async function add(gbrain: GBrainConfig, config: RustNextConfig, args: string[]) {
  const { word, flags, json } = read('gbrain sources add', args, ['--path', '--url', '--clone-dir'], ['--federated', '--no-federated', '--push', '--no-harden', '--json'], 1);
  const id = named('gbrain sources add', word);
  const [path, url, clone, open] = [flags.get('--path'), flags.get('--url'), flags.get('--clone-dir'), flags.has('--federated')];
  if (path && url) throw usage('--path is a folder you have, and --url is one to clone.', 'Leave one of them out.');
  if (clone && !url) throw usage('--clone-dir says where to clone to, and there is no --url.', 'Add --url, or name your folder with --path.');
  if (open && flags.has('--no-federated')) throw usage('--federated and --no-federated say opposite things.', 'Leave one of them out.');
  const there = (await all(config)).find(s => s.id === id);
  const root = resolve(path ?? clone ?? join(config.dir, 'files', id));
  const real = (folder?: string) => (folder && existsSync(folder) ? realpathSync(folder) : undefined);
  const same = !!there?.path && real(there.path) === real(root) && real(root) !== undefined;
  // One whose folder is gone can get another: that's how it's said that the folder was moved.
  if (real(there?.path) && !same) throw usage(`The source ${id} is ${there!.path} already.`, 'Choose another name.');
  let made = false;
  const undo = () => { if (made) rmSync(root, { recursive: true, force: true }); };
  if (!path && !same) {
    const address = url && parsed(url);
    if (address || !existsSync(join(root, '.git'))) made = isNew(root);
    try {
      if (address) cloneRepo(address, root, { depth: 0 });
      else if (!existsSync(join(root, '.git'))) git(root, 'init', '-q', '-b', 'main');
    } catch (e) {
      undo();
      throw usage((e as Error).message.trim(), url ? NOT_CLONED : `Check that git can write to ${root}. Nothing was added.`);
    }
  }
  let added: { added: boolean; open: boolean };
  try {
    added = await ask(config, { op: 'add_source', place: { source: id, root, branch: same && there?.branch ? there.branch : branchOf(root), push: flags.has('--push') ? 'usual' : 'never' }, open }) as typeof added;
  } catch (e) {
    // After any other error the engine may have it.
    if (NOT_FOLLOWED.has((e as OperationError).reason ?? '')) undo();
    throw e;
  }
  const [done] = (await ask(config, { op: 'sync', source: id, pull: false })).synced as Synced[];
  embedLater(gbrain);
  const pages = (await all(config)).find(s => s.id === id)!;
  const left = uncommitted(root);
  if (json) await writeJsonDocument(JSON.stringify({ id, name: id, local_path: root, remote_url: url ?? null, federated: added.open, page_count: pages.pages, pushes: pages.pushes ?? false, uncommitted_pages: left, unread: done!.unread, ...(done!.error ? { error: done!.error } : {}) }));
  else {
    say(`${added.added ? 'Following' : 'Already following'} ${id}: ${root}, ${plural(pages.pages, 'page')}.`);
    say(added.open ? 'Everybody in this brain reads what isn\'t private in it.' : `Only you read it. \`gbrain sources federate ${id}\` lets everybody in this brain read what isn't private in it.`);
    say(pages.pushes ? 'What is saved there is pushed to its remote.' : 'What is saved there is committed and stays on this machine.');
  }
  if (added.open !== open && !added.added) note(`Who reads ${id} was set before, and stays as it was.`);
  for (const line of troubles(done!)) note(`  ${line}`);
  if (left) note(`  not committed, so not read: ${plural(left, 'page')}. Commit them, and they're read by themselves.`);
  if (done!.error) { note(`  ${done!.error}`); setCliExitVerdict(1); }
}

async function change(config: RustNextConfig, sub: string, args: string[]) {
  const { word, flags, json } = read(`gbrain sources ${sub}`, args, [], ['--json', ...(sub === 'restore' ? ['--no-federate'] : [])], 1);
  const id = named(`gbrain sources ${sub}`, word);
  if (id === 'default' && sub === 'archive') throw usage('The source default can\'t be archived.', 'Archive another one.');
  const to = {
    archive: { archived: true }, restore: { archived: false, ...(flags.has('--no-federate') ? { open: false } : {}) },
    federate: { open: true }, unfederate: { open: false },
  }[sub]!;
  const { changed } = await ask(config, { op: 'change_source', source: id, ...to });
  const is = (await all(config)).find(s => s.id === id)!;
  if (json) { await writeJsonDocument(JSON.stringify({ id, changed, archived: is.archived, federated: is.open })); return; }
  const how = is.archived ? 'archived: no search shows it. Its files and pages stay' : is.open ? 'read by everybody in this brain, except what is private' : 'read only by you and those you named';
  say(`${id} ${changed ? 'is now' : 'was already'} ${how}.`);
}

async function current(args: string[]) {
  const { flags, json } = read('gbrain sources current', args, ['--source'], ['--json'], 0);
  const id = resolveSourceIdEngineFree(flags.get('--source') ?? null);
  if (json) await writeJsonDocument(JSON.stringify({ source_id: id ?? null }, null, 2));
  else say(id ? `source: ${id}` : 'No source is set for this folder. Reads ask every source you can read.');
}

/** Nobody else's name, and no room: only the person at this machine changes what the brain follows. */
function onlyTheHost() {
  const { as, room } = getCliOptions();
  const lacks = Object.entries({ '--as': as, '--room': room, GBRAIN_ENFORCED_MEMBER: process.env.GBRAIN_ENFORCED_MEMBER }).filter(([, v]) => v).map(([name]) => name);
  if (lacks.length > 0) throw rustNextRefusal(`\`gbrain sources\` and \`gbrain sync\` with ${lacks.join(', ')}`);
}

export async function runRustNextSources(gbrain: GBrainConfig, args: string[]): Promise<void> {
  const [sub = 'list', ...rest] = args[0]?.startsWith('--') ? ['list', ...args] : args;
  if (needsHelp(args) || sub === 'help') { process.stdout.write(HELP); return; }
  onlyTheHost();
  if (sub === 'attach') return runAttach(rest, validId);
  if (sub === 'detach') return runDetach(rest);
  if (sub === 'current') return current(rest);
  const config = rustNextConfig(gbrain);
  if (sub === 'list') return list(config, rest);
  if (sub === 'status') return status(config, rest);
  if (sub === 'add') return add(gbrain, config, rest);
  if (['archive', 'restore', 'federate', 'unfederate'].includes(sub)) return change(config, sub, rest);
  throw rustNextRefusal(`\`gbrain sources ${sub}\``);
}

/** They only say how fast, in which process or under which lock the other engines work. */
const SAME_ANYWAY = {
  takes: ['--timeout', '--hard-deadline', '--lanes', '--workers', '--concurrency', '--parallel', '--max-sources', '--max-age'],
  has: ['--no-hard-deadline', '--yes', '--foreground', '--no-delegate', '--no-lanes', '--serial', '--no-bulk', '--no-schema-pack', '--no-extract', '--full', '--retry-failed', '--reset-checkpoint', '--acknowledge-managed', '--break-lock', '--force-break-lock'],
};

export async function runRustNextSync(gbrain: GBrainConfig, args: string[]): Promise<void> {
  if (needsHelp(args)) { process.stdout.write(SYNC_HELP); return; }
  onlyTheHost();
  const config = rustNextConfig(gbrain);
  const { flags, json } = read('gbrain sync', args, ['--source', '--repo', ...SAME_ANYWAY.takes], ['--all', '--no-pull', '--no-embed', '--no-auto-embed', '--json', ...SAME_ANYWAY.has], 0);
  const same = [...flags.keys()].filter(f => [...SAME_ANYWAY.takes, ...SAME_ANYWAY.has].includes(f));
  if (same.length > 0) note(`[sync] ${same.join(', ')}: makes no difference on the rust-next engine.`);
  let source = flags.get('--source');
  const repo = flags.get('--repo');
  if (flags.has('--all') && (source || repo) || source && repo) throw usage('--source, --repo and --all each say which sources to take.', 'Leave all but one out.');
  if (source) validId(source);
  if (repo) {
    const at = existsSync(repo) ? realpathSync(repo) : resolve(repo);
    source = (await all(config)).find(s => s.path && (existsSync(s.path) ? realpathSync(s.path) : s.path) === at)?.id;
    if (!source) throw opError('unknown_source', `No source is the folder ${at}.`, `Add it first, under a name of your choice: \`gbrain sources add team-notes --path ${at}\`.`);
  }
  const synced = (await ask(config, { op: 'sync', ...(source ? { source } : {}), pull: !flags.has('--no-pull') })).synced as Synced[];
  if (!flags.has('--no-embed') && !flags.has('--no-auto-embed')) embedLater(gbrain);
  const paths = new Map((await all(config)).map(s => [s.id, s.path]));
  const failed = synced.filter(s => s.error).length;
  const out = synced.map(({ source: id, changed, ...s }) => {
    const path = paths.get(id);
    return {
      source_id: id, name: id, status: s.error ? 'error' as const : 'ok' as const, ...(path ? { local_path: path } : {}),
      ...(s.error ? {} : { sync_status: s.before === s.commit ? 'up_to_date' : s.before ? 'synced' : 'first_sync', modified: changed, uncommitted_pages: path ? uncommitted(path) : 0 }), ...s,
    };
  });
  if (json) await writeJsonDocument(JSON.stringify({ schema_version: 1, sources: out, ok_count: out.length - failed, error_count: failed, skipped_count: 0 }));
  for (const s of out) {
    const line = json ? note : say;
    if (s.error) { note(`${s.name}: failed: ${s.error}`); continue; }
    line(`${s.name}: ${s.sync_status === 'up_to_date' ? 'nothing new' : `${s.added} added, ${s.modified} changed, ${s.deleted} deleted`}`);
    if (s.not_pulled_because) note(`  nothing taken in from its remote: ${s.not_pulled_because}`);
    for (const why of troubles({ ...s, not_pushed_because: s.not_pushed_because === s.not_pulled_because ? null : s.not_pushed_because })) note(`  ${why}`);
    if (s.uncommitted_pages) note(`  not committed, so not read: ${plural(s.uncommitted_pages, 'page')}`);
  }
  if (out.length === 0) note('No source to take in. Add one: gbrain sources add <id> --path <folder>.');
  if (failed > 0) setCliExitVerdict(1);
}
