/** `gbrain sources` and `gbrain sync` on the opt-in rust-next engine: the Git repositories a brain follows. The engine reads and lists them; this reads the arguments. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runAttach, runDetach } from '../../commands/sources-dry-run.ts';
import { setCliExitVerdict, writeJsonDocument } from '../../core/cli-force-exit.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { gitChildEnv } from '../../core/git-env.ts';
import { cloneRepo, parseRemoteUrl } from '../../core/git-remote.ts';
import { cliRenderContext, renderNotice } from '../../core/agent-output.ts';
import { keptFilesNotice, keptOrNone, sweepKeptFilesOfRustNext } from '../../core/kept-files.ts';
import { COLLECTOR_KIND } from '../../core/connectors/collector-config.ts';
import { collectorToAdd } from '../../core/connectors/collectors.ts';
import { opError } from '../../core/ops/contract.ts';
import { parseGoogleSourceConfig } from '../../core/google/source-config.ts';
import { collectorIds, collectorSources } from '../../core/rust-next/collector-settings.ts';
import { GOOGLE_LIMIT, configThere, googleSettings, lacksHere, notAddedYet, refusedHere } from '../../core/rust-next/google-settings.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { isValidSourceId } from '../../core/source-id.ts';
import { AUTOPILOT_LOOKS_SECONDS, shownServices, sourceState, type ListedSource } from '../../core/source-state.ts';
import { resolveSourceIdEngineFree } from '../../core/source-resolver.ts';
import { execFileSync } from '../../core/spawn.ts';
import { ask, rustNextConfig, type RustNextConfig } from './client.ts';
import { embedLater } from './embed.ts';
import { type CollectorRan, collectorLines, collectorListed, collectorStands, syncCollector } from './collectors.ts';
import { googleLines, googleSources, syncGoogle } from './google.ts';

interface Health {
  pushes?: boolean; not_pushed_because?: string | null; trouble?: string | null; waits_for_a_person?: Record<string, string>; held_saves?: number;
  unread?: { count: number; first: Array<{ path: string; why: string; partly: boolean }> };
}
interface Source extends Health { id: string; pages: number; archived: boolean; open: boolean; owners: string[]; readers: string[]; path?: string; branch?: string; commit?: string | null }
interface Synced extends Health { source: string; error?: string; before?: string | null; commit?: string | null; added?: number; changed?: number; deleted?: number; pulled?: boolean | null; not_pulled_because?: string | null }

const HELP = `Usage: gbrain sources <command>

  list [--json]                     Every source: its folder, its pages, and who reads it
  status [<id>] [--json]            How each one is doing: files that can't be read, trouble with Git, pushing
  add <id> [--path <folder> | --url <https-url>] [--clone-dir <folder>] [--federated] [--push] [--older-copy] [--json]
                                    Follow one more Git repository from now on. With neither --path nor --url, a new and
                                    empty one in the brain's folder. Only you read it, unless you say --federated.
                                    Its commits stay on this machine, unless you say --push. A source whose folder is lost gets
                                    this one. If that is an older copy, it's refused, because what was saved since would go
                                    from the brain; --older-copy goes on from it all the same.
  add <id> --kind google --account <email> [--services gmail,contacts,calendar] [--history-days <n>] [--future-days <n>]
      [--calendar-id <id>] [--contacts-dir <dir>] [--access vault|command|env] [--redact-credentials] [--federated] [--json]
                                    Pages from a Google account you connected with \`gbrain google connect\`. \`gbrain sync\`
                                    keeps them up to date. The same command again changes these settings.
  add <id> --kind <service> --help  For a service that gbrain reads by itself: what its source takes
  archive <id> | restore <id>       Hide a source from every search, or show it again. Its files and pages stay
  federate <id> | unfederate <id>   Let everybody in the brain read what isn't private in it, or keep it to you
  attach <id> | detach | current    The source that commands in this folder use

This is the opt-in rust-next engine. It doesn't have the other commands yet.
`;
const SYNC_HELP = `Usage: gbrain sync [--source <id> | --repo <folder> | --all] [--no-pull] [--no-embed] [--full] [--json]

Takes in what is new in the brain's Git repositories, and in their remotes, and returns once a search finds it. Without --source it
does so for every source that isn't archived. Only what is committed is read. While \`gbrain serve\` or a command runs, the
engine also looks by itself.

A Google source reads what is new in Gmail, contacts and calendar first. --full asks for everything again, and deletes the pages of
what is no longer there.

A source of another service is read as often as that service says, and at once when you name it with --source. --full reads it from the
start, and deletes nothing that the service doesn't say is gone.

This is the opt-in rust-next engine.
`;
export const usage = (why: string, instead: string) => opError('invalid_params', why, instead);
const needsHelp = (args: string[]) => args.some(a => a === '--help' || a === '-h');

/** The words and flags. `takes` have a value, `has` don't. Any other flag is refused by its name. */
export function read(command: string, args: string[], takes: string[], has: string[], most: number) {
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
export function validId(id: string): void {
  if (!isValidSourceId(id)) throw usage(`${id} is no name for a source.`, 'Use 1 to 32 lowercase letters, digits and hyphens inside, such as team-notes.');
}
const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitChildEnv({}), maxBuffer: 1 << 28 });
const gitOr = <T>(other: T, at: string, ...args: string[]) => { try { return git(at, ...args); } catch { return other; } };
/** Pages that were changed or made and not committed, so nobody reads them yet. */
export const uncommitted = (at: string) => (gitOr('', at, 'status', '--porcelain', '-z', '-uall', '--no-renames', '--', '.')).split('\0').filter(f => /\.mdx?$/i.test(f)).length;
const say = (text: string) => process.stdout.write(`${text}\n`);
const note = (text: string) => process.stderr.write(`${text}\n`);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export async function all(config: RustNextConfig): Promise<Source[]> {
  return (await ask(config, { op: 'sources' })).sources as Source[];
}

/** What a person has to know or do, one line each. */
export function troubles(s: Health): string[] {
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
    await writeJsonDocument(JSON.stringify({ schema_version: 1, sources: known.map(({ id, path, pages, open, ...s }) => ({ source_id: id, local_path: path ?? null, page_count: pages, federated: open, ...s, ...(collectorSources(config.dir, [{ id, archived: s.archived }]).length ? { collector: collectorStands(config.dir, id) } : {}) })) }, null, 2));
    return;
  }
  for (const s of known) {
    say(`${s.id}: ${plural(s.pages, 'page')}, ${whoReads(s)}, ${s.path ? `${s.path} (${s.branch}${s.commit ? ` at ${s.commit.slice(0, 12)}` : ''})` : 'no folder'}${s.path ? `, ${s.pushes ? 'pushed' : 'not pushed'}` : ''}`);
    for (const line of troubles(s)) say(`  ${line}`);
    if (googleSources(config.dir, [s]).length) for (const line of googleLines(googleSettings(config.dir, s.id)!.last)) say(`  ${line}`);
    if (collectorSources(config.dir, [s]).length) for (const line of collectorLines(collectorStands(config.dir, s.id))) say(`  ${line}`);
    if (s.uncommitted_pages) say(`  not committed, so not read: ${plural(s.uncommitted_pages, 'page')}`);
  }
}

/**
 * For the owner's list of sources (src/core/source-state.ts). The engine looks at its repositories all the time, so for a Git source what it says now
 * is the last sync. A Google source's runs are in its settings.
 */
export async function sourceStates(config: RustNextConfig, now = Date.now()): Promise<ListedSource[]> {
  const sources = (await all(config)).filter(s => !s.archived);
  const google = new Set(googleSources(config.dir, sources).map(s => s.id));
  const collectors = new Set(collectorSources(config.dir, sources).map(s => s.id));
  return sources.map(s => {
    if (collectors.has(s.id)) { const { name, facts } = collectorListed(config.dir, s.id, now); return { id: s.id, name, federated: s.open, ...sourceState(facts, now) }; }
    const settings = google.has(s.id) ? googleSettings(config.dir, s.id)! : null;
    const at = new Date(now).toISOString();
    if (!settings) {
      const git = s.path ? { kind: 'git' as const, expectedEverySeconds: AUTOPILOT_LOOKS_SECONDS, ...(s.trouble ? { errors: [{ at }] } : { lastGood: at }) } : { kind: 'database' as const };
      return { id: s.id, name: s.id, federated: s.open, ...sourceState(git, now) };
    }
    const { account, services } = parseGoogleSourceConfig(settings.config, ''), { last, good } = settings, errors = Object.values(last?.errors ?? {});
    return { id: s.id, name: s.id, federated: s.open, ...sourceState({
      kind: 'google', services: shownServices(services), account: account || null, expectedEverySeconds: AUTOPILOT_LOOKS_SECONDS,
      lastGood: good ?? (last && errors.length === 0 ? last.at : null),
      errors: last && errors.length > 0 ? [{ at: last.at, ...(errors.every(e => e === GOOGLE_LIMIT) ? { code: 'rate_limited' } : { text: errors.join(' ') }) }] : [],
    }, now) };
  });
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

/** Makes a repository beside its place and moves it there at once, so nobody finds half of one, and what somebody else has made there meanwhile stays. */
function make(root: string, fill: (at: string) => void) {
  mkdirSync(dirname(root), { recursive: true });
  const beside = mkdtempSync(join(dirname(root), '.new-'));
  try {
    const at = join(beside, 'files');
    mkdirSync(at);
    fill(at);
    try { renameSync(at, root); } catch (e) {
      if (!existsSync(root)) throw e;
      throw new Error(`There is something in ${root} already.`);
    }
  } finally { rmSync(beside, { recursive: true, force: true }); }
}

/** A new and empty one in the brain's folder, which only the owner reads and which isn't pushed. */
export async function newSource(config: RustNextConfig, id: string): Promise<void> {
  const root = join(config.dir, 'files', id);
  if (!existsSync(join(root, '.git'))) make(root, at => { git(at, 'init', '-q', '-b', 'main'); });
  await ask(config, { op: 'add_source', place: { source: id, root, branch: branchOf(root), push: 'never' }, open: false });
}

async function add(gbrain: GBrainConfig, config: RustNextConfig, args: string[]) {
  const { word, flags, json } = read('gbrain sources add', args, ['--path', '--url', '--clone-dir'], ['--federated', '--no-federated', '--push', '--older-copy', '--no-harden', '--json'], 1);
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
  if (!path && !same && (url || !existsSync(join(root, '.git')))) {
    const fill = (at: string) => { if (url) cloneRepo(parseRemoteUrl(url).url, at, { depth: 0 }); else git(at, 'init', '-q', '-b', 'main'); };
    try { make(root, fill); } catch (e) {
      // Without an address, one that somebody has made meanwhile does as well.
      if (url || !existsSync(join(root, '.git'))) throw usage((e as Error).message.trim(), existsSync(root) ? `Nothing was added. If you want what is there, name it with --path ${root}.` : `Nothing was added. Check ${url ? 'the address, and that git on this machine may read it' : 'that git can write there'}.`);
    }
  }
  const added = await ask(config, { op: 'add_source', place: { source: id, root, branch: same && there?.branch ? there.branch : branchOf(root), push: flags.has('--push') ? 'usual' : 'never' }, open, is_older: flags.has('--older-copy') }) as { added: boolean; open: boolean };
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
  if (added.open !== open) note(`Who reads ${id} was set before, and stays as it was.`);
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
export function onlyTheHost(what = '`gbrain sources` and `gbrain sync`') {
  const { as, room } = getCliOptions();
  const lacks = Object.entries({ '--as': as, '--room': room, GBRAIN_ENFORCED_MEMBER: process.env.GBRAIN_ENFORCED_MEMBER }).filter(([, v]) => v).map(([name]) => name);
  if (lacks.length > 0) throw rustNextRefusal(`${what} with ${lacks.join(', ')}`);
}

export async function runRustNextSources(gbrain: GBrainConfig, args: string[]): Promise<void> {
  const [sub = 'list', ...rest] = args[0]?.startsWith('--') ? ['list', ...args] : args;
  if (needsHelp(args) || sub === 'help') {
    const service = collectorToAdd(args);
    process.stdout.write(service ? `${await (await import('../../commands/sources-add-collector.ts')).collectorAddHelp(service)}\n` : HELP);
    return;
  }
  onlyTheHost();
  if (sub === 'attach') return runAttach(rest, validId);
  if (sub === 'detach') return runDetach(rest);
  if (sub === 'current') return current(rest);
  const config = rustNextConfig(gbrain);
  if (sub === 'list') return list(config, rest);
  if (sub === 'status') return status(config, rest);
  const collector = collectorToAdd(args);
  if (collector) return (await import('../../commands/sources-add-collector.ts')).runCollectorAdd(collector, args, gbrain);
  if (sub === 'add' && rest.some(a => a.split('=')[0] === '--kind')) return (await import('./google.ts')).addGoogle(config, rest, await all(config));
  if (sub === 'add') return add(gbrain, config, rest);
  if (['archive', 'restore', 'federate', 'unfederate'].includes(sub)) return change(config, sub, rest);
  throw rustNextRefusal(`\`gbrain sources ${sub}\``);
}

/** They only say how fast, in which process or under which lock the other engines work. */
const SAME_ANYWAY = {
  takes: ['--timeout', '--hard-deadline', '--lanes', '--workers', '--concurrency', '--parallel', '--max-sources', '--max-age'],
  has: ['--no-hard-deadline', '--yes', '--foreground', '--no-delegate', '--no-lanes', '--serial', '--no-bulk', '--no-schema-pack', '--no-extract', '--retry-failed', '--reset-checkpoint', '--acknowledge-managed', '--break-lock', '--force-break-lock'],
};

/** Sources that a collector filled in the old brain, of a brain that was moved before `gbrain engine move` took their accounts along: nothing reads them here. */
export async function leftBehind(gbrain: GBrainConfig, config: RustNextConfig, sources: Array<{ id: string }>): Promise<Array<{ id: string; service: unknown; account: unknown }>> {
  if (!('moved_from' in gbrain)) return [];
  const taken = new Set(collectorIds(config.dir)), left = [];
  for (const { id } of sources.filter(s => !taken.has(s.id))) {
    const { was } = (await ask(config, { op: 'filled', source: id, of: [] })).filled as { was: { config?: unknown } | null };
    const { kind, service, account_id: account } = configThere(was?.config);
    if (kind === COLLECTOR_KIND) left.push({ id, service, account });
  }
  return left;
}
export const MOVE_AGAIN = 'Run gbrain engine back, then gbrain engine move --to <new folder>: that takes the account along';

/** `notAddedYet`, and for a source that `gbrain sources add` refuses, why it does and what else its owner can do. Those that were `leftBehind` too. */
export async function notAddedHere(gbrain: GBrainConfig, config: RustNextConfig, sources: Array<{ id: string; archived: boolean }>): Promise<Array<{ id: string; says: string }>> {
  const all = notAddedYet(gbrain, config.dir, sources);
  for (const one of all) {
    // silent-read-ok: this only words a reminder, which never makes a sync or the doctor fail. An engine that doesn't answer is reported by those.
    const lacks = await ask(config, { op: 'filled', source: one.id, of: [] }).then(({ filled }) => lacksHere(parseGoogleSourceConfig(configThere((filled as { was: { config?: unknown } | null }).was?.config), '')), () => '');
    if (lacks) one.says = refusedHere(one.id, lacks);
  }
  // silent-read-ok: a reminder too.
  const left = await leftBehind(gbrain, config, sources.filter(s => !s.archived)).catch(() => []);
  return [...all, ...left.map(({ id, service }) => ({ id, says: `it gets nothing new from ${service} here, because this brain was moved before gbrain could take the account along. Its pages stay. ${MOVE_AGAIN}` }))];
}

export async function runRustNextSync(gbrain: GBrainConfig, args: string[]): Promise<void> {
  if (needsHelp(args)) { process.stdout.write(SYNC_HELP); return; }
  onlyTheHost();
  const config = rustNextConfig(gbrain);
  const { flags, json } = read('gbrain sync', args, ['--source', '--repo', ...SAME_ANYWAY.takes], ['--all', '--no-pull', '--no-embed', '--no-auto-embed', '--full', '--json', ...SAME_ANYWAY.has], 0);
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
  const places = (await all(config)).filter(s => !source || s.id === source);
  const google = new Map<string, Awaited<ReturnType<typeof syncGoogle>>>();
  for (const s of googleSources(config.dir, places)) google.set(s.id, await syncGoogle(gbrain, config, s.id, s.path, flags.has('--full')));
  const collected = new Map<string, CollectorRan>();
  for (const s of collectorSources(config.dir, places)) collected.set(s.id, await syncCollector(gbrain, s.id, { full: flags.has('--full'), onlyWhenDue: !source && !flags.has('--full') }));
  await sweepKeptFilesOfRustNext((await all(config)).map(s => s.path));
  const synced = (await ask(config, { op: 'sync', ...(source ? { source } : {}), pull: !flags.has('--no-pull') })).synced as Synced[];
  if (!flags.has('--no-embed') && !flags.has('--no-auto-embed')) embedLater(gbrain);
  const paths = new Map((await all(config)).map(s => [s.id, s.path]));
  const failed = synced.filter(s => s.error || Object.keys(google.get(s.source)?.errors ?? {}).length > 0 || collected.get(s.source)?.failed).length;
  const out = synced.map(({ source: id, changed, ...s }) => {
    const path = paths.get(id);
    return {
      source_id: id, name: id, status: s.error ? 'error' as const : 'ok' as const, ...(path ? { local_path: path } : {}),
      ...(s.error ? {} : { sync_status: s.before === s.commit ? 'up_to_date' : s.before ? 'synced' : 'first_sync', modified: changed, uncommitted_pages: path ? uncommitted(path) : 0 }), ...s, ...(google.has(id) ? { google: google.get(id)! } : {}), ...(collected.has(id) ? { collector: collected.get(id)! } : {}),
    };
  });
  const late = keptFilesNotice(keptOrNone(), false);
  if (json) await writeJsonDocument(JSON.stringify({ schema_version: 1, sources: out, ok_count: out.length - failed, error_count: failed, skipped_count: 0, ...(late ? { notices: [renderNotice(late, cliRenderContext())] } : {}) }));
  // First, and each with its source: the timer keeps how it begins, and `gbrain doctor` shows that.
  const wrong = out.flatMap(s => [
    ...(s.error ? [`failed: ${s.error}`] : []), ...(s.not_pulled_because ? [`nothing taken in from its remote: ${s.not_pulled_because}`] : []),
    ...Object.entries(s.google?.errors ?? {}).map(([what, why]) => `${what} failed: ${why}`), ...(s.collector?.failed ? [`${s.collector.service} failed: ${s.collector.failed}`] : []),
  ].map(why => `${s.name}: ${why}`));
  for (const why of wrong) note(why);
  for (const s of out) {
    const line = json ? note : say;
    if (s.error) continue;
    line(`${s.name}: ${s.sync_status === 'up_to_date' ? 'nothing new' : `${s.added} added, ${s.modified} changed, ${s.deleted} deleted`}`);
    if (s.google) for (const text of googleLines({ ...s.google, errors: {} })) line(`  ${text}`);
    if (s.collector?.run && !s.collector.failed) for (const text of collectorLines(s.collector)) line(`  ${text}`);
    for (const why of troubles({ ...s, not_pushed_because: s.not_pushed_because === s.not_pulled_because ? null : s.not_pushed_because })) note(`  ${why}`);
    if (s.uncommitted_pages) note(`  not committed, so not read: ${plural(s.uncommitted_pages, 'page')}`);
  }
  for (const { id, says } of await notAddedHere(gbrain, config, places)) note(`${id}: ${says}`);
  if (late) note(`${late.why} gbrain doctor names the place and what to do.`);
  if (out.length === 0) note('No source to take in. Add one: gbrain sources add <id> --path <folder>.');
  // A remote that can't be read counts too, as on the other engines: what is new there isn't here.
  if (wrong.length > 0) setCliExitVerdict(1);
}
