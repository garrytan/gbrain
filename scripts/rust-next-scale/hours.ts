/**
 * Several save and search for hours while the engine is killed, the disk gets full and somebody commits to the repositories by hand. Then every save
 * that was confirmed has to be there once, in Git unless it's private, also after the database was deleted, and nobody else may read a private one.
 * Usage: bun scripts/rust-next-scale/hours.ts <brain from brain.ts> <work folder of size.ts> <folder for the results, on another disk> [minutes] [saves per second]
 * The brain and the work folder have to be on one disk that nothing else needs: it fills it. Every tenth minute nobody saves, to compare the searches.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { askLike, Brain, MEMBERS, Random, run as git, topicWord, vectorOf } from './brain.ts';
import { COLUMN, Connection, embed, forgetFiles, prepare, seconds, spread, start, stop, stopWell, type Reply } from './engine.ts';
import { serveModel } from './model.ts';

const [pages, work, results, minutes = '180', rate = '10'] = process.argv.slice(2);
if (!pages || !work || !results) { console.error('usage: bun scripts/rust-next-scale/hours.ts <brain> <work folder> <results, on another disk> [minutes] [saves per second]'); process.exit(2); }
mkdirSync(results, { recursive: true });
const { pages: count, seed } = JSON.parse(readFileSync(join(pages, 'made.json'), 'utf8')) as { pages: number; seed: number };
const brain = new Brain(count, seed), { dir } = prepare(pages, work), repo = resolve(pages, 'team'), filler = join(work, 'filler');
const canFill = statSync(work).dev === statSync(repo).dev && statSync(results).dev !== statSync(work).dev;
const say = (what: string, result: object) => { const line = JSON.stringify({ what, pages: count, at: new Date().toISOString().slice(11, 19), ...result }); console.log(line); appendFileSync(join(results, 'hours.jsonl'), `${line}\n`); };
const run = `h${Date.now().toString(36)}`, began = performance.now(), until = began + Number(minutes) * 60_000, minute = () => (performance.now() - began) / 60_000;
/** Nobody saves in the tenth minute. */
const isQuiet = () => minute() % 10 >= 9;

let engine = await start(dir), isFull = false, isUp = true;
const downs: number[] = [];
let kills = 0, ended = 0, fulls = 0;
/** Ends it now and then without a warning, and starts it again whenever it has ended, as `gbrain` does. */
async function keepUp() {
  const r = new Random(17);
  for (let next = performance.now() + 60_000; performance.now() < until;) {
    await Bun.sleep(50);
    if (performance.now() > next) { kills++; next = performance.now() + 60_000 + r.below(180_000); await stop(engine, 'SIGKILL'); }
    if (engine.child.exitCode === null && engine.child.signalCode === null) continue;
    ended++; isUp = false;
    const off = performance.now();
    // A Git that was killed leaves its lock for a person to remove.
    for (const s of ['team', 'default']) rmSync(join(pages!, s, '.git/index.lock'), { force: true });
    for (;;) { try { engine = await start(dir); break; } catch (e) { if (!isFull) say('the engine did not start', { why: String(e).slice(-400) }); await Bun.sleep(500); } }
    isUp = true; downs.push(performance.now() - off);
  }
}
async function fillUp() {
  if (!canFill) return say('the disk is never filled', { why: 'the brain and its repositories have to be on a disk of their own' });
  for (let n = 0, next = began + 150_000; next < until - 60_000; n++, next += 600_000) {
    await Bun.sleep(Math.max(0, next - performance.now()));
    const free = Number(git('df', ['-B1', '--output=avail', work!]).trim().split('\n').at(-1)) - [0, 65_536, 400_000, 6_000_000][n % 4]!;
    isFull = true; fulls++;
    Bun.spawnSync(['fallocate', '-l', String(Math.max(4096, free)), filler]);
    await Bun.sleep(20_000);
    rmSync(filler, { force: true });
    isFull = false;
  }
}

interface Saved { id: string; who: string; slug: string; kind: string; mark: string }
const saved: Saved[] = [], refusals = new Map<string, number>(), waits: number[] = [], waitsUp: number[] = [];
let conflicts = 0, refused = 0, repeats = 0, wrongRepeats = 0;
const note = (r: Reply) => { const e = r.refused ?? r.error; if (e) { const why = `${e.code}${isFull ? ' while the disk is full' : ''}: ${String(e.message).replace(/[0-9a-z]*\d[0-9a-z]*/g, '#').slice(0, 160)}`; refusals.set(why, (refusals.get(why) ?? 0) + 1); } };
class Agent {
  private c: Connection | null = null;
  constructor(readonly who: string) {}
  /** `null` if the engine ended before it answered. */
  async ask(request: object): Promise<Reply | null> {
    try { this.c ??= await Connection.open(dir); return await this.c.ask(request); } catch { this.c?.close(); this.c = null; return null; }
  }
  do(name: string, params: object) { return this.ask({ op: 'do', caller: { member: this.who }, key: { name: `${this.who}-key`, source: 'team' }, name, params }); }
  /** With the same id until it's confirmed. */
  async save(name: string, params: object): Promise<Reply> {
    for (;;) {
      const said = await this.do(name, params);
      if (said?.answer) return said.answer;
      if (said) { note(said); if (['revision_conflict', 'revision_required', 'page_identity_changed'].includes(said.refused?.code)) return said; }
      await Bun.sleep(50);
    }
  }
}
async function saves(k: number) {
  const a = new Agent(MEMBERS[k % MEMBERS.length]!), r = new Random(1000 + k), every = 1000 * SAVERS / Number(rate);
  for (let n = 0, due = performance.now() + r.below(every); performance.now() < until; n++, due += every) {
    await Bun.sleep(Math.max(0, due - performance.now()));
    if (isQuiet()) { due = performance.now(); await Bun.sleep(200); n--; continue; }
    const id = `${run}-${k}-${n}`, mark = `mark${run}k${k}n${n}e`, first = brain.make(count + 1_000_000 * (k + 1) + n), source_id = 'team', x = r.next(), at = performance.now(), ups = ended;
    const body = first.text.slice(first.text.indexOf('\n---\n') + 5).replaceAll('| private |', '| world |');
    let slug = `${first.slug}-${run}`, kind = 'page', said: Reply;
    if (x < 0.45) said = await a.save('put_page', { slug, source_id, request_id: id, content: `${mark}\n\n${body}` });
    else if (x < 0.55 && a.who === 'olga') { kind = 'private'; said = await a.save('put_page', { slug, source_id, request_id: id, content: `---\nvisibility: private\n---\n${mark}\n\n${body}` }); }
    else if (x < 0.75) {
      kind = 'fact';
      const about = brain.make(r.below(count));
      said = await a.save('remember', { fact: `${mark} was seen`, provenance: 'chat', share: true, request_id: id, ...(about.source === 'team' && !about.isPrivate ? { entity: about.slug } : {}) });
      slug = said.slug ?? said.page ?? '';
    } else {
      // Everybody adds to one page, each to the newest text that he has read. A new one begins every five minutes.
      kind = 'edit'; slug = `shared/${run}-${Math.floor(minute() / 5)}`;
      for (let tries = 0; ; tries++) {
        const read = await a.do('get_page', { slug, source_id, include_content: true }), page = read?.answer;
        if (!read) { await Bun.sleep(50); continue; }
        const request_id = `${id}-${tries}`;
        said = page?.revision ? await a.save('edit_page', { slug, source_id, request_id, expected_revision: page.revision, edits: [{ old_text: '\nend\n', new_text: `\n${mark}\nend\n` }] })
          : await a.save('put_page', { slug, source_id, request_id, content: `# Shared\n\nstart\n\n${mark}\nend\n` });
        if (!said.refused) break;
        conflicts++;
        await Bun.sleep(5 + r.below(40));
      }
      if (said.request_id) { (ups === ended && !isFull ? waitsUp : waits).push(performance.now() - at); }
    }
    // The engine said that it saved nothing. An agent would ask again with another id.
    if (said.refused) { refused++; continue; }
    if (kind !== 'edit') (ups === ended && !isFull ? waitsUp : waits).push(performance.now() - at);
    const one: Saved = { id: said.request_id ?? id, who: a.who, slug, kind, mark };
    saved.push(one);
    appendFileSync(join(results!, 'confirmed.jsonl'), `${JSON.stringify(one)}\n`);
    if (kind === 'page' && r.next() < 0.1) { repeats++; const again = await a.save('put_page', { slug, source_id, request_id: id, content: `${mark}\n\n${body}` }); if (again.refused || again.revision !== said.revision) wrongRepeats++; }
  }
}

interface Search { at: number; ms: number; kind: string; quiet: boolean; up: boolean }
const searched: Search[] = [];
async function searches(k: number) {
  const a = new Agent(MEMBERS[k % MEMBERS.length]!), r = new Random(2000 + k);
  while (performance.now() < until) {
    const m = brain.make(r.below(count)), kind = (['word', 'meaning', 'plain'] as const)[r.below(3)]!;
    if (m.words.length === 0) continue;
    const text = kind === 'word' ? `q${m.words[0]}` : kind === 'meaning' ? askLike(m.words[0]!, m.topic) : `${m.title} ${topicWord(m.topic)}`, at = performance.now(), ups = ended, quiet = isQuiet(), wasFull = isFull;
    const request = { op: 'query', caller: { member: a.who }, ask: { text, ...(kind === 'word' ? { mode: 'keyword' } : { vector: Array.from(vectorOf(text)) }), column: COLUMN, limit: 10 } };
    let said = await a.ask(request);
    while (!said && performance.now() < until) { await Bun.sleep(20); said = await a.ask(request); }
    if (said?.error || said?.refused) note(said);
    searched.push({ at: (at - began) / 60_000, ms: performance.now() - at, kind, quiet, up: ups === ended && isUp && !wasFull && !isFull });
    await Bun.sleep(100);
  }
}

/** Somebody works in the repository with an editor and Git. */
const byHand: { path: string; mark: string }[] = [];
let overwritten = 0;
async function person() {
  const r = new Random(31);
  for (let n = 0; performance.now() < until; n++) {
    await Bun.sleep(5000 + r.below(20_000));
    if (isFull) continue;
    const mark = `hand${run}n${n}e`, x = r.next(), last = saved.filter(s => s.kind === 'page').at(-1 - r.below(3));
    const path = x < 0.5 || !last ? `by-hand/${run}-${n}.md` : `${last.slug}.md`, file = join(repo, path);
    try {
      mkdirSync(dirname(file), { recursive: true });
      const old = existsSync(file) ? readFileSync(file, 'utf8') : `# By hand\n\n`;
      // Below the text that is there, or in place of its first line, which the agent wrote.
      if (x > 0.85 && last) { writeFileSync(file, `${old.split('\n').slice(1).join('\n')}\n${mark}\n`); overwritten++; saved.find(s => s.id === last.id)!.kind = 'overwritten'; } else writeFileSync(file, `${old}\n${mark}\n`);
      git('git', ['add', path], repo);
      git('git', ['-c', 'user.name=person', '-c', 'user.email=person@example.com', 'commit', '-q', '-m', `by hand ${n}`, '--', path], repo);
      byHand.push({ path, mark });
    } catch { /* The engine's Git had the lock, or the engine was killed with it. The file is there, and the next commit of it takes it along. */ }
  }
}
const embedded: number[] = [];
let embedFailed = 0;
async function embeds() {
  const model = serveModel();
  while (performance.now() < until) {
    await Bun.sleep(30_000);
    try { const done = await embed(work!, `http://127.0.0.1:${model.port}/v1`); embedded.push(done.embedded ?? 0); } catch { embedFailed++; }
  }
  model.stop(true);
}

const SAVERS = 8;
const everyone = [keepUp(), fillUp(), person(), embeds(), ...Array.from({ length: SAVERS }, (_, k) => saves(k)), ...Array.from({ length: 4 }, (_, k) => searches(k))];
const telling = setInterval(() => say('so far', { minute: Math.round(minute()), saved: saved.length, searched: searched.length, kills, ended, fulls, by_hand: byHand.length }), 300_000);
await Promise.all(everyone);
clearInterval(telling);

const part = (of: Search[]) => Object.fromEntries(['word', 'meaning', 'plain'].map(kind => [kind, spread(of.filter(s => s.kind === kind).map(s => s.ms))]));
say('searches while people save', part(searched.filter(s => s.up && !s.quiet)));
say('searches while nobody saves', part(searched.filter(s => s.up && s.quiet)));
say('searches during a start or a full disk', part(searched.filter(s => !s.up)));
say('saves', { confirmed: saved.length, ms: spread(waitsUp), ms_during_a_start_or_a_full_disk: spread(waits), newer_revision_first: conflicts, refused_and_not_saved: refused, asked_again: repeats, answered_otherwise: wrongRepeats, refusals: Object.fromEntries(refusals) });
say('the engine', { kills, ended, back_after_ms: spread(downs), disk_full: fulls, by_hand: byHand.length, embedded: embedded.reduce((a, b) => a + b, 0), embed_runs: embedded.length, embed_failed: embedFailed });

/** What is wrong, with some examples. */
async function check(when: string) {
  const a = new Agent('olga'), other = new Agent('bob'), bad = new Map<string, string[]>(), states = new Map<string, number>(), since = performance.now();
  const wrong = (what: string, s: string) => { const all = bad.get(what) ?? []; all.push(s); bad.set(what, all); };
  const own = new Map(MEMBERS.map(m => [m, new Agent(m)]));
  // Git gets the last ones within seconds.
  let waiting: Saved[] = saved, drained = 0;
  while (waiting.length > 0 && seconds(since) < 900) {
    const still: Saved[] = [];
    for (const s of waiting) {
      const said = await own.get(s.who)!.do('get_write_request', { request_id: s.id }), state = said?.answer?.persistence?.git_state ?? said?.refused?.code ?? 'no answer';
      if (state === 'queued') still.push(s); else states.set(state, (states.get(state) ?? 0) + 1);
    }
    waiting = still;
    if (waiting.length > 0) { drained = seconds(since); await Bun.sleep(1000); }
  }
  waiting.forEach(s => wrong('never in Git', s.id));
  const text = new Map<string, string>();
  const inGit = (path: string) => { let t = text.get(path); if (t === undefined) { const p = Bun.spawnSync(['git', 'show', `main:${path}`], { cwd: repo, maxBuffer: 1 << 28 }); text.set(path, t = p.exitCode === 0 ? p.stdout.toString() : ''); } return t; };
  const times = (t: string, mark: string) => t.split(mark).length - 1, held = JSON.stringify((await a.do('list_write_conflicts', {}))?.answer ?? {});
  for (const s of saved) {
    if (s.kind === 'overwritten') continue;
    const page = (await a.do('get_page', { slug: s.slug, source_id: 'team', include_content: true }))?.answer, there = times(page?.content ?? '', s.mark), git_ = times(inGit(`${s.slug}.md`), s.mark);
    if (there !== 1 && !held.includes(s.mark)) wrong(`${s.kind} read ${there} times`, `${s.id} ${s.slug}`);
    if (s.kind === 'private') {
      if (git_ > 0) wrong('private and in Git', s.id);
      const his = await other.do('get_page', { slug: s.slug, source_id: 'team', include_content: true }), found = await other.ask({ op: 'query', caller: { member: 'bob' }, ask: { text: s.mark, mode: 'keyword', limit: 5 } });
      if (JSON.stringify([his, found?.answer?.results]).includes(s.mark)) wrong('private and bob reads it', s.id);
    } else if (git_ !== 1 && !held.includes(s.mark)) wrong(`${s.kind} in Git ${git_} times`, `${s.id} ${s.slug}`);
  }
  for (const h of byHand) if (times(inGit(h.path), h.mark) !== 1) wrong('by hand and not in Git once', h.path);
  const ids = git('git', ['log', '--format=%(trailers:key=Gbrain-Save,valueonly)', 'made..main'], repo).split('\n').map(l => l.split(' ')[0]!).filter(Boolean), twice = ids.filter((x, i, all) => all.indexOf(x) !== i);
  twice.forEach(x => wrong('in Git twice', x));
  if (Bun.spawnSync(['git', 'log', '--format=%h', `-Svisibility: private`, 'made..main'], { cwd: repo }).stdout.toString().trim()) wrong('a private page in the history', 'team');
  say(`check ${when}`, { confirmed: saved.length, overwritten_by_hand: overwritten, states: Object.fromEntries(states), last_in_git_after_seconds: drained, wrong: Object.fromEntries([...bad].map(([k, v]) => [k, { n: v.length, some: v.slice(0, 3) }])) });
  return bad.size === 0;
}
let ok = await check('at the end');
await stop(engine, 'SIGKILL');
rmSync(join(dir, 'records.redb'));
forgetFiles();
engine = await start(dir);
say('made again from Git', { seconds: engine.seconds });
ok = await check('after the database was deleted') && ok;
const fsck = Bun.spawnSync(['git', 'fsck', '--connectivity-only'], { cwd: repo });
say('done', { ok: ok && fsck.exitCode === 0, git: fsck.exitCode, seconds: seconds(began) });
await stopWell(dir, engine);
process.exit(ok ? 0 : 1);
