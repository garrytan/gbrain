/**
 * The operator-only local preview `--as <member>` runs as real CLI subprocesses against a repo-less PGLite brain on
 * disk. A preview shows what the member really reads, so a dated bullet `- **DATE** | <slug> — text` whose cited page
 * the member cannot read stays out of every page read and chunk read:
 *   fetch (an inline page, a segmented page over 1 MiB), get (the whole segmented page streamed, a segmented window,
 *   a chunk window), search and query (a hidden continuation chunk that carries no bullet header).
 * Each row has the plain operator CLI (no --as) as its control: it still shows the bullet; and the public bullet
 * still shows under --as (a segmented page that cites only readable pages answers in full).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { conversationBody } from './helpers/conversation-page.ts';

const CLI = join(resolve(import.meta.dir, '..'), 'src', 'cli.ts');
const MEMBER = 'bob-example';
const READER = 'alice-example';
const PRIVATE = 'meetings/asr-private';
const OPEN = 'meetings/asr-open';
const INLINE = 'notes/asr-inline';
const SEGMENTED = 'notes/asr-segmented';
const SEGMENTED_OPEN = 'notes/asr-segmented-open';
const CHUNKS = 'notes/asr-chunks';
const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const bullet = (date: string, slug: string, text: string) => `- **${date}** | ${slug} — ${text}\n`;
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}`;
/** Over 1 MiB, so the page is stored in segments; the bullets come first so the first window holds them. */
const segmentedPage = (title: string, head: string, seed: number) => page(title, `${head}\n${conversationBody(1_200_000, { seed })}\n`);

let root: string, home: string, db: string;
let continuationId = 0, publicTailId = 0, inlineChunkId = 0;

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete out[key];
  return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };
}

async function cli(args: string[]) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const config = { engine: 'pglite' as const, database_path: db };
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-as-reads-'));
  home = join(root, 'home');
  db = join(root, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
  await withBrain(async engine => {
    await engine.initSchema();
    for (const m of ['owner-example', READER, MEMBER]) await addMember(engine, m);
    await setOwner(engine, 'owner-example');
    await engine.setConfig('pages.segmented_storage', 'on');
    const seed = (slug: string, content: string) => importFromContent(engine, slug, content, { noEmbed: true } as never);
    await seed(PRIVATE, `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [${READER}]\n---\nA private meeting about zqprivatemeeting.`);
    await seed(OPEN, '---\ntype: meeting\ntitle: Open Standup\n---\nAn open meeting about zqopenmeeting.');
    await seed(INLINE, page('Inline ledger', `Intro line.\n\n${bullet('2027-07-02', PRIVATE, 'zqinlinesecret was discussed')}${bullet('2027-07-01', OPEN, 'zqinlineopen was presented')}`));
    await seed(SEGMENTED, segmentedPage('Segmented ledger', `${bullet('2027-07-02', PRIVATE, 'zqsegsecret was discussed')}${bullet('2027-07-01', OPEN, 'zqsegopen was presented')}`, 11));
    await seed(SEGMENTED_OPEN, segmentedPage('Segmented open ledger', bullet('2027-07-01', OPEN, 'zqsegopen was presented'), 12));
    await seed(CHUNKS, page('Chunk ledger', `Public intro zqcedarcontrol.\n\n${bullet('2025-06-18', PRIVATE, words('zqsecret', 700))}${bullet('2025-06-19', OPEN, words('zqpublic', 700))}`));
    for (const slug of [SEGMENTED, SEGMENTED_OPEN]) {
      const [row] = await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE source_id='default' AND slug=$1", [slug]);
      expect(row?.body_storage).toBe('segmented');
    }
    const { chunks } = await engine.getChunkPage(CHUNKS, { sourceId: 'default', fromIndex: 0, limit: 50 });
    continuationId = chunks.find(c => c.chunk_text.startsWith('zqsecret') && !c.chunk_text.includes('zqpublic'))?.id ?? 0;
    publicTailId = chunks.find(c => c.chunk_text.startsWith('zqpublic'))?.id ?? 0;
    inlineChunkId = (await engine.getChunkPage(INLINE, { sourceId: 'default', fromIndex: 0, limit: 5 })).chunks[0]?.id ?? 0;
    expect({ continuation: continuationId > 0, publicTail: publicTailId > 0, inline: inlineChunkId > 0 }).toEqual({ continuation: true, publicTail: true, inline: true });
  });
}, 300_000);

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const text = (out: { stdout: string; stderr: string }) => out.stdout + out.stderr;
const has = (out: { stdout: string; stderr: string }, ...needles: string[]) => needles.map(n => text(out).includes(n));

describe('local --as <member> keeps a hidden citation bullet out of page and chunk reads', () => {
  test('fetch of an inline page drops the hidden bullet and keeps the public one; the operator reads both', async () => {
    const as = await cli(['fetch', INLINE, '--as', MEMBER]);
    const plain = await cli(['fetch', INLINE]);
    expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
    expect({ as: has(as, 'zqinlinesecret', 'zqinlineopen'), plain: has(plain, 'zqinlinesecret', 'zqinlineopen') }).toEqual({ as: [false, true], plain: [true, true] });
  }, 180_000);

  test('fetch of a segmented page refuses while a hidden bullet exists, answers a page with only public bullets, and the operator reads it', async () => {
    const as = await cli(['fetch', SEGMENTED, '--as', MEMBER]);
    const open = await cli(['fetch', SEGMENTED_OPEN, '--as', MEMBER]);
    const plain = await cli(['fetch', SEGMENTED]);
    expect([plain.exitCode, open.exitCode]).toEqual([0, 0]);
    expect({ asSecret: has(as, 'zqsegsecret'), asRefused: as.exitCode !== 0 && text(as).includes('cites a page this reader cannot read'), open: has(open, 'zqsegopen'), plain: has(plain, 'zqsegsecret', 'zqsegopen') })
      .toEqual({ asSecret: [false], asRefused: true, open: [true], plain: [true, true] });
  }, 300_000);

  test('get of a segmented page streams it whole only when no hidden bullet exists; the operator streams it whole', async () => {
    const as = await cli(['get', SEGMENTED, '--as', MEMBER]);
    const open = await cli(['get', SEGMENTED_OPEN, '--as', MEMBER]);
    const plain = await cli(['get', SEGMENTED]);
    expect([plain.exitCode, open.exitCode]).toEqual([0, 0]);
    expect({ asSecret: has(as, 'zqsegsecret'), asRefused: as.exitCode !== 0 && text(as).includes('cites a page this reader cannot read'), open: has(open, 'zqsegopen'), plain: has(plain, 'zqsegsecret', 'zqsegopen') })
      .toEqual({ asSecret: [false], asRefused: true, open: [true], plain: [true, true] });
  }, 300_000);

  test('get --json of a segmented page streams it whole only when no hidden bullet exists', async () => {
    const as = await cli(['get', SEGMENTED, '--as', MEMBER, '--json']);
    const plain = await cli(['get', SEGMENTED, '--json']);
    expect(plain.exitCode).toBe(0);
    expect({ asSecret: has(as, 'zqsegsecret'), asRefused: as.exitCode !== 0 && text(as).includes('cites a page this reader cannot read'), plain: has(plain, 'zqsegsecret') })
      .toEqual({ asSecret: [false], asRefused: true, plain: [true] });
  }, 300_000);

  test('get --body window of a segmented page refuses while a hidden bullet exists and answers a page with only public bullets', async () => {
    const args = ['--body', 'window', '--lines', '1-12'];
    const as = await cli(['get', SEGMENTED, ...args, '--as', MEMBER]);
    const open = await cli(['get', SEGMENTED_OPEN, ...args, '--as', MEMBER]);
    const plain = await cli(['get', SEGMENTED, ...args]);
    expect([plain.exitCode, open.exitCode]).toEqual([0, 0]);
    expect({ asSecret: has(as, 'zqsegsecret'), asRefused: as.exitCode !== 0 && text(as).includes('cites a page this reader cannot read'), open: has(open, 'zqsegopen'), plain: has(plain, 'zqsegsecret', 'zqsegopen') })
      .toEqual({ asSecret: [false], asRefused: true, open: [true], plain: [true, true] });
  }, 300_000);

  test('get around a chunk gives no hidden bullet text; the operator reads the chunk', async () => {
    const around = (slug: string, id: number) => ['get', slug, '--body', 'window', '--around-chunk-id', String(id)];
    const inline = await cli([...around(INLINE, inlineChunkId), '--as', MEMBER]);
    const inlinePlain = await cli(around(INLINE, inlineChunkId));
    const continuation = await cli([...around(CHUNKS, continuationId), '--as', MEMBER]);
    const continuationPlain = await cli(around(CHUNKS, continuationId));
    const tail = await cli([...around(CHUNKS, publicTailId), '--as', MEMBER]);
    expect([inline.exitCode, inlinePlain.exitCode, continuationPlain.exitCode, tail.exitCode]).toEqual([0, 0, 0, 0]);
    expect({
      inline: has(inline, 'zqinlinesecret', 'zqinlineopen'), inlinePlain: has(inlinePlain, 'zqinlinesecret'),
      continuation: /zqsecret\d/.test(text(continuation)), continuationPlain: /zqsecret\d/.test(text(continuationPlain)),
      tail: [/zqsecret\d/.test(text(tail)), text(tail).includes('zqpublic601')],
    }).toEqual({ inline: [false, true], inlinePlain: [true], continuation: false, continuationPlain: true, tail: [false, true] });
  }, 180_000);

  test('search and query give no hidden continuation chunk; the public continuation chunk and the operator still show', async () => {
    const out: Record<string, boolean[]> = {};
    for (const verb of ['search', 'query']) {
      const secret = await cli([verb, 'zqsecret300', '--json', '--as', MEMBER]);
      const secretPlain = await cli([verb, 'zqsecret300', '--json']);
      const open = await cli([verb, 'zqpublic600', '--json', '--as', MEMBER]);
      out[verb] = [/zqsecret\d/.test(text(secret)), /zqsecret\d/.test(text(secretPlain)), /zqsecret\d/.test(text(open)), text(open).includes('zqpublic601')];
      expect([secret.exitCode, secretPlain.exitCode, open.exitCode]).toEqual([0, 0, 0]);
    }
    expect(out).toEqual({ search: [false, true, false, true], query: [false, true, false, true] });
  }, 300_000);
});
