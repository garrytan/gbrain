/**
 * The machine is lost: the brain is made again from clones of its repositories and the one file of `gbrain-engine backup`, and nothing else.
 * Usage: bun scripts/rust-next-scale/restore.ts <brain from brain.ts> <work folder of size.ts> <new folder>
 */
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Brain, DIMS, Random, run as git, SOURCES } from './brain.ts';
import { COLUMN, Connection, forgetFiles, prepare, run, seconds, start, stop, stopWell, type Reply } from './engine.ts';

const [pages, work, fresh] = process.argv.slice(2);
if (!pages || !work || !fresh) { console.error('usage: bun scripts/rust-next-scale/restore.ts <brain> <work folder> <new folder>'); process.exit(2); }
const { pages: count, seed } = JSON.parse(readFileSync(join(pages, 'made.json'), 'utf8')) as { pages: number; seed: number };
const brain = new Brain(count, seed), { dir } = prepare(pages, work), away = resolve(fresh), id = `r${Date.now().toString(36)}`;
const say = (step: string, result: object) => { const line = JSON.stringify({ step, pages: count, ...result }); console.log(line); appendFileSync(join(work, 'results.jsonl'), `${line}\n`); };
mkdirSync(away, { recursive: true });

const engine = await start(dir), c = await Connection.open(dir);
const save = async (who: string, name: string, params: object): Promise<Reply> => { const r = await c.do(who, 'team', name, params); if (!r.answer) throw new Error(JSON.stringify(r).slice(0, 500)); return r.answer; };
const own: { slug: string; mark: string; isPrivate: boolean }[] = [];
for (let n = 0; n < 200; n++) {
  const mark = `mark${id}n${n}e`, isPrivate = n % 2 === 0, slug = `restore/${id}-${n}`;
  await save('olga', 'put_page', { slug, source_id: 'team', request_id: `${id}-${n}`, content: `${isPrivate ? '---\nvisibility: private\n---\n' : ''}${mark}\n\n${brain.make(count + n).text.replace(/^---[^]*?\n---\n/, '').replaceAll('| private |', '| world |')}` });
  own.push({ slug, mark, isPrivate });
}
// One that Git has with its open text, and one that is gone for good.
const open = own[1]!, gone = own[3]!;
const state = async (n: number) => (await save('olga', 'get_write_request', { request_id: `${id}-${n}` })).persistence.git_state;
while (await state(199) === 'queued') await Bun.sleep(100);
await save('olga', 'put_page', { slug: open.slug, source_id: 'team', request_id: `${id}-hide`, force: true, content: `---\nvisibility: private\n---\n${open.mark}\n` });
open.isPrivate = true;
await c.must({ op: 'do', caller: { local: true }, key: { program: 'gbrain' }, name: 'delete_page', params: { slug: gone.slug, source_id: 'team', force: true, purge: true, request_id: `${id}-purge` } });
const began = performance.now(), made = await run(['backup', dir, '--to', join(away, 'backup')]);
if (made.code !== 0) throw new Error(made.err);
say('backup', { seconds: made.seconds, mb: Math.round(statSync(join(away, 'backup')).size / 1e4) / 100 });
await Bun.sleep(5000);

const before = (await c.must({ op: 'status' })).status;
/** What two people read of the pages that were there and of the new ones, and what they find. */
async function seen(at: Connection) {
  const out: string[] = [], some = new Random(43);
  for (const who of ['olga', 'bob']) {
    for (let n = 0; n < 500; n++) {
      const m = brain.make(some.below(count)), said = await at.do(who, 'team', 'get_page', { slug: m.slug, source_id: m.source, include_content: true });
      out.push(`${who} ${m.source}/${m.slug} ${Bun.hash(said.answer?.content ?? said.refused?.code ?? '')}`);
    }
    for (const o of own) {
      const said = await at.do(who, 'team', 'get_page', { slug: o.slug, source_id: 'team', include_content: true }), found = await at.must({ op: 'query', caller: { member: who }, ask: { text: o.mark, mode: 'keyword', limit: 3 } });
      const reads = (said.answer?.content ?? '').includes(o.mark), finds = found.answer.results.some((x: Reply) => x.citation.slug === o.slug);
      out.push(`${who} ${o.slug} ${reads} ${finds}`);
      const may = o !== gone && (who === 'olga' || !o.isPrivate);
      if (reads !== may || finds !== may) throw new Error(`${who} ${o.slug}: reads ${reads}, finds ${finds}, and may ${may}`);
    }
  }
  return out;
}
const was = await seen(c);
c.close();
await stop(engine, 'SIGKILL');

const cloning = performance.now();
for (const s of SOURCES) git('git', ['clone', '-q', '--no-local', resolve(pages, s), join(away, s)]);
say('clone', { seconds: seconds(cloning) });
writeFileSync(join(away, 'sources.json'), JSON.stringify(SOURCES.map(source => ({ source, root: join(away, source), branch: 'main' }))));
/** `with_search`: the folder with the embeddings was kept too. */
for (const withSearch of [false, true]) {
  const to = join(away, 'b');
  rmSync(to, { recursive: true, force: true });
  if (withSearch) cpSync(join(dir, 'search'), join(to, 'search'), { recursive: true });
  const cold = forgetFiles(), back = await run(['restore', to, '--from', join(away, 'backup'), '--columns', JSON.stringify({ [COLUMN]: DIMS }), '--sources', join(away, 'sources.json')]);
  if (back.code !== 0) throw new Error(back.err);
  const e = await start(to), now = await Connection.open(to), { status } = await now.must({ op: 'status' }), { left } = await now.must({ op: 'left', column: COLUMN }), is = await seen(now);
  const other = is.filter((x, i) => x !== was[i]);
  say('restore', { with_search: withSearch, cold, seconds: back.seconds, own_mb: back.own_mb, pages_indexed: status.pages_indexed, pages_before: before.pages_indexed, passages_without_an_embedding: left, compared: is.length, different: other.length, some: other.slice(0, 3) });
  now.close();
  await stopWell(to, e);
}
say('restored', { seconds_from_the_backup_to_the_last: seconds(began) });
process.exit(0);
