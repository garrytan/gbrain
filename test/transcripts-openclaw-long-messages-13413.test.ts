/**
 * A long OpenClaw message is archived whole (#13413). chat.history cuts every text at 8,000 characters unless the call
 * names maxChars, and only names a message over 128 KiB; the archive saved what came and reported success. Also covered:
 * a day saved with the shortened text gets the whole one in its place, also when its session has been idle since, and a
 * message the Gateway cannot return whole is reported. Synthetic. PGLite, and Postgres when DATABASE_URL is set.
 */
import { hostname } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { openclawGatewayReader, parseGatewayCliOutput, type GatewayTransport } from '../src/core/transcripts/openclaw-gateway.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, openTranscriptEngine, type Turn } from './helpers/transcript-archive.ts';

setDefaultTimeout(120_000);

const NOW = new Date('2026-11-10T23:00:00Z');
const CUT = '\n...(truncated)...';
const OMITTED = '[chat.history omitted: message too large]';
type Content = string | Array<{ type: 'text'; text: string } | { type: 'toolCall'; text?: undefined; arguments: string }>;
interface Said { role: 'user' | 'assistant'; at: string; content: Content }

const refuse = (message: string, type = 'gateway_request_error') => parseGatewayCliOutput(JSON.stringify({ ok: false, error: { type, message } }), 1);

/** One session of a Gateway that shortens chat.history the way OpenClaw 2026.10.9 to 2026.12.17 do. */
class Gateway implements GatewayTransport {
  calls: string[] = [];
  /** What it refuses: a parameter of chat.history, or chat.message.get as a whole. */
  refuses = new Set<string>();
  down = false;
  /** The most characters chat.message.get returns of a text. */
  messageMax = 8_000_000;
  constructor(public said: Said[]) {}

  /** The release before the fix asked for neither, so it saved what this Gateway shows then. */
  shortened(): this { this.refuses = new Set(['maxChars', 'chat.message.get']); return this; }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push(method);
    if (method === 'sessions.list') return { sessions: [{ key: 'agent:main:main', sessionId: 'long', chatType: 'direct', updatedAt: Math.max(...this.said.map(m => Date.parse(m.at))) }], hasMore: false };
    if (method === 'chat.message.get') {
      if (this.down) return refuse('connect ECONNREFUSED 127.0.0.1:18789', 'gateway_transport_error');
      if (this.refuses.has(method)) return refuse('unknown method: chat.message.get');
      const m = this.said[Number(String(params.messageId).slice(1))]!;
      const cut = JSON.stringify(m.content).length > this.messageMax;
      const content = cut && typeof m.content !== 'string' ? m.content.map(b => (b.type === 'text' && b.text.length > this.messageMax ? { ...b, text: b.text.slice(0, this.messageMax) + CUT } : b)) : m.content;
      return { ok: true, message: { role: m.role, content, timestamp: Date.parse(m.at), ...(cut ? { __openclaw: { truncated: true } } : {}) } };
    }
    for (const name of ['maxBytes', 'maxChars']) if (params[name] !== undefined && this.refuses.has(name)) return refuse(`invalid chat.history params: at root: unexpected property '${name}'`);
    const max = Number(params.maxChars ?? 8000);
    const messages = this.said.map((m, i) => {
      const row = (content: Content, truncated: boolean) => ({ role: m.role, content, timestamp: Date.parse(m.at), __openclaw: { id: 'm' + i, seq: i + 1, ...(truncated ? { truncated: true } : {}) } });
      if (Buffer.byteLength(JSON.stringify(m.content)) > 128 * 1024) return row([{ type: 'text', text: OMITTED }], true);
      const cut = (text: string) => (text.length <= max ? text : text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max) + CUT);
      const content = typeof m.content === 'string' ? cut(m.content) : m.content.map(b => (b.type === 'text' ? { ...b, text: cut(b.text) } : b));
      return row(content, JSON.stringify(content) !== JSON.stringify(m.content));
    });
    return { sessionKey: params.sessionKey, sessionId: 'long', messages, hasMore: false };
  }
}

const words = (name: string, length: number) => {
  let text = `${name} starts here.`;
  for (let i = 0; text.length < length; i++) text += ` ${name} word ${i}`;
  return text + ` ${name} ends here.`;
};
const LONG = words('invoice', 20_000);
const HUGE = words('contract', 300_000);
const said = (day: string): Said[] => [
  { role: 'user', at: `${day}T08:00:00.000Z`, content: LONG },
  { role: 'assistant', at: `${day}T08:01:00.000Z`, content: 'Read the invoice.' },
  { role: 'user', at: `${day}T08:02:00.000Z`, content: [{ type: 'text', text: 'And the contract:' }, { type: 'text', text: HUGE }] },
  // A tool call this large says nothing, but chat.history names it like a long message.
  { role: 'assistant', at: `${day}T08:02:30.000Z`, content: [{ type: 'toolCall', arguments: HUGE }] },
  { role: 'assistant', at: `${day}T08:03:00.000Z`, content: 'Read the contract.' },
];
const readerOf = (gateway: Gateway) => openclawGatewayReader({ transport: gateway }) as unknown as ArchiveReader;
const textsOf = async (gateway: Gateway) => (await openclawGatewayReader({ transport: gateway }).list()).flatMap(c => c.session.messages.map(m => m.text));
const count = (text: string, part: string) => text.split(part).length - 1;

describe('the Gateway reader', () => {
  test('returns long messages whole, and reads only the ones over 128 KiB on their own', async () => {
    const gateway = new Gateway(said('2026-11-10'));
    expect(await textsOf(gateway)).toEqual([LONG, 'Read the invoice.', 'And the contract:\n' + HUGE, 'Read the contract.']);
    expect(gateway.calls.filter(c => c === 'chat.message.get')).toHaveLength(2);
  });

  test('asks a Gateway that refuses maxChars, or both limits, again without them and reads the shortened messages one by one', async () => {
    for (const refused of [['maxChars'], ['maxBytes', 'maxChars']]) {
      const gateway = new Gateway(said('2026-11-10'));
      gateway.refuses = new Set(refused);
      expect((await textsOf(gateway))[0]).toBe(LONG);
      expect(gateway.calls.filter(c => c === 'chat.history')).toHaveLength(1 + refused.length);
    }
  });
});

for (const backend of testBackends()) describe(`the archive (${backend})`, () => {
  let engine: BrainEngine;
  let reset: () => Promise<void>;
  let close: () => Promise<void>;
  beforeAll(async () => { ({ engine, reset, close } = await openTranscriptEngine(backend)); });
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });

  const run = (gateway: Gateway, more: ArchiveReader[] = []) => runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: [readerOf(gateway), ...more] });
  const archived = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/openclaw/')).map(p => p.body).join('\n');
  const expectWhole = async () => {
    const text = await archived();
    for (const part of ['invoice starts here.', 'invoice word 1000 ', 'invoice ends here.', 'And the contract:', 'contract starts here.', 'contract word 9000 ', 'contract ends here.', 'Read the invoice.', 'Read the contract.']) expect([part, count(text, part)]).toEqual([part, 1]);
    for (const note of ['(truncated)', 'chat.history omitted']) expect(text).not.toContain(note);
  };
  const expectShortened = async () => {
    const text = await archived();
    expect(text).toContain('(truncated)');
    expect(text).toContain('chat.history omitted');
    expect(text).not.toContain('invoice ends here.');
  };

  test('saves long messages whole', async () => {
    const result = await run(new Gateway(said('2026-11-10')));
    expect(result.errors).toEqual([]);
    expect(result.unread).toBeUndefined();
    await expectWhole();
  });

  test('saves a message the Gateway never returns whole as far as it comes, and reports it', async () => {
    const gateway = new Gateway(said('2026-11-10')).shortened();
    await run(gateway);
    gateway.refuses.clear();
    gateway.messageMax = 200_000;
    expect((await run(gateway)).unread).toEqual({ openclaw: { skipped: 0, cut: 1 } });
    const text = await archived();
    for (const [part, times] of [['contract word 6000 ', 1], ['contract ends here.', 0], ['(truncated)', 1], ['invoice ends here.', 1], ['chat.history omitted', 0]] as const) expect([part, count(text, part)]).toEqual([part, times]);
  });

  for (const withFile of [false, true]) test(`puts the whole text in the place of the shortened one, and a second run changes nothing${withFile ? ' (with a session file from before a reset)' : ''}`, async () => {
    // The second turn is only on the page once the file has lost it.
    const turns: Turn[] = [['user', '2026-11-10T07:00:00.000Z', 'Said before the reset.'], ['assistant', '2026-11-10T07:01:00.000Z', 'Answered before the reset.']];
    const files: ArchiveReader[] = withFile ? [{ harness: 'openclaw', name: 'openclaw-files', list: async () => [{ ...conversation('openclaw', 'long', turns), via: 'file' }] }] : [];
    const gateway = new Gateway(said('2026-11-10')).shortened();
    expect((await run(gateway, files)).unread).toEqual({ openclaw: { skipped: 0, cut: 1 } });
    await expectShortened();
    turns.pop();
    gateway.refuses.clear();
    expect((await run(gateway, files)).errors).toEqual([]);
    await expectWhole();
    for (const text of ['Said before the reset.', 'Answered before the reset.']) expect(count(await archived(), text)).toBe(files.length);
    const before = await archivedPages(engine);
    expect((await run(gateway, files)).written).toBe(0);
    expect(await archivedPages(engine)).toEqual(before);
  });

  test('leaves another long message of the same minute alone that OpenClaw no longer has', async () => {
    const draft = (start: string, name: string): Said => ({ role: 'user', at: `2026-11-10T08:00:${name === 'first' ? 10 : 30}.000Z`, content: `${start} ${'line of the plan. '.repeat(600)}${name} draft ends here.` });
    const gateway = new Gateway([draft('It is now here.', 'first'), { role: 'assistant', at: '2026-11-10T08:00:20.000Z', content: 'Which one do you mean?' }, draft('It is no where.', 'second')]).shortened();
    await run(gateway);
    gateway.said.shift();
    gateway.refuses.clear();
    for (const later of [null, { role: 'assistant', at: '2026-11-10T09:00:00.000Z', content: 'Saved.' }] satisfies Array<Said | null>) {
      if (later) gateway.said.push(later);
      await run(gateway);
      const text = await archived();
      for (const part of ['It is now here.', 'It is no where.', 'second draft ends here.', '(truncated)']) expect([part, count(text, part)]).toEqual([part, 1]);
    }
  });

  test('keeps the whole text when the Gateway only returns a shortened one later', async () => {
    const gateway = new Gateway(said('2026-11-10'));
    await run(gateway);
    await run(gateway.shortened());
    const text = await archived();
    for (const part of ['invoice ends here.', 'contract ends here.']) expect(count(text, part)).toBe(1);
    gateway.refuses.clear();
    await run(gateway);
    await expectWhole();
  });

  test('a Gateway that goes away while a message is read on its own changes nothing', async () => {
    const gateway = new Gateway(said('2026-11-10'));
    gateway.down = true;
    const result = await run(gateway);
    expect(result.errors.map(e => e.code)).toEqual(['archive_gateway_unreachable']);
    expect(await archived()).toBe('');
  });

  test.each([
    ['', {}],
    [', also after a release that read the long Claude Code and Codex sessions there', { through: '2026-11-09', long_files: [hostname()] }],
  ])('upkeep goes once over the sessions an earlier release archived with shortened messages%s', async (_, done) => {
    const gateway = new Gateway(said('2026-09-01')).shortened();
    await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-08-01', now: NOW, readers: [readerOf(gateway)] });
    await expectShortened();
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-10-01T00:00:00.000Z', ...done }));
    gateway.refuses.clear();
    const pass = (at: string) => runArchiveMaintenance(engine, { runner: 'test', now: new Date(at), readers: [readerOf(gateway)] });
    expect((await pass('2026-11-10T09:00:00Z')).record).toMatchObject({ status: 'ok', backfill: { written: 1, done: true } });
    await expectWhole();
    expect((await pass('2026-11-11T09:00:00Z')).record!.backfill).toBeUndefined();
  });
});
