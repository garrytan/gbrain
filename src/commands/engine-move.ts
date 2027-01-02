/**
 * `gbrain engine move --to <folder>`: a Postgres or PGLite brain goes on as a brain of the opt-in Rust engine. The old one stays as it is and takes no
 * more saves. `gbrain engine back`: what was saved since goes into the old brain, and that one is used again.
 *
 * Every step can be done twice, so a command that was stopped is simply run again.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFileSync } from '../core/atomic-write.ts';
import { engineProgram } from '../core/rust-next/program.ts';
import { archiveState } from '../cli/rust-next/archive.ts';
import { returnChats, takeChats } from '../cli/rust-next/chosen-chats.ts';
import { LEFT, stopEngine } from '../cli/rust-next/client.ts';
import { columnOf } from '../cli/rust-next/query.ts';
import { bringBack, type Difference, type There } from '../core/brain-copy/bring-back.ts';
import { bringAccess } from '../core/brain-copy/bring-access.ts';
import { writeRows } from '../core/brain-copy/bring-close.ts';
import { namedBy, refuseClosedToOwner } from '../core/brain-copy/closed-to-owner.ts';
import { closeForMove, finishSaves, letThrough, markClosed, openAgain, openIfStill, readAgain, readClosed, type Closed } from '../core/brain-copy/closed.ts';
import { shellQuote } from '../core/agent-output.ts';
import { Committed, keepRemoteHad, claimGoogles, ownFolders, type ReadTo, type Rule } from '../core/brain-copy/own-checkouts.ts';
import { atOneMoment, numbersOf, readAccess, searchSettingsOf, survey, type Access } from '../core/brain-copy/read-postgres.ts';
import { aboutLimited, limitedIn } from '../core/brain-copy/limited.ts';
import { LEFT_OUT, LEFT_OUT_COLUMNS } from '../core/brain-copy/tables.ts';
import { countRequestsThere, dropRequestsThere, keepRequests, keepRequestsThere } from '../core/brain-copy/used-requests.ts';
import { writeWaiting } from '../core/brain-copy/waiting.ts';
import { configDir, effectiveEnvDatabaseUrl, loadConfig, loadConfigFileOnly, saveConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { resolvePoolSize } from '../core/db.ts';
import type { BrainEngine } from '../core/engine.ts';
import { canonicalizePathWithAncestors } from '../core/path-confine.ts';
import { readSourceConfig } from '../core/sync-upstream-rewrite.ts';
import { constructEngine } from '../core/engine-construct.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { LATEST_VERSION } from '../core/migrate.ts';
import { noteSchemaVersion } from '../core/migrate-pending.ts';
import { readHonorAliases } from '../core/search/private-visibility.ts';
import { KEPT_CONTACT_PAGES, keptContactPage, pagesNamingItem } from '../core/connectors/owner-labels.ts';
import { GMAIL_REDACT_CREDENTIALS_KEY, gmailRedactionOn } from '../core/google/gmail-redact.ts';
import { markRendered } from '../core/google/own-text.ts';
import { parseGoogleSourceConfig } from '../core/google/source-config.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { sha256 } from '../core/persistence/digest.ts';
import { acquireNativeLockSync, type NativeLockSyncHandle } from '../core/persistence/native-lock.ts';
import { gitDurabilityPolicy } from '../core/persistence/git-durability-policy.ts';
import { getWorktreeBinding } from '../core/persistence/ownership.ts';
import { spawn, spawnSync } from '../core/spawn.ts';
import { broughtByGoogle, configThere, googleSettings, lacksHere, linkedGoogle, refusedHere } from '../core/rust-next/google-settings.ts';
import { returnChatRecords, takeChatRecords } from '../core/rust-next/chat-records.ts';
import { isRustNext } from '../core/rust-next/kind.ts';
import { givenSettings, readSetting, REQUEST_LOG_DAYS, SEARCH_SETTINGS, withSettings } from '../core/rust-next/search-settings.ts';
import { BringOver } from './engine-bring-over.ts';
import { isSame, linesOf, reason, report } from './engine-copy.ts';
import { reconcileLine, reconcileSources } from './sources-git-reconcile.ts';

const ABOUT = 'This brain is on the opt-in Rust engine now. The old one is still there, as it was, and takes no saves. To go back with all that you save from now on, run gbrain engine back.';
const HELP = [
  'Usage: gbrain engine move --to <folder> [--where-different page|file] [--limited-as-private] [--leave-out <kinds>] [--json]',
  '       gbrain engine back [--only-if-same | --discard] [--json]',
  '',
  'move copies this brain into a new folder of the opt-in Rust engine, compares both row by row, and changes config.json so that gbrain uses the new one.',
  'Everybody can go on saving while it copies. At the end it closes the old brain for saves, brings over what was saved meanwhile, and leaves it closed, so that nobody goes on writing into both.',
  'A source whose notes are in a Git repository of your own stays in it, on the same branch. The Rust engine commits each save there, and pushes only if this brain did.',
  'Every file of such a source has to be committed and synced first. Where a page and its file say different things, --where-different says for all of them whether the page counts or the file.',
  'It refuses what the Rust engine can\'t hold, and names it. To move the rest, name those kinds with --leave-out, separated by commas. The old brain keeps them.',
  'What comes in of such kinds while it copies doesn\'t stop it: the old brain keeps that too, and the end names it. What waits for your decision is written to ~/.gbrain/moved-over/waiting.md, for you alone.',
  'The Rust engine knows open pages and private ones, nothing between. If pages, folders or members of this brain are limited to certain readers, it first says how many pages and which readers that is about, and moves nothing.',
  'With --limited-as-private those pages, and what is saved in those folders, are private on the Rust engine, for you and your own agents. back gives them their readers and rules again.',
  'Nothing moves while the brain\'s owner isn\'t among the readers of a page, or while a source of another member is closed to all his agents. The command names them, and what he can do.',
  'Every agent of the owner reads all sources on the Rust engine. If one reads only some today, the command names it, and moves the brain once you add source-limits to --leave-out.',
  '',
  'back brings what was saved on the Rust engine into the old brain: new, changed, moved, deleted and purged pages, private marks and facts. Then it compares, and gbrain uses the old brain again.',
  'What the old brain can\'t take, or has otherwise, is held: named line by line, with the text it has on the Rust engine in ~/.gbrain/moved-back. You decide what becomes of it.',
  '--only-if-same stays on the Rust engine if anything would be held.',
  '--discard opens the old brain without what was saved on the Rust engine. Its folder stays, and so does what it committed to repositories of yours. It is refused once back has begun, as long as that folder is there.',
  '',
  'If either is stopped, run it again. The program gbrain-engine is fetched if it isn\'t here yet. To use one of your own, set GBRAIN_RUST_NEXT_BIN, or rust_next_bin in config.json, to its absolute path.',
  'Exit codes: 0 done, 1 not done, and the brain you had is the one in use, 2 usage error.',
].join('\n');
const IN_USE = 75;
const PAGES_AT_ONCE = 500;

export interface EngineMoveDeps { open?: (config: GBrainConfig) => Promise<BrainEngine>; out?: (line: string) => void; err?: (line: string) => void }
/** What config.json said about the old brain, and about searching (rust-next/search-settings.ts), which the old brain has in its own table too. */
type MovedFrom = Pick<GBrainConfig, 'engine' | 'database_url' | 'database_path'> & { settings?: Record<string, unknown>; /** Its Google sources. */ google?: string[] };
type Moved = GBrainConfig & { rust_next_bin?: string; moved_from?: MovedFrom };
interface Options { to?: string; limitedAsPrivate: boolean; different?: Rule; leaveOut: string[]; json: boolean; onlyIfSame: boolean; discard: boolean }

async function openBrain(config: GBrainConfig): Promise<BrainEngine> {
  const asked = toEngineConfig(config);
  // One connection is held until the command ends.
  const of = { ...asked, pool_max: Math.max(2, resolvePoolSize(asked.pool_max)) };
  const engine = await constructEngine(of);
  await engine.connect(of);
  return engine;
}
const isUs = (config: GBrainConfig, dir: string) => isRustNext(config) && config.database_path === dir;

export async function runEngineMove(command: 'move' | 'back', args: string[], deps: EngineMoveDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  if (args.includes('--help') || args.includes('-h')) { out(HELP); return 0; }
  const asked: Options = { leaveOut: [], limitedAsPrivate: false, json: false, onlyIfSame: false, discard: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--json') asked.json = true;
    else if (command === 'move' && flag === '--to') asked.to = args[++i];
    else if (command === 'move' && flag === '--leave-out') asked.leaveOut = (args[++i] ?? '').split(',').map(k => k.trim()).filter(Boolean);
    else if (command === 'move' && flag === '--limited-as-private') asked.limitedAsPrivate = true;
    else if (command === 'move' && flag === '--where-different' && ['page', 'file'].includes(args[i + 1] ?? '')) asked.different = args[++i] as Rule;
    else if (command === 'back' && flag === '--only-if-same') asked.onlyIfSame = true;
    else if (command === 'back' && flag === '--discard') asked.discard = true;
    else { err(`engine ${command}: unknown argument ${flag}.\n\n${HELP}`); return 2; }
  }
  if (command === 'move' && !asked.to) { err(`engine move: --to <folder> is missing.\n\n${HELP}`); return 2; }
  if (asked.onlyIfSame && asked.discard) { err(`engine back: pass --only-if-same or --discard, not both.\n\n${HELP}`); return 2; }
  const say = asked.json ? () => undefined : err;
  let lock: NativeLockSyncHandle | null = null;
  try {
    if (!loadConfigFileOnly()) throw opError('config_error', 'There is no config.json that names a brain, so nothing can be moved.', 'Run it where gbrain is set up.');
    // Two at once would each go on from a config.json and a brain that the other one is changing. Whoever is killed lets go of it.
    lock = acquireNativeLockSync(join(configDir(), 'engine-move.lock'), { timeoutMs: 2000 });
    if (!lock) throw opError('config_error', 'Another gbrain engine move or back is running here. Nothing was changed.', 'Wait until it has ended, or end it, and run the command again.');
    const file = loadConfigFileOnly() as Moved;
    return command === 'move' ? await over(file, resolve(asked.to!), asked, deps, say, out) : await back(file, asked, deps, say, out, () => lock?.release());
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    if (asked.json) out(JSON.stringify({ ok: false, ...namedBy(e), error: e.toJSON() }));
    else { err(e.message); if (e.suggestion) err(e.suggestion); }
    return 1;
  } finally {
    lock?.release();
  }
}

async function over(file: Moved, dir: string, { leaveOut, limitedAsPrivate, different, json }: Options, deps: EngineMoveDeps, say: (line: string) => void, out: (line: string) => void): Promise<number> {
  if (isUs(file, dir) && file.moved_from) {
    out(json ? JSON.stringify({ ok: true, about: ABOUT, moved_to: dir }) : `The brain was moved to ${dir} already. ${ABOUT}`);
    return 0;
  }
  // It reads ~/.gbrain/.env, which can name the brain too.
  const config = loadConfig()!;
  const env = effectiveEnvDatabaseUrl();
  if (env && env !== file.database_url) {
    throw opError('config_error', 'The address of this brain comes from GBRAIN_DATABASE_URL or DATABASE_URL, in this shell or in ~/.gbrain/.env, and a moved brain is named in config.json.', 'Write it to database_url in config.json, or unset the variable if it isn\'t the brain you mean. Then run the command again. Nothing was changed.');
  }
  if (config.engine !== 'postgres' && config.engine !== 'pglite') throw opError('config_error', `Only a Postgres or PGLite brain can be moved, and this one is on ${config.engine}.`, 'Run it where config.json names such a brain.');
  const next: Moved = { ...file, engine: 'rust-next' as GBrainConfig['engine'], database_path: dir, moved_from: { engine: config.engine, database_url: file.database_url, database_path: config.database_path, settings: givenSettings(file) } };
  delete next.database_url;
  const bin = await engineProgram(file);

  const engine = await (deps.open ?? openBrain)(config);
  try {
    const google = (await engine.executeRaw<{ id: string; config: unknown }>("SELECT id, config FROM sources WHERE config->>'kind' = 'google' AND archived IS NOT TRUE ORDER BY id"));
    if (google.length) next.moved_from!.google = google.map(g => g.id);
    let closed = await readClosed(engine), waiting: Awaited<ReturnType<typeof writeWaiting>> = null, chats: string;
    if (closed && closed.to !== dir) throw opError('config_error', `A move of this brain to ${closed.to} was begun before.`, `Go on with gbrain engine move --to ${closed.to}, or open the brain again with gbrain engine back.`);
    if (closed?.state === 'returning') throw opError('config_error', 'This brain is on its way back from the Rust engine.', 'Run gbrain engine back again first.');
    if (closed?.state !== 'moved') {
      // One that was closed when the command was stopped has another copy to wait for. It takes saves again also if it's refused now.
      if (closed) await openAgain(engine, closed);
      const limited = await lookAtLimits(engine, leaveOut);
      if (limited && !limitedAsPrivate) {
        throw Object.assign(opError('invalid_params', `${aboutLimited(limited).join('\n')}\nNothing was moved, because that is for you to decide.`, 'To move the brain so, run the same command with --limited-as-private.'), { limited });
      }
      if (limited) aboutLimited(limited).forEach(l => say(l));
      await claimGoogles(engine, google.map(g => g.id));
      const rounds = new BringOver(engine, bin, dir, leaveOut, different, say, limitedAsPrivate, await firstTried(engine, dir));
      const about = { moved_to: dir, ...(limited ? { limited } : {}), ...(google.length ? { google_sources: google.map(g => g.id) } : {}) };
      say(`Copying the brain.${config.engine === 'postgres' ? ' Everybody can go on saving.' : ''} If something comes in meanwhile that the Rust engine has no place for, such as a proposal that waits for your decision, the old brain keeps it, and the end of this names it.`);
      const other = await rounds.open();
      if (other) {
        report(other, json, out, 'Comparison done.', about);
        say('The brain wasn\'t moved. It takes saves, as before.');
        return 1;
      }
      say('Closing the brain for saves.');
      const began = Date.now();
      closed = await closeForMove(engine, dir, config);
      let same = false;
      try {
        const all = await rounds.end();
        if (isSame(all)) { waiting = await writeWaiting(engine); await keepRequests(engine); }
        same = report(all, json, out, 'Comparison done.', { ...about, ...(waiting ? { waiting } : {}) });
        if (same) await markClosed(engine, { ...closed, state: 'moved', of: all.seen.from }, closed);
      } catch (e) {
        await openIfStill(engine, closed);
        throw e;
      }
      if (!same) {
        await openAgain(engine, closed);
        say('The brain wasn\'t moved. It takes saves again, as before.');
        return 1;
      }
      chats = await takeChats(engine, dir);
      await takeChatRecords(engine, dir);
      saveConfig(await takeSettings(engine, next, say));
      say(`The brain was closed for saves for ${((Date.now() - began) / 1000).toFixed(1)} seconds.`);
    } else {
      waiting = await writeWaiting(engine);
      await keepRequests(engine);
      chats = await takeChats(engine, dir);
      await takeChatRecords(engine, dir);
      saveConfig(await takeSettings(engine, next, say));
    }
    BringOver.forget(dir);
    rmSync(FIRST_TRY(), { force: true });
    if (json) return 0;
    out(ABOUT);
    out('Restart every gbrain serve and every agent that has this brain open. Until then they read the old one, and it tells them why it saves nothing.');
    if (waiting) out(`${waiting.count} proposals or held saves waited for your decision. They stay in the old brain, where you can decide them after gbrain engine back. All of them, with their texts, are in ${waiting.list}, which only you can read.`);
    for (const { id, config: there } of google) {
      const lacks = lacksHere(parseGoogleSourceConfig(configThere(there), ''));
      out(lacks ? `${id}: ${refusedHere(id, lacks)}.` : `${id} gets no new mail, contacts or events until you run gbrain sources add ${id} --kind google. It goes on where the old brain stopped.`);
    }
    out(chats);
    return 0;
  } finally {
    await engine.disconnect().catch(() => undefined);
  }
}

const FIRST_TRY = () => join(configDir(), 'first-try-to-move.json');
const A_DAY = 86_400_000;
/** The brain's time when this move was first tried. While somebody commits what a try named, agents go on saving, and what gbrain writes since the first one needs no commit by hand. */
async function firstTried(engine: BrainEngine, dir: string): Promise<string> {
  const path = FIRST_TRY();
  try {
    const was = JSON.parse(readFileSync(path, 'utf8')) as { to: string; began: string; at: number };
    if (was.to === dir && Date.now() - was.at < A_DAY) return was.began;
  } catch { /* silent-read-ok: without the file, or with a broken one, this is the first try */ }
  const [{ now: began }] = await engine.executeRaw<{ now: string }>('SELECT now()::text AS now') as [{ now: string }];
  atomicWriteFileSync(path, JSON.stringify({ to: dir, began, at: Date.now() }), { mode: 0o600 });
  return began;
}

/** What only certain readers read in this brain. One with another schema version is refused later, by its own words. */
const lookAtLimits = (engine: BrainEngine, leaveOut: readonly string[]) => engine.transaction(tx => withEngineScope(tx, async () => {
  await atOneMoment(tx);
  await refuseClosedToOwner(tx, leaveOut);
  if (Number(await tx.getConfig('version')) !== LATEST_VERSION) return null;
  noteSchemaVersion(tx, LATEST_VERSION);
  await readHonorAliases(tx);
  return limitedIn(tx);
}), { readOnly: true });

/** The new brain searches as the old one does, with the reranker that was turned off still off. */
async function takeSettings(engine: BrainEngine, next: Moved, say: (line: string) => void): Promise<Moved> {
  const settings = givenSettings(next);
  for (const [key, value] of Object.entries(await settingsIn(engine))) {
    const read = readSetting(key, value);
    if ('problem' in read) say(`${read.problem} It wasn't taken along.`); else settings[key] = read.value;
  }
  return withSettings(next, settings);
}
async function settingsIn(engine: BrainEngine): Promise<Record<string, string>> {
  const said = new Map<string, string | null>();
  for (const key of SEARCH_SETTINGS) said.set(key, await engine.getConfig(key));
  return searchSettingsOf(key => said.get(key));
}
/**
 * Those that were changed on the Rust engine: what each was before, and is now. How long the request log is kept never counts as taken out there: an earlier
 * move didn't bring it along, and without it the old brain deletes calls that its owner wanted to keep.
 */
async function changedSettings(engine: BrainEngine, file: Moved): Promise<Array<{ key: string; was?: string; now?: string }>> {
  const given = givenSettings(file), before: Record<string, unknown> = { ...file.moved_from?.settings, ...await settingsIn(engine) };
  const text = (value: unknown) => value === undefined ? undefined : String(value);
  return SEARCH_SETTINGS.map(key => ({ key, was: text(before[key]), now: text(given[key]) })).filter(({ key, was, now }) => now !== was && (now !== undefined || (key !== REQUEST_LOG_DAYS && !('problem' in readSetting(key, was!)))));
}
/** They go into the old brain's table, and config.json says again what it said before. */
async function returnSettings(engine: BrainEngine, file: Moved): Promise<void> {
  for (const { key, now } of await changedSettings(engine, file)) await (now === undefined ? engine.unsetConfig(key) : engine.setConfig(key, now));
}
/** In the Rust engine's folder: what the old brain didn't take, for whoever runs `engine back` again. */
const HELD = 'held-back.json';
/** `given_up`: somebody goes on without what was saved there. `unfinished`: what was chosen there may not be here yet. `leaving`: a way back was at its end, or still is. */
function saysLeft(dir: string, what: 'given_up' | 'unfinished' | 'leaving'): boolean {
  try { return JSON.parse(readFileSync(join(dir, LEFT), 'utf8'))[what] === true; } catch { return false; } // silent-read-ok: a file that is missing or can't be read says neither
}
const heldBefore = (dir: string) => existsSync(join(dir, HELD)) ? JSON.parse(readFileSync(join(dir, HELD), 'utf8')) as Array<{ name: string; how: string }> : [];

/** The program as somebody to talk to: one line there, one line back. It holds the brain until `end`. */
interface Talk { first: Record<string, unknown>; ask: (line: unknown) => Promise<Record<string, unknown>>; end: () => Promise<void> }
async function talk(bin: string, dir: string): Promise<Talk> {
  for (let attempt = 1; ; attempt++) {
    // One that still answers questions has the brain open.
    spawnSync(bin, ['stop', dir], { stdio: 'ignore' });
    const child = spawn(bin, ['back', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let errors = '';
    child.stderr.on('data', d => { errors = (errors + String(d)).slice(-4000); });
    child.stdin.on('error', () => undefined);
    const exit = new Promise<number | null>((done, reject) => { child.once('close', done); child.once('error', reject); });
    exit.catch(() => undefined);
    const said = linesOf(child.stdout);
    const next = async () => { const line = await said.next(); return line.done ? null : JSON.parse(line.value) as Record<string, unknown>; };
    const failed = async () => {
      const code = await exit.catch((e: Error) => { errors = e.message; return null; });
      return code === IN_USE ? null : opError('config_error', `The brain in ${dir} can't be read: ${reason(errors).message}`, 'That brain is as it was. Fix the cause and run gbrain engine back again. If the folder is lost, gbrain engine back --discard opens the old brain without what was saved in it.');
    };
    const first = await next();
    if (!first) {
      const why = await failed();
      if (why) throw why;
      if (attempt === 20) throw opError('config_error', `Another program has the brain in ${dir} open.`, 'Stop every gbrain serve and agent that uses it, then run gbrain engine back again.');
      await new Promise(r => setTimeout(r, 500));
      continue;
    }
    return {
      first,
      ask: async line => {
        child.stdin.write(`${JSON.stringify(line)}\n`);
        const answer = await next();
        if (!answer) throw await failed() ?? opError('internal_error', 'The Rust engine stopped.', 'Run gbrain engine back again.');
        return answer;
      },
      end: async () => { child.stdin.end(); await exit.catch(() => undefined); },
    };
  }
}

async function back(file: Moved, asked: Options, deps: EngineMoveDeps, say: (line: string) => void, out: (line: string) => void, letGo: () => void): Promise<number> {
  for (let left = 1; ; left--) {
    const code = await tryBack(file, asked, deps, say, out, letGo, left === 0);
    if (code !== null) return code;
    say('Somebody committed meanwhile where a save on the Rust engine waited for that, so this reads the commit and brings back once more.');
  }
}

/** `null` if it has to be done again, which only the `last` time it hasn't. */
async function tryBack(file: Moved, { json, onlyIfSame, discard }: Options, deps: EngineMoveDeps, say: (line: string) => void, out: (line: string) => void, letGo: () => void, last: boolean): Promise<number | null> {
  const { moved_from: before, ...rest } = file;
  const { settings, google: _google, ...from } = before ?? {} as Partial<MovedFrom>;
  if (isRustNext(file) && !before) throw opError('config_error', 'config.json doesn\'t say which brain this one was moved from.', 'Only a brain that gbrain engine move moved can go back.');
  const old: Moved = before ? { ...withSettings(rest, settings ?? {}), database_url: undefined, database_path: undefined, ...from } : file;
  const engine = await (deps.open ?? openBrain)(old);
  let session: Talk | undefined;
  let counts: Record<string, unknown> = {};
  const RESTART = 'Restart every gbrain serve and every agent that has the Rust engine\'s brain open. Until then they save nothing, and say so.';
  /** What is otherwise here than in this config.json, and stays so. */
  const differing = async () => {
    const differ = isRustNext(file) ? await changedSettings(engine, file) : [];
    for (const { key, was, now } of differ) say(`${key} is ${was ?? 'not set'} in this brain, and was ${now ?? 'not set'} in this config.json on the Rust engine. To have that here too: gbrain config ${now === undefined ? `unset ${key}` : `set ${key} ${now}`}`);
    return differ;
  };
  const done = (what: Record<string, unknown>, lines: string[]) => {
    if (json) out(JSON.stringify({ ok: true, ...what })); else lines.forEach(l => out(l));
    return 0;
  };
  const sayHeld = (held: Array<{ name: string; how: string }>, dir: string) => {
    if (!held.length) return;
    say(`${held.length} things aren't in this brain as they were on the Rust engine. ${dir} still has them:`);
    for (const { name, how } of held) say(`  ${name}: ${how}`);
  };
  /** What the last step still has to say, for the next run if this one is stopped there. config.json names the old brain by then. */
  const cutOff = join(configDir(), 'moved-back', 'not-finished.json');
  const end = async (dir: string, differ: Awaited<ReturnType<typeof differing>>) => {
    const unpushed = await pushLast(engine, dir, say);
    for (const { said } of unpushed) say(said);
    rmSync(cutOff, { force: true });
    const facts = (await engine.executeRaw<{ id: string }>('SELECT DISTINCT source_id AS id FROM facts WHERE expired_at IS NULL AND embedding IS NULL ORDER BY 1')).map(s => s.id);
    return done({ brought_back: counts, ...(unpushed.length ? { not_pushed: unpushed.map(({ said: _, ...u }) => u) } : {}), ...(differ.length ? { settings_differ: differ } : {}) }, [Array.isArray(counts.held) ? `What was saved on the Rust engine is in this brain, except for the ${counts.held.length} things named above, and it is in use again.` : 'Everything that was saved on the Rust engine is in this brain, and it is in use again.', RESTART, 'gbrain embed --stale makes the changed pages findable by meaning.', ...(facts.length ? [`It leaves out facts. For those: ${facts.map(id => `gbrain embed --stale --facts --source ${id}`).join(' && ')}`] : [])]);
  };
  try {
    let closed = await readClosed(engine);
    const named = isRustNext(file) ? file.database_path! : null;
    if (named && closed?.to && canonicalizePathWithAncestors(named) !== canonicalizePathWithAncestors(closed.to)) {
      throw opError('config_error', `This config.json names the brain in ${named}, but the old brain was moved to ${closed.to}. Nothing was changed.`, `If it was moved again since, this config.json is an older copy: set database_path in it to ${closed.to}, and it uses that brain. If you gave the folder another name or restored it from a backup, move it to ${closed.to} and set database_path to that too.`);
    }
    if (!closed && !isRustNext(file) && !discard && existsSync(cutOff)) {
      const last = JSON.parse(readFileSync(cutOff, 'utf8')) as { dir: string; counts: typeof counts };
      counts = last.counts;
      sayHeld((counts.held ?? []) as [], last.dir);
      letGo();
      return await end(last.dir, []);
    }
    if (!closed && !isRustNext(file)) throw opError('config_error', 'This brain wasn\'t moved, and it takes saves.', 'There is nothing to bring back.');
    if (closed?.state === 'closing') {
      await openAgain(engine, closed);
      if (isRustNext(file)) saveConfig(old);
      return done({ opened: true }, ['The move had only begun. This brain takes saves again, as before.']);
    }
    const dir = closed?.to ?? file.database_path!;
    if (!discard && !isRustNext(file) && !existsSync(dir)) {
      throw opError('config_error', `This brain was moved to ${dir}, and that folder isn't on this computer.`, 'If it was moved on another computer, run gbrain engine back there: that one goes on with the new brain. Only if that folder is lost, gbrain engine back --discard returns to this brain without what was saved there.');
    }
    if (discard) {
      let isMixed = closed?.state === 'returning';
      if (isMixed && existsSync(dir) && !saysLeft(dir, 'given_up')) throw opError('config_error', 'gbrain engine back had begun before, so the old brain has part of what was saved on the Rust engine, and pages that were purged there are gone from it.', `Run gbrain engine back again to finish it: ${dir} has everything. If that folder can't be read any more, give it another name first.`);
      const inUse = (await ownFolders(engine)).size > 0;
      // While config.json never named that folder, no agent has it open, and the same move goes on there. Otherwise nobody may save there once this one is open.
      const wasUnfinished = saysLeft(dir, 'unfinished');
      const open = isRustNext(file) || !BringOver.isUnderway(dir) ? await giveUp(dir, file) : null;
      // One that had that folder until now may have brought back a part, or all.
      closed = await readAgain(engine, closed);
      isMixed ||= closed?.state === 'returning';
      const isFirst = closed !== null || (wasUnfinished && saysLeft(dir, 'unfinished'));
      const wasBack = !isFirst && existsSync(join(dir, LEFT)) && !saysLeft(dir, 'given_up');
      await openAgain(engine, closed);
      await keepRemoteHad(engine);
      // That folder may be damaged, and he goes back without it all the same.
      let unknown = false;
      if (isFirst) for (const bring of [returnChats, returnGoogleChoices]) try { await bring(engine, dir); } catch (e) { if (!(e instanceof OperationError)) throw e; unknown = true; }
      if (isFirst && isRustNext(file)) await returnSettings(engine, file);
      const differ = isFirst ? [] : await differing();
      if (saysLeft(dir, 'unfinished')) atomicWriteFileSync(join(dir, LEFT), JSON.stringify({ given_up: true }));
      if (isRustNext(file)) saveConfig(old);
      rmSync(cutOff, { force: true });
      return done({ discarded: dir, ...(isMixed ? { partly_brought_back: true } : {}), ...(open ? { still_open: open } : {}), ...(differ.length ? { settings_differ: differ } : {}) }, [isMixed
        ? 'This brain is in use again. gbrain engine back had begun before, so it has some of what was saved on the Rust engine, and nobody checked which.'
        : wasBack ? 'This brain is in use again. gbrain engine back had brought back before what was saved on the Rust engine.'
          : `This brain is in use again, without what was saved on the Rust engine.${existsSync(dir) ? ` That is still in ${dir}.` : ''}`,
      ...(inUse ? ['What it committed to your own repositories stays there, and the next gbrain sync reads it. To go on without it, take those commits back with git revert first.'] : []),
      ...(unknown ? ['What you turned on or off there can\'t all be read. gbrain transcripts archive status and gbrain google status say how it is here.'] : []), open ?? RESTART]);
    }
    // Before anything is written: later it says whether chats may be saved.
    archiveState(dir);
    session = await talk(await engineProgram(file), dir);
    if (closed && !isDeepStrictEqual(session.first.of, JSON.parse(JSON.stringify(closed.of ?? null)))) throw opError('config_error', `The brain in ${dir} isn't the one that this brain was moved to.`, 'Put the right folder there, and run the command again.');
    if (session.first.moved_back !== true) {
      if (!closed) throw opError('config_error', 'The old brain takes saves, so somebody opened it since the move. It and the brain on the Rust engine are two different ones now.', 'gbrain engine back --discard returns to the old one without what was saved on the Rust engine.');
      const undone = await bring(engine, old, closed, session, onlyIfSame, json, say, out);
      if (typeof undone === 'number') return undone;
      counts = undone;
      closed = { ...closed, state: 'returning' };
      atomicWriteFileSync(join(dir, HELD), JSON.stringify(counts.held ?? []), { mode: 0o600 });
      // One from before it could ask again refuses what it doesn't know.
      dropRequestsThere();
      if (session.first.can_ask_again) keepRequestsThere(await session.ask({ requests: {} }) as { salt: string; requests: string[] }, (session.first.access as Access).members.map(m => String(m.id)));
      const { waiting, again } = await session.ask({ done: session.first.can_ask_again ? { last } : {} }) as { waiting?: Record<string, string[]>; again?: boolean };
      if (again) return null;
      for (const [source, files] of Object.entries(waiting ?? {})) say(`Git was busy in the repository of ${source}, so what was saved on the Rust engine isn't committed there for these files, though the pages in this brain have it: ${files.join(', ')}. Compare them with gbrain sources git-gap ${source}, and commit what belongs there.`);
    } else {
      // Another one of these may have opened it meanwhile.
      closed = await readAgain(engine, closed);
      if (closed) {
        const was = closed;
        await letThrough(engine, closed = { ...was, state: 'returning' }, was);
      }
      const held = heldBefore(dir);
      sayHeld(held, dir);
      if (held.length) counts = { held };
    }
    countRequestsThere();
    // It opens last. So one that takes saves has all of this, and what was chosen there since stays as it is.
    if (closed) {
      await returnChatRecords(engine, dir);
      await keepRemoteHad(engine);
      await returnChats(engine, dir);
      await returnGoogleChoices(engine, dir);
      if (isRustNext(file)) await returnSettings(engine, file);
      await openAgain(engine, closed);
    }
    mkdirSync(dirname(cutOff), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(cutOff, JSON.stringify({ dir, counts }), { mode: 0o600 });
    // A remote that doesn't answer keeps nobody from this brain. From here on config.json is theirs: they may change it or move again while this waits.
    if (isRustNext(file)) saveConfig(old);
    letGo();
    // It pushes once a minute, and what it committed last is this brain's to push now. Not before its program is gone.
    await session.end();
    // Somebody who has the same brain in another config.json opened it before.
    return await end(dir, !closed ? await differing() : []);
  } finally {
    await session?.end();
    await engine.disconnect().catch(() => undefined);
  }
}

const remoteOf = (root: string) => spawnSync('git', ['-C', root, 'remote'], { encoding: 'utf8' }).stdout?.split('\n')[0] || null;
/** Where both brains push what they save: what isn't on the remote afterwards, and why. */
async function pushLast(engine: BrainEngine, dir: string, say: (line: string) => void): Promise<Array<{ sources: string[]; why: string; said: string }>> {
  // Nothing is saved in an archived one, and the command below doesn't know it.
  const archived = new Set((await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived')).map(s => s.id));
  const own = [...await ownFolders(engine)].filter(([id]) => !archived.has(id)), todo = (ids: string[]) => `gbrain sources git-reconcile ${ids.join(' ')} tries it again.`;
  if (!own.length) return [];
  let ids = own.map(([id]) => id);
  try {
    const there = JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8')) as Array<{ source: string; push: unknown }>;
    const isOn = await Promise.all(own.map(async ([id, path]) => there.some(s => s.source === id && s.push === 'usual') && (await gitDurabilityPolicy(await getWorktreeBinding(engine, id), path)).durable));
    ids = ids.filter((_, i) => isOn[i]);
    if (!ids.length) return [];
    // PGLite lets in one at a time.
    say(`${engine.kind === 'pglite' ? 'Everything is back, and this brain can be used as soon as this ends.' : 'This brain is in use again.'} Now what was saved last in ${ids.join(', ')} is pushed. If you stop this, ${todo(ids)}`);
    return (await reconcileSources(engine, { sourceIds: ids, waitMs: 30_000, fetchTimeoutMs: 30_000 })).filter(r => !['in_sync', 'published', 'fast_forwarded', 'no_repo'].includes(r.status) && (r.status !== 'no_upstream' || remoteOf(r.root)))
      .map(r => r.status === 'no_upstream' ? { sources: r.sources, why: r.status, said: `Not everything may be on the remote: the branch of ${r.sources.join(', ')} has no upstream. ${shellQuote(['git', '-C', r.root, 'push', '-u', remoteOf(r.root)!, 'HEAD'])} pushes it.` } : ({ sources: r.sources, why: r.error?.code ?? r.status, said: `Not everything is on the remote: ${reconcileLine(r)} ${todo(r.sources)}` }));
    // capability-refusal-ok: everything is back, and only the push is missing. It's named.
  } catch (e) { return [{ sources: ids, why: e instanceof OperationError ? e.code : 'internal_error', said: `Not everything may be on the remote: ${(e as Error).message} ${todo(ids)}` }]; }
}

/** An agent that wasn't restarted still has that brain open, and would go on saving where nobody looks any more. Now it's told so. If that can't be done, this says why. */
async function giveUp(dir: string, file: Moved): Promise<string | null> {
  if (!existsSync(dir)) return null;
  // It has the brain to itself when it writes that file, so no way back does too, and keeps it until no engine that looked for the file before is still waiting.
  const bin = await engineProgram(file).catch((e: unknown) => { if (!(e instanceof OperationError)) throw e; return null; });
  const it = bin ? spawnSync(bin, ['leave', dir], { encoding: 'utf8' }) : null;
  if (it?.status === 0) return null;
  if (it?.status === IN_USE) throw opError('config_error', `Another command has ${dir} open, such as gbrain engine back.`, 'Nothing was changed. Wait until it has ended, or end it, and run this again.');
  try {
    // From another config.json, everything may have been brought back before.
    if (!existsSync(join(dir, LEFT)) || saysLeft(dir, 'leaving')) atomicWriteFileSync(join(dir, LEFT), JSON.stringify({ given_up: true, unfinished: true }));
    await stopEngine(dir);
    if (it && !it.error) throw new Error(it.stderr.includes('usage:') ? `the engine's program ${bin} is older than this gbrain` : reason(it.stderr).message);
    // Without the program, whoever answers is stopped, now and once more after a while.
    await new Promise(r => setTimeout(r, 3000));
    await stopEngine(dir);
    return null;
  } catch (e) {
    return `${dir} can't be closed for saves: ${(e as Error).message}. What an agent saves there before you restart it isn't in the brain that is in use. Restart every gbrain serve and every agent that has it open now.`;
  }
}

/** What the owner turned on or off there for Google: which of the three are read, and whether codes and passwords stay out of mail, which is for all of his mail here. */
async function returnGoogleChoices(engine: BrainEngine, dir: string): Promise<void> {
  for (const { id } of linkedGoogle(dir)) {
    const was = await readSourceConfig(engine, id), { config: { g_services }, redact_credentials } = googleSettings(dir, id)!;
    if (was.kind !== 'google') continue;
    if (g_services !== was.g_services) await writeRows(engine, tx => tx.updateSourceConfig(id, { g_services }));
    if (redact_credentials && !await gmailRedactionOn(engine)) await engine.setConfig(GMAIL_REDACT_CREDENTIALS_KEY, 'true');
  }
}

/** What the old brain has to know before it reads from Google again: which pages came from there meanwhile and nobody has changed since, or else their text would count as somebody's notes, which are a contact's under another name, and which items were purged, as it reads all that has changed since the move. */
async function tellGoogles(engine: BrainEngine, dir: string, session: Talk, there: There, held: ReadonlySet<string>): Promise<void> {
  const google = new Map(linkedGoogle(dir).map(({ id }) => [id, broughtByGoogle(dir, id)]));
  if (!google.size) return;
  const pages: Array<{ source: string; slug: string }> = [];
  for await (const { page, file, current } of there.changes()) {
    if (!page || !current || page.deleted_at || typeof file !== 'string' || held.has(`${page.source}/${page.slug}`)) continue;
    if (google.get(page.source)?.written.get(page.slug) === sha256(file)) pages.push(page);
  }
  const purges: Array<{ source: string; slug: string; mark: string }> = [];
  for (const [source, { marks }] of google) for (let at = 0; at < marks.length; at += PAGES_AT_ONCE) {
    const some = marks.slice(at, at + PAGES_AT_ONCE), are = (await session.ask({ purged: { source, hashes: some.map(m => m.mark) } })).purged as boolean[];
    purges.push(...some.filter((_, i) => are[i]).map(m => ({ source, ...m })));
  }
  /** A contact's page keeps its name there when Google changes the contact's, so nothing else says later that it's the contact's once somebody wrote on it. */
  const keep = async (tx: BrainEngine) => {
    for (const [source, { contacts }] of google) if (contacts.length) {
      const isWritten = new Map(contacts.map(c => [`${c.slug}\n${c.id}`, c.isWritten])), pagesThere = new Set(((await readSourceConfig(tx, source))[KEPT_CONTACT_PAGES] as string[] | undefined) ?? []), had = pagesThere.size;
      for (const page of await pagesNamingItem(tx, source, 'google_contact_id')) {
        const written = isWritten.get(`${page.slug}\n${page.item}`);
        if (written !== undefined && (written || !page.live) && !page.own) pagesThere.add(keptContactPage(page.slug, page.item));
      }
      if (pagesThere.size > had) await tx.updateSourceConfig(source, { [KEPT_CONTACT_PAGES]: [...pagesThere] });
    }
  };
  // A mark without a purge of its own would keep out every item of that name.
  await writeRows(engine, async tx => {
    for (const { source, slug } of pages) await markRendered(tx, 'google', source, slug);
    await keep(tx);
    for (const { source, slug, mark } of purges) await tx.executeRaw('INSERT INTO page_purges (source_id, content_hash, slug, request_id) SELECT $1, $2, $3, gen_random_uuid() WHERE EXISTS (SELECT 1 FROM sources WHERE id = $1) ON CONFLICT DO NOTHING', [source, mark, slug]);
  });
}

/** How much is back, or the exit code if gbrain can't go back to that brain. */
async function bring(engine: BrainEngine, config: GBrainConfig, closed: Closed, session: Talk, onlyIfSame: boolean, json: boolean, say: (line: string) => void, out: (line: string) => void): Promise<number | Record<string, unknown>> {
  await letThrough(engine, { ...closed, state: 'returning' }, closed);
  // gbrain may have been upgraded since the move.
  if (Number(await engine.getConfig('version')) < LATEST_VERSION) await engine.initSchema();
  if (closed.state === 'returning') await finishSaves(engine, config);
  const of = closed.of as Record<string, unknown>;
  const kinds = [...Object.keys(LEFT_OUT), ...Object.keys(LEFT_OUT_COLUMNS)];
  const look = () => engine.transaction(tx => withEngineScope(tx, async () => {
    await atOneMoment(tx);
    const all = await survey(tx, columnOf, kinds, of.limited_as_private === true);
    return [all, await readAccess(tx, all)] as const;
  }), { readOnly: true });
  const [seen] = await look();
  async function* all<T>(wish: string, key: string): AsyncGenerator<T> {
    for (let after: unknown = 0; after !== null;) {
      const some = await session.ask({ [wish]: { after, most: PAGES_AT_ONCE } });
      yield* some[key] as T[];
      after = some.next ?? null;
    }
  }
  const there: There = { changes: () => all('changed', 'changed'), pages: () => all('pages', 'pages'), privateFacts: () => all('private_facts', 'private_facts'), withdrawals: () => all('withdrawals', 'withdrawals'),
    areForgotten: async claims => (await session.ask({ are_forgotten: { claims } })).are_forgotten as boolean[], held: async () => (await session.ask({ held: {} })).held as never };
  say('Bringing back what was saved on the Rust engine.');
  const keep = (name: string, bytes: Uint8Array) => {
    const path = join(configDir(), 'moved-back', `${name}.md`);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // An earlier way back can have kept another text of the same page, which nobody may have read yet.
    const before = existsSync(path) ? readFileSync(path) : null;
    if (before && !before.equals(bytes)) renameSync(path, path.replace(/md$/, `${sha256(before).slice(0, 8)}.md`));
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  };
  const notes = await bringAccess(engine, session.first.access as Access, async () => (await look())[1]);
  const { differences: found, ...counts } = await bringBack(engine, config, { ...seen, ...numbersOf(of) }, of, closed.since, there, await Committed.of(engine, session.first.git as ReadTo), keep, say);
  const differences = [...notes, ...found];
  const stops = differences.filter(d => d.what === 'lost' || (d.what === 'held' && onlyIfSame));
  const lines = (some: Difference[]) => some.map(d => `  ${d.name}: ${d.how}`);
  if (stops.length) {
    const isHeld = stops.every(d => d.what === 'held');
    const how = isHeld ? 'To go back all the same, run gbrain engine back: it keeps in files what these pages have on the Rust engine.' : 'Nothing is lost: the brain on the Rust engine is still in use and has everything. Tell us what differs, at https://github.com/garrytan/gbrain/issues, without private names.';
    if (json) out(JSON.stringify({ ok: false, brought_back: counts, differences: differences.map(({ file: _, ...d }) => d), next: how }));
    else { say(`${stops.length} things aren't the same in the old brain, so gbrain goes on with the one on the Rust engine:`); lines(stops).forEach(l => say(l)); say(how); }
    return 1;
  }
  const held = differences.filter(d => d.what === 'held');
  await tellGoogles(engine, closed.to, session, there, new Set(held.map(d => d.name)));
  for (const d of held) if (d.file !== undefined) keep(d.name, Buffer.from(d.file));
  lines(differences.filter(d => d.what === 'note')).forEach(l => say(l));
  if (!held.length) return counts;
  const list = keep('held', Buffer.from(`${held.map(d => `- ${d.name}: ${d.how}`).join('\n')}\n`));
  say(`${held.length} things aren't in this brain as they were on the Rust engine. ${closed.to} still has them. Decide what becomes of each:`);
  lines(held).forEach(l => say(l));
  say(`This list is in ${list}, with the texts of those pages beside it.`);
  return { ...counts, held: held.map(({ name, how }) => ({ name, how })) };
}
