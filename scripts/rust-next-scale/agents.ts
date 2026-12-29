/**
 * What an agent sees: the same questions and saves through `gbrain serve`, whichever engine the brain has.
 * Usage: bun scripts/rust-next-scale/agents.ts <brain from brain.ts> <GBRAIN_HOME> <file for the results> [searches] [saves per second] [seconds]
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { askLike, Brain, Random, topicWord, type Made } from './brain.ts';
import { spread } from './engine.ts';
import { serveModel } from './model.ts';

const [pages, home, out, howMany = '300', rate = '10', time = '60'] = process.argv.slice(2);
if (!pages || !home || !out) { console.error('usage: bun scripts/rust-next-scale/agents.ts <brain> <GBRAIN_HOME> <results> [searches] [saves per second] [seconds]'); process.exit(2); }
const { pages: count, seed } = JSON.parse(readFileSync(join(pages, 'made.json'), 'utf8')) as { pages: number; seed: number };
const brain = new Brain(count, seed), model = serveModel();
const { engine } = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { engine: string };

const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, OPENAI_API_KEY: _c, ANTHROPIC_API_KEY: _d, VOYAGE_API_KEY: _e, GEMINI_API_KEY: _f, ...rest } = process.env;
const p = Bun.spawn(['bun', '--no-env-file', join(import.meta.dir, '../../src/cli.ts'), 'serve', ...(engine === 'rust-next' ? ['--save-to', 'team'] : ['--surface', 'full'])],
  { env: { ...rest, GBRAIN_HOME: resolve(home), LLAMA_SERVER_BASE_URL: `http://127.0.0.1:${model.port}/v1` }, stdin: 'pipe', stdout: 'pipe', stderr: Bun.file(`${out}.serve.log`) });
const waits = new Map<number, (r: any) => void>();
let last = 0;
(async () => {
  let text = '';
  const d = new TextDecoder();
  for await (const part of p.stdout) {
    text += d.decode(part, { stream: true });
    for (let at; (at = text.indexOf('\n')) >= 0; text = text.slice(at + 1)) { const r = JSON.parse(text.slice(0, at)); waits.get(r.id)?.(r); waits.delete(r.id); }
  }
})();
const ask = (method: string, params: object) => new Promise<any>(ok => { waits.set(++last, ok); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: last, method, params })}\n`); p.stdin.flush(); });
const call = async (name: string, args: object) => {
  const { result, error } = await ask('tools/call', { name, arguments: args });
  if (error || result.isError) return { refused: error?.message ?? result.content[0].text.slice(0, 300) };
  return JSON.parse(result.content[0].text);
};
await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'measure', version: '1' } });
p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

/** A page that anyone finds on either engine: Postgres shows an agent no `atom` without a mark. For a question by meaning its first sentence says the topic, so its first passage lies where the question does. */
function some(r: Random, kind: string): Made {
  for (;;) {
    const m = brain.make(r.below(count));
    if (!m.isPrivate && m.source !== 'alice' && !m.slug.startsWith('atoms/') && m.words.length > 0 && (kind !== 'meaning' || m.text.includes(` q${m.words[0]} ${topicWord(m.topic)}.`))) return m;
  }
}
const kinds = ['word', 'meaning', 'plain'] as const;
async function searches(n: number, at: number, seedOf: number) {
  const said: Record<string, object> = {};
  for (const kind of kinds) {
    const ms: number[] = [], missed: string[] = [];
    let first = 0, ten = 0;
    await Promise.all(Array.from({ length: at }, async (_, k) => {
      const r = new Random(seedOf * 1000 + k);
      for (let i = 0; i < n / at; i++) {
        const m = some(r, kind), body = m.text.slice(m.text.indexOf('\n\n') + 2).split(' ').slice(0, 7).filter(x => !x.startsWith('q')).join(' ');
        const query = kind === 'word' ? `q${m.words[0]}` : kind === 'meaning' ? askLike(m.words[0]!, m.topic) : body, began = performance.now();
        const rows = await call('query', { query, limit: 10 });
        ms.push(performance.now() - began);
        if (rows.refused) { if (missed.length < 3) missed.push(rows.refused); continue; }
        const place = (rows as any[]).findIndex(x => x.slug === m.slug && (x.source_id ?? m.source) === m.source);
        if (place === 0) first++;
        if (place >= 0) ten++; else if (missed.length < 3) missed.push(`${query} -> ${m.source}/${m.slug}`);
      }
    }));
    said[kind] = { ms: spread(ms), ...(kind === 'plain' ? {} : { right_first: first, right_in_ten: ten, missed }) };
  }
  return said;
}
async function saves(perSecond: number, seconds: number, from: number) {
  const ms: number[] = [], refused: string[] = [], began = performance.now(), all: Promise<void>[] = [];
  for (let n = 0; n < perSecond * seconds; n++) {
    const due = began + n * 1000 / perSecond;
    await Bun.sleep(Math.max(0, due - performance.now()));
    const m = brain.make(count + from + n), content = m.text.replace(/^visibility: private\n/m, '').replaceAll('| private |', '| world |');
    all.push(call('put_page', { slug: m.slug, content, source_id: engine === 'rust-next' ? 'team' : 'default', request_id: `a${from + n}` }).then(r => { ms.push(performance.now() - due); if (r.refused) refused.push(r.refused); }));
  }
  await Promise.all(all);
  return { per_second: perSecond, ms: spread(ms), refused: refused.length, why: refused.slice(0, 2) };
}
const say = (what: string, result: object) => { const line = JSON.stringify({ engine, pages: count, what, ...result }); console.log(line); appendFileSync(out, `${line}\n`); };
const from = Date.now() % 1e9;
if (Number(howMany) > 0) {
  await searches(20, 1, 9);
  say('one agent asks', await searches(Number(howMany), 1, 1));
  say('eight ask at once', await searches(Number(howMany), 8, 2));
}
if (Number(rate) > 0) {
  say('saves', await saves(Number(rate), Number(time), from));
  const [saved, asked] = await Promise.all([saves(Number(rate), Number(time), from + 100_000), searches(Number(howMany), 4, 3)]);
  say('saves while four ask', { ...saved, asked });
}
p.stdin.end();
await Promise.race([p.exited, Bun.sleep(10_000)]);
process.exit(0);
