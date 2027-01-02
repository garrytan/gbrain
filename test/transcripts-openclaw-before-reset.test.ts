/**
 * #13415: what was said to OpenClaw after the last archive run and before /new or /reset reaches the archive.
 * The Gateway is test/helpers/openclaw-gateway-sim.ts. Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../src/core/libraries/session-mark.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveReader, type ArchiveRunOpts } from '../src/core/transcripts/archive.ts';
import { openclawGatewayReader } from '../src/core/transcripts/openclaw-gateway.ts';
import { OpenClawSim } from './helpers/openclaw-gateway-sim.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(120_000);

const NOW = new Date('2026-11-10T23:00:00Z');
const EXCERPT = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});

for (const backend of testBackends()) describe(`openclaw before a reset (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void> = async () => {};
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let dir: string;
  let sim: OpenClawSim;

  beforeAll(async () => {
    if (backend === 'postgres') template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; }
  });
  afterAll(async () => { if (template) await template.dispose(); else await engine.disconnect(); });
  beforeEach(async () => {
    if (template) ({ engine, close } = await template.clone());
    else await resetPgliteState(engine as PGLiteEngine);
    dir = mkdtempSync(join(tmpdir(), 'gb-openclaw-reset-'));
    sim = new OpenClawSim();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });
  afterEach(async () => { if (template) await close(); rmSync(dir, { recursive: true, force: true }); });

  const archive = async (extra: Partial<ArchiveRunOpts> = {}) => {
    const result = await withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [openclawGatewayReader({ transport: sim }) as unknown as ArchiveReader], now: NOW,
      makeContext: source => makeContext(engine, { source, dry_run: false }), ...extra }));
    expect(result.errors).toEqual([]);
    return result;
  };
  const text = async (day = '2026-11-10') => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/openclaw/') && p.slug.includes('/' + day + '/')).map(p => p.body).join('\n\n');
  const count = (body: string, needle: string) => body.split(needle).length - 1;
  const methods = () => sim.calls.map(([m]) => m);

  test('text said between the last run and the reset is saved, once, beside what follows the reset, and stays', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'plant the tomatoes on Monday');
    sim.say(s, '2026-11-10T08:01:00Z', 'assistant', 'noted for Monday');
    await archive();
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'the greenhouse key is under the pot');
    sim.say(s, '2026-11-10T09:01:00Z', 'assistant', 'I will remember the pot');
    sim.say(s, '2026-11-10T09:02:00Z', 'reset');
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'second talk about the fence');
    sim.say(s, '2026-11-10T10:01:00Z', 'reset');
    sim.say(s, '2026-11-10T11:00:00Z', 'user', 'third talk about the gate');
    expect((await archive()).unread).toBeUndefined();
    const all = ['plant the tomatoes', 'noted for Monday', 'the greenhouse key', 'I will remember the pot', 'second talk about the fence', 'third talk about the gate'];
    const body = await text();
    for (const said of all) expect([said, count(body, said)]).toEqual([said, 1]);
    expect(all.map(said => body.indexOf(said))).toEqual(all.map(said => body.indexOf(said)).sort((a, b) => a - b));
    expect((await archive()).written).toBe(0);
    sim.unknown.add('sessions.usage.logs');
    sim.say(s, '2026-11-10T12:00:00Z', 'user', 'and paint the gate');
    await archive();
    const later = await text();
    for (const said of [...all, 'and paint the gate']) expect([said, count(later, said)]).toEqual([said, 1]);
  });

  test('replies after text from a reference library stay out before the reset, and the next conversation is kept', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'what did the paper say');
    sim.tool(s, '2026-11-10T08:00:20Z', 'gbrain__query', EXCERPT);
    sim.say(s, '2026-11-10T08:01:00Z', 'assistant', 'people slept in tents');
    sim.say(s, '2026-11-10T08:04:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'now the garden');
    sim.say(s, '2026-11-10T09:01:00Z', 'assistant', 'the garden needs water');
    await archive();
    const body = await text();
    for (const kept of ['what did the paper say', 'now the garden', 'the garden needs water', LIBRARY_REPLY_WITHHELD]) expect([kept, count(body, kept)]).toEqual([kept, 1]);
    expect(body).not.toContain('tents');
  });

  test('a stretch longer than one answer is read to its start, and one whose start is missing is left out and reported', async () => {
    sim.window = 6;
    const s = sim.session();
    for (let i = 0; i < 40; i++) sim.say(s, new Date(Date.parse('2026-11-10T08:00:00Z') + i * 60_000).toISOString(), i % 2 ? 'assistant' : 'user', 'line number ' + (100 + i));
    sim.say(s, '2026-11-10T09:00:00Z', 'reset');
    sim.say(s, '2026-11-10T09:30:00Z', 'user', 'after');
    expect((await archive()).unread).toBeUndefined();
    const body = await text();
    for (let i = 0; i < 40; i++) expect(count(body, 'line number ' + (100 + i))).toBe(1);

    const other = sim.session('agent:main:other');
    sim.hidden.add(sim.say(other, '2026-11-10T08:00:00Z', 'user', 'lost opening'));
    sim.say(other, '2026-11-10T08:01:00Z', 'assistant', 'headless reply');
    sim.say(other, '2026-11-10T08:02:00Z', 'reset');
    sim.say(other, '2026-11-10T09:30:00Z', 'user', 'other after');
    expect((await archive()).unread).toEqual({ openclaw: { skipped: 0, cut: 1 } });
    expect(await text()).toContain('other after');
    expect(await text()).not.toContain('headless reply');
  });

  test('a Gateway without the calls is still read and the session is reported; without a recent reset nothing more is asked', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'before');
    await archive();
    expect(methods()).not.toContain('sessions.usage.logs');
    sim.say(s, '2026-11-10T08:30:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'after');
    sim.unknown.add('sessions.usage.logs');
    expect((await archive()).unread).toEqual({ openclaw: { skipped: 0, cut: 1 } });
    expect(await text()).toContain('before');
    expect(await text()).toContain('after');
    sim.unknown.clear();
    sim.calls = [];
    sim.say(s, '2026-11-20T09:00:00Z', 'user', 'ten days on');
    await archive({ now: new Date('2026-11-20T23:00:00Z') });
    expect(methods()).not.toContain('sessions.usage.logs');
    expect(await text('2026-11-20')).toContain('ten days on');
  });

  test('a search names no secret', async () => {
    const s = sim.session();
    const secret = 'sk-ant-api03-' + 'a1B2c3D4e5F6g7H8'.repeat(5);
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'use ' + secret + ' for the weather station');
    sim.say(s, '2026-11-10T08:30:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'after');
    await archive();
    const searches = sim.calls.filter(([m]) => m === 'sessions.search');
    expect(searches.length).toBeGreaterThan(0);
    expect(JSON.stringify(searches)).not.toContain('sk-ant');
    expect(await text()).toContain('for the weather station');
  });

  test('a search names no cookie, no word after a password label and nothing with a digit', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'Cookie: session=abcdEfghIjkl please try the shop again');
    sim.say(s, '2026-11-10T08:01:00Z', 'user', 'machine api.example.com login alice password mysecretpass');
    sim.say(s, '2026-11-10T08:02:00Z', 'user', 'password:');
    sim.say(s, '2026-11-10T08:03:00Z', 'user', 'hunter2secret');
    sim.say(s, '2026-11-10T08:04:00Z', 'assistant', 'and the other password:');
    sim.say(s, '2026-11-10T08:05:00Z', 'user', 'velvetthunder');
    sim.say(s, '2026-11-10T08:30:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'after');
    await archive();
    const searches = JSON.stringify(sim.calls.filter(([m]) => m === 'sessions.search'));
    for (const secret of ['abcdEfgh', 'mysecretpass', 'hunter2', 'velvetthunder']) expect(searches).not.toContain(secret);
    expect(await text()).toContain('try the shop again');
  });

  test('text without spaces between its words is found too', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', '「鍵」は植木鉢の下です。明日も出かけます。');
    sim.say(s, '2026-11-10T08:30:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'after');
    await archive();
    expect(await text()).toContain('植木鉢の下です');
  });

  test('a message found under an id that history no longer knows leaves the session and the others readable', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'the ladder is in the shed');
    sim.say(s, '2026-11-10T08:30:00Z', 'reset');
    const call = sim.call.bind(sim);
    sim.call = async (method, params) => {
      const answer = await call(method, params) as { results?: Array<Record<string, unknown>> };
      return method === 'sessions.search' ? { results: answer.results!.map(r => ({ ...r, messageId: 'gone' })) } : answer;
    };
    const other = sim.session('agent:main:other');
    sim.say(other, '2026-11-10T09:00:00Z', 'user', 'water the ferns');
    await archive();
    expect(await text()).toContain('water the ferns');
  });
});
