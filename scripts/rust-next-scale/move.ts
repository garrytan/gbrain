/**
 * Moves a big made-up Postgres brain to the Rust engine and back, with the commands a person would use, and says how long each part took and how long
 * nobody could save. Meanwhile it can go on saving, and then says whether each of those saves came along. Between the two it changes as many pages as you say.
 * Usage: bun scripts/rust-next-scale/move.ts <brain from brain.ts> <GBRAIN_HOME of postgres.ts> <new folder for the Rust engine> <file for the results> [pages to change] [seconds between saves]
 */
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Brain, Random } from './brain.ts';
import { Connection, ENGINE, mb, seconds, sizeOf, spread, start, stopWell, watch } from './engine.ts';

const [pages, home, to, out, changes = '0', pause = '0'] = process.argv.slice(2);
if (!pages || !home || !to || !out) { console.error('usage: bun scripts/rust-next-scale/move.ts <brain> <GBRAIN_HOME> <new folder> <results> [pages to change] [seconds between saves]'); process.exit(2); }
const { pages: count, seed } = JSON.parse(readFileSync(join(pages, 'made.json'), 'utf8')) as { pages: number; seed: number }, brain = new Brain(count, seed);
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, OPENAI_API_KEY: _c, ANTHROPIC_API_KEY: _d, VOYAGE_API_KEY: _e, GEMINI_API_KEY: _f, ...rest } = process.env;
const say = (step: string, result: object) => { const line = JSON.stringify({ step, pages: count, ...result }); console.log(line); appendFileSync(out, `${line}\n`); };

const run = (...args: string[]) => spawn('bun', ['--no-env-file', join(import.meta.dir, '../../src/cli.ts'), ...args], { env: { ...rest, GBRAIN_HOME: resolve(home!), GBRAIN_RUST_NEXT_BIN: ENGINE }, stdio: ['pipe', 'pipe', 'pipe'] });

/** Adds a line to one page after the other, and makes a new page each third time, until it's told to stop. */
function goOnSaving() {
  const r = new Random(11), saved: Array<{ source: string; slug: string; line: string }> = [], ms: number[] = [];
  let going = Number(pause) > 0, refused = 0;
  const done = (async () => {
    for (let n = 1; going; n++) {
      const old = brain.make(r.below(count)), line = `Saved while the brain was copied, qmeanwhile${n}.`, isNew = n % 3 === 0;
      const page = { source: old.source, slug: isNew ? `notes/meanwhile-${n}` : old.slug, line }, began = performance.now();
      const p = isNew ? run('put', page.slug, '--source-id', page.source) : run('append', page.slug, '--source', page.source);
      p.stdout.resume(); p.stderr.resume(); p.stdin.on('error', () => undefined);
      p.stdin.end(isNew ? `---\ntitle: Meanwhile ${n}\ntype: note\n---\n\n# Meanwhile ${n}\n\n${line}\n` : `\n${line}\n`);
      if (await new Promise(done => p.once('close', done)) === 0) { saved.push(page); ms.push(performance.now() - began); } else refused++;
      for (let left = Number(pause) * 1000; going && left > 0; left -= 500) await new Promise(done => setTimeout(done, 500));
    }
  })();
  return { stop: async () => { going = false; await done; return { saved, refused, ms }; } };
}

/** Runs the command and notes when it said each line that begins a part. */
async function gbrain(parts: Record<string, string>, ...args: string[]) {
  const began = performance.now(), log = `${out}.${args[1]}.log`, at: Array<[string, number]> = [['before', 0]];
  const p = run(...args), memory = watch(p.pid!);
  p.stdin.end();
  const hear = (line: string) => {
    appendFileSync(log, `${seconds(began)} ${line}\n`);
    const part = Object.entries(parts).find(([start]) => line.startsWith(start))?.[1];
    if (part) { if (at.at(-1)![0] === part) at.pop(); at.push([part, seconds(began)]); }
  };
  createInterface({ input: p.stdout! }).on('line', hear); createInterface({ input: p.stderr! }).on('line', hear);
  const code = await new Promise<number>(r => p.once('close', c => r(c ?? -1))), whole = seconds(began);
  memory.end();
  if (code !== 0) throw new Error(`gbrain ${args.join(' ')} ended with ${code}: see ${log}`);
  return { seconds: whole, parts: Object.fromEntries(at.map(([part, from], i) => [part, Math.round((at[i + 1]?.[1] ?? whole) - from)])), command_own_mb: memory.most().own_mb };
}

// The last "Saved to row" is where the rows are in and the files are made.
// An agent's save on a page that a person wrote is also a proposal there.
const saving = goOnSaving();
const over = await gbrain({ 'Copying the brain': 'rows', 'Saved to row': 'files', 'Everything is in.': 'comparison', 'Bringing over': 'again', 'Closing the brain': 'closed', 'Comparison done.': 'end' }, 'engine', 'move', '--to', resolve(to), '--leave-out', 'proposals');
const meanwhile = await saving.stop();
say('over', { ...over, folder_mb: mb(sizeOf(to)) });
if (meanwhile.saved.length) {
  const engine = await start(resolve(to)), c = await Connection.open(resolve(to)), missing: string[] = [];
  for (const { source, slug, line } of meanwhile.saved) {
    const said = JSON.stringify(await c.must({ op: 'do', caller: { local: true }, key: { name: 'measure', source }, name: 'get_page', params: { slug, source_id: source, include_content: true } }).catch(String));
    if (!said.includes(line)) missing.push(`${source}/${slug}: ${line}`);
  }
  c.close();
  await stopWell(resolve(to), engine);
  say('saved meanwhile', { saves: meanwhile.saved.length, refused: meanwhile.refused, ms: spread(meanwhile.ms), missing });
  if (missing.length) process.exit(1);
}
if (Number(changes) > 0) {
  const engine = await start(resolve(to)), c = await Connection.open(resolve(to)), r = new Random(7), ms: number[] = [], seen = new Set<string>(), began = performance.now();
  while (seen.size < Number(changes)) {
    const m = brain.make(r.below(count));
    if (seen.has(`${m.source}/${m.slug}`)) continue;
    seen.add(`${m.source}/${m.slug}`);
    const ask = async (name: string, params: object) => (await c.must({ op: 'do', caller: { local: true }, key: { name: 'measure', source: m.source }, name, params: { slug: m.slug, source_id: m.source, ...params } })).answer as { revision: string; content?: string };
    const page = await ask('get_page', { include_content: true }), asked = performance.now();
    const heading = page.content!.match(/^# .*$/m)![0];
    await ask('edit_page', { request_id: `changed-${seen.size}`, expected_revision: page.revision, edits: [{ old_text: heading, new_text: `${heading}\n\nChanged on the Rust engine, qmoved${seen.size}.` }] });
    ms.push(performance.now() - asked);
  }
  c.close();
  say('changes', { changed: seen.size, seconds: seconds(began), ms: spread(ms), stop_seconds: await stopWell(resolve(to), engine) });
}
say('back', { changed: Number(changes), ...await gbrain({ 'Bringing back': 'bringing back and checking' }, 'engine', 'back') });
process.exit(0);
