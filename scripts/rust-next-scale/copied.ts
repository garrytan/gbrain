/**
 * The same made-up brain as one that was copied from another database, without that database: it gives `gbrain-engine copy` the lines that
 * `gbrain engine copy` would. Its links are rows of their own, up to any number.
 * Usage: bun scripts/rust-next-scale/copied.ts <new brain folder> <pages> <links a page> [with embeddings: yes or no] [share of private pages] [seed] [named: people have names]
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Brain, COPIES, DIMS, MEMBERS, OWNER, Random, SOURCES, vectorOf } from './brain.ts';
import { COLUMN, ENGINE, seconds } from './engine.ts';

const [dir, count, links, embeddings = 'yes', share = '0', seed = '1', named = ''] = process.argv.slice(2);
if (!dir || !(Number(count) > 0) || !(Number(links) >= 0)) { console.error('usage: bun scripts/rust-next-scale/copied.ts <new brain folder> <pages> <links a page> [yes or no] [share of private pages] [seed] [named]'); process.exit(2); }
const pages = Number(count), brain = new Brain(pages, Number(seed), 1, named === 'named'), r = new Random(Number(seed) + 17), began = performance.now();
const engine = spawn(ENGINE, ['copy', dir], { stdio: ['pipe', 'ignore', 'inherit'] }), ended = once(engine, 'exit');
let gone = false;
engine.once('exit', () => { gone = true; });
engine.stdin.on('error', () => {});
const say = async (lines: object[]) => { if (gone) throw new Error('the engine stopped'); if (!engine.stdin.write(lines.map(l => `${JSON.stringify(l)}\n`).join(''))) await Promise.race([once(engine.stdin, 'drain'), ended]); };
const numbers = (v: Float32Array) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeFloatBE(x, i * 4)); return b.toString('hex'); };
const chunksOf = (text: string) => text.match(/[^]{1,1200}(?=\s|$)|[^]+$/g) ?? [text];
let made = 0, passages = 0, facts = 0;
await say([{ begin: { from: { made: pages, seed }, columns: { [COLUMN]: DIMS } } }, { settings: { owner: OWNER } }, ...MEMBERS.map(id => ({ member: { id, email: `${id}@example.com` } })),
  ...SOURCES.map(id => ({ source: { id, ...COPIES[id] } }))]);
for (let i = 0; i < pages; i++) {
  const m = brain.make(i), isPrivate = m.isPrivate || r.next() < Number(share), file = isPrivate && !m.isPrivate ? m.text.replace('---\n', '---\nvisibility: private\n') : m.text;
  const body = m.text.slice(m.text.indexOf('\n---\n') + 5).trim(), chunks = chunksOf(body), rows = [];
  for (let n = Math.floor(Number(links) * 2 * r.next() + 0.5); n > 0; n--) {
    const to = Math.floor(r.next() ** 3 * pages), t = brain.place(to);
    rows.push([++made, { to: t.source === m.source ? to + 1 : 0, to_slug: t.slug, kind: 'mentions', context: body.slice(n * 40, n * 40 + 160), source: 'markdown', created_at: '2026-01-02T00:00:00Z', kept: { postgres: `{"id":${made}}` } }]);
  }
  passages += chunks.length;
  await say([{ page: { id: i + 1, open: !isPrivate, private: isPrivate, file,
    page: { source: m.source, slug: m.slug, kind: m.slug.split('/')[0], title: m.title, revision: `r${i}`, content_hash: `h${i}`, created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', frontmatter: JSON.stringify({ date: '2026-01-02', tags: ['area-1'], ...(m.aliases.length > 0 ? { aliases: m.aliases } : {}), ...(isPrivate ? { visibility: 'private' } : {}) }), kept: { postgres: `{"id":${i + 1}}` } },
    body: { truth: body, timeline: '' }, chunks: chunks.map(text => ({ text, source: 'compiled_truth', kept: { postgres: `{"id":${passages}}` } })),
    vectors: embeddings === 'yes' ? { [COLUMN]: chunks.map((text, n) => [n, numbers(vectorOf(text))]) } : {}, versions: [], links: rows, entries: [], takes: [] } }]);
}
for (let i = 0; i < pages; i += 10, facts++) {
  const on = named === 'named' ? Math.floor(r.next() ** 3 * pages) : i, m = brain.place(on);
  await say([{ fact: { id: pages + 1 + facts, open: true, fact: { source: m.source, page: on + 1, about: on + 1, subject: m.slug, on: m.slug, text: `It says q${i.toString(36)}xf.`, kind: 'fact', visibility: 'world', confidence: 1, kept: { postgres: '{}' } } } }]);
}
await say([{ end: {} }]);
engine.stdin.end();
const [code] = await ended;
if (code !== 0) process.exit(1);
console.log(JSON.stringify({ step: 'copy', pages, links: made, passages, facts, seconds: seconds(began) }));
