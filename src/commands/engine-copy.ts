/**
 * `gbrain engine copy --to <folder>`: a whole Postgres brain in a new folder of the opt-in Rust engine, and the proof that nothing is missing.
 * `gbrain engine compare --to <folder>`: the proof alone. Postgres is only read, in read-only transactions, and each comparison sees one moment of it.
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atOneMoment, countAgain, nothingSent, numbersOf, readBrain, survey, type Sent, type Survey } from '../core/brain-copy/read-postgres.ts';
import type { OwnCheckouts } from '../core/brain-copy/own-checkouts.ts';
import { loadConfig, toEngineConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { constructEngine } from '../core/engine-construct.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { engineProgram } from '../core/rust-next/program.ts';
import { spawn, spawnSync } from '../core/spawn.ts';
import { columnOf } from '../cli/rust-next/query.ts';
import { BringOver } from './engine-bring-over.ts';

export const A_COPY = 'This is a copy, not a moved brain. You can search it, open and change its pages and save facts in it. Nothing you change here reaches the Postgres brain, so keep that one.';
const NAMED_WITHOUT_FILE = 100;

const HELP = [
  A_COPY,
  '',
  'Usage: gbrain engine copy --to <folder> [--leave-out <kinds>] [--limited-as-private] [--json]',
  '       gbrain engine compare --to <folder> [--leave-out <kinds>] [--limited-as-private] [--json]',
  '',
  'copy reads this Postgres brain and writes all of it into a new folder of the opt-in Rust engine. Then it compares both, row by row.',
  'It refuses what the copy can\'t hold, and names it. To copy the rest, name those kinds with --leave-out, separated by commas.',
  'It refuses a brain in which pages, folders or members are limited to certain readers. With --limited-as-private each such page is private in the copy, for the brain\'s owner alone, and a member who reads only pages that name him is disabled there.',
  'Each page becomes a file in the copy\'s own Git repositories, one for each source. A private page gets a file too, and no commit has it unless its whole source is for one person.',
  'Everybody can go on saving meanwhile: what comes in is brought over too, and the end is as of the moment the last of it was read.',
  'If it was stopped, run the same command again and it goes on. Later, the same command brings the copy up to date, as long as nothing was saved in the copy.',
  'compare does the second half alone. A brain that has changed since the copy shows as different.',
  '',
  'The Postgres brain is only read. The engine\'s program is fetched if it isn\'t here yet: gbrain engine install rust-next.',
  'Exit codes: 0 everything is there, 1 something differs or the command failed, 2 usage error.',
].join('\n');

export interface EngineCopyDeps { open?: () => Promise<BrainEngine>; bin?: string; out?: (line: string) => void; err?: (line: string) => void }
export interface Differences { count: number; first: Array<{ what: string; name: string; how: unknown }> }
interface Files { in_git: number; kept_out: number; page_counts?: number; file_counts?: number; deleted: number; none: Array<{ name: string; why: string }> }
export interface Compared { compared: Record<string, number>; here: Record<string, number>; files: Files; private_marks: Differences; differences: Differences; hidden_only_here: Differences }

/** What the program says, cut at line feeds alone: a page's name may have a character in it where `readline` ends a line too, such as U+2028. */
export async function* linesOf(said: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  let parts: Uint8Array[] = [];
  for await (const chunk of said) {
    let from = 0;
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
      parts.push(chunk.subarray(from, at));
      yield Buffer.concat(parts).toString('utf8');
      parts = [];
      from = at + 1;
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  }
  if (parts.length) yield Buffer.concat(parts).toString('utf8');
}

type Heard = (said: Record<string, unknown>) => void;
/** Sends the lines to the program, which answers in lines. `from` gets its answer to the first one and says what comes next, or nothing. */
export async function converse(bin: string, what: string, dir: string, begin: unknown, from: (first: Record<string, unknown>) => AsyncIterable<string> | null, heard?: Heard): Promise<Record<string, unknown>> {
  return JSON.parse(await lastSaid(bin, what, dir, begin, from, heard)) as Record<string, unknown>;
}

interface Result { of?: string; sent: Sent; found: Compared }
/** The result of a comparison, which can take hours, and what was sent for it. It's in a file before anybody reads it, with the name `of` that the caller gave it. */
export async function compareAll(bin: string, dir: string, begin: unknown, from: (first: Record<string, unknown>) => AsyncIterable<string>, sent: Sent, file: string, of?: string): Promise<Result> {
  rmSync(file, { force: true });
  const said = await lastSaid(bin, 'compare', dir, begin, from);
  writeFileSync(`${file}.part`, `${JSON.stringify({ of, sent })}\n${said}\n`, { mode: 0o600, flush: true });
  renameSync(`${file}.part`, file);
  return readCompared(file);
}
export function readCompared(file: string): Result {
  const text = readFileSync(file, 'utf8'), end = text.indexOf('\n');
  try {
    return { ...JSON.parse(text.slice(0, end)) as Omit<Result, 'found'>, found: JSON.parse(text.slice(end + 1)) as Compared };
  } catch (e) {
    throw opError('internal_error', `Both brains are compared, but the result can't be read: ${(e as Error).message}`, `The result is kept in ${file}. Run gbrain doctor --json and report this. To compare again instead, delete that file and run the same command again.`);
  }
}

/** The last line that the program says. */
async function lastSaid(bin: string, what: string, dir: string, begin: unknown, from: (first: Record<string, unknown>) => AsyncIterable<string> | null, heard?: Heard): Promise<string> {
  const cannotStart = (e: unknown) => opError('config_error', `${bin} couldn't be started: ${(e as Error).message}`, 'If GBRAIN_RUST_NEXT_BIN or rust_next_bin in config.json names it, correct that, or remove it, and gbrain fetches the program of its own release.');
  // One that still answers questions from this copy has it open. The next question starts it again.
  if (existsSync(dir)) spawnSync(bin, ['stop', dir], { stdio: 'ignore' });
  const child = spawn(bin, [what, dir], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.on('data', d => { errors = (errors + String(d)).slice(-4000); });
  const failed = new Promise<never>((_, reject) => child.once('error', e => reject(cannotStart(e))));
  failed.catch(() => undefined);
  // It stops reading when it refuses. What it said then is the answer, not the broken pipe.
  let broken = false;
  child.stdin.on('error', () => { broken = true; });
  // Not `close`: that waits for a pipe nobody reads any more.
  const exit = new Promise<[number | null, string | null]>(done => child.once('exit', (...how) => done(how)));
  const allErrors = new Promise(done => child.stderr.once('close', done));
  const said = linesOf(child.stdout);
  const next = async () => { const line = await Promise.race([said.next(), failed]); return line.done ? null : line.value; };
  // One waiter at a time: a race against `exit` for every line would keep a million of them until the end.
  let goOn: () => void = () => undefined;
  const wake = () => goOn();
  child.stdin.on('drain', wake).on('error', wake);
  child.on('exit', wake).on('error', () => { broken = true; wake(); });
  const write = async (line: string) => {
    if (broken || child.exitCode !== null || child.signalCode !== null) return;
    const drained = new Promise<void>(done => { goOn = done; });
    if (!child.stdin.write(line)) await drained;
  };
  let last: string | null = null;
  try {
    await write(`${JSON.stringify({ begin })}\n`);
    last = await next();
    const listening = (async () => { for (let line = await next(); line; line = await next()) { last = line; heard?.(JSON.parse(line) as Record<string, unknown>); } })();
    const lines = last && from(JSON.parse(last) as Record<string, unknown>);
    if (lines) for await (const line of lines) { if (broken || child.exitCode !== null || child.signalCode !== null) break; await write(line); }
    child.stdin.end();
    await listening;
  } catch (e) { child.kill('SIGKILL'); throw e; }
  const [code, signal] = await Promise.race([exit, failed]);
  await allErrors;
  if (code !== 0 || !last) {
    const why = reason(errors);
    throw opError('config_error', `${bin} ${what} stopped (${signal ?? `exit ${code}`}): ${why.message}`, ['folder_not_empty', 'source_changed', 'copy_was_used'].includes(why.code)
      ? 'Run the command again with a new folder. This one was left as it was.' : 'What is copied so far stays. Fix the cause and run the same command again.');
  }
  return last;
}
export function reason(errors: string): { code: string; message: string } {
  const line = errors.trim().split('\n').at(-1) ?? '';
  try {
    const { error } = JSON.parse(line) as { error?: { code?: string; message?: string } };
    return { code: error?.code ?? '', message: error?.message ?? line };
  } catch { return { code: '', message: line || 'it said nothing' }; }
}

async function openPostgres(): Promise<BrainEngine> {
  const config = loadConfig();
  if (!config || config.engine !== 'postgres') throw opError('config_error', `Only a Postgres brain can be copied, and this one is ${config ? `on ${config.engine}` : 'not set up'}.`, 'Run it where config.json names the Postgres brain.');
  const engine = await constructEngine(toEngineConfig(config));
  await engine.connect(toEngineConfig(config));
  return engine;
}

export async function runEngineCopy(command: 'copy' | 'compare', args: string[], deps: EngineCopyDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  if (args.includes('--help') || args.includes('-h')) { out(HELP); return 0; }
  let to: string | undefined;
  let leaveOut: string[] = [];
  let limitedAsPrivate = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--json') json = true;
    else if (flag === '--to') to = args[++i];
    else if (flag === '--limited-as-private') limitedAsPrivate = true;
    else if (flag === '--leave-out') leaveOut = (args[++i] ?? '').split(',').map(k => k.trim()).filter(Boolean);
    else { err(`engine ${command}: unknown argument ${args[i]}.\n\n${HELP}`); return 2; }
  }
  if (!to) { err(`engine ${command}: --to <folder> is missing.\n\n${HELP}`); return 2; }
  const dir = resolve(to);
  let engine: BrainEngine | undefined;
  try {
    const bin = deps.bin ?? await engineProgram(loadConfig());
    engine = await (deps.open ?? openPostgres)();
    const say = json ? () => undefined : err;
    // An older gbrain didn't write down as of when its copy is. That one goes on only while nobody has saved.
    const isOlder = command === 'copy' && !BringOver.isUnderway(dir) && existsSync(dir) && readdirSync(dir).length > 0;
    const all = command === 'compare' || isOlder ? await copyBrain(engine, bin, dir, leaveOut, say, command, limitedAsPrivate) : await bringOver(new BringOver(engine, bin, dir, leaveOut, undefined, say, limitedAsPrivate, true));
    return report(all, json, out, A_COPY) ? 0 : 1;
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    if (json) out(JSON.stringify({ ok: false, about: A_COPY, error: e.toJSON() }));
    else { err(e.message); if (e.suggestion) err(e.suggestion); }
    return 1;
  } finally {
    await engine?.disconnect().catch(() => undefined);
  }
}

const bringOver = async (rounds: BringOver): Promise<Copied> => await rounds.open() ?? await rounds.end();

/** `again`: how many pages and facts were saved while the rest was copied, and so were sent a second time. */
export interface Copied { counted: Record<string, number>; seen: Survey; sent: Sent; found: Compared; again?: number }
const countsOf = ({ counted, sent, found }: Copied) => {
  const beside: Record<string, number> = { entries: sent.hidden_entries, takes: sent.hidden_takes, links: sent.hidden_links };
  return Object.entries(counted).map(([kind, there]) => ({ kind, postgres: there, copy: (found.here[kind] ?? 0) + (beside[kind] ?? 0) }));
};
export const isSame = (all: Copied) => all.found.private_marks.count === 0 && all.found.differences.count === 0 && countsOf(all).every(c => c.postgres === c.copy);
/** Copies the brain, or goes on with it, and compares both. All of it sees one moment of the brain. */
export async function copyBrain(engine: BrainEngine, bin: string, dir: string, leaveOut: readonly string[], say: (line: string) => void, command: 'copy' | 'compare' = 'copy', limitedAsPrivate = false): Promise<Copied> {
  return engine.transaction(tx => withEngineScope(tx, async () => {
    await atOneMoment(tx);
    const seen = await survey(tx, columnOf, leaveOut, limitedAsPrivate), begin = { from: seen.from, columns: seen.columns };
    if (command === 'copy') {
      await converse(bin, 'copy', dir, begin, first => {
        if (first.whole) { say('This copy is complete already.'); return null; }
        const after = Number(first.after ?? 0);
        if (after) say(`Going on after row ${after}.`);
        return readBrain(tx, seen, after, nothingSent());
      }, said => { if (said.saved_to) say(`Saved to row ${String(said.saved_to)}.`); });
      say('Everything is in. Comparing both brains, row by row.');
    }
    const sent = nothingSent();
    const { found } = await compareAll(bin, dir, begin, first => readBrain(tx, { ...seen, factsAfter: first.from ? numbersOf(first.from as Record<string, unknown>).factsAfter : seen.factsAfter }, 0, sent), sent, join(dir, 'compared'));
    return { counted: await countAgain(tx), seen, sent, found };
  }), { readOnly: true });
}

/** What the owner should know of the repositories that go on, and of pages and files that weren't the same. */
function aboutCheckouts(own: OwnCheckouts, files: Files): string[] {
  const some = (names: string[]) => names.slice(0, 20).map(x => `  ${x}`).concat(names.length > 20 ? [`  and ${names.length - 20} more: --json names them all.`] : []);
  const list = (what: string, names: string[]) => (names.length ? [what, ...some(names)] : []);
  return [
    ...own.checkouts.map(c => `${c.source} goes on in ${c.root}, on the branch ${c.branch}. ${c.push === 'usual' ? 'What is saved is committed there and pushed, as before.' : 'What is saved is committed there from now on. Nothing is pushed.'}`),
    ...(files.page_counts ? [`${files.page_counts} pages say something else than their file, and count. The first commit writes them to their files.`] : []),
    ...(files.file_counts ? [`${files.file_counts} files say something else than their page, and count. They are read when the new brain is opened.`] : []),
    ...list(`${own.neverInGit.length} pages aren't private and were never in Git. They stay out of it:`, own.neverInGit),
    ...list(`${own.stillInGit.length} pages are private or for the database alone, and Git has a file of each. It stays as it is, and what is saved of them from now on isn't committed:`, own.stillInGit),
    ...list(`${own.notPages.length} Markdown files are in Git and are no page of this brain. They stay as they are:`, own.notPages),
  ];
}

/** Says what was compared, and whether everything is there. */
export function report(all: Copied, json: boolean, out: (line: string) => void, about: string, more: Record<string, unknown> = {}): boolean {
  const { seen, sent, found, again } = all, counts = countsOf(all), ok = isSame(all);
  if (json) {
    out(JSON.stringify({ ok, about, ...more, ...(again === undefined ? {} : { sent_again: again }), private_marks: found.private_marks, differences: found.differences, counts, compared: found.compared, files: found.files, private: sent, hidden_only_here: found.hidden_only_here,
      ...(seen.own?.checkouts.length ? { checkouts: seen.own.checkouts, never_in_git: seen.own.neverInGit, still_in_git: seen.own.stillInGit, not_pages: seen.own.notPages, different: seen.own.different } : {}),
      left_out: seen.leftOut, not_needed: seen.notNeeded, settings_not_copied: seen.settings, search_settings: seen.searchSettings, notes: seen.notes }));
    return ok;
  }
  const rows = (d: Differences) => d.first.slice(0, 20).map(r => `    ${r.what} ${r.name}: ${typeof r.how === 'string' ? r.how : JSON.stringify(r.how)}`);
  if (again) out(`${again} pages and facts were saved while the rest was copied. They were sent again and compared, and count in the numbers of rows. The other numbers here are from before that.`);
  out(`Private marks: ${found.private_marks.count === 0 ? 'the same' : `${found.private_marks.count} differ`} (${sent.private_pages} pages, ${sent.private_versions} versions and ${sent.private_facts} facts are for the owner alone).`);
  rows(found.private_marks).forEach(r => out(r));
  out(`Contents: ${found.differences.count === 0 ? 'the same' : `${found.differences.count} rows differ`}.`);
  rows(found.differences).forEach(r => out(r));
  for (const c of counts) out(`  ${c.kind}: ${c.postgres} in Postgres, ${c.copy} in the copy${c.postgres === c.copy ? '' : '  <- differs'}`);
  const { files } = found;
  out(`Files: ${files.in_git} pages are in Git, ${files.kept_out} have a file that no commit has, because they're private or never were in Git, and ${files.deleted} are deleted in Postgres and have none.`);
  if (seen.own?.checkouts.length) aboutCheckouts(seen.own, files).forEach(l => out(l));
  if (found.here.versions) out(`${found.here.versions} older versions of pages are kept in the copy and not in Git, whose history begins with the copy.`);
  if (found.hidden_only_here.count) out(`${found.hidden_only_here.count} facts are open in Postgres and only for the owner in the copy.`);
  if (sent.hidden_pages || sent.hidden_facts) out(`${sent.hidden_pages} pages and ${sent.hidden_facts} facts that Postgres shows nobody, not even the owner, such as one made from something purged since: they are kept, and no search in the copy finds them.`);
  if (sent.hidden_entries || sent.hidden_takes) out(`${sent.hidden_entries} timeline entries and ${sent.hidden_takes} takes that Postgres shows only the owner or nobody, such as one from a private page or one that somebody holds, are kept beside their page for the owner.`);
  if (sent.hidden_links) out(`${sent.hidden_links} links that only a private or closed row of an open page states are kept beside that page for the owner.`);
  if (sent.hidden_passages) out(`${sent.hidden_passages} passages that search in Postgres shows only in part, only to the owner or to nobody: what it hides is kept beside the page for the owner, and no search in the copy finds it.`);
  if (sent.missing_version_texts) out(`${sent.missing_version_texts} older versions have no text in Postgres any more, so they have none here.`);
  if (sent.zero_embeddings) out(`${sent.zero_embeddings} embeddings are all zeros, which finds nothing, and were left out.`);
  for (const [what, there] of Object.entries(seen.notes)) if (there) out(`${there} ${what}.`);
  for (const l of seen.leftOut) out(`${l.late ? 'Left out, because it came in while the brain was copied, and the Rust engine has no place for it' : 'Left out, as you said'}: ${l.kind} (${l.rows} rows): ${l.what}.${l.late ? ' The old brain keeps it.' : ''}`);
  if (seen.notNeeded.length) out(`Not copied, because only Postgres needs them (logs, jobs and caches): ${seen.notNeeded.map(t => `${t.table} ${t.rows}`).join(', ')}.`);
  if (seen.settings.length) out(`Settings, not copied: ${seen.settings.join(', ')}.`);
  const search = Object.entries(seen.searchSettings);
  if (search.length && !('moved_to' in more)) {
    out('These settings are on here. On the rust-next brain, set them again:');
    for (const [key, value] of search) out(`  gbrain config set ${key} ${/^[\w.:/@-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`}`);
  }
  out(ok ? 'Everything is there.' : 'The copy is NOT the same as the Postgres brain.');
  if (files.none.length) {
    out(`${files.none.length} pages have no file. They can be found and read in the copy, and not changed:`);
    for (const { name, why } of files.none.slice(0, NAMED_WITHOUT_FILE)) out(`  ${name}: ${why}`);
    if (files.none.length > NAMED_WITHOUT_FILE) out(`  and ${files.none.length - NAMED_WITHOUT_FILE} more: --json names them all.`);
  }
  out(about);
  return ok;
}
