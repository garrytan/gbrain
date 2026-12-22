/**
 * A Gmail sync leaves a saved page as it is while every message on it is still in Gmail, and removes it once a message
 * on it was deleted or excluded.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { gbrainioRunner, type GbrainioRunResult } from '../src/core/google/gbrainio-gmail.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { runLoopsCatchup } from '../src/core/google/loop-catchup.ts';
import type { GoogleSourceState } from '../src/core/google/types.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { createConnectorFixture, googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';

const { engines, env, source, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown, 120_000);
const realRun = gbrainioRunner.run;
afterEach(() => { gbrainioRunner.run = realRun; });

const OWNER = 'owner@example.invalid';
const ALICE = 'Alice Example <alice-example@example.invalid>';
const SHOP = 'Shop Example <hello@shop.example.invalid>';
const GROUP = [OWNER, ...[1, 2, 3, 4, 5].map((i) => `p${i}@example.invalid`)].join(', ');
const DAY = 86_400_000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const T = '17ffb00000000001';
const M1 = '18ffb00000000001';
const M2 = '18ffb00000000002';

interface Msg { id: string; from: string; to?: string; labels: string[]; ms: number; body: string; subject?: string; tid?: string; omitted?: boolean }
const m1 = (over: Partial<Msg> = {}): Msg => ({ id: M1, from: ALICE, to: GROUP, labels: ['INBOX'], ms: NOW - 6 * DAY, body: 'Marigolds go by the gate.', ...over });
const m2 = (over: Partial<Msg> = {}): Msg => ({ id: M2, from: ALICE, to: GROUP, labels: ['INBOX'], ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.', ...over });

type Mode = 'managed' | 'unmanaged';
type Access = 'direct' | 'gbrainio';
interface Row { slug: string; source_path: string | null; deleted_at: unknown; compiled_truth: string; visibility: string | null; revision: string }

/** One source over an in-memory mailbox; `mail` is what Gmail shows now. */
async function mailbox(engine: BrainEngine, mode: Mode, mail: Msg[], opts: { tiers?: boolean; access?: Access } = {}) {
  const access = opts.access ?? 'direct';
  const config: Record<string, unknown> = access === 'gbrainio'
    ? { kind: 'google', g_account: OWNER, g_access: 'gbrainio', g_history_days: 30 }
    : { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30, ...(opts.tiers ? { g_ingest_tiers: true } : {}) };
  const f = mode === 'managed' ? await boundSource(engine, config) : await source(engine, config);
  if (mode === 'unmanaged') await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  const box = { mail, history: 2000 };
  const tidOf = (m: Msg) => m.tid ?? T;
  const wire = (m: Msg) => ({ id: m.id, threadId: tidOf(m), labelIds: m.labels, internalDate: String(m.ms), payload: { mimeType: 'text/plain',
    headers: [{ name: 'From', value: m.from }, { name: 'To', value: m.to ?? OWNER }, { name: 'Subject', value: m.subject ?? 'Garden plan' }],
    body: { data: Buffer.from(m.body).toString('base64url') } } });
  const fetcher = (async (input: unknown) => {
    const url = String((input as { url?: string }).url ?? input);
    if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId: String(box.history) });
    if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
    if (url.includes('/labels')) return json({ labels: ['INBOX', 'IMPORTANT'].map((id) => ({ id, name: id })) });
    if (url.includes('/history')) return json({ historyId: String(box.history), history: box.history === 2000 ? [] : [{ id: String(box.history), messages: [{ id: M1, threadId: T }] }] });
    if (url.includes('/messages?')) return json({ messages: box.mail.filter((m) => !m.labels.includes('TRASH')).map((m) => ({ id: m.id, threadId: tidOf(m) })) });
    const tid = /\/threads\/([^/?]+)/.exec(url)?.[1];
    if (tid) return json({ id: tid, messages: box.mail.filter((m) => tidOf(m) === tid).map(wire) });
    return json({ error: { message: url } }, 404);
  }) as typeof fetch;
  gbrainioRunner.run = async (_command, args) => {
    const out = (body: Record<string, unknown>): GbrainioRunResult => ({ exitCode: 0, stdout: JSON.stringify({ account: OWNER, ...body }), stderr: '' });
    const row = (m: Msg) => ({ account: OWNER, id: m.id, thread_id: tidOf(m), received_at: new Date(m.ms).toISOString(), from: m.from, to: m.to ?? OWNER, cc: '', subject: m.subject ?? 'Garden plan',
      state: m.labels.includes('TRASH') ? 'trash' : m.labels.includes('SPAM') ? 'spam' : m.labels.includes('DRAFT') ? 'draft' : m.labels.includes('SENT') ? 'sent' : 'received', ...(m.labels.includes('CATEGORY_PROMOTIONS') ? { automated: 'strong' } : {}) });
    const [, , verb] = args;
    if (verb === 'label') return out({ labels: [] });
    if (verb === 'send-as') return out({ send_as: [{ email: OWNER }] });
    if (verb === 'message') {
      const q = args[4]!;
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
      const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity) * 1000;
      const tag = q.replace(/after:\d+|before:\d+/g, '').trim();
      const label = tag === 'is:starred' ? 'STARRED' : tag === 'category:promotions' ? 'CATEGORY_PROMOTIONS' : tag;
      return out({ more: false, next_cursor: null, messages: box.mail.filter((m) => !m.labels.includes('TRASH') && m.ms >= after && m.ms < before && (!tag || m.labels.includes(label))).map(row) });
    }
    return out({ thread_id: args[4], messages: box.mail.filter((m) => tidOf(m) === args[4]).map((m) => ({ ...row(m), ...(m.omitted ? { omitted: true, body: '' } : { body: m.body }), attachments: [] })) });
  };
  const configure = async (change: Record<string, unknown>) => {
    Object.assign(config, change);
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [f.id, JSON.stringify(config)]);
    if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  };
  const sweep = async (next?: Msg[]) => {
    if (next) { box.mail = next; box.history += 10; }
    return runGoogleSync(engine, f.id, parseGoogleSourceConfig(config, f.dir), options, access === 'direct' ? withGoogleAccount(fetcher, OWNER) : undefined);
  };
  const sync = async (next?: Msg[]) => {
    const result = await sweep(next);
    if (mode === 'managed') await settleConnectorWrites(engine, f.id);
    return result;
  };
  const rows = () => engine.executeRaw<Row>(
    `SELECT slug, source_path, deleted_at, compiled_truth, frontmatter->>'visibility' AS visibility, knowledge_revision AS revision
       FROM pages WHERE source_id=$1 AND type='email' AND frontmatter->>'thread_id'=$2 ORDER BY slug`, [f.id, T]);
  const live = async () => (await rows()).filter((r) => !r.deleted_at);
  const only = async () => { const l = await live(); expect(l).toHaveLength(1); return l[0]!; };
  const fileText = (r: Row) => { const p = join(f.dir, r.source_path ?? ''); return existsSync(p) ? readFileSync(p, 'utf8') : null; };
  const ctx = (remote: boolean) => ({ engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: f.id }) as unknown as OperationContext;
  const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: f.id, includeDeleted: true }))?.revision;
  const op = async (name: string, params: Record<string, unknown>, remote = false) =>
    operationsByName[name]!.handler(ctx(remote), { ...params, source_id: f.id, expected_revision: await revision(String(params.slug)) });
  /** What a person can add to a saved page: a fact, a tag, a dated entry. */
  const addToPage = async (slug: string, remote = false) => {
    await writeSingleFact(engine, f.id, { fact: 'The owner prefers tulips', kind: 'preference', entity: slug, visibility: 'private', provenance: 'user said', remote: false } as never);
    await op('add_tag', { slug, tag: 'keep-me' }, remote);
    await op('add_timeline_entry', { slug, date: '2026-05-01', summary: 'Planted the beds' }, remote);
  };
  const expectAdditions = async (slug: string) => {
    const [page] = (await live()).filter((r) => r.slug === slug);
    expect(page?.compiled_truth).toContain('tulips');
    const facts = await engine.executeRaw<{ slug: string }>("SELECT source_markdown_slug AS slug FROM facts WHERE source_id=$1 AND expired_at IS NULL AND fact LIKE '%tulips%'", [f.id]);
    expect(facts).toEqual([{ slug }]);
    expect(await engine.getTags(slug, { sourceId: f.id })).toContain('keep-me');
    expect((await engine.getTimeline(slug, { sourceId: f.id })).map((e) => e.summary)).toContain('Planted the beds');
    expect((await engine.readPageSnapshot(slug, { sourceId: f.id }))!.page.timeline).toContain('Planted the beds');
    expect(fileText(page!)).toContain('tulips');
    if (mode === 'managed') expect(fileText(page!)).toContain('Planted the beds');
  };
  return { ...f, ctx, sweep, sync, rows, live, only, fileText, op, addToPage, expectAdditions, configure };
}

const loops = (engine: BrainEngine, id: string) => engine.executeRaw<{ dedup_key: string; status: string; page_slug: string | null }>(
  'SELECT dedup_key, status, page_slug FROM open_loops WHERE source_id=$1 AND thread_id=$2 ORDER BY dedup_key', [id, T]);

async function each(mode: Mode, run: (engine: BrainEngine) => Promise<void>) {
  await withEnv(env, async () => {
    for (const engine of engines) {
      try { await run(engine); } finally { await disposePersistenceConsumer(engine); }
    }
  });
}

const PEER = m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY, body: 'Hello.' });
const NEW_ID = '18ffb00000000003';

for (const mode of ['managed', 'unmanaged'] as const) describe(mode, () => {
  type Box = Awaited<ReturnType<typeof mailbox>>;
  const promo = (over: Partial<Msg> = {}) => m1({ from: SHOP, to: OWNER, labels: ['INBOX', 'CATEGORY_PROMOTIONS'], ...over });
  const starred = (over: Partial<Msg> = {}) => promo({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'], ...over });
  const second = (over: Partial<Msg> = {}) => m2({ from: SHOP, to: OWNER, labels: ['INBOX', 'CATEGORY_PROMOTIONS'], ...over });
  /** Edits the stored page and its file, as an earlier version saved it. */
  const rewrite = async (engine: BrainEngine, box: Box, slug: string, set: string) => {
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`UPDATE pages SET ${set} WHERE source_id=$1 AND slug=$2`, [box.id, slug]);
    const stored = (await engine.readPageSnapshot(slug, { sourceId: box.id }))!;
    writeFileSync(join(box.dir, `${slug}.md`), serializePageToMarkdown(stored.page, stored.tags));
    if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  };
  const NO_IDS = "frontmatter = frontmatter - 'message_ids'";
  const reply = promo({ id: NEW_ID, ms: NOW - 3_600_000, body: 'Another offer.' });

  const unchanged: Record<string, { access?: Access; tiersLater?: boolean; saved?: string; before: Msg[]; after: Msg[] }> = {
    'a star is removed from bulk mail': { before: [starred()], after: [promo()] },
    'a star is removed from mail to a group': { before: [m1({ labels: ['INBOX', 'STARRED'] })], after: [m1()] },
    'tiers are turned on later': { tiersLater: true, before: [promo()], after: [promo()] },
    'the sender is now read as automated': { before: [m1({ to: OWNER })], after: [m1({ to: OWNER, from: 'noreply@example.invalid' })] },
    'a trashed message was never on the page': { before: [starred()], after: [promo(), { ...reply, labels: ['TRASH'] }] },
    'a page saved without message ids': { saved: NO_IDS, before: [starred(), second()], after: [promo(), second()] },
    'a page of one message without a Gmail link, saved without message ids, next to an unsaved draft': { saved: NO_IDS, before: [starred({ id: 'abc123' })], after: [promo({ id: 'abc123' }), { ...reply, labels: ['DRAFT'] }] },
    'gbrain.io, a new bulk message on an older starred thread': { access: 'gbrainio', before: [starred(), PEER], after: [starred(), PEER, reply] },
    'gbrain.io cut the conversation and left a message out': { access: 'gbrainio', before: [starred(), second(), PEER], after: [promo({ omitted: true }), PEER, reply] },
    'gbrain.io cut the conversation, a page saved without message ids': { access: 'gbrainio', saved: NO_IDS, before: [starred(), second(), PEER], after: [promo({ omitted: true }), PEER, reply] },
  };
  for (const [name, c] of Object.entries(unchanged)) test(`a page whose messages are all in Gmail stays as it is: ${name}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, c.before, { tiers: !c.tiersLater, ...(c.access ? { access: c.access } : {}) });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    if (c.saved) await rewrite(engine, box, slug, c.saved);
    await engine.executeRaw('DELETE FROM open_loops WHERE source_id=$1', [box.id]);
    const at = new Date(NOW - 6 * DAY).toISOString();
    await upsertOpenLoop(engine, { sourceId: box.id, dedupKey: `thread:${T}:unanswered_inbound`, loopType: 'unanswered_inbound', counterpartyEmail: 'alice-example@example.invalid', summary: 'Reply owed',
      evidence: [{ message_id: M1, quote: 'Marigolds go by the gate.' }], threadId: T, pageSlug: slug, detector: 'deterministic_thread', lastActivityAt: at, openedAt: at });
    const queue = new MinionQueue(engine);
    const job = await queue.add('loops_extract', { slug, sourceId: box.id, threadId: T, newestMs: NOW }, { idempotency_key: `loops:${box.id}:${slug}:${NOW}` });
    const stopped = [];
    for (const status of ['paused', 'dead']) {
      const { id } = await queue.add('loops_extract', { slug, sourceId: box.id, threadId: T, newestMs: 1 }, { idempotency_key: `${status}:${box.id}:${slug}` });
      await engine.executeRaw('UPDATE minion_jobs SET status=$2 WHERE id=$1', [id, status]);
      stopped.push(id);
    }
    const other = await queue.add('loops_extract', { slug: 'emails/other', sourceId: box.id, threadId: 'other', newestMs: NOW }, { idempotency_key: `loops:${box.id}:other:${NOW}` });
    const saved = await box.only();
    if (c.tiersLater) await box.configure({ g_ingest_tiers: true });
    for (let i = 0; i < 2; i++) {
      const result = await box.sync(c.after);
      expect(result.status).not.toBe('partial');
      expect(result.deleted).toBe(0);
      expect(await box.only()).toEqual(saved);
    }
    await box.expectAdditions(slug);
    expect(await loops(engine, box.id)).toEqual([{ dedup_key: `thread:${T}:unanswered_inbound`, status: 'open', page_slug: slug }]);
    for (const id of [job.id, ...stopped]) expect(await queue.getJob(id)).toBeNull();
    expect((await queue.getJob(other.id))?.status).toBe('waiting');
  }), 120_000);

  const removed: Record<string, { access?: Access; saved?: string; before: Msg[]; after: Msg[] }> = {
    'one of two is trashed': { before: [starred(), second()], after: [promo(), second({ labels: ['TRASH'] })] },
    'one of two is erased': { before: [starred(), second()], after: [promo()] },
    'the only one is trashed': { before: [starred()], after: [promo({ labels: ['TRASH'] })] },
    'one of two is erased, a page saved without message ids': { saved: NO_IDS, before: [starred(), second()], after: [promo()] },
    'one of two is erased, a page saved without message ids or a count': { saved: "frontmatter = frontmatter - 'message_ids' - 'message_count'", before: [starred(), second()], after: [promo()] },
    'it was saved with a draft label': { saved: `${NO_IDS} || '{"labels":["INBOX","DRAFT"]}'::jsonb`, before: [starred()], after: [promo()] },
    'gbrain.io cut the conversation, it was saved with a draft label': { access: 'gbrainio', saved: `${NO_IDS} || '{"labels":["INBOX","DRAFT"]}'::jsonb`, before: [starred(), second(), PEER], after: [promo({ omitted: true }), second(), PEER, reply] },
    'one is trashed, a page saved without message ids or a count': { saved: "frontmatter = frontmatter - 'message_ids' - 'message_count'", before: [starred(), second()], after: [promo(), second({ labels: ['TRASH'] })] },
    ...Object.fromEntries((['TRASH', 'SPAM', 'DRAFT'] as const).map((label) => [`gbrain.io cut the conversation and reports one as ${label}`,
      { access: 'gbrainio' as const, before: [starred(), second(), PEER], after: [promo({ omitted: true }), second({ labels: [label] }), PEER, reply] }])),
  };
  for (const [name, c] of Object.entries(removed)) test(`a page that holds a removed message leaves: ${name}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, c.before, { tiers: true, ...(c.access ? { access: c.access } : {}) });
    await box.sync();
    const page = await box.only();
    if (c.saved) await rewrite(engine, box, page.slug, c.saved);
    const result = await box.sync(c.after);
    expect(result.deleted).toBe(1);
    expect(await box.live()).toEqual([]);
    expect(box.fileText(page)).toBeNull();
  }), 120_000);

  if (mode === 'managed') for (const access of ['direct', 'gbrainio'] as const) test(`a restored page stays after the next change to its thread (${access})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true, access });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug, true);
    await box.op('delete_page', { slug });
    expect(await box.live()).toEqual([]);
    await box.op('restore_page', { slug });
    const result = await box.sync([promo(), PEER, reply]);
    expect(result.deleted).toBe(0);
    expect((await box.only()).slug).toBe(slug);
    await box.expectAdditions(slug);
  }), 120_000);

  if (mode === 'managed') test('the open-loop catch-up does not read a kept page', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ labels: ['INBOX', 'STARRED'] })], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.sync([m1()]);
    expect((await box.only()).slug).toBe(slug);
    await engine.setConfig('loops.extraction_enabled', 'true');
    configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
    __setChatTransportForTests(async () => { throw new Error('the model was asked'); });
    try {
      const report = await runLoopsCatchup({ engine, sourceId: box.id, state: {} as GoogleSourceState, log: () => {}, myAddresses: new Set([OWNER]), inFlight: new Set(),
        fetchThread: async (threadId) => ({ threadId, account: OWNER, messages: [{ id: M1, threadId, from: ALICE, fromAddress: 'alice-example@example.invalid', to: [OWNER], cc: [], subject: 'Garden plan',
          dateIso: new Date(NOW - 6 * DAY).toISOString(), internalDateMs: NOW - 6 * DAY, labelIds: ['INBOX'], listUnsubscribe: false, calendarMethod: null, bodyText: 'Can you confirm?' }] }) });
      expect(report).toMatchObject({ enqueued: 0, skipped_reason: null });
    } finally {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.setConfig('loops.extraction_enabled', 'false');
    }
  }), 120_000);

  for (const readers of [false, true]) test(`a page that names a listed sender leaves when its thread gets no page now (${readers ? 'shared with named readers' : 'open'})`, () => each(mode, async (engine) => {
    const bob = second({ from: 'Bob Example <bob-example@example.invalid>' });
    const box = await mailbox(engine, mode, [starred(), bob, PEER], { access: 'gbrainio' });
    await box.sync();
    const { slug } = await box.only();
    if (readers) await rewrite(engine, box, slug, `frontmatter = frontmatter || '{"readable_by":["member:alice-example"]}'::jsonb`);
    const list = join(box.dir, '..', `${box.id}-private.txt`);
    writeFileSync(list, 'bob-example@example.invalid\n');
    await box.configure({ g_private_senders_file: list });
    await box.sync([promo({ omitted: true }), PEER, reply]);
    expect(await box.live()).toEqual([]);
  }), 120_000);

  const CODE = 'Your verification code is 482913.';
  const redact = async (engine: BrainEngine, on: boolean) => engine.setConfig('google.gmail.redact_credentials', String(on));
  test('redaction turned on later: a page that still shows a code leaves, any other stays', () => each(mode, async (engine) => {
    const coded = starred({ body: `Marigolds go by the gate.\n${CODE}\nOrder 482914 shipped.` });
    try {
      const early = await mailbox(engine, mode, [coded, second()], { tiers: true });
      await early.sync();
      expect((await early.only()).compiled_truth).toContain('482913');
      const plain = await mailbox(engine, mode, [starred({ body: 'Order 482914 shipped. See https://shop.example.invalid/orders?id=482914' }), second()], { tiers: true });
      await plain.sync();
      await redact(engine, true);
      const late = await mailbox(engine, mode, [coded, second({ subject: 'Your password is reset' })], { tiers: true });
      await late.sync();
      const saved = [await plain.only(), await late.only()];
      expect(saved[1]!.compiled_truth).toContain('Your verification code is [redacted:otp].');
      expect((await early.sync([{ ...coded, labels: promo().labels }, second()])).deleted).toBe(1);
      expect(await early.live()).toEqual([]);
      for (let i = 0; i < 2; i++) {
        await plain.sync([promo({ body: 'Order 482914 shipped. See https://shop.example.invalid/orders?id=482914' }), second()]);
        await late.sync([{ ...coded, labels: promo().labels }, second({ subject: 'Your password is reset' })]);
        expect([await plain.only(), await late.only()]).toEqual(saved);
      }
      await redact(engine, false);
      const cutBox = await mailbox(engine, mode, [coded, second(), PEER], { access: 'gbrainio' });
      await cutBox.sync();
      await redact(engine, true);
      await cutBox.sync([promo({ omitted: true }), second(), PEER, reply]);
      expect(await cutBox.live()).toEqual([]);
    } finally { await redact(engine, false); }
  }), 120_000);

  test('a job already running does not read a kept page, and reads it again once the thread gets a page', () => each(mode, async (engine) => {
    const ask = m1({ body: 'Can you confirm the gate?', labels: ['INBOX', 'STARRED'] });
    const box = await mailbox(engine, mode, [ask], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.sync([{ ...ask, labels: ['INBOX'] }]);
    await engine.setConfig('loops.extraction_enabled', 'true');
    configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
    let calls = 0;
    __setChatTransportForTests(async () => { calls++; return { text: '{"commitments":[],"decisions_pending":[]}', blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }; });
    try {
      const run = () => runLoopsExtract(engine, { slug, sourceId: box.id, threadId: T });
      expect(await run()).toMatchObject({ status: 'skipped', reason: 'thread_has_no_page' });
      expect(calls).toBe(0);
      await box.sync([ask]);
      expect((await run()).status).toBe('extracted');
      expect(calls).toBe(1);
    } finally {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.setConfig('loops.extraction_enabled', 'false');
    }
  }), 120_000);
});
