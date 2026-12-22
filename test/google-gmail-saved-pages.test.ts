/**
 * What a Gmail sync does with a page it saved earlier. The page leaves only when its thread shows none of its messages;
 * a page that holds a removed message is written again from the rest; what a person added to it stays.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { readGoogleState, writeGoogleState } from '../src/core/google/sweep-shared.ts';
import { gbrainioRunner, type GbrainioRunResult } from '../src/core/google/gbrainio-gmail.ts';
import { ensurePolicyState } from '../src/core/access/policy.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withStoredReaders } from '../src/core/google/google-render.ts';
import { pagesWithAdditions, querySourceEmailPages } from '../src/core/google/gmail-saved-pages.ts';
import type { GoogleSyncDeps } from '../src/core/google/sweep-shared.ts';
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
    if (url.includes('/labels')) return json({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
    if (url.includes('/history')) return json({ historyId: String(box.history), history: box.history === 2000 ? [] : [{ id: String(box.history), messages: [{ id: M1, threadId: T }] }] });
    if (url.includes('/messages?')) return json({ messages: box.mail.filter((m) => !m.labels.includes('TRASH')).map((m) => ({ id: m.id, threadId: tidOf(m) })) });
    const tid = /\/threads\/([^/?]+)/.exec(url)?.[1];
    if (tid) return json({ id: tid, messages: box.mail.filter((m) => tidOf(m) === tid).map(wire) });
    return json({ error: { message: url } }, 404);
  }) as typeof fetch;
  gbrainioRunner.run = async (_command, args) => {
    const out = (body: Record<string, unknown>): GbrainioRunResult => ({ exitCode: 0, stdout: JSON.stringify({ account: OWNER, ...body }), stderr: '' });
    const row = (m: Msg) => ({ account: OWNER, id: m.id, thread_id: tidOf(m), received_at: new Date(m.ms).toISOString(), from: m.from, to: m.to ?? OWNER, cc: '', subject: m.subject ?? 'Garden plan',
      state: m.labels.includes('TRASH') ? 'trash' : m.labels.includes('SENT') ? 'sent' : 'received', ...(m.labels.includes('CATEGORY_PROMOTIONS') ? { automated: 'strong' } : {}) });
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
  const sync = async (next?: Msg[]) => {
    if (next) { box.mail = next; box.history += 10; }
    const result = await runGoogleSync(engine, f.id, parseGoogleSourceConfig(config, f.dir), options, access === 'direct' ? withGoogleAccount(fetcher, OWNER) : undefined);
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
  const expectTextGone = async (page: Row, text: string) => {
    expect(page.compiled_truth).not.toContain(text);
    expect(fileText(page)).not.toContain(text);
    const chunks = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.source_id=$1 AND p.deleted_at IS NULL AND c.chunk_text LIKE '%' || $2 || '%'", [f.id, text]);
    expect(Number(chunks[0]!.n)).toBe(0);
    const found = await engine.searchKeyword(text.split(' ')[0]!, { sourceId: f.id });
    expect(found.filter((h) => h.slug === page.slug)).toEqual([]);
  };
  return { ...f, ctx, sync, rows, live, only, fileText, op, addToPage, expectAdditions, expectTextGone, configure };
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

for (const mode of ['managed', 'unmanaged'] as const) describe(mode, () => {
  const promo = (over: Partial<Msg> = {}) => m1({ from: SHOP, to: OWNER, labels: ['INBOX', 'CATEGORY_PROMOTIONS'], ...over });
  const unchanged: Record<string, { access?: Access; tiersLater?: boolean; before: Msg[]; after: Msg[] }> = {
    'a star is removed from bulk mail': { before: [promo({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] })], after: [promo()] },
    'a star is removed from mail to a group': { before: [m1({ labels: ['INBOX', 'STARRED'] })], after: [m1()] },
    'tiers are turned on later': { tiersLater: true, before: [promo()], after: [promo()] },
    'the sender is now read as automated': { before: [m1({ to: OWNER })], after: [m1({ to: OWNER, from: 'noreply@example.invalid' })] },
    'gbrain.io, a new bulk message on an older starred thread': { access: 'gbrainio',
      before: [promo({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] }), m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY })],
      after: [promo({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] }), m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY }), promo({ id: M2, ms: NOW - 3_600_000, body: 'Another offer.' })] },
  };
  for (const [name, c] of Object.entries(unchanged)) test(`a page whose messages are all in Gmail stays as it is: ${name}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, c.before, { tiers: !c.tiersLater, ...(c.access ? { access: c.access } : {}) });
    await box.sync();
    const slug = (await box.only()).slug;
    await box.addToPage(slug);
    await upsertOpenLoop(engine, { sourceId: box.id, dedupKey: `thread:${T}:unanswered_inbound`, loopType: 'unanswered_inbound', counterpartyEmail: 'alice-example@example.invalid', summary: 'Reply owed',
      evidence: [{ message_id: M1, quote: 'Marigolds go by the gate.' }], threadId: T, pageSlug: slug, detector: 'deterministic_thread', lastActivityAt: new Date(NOW - 6 * DAY).toISOString(), openedAt: new Date(NOW - 6 * DAY).toISOString() });
    const saved = await box.only();
    if (c.tiersLater) await box.configure({ g_ingest_tiers: true });
    const result = await box.sync(c.after);
    expect(result.status).not.toBe('partial');
    expect(result.deleted).toBe(0);
    expect(await box.only()).toEqual(saved);
    await box.expectAdditions(slug);
    expect(await loops(engine, box.id)).toEqual([{ dedup_key: `thread:${T}:unanswered_inbound`, status: 'open', page_slug: slug }]);
  }), 120_000);

  if (mode === 'managed') for (const access of ['direct', 'gbrainio'] as const) test(`a restored page stays after the next change to its thread (${access})`, () => each(mode, async (engine) => {
    const starred = promo({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] });
    const peer = m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY });
    const box = await mailbox(engine, mode, [starred, peer], { tiers: true, access });
    await box.sync();
    const slug = (await box.only()).slug;
    await box.addToPage(slug, true);
    await box.op('delete_page', { slug });
    expect(await box.live()).toEqual([]);
    await box.op('restore_page', { slug });
    const result = await box.sync([promo(), peer, promo({ id: M2, ms: NOW - 3_600_000, body: 'Another offer.' })]);
    expect(result.deleted).toBe(0);
    expect((await box.only()).slug).toBe(slug);
    await box.expectAdditions(slug);
  }), 120_000);

  for (const kind of ['tier none', 'noise'] as const) for (const visibility of ['world', 'private', 'readable_by'] as const) test(`a page with one removed message is written again from the rest (${kind}, ${visibility})`, () => each(mode, async (engine) => {
    const from = kind === 'noise' ? 'noreply@example.invalid' : ALICE;
    const first = m1({ from, labels: ['INBOX', 'STARRED'] });
    const reply = m2(kind === 'noise' ? { from: OWNER, to: 'alice-example@example.invalid', labels: ['SENT'], body: 'Foxgloves by the wall, can you confirm?' } : {});
    const box = await mailbox(engine, mode, [first, reply], { tiers: true });
    await box.sync();
    const slug = (await box.only()).slug;
    await box.addToPage(slug);
    if (visibility !== 'world') {
      const page = (await engine.readPageSnapshot(slug, { sourceId: box.id }))!;
      const limit = visibility === 'private' ? { visibility } : { readable_by: ['member:alice-example'] };
      await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page.page, frontmatter: { ...page.page.frontmatter, ...limit } }, page.tags) });
      expect((await engine.readPageSnapshot(slug, { sourceId: box.id }))!.page.frontmatter).toMatchObject(limit);
    }
    for (const [detector, id, quote] of [['llm_extract', 'kept', 'Marigolds go by the gate.'], ['llm_extract', 'removed', reply.body]] as const) {
      await upsertOpenLoop(engine, { sourceId: box.id, dedupKey: `${T}:${id}`, loopType: 'commitment_owed_to_me', counterpartyEmail: 'alice-example@example.invalid', summary: id,
        evidence: [{ page_slug: slug, quote }], threadId: T, pageSlug: slug, detector, lastActivityAt: new Date(NOW - 6 * DAY).toISOString(), openedAt: new Date(NOW - 6 * DAY).toISOString() });
    }
    const result = await box.sync([m1({ from }), { ...reply, labels: [...reply.labels, 'TRASH'] }]);
    expect(result.status).not.toBe('partial');
    expect(result.deleted).toBe(0);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    expect(page.compiled_truth).toContain('Marigolds');
    await box.expectTextGone(page, 'Foxgloves');
    expect(page.visibility === 'private').toBe(visibility !== 'world');
    const { readable_by: readers } = (await engine.readPageSnapshot(slug, { sourceId: box.id }))!.page.frontmatter;
    expect(readers).toEqual(visibility === 'readable_by' ? ['member:alice-example'] : undefined);
    await box.expectAdditions(slug);
    const after = Object.fromEntries((await loops(engine, box.id)).map((l) => [l.dedup_key, l.status]));
    expect(after[`${T}:kept`]).toBe('open');
    expect(after[`${T}:removed`]).toBe('dropped');
    expect(after[`thread:${T}:unanswered_outbound`]).not.toBe('open');
    const settled = await box.only();
    await box.sync([m1({ from }), { ...reply, labels: [...reply.labels, 'TRASH'] }]);
    expect(await box.only()).toEqual(settled);
  }), 120_000);

  test('a kept page becomes private when its sender joins the private list', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER })], { tiers: true });
    await box.sync();
    const slug = (await box.only()).slug;
    await box.addToPage(slug);
    const list = join(box.dir, '..', `${box.id}-private.txt`);
    writeFileSync(list, 'noreply@example.invalid\nalice-example@example.invalid\n');
    await box.configure({ g_private_senders_file: list });
    await box.sync([m1({ to: OWNER, from: 'noreply@example.invalid' })]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    expect(page.visibility).toBe('private');
    await box.expectAdditions(slug);
  }), 120_000);

  const cut = (over: Partial<Msg> = {}) => m1({ to: GROUP, labels: ['INBOX', 'CATEGORY_PROMOTIONS'], ...over });
  test('a conversation gbrain.io cut to fit leaves its page as it is, and private once a sender on it is listed', () => each(mode, async (engine) => {
    const starred = cut({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] });
    const second = m2({ from: 'Bob Example <bob-example@example.invalid>', labels: ['INBOX', 'CATEGORY_PROMOTIONS'] });
    const peer = m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY, body: 'Hello.' });
    const box = await mailbox(engine, mode, [starred, second, peer], { access: 'gbrainio' });
    await box.sync();
    const saved = await box.only();
    const newest = cut({ id: '18ffb00000000003', ms: NOW - 3_600_000, body: 'Another offer.' });
    await box.sync([cut({ omitted: true }), newest, peer]);
    expect(await box.only()).toEqual(saved);
    const list = join(box.dir, '..', `${box.id}-private.txt`);
    writeFileSync(list, 'bob-example@example.invalid\n');
    await box.configure({ g_private_senders_file: list });
    await box.sync([cut({ omitted: true }), newest, peer]);
    expect((await box.only()).visibility).toBe('private');
    await box.expectTextGone(await box.only(), 'Foxgloves');
  }), 120_000);

  for (const kept of ['record', 'full'] as const) test(`a trashed message leaves a page of a conversation gbrain.io cut to fit, and the text it left out stays (${kept})`, () => each(mode, async (engine) => {
    const second = m2({ from: '2026-12-02 Deals <deals@shop.example.invalid>', labels: ['INBOX', 'CATEGORY_PROMOTIONS'] });
    const peer = m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY, body: 'Hello.' });
    const body = 'Marigolds go by the gate.\n\n## Agenda\n\nThe budget is forty tulips.\n\n## Facts\n\nBees like clover.';
    const box = await mailbox(engine, mode, [cut({ body, labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] }), second, peer], { access: 'gbrainio' });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    const newest = cut({ id: '18ffb00000000003', ms: NOW - 3_600_000, body: 'Another offer.', ...(kept === 'full' ? { labels: ['INBOX', 'STARRED'] } : {}) });
    const next = [cut({ omitted: true }), { ...second, labels: ['TRASH'] }, newest, peer];
    for (let i = 0; i < 2; i++) {
      expect((await box.sync(next)).status).not.toBe('partial');
      const page = await box.only();
      expect(page.slug).toBe(slug);
      await box.expectTextGone(page, 'Foxgloves');
      for (const text of ['Marigolds', 'forty tulips', 'Bees like clover', 'Another offer.']) expect(page.compiled_truth.split(text)).toHaveLength(2);
      expect(page.compiled_truth.match(/^## Facts$/gm)).toHaveLength(2);
      await box.expectAdditions(slug);
    }
  }), 120_000);

  for (const [name, over, subject] of [['no Gmail link', { id: 'abc123' }, 'Garden plan'], ['a line break in its sender', { from: 'Shop\u2028Deals <deals@shop.example.invalid>' }, 'Garden\u2028plan']] as const) test(`a trashed message with ${name} leaves a page of a conversation gbrain.io cut to fit`, () => each(mode, async (engine) => {
    const second = m2(over);
    const box = await mailbox(engine, mode, [cut({ subject, labels: ['INBOX', 'STARRED'] }), second], { access: 'gbrainio' });
    await box.sync();
    expect((await box.only()).compiled_truth).toContain('Foxgloves');
    await box.sync([cut({ subject, omitted: true }), { ...second, labels: ['TRASH'] }, cut({ id: '18ffb00000000003', ms: NOW - 3_600_000, body: 'Another offer.' })]);
    const page = await box.only();
    for (const text of ['Marigolds', 'Another offer.']) expect(page.compiled_truth).toContain(text);
    await box.expectTextGone(page, 'Foxgloves');
  }), 120_000);

  test('a trashed message leaves a page saved with a two-line heading and no message ids, in a conversation gbrain.io cut to fit', () => each(mode, async (engine) => {
    const promo = ['INBOX', 'CATEGORY_PROMOTIONS'];
    const second = m2({ from: 'Shop Deals <deals@shop.example.invalid>' });
    const newest = cut({ id: '18ffb00000000003', ms: NOW - 3 * DAY, body: 'Another offer.', labels: [...promo, 'STARRED'] });
    const peer = m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY, body: 'Hello.' });
    const box = await mailbox(engine, mode, [cut(), { ...second, labels: promo }, newest, peer], { access: 'gbrainio' });
    await box.sync();
    const { slug } = await box.only();
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE pages SET compiled_truth = replace(compiled_truth, 'Shop Deals', E'Shop\\nDeals'), frontmatter = frontmatter - 'message_ids' WHERE source_id=$1 AND slug=$2", [box.id, slug]);
    const stored = (await engine.readPageSnapshot(slug, { sourceId: box.id }))!;
    writeFileSync(join(box.dir, `${slug}.md`), serializePageToMarkdown(stored.page, stored.tags));
    if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    expect((await box.only()).compiled_truth).toContain('## Shop\nDeals');
    await box.sync([cut({ omitted: true }), { ...second, labels: ['TRASH'] }, { ...newest, labels: promo }, cut({ id: '18ffb00000000004', ms: NOW - 1_800_000, body: 'A last offer.' }), peer]);
    const page = await box.only();
    expect(page.compiled_truth).toContain('Marigolds');
    await box.expectTextGone(page, 'Foxgloves');
  }), 120_000);

  if (mode === 'unmanaged') test('a page written again from several names only the readers they share', () => {
    const page = (...readable_by: string[]) => ({ frontmatter: { readable_by } });
    const render = '---\ntype: email\n---\nx';
    expect(withStoredReaders(render, [page('alice-example', 'bob-example'), { frontmatter: {} }, page('member:bob-example')])).toBe('---\ntype: email\nreadable_by: ["member:bob-example"]\n---\nx');
    expect(withStoredReaders(render, [page('alice-example'), page('bob-example')])).toContain('readable_by: []');
    expect(withStoredReaders(render, [{ frontmatter: {} }])).toBe(render);
  });

  test('a page saved with a draft label is written again without the draft', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ labels: ['INBOX', 'STARRED'] })], { tiers: true });
    await box.sync();
    const slug = (await box.only()).slug;
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`UPDATE pages SET compiled_truth = compiled_truth || E'\\nForget-me-nots, unsent.', frontmatter = (frontmatter - 'message_ids') || '{"labels":["INBOX","DRAFT"]}'::jsonb WHERE source_id=$1 AND slug=$2`, [box.id, slug]);
    const stored = (await engine.readPageSnapshot(slug, { sourceId: box.id }))!;
    writeFileSync(join(box.dir, `${slug}.md`), serializePageToMarkdown(stored.page, stored.tags));
    if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await box.sync([m1()]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    expect(page.compiled_truth).not.toContain('Forget-me-nots');
    expect((await engine.getPage(slug, { sourceId: box.id }))!.frontmatter.labels).toEqual(['INBOX']);
  }), 120_000);

  test('without tiers, a rewritten noise page opts out of model reads', () => each(mode, async (engine) => {
    const notice = m1({ from: 'noreply@example.invalid', to: OWNER });
    const reply = m2({ from: OWNER, to: 'alice-example@example.invalid', labels: ['SENT'] });
    const box = await mailbox(engine, mode, [notice, reply]);
    await box.sync();
    const slug = (await box.only()).slug;
    await box.sync([notice, { ...reply, labels: ['SENT', 'TRASH'] }]);
    const fm = (await engine.getPage(slug, { sourceId: box.id }))!.frontmatter;
    expect({ ...fm }).toMatchObject({ ingest_tier: 'record', facts_backstop: false, extract_atoms: false });
  }), 120_000);

  test('a kept page drops only the loops its removed messages opened, and a waiting reply reminder ends', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ labels: ['INBOX', 'STARRED'] })], { tiers: true });
    await box.sync();
    const slug = (await box.only()).slug;
    await engine.executeRaw('DELETE FROM open_loops WHERE source_id=$1', [box.id]);
    const at = new Date(NOW - 6 * DAY).toISOString();
    for (const [key, id, quote] of [['kept', M1, 'Marigolds go by the gate.'], ['removed', M2, 'Foxgloves go by the wall.']] as const) {
      await upsertOpenLoop(engine, { sourceId: box.id, dedupKey: `${T}:${key}`, loopType: 'unanswered_outbound', counterpartyEmail: 'alice-example@example.invalid', summary: key,
        evidence: [{ message_id: id, quote }], threadId: T, pageSlug: slug, detector: 'deterministic_thread', lastActivityAt: at, openedAt: at });
      await upsertOpenLoop(engine, { sourceId: box.id, dedupKey: `${T}:llm-${key}`, loopType: 'commitment_owed_to_me', counterpartyEmail: 'alice-example@example.invalid', summary: key,
        evidence: [{ page_slug: slug, quote }], threadId: T, pageSlug: slug, detector: 'llm_extract', lastActivityAt: at, openedAt: at });
    }
    if (mode === 'unmanaged') {
      const state = readGoogleState(box.dir);
      state.loop_grace_holds = { [T]: { due_ms: 1, slug, rev: M1, spec: { loopType: 'unanswered_inbound', summary: 'Reply owed', counterpartyEmail: 'alice-example@example.invalid', evidence: [{ message_id: M1, quote: '' }], lastActivityMs: NOW, openedMs: NOW } } } as never;
      writeGoogleState(box.dir, state);
    }
    const result = await box.sync([m1({ body: 'The gate.' })]);
    expect(result.deleted).toBe(0);
    expect(Object.fromEntries((await loops(engine, box.id)).map((l) => [l.dedup_key, l.status]))).toEqual({
      [`${T}:kept`]: 'open', [`${T}:llm-kept`]: 'open', [`${T}:llm-removed`]: 'dropped', [`${T}:removed`]: 'dropped' });
    if (mode === 'unmanaged') expect(readGoogleState(box.dir).loop_grace_holds?.[T]).toBeUndefined();
  }), 120_000);

  test('a page leaves when none of its messages is left', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ labels: ['INBOX', 'STARRED'] })], { tiers: true });
    await box.sync();
    await box.addToPage((await box.only()).slug);
    const result = await box.sync([m1({ labels: ['INBOX', 'TRASH'] })]);
    expect(result.deleted).toBe(1);
    expect(await box.live()).toEqual([]);
  }), 120_000);

  for (const added of [true, false]) test(`the first message is gone and the page ${added ? 'has additions: it keeps its slug' : 'has none: one page is left under the new slug'}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER })]);
    await box.sync();
    const slug = (await box.only()).slug;
    if (added) await box.addToPage(slug);
    const result = await box.sync([m2({ to: OWNER })]);
    expect(result.status).not.toBe('partial');
    const page = await box.only();
    expect(page.slug === slug).toBe(added);
    expect(page.compiled_truth).toContain('Foxgloves');
    await box.expectTextGone(page, 'Marigolds');
    if (!added) return;
    await box.expectAdditions(slug);
    await box.sync([m2({ to: OWNER }), m2({ to: OWNER, id: '18ffb00000000003', ms: NOW - DAY, body: 'Lupins arrive Friday.' })]);
    const next = await box.only();
    expect(next.slug).toBe(slug);
    expect(next.compiled_truth).toContain('Lupins');
    await box.expectAdditions(slug);
    const again = await box.sync([m2({ to: OWNER, labels: ['TRASH'] }), m2({ to: OWNER, id: '18ffb00000000003', ms: NOW - DAY, body: 'Lupins arrive Friday.' })]);
    expect(again.status).not.toBe('partial');
    await box.expectTextGone(await box.only(), 'Foxgloves');
    await box.expectAdditions(slug);
  }), 120_000);

  test('the first message is gone and the page has only a link someone added: the page keeps its slug and the link', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER })]);
    await box.sync();
    const slug = (await box.only()).slug;
    await box.op('put_page', { slug: 'projects/garden', content: '---\ntype: project\ntitle: Garden\n---\n\nThe garden.\n' });
    await operationsByName.add_link!.handler(box.ctx(false), { from: slug, to: 'projects/garden', link_source: 'citation-graph', context: 'garden mail' });
    const links = () => engine.executeRaw<{ slug: string }>("SELECT p.slug FROM links l JOIN pages p ON p.id=l.from_page_id WHERE p.source_id=$1 AND l.link_source='citation-graph'", [box.id]);
    expect(await links()).toEqual([{ slug }]);
    await box.sync([m2({ to: OWNER })]);
    expect((await box.only()).slug).toBe(slug);
    expect(await links()).toEqual([{ slug }]);
  }), 120_000);

  if (mode === 'managed') test('two saved pages of a thread that writes no page now become the one with additions', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ labels: ['INBOX', 'STARRED'] }), m2({ labels: ['INBOX', 'STARRED'] })], { tiers: true });
    await box.sync();
    const slug = (await box.only()).slug;
    await box.addToPage(slug);
    await box.op('delete_page', { slug });
    await box.sync([m2({ labels: ['INBOX', 'STARRED'] })]);
    await box.op('restore_page', { slug });
    expect(await box.live()).toHaveLength(2);
    await box.sync([m2()]);
    expect((await box.only()).slug).toBe(slug);
    await box.expectTextGone(await box.only(), 'Marigolds');
    await box.expectAdditions(slug);
  }), 120_000);

  if (mode === 'managed') test('an earlier page brought back next to its replacement keeps its additions and stays the only one', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER })]);
    await box.sync();
    const slug = (await box.only()).slug;
    await box.addToPage(slug);
    await box.op('delete_page', { slug });
    await box.sync([m2({ to: OWNER })]);
    const replacement = (await box.only()).slug;
    expect(replacement).not.toBe(slug);
    await box.op('restore_page', { slug });
    const result = await box.sync([m2({ to: OWNER, labels: ['INBOX', 'IMPORTANT'] })]);
    expect(result.status).not.toBe('partial');
    const page = await box.only();
    expect(page.slug).toBe(slug);
    await box.expectTextGone(page, 'Marigolds');
    await box.expectAdditions(slug);
  }), 120_000);

  if (mode === 'unmanaged') test('a page stored in segments keeps its slug only when it may hold a fence', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER })]);
    await box.sync();
    const deps = { engine, sourceId: box.id } as unknown as GoogleSyncDeps;
    const pages = await querySourceEmailPages(deps, T);
    expect([...await pagesWithAdditions(deps, pages)]).toEqual([]);
    const { slug } = pages[0]!;
    const segment = (flags: string) => engine.executeRaw(`UPDATE pages SET body_storage='segmented', compiled_truth=NULL, timeline=NULL, body_bytes=10, body_generation=1, body_flags=$3::text::jsonb WHERE source_id=$1 AND slug=$2`, [box.id, slug, flags]);
    for (const flags of ['{"has_protected":true}', '{}']) {
      await segment(flags);
      expect([...await pagesWithAdditions(deps, pages)]).toEqual([slug]);
    }
    await segment('{"has_protected":false}');
    await engine.executeRaw("UPDATE pages SET timeline_lead='Undated note' WHERE source_id=$1 AND slug=$2", [box.id, slug]);
    expect([...await pagesWithAdditions(deps, pages)]).toEqual([slug]);
    await engine.executeRaw('UPDATE pages SET timeline_lead=NULL WHERE source_id=$1 AND slug=$2', [box.id, slug]);
    expect([...await pagesWithAdditions(deps, pages)]).toEqual([]);
    await engine.executeRaw('DELETE FROM tags WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [box.id, slug]);
    const result = await box.sync([m2({ to: OWNER })]);
    expect(result.status).not.toBe('partial');
    const page = await box.only();
    expect(page.slug).not.toBe(slug);
    expect(page.compiled_truth).toContain('Foxgloves');
  }), 120_000);

  test('the first message is gone and an access rule names the page: the page keeps the name the rule covers', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER })]);
    await box.sync();
    const { slug } = await box.only();
    await ensurePolicyState(engine, box.id);
    await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES($1,'r1',$2,ARRAY['member:alice-example'],1)`, [box.id, slug]);
    await box.sync([m2({ to: OWNER })]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    await box.expectTextGone(page, 'Marigolds');
  }), 120_000);
});
