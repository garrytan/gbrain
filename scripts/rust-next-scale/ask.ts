/**
 * Asks a brain that `copied.ts` made with `named` many different questions, says how long each kind takes and which were slow, and writes the answers
 * down, so that two engines can be compared.
 * Usage: bun scripts/rust-next-scale/ask.ts <brain folder> <pages> <answers.jsonl> [--count 330] [--at-once 1] [--saves] [--pause 200] [--cold] [--rerank] [--running] [--seed 1] [--rounds 1] [--kind long]
 * Then: bun scripts/rust-next-scale/ask.ts --compare <answers.jsonl> <answers.jsonl>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { askLike, Brain, MEMBERS, OWNER, Random, vectorOf } from './brain.ts';
import { COLUMN, Connection, forgetFiles, spread, start, stopWell, type Reply } from './engine.ts';

type Question = { kind: string; member: string; ask: Record<string, unknown> };
const args = process.argv.slice(2), has = (n: string) => args.includes(`--${n}`), number = (n: string, other: number) => has(n) ? Number(args[args.indexOf(`--${n}`) + 1]) : other;

/** As people ask: about somebody, a company, a decision, for a list, in a few loose words, with very common ones, with a whole paragraph, or with a title alone. */
export function questions(brain: Brain, count: number, seed: number): Question[] {
  const r = new Random(seed + 40), one = (kinds: string[]) => { for (;;) { const i = Math.floor(r.next() ** 2 * brain.pages); if (kinds.includes(brain.place(i).kind)) return brain.make(i); } };
  const said = (n: number) => { const words = one(['note', 'email', 'meeting']).text.split('---\n').at(-1)!.split(/\s+/).filter(w => /^[A-Za-z]{2,}$/.test(w)); return words.slice(-n - 5, -5).join(' ').toLowerCase(); };
  const common = ['dice', 'foce', 'guce', 'jece', 'hace', 'rice', 'nace', 'lodi'], from = () => common[r.below(common.length)]!;
  const kinds: Record<string, () => Record<string, unknown>> = {
    person: () => ({ text: `Who is ${one(['person']).title} and what did we last talk about?` }),
    'first name': () => ({ text: `What did ${one(['person']).title.split(' ')[0]} say about ${said(2)}?` }),
    company: () => ({ text: `What does ${one(['company']).title} do now, and who works there?` }),
    decision: () => ({ text: `Why did we decide on ${said(3)} at the board meeting with ${one(['person']).title}?` }),
    list: () => ({ text: said(2), kinds: ['meeting'], since: '2026-01-01', limit: 20 }),
    'all of a type': () => ({ text: '', kinds: [['meeting', 'note', 'company'][r.below(3)]!], limit: 50 }),
    loose: () => ({ text: `that thing about ${said(2)} or maybe it was ${said(3)}, ${from()} and ${from()}` }),
    common: () => ({ text: [from(), from(), from(), from()].join(' ') }),
    long: () => ({ text: Array.from({ length: 6 }, () => `${one(['person']).title} said ${said(20)}.`).join(' ') }),
    title: () => ({ text: ['Weekly sync', 'Re: introduction', 'Notes', 'Your receipt', 'Newsletter', 'Board meeting', 'Ideas'][r.below(7)]! }),
    'in a meeting': () => ({ text: `What came out of the weekly sync, the ${from()} review and the notes on planning?` }),
    meaning: () => { const m = one(['note', 'atom']); return { text: `${from()} ${askLike(m.words[0]!, m.topic)}` }; },
    'deep in the list': () => ({ text: `${from()} ${said(1)}`, limit: 20, offset: 40 }),
    'other name': () => { for (;;) { const m = one(['company', 'person']); if (m.aliases.length > 0) return { text: m.aliases[r.below(m.aliases.length)]! }; } },
    // Very many pages link to it.
    'known title': () => ({ text: brain.make(r.below(40)).title }),
    'first name alone': () => ({ text: one(['person']).title.split(' ')[0] }),
  };
  const names = Object.keys(kinds);
  return Array.from({ length: count }, (_, n) => {
    const kind = names[n % names.length]!, ask = kinds[kind]!(), text = String(ask.text);
    return { kind, member: n % 3 === 0 ? OWNER : MEMBERS[1 + r.below(MEMBERS.length - 1)]!, ask: { limit: 10, column: COLUMN, ...ask, ...(text ? { vector: [...vectorOf(text)] } : {}) } };
  });
}

/** As `gbrain serve` asks with a reranker: once for the passages, and again with the order that the model gave them, here one that means nothing. */
async function answered(c: Connection, q: Question, rerank: boolean): Promise<{ ms: number; asks: number[]; reply: Reply }> {
  const began = performance.now(), say = (ask: object) => c.must({ op: 'query', caller: { member: q.member }, ask });
  if (!rerank || !q.ask.text) { const reply = await say(q.ask), ms = performance.now() - began; return { ms, asks: [ms], reply }; }
  const first = await say({ ...q.ask, rerank: { first: 30 } }), then = performance.now(), passages: { id: string }[] = first.answer.passages ?? [];
  if (passages.length < 2) return { ms: then - began, asks: [then - began], reply: first };
  const key = (id: string) => createHash('sha256').update(id).digest('hex'), order = passages.map(p => p.id).sort((a, b) => key(a) < key(b) ? -1 : 1);
  const reply = await say({ ...q.ask, rerank: { first: 30, order } }), ms = performance.now() - began;
  return { ms, asks: [then - began, performance.now() - then], reply };
}

function compare(a: string, b: string) {
  const [x, y] = [a, b].map(f => readFileSync(f, 'utf8').trim().split('\n'));
  const other = x!.map((l, n) => (l === y![n] ? -1 : n)).filter(n => n >= 0);
  console.log(JSON.stringify({ step: 'compare', answers: [x!.length, y!.length], different: other.length, first: other.slice(0, 5).map(n => [n, JSON.parse(x![n]!).kind]) }));
  process.exit(other.length > 0 || x!.length !== y!.length ? 1 : 0);
}

if (import.meta.main) {
  if (has('compare')) compare(args[1]!, args[2]!);
  const [dir, pages, file] = args;
  if (!dir || !(Number(pages) > 0) || !file) { console.error('usage: bun scripts/rust-next-scale/ask.ts <brain folder> <pages> <answers.jsonl> [--count n] [--at-once n] [--saves] [--pause 200] [--cold] [--rerank] [--running] [--seed n] [--rounds n] [--kind name]'); process.exit(2); }
  const brain = new Brain(Number(pages), 1, 1, true), all = questions(brain, number('count', 330), number('seed', 1)).filter(q => !has('kind') || q.kind === args[args.indexOf('--kind') + 1]), atOnce = number('at-once', 1);
  const cold = has('cold') && !has('running') ? forgetFiles() : false, engine = has('running') ? null : await start(dir);
  const run = `said-${Date.now().toString(36)}`;
  let saving = has('saves'), saved = 0;
  const saves = (async () => {
    if (!saving) return;
    const c = await Connection.open(dir);
    for (; saving; saved++) {
      const r = await c.do('bob', 'team', 'put_page', { request_id: `${run}-${saved}`, slug: `notes/${run}-${saved}`, content: `---\ntitle: Notes\ntype: note\n---\n# Notes\n\nSaved while others ask, ${saved}.\n` });
      if (r.error || r.refused) throw new Error(JSON.stringify(r).slice(0, 400));
      await Bun.sleep(number('pause', 200));
    }
    c.close();
  })();
  for (let round = 0; round < number('rounds', 1); round++) {
    const out: { ms: number; asks: number[]; reply: Reply }[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: atOnce }, async () => { const c = await Connection.open(dir); while (next < all.length) { const n = next++; out[n] = await answered(c, all[n]!, has('rerank')); } c.close(); }));
    writeFileSync(file, all.map((q, n) => `${JSON.stringify({ kind: q.kind, member: q.member, text: q.ask.text, answer: out[n]!.reply.answer })}\n`).join(''));
    const of = (some: number[]) => spread(some.map(n => out[n]!.ms)), every = all.map((_, n) => n), kinds = [...new Set(all.map(q => q.kind))];
    console.log(JSON.stringify({ step: 'ask', round, at_once: atOnce, cold, saved, opened_s: engine?.seconds, ...of(every), kinds: Object.fromEntries(kinds.map(k => { const s = of(every.filter(n => all[n]!.kind === k)); return [k, [s.p50, s.max]]; })) }));
    for (const n of every.sort((a, b) => out[b]!.ms - out[a]!.ms).slice(0, number('slow', 6))) console.log(JSON.stringify({ n, ms: Math.round(out[n]!.ms), asks: out[n]!.asks.map(Math.round), kind: all[n]!.kind, member: all[n]!.member, text: String(all[n]!.ask.text).slice(0, 90), took: out[n]!.reply.took_us, degraded: out[n]!.reply.answer.degraded }));
  }
  saving = false;
  await saves;
  if (engine) await stopWell(dir, engine);
  process.exit(0);
}
