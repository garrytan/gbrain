/**
 * The same made-up brain in Postgres, by the commands a person would use, to compare with. It makes a database of its own.
 * Usage: bun scripts/rust-next-scale/postgres.ts <brain from brain.ts> <new GBRAIN_HOME> <url of an empty database> [workers] [steps, such as import,embed]
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { asMade, DIMS, SOURCES } from './brain.ts';
import { MODEL, seconds } from './engine.ts';
import { serveModel } from './model.ts';

const [pages, home, url, workers = '4', steps = 'import,embed'] = process.argv.slice(2);
if (!pages || !home || !url) { console.error('usage: bun scripts/rust-next-scale/postgres.ts <brain> <new GBRAIN_HOME> <url of an empty database> [workers] [steps]'); process.exit(2); }
mkdirSync(home, { recursive: true });
const { pages: count } = JSON.parse(readFileSync(join(pages, 'made.json'), 'utf8')) as { pages: number }, model = serveModel();
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, OPENAI_API_KEY: _c, ANTHROPIC_API_KEY: _d, VOYAGE_API_KEY: _e, GEMINI_API_KEY: _f, ...rest } = process.env;
async function gbrain(...args: string[]) {
  const began = performance.now();
  const p = Bun.spawn(['bun', '--no-env-file', join(import.meta.dir, '../../src/cli.ts'), ...args], { env: { ...rest, GBRAIN_HOME: resolve(home!), LLAMA_SERVER_BASE_URL: `http://127.0.0.1:${model.port}/v1` }, stdout: 'pipe', stderr: 'pipe' });
  const [text, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`gbrain ${args.join(' ')}: ${code}\n${err.slice(-2000)}\n${text.slice(-1000)}`);
  return { text, seconds: seconds(began) };
}
const ask = (sql: string) => { const p = Bun.spawnSync(['psql', url!, '-Atc', sql]); return p.stdout.toString().trim(); };
const sizes = () => ({ database_mb: Math.round(Number(ask('select pg_database_size(current_database())')) / 1e6), pages_there: Number(ask('select count(*) from pages')), passages: Number(ask('select count(*) from content_chunks')) });
const say = (step: string, result: object) => { const line = JSON.stringify({ engine: 'postgres', step, pages: count, ...result }); console.log(line); appendFileSync(join(home!, 'results.jsonl'), `${line}\n`); };

if (steps.includes('import')) {
  asMade(pages);
  await gbrain('init', '--url', url, '--non-interactive', '--embedding-model', MODEL, '--embedding-dimensions', String(DIMS), '--skip-embed-check', '--db-only', '--no-git');
  let all = 0;
  for (const source of SOURCES) {
    if (source !== 'default') await gbrain('sources', 'add', source, '--path', resolve(pages, source));
    const { seconds: took } = await gbrain('import', resolve(pages, source), '--source', source, '--no-embed', '--workers', workers, ...(source === 'default' ? ['--allow-noncanonical-root'] : []));
    all += took;
    say(`import ${source}`, { seconds: took });
  }
  say('import', { seconds: Math.round(all), ...sizes() });
  // Saves go to the files too, as they do for somebody who keeps his brain in Git.
  const state = async (source: string) => (JSON.parse((await gbrain('sources', 'writer', 'status', source, '--json')).text) as { admin_state: string }).admin_state;
  for (const source of SOURCES) await gbrain('sources', 'writer', 'claim', source, '--path', resolve(pages, source), '--admin-intent', 'writer_claim', '--expected-state', await state(source));
  await gbrain('sources', 'writer', 'activate', '--confirm-quiesced', '--admin-intent', 'writer_activate', '--expected-state', await state('default'));
}
if (steps.includes('embed')) {
  let all = 0;
  for (const source of SOURCES) all += (await gbrain('embed', '--stale', '--catch-up', '--yes', '--source', source)).seconds;
  ask('vacuum analyze');
  say('embed', { seconds: Math.round(all), ...sizes() });
}
process.exit(0);
