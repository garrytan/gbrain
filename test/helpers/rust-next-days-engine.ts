/**
 * What `--since` and `--until` find, before a brain moves to the Rust engine, there, and after it came back.
 *
 * 1. Protects: both engines find the same pages for the same days. A page without a date counts by the day it was made and not by its last change, in
 *    whatever form or field another page says its day.
 * 2. Fails when: a page that is new isn't found, a page that was only touched looks new, a date is read otherwise than on the other engine, or a move
 *    either way changes the day a page counts by.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ask, rustNextConfig } from '../../src/cli/rust-next/client.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = mkdtempSync(join(tmpdir(), 'dy-'));
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const day = (days: number) => ago(days).toISOString().slice(0, 10);

/** Each has the word harbour. `made` and `changed`: days ago. `row`: what the old brain has for the day it counts by, instead of what it makes of the page. */
const PAGES: Array<{ slug: string; fields?: string; made: number; changed: number; row?: 'none' }> = [
  { slug: 'notes/made-yesterday', made: 1, changed: 1 },
  { slug: 'notes/made-long-ago', made: 40, changed: 1 },
  { slug: 'notes/no-day-changed', made: 40, changed: 1, row: 'none' },
  { slug: 'notes/no-day-quiet', made: 50, changed: 40, row: 'none' },
  { slug: 'notes/about-yesterday', fields: `date: ${day(1)}`, made: 40, changed: 40 },
  { slug: 'notes/about-long-ago', fields: `date: ${day(40)}`, made: 1, changed: 1 },
  { slug: 'notes/event', fields: `event_date: ${day(1)}\ndate: ${day(40)}`, made: 40, changed: 40 },
  { slug: 'notes/created', fields: `created: ${day(1)}`, made: 40, changed: 40 },
  { slug: 'notes/spelled', fields: `date: ${ago(1).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })}`, made: 40, changed: 40 },
  { slug: 'notes/dotted', fields: `date: ${day(1).split('-').reverse().join('.')}`, made: 40, changed: 40 },
  { slug: 'notes/no-date', fields: 'date: soon', made: 1, changed: 1 },
  { slug: 'notes/far-ahead', fields: 'date: 2999-01-01', made: 40, changed: 1 },
  { slug: `daily/${day(1)}`, fields: `date: ${day(40)}`, made: 40, changed: 40 },
  { slug: `notes/${day(1)}-call`, fields: `date: ${day(40)}`, made: 1, changed: 1 },
  { slug: 'notes/secret', fields: 'visibility: private', made: 1, changed: 1 },
];
const NEW = ['notes/made-yesterday', 'notes/no-day-changed', 'notes/about-yesterday', 'notes/event', 'notes/created', 'notes/spelled', 'notes/dotted', 'notes/no-date', `daily/${day(1)}`, 'notes/secret'].sort();
const SPANS = [['--since', '2d'], ['--since', day(2)], ['--until', day(30)], ['--since', day(60), '--until', day(20)], ['--since', day(1), '--until', day(1)], ['--since', '1w', '--until', day(0)]];

async function inOld<T>(what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') });
  try { return await what(engine); } finally { await engine.disconnect(); }
}
async function gbrain(args: string[], stdin = '') {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword' }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, err).toBe(0);
  return { out, err };
}
type Row = { slug: string; effective_date?: string; effective_date_source?: string };
const rows = async (...args: string[]) => JSON.parse((await gbrain([...args, '--limit', '50', '--json'])).out) as Row[];
const slugs = async (...args: string[]) => [...new Set((await rows(...args)).map(r => r.slug))].sort();
/** What every way to ask finds for every span. */
async function everything() {
  const out: Record<string, string[]> = {};
  for (const span of SPANS) for (const way of ['query', 'search']) out[[way, ...span].join(' ')] = await slugs(way, 'harbour', ...span);
  // These two go by the last change, on either engine.
  const after = ago(2).toISOString();
  out.list = (await rows('list', '--updated-after', after)).map(r => r.slug).sort();
  out.delta = (JSON.parse((await gbrain(['delta', '--since', after, '--json'])).out).pages as Row[]).map(r => r.slug).sort();
  out.recall = [...new Set((JSON.parse((await gbrain(['recall', '--query', 'harbour', '--since', day(2), '--until', day(0), '--limit', '50', '--json'])).out).results as Row[]).map(r => r.slug))].sort();
  return out;
}

describe.skipIf(!PROGRAM)('what is new, on both engines', () => {
  let before: Record<string, string[]>;
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    const old = url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') };
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...old, embedding_disabled: true, rust_next_bin: PROGRAM, search: { mode: 'balanced' } }));
    await inOld(async e => {
      if (url) for (const what of ['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public']) await e.executeRaw(what);
      await e.initSchema();
    });
    const files = join(home, 'files');
    for (const p of PAGES) {
      const file = join(files, `${p.slug}.md`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `---\ntype: note\n${p.fields ? `${p.fields}\n` : ''}---\n\nThe harbour of ${p.slug.replace(/\W+/g, ' ')}.\n`);
    }
    await gbrain(['import', files, '--no-embed']);
    await inOld(async e => {
      for (const p of PAGES) {
        await e.executeRaw(`UPDATE pages SET created_at = $2::timestamptz, updated_at = $3::timestamptz, effective_date = CASE WHEN $4 THEN NULL WHEN effective_date_source = 'fallback' THEN $2::timestamptz ELSE effective_date END,
          effective_date_source = CASE WHEN $4 THEN NULL ELSE effective_date_source END WHERE slug = $1`, [p.slug, ago(p.made).toISOString(), ago(p.changed).toISOString(), p.row === 'none']);
      }
    });
    before = await everything();
  }, 120_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', join(home, 'r')], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('the Rust engine finds what the other one found, a save moves no day, and the way back keeps them', async () => {
    expect(before['query --since 2d']).toEqual(NEW);
    for (const way of ['list', 'delta']) expect(before[way], way).toEqual(expect.arrayContaining(['notes/made-long-ago', 'notes/about-long-ago']));
    expect(before.recall).toEqual(expect.arrayContaining(['notes/made-yesterday', 'notes/about-yesterday']));
    await gbrain(['engine', 'move', '--to', join(home, 'r')]);
    expect(await everything()).toEqual(before);

    // Those about the days asked for come first, then what was only made then.
    const listed = await rows('query', '--since', '2d');
    const own = listed.map(r => r.effective_date_source !== 'fallback');
    expect(own).toEqual([...own].sort((a, b) => +b - +a));
    expect(listed.filter(r => r.effective_date_source === 'fallback').map(r => [r.slug, r.effective_date?.slice(0, 10)]).sort()).toEqual(
      ['notes/made-yesterday', 'notes/no-date', 'notes/no-day-changed', 'notes/secret'].map(slug => [slug, day(1)]));
    expect((await gbrain(['query', '--since', '2d'])).err).toContain('(4 without a date of their own, by the day they were made)');

    // A page that is new here is found, and one that was only changed isn't.
    await gbrain(['put', 'notes/new-here'], 'The harbour is new.\n');
    const config = rustNextConfig(JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')));
    const on = async (name: string, params: object) => ((await ask(config, { op: 'do', caller: { local: true }, key: { program: 'gbrain' }, name, params })) as { answer: Record<string, any> }).answer;
    const page = await on('get_page', { slug: 'notes/made-long-ago', source_id: 'default', include_content: true });
    const content = page.content.replace('harbour of', 'harbour, still, of');
    expect(content).not.toBe(page.content);
    expect(await on('put_page', { slug: 'notes/made-long-ago', source_id: 'default', expected_revision: page.revision, request_id: 'later', content })).toMatchObject({ revision: expect.any(String) });
    const since = await slugs('query', 'harbour', '--since', '2d');
    expect(since).toEqual([...NEW, 'notes/new-here'].sort());

    await gbrain(['engine', 'back']);
    expect(await slugs('query', 'harbour', '--since', '2d')).toEqual(since);
    expect(await slugs('query', 'harbour', '--since', day(60), '--until', day(20))).toEqual(before[`query --since ${day(60)} --until ${day(20)}`]!);
  }, 180_000);
});
