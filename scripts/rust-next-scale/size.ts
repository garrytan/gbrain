/**
 * How the engine does with a brain of some size: making it from Git, starting, embedding, searching, saving, and making it again from Git or from a backup.
 * Usage: bun scripts/rust-next-scale/size.ts <brain from brain.ts> <work folder> [steps, such as create,embed,start,search,save,rebuild,backup]
 * Each step writes one line of JSON to its output and to <work folder>/results.jsonl.
 */
import { appendFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { asMade, askLike, Brain, OWNER, Random, vectorOf, type Made } from './brain.ts';
import { COLUMN, Connection, embed, forgetFiles, mb, prepare, run, seconds, sizeOf, spread, start, stopWell, watch } from './engine.ts';
import { serveModel } from './model.ts';

const [pages, work, wanted = 'create,embed,start,search,save,rebuild'] = process.argv.slice(2);
if (!pages || !work) { console.error('usage: bun scripts/rust-next-scale/size.ts <brain> <work folder> [steps]'); process.exit(2); }
const { pages: count, seed, links } = JSON.parse(readFileSync(join(pages, 'made.json'), 'utf8')) as { pages: number; seed: number; links?: number };
const brain = new Brain(count, seed, links), { dir, sources } = prepare(pages, work);
const say = (step: string, result: object) => { const line = JSON.stringify({ step, pages: count, ...result }); console.log(line); appendFileSync(join(work, 'results.jsonl'), `${line}\n`); };
const files = () => Object.fromEntries(readdirSync(dir).map(f => [f, mb(sizeOf(join(dir, f)))]).filter(([, n]) => (n as number) > 0));

/** Pages that olga may read: all but alice's. */
function* some(count_: number, random: Random): Generator<Made> {
  for (let n = 0; n < count_;) { const m = brain.make(random.below(count)); if (m.source === 'alice' || m.words.length === 0) continue; n++; yield m; }
}
interface Kind { found: number; ms: number[]; missed: string[] }
async function searches(c: Connection, kind: 'word' | 'meaning' | 'plain', made: Made, r: Random, into: Kind) {
  const n = r.below(made.words.length), w = kind === 'meaning' ? made.words[0]! : made.words[n]!;
  const text = kind === 'word' ? `q${w}` : kind === 'meaning' ? askLike(w, made.topic) : made.text.slice(made.text.indexOf('\n\n') + 2).split(' ').slice(0, 7).filter(x => !x.startsWith('q')).join(' ');
  const began = performance.now();
  const reply = await c.must({ op: 'query', caller: { member: OWNER }, ask: { text, ...(kind === 'word' ? { mode: 'keyword' } : { vector: Array.from(vectorOf(text)) }), column: COLUMN, limit: 10 } });
  into.ms.push(performance.now() - began);
  const first = reply.answer.results[0]?.citation;
  if (kind === 'plain' || (first?.source === made.source && first.slug === made.slug)) into.found++;
  else if (into.missed.length < 3) into.missed.push(`${text} -> ${made.source}/${made.slug}, got ${first?.source}/${first?.slug}`);
}
async function searchAll(at: number, each: number, seedOf: number) {
  const out: Record<string, object> = {};
  for (const kind of ['word', 'meaning', 'plain'] as const) {
    const into: Kind = { found: 0, ms: [], missed: [] }, began = performance.now();
    await Promise.all(Array.from({ length: at }, async (_, k) => {
      const c = await Connection.open(dir), r = new Random(seedOf * 100 + k);
      for (const m of some(Math.ceil(each / at), r)) await searches(c, kind, m, r, into);
      c.close();
    }));
    out[kind] = { ms: spread(into.ms), per_second: Math.round(into.ms.length / ((performance.now() - began) / 1000)), ...(kind === 'plain' ? {} : { right_first: into.found, missed: into.missed }) };
  }
  return out;
}

/** New pages and edits at an even pace, whether or not the last one has been answered. */
async function saves(perSecond: number, forSeconds: number, from: number) {
  const ms: number[] = [], refused: string[] = [], free: Connection[] = [], ids: string[] = [];
  const began = performance.now();
  const one = async (n: number) => {
    const c = free.pop() ?? await Connection.open(dir), due = began + n * 1000 / perSecond, m = brain.make(count + from + n), id = `s${from + n}`;
    const text = m.text.replace(/^visibility: private\n/m, '').replaceAll('| private |', '| world |');
    const r = await c.do('bob', 'team', 'put_page', { slug: m.slug, content: text, request_id: id });
    ms.push(performance.now() - due);
    if (r.refused || r.error) refused.push(JSON.stringify(r.refused ?? r.error).slice(0, 200)); else ids.push(id);
    free.push(c);
  };
  const all: Promise<void>[] = [];
  for (let n = 0; n < perSecond * forSeconds; n++) {
    await Bun.sleep(Math.max(0, began + n * 1000 / perSecond - performance.now()));
    all.push(one(n));
  }
  await Promise.all(all);
  const last = performance.now(), c = free[0]!;
  let state = '';
  while (seconds(last) < 1800) {
    state = (await c.do('bob', 'team', 'get_write_request', { request_id: ids.at(-1) })).answer?.persistence?.git_state;
    if (state !== 'queued') break;
    await Bun.sleep(100);
  }
  free.forEach(f => f.close());
  return { ms: spread(ms), refused: refused.length, why: refused.slice(0, 3), last_in_git_after_seconds: seconds(last), git_state: state };
}

for (const step of wanted.split(',')) {
  if (step === 'create' || step === 'rebuild') {
    if (step === 'rebuild') rmSync(join(dir, 'records.redb'));
    if (step === 'create') { rmSync(dir, { recursive: true, force: true }); asMade(pages); }
    const cold = forgetFiles();
    if (step === 'create') {
      const made = await run(['create', dir, '--columns', JSON.stringify({ [COLUMN]: 1024 }), '--sources', sources]);
      if (made.code !== 0) throw new Error(made.err);
      const e = await start(dir);
      const set = await run(['load', dir, '--changes', join(work, 'settings.jsonl'), '--vectors', join(work, 'none.jsonl')]);
      if (set.code !== 0) throw new Error(set.err);
      const c = await Connection.open(dir), { status } = await c.must({ op: 'status' });
      c.close();
      say(step, { cold, seconds: made.seconds, own_mb: made.own_mb, with_files_mb: made.with_files_mb, pages_indexed: status.pages_indexed, passages: status.chunks_indexed, files_mb: files() });
      await stopWell(dir, e);
    } else {
      const e = await start(dir), m = watch(e.pid), c = await Connection.open(dir), { status } = await c.must({ op: 'status' });
      c.close(); m.end();
      say(step, { cold, seconds: e.seconds, ...m.most(), pages_indexed: status.pages_indexed, passages: status.chunks_indexed, vectors: status.columns, files_mb: files() });
      await stopWell(dir, e);
    }
    continue;
  }
  if (step === 'start') {
    for (const cold of [false, true]) {
      if (cold && !forgetFiles()) continue;
      const e = await start(dir), m = watch(e.pid), c = await Connection.open(dir), r = new Random(5), began = performance.now(), into: Kind = { found: 0, ms: [], missed: [] };
      await searches(c, 'meaning', some(1, r).next().value!, r, into);
      c.close(); m.end();
      say(step, { cold, seconds: e.seconds, first_search_seconds: seconds(began), ...m.most(), stop_seconds: await stopWell(dir, e) });
    }
    continue;
  }
  const e = await start(dir), m = watch(e.pid);
  if (step === 'embed') {
    const model = serveModel();
    const done = await embed(work, `http://127.0.0.1:${model.port}/v1`);
    model.stop(true);
    say(step, { seconds: done.seconds, state: done.state, why: done.why, embedded: done.embedded, refused: done.refused.length, per_second: Math.round(done.embedded / done.seconds), ...m.most(), files_mb: files() });
  } else if (step === 'search') {
    say(step, { at_once: 1, ...await searchAll(1, 300, 1), ...m.most() });
    say(step, { at_once: 8, ...await searchAll(8, 800, 2), ...m.most() });
  } else if (step === 'save') {
    const from = Date.now() % 1e9;
    say(step, { per_second: 20, ...await saves(20, 60, from), ...m.most() });
    const [saved, searched] = await Promise.all([saves(20, 60, from + 5000), searchAll(4, 800, 3)]);
    say(step, { per_second: 20, with_4_searching: true, ...saved, searched, ...m.most() });
  } else if (step === 'backup') {
    const to = join(work, 'kept'), again = join(work, 'again'), day = Math.ceil(count / 500);
    rmSync(to, { recursive: true, force: true }); rmSync(again, { recursive: true, force: true });
    const alone = { saves: (await saves(5, 60, Date.now() % 1e9)).ms, searches: await searchAll(1, 200, 4) };
    say(step, { alone });
    for (const what of ['first', 'nothing_new', 'a_day', 'busy']) {
      if (what === 'a_day') await saves(50, day / 50, Date.now() % 1e9);
      const before = sizeOf(dir), kept = sizeOf(to), began = performance.now();
      let most = 0, done = false;
      const look = setInterval(() => { most = Math.max(most, sizeOf(dir)); }, 2000);
      const made = run(['backup', dir, '--to', to]).finally(() => { done = true; });
      const slow: object[] = [];
      if (what === 'first' || what === 'busy') while (!done) { const [s, q] = await Promise.all([saves(what === 'busy' ? 20 : 5, 20, Date.now() % 1e9), searchAll(1, 100, 6)]); slow.push({ saves: s.ms, refused: s.refused, why: s.why, searches: q }); }
      const { code, out, err, seconds: took } = await made;
      clearInterval(look);
      if (code !== 0) throw new Error(err);
      say(step, { what, seconds: took, ...JSON.parse(out).backup, kept_mb: mb(sizeOf(to)), kept_grew_mb: mb(sizeOf(to) - kept), brain_grew_mb: mb(Math.max(most, sizeOf(dir)) - before), meanwhile: slow, with_meanwhile_seconds: seconds(began), ...m.most() });
    }
    m.end();
    await stopWell(dir, e);
    const cold = forgetFiles(), back = await run(['restore', again, '--from', to]);
    if (back.code !== 0) throw new Error(back.err);
    say(step, { what: 'restore', cold, seconds: back.seconds, own_mb: back.own_mb, with_files_mb: back.with_files_mb, again_mb: mb(sizeOf(again)), ...JSON.parse(back.out).status, sources: undefined });
    const second = await start(again);
    say(step, { what: 'start_of_the_restored', seconds: second.seconds, stop_seconds: await stopWell(again, second) });
    continue;
  } else throw new Error(`no step ${step}`);
  m.end();
  await stopWell(dir, e);
}
