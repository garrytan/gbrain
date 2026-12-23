/**
 * A page Gmail sync takes away is hidden, never erased at once: what a person added stays with it, and comes back when
 * the thread gets a page again.
 */
import { readPageAtTime, remoteMayRead } from '../src/core/belief/page-at-time.ts';
import { markRendered } from '../src/core/google/own-text.ts';
import { EXACT_AUTHOR_MARK } from '../src/core/persistence/content-author-schema.ts';
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { gbrainioRunner, type GbrainioRunResult } from '../src/core/google/gbrainio-gmail.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { runLoopsCatchup } from '../src/core/google/loop-catchup.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { GoogleSourceState } from '../src/core/google/types.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { consentedPurgeDeletedPages, purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { keepingDeletions } from '../src/core/persistence/sync-delete-tombstones.ts';
import { recordOwedPurge } from '../src/core/persistence/derived-origin-hold.ts';
import { runCycle } from '../src/core/cycle.ts';
import { recordHiddenGooglePages, releaseHiddenGmailPages } from '../src/core/google/hidden-pages.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { runConversationRelink } from '../src/core/facts/conversation-relink.ts';
import { PROMOTE_NOTE } from '../src/core/facts/conversation-relink-carry.ts';
import { OWNER_MOVE_NOTE } from '../src/core/facts/conversation-owner-guard.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { runPages } from '../src/commands/pages.ts';
import { printSyncResult } from '../src/commands/sync.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { currentCallerAccess, withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import * as gmailHistory from '../src/core/google/gmail-history.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { repairApply } from './helpers/label-repair.ts';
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

/** Reads of the source's pages `where` matches, and what a person can add to one. */
function pageTools(engine: BrainEngine, mode: Mode, f: { id: string; dir: string }, where: string, param: string) {
  const rows = () => engine.executeRaw<Row>(
    `SELECT slug, source_path, deleted_at, compiled_truth, frontmatter->>'visibility' AS visibility, knowledge_revision AS revision
       FROM pages WHERE source_id=$1 AND ${where} ORDER BY slug`, [f.id, param]);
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
  const expectAdditions = async (slug: string, inFile = true) => {
    const [page] = (await live()).filter((r) => r.slug === slug);
    expect(page?.compiled_truth).toContain('tulips');
    const facts = await engine.executeRaw<{ slug: string }>("SELECT source_markdown_slug AS slug FROM facts WHERE source_id=$1 AND expired_at IS NULL AND fact LIKE '%tulips%'", [f.id]);
    expect(facts).toEqual([{ slug }]);
    expect(await engine.getTags(slug, { sourceId: f.id })).toContain('keep-me');
    expect((await engine.getTimeline(slug, { sourceId: f.id })).map((e) => e.summary)).toContain('Planted the beds');
    expect((await engine.readPageSnapshot(slug, { sourceId: f.id }))!.page.timeline).toContain('Planted the beds');
    if (inFile) expect(fileText(page!)).toContain('tulips');
    if (inFile && mode === 'managed') expect(fileText(page!)).toContain('Planted the beds');
  };
  return { ctx, rows, live, only, fileText, op, addToPage, expectAdditions };
}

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
    const messages = box.mail.filter((m) => tidOf(m) === tid).map(wire);
    if (tid && messages.length > 0) return json({ id: tid, messages });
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
  const sweep = async (next?: Msg[], full = false) => {
    if (next) { box.mail = next; box.history += 10; }
    return runGoogleSync(engine, f.id, parseGoogleSourceConfig(config, f.dir), { ...options, full }, access === 'direct' ? withGoogleAccount(fetcher, OWNER) : undefined);
  };
  const sync = async (next?: Msg[], full = false) => {
    const result = await sweep(next, full);
    if (mode === 'managed') await settleConnectorWrites(engine, f.id);
    return result;
  };
  return { ...f, ...pageTools(engine, mode, f, "type='email' AND frontmatter->>'thread_id'=$2", T), sweep, sync, configure };
}

async function each(mode: Mode, run: (engine: BrainEngine) => Promise<void>) {
  await withEnv(env, async () => {
    for (const engine of engines) {
      try { await run(engine); } finally { await disposePersistenceConsumer(engine); }
    }
  });
}

const M3 = '18ffb00000000003';
const PEER = m2({ tid: '17ffb000000000ff', id: '18ffb000000000ff', to: OWNER, ms: NOW - 2 * DAY, body: 'Hello.' });
const promo = (over: Partial<Msg> = {}) => m1({ from: SHOP, to: OWNER, labels: ['INBOX', 'CATEGORY_PROMOTIONS'], ...over });
const starred = (over: Partial<Msg> = {}) => promo({ labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'], ...over });
const reply2 = m2({ id: M3, ms: NOW - DAY, to: OWNER, subject: 'Re: Garden plan', body: 'Tulips too.' });
const reply = promo({ id: M3, ms: NOW - 3_600_000, body: 'Another offer.' });

/** Every operation that would show the page, its text or something added to it. */
const READS = (slug: string): Record<string, Record<string, unknown>> => ({
  get_page: { slug }, fetch: { id: slug }, get_chunks: { slug }, get_tags: { slug }, get_timeline: { slug }, search: { query: 'marigolds' }, query: { query: 'marigolds' },
  think: { question: 'garden plan' }, recall: { entity: slug }, list_pages: { type: 'email' }, find_pages: { pattern: '*garden-plan*' }, resolve_slugs: { partial: 'garden-plan' },
  get_recent_salience: {}, chronicle_day: { date: '2026-05-01' },
});

test('the sync result says when deleted pages can not be restored', () => {
  const printed = (extra: object) => {
    const lines: string[] = [];
    printSyncResult({ status: 'synced', fromCommit: null, toCommit: '', added: 0, modified: 0, deleted: 2, renamed: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], ...extra } as never, { write: (line: string) => lines.push(line) } as never);
    return lines.join('');
  };
  expect(printed({})).toContain('-2 soft-deleted (recoverable 72h by default)');
  expect(printed({ deletes_permanent: true })).toContain('-2 deleted for good');
});

/** A member who may read the private pages of the source, and who no page names. */
const grantee = (sourceId: string): Partial<CallerAccess> => ({ owner: false, hidePrivate: true, privateReadableSources: [sourceId] });
const bob: Partial<CallerAccess> = { identity: ['member:bob-example'], owner: false, hidePrivate: true };

/** The MCP reads of a page, a hidden one and its history included, that show `text` to `who`. */
async function shows(box: Pick<Awaited<ReturnType<typeof mailbox>>, 'id' | 'ctx'>, slug: string, text: string, who: Partial<CallerAccess> = {}) {
  const calls: Array<[string, Record<string, unknown>]> = [['get_page', { slug }], ['get_page', { slug, include_deleted: true }], ['get_versions', { slug, include_body: true }], ['list_pages', { include_deleted: true, limit: 50 }]];
  const found: string[] = [];
  for (const [name, params] of calls) {
    const shown: string = await withCallerAccess(Object.keys(who).length > 0 ? who : currentCallerAccess(), () => operationsByName[name]!.handler(box.ctx(true), { ...params, ...(name === 'get_versions' ? {} : { source_id: box.id }) })
      .then((r) => JSON.stringify(r), (e) => { expect(e.code).toBe('page_not_found'); return ''; }));
    if (name === 'list_pages' ? (JSON.parse(shown || '[]') as Array<{ slug: string; deleted_at?: string }>).some((row) => row.slug === slug && row.deleted_at) : shown.includes(text)) found.push([name, ...(name === 'get_page' && params.include_deleted ? ['include_deleted'] : [])].join('+'));
  }
  return found;
}

for (const mode of ['managed', 'unmanaged'] as const) describe(mode, () => {
  test('a hidden page comes back with its additions when its thread gets a page again', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred()], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([promo()]);
    expect(await box.live()).toEqual([]);
    expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
    await box.sync([starred(), reply]);
    expect((await box.only()).slug).toBe(slug);
    await box.expectAdditions(slug);
  }), 120_000);

  for (const access of ['direct', 'gbrainio'] as const) test(`a page keeps its address and additions when its first message is erased (${access})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER], { access });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([m2({ to: OWNER }), m2({ id: M3, to: OWNER, ms: NOW - 3_600_000, body: 'Lilies go last.' }), PEER]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    expect(page.compiled_truth).toContain('Lilies');
    expect(page.compiled_truth).not.toContain('Marigolds');
    expect(box.fileText(page)).not.toContain('Marigolds');
    await box.expectAdditions(slug);
  }), 120_000);

  for (const added of [true, false]) test(`a page keeps its address when an older message joins its thread (${added ? 'with' : 'without'} additions)`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    if (added) await box.addToPage(slug);
    await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    expect(page.compiled_truth).toContain('Marigolds');
    expect(page.compiled_truth).toContain('Foxgloves');
    if (added) await box.expectAdditions(slug);
  }), 120_000);

  test('a dated line its owner takes out stays out', () => each(mode, async (engine) => {
    const mail = [m1({ to: OWNER }), m2({ to: OWNER })];
    const box = await mailbox(engine, mode, [...mail, PEER]);
    await box.sync();
    const { slug } = await box.only();
    const save = async (timeline: string) => {
      const page = (await engine.getPage(slug, { sourceId: box.id }))!;
      await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, timeline }, []) });
      if (mode === 'unmanaged') writeFileSync(join(box.dir, page.source_path!), serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []));
    };
    const [out, stays] = ['- **2026-05-04** | Call — Seeds arrived', '- **2026-05-05** | Call — Beds dug'];
    await save(`${out}\n${stays}`);
    await save(stays);
    await box.sync([...mail, reply2, PEER]);
    const saved = (await engine.getPage(slug, { sourceId: box.id }))!;
    expect(`${saved.compiled_truth}\n${saved.timeline}`).not.toContain('Seeds arrived');
    expect(await engine.executeRaw(`SELECT DISTINCT te.summary FROM timeline_entries te JOIN pages p ON p.id = te.page_id WHERE p.source_id = $1 AND p.slug = $2 AND te.summary = 'Beds dug'`, [box.id, slug])).toHaveLength(1);
  }), 120_000);

  test('a hidden page is hidden from every reader, local and remote', () => each(mode, async (engine) => {
    const ask = { body: 'Can you confirm the marigolds?', labels: ['INBOX', 'STARRED'] };
    const box = await mailbox(engine, mode, [m1(ask)], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await writeSingleFact(engine, box.id, { fact: 'The gate code is with the tulip seller', kind: 'fact', entity: slug, visibility: 'world', provenance: 'user said', remote: false } as never);
    const read = async (remote: boolean) => {
      const found: string[] = [];
      for (const [name, params] of Object.entries(READS(slug))) {
        const shown = await operationsByName[name]!.handler(box.ctx(remote), { ...params, source_id: box.id }).then((r) => JSON.stringify(r), (e) => { expect(e.code).toBe('page_not_found'); return ''; });
        if (/arigolds|tulip|Planted|keep-me/.test(shown) || (!('slug' in params) && shown.includes(slug))) found.push(name);
      }
      return found;
    };
    for (const remote of [false, true]) expect(await read(remote)).toEqual(Object.keys(READS(slug)));
    await box.sync([m1({ body: ask.body })]);
    expect((await box.rows()).map((r) => r.deleted_at !== null)).toEqual([true]);
    for (const remote of [false, true]) expect(await read(remote)).toEqual([]);
    expect(await operationsByName.get_versions!.handler(box.ctx(true), { slug, include_body: true }).catch((e) => { expect(e.code).toBe('page_not_found'); return []; })).toEqual([]);
  }), 120_000);

  test('no paid step reads a hidden page, also not a job that was already queued', () => each(mode, async (engine) => {
    const ask = { body: 'Can you confirm the marigolds? '.repeat(40), labels: ['INBOX', 'STARRED'] };
    const box = await mailbox(engine, mode, [m1(ask)], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await engine.setConfig('loops.extraction_enabled', 'true');
    configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
    let calls = 0;
    __setChatTransportForTests(async () => { calls++; return { text: '{"commitments":[],"decisions_pending":[]}', blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }; });
    const thread = (labelIds: string[]) => ({ threadId: T, account: OWNER, messages: [{ id: M1, threadId: T, from: ALICE, fromAddress: 'alice-example@example.invalid', to: [OWNER], cc: [], subject: 'Garden plan',
      dateIso: new Date(NOW - 6 * DAY).toISOString(), internalDateMs: NOW - 6 * DAY, labelIds, listUnsubscribe: false, calendarMethod: null, bodyText: ask.body }] });
    const page = await engine.readPageSnapshot(slug, { sourceId: box.id });
    const [request] = await engine.executeRaw<{ id: string }>("SELECT id FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND state='committed' ORDER BY created_at DESC LIMIT 1", [box.id, slug]);
    const factsJob = { slug, sourceId: box.id, source: 'sync:import', sessionId: 's', notabilityFilter: 'all',
      ...(mode === 'managed' ? { persistence_request_id: request!.id, page_id: page!.page.id, revision: page!.revision } : {}) };
    const queuedLoops = async () => (await engine.executeRaw<{ data: { slug: string; sourceId: string; threadId: string } }>(
      "SELECT data FROM minion_jobs WHERE name='loops_extract' AND data->>'sourceId'=$1", [box.id])).map((job) => job.data);
    const signal = new AbortController().signal;
    /** What each paid step does with the page now, and how many model calls that takes. */
    const paid = async () => {
      const catchup = await runLoopsCatchup({ engine, sourceId: box.id, state: {} as GoogleSourceState, log: () => {}, myAddresses: new Set([OWNER]), inFlight: new Set(), fetchThread: async () => thread(ask.labels) as never });
      const jobs = await queuedLoops();
      expect(jobs).toHaveLength(1);
      const start = calls;
      const loops = await runLoopsExtract(engine, jobs[0]!);
      const loopCalls = calls - start;
      await makeFactsAbsorbHandler(engine)({ id: 1, name: 'facts-absorb', data: factsJob, attempts_made: 1, signal, shutdownSignal: signal, updateProgress: async () => {}, updateTokens: async () => {},
        log: async () => {}, isActive: async () => true, readInbox: async () => [] } as never);
      return { catchup: catchup?.enqueued, loops: loops.reason ?? loops.status, loopCalls, factCalls: calls - start - loopCalls > 0,
        atoms: (await discoverExtractablePages(engine, box.id)).map((item) => item.slug), unembedded: await engine.countStaleChunks({ sourceId: box.id }) };
    };
    try {
      expect(await paid()).toEqual({ catchup: 1, loops: 'extracted', loopCalls: 1, factCalls: true, atoms: [slug], unembedded: 1 });
      await box.sync([m1({ body: ask.body })]);
      expect(await box.live()).toEqual([]);
      expect(await paid()).toEqual({ catchup: 0, loops: 'page_missing', loopCalls: 0, factCalls: false, atoms: [], unembedded: 0 });
    } finally {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.setConfig('loops.extraction_enabled', 'false');
    }
  }), 120_000);

  /** Ages what the source hid, and the records of it, as time would. A fixture write, outside coordination. */
  const age = async (engine: BrainEngine, sourceId: string, hours = 100) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    for (const key of ['deleted_at', 'removed_at']) await engine.executeRaw(`UPDATE op_checkpoints SET updated_at = updated_at - interval '30 days',
      completed_keys = jsonb_set(completed_keys, ARRAY['0', $2::text], to_jsonb((completed_keys->0->>($2::text))::timestamptz - ($3 || ' hours')::interval))
      WHERE op IN ('google-hidden-page', 'sync-delete-tombstone') AND completed_keys->0->>'source_id'=$1 AND completed_keys->0 ? $2::text`, [sourceId, key, String(hours)]);
    await engine.executeRaw(`UPDATE pages SET deleted_at = deleted_at - ($2 || ' hours')::interval WHERE source_id=$1 AND deleted_at IS NOT NULL`, [sourceId, String(hours)]);
    if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  };
  /** What the nightly cycle does to hidden pages and to facts of deleted pages. */
  const cleanup = async (engine: BrainEngine, box: { id: string; dir: string }) => {
    const { phases } = await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, () => runCycle(engine, { brainDir: box.dir, phases: ['extract_facts', 'purge'], sourceId: box.id }));
    expect(phases.map((phase) => [phase.phase, phase.status])).toEqual([['extract_facts', 'ok'], ['purge', 'ok']]);
    await purgeStaleCheckpoints(engine, 7);
  };
  /** Puts back what a source without the managed writer may do: a direct write. */
  const direct = async (engine: BrainEngine, write: () => Promise<unknown>) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await write();
    if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  };

  const LEFT: Array<[string, Msg[], boolean]> = [['erased', [PEER], true], ...(['TRASH', 'SPAM', 'DRAFT'] as const).map((label): [string, Msg[], boolean] => [label, [starred({ labels: [label, 'STARRED'] }), PEER], false])];
  for (const [name, left, full] of LEFT) test(`a hidden page with additions stays until the owner erases it, also after its mail left Gmail (${name})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([promo(), PEER]);
    for (let i = 0; i < 2; i++) { await age(engine, box.id); await cleanup(engine, box); }
    expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
    const lines: string[] = [];
    printSyncResult(await box.sync(left, full) as never, { write: (line: string) => lines.push(line) } as never);
    expect(lines.join('')).toContain(`gbrain delete ${slug} --source-id ${box.id} --purge`);
    for (let i = 0; i < 2; i++) { await age(engine, box.id); await cleanup(engine, box); }
    expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
    for (const who of [undefined, bob, grantee(box.id)]) expect(await shows(box, slug, 'Marigolds', who)).toEqual([]);
    expect(await box.sync(left, full)).not.toHaveProperty('kept_for_additions');
    await box.op('restore_page', { slug, ...(mode === 'unmanaged' ? { detach: true } : {}) });
    await box.expectAdditions(slug, mode === 'managed');
    await box.op('delete_page', { slug });
    await age(engine, box.id);
    await cleanup(engine, box);
    expect(await box.rows()).toEqual([]);
  }), 120_000);

  for (const [name, left, full] of LEFT) for (const before of ['live', 'hidden'] as const) test(`a ${before} page with nothing added goes away for good when its mail left Gmail (${name})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const page = await box.only();
    if (before === 'hidden') await box.sync([promo(), PEER]);
    const result = await box.sync(left, full);
    expect(result).not.toHaveProperty('kept_for_additions');
    expect(result.deleted_for_good ?? 0).toBe(mode === 'unmanaged' && before === 'live' ? 1 : 0);
    expect(await box.live()).toEqual([]);
    expect(box.fileText(page)).toBeNull();
    expect(await box.rows()).toHaveLength(mode === 'unmanaged' ? 0 : 1);
    await age(engine, box.id);
    await cleanup(engine, box);
    expect(await box.rows()).toEqual([]);
  }), 120_000);

  for (const when of ['live', 'hidden before', 'from a private sender'] as const) test(`words saved into a field gbrain stamps keep the page when its mail left Gmail (${when})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    const senders = `${box.dir}-senders.txt`;
    writeFileSync(senders, 'alice-example@example.invalid\n');
    if (when === 'from a private sender') await box.configure({ g_private_senders_file: senders });
    await box.sync();
    const { slug } = await box.only();
    await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', '---\ncaptured_at: "at the cafe, ask Bob before Friday"\n') });
    if (when === 'hidden before') await box.sync([promo(), PEER]);
    expect((await box.sync([PEER], true)).kept_for_additions).toEqual([{ source_id: box.id, slug }]);
    for (let i = 0; i < 2; i++) { await age(engine, box.id); await cleanup(engine, box); }
    expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id = $1 AND frontmatter->>'captured_at' LIKE '%ask Bob before Friday%'`, [box.id])).toEqual([{ slug }]);
  }), 120_000);

  if (mode === 'unmanaged') test('something added while a sync takes the page away keeps it', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    const read = engine.executeRaw;
    let added = false;
    engine.executeRaw = async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
      const rows = await read.apply(this, args);
      if (!added && /AS state/.test(String(args[0]))) { added = true; await read.call(this, "INSERT INTO tags (page_id, tag) SELECT id, 'keep-me' FROM pages WHERE source_id = $1 AND slug = $2", [box.id, slug]); }
      return rows;
    } as BrainEngine['executeRaw'];
    try { await box.sync([starred({ labels: ['TRASH', 'STARRED'] }), PEER]); } finally { engine.executeRaw = read; }
    expect(added).toBe(true);
    await age(engine, box.id);
    await cleanup(engine, box);
    expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
    expect(await engine.getTags(slug, { sourceId: box.id })).toContain('keep-me');
  }), 120_000);

  if (mode === 'unmanaged') test('a page whose file has an edit gbrain has not read yet is hidden, not erased', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const page = await box.only();
    const file = join(box.dir, page.source_path!);
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nWritten in the file.\n`);
    await box.sync([starred({ labels: ['TRASH', 'STARRED'] }), PEER]);
    expect((await box.rows()).map((r) => r.slug)).toEqual([page.slug]);
    expect(await box.live()).toEqual([]);
    expect(box.fileText(page)).toContain('Written in the file.');
  }), 120_000);

  for (const kept of ['mail in Gmail', 'additions']) test(`a purge of every deleted page leaves a hidden page alone and names it (${kept}), and one that names it erases it`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    if (kept === 'additions') await box.addToPage(slug);
    await box.sync([kept === 'additions' ? starred({ labels: ['TRASH', 'STARRED'] }) : promo(), PEER]);
    await age(engine, box.id);
    const cli = async (...args: string[]) => {
      const lines: string[] = [];
      const log = spyOn(console, 'log').mockImplementation((...parts) => { lines.push(parts.join(' ')); });
      try { await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, () => runPages(engine, ['purge-deleted', ...args])); } finally { log.mockRestore(); }
      return lines.join('\n');
    };
    expect(await cli('--dry-run')).toMatch(/[1-9]\d* page\(s\) hidden by a Google sync stay/);
    expect(JSON.parse(await cli('--dry-run', '--json'))).toMatchObject({ slugs: expect.not.arrayContaining([slug]), google_held: expect.arrayContaining([{ source_id: box.id, slug }]) });
    await cli('--yes');
    await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, () => purgeDeletedPagesCoordinated(engine, 72));
    expect((await box.rows()).map((row) => row.slug)).toEqual([slug]);
    await box.op('delete_page', { slug, purge: true });
    expect(await box.rows()).toEqual([]);
  }), 120_000);

  if (mode === 'unmanaged') for (const edited of [false, true]) test(`a sync under a folder claim nobody reviewed keeps every page it takes away${edited ? ', one with an edit in its file too' : ''}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug, source_path } = await box.only();
    if (edited) writeFileSync(join(box.dir, source_path!), `${readFileSync(join(box.dir, source_path!), 'utf8')}\nWritten in the file.\n`);
    const trashed = [starred({ labels: ['TRASH', 'STARRED'] }), PEER];
    await keepingDeletions(true, () => box.sync(trashed));
    const later = async () => {
      await age(engine, box.id);
      await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, () => purgeDeletedPagesCoordinated(engine, 72, { automatic: true }));
      return (await box.rows()).map((row) => row.slug);
    };
    expect(await box.live()).toEqual([]);
    expect(await later()).toEqual([slug]);
    if (edited) return;
    await box.op('restore_page', { slug, detach: true });
    await box.sync([promo(), PEER], true);
    expect(await box.live()).toEqual([]);
    await keepingDeletions(true, () => box.sync(trashed));
    expect(await later()).toEqual([slug]);
  }), 120_000);

  for (const way of ['command', 'op']) test(`a purge a person agreed to spares a hidden page that a sync gives up meanwhile (${way})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.op('put_page', { slug: 'notes/old', content: '---\ntitle: Old\ntype: note\n---\nAn old note.' });
    await box.op('delete_page', { slug: 'notes/old' });
    await box.sync([promo(), PEER]);
    await age(engine, box.id);
    const read = engine.executeRaw;
    let given = false;
    engine.executeRaw = async function (this: BrainEngine, sql: string, params?: unknown[]) {
      const rows = await read.call(this, sql, params);
      if (!given && sql.startsWith('SELECT source_id, slug FROM pages') && sql.includes('make_interval')) { given = true; await releaseHiddenGmailPages({ executeRaw: read.bind(this) } as never, box.id, [slug]); }
      return rows;
    } as typeof read;
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, async () => { await (way === 'command' ? runPages(engine, ['purge-deleted', '--older-than', '0h', '--yes']) : consentedPurgeDeletedPages(engine, 0, true)); });
    } finally { engine.executeRaw = read; log.mockRestore(); }
    expect(given).toBe(true);
    expect((await engine.executeRaw('SELECT slug FROM pages WHERE source_id = $1 AND slug = ANY($2) ORDER BY slug', [box.id, [slug, 'notes/old']]))).toEqual([{ slug }]);
  }), 120_000);

  test('a purge the owner ordered for a hidden page, held at first, is finished by the next purge', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    await box.sync([promo(), PEER]);
    await age(engine, box.id);
    const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND deleted_at IS NOT NULL', [box.id]);
    await recordOwedPurge(engine, id, randomUUID());
    await cleanup(engine, box);
    expect(await box.rows()).toEqual([]);
  }), 120_000);

  for (const [name, left, full] of LEFT)
    test(`a page whose whole thread left Gmail can be restored, then is purged (${name})`, () => each(mode, async (engine) => {
      const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
      await box.sync();
      const page = await box.only();
      await box.addToPage(page.slug);
      await box.sync(left, full);
      expect(await box.live()).toEqual([]);
      expect(box.fileText(page)).toBeNull();
      await box.op('restore_page', { slug: page.slug, ...(mode === 'unmanaged' ? { detach: true } : {}) });
      await box.expectAdditions(page.slug, mode === 'managed');
      await box.op('delete_page', { slug: page.slug });
      await age(engine, box.id);
      await cleanup(engine, box);
      expect(await box.rows()).toEqual([]);
    }), 120_000);

  test('a hidden page no longer holds a message that left Gmail, and keeps its additions', () => each(mode, async (engine) => {
    const second = promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' });
    for (const steps of [[[second]], [[promo(), second], [second]]]) {
      const box = await mailbox(engine, mode, [starred(), second], { tiers: true });
      await box.sync();
      const { slug } = await box.only();
      await box.addToPage(slug);
      for (const mail of steps) await box.sync(mail);
      expect(await box.live()).toEqual([]);
      const [hidden] = await box.rows();
      expect(hidden).toMatchObject({ slug });
      expect(hidden!.compiled_truth).toContain('Foxgloves');
      expect(hidden!.compiled_truth).not.toContain('Marigolds');
      await age(engine, box.id);
      await cleanup(engine, box);
      await box.sync([{ ...second, labels: starred().labels }]);
      const back = await box.only();
      expect(back.slug).toBe(slug);
      expect(box.fileText(back)).not.toContain('Marigolds');
      if (mode === 'unmanaged') await cleanup(engine, box); // the nightly cycle reads the facts of the page back from its text
      await box.expectAdditions(slug);
    }
  }), 120_000);

  const versions = async (engine: BrainEngine, box: { id: string }) => JSON.stringify(await engine.executeRaw('SELECT v.* FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.source_id=$1', [box.id]));

  test('a code leaves the page once text redaction is on; every earlier version stays', () => each(mode, async (engine) => {
    const coded = { body: 'Marigolds go by the gate.\nYour verification code is 482913.' };
    const own = 'My own note. Code: 791234.';
    try {
      for (const [added, stays] of [[true, true], [true, false], [false, true], [false, false]]) {
        await engine.setConfig('google.gmail.redact_credentials', 'false');
        const box = await mailbox(engine, mode, [starred(coded)], { tiers: true });
        await box.sync();
        const { slug } = await box.only();
        if (added) await box.addToPage(slug);
        if (added) await box.op('append_page', { slug, text: own, request_id: crypto.randomUUID() });
        await engine.setConfig('google.gmail.redact_credentials', 'true');
        await box.sync(stays ? [starred(coded), reply] : [promo(coded)]);
        const [page] = (await box.rows());
        expect(page!.deleted_at === null).toBe(stays!);
        expect(page!.compiled_truth).toContain('Marigolds');
        expect(page!.compiled_truth).not.toContain('482913');
        expect((await versions(engine, box)).includes(own)).toBe(added!);
        await engine.setConfig('google.gmail.redact_credentials', 'false');
        await box.sync([starred({ body: 'Marigolds go by the gate.' })]);
        expect((await box.only()).slug).toBe(slug);
        for (const who of [{}, grantee(box.id)]) expect((await shows(box, slug, '482913', who)).filter((name) => name !== 'get_versions')).toEqual([]);
        if (added) await box.expectAdditions(slug);
        await direct(engine, () => engine.deletePage(slug, { sourceId: box.id }));
      }
    } finally { await engine.setConfig('google.gmail.redact_credentials', 'false'); }
  }), 120_000);

  test('a removed message stays in the history of a page for its owner only, until prune-history clears it', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await direct(engine, () => enableBeliefLedger(engine, box.id));
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await Bun.sleep(20);
    const before = new Date().toISOString();
    await Bun.sleep(20);
    const history = async (remote: boolean) => {
      const calls: Array<[string, Record<string, unknown>]> = [['get_versions', { include_body: true }], ['get_versions', { include_body: true, diff: true, known_as_of: new Date().toISOString() }],
        ['get_versions', { known_as_of: before, include_body: true }], ['get_page', { known_as_of: before }], ['get_page', { as_of: before.slice(0, 10) }], ['get_page', {}]];
      const shown: number[] = [];
      for (const [i, [name, params]] of calls.entries()) {
        const text: string = await operationsByName[name]!.handler(box.ctx(remote), { slug, ...(params.known_as_of ? { source_id: box.id } : {}), ...params }).then((r) => JSON.stringify(r), (e) => { expect(['page_not_found', 'valid_time_undeclared']).toContain(e.code); return ''; });
        if (text.includes('Marigolds')) shown.push(i);
      }
      return shown;
    };
    for (const remote of [false, true]) expect(await history(remote)).toEqual([0, 1, 2, 3, 5]);
    const result = await box.sync([m2({ to: OWNER }), PEER]);
    expect(result).toMatchObject({ removed_mail_in_history: [slug] });
    expect(await history(false)).toEqual([0, 1, 2, 3]);
    expect(await history(true)).toEqual([]);
    expect(await withCallerAccess(grantee(box.id), () => history(true))).toEqual([]);
    const lines: string[] = [];
    printSyncResult(result as never, { write: (line: string) => lines.push(line) } as never);
    expect(lines.join('')).toContain(`history, which only you can read, on the command line: ${slug}. 'gbrain pages prune-history <slug> --keep 0'`);
    const prune = async (...args: string[]) => {
      const out: string[] = [];
      const log = spyOn(process.stdout, 'write').mockImplementation(((text: string) => out.push(text)) as never);
      try { await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, () => runPages(engine, ['prune-history', slug, '--source', box.id, '--keep', '0', '--json', ...args])); } finally { log.mockRestore(); }
      return JSON.parse(out.join('')) as { plan_hash: string };
    };
    await prune('--yes', '--expect', (await prune()).plan_hash);
    expect(await versions(engine, box)).not.toContain('Marigolds');
    expect(await history(false)).toEqual([]);
    await box.expectAdditions(slug);
  }), 120_000);

  test('a page with every addition keeps taking replies, and hides after them', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred()], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    const replies = [1, 2, 3].map((i) => promo({ id: `18ffb0000000010${i}`, ms: NOW - DAY + i * 60_000, body: `Offer number ${i}.` }));
    for (const [i] of replies.entries()) {
      await box.sync([starred(), ...replies.slice(0, i + 1)]);
      expect((await box.only()).compiled_truth).toContain(`Offer number ${i + 1}.`);
    }
    await box.expectAdditions(slug);
    await box.sync(replies);
    const [hidden] = await box.rows();
    expect(hidden!.deleted_at).not.toBeNull();
    expect(hidden!.compiled_truth).not.toContain('Marigolds');
    expect(hidden!.compiled_truth).toContain('tulips');
  }), 120_000);

  if (mode === 'unmanaged') test('a file with an edit only it holds is left in place when its page is hidden', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred()], { tiers: true });
    await box.sync();
    const page = await box.only();
    writeFileSync(join(box.dir, page.source_path!), box.fileText(page)!.replace('Marigolds go', 'My own note. Marigolds go'));
    await box.sync([promo()]);
    expect(await box.live()).toEqual([]);
    expect(box.fileText(page)).toContain('My own note.');
  }), 120_000);

  test('a page with nothing added is replaced when its first message is erased, and its text is purged with it', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const old = await box.only();
    expect(await box.sync([m2({ to: OWNER }), PEER])).not.toHaveProperty('removed_mail_in_history');
    const page = await box.only();
    expect(page.slug).not.toBe(old.slug);
    await age(engine, box.id);
    await cleanup(engine, box);
    expect((await box.rows()).map((r) => r.slug)).toEqual([page.slug]);
    expect(await engine.executeRaw("SELECT 1 FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.source_id=$1 AND v.compiled_truth LIKE '%Marigolds%'", [box.id])).toEqual([]);
  }), 120_000);

  const ADDITIONS: Record<string, (box: Awaited<ReturnType<typeof mailbox>>, slug: string, peer: string) => Promise<unknown>> = {
    fact: (box, slug) => writeSingleFact(box.ctx(false).engine, box.id, { fact: 'The owner prefers tulips', kind: 'preference', entity: slug, visibility: 'private', provenance: 'user said', remote: false } as never),
    tag: (box, slug) => box.op('add_tag', { slug, tag: 'keep-me' }),
    'dated entry': (box, slug) => box.op('add_timeline_entry', { slug, date: '2026-05-01', summary: 'Planted the beds' }),
    take: (box, slug) => box.op('takes_add', { slug, claim: 'Tulips will win the prize', kind: 'bet', holder: 'self' }),
    'edited text': async (box, slug) => box.op('append_page', { slug, text: 'My own note about the beds.', request_id: crypto.randomUUID() }),
    'link from it': (box, slug, peer) => box.op('add_link', { slug, from: slug, to: peer, link_type: 'related_to' }),
    'link to it': (box, slug, peer) => box.op('add_link', { slug: peer, from: peer, to: slug, link_type: 'related_to' }),
  };
  for (const [name, add] of Object.entries(ADDITIONS)) test(`one addition is enough to keep a page: ${name}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    const [peer] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'thread_id'=$2", [box.id, PEER.tid]);
    await add(box, slug, peer!.slug);
    await box.sync([m2({ to: OWNER }), PEER]);
    expect((await box.only()).slug).toBe(slug);
  }), 120_000);

  for (const [name, next] of [
    ['a reply', null],
    ['hiding and coming back', [promo()]],
    ['hiding and coming back without its first message', [promo()]],
    ['losing its first message', null],
  ] as Array<[string, Msg[] | null]>) test(`a page a person closed stays closed: ${name}`, () => each(mode, async (engine) => {
    for (const limit of ['readable_by: ["member:bob-example"]', 'visibility: private']) {
      const box = await mailbox(engine, mode, [starred()], { tiers: true });
      await box.sync();
      const { slug } = await box.only();
      await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', `---\n${limit}\n`) });
      const listed = limit.startsWith('readable_by');
      const closed = async () => {
        const page = await box.only();
        const read = async (who?: Partial<CallerAccess>) => (await shows(box, page.slug, 'Another offer', who)).includes('get_page');
        expect([await read(), await read(bob), await read(grantee(box.id))]).toEqual([false, listed, !listed]);
      };
      await box.sync([starred(), reply]);
      await closed();
      if (next) { await box.sync(next); expect(await box.live()).toEqual([]); }
      await box.sync(name.endsWith('first message') ? [starred({ id: M2, ms: NOW - 2 * DAY }), reply] : [starred(), reply, promo({ id: '18ffb0000000000b', ms: NOW - 60_000 })]);
      await closed();
    }
  }), 120_000);

  for (const gate of ['visibility: private', 'readable_by: ["member:bob-example"]', 'an access rule']) test(`mail that was on a closed page only is not readable on another page of its thread (${gate})`, () => each(mode, async (engine) => {
    const [a, b, c] = [m1({ to: OWNER }), m2({ to: OWNER }), m2({ id: M3, to: OWNER, ms: NOW - 3_600_000, body: 'Lilies go last.' })];
    const box = await mailbox(engine, mode, [a, b, PEER]);
    await box.sync();
    const open = (await box.only()).slug;
    if (mode === 'unmanaged') await box.op('delete_page', { slug: open });
    await box.sync([b, PEER]);
    const closed = (await box.only()).slug;
    expect(closed).not.toBe(open);
    if (gate === 'an access rule') {
      await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [box.id]);
      await engine.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'one-page', $2, ARRAY['bob-example'], 1)", [box.id, closed]);
      await direct(engine, () => engine.executeRaw('UPDATE pages SET folder_rule_ids = gbrain_access_folder_rules(source_id, slug) WHERE source_id = $1', [box.id]));
    } else await box.op('put_page', { slug: closed, content: serializePageToMarkdown((await engine.getPage(closed, { sourceId: box.id }))!, []).replace('---\n', `---\n${gate}\n`) });
    await box.sync([b, c, PEER]);
    const dana: Partial<CallerAccess> = { identity: ['member:dana-example'], owner: false, hidePrivate: true };
    /** Without the managed writer the owner deleted `open` himself, and a page someone deletes stays in a list of deleted pages. */
    const leaks = async () => (await Promise.all([open, closed].map((slug) => shows(box, slug, 'Lilies', dana)))).flat().filter((name) => mode === 'managed' || name !== 'list_pages');
    expect(await leaks()).toEqual([]);
    await box.sync([{ ...b, labels: ['TRASH'] }, { ...c, labels: ['TRASH'] }, PEER]);
    await box.op('restore_page', { slug: open });
    await box.op('add_tag', { slug: open, tag: 'keep-me' });
    for (const mail of [[b, c, PEER], [b, c, promo({ id: '18ffb0000000000c', ms: NOW - 60_000, body: 'Lilies again.' }), PEER]]) {
      await box.sync(mail);
      expect((await box.only()).compiled_truth).toContain('Lilies');
      expect(await leaks()).toEqual([]);
    }
  }), 120_000);

  for (const gate of ['a list of readers', 'an access rule', 'two access rules']) test(`mail the owner may not read stays closed to the owner on another page of its thread (${gate})`, () => each(mode, async (engine) => {
    await addMember(engine, 'alice-example');
    await addMember(engine, 'bob-example');
    await setOwner(engine, 'alice-example');
    try {
      const [a, b, c] = [m1({ to: OWNER, subject: 'Salary talk' }), m2({ to: OWNER }), m2({ id: M3, to: OWNER, ms: NOW - 3_600_000, body: 'Lilies go last.' })];
      const box = await mailbox(engine, mode, [a, b, PEER]);
      await box.sync();
      const open = (await box.only()).slug;
      if (mode === 'unmanaged') await box.op('delete_page', { slug: open });
      await box.sync([b, PEER]);
      const closed = (await box.only()).slug;
      expect(closed).not.toBe(open);
      if (gate === 'a list of readers') expect(await repairApply(engine, ['visibility', '--source', box.id, '--slug', closed, '--readers', 'bob-example', '--allow-without-owner'])).toMatchObject({ applied: 1 });
      else {
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [box.id]);
        for (const [slug, reader] of [[closed, 'member:bob-example'], ...gate === 'two access rules' ? [[open, 'member:alice-example']] : []]) {
          await engine.executeRaw('INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, $2, $3, ARRAY[$4], 1)', [box.id, `for-${reader.slice(7)}`, slug, reader]);
        }
        await direct(engine, () => engine.executeRaw('UPDATE pages SET folder_rule_ids = gbrain_access_folder_rules(source_id, slug) WHERE source_id = $1', [box.id]));
      }
      await engine.setConfig('access.restrictions_present', '1');
      await box.sync([b, c, PEER]);
      const reads = async (member: string) => {
        const who = await remoteCallerAccess(engine, undefined, [box.id], 'stdio', null, member, true);
        return withCallerAccess(who, async () => (await Promise.all([open, closed].map((slug) => operationsByName.get_page!.handler(box.ctx(true), { slug, source_id: box.id }).then((r) => JSON.stringify(r).includes('Lilies'), () => false)))).includes(true));
      };
      expect([await reads('alice-example'), await reads('bob-example')]).toEqual([false, gate !== 'two access rules']);
      await box.sync([{ ...b, labels: ['TRASH'] }, { ...c, labels: ['TRASH'] }, PEER]);
      await box.op('restore_page', { slug: open });
      await box.op('add_tag', { slug: open, tag: 'keep-me' });
      const lines: string[] = [];
      for (const mail of [[b, c, PEER], [b, c, m2({ id: '18ffb0000000000c', to: OWNER, ms: NOW - 60_000, body: 'Lilies again.' }), PEER]]) {
        printSyncResult(await box.sync(mail) as never, { write: (line: string) => lines.push(line) } as never);
        expect((await box.only()).compiled_truth).toContain('Lilies');
        expect(await reads('alice-example')).toBe(false);
      }
      expect(lines.join('')).not.toContain('everyone but you');
    } finally {
      await engine.unsetConfig('access.owner_member');
      for (const table of ['access_member_groups', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`).catch(() => {});
    }
  }), 180_000);

  test('mail that comes back while a purge runs keeps its page', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([promo({ labels: ['TRASH'] }), PEER]);
    await age(engine, box.id);
    const read = engine.executeRaw;
    let reads = 0;
    engine.executeRaw = async function (this: BrainEngine, sql: string, params?: unknown[]) {
      const rows = await read.call(this, sql, params);
      if (sql.includes('SELECT p.id FROM op_checkpoints ghp JOIN pages p ON') && ++reads === 2) {
        engine.executeRaw = read;
        await box.sync([promo(), PEER]);
      }
      return rows;
    } as typeof read;
    try {
      const purged = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
      expect([reads, purged.slugs, purged.failed]).toEqual([2, [], 0]);
    } finally { engine.executeRaw = read; }
    await box.op('restore_page', { slug, ...(mode === 'managed' ? {} : { detach: true }) });
    expect((await box.only()).compiled_truth).toContain('tulips');
  }), 120_000);

  if (mode === 'unmanaged') test('an edit saved in the file while a sync writes the page is kept', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), PEER]);
    await box.sync();
    const page = await box.only();
    const settle = gmailHistory.settleGmailHistory;
    const spy = spyOn(gmailHistory, 'settleGmailHistory').mockImplementation(async (...args) => {
      if (args[2] === page.slug) writeFileSync(join(box.dir, page.source_path!), `${box.fileText(page)}\nOnly written on disk.\n`);
      return settle(...args);
    });
    try { await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), PEER]).catch(() => {}); } finally { spy.mockRestore(); }
    expect(box.fileText(page)).toContain('Only written on disk.');
    await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), PEER]).catch(() => {});
    expect(box.fileText(page)).toContain('Only written on disk.');
  }), 120_000);

  test('a page under an access rule for it alone keeps its address when its first message is erased', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [box.id]);
    await engine.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'one-page', $2, ARRAY['bob-example'], 1)", [box.id, slug]);
    await box.sync([m2({ to: OWNER }), PEER]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    expect(page.compiled_truth).not.toContain('Marigolds');
  }), 120_000);

  test('mail that comes back from trash keeps its hidden page and additions, also when the thread still gets no page', () => each(mode, async (engine) => {
    for (const hiddenBefore of [true, false]) {
      const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
      await box.sync();
      const { slug } = await box.only();
      await box.addToPage(slug);
      if (hiddenBefore) await box.sync([promo(), PEER]);
      await box.sync([promo({ labels: ['TRASH'] }), PEER]);
      await box.sync([promo(), PEER]);
      await age(engine, box.id);
      await cleanup(engine, box);
      expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
      await box.sync([starred(), PEER]);
      if (mode === 'unmanaged') await cleanup(engine, box); // the nightly cycle reads the facts of the page back from its text
      await box.expectAdditions(slug);
    }
  }), 120_000);

  test('a version closed to readers stays closed when private pages are open to remote readers', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([m2({ to: OWNER }), PEER]);
    expect((await box.only()).slug).toBe(slug);
    const history = async () => {
      const found: string[] = [];
      for (const [name, params] of [['get_versions', { include_body: true }], ['get_versions', {}], ['get_page', { as_of: new Date(NOW - DAY).toISOString().slice(0, 10) }], ['get_write_attribution', { versions: true, source_id: box.id }]] as const) {
        const result = await operationsByName[name]!.handler(box.ctx(true), { slug, ...params }).catch((e) => { expect(['page_not_found', 'valid_time_undeclared']).toContain(e.code); return []; });
        const listed = Array.isArray(result) ? result : (result as { versions?: unknown[] }).versions ?? [];
        if (listed.length > 0 || JSON.stringify(result).includes('Marigolds')) found.push(name);
      }
      return found;
    };
    expect(await withEnv({ ...env, GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, history)).toEqual([]);
    await engine.setConfig('search.remote_private_pages', 'visible');
    try { expect(await history()).toEqual([]); } finally { await engine.setConfig('search.remote_private_pages', 'hidden'); }
  }), 120_000);

  test('a list of versions at a recorded time leaves out the closed ones', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await direct(engine, () => enableBeliefLedger(engine, box.id));
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await Bun.sleep(20);
    const list = async (remote: boolean) => ((await operationsByName.get_versions!.handler(box.ctx(remote), { slug, source_id: box.id, known_as_of: new Date().toISOString() })) as { versions: Array<Record<string, unknown>> }).versions;
    const [first] = await list(true);
    expect(first).toMatchObject({ slug, body: 'live' });
    for (const key of ['title', 'frontmatter', 'tags']) expect(first).not.toHaveProperty(key);
    await box.sync([m2({ to: OWNER }), PEER]);
    expect((await box.only()).slug).toBe(slug);
    await Bun.sleep(20);
    const local = await list(false);
    expect(local.length).toBeGreaterThan(1);
    expect((await list(true)).map((v) => v.event_id)).toEqual([local[0]!.event_id]);
  }), 120_000);

  test('an older gbrain on the same database does not show a removed message at a recorded time', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' }), PEER], { tiers: true });
    await direct(engine, () => enableBeliefLedger(engine, box.id));
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    const left = promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.', labels: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'] });
    await box.sync([promo(), { ...left, labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }, PEER]);
    await box.sync([starred(), left, PEER]);
    /** The body of every interval that the event's own visibility and the page's readers let a remote caller read, which is all an older gbrain asks. */
    const shown = async () => {
      await Bun.sleep(20);
      const read = await readPageAtTime(engine, { sourceId: box.id, slug, at: new Date(), history: true });
      const open = await Promise.all(read.intervals.map((i) => remoteMayRead(engine, read.page_id, i)));
      return { all: JSON.stringify(read.intervals), open: JSON.stringify(read.intervals.filter((_, n) => open[n])) };
    };
    expect((await shown()).open).toContain('Marigolds');
    await box.sync([left, PEER]);
    expect((await box.only()).slug).toBe(slug);
    const { all, open } = await shown();
    expect(all).toContain('Marigolds');
    expect(open).not.toContain('Marigolds');
    expect(open).toContain('Foxgloves');
  }), 120_000);

  test('closing a version marks the brain as holding lists of readers, which an older gbrain asks when private pages are open', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await engine.unsetConfig('access.restrictions_present');
    await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), reply2, PEER]);
    expect(await engine.getConfig('access.restrictions_present')).toBeNull();
    await box.sync([m2({ to: OWNER }), reply2, PEER]);
    expect(await engine.getConfig('access.restrictions_present')).toBe('1');
  }), 120_000);

  /** The stored readers of a page, the key that says they are set aside, and whether it is deleted. */
  const stored = async (engine: BrainEngine, box: { id: string }, slug: string) => {
    const [row] = await engine.executeRaw<{ readers: string | null; aside: boolean; deleted: boolean }>(`SELECT (frontmatter->'readable_by')::text AS readers, frontmatter ? 'readers_set_aside' AS aside, deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2`, [box.id, slug]);
    const readers = row!.readers === null ? null : (JSON.parse(row!.readers) as string[]).map((r) => r.includes(':') ? r : `member:${r}`);
    const list = readers && readers.filter((r) => !r.startsWith('member:set-aside.'));
    expect((readers?.length ?? 0) - (list?.length ?? 0)).toBe(row!.aside ? 1 : 0); // the name that tells gbrain's closed list from one a person chose
    return { ...row!, readers: list };
  };
  const ownerAndBob = ['member:alice-example', 'member:bob-example'];
  /** A saved page with an addition and `readable_by: readers`, on a brain with two members; hidden by a sync afterwards. */
  const hiddenWith = async (engine: BrainEngine, readers: string[] | null) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    if (readers && mode === 'managed') expect(await repairApply(engine, ['visibility', '--source', box.id, '--slug', slug, '--readers', readers.map((r) => r.slice('member:'.length)).join(','), '--allow-without-owner'])).toMatchObject({ applied: 1 });
    else if (readers) {
      // `put_page` would add the owner to a list without him.
      await direct(engine, () => engine.executeRaw('UPDATE pages SET frontmatter = frontmatter || jsonb_build_object($3::text, $4::text::jsonb) WHERE source_id = $1 AND slug = $2', [box.id, slug, 'readable_by', JSON.stringify(readers)]));
      const page = (await engine.getPage(slug, { sourceId: box.id }))!;
      writeFileSync(join(box.dir, page.source_path!), serializePageToMarkdown(page, await engine.getTags(slug, { sourceId: box.id })));
    }
    expect(await stored(engine, box, slug)).toEqual({ readers, aside: false, deleted: false });
    await box.sync([promo(), PEER]);
    expect((await stored(engine, box, slug)).deleted).toBe(true);
    return { box, slug };
  };
  const members = async (engine: BrainEngine, owner: string | null, run: () => Promise<void>) => {
    try {
      for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
      if (owner) await setOwner(engine, owner);
      await run();
    } finally {
      await engine.unsetConfig('access.owner_member');
      for (const table of ['access_member_groups', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`).catch(() => {});
    }
  };
  const restore = (box: Awaited<ReturnType<typeof mailbox>>, slug: string) => box.op('restore_page', { slug, ...(mode === 'unmanaged' ? { detach: true } : {}) }) as Promise<{ readers_lost?: { message: string } }>;

  /** What `restore_page` of an older gbrain does: it brings the page back as it is stored. */
  const olderRestore = async (engine: BrainEngine, box: { id: string; dir: string }, slug: string) => {
    await direct(engine, () => engine.executeRaw('UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug = $2', [box.id, slug]));
    const page = (await engine.getPage(slug, { sourceId: box.id }))!;
    writeFileSync(join(box.dir, page.source_path!), serializePageToMarkdown(page, await engine.getTags(slug, { sourceId: box.id })));
  };

  test('mail someone removed is closed to every reader but the owner, and a restore gives the readers back', () => each(mode, (engine) => members(engine, 'alice-example', async () => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    const everyone: Array<Partial<CallerAccess> | undefined> = [undefined, bob, grantee(box.id)];
    const live = ['get_page', 'get_page+include_deleted'];
    for (const who of everyone) expect(await shows(box, slug, 'Marigolds', who)).toEqual(live);
    await box.op('add_tag', { slug, tag: 'keep-me' });
    await box.sync([m1({ to: OWNER, labels: ['TRASH'] }), PEER]);
    expect(await box.live()).toEqual([]);
    for (const who of everyone) expect(await shows(box, slug, 'Marigolds', who)).toEqual([]);
    expect(await shows(box, slug, 'Marigolds', { identity: ['member:alice-example'], owner: true, hidePrivate: true })).toEqual(expect.arrayContaining(['get_page+include_deleted', 'list_pages']));
    expect(JSON.stringify(await operationsByName.get_page!.handler(box.ctx(false), { slug, include_deleted: true, source_id: box.id }))).toContain('Marigolds');
    await box.op('restore_page', { slug, ...(mode === 'unmanaged' ? { detach: true } : {}) });
    for (const who of everyone) expect((await shows(box, slug, 'Marigolds', who)).filter((name) => name !== 'get_versions')).toEqual(live);
  })), 120_000);

  for (const owner of ['alice-example', null]) test(`the readers of a page are set aside while it is hidden, and come back with it (${owner ? 'owner set' : 'no owner'})`, () => each(mode, async (engine) => {
    await members(engine, owner, async () => {
      for (const readers of [null, ownerAndBob, ['member:bob-example']]) for (const back of ['sync', 'restore', 'hidden twice'] as const) {
        const { box, slug } = await hiddenWith(engine, readers);
        const ownerRead = owner !== null && (readers === null || readers.includes('member:alice-example'));
        const closed = { readers: ownerRead ? ['member:alice-example'] : [], aside: true, deleted: true };
        expect(await stored(engine, box, slug)).toEqual(closed);
        if (back === 'hidden twice') {
          await box.sync([promo({ labels: ['TRASH'] }), promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' }), PEER]);
          expect((await box.rows())[0]!.compiled_truth).toContain('Foxgloves');
          expect(await stored(engine, box, slug)).toEqual(closed);
        }
        await age(engine, box.id);
        await cleanup(engine, box);
        if (back === 'restore') expect(await restore(box, slug)).not.toHaveProperty('readers_lost');
        else expect(await box.sync([starred({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' }), PEER])).not.toHaveProperty('readers_lost');
        expect(await stored(engine, box, slug)).toEqual({ readers, aside: false, deleted: false });
        if (mode === 'unmanaged' && back !== 'restore') await cleanup(engine, box); // the nightly cycle reads the facts of the page back from its text
        if (mode === 'managed' || back !== 'restore') await box.expectAdditions(slug);
      }
    });
  }), 240_000);

  for (const damage of ['the record is gone', 'the list is gone', 'the list is no list', 'the record is for another time'] as const) test(`a page whose set aside readers can not be read stays closed to everyone but the owner, and is named (${damage})`, () => each(mode, async (engine) => {
    await members(engine, 'alice-example', async () => {
      for (const readers of [null, ownerAndBob]) for (const back of ['sync', 'restore', 'hidden twice'] as const) {
        const { box, slug } = await hiddenWith(engine, readers);
        const at = "op = 'google-hidden-page' AND completed_keys->0->>'source_id' = $1";
        await engine.executeRaw(damage === 'the record is gone' ? `DELETE FROM op_checkpoints WHERE ${at}`
          : `UPDATE op_checkpoints SET completed_keys = ${damage === 'the list is gone' ? "completed_keys #- '{0,readers}'" : damage === 'the list is no list' ? "jsonb_set(completed_keys #- '{0,readers,kept}', '{0,readers,listed}', 'true')" : "jsonb_set(completed_keys, '{0,readers,token}', '\"other\"')"} WHERE ${at}`, [box.id]);
        const other = { id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' };
        if (back === 'hidden twice') await box.sync([promo({ labels: ['TRASH'] }), promo(other), PEER]);
        if (back === 'hidden twice') expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: true, deleted: true });
        if (back === 'restore') {
          expect((await restore(box, slug)).readers_lost?.message).toContain(`gbrain repair visibility --source ${box.id} --slug ${slug} --readers`);
          expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: true, deleted: false });
        }
        const result = await box.sync([starred(other), PEER]);
        expect(result).toMatchObject({ readers_lost: [{ source_id: box.id, slug }] });
        const lines: string[] = [];
        printSyncResult(result as never, { write: (line: string) => lines.push(line) } as never);
        expect(lines.join('')).toContain(`${slug} is back, but the list of readers it had could not be read, so it stays closed to everyone but the brain's owner. To say who may read it: gbrain repair visibility --source ${box.id} --slug ${slug} --readers`);
        expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: false, deleted: false });
        expect(await box.sync([starred(other), starred({ id: M3, ms: NOW - DAY, body: 'Another offer.' }), PEER])).not.toHaveProperty('readers_lost');
        expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: false, deleted: false });
      }
    });
  }), 240_000);

  test('readers the owner sets while a page is hidden win over the ones it had', () => each(mode, async (engine) => {
    await members(engine, 'alice-example', async () => {
      for (const readers of [null, ownerAndBob]) for (const chosen of [['member:bob-example'], null]) for (const back of ['sync', 'restore'] as const) {
        const { box, slug } = await hiddenWith(engine, readers);
        await direct(engine, () => engine.executeRaw(`UPDATE pages SET frontmatter = CASE WHEN $3::text IS NULL THEN frontmatter - 'readable_by' ELSE jsonb_set(frontmatter, '{readable_by}', $3::text::jsonb) END WHERE source_id = $1 AND slug = $2`, [box.id, slug, chosen && JSON.stringify(chosen)]));
        if (back === 'restore') await restore(box, slug); else await box.sync([starred(), PEER]);
        expect(await stored(engine, box, slug)).toEqual({ readers: chosen, aside: false, deleted: false });
      }
    });
  }), 240_000);

  test('a page an older gbrain restores stays closed until the next sync writes it', () => each(mode, async (engine) => {
    await members(engine, 'alice-example', async () => {
      for (const readers of [null, ownerAndBob]) for (const next of ['live', 'hidden again'] as const) {
        const { box, slug } = await hiddenWith(engine, readers);
        await olderRestore(engine, box, slug);
        await cleanup(engine, box);
        expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: true, deleted: false });
        if (next === 'hidden again') await box.sync([promo(), PEER]);
        expect(await box.sync([starred(), starred({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' }), PEER])).not.toHaveProperty('readers_lost');
        expect(await stored(engine, box, slug)).toEqual({ readers, aside: false, deleted: false });
      }
    });
  }), 240_000);

  test('a page the owner keeps to himself after an older gbrain restored it stays his alone', () => each(mode, async (engine) => {
    await members(engine, 'alice-example', async () => {
      for (const readers of [null, ownerAndBob]) for (const next of ['live', 'hidden again'] as const) {
        const { box, slug } = await hiddenWith(engine, readers);
        await olderRestore(engine, box, slug);
        expect(await repairApply(engine, ['visibility', '--source', box.id, '--slug', slug, '--readers', 'alice-example'])).toMatchObject({ applied: 1 });
        if (next === 'hidden again') await box.sync([promo(), PEER]);
        expect(await box.sync([starred(), starred({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' }), PEER])).not.toHaveProperty('readers_lost');
        expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: false, deleted: false });
        expect(await shows(box, slug, 'Foxgloves', bob)).toEqual([]);
      }
    });
  }), 240_000);

  for (const left of ['by a list that was lost', 'by someone who wrote it'] as const) test(`a page is closed while it is hidden although the key of a closed list is on it (${left})`, () => each(mode, async (engine) => {
    await members(engine, 'alice-example', async () => {
      const lost = left === 'by a list that was lost';
      const { box, slug } = await hiddenWith(engine, null);
      if (lost) await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'google-hidden-page' AND completed_keys->0->>'source_id' = $1", [box.id]);
      if (lost) expect(await restore(box, slug)).toHaveProperty('readers_lost');
      else await box.sync([starred(), PEER]);
      if (lost) expect(await repairApply(engine, ['visibility', '--source', box.id, '--slug', slug, '--readers', 'none'])).toMatchObject({ applied: 1 });
      else await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', '---\nreaders_set_aside: made-up\n') });
      expect(await engine.executeRaw(`SELECT frontmatter->>'readers_set_aside' IS NOT NULL AS key, frontmatter->'readable_by' AS readers FROM pages WHERE source_id = $1 AND slug = $2`, [box.id, slug])).toEqual([{ key: true, readers: null }]);
      await box.sync([promo(), PEER]);
      expect(await stored(engine, box, slug)).toEqual({ readers: ['member:alice-example'], aside: true, deleted: true });
      expect(await box.sync([starred(), PEER])).not.toHaveProperty('readers_lost');
      expect(await stored(engine, box, slug)).toEqual({ readers: null, aside: false, deleted: false });
    });
  }), 240_000);

  test('a page the owner erased while it was hidden does not come back with its mail', () => each(mode, async (engine) => {
    await members(engine, 'alice-example', async () => {
      const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
      await box.sync();
      const { slug } = await box.only();
      await box.sync([promo(), PEER]);
      expect((await stored(engine, box, slug)).deleted).toBe(true);
      await box.op('delete_page', { slug, purge: true });
      await box.sync([starred(), PEER]);
      expect(await box.rows()).toEqual([]);
    });
  }), 120_000);

  test('an older gbrain that clears old records from the same database does not free a hidden page', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.sync([promo(), PEER]);
    const records = async () => (await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='google-hidden-page' AND completed_keys->0->>'source_id'=$1", [box.id])).length;
    for (const mail of [[starred({ labels: ['TRASH', 'STARRED'] }), PEER], [promo(), PEER]]) {
      await age(engine, box.id);
      await engine.executeRaw("DELETE FROM op_checkpoints WHERE updated_at < now() - interval '7 days'");
      expect(await records()).toBe(1);
      await box.sync(mail);
    }
    await box.sync([starred(), PEER]);
    expect((await box.only()).slug).toBe(slug);
    await purgeStaleCheckpoints(engine, 7);
    expect(await records()).toBe(0);
  }), 120_000);

  test('the purge of an older gbrain on the same database leaves a hidden page alone', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    // What v0.60.330.0 and later leave out of their automatic purge, and which records their weekly cleanup keeps.
    const kept = `EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = 'sync-delete-tombstone' AND sdt.fingerprint = p.id::text AND p.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM pages tw WHERE tw.source_id = p.source_id AND tw.deleted_at IS NULL AND tw.content_hash = p.content_hash)`;
    const older = async () => (await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.deleted_at < now() - interval '72 hours' AND NOT (${kept})`, [box.id])).map((r) => r.slug);
    for (const mail of [[promo(), PEER], [starred({ labels: ['TRASH', 'STARRED'] }), PEER], [promo(), PEER]]) {
      await box.sync(mail);
      await age(engine, box.id);
      expect(await older()).toEqual([]);
    }
    await box.sync([starred(), PEER]);
    await box.sync([starred({ labels: ['TRASH', 'STARRED'] }), PEER]);
    await age(engine, box.id);
    expect(await older()).toEqual([]);
    const bare = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await bare.sync();
    await bare.sync([starred({ labels: ['TRASH', 'STARRED'] }), PEER]);
    await age(engine, bare.id);
    box.id = bare.id;
    expect(await older()).toEqual(mode === 'managed' ? [slug] : []);
  }), 120_000);

  test('a page whose address names a removed message stays open to the same readers, and the owner can close it', () => each(mode, async (engine) => {
    await addMember(engine, 'alice-example');
    await addMember(engine, 'bob-example', { groups: [] });
    try {
      for (const owner of ['alice-example', null]) for (const limit of [null, 'readable_by: ["member:alice-example", "member:bob-example"]']) {
        if (owner) await setOwner(engine, owner); else await engine.unsetConfig('access.owner_member');
        const box = await mailbox(engine, mode, [m1({ to: OWNER, subject: 'Salary talk' }), m2({ to: OWNER, subject: 'Garden plan' }), PEER]);
        await box.sync();
        const { slug } = await box.only();
        expect(slug).toContain('-salary-talk-');
        await box.addToPage(slug);
        if (limit) await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', `---\n${limit}\n`) });
        /** Who gets the page over MCP: the owner's connection, another member's, one bound to nobody, and one with a grant for private pages. */
        const readers = async () => {
          const found: string[] = [];
          for (const [name, member, granted] of [['alice', 'alice-example'], ['bob', 'bob-example'], ['unbound'], ['granted', undefined, [box.id]]] as Array<[string, string?, string[]?]>) {
            const who = await remoteCallerAccess(engine, undefined, granted, 'stdio', null, member, true);
            const seen = await withCallerAccess(who, async () => [await operationsByName.get_page!.handler(box.ctx(true), { slug, source_id: box.id }).then((r) => JSON.stringify(r), () => ''),
              JSON.stringify(await operationsByName.list_pages!.handler(box.ctx(true), { type: 'email', source_id: box.id })), JSON.stringify(await operationsByName.find_pages!.handler(box.ctx(true), { pattern: '*salary*', source_id: box.id }))].map((text) => text.includes(slug)));
            expect(new Set(seen).size).toBe(1);
            if (seen[0]) found.push(name);
          }
          return found;
        };
        const before = limit ? ['alice', 'bob'] : ['alice', 'bob', 'unbound', 'granted'];
        expect(await readers()).toEqual(before);
        const result = await box.sync([m2({ to: OWNER, subject: 'Garden plan' }), PEER]);
        expect((await box.only()).slug).toBe(slug);
        expect(await readers()).toEqual(before);
        await box.expectAdditions(slug);
        const lines: string[] = [];
        printSyncResult(result as never, { write: (line: string) => lines.push(line) } as never);
        const close = ['repair', 'visibility', '--source', box.id, '--slug', slug, '--readers', owner ?? (limit ? '<members>' : '<you>')];
        expect(lines.join('')).toContain(`${slug} stays open: its address still names a message that was removed from Gmail. Everyone who can read the page can see that.`);
        expect(lines.join('')).toContain(`gbrain ${close.join(' ')}`);
        expect(lines.join('').includes('gbrain access owner set <you>')).toBe(!owner && !limit);
        if (owner) {
          // A tag added to the database only makes the file differ on a brain without the managed writer, so the command declines there.
          if (mode === 'managed') expect(await repairApply(engine, close.slice(1))).toMatchObject({ applied: 1 });
          else {
            expect(await repairApply(engine, close.slice(1))).toMatchObject({ applied: 0, declined: { source_changed: 1 } });
            const page = (await engine.getPage(slug, { sourceId: box.id }))!;
            await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, frontmatter: { ...page.frontmatter, readable_by: ['member:alice-example'] } }, await engine.getTags(slug, { sourceId: box.id })) });
          }
        }
        expect(await readers()).toEqual(owner ? ['alice'] : before);
        expect(await box.sync([m2({ to: OWNER, subject: 'Garden plan' }), reply2, PEER])).not.toHaveProperty('removed_mail_on_page');
        expect((await box.only()).compiled_truth).toContain('Tulips too.');
        expect(await readers()).toEqual(owner ? ['alice'] : before);
      }
    } finally {
      await engine.unsetConfig('access.owner_member');
      for (const table of ['access_member_groups', 'access_members']) await engine.executeRaw(`DELETE FROM ${table}`).catch(() => {});
    }
  }), 240_000);

  test('a page whose address names a removed message stays open on a brain with one user, and the sync names it once', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER, subject: 'Salary talk' }), m2({ to: OWNER, subject: 'Garden plan' }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    const result = await box.sync([m2({ to: OWNER, subject: 'Garden plan' }), PEER]);
    expect(result).toMatchObject({ removed_mail_on_page: [{ slug, where: 'address', closed: false }] });
    const lines: string[] = [];
    printSyncResult(result as never, { write: (line: string) => lines.push(line) } as never);
    expect(lines.join('')).toContain(`${slug} stays open: its address still names a message that was removed from Gmail. Everyone who can read the page can see that.`);
    expect((await box.only()).slug).toBe(slug);
    expect(await shows(box, slug, 'Foxgloves')).toContain('get_page');
    expect(await box.sync([m2({ to: OWNER, subject: 'Garden plan' }), reply2, PEER])).not.toHaveProperty('removed_mail_on_page');
  }), 120_000);

  /** A person rewrites the stored page: text above, inside and below the mail, a new title, a field of their own, and a line in the timeline without a date. */
  const write = async (engine: BrainEngine, box: Awaited<ReturnType<typeof mailbox>>, slug: string, remote = false) => {
    const page = (await engine.getPage(slug, { sourceId: box.id }))!;
    const body = page.compiled_truth.replace('Foxgloves go by the wall.', 'Foxgloves go by the wall.\n\nMy note: ask about the wall first.').replace('\n## ', '\nRead this before you call.\n\n## ');
    await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, title: 'The wall question', frontmatter: { ...page.frontmatter, project: 'north garden' }, compiled_truth: `${body}\n\n## Plan\n\n- order bricks\n- order bricks`,
      timeline: `${page.timeline}\nStill open after the call.\n- **2026-05-02** Ask about the hedge\n\n### 2026-05-03 The hedge was cut`.trim() }, await engine.getTags(slug, { sourceId: box.id })) }, remote);
  };
  const OWN = ['Read this before you call.', 'My note: ask about the wall first.', '## Plan', '- order bricks', 'title: The wall question', 'project: north garden', '- **2026-05-02** Ask about the hedge', '### 2026-05-03 The hedge was cut'];
  const count = (text: string, part: string) => text.split(part).length - 1;

  test('text a person saved on the page stays through every later sync', () => each(mode, async (engine) => {
    for (const added of [true, false]) {
      const mail = [m1({ to: OWNER }), m2({ to: OWNER })];
      const box = await mailbox(engine, mode, [...mail, PEER]);
      await box.sync();
      const { slug } = await box.only();
      if (added) await box.addToPage(slug);
      await write(engine, box, slug);
      for (const next of [[...mail, reply2], [...mail, reply2], [...mail, reply2, m2({ id: '18ffb00000000004', ms: NOW - 3_600_000, to: OWNER, body: 'Bricks came.' })]]) {
        await box.sync([...next, PEER], true);
        const page = await box.only();
        const [, notes] = page.compiled_truth.split('## Notes added to this page');
        for (const text of OWN) expect([text, count(notes!, text)]).toEqual([text, text === '- order bricks' ? 2 : 1]);
        expect(count(page.compiled_truth, '## Notes added to this page')).toBe(1);
        expect(count((await engine.getTimeline(slug, { sourceId: box.id })).map((e) => JSON.stringify(e)).join('') + page.compiled_truth + ((await engine.getPage(slug, { sourceId: box.id }))!.timeline ?? ''), 'Still open after the call.')).toBeGreaterThan(0);
        for (const text of ['Marigolds go by the gate.', 'Foxgloves go by the wall.', 'Attachments:']) expect(notes).not.toContain(text);
        for (const text of ['Marigolds go by the gate.', 'Tulips too.']) expect(count(page.compiled_truth, text)).toBe(1);
        expect(box.fileText(page)).toContain('My note: ask about the wall first.');
      }
      expect((await box.only()).compiled_truth).toContain('Bricks came.');
      if (added) await box.expectAdditions(slug);
      const page = (await engine.getPage(slug, { sourceId: box.id }))!;
      await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, compiled_truth: page.compiled_truth.replace('My note: ask about the wall first.', 'My note: solved.') }, await engine.getTags(slug, { sourceId: box.id })) });
      await box.sync([...mail, m2({ id: '18ffb00000000005', ms: NOW - 60_000, to: OWNER, body: 'All done.' }), PEER]);
      const text = (await box.only()).compiled_truth;
      expect(text).toContain('My note: solved.');
      expect(text).not.toContain('ask about the wall first');
      expect(text).toContain('All done.');
    }
  }), 240_000);

  for (const hiddenFirst of [false, true]) test(`text a person saved keeps its page when the mail is removed after later syncs moved it${hiddenFirst ? ', and the page was hidden in between' : ''}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    const page = (await engine.getPage(slug, { sourceId: box.id }))!;
    await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, compiled_truth: page.compiled_truth.replace('Marigolds go by the gate.', 'Marigolds go by the gate.\n\nMy note: ask about the wall first.') }, await engine.getTags(slug, { sourceId: box.id })) });
    await box.sync([starred(), starred({ id: M2, ms: NOW - 2 * DAY, body: 'Second offer.' }), PEER]);
    expect((await box.only()).compiled_truth).toContain('My note: ask about the wall first.');
    if (hiddenFirst) {
      await box.sync([promo(), promo({ id: M2, ms: NOW - 2 * DAY, body: 'Second offer.' }), PEER]);
      await box.sync([promo({ labels: ['TRASH'] }), promo({ id: M2, ms: NOW - 2 * DAY, body: 'Second offer.' }), PEER]);
      expect(await box.live()).toEqual([]);
      expect(await box.rows()).toHaveLength(1);
    }
    const result = await box.sync([promo({ labels: ['TRASH'] }), promo({ id: M2, ms: NOW - 2 * DAY, body: 'Second offer.', labels: ['TRASH'] }), PEER]);
    expect(result.kept_for_additions).toEqual([{ source_id: box.id, slug }]);
    await age(engine, box.id);
    await cleanup(engine, box);
    const [kept, ...others] = await box.rows();
    expect(others).toEqual([]);
    expect(kept!.compiled_truth).toContain('My note: ask about the wall first.');
  }), 120_000);

  for (const line of ['- **2026-05-04** | Call — Seeds arrived', '### 2026-05-04 — Seeds arrived']) test(`a dated line a person typed into the timeline stays through later syncs (${line.slice(0, 3).trim()})`, () => each(mode, async (engine) => {
    const mail = [m1({ to: OWNER }), m2({ to: OWNER })];
    const box = await mailbox(engine, mode, [...mail, PEER]);
    await box.sync();
    const { slug } = await box.only();
    const page = (await engine.getPage(slug, { sourceId: box.id }))!;
    await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, timeline: line }, await engine.getTags(slug, { sourceId: box.id })) });
    if (mode === 'unmanaged') writeFileSync(join(box.dir, page.source_path!), serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []));
    for (const next of [[...mail, reply2], [...mail, reply2, m2({ id: '18ffb00000000004', ms: NOW - 3_600_000, to: OWNER, body: 'Bricks came.' })]]) {
      await box.sync([...next, PEER]);
      const saved = (await engine.getPage(slug, { sourceId: box.id }))!;
      const entries = (await engine.getTimeline(slug, { sourceId: box.id })).map((e) => e.summary);
      expect(`${saved.compiled_truth}\n${saved.timeline}\n${entries.join('\n')}`).toContain('Seeds arrived');
    }
    expect((await box.sync([...mail.map((m) => ({ ...m, labels: ['TRASH'] })), { ...reply2, labels: ['TRASH'] }, PEER])).kept_for_additions).toEqual([{ source_id: box.id, slug }]);
  }), 120_000);

  test('text a person saved comes back with a hidden page, and holds nothing of a message that was removed', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await write(engine, box, slug);
    await box.sync([promo(), PEER]);
    expect(await box.live()).toEqual([]);
    await age(engine, box.id);
    await cleanup(engine, box);
    const later = starred({ id: M3, ms: NOW - 3_600_000, body: 'Another offer.' });
    await box.sync([later, PEER]);
    const page = await box.only();
    expect(page.slug).toBe(slug);
    for (const text of OWN.slice(0, 1)) expect(page.compiled_truth).toContain(text);
    expect(page.compiled_truth).toContain('- order bricks');
    expect(page.compiled_truth).not.toContain('Marigolds');
    for (const who of [{}, grantee(box.id)]) expect(await shows(box, slug, 'Marigolds', who)).toEqual([]);
  }), 120_000);

  test('a page stays open, and is named, when text a person saved may quote a removed message', () => each(mode, async (engine) => {
    try {
      for (const members of [false, true]) {
        if (members) { await addMember(engine, 'alice-example'); await addMember(engine, 'bob-example'); await setOwner(engine, 'alice-example'); }
        const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
        await box.sync();
        const { slug } = await box.only();
        const page = (await engine.getPage(slug, { sourceId: box.id }))!;
        await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, compiled_truth: page.compiled_truth.replace('Marigolds go by the gate.', 'Marigolds go by the gate. (ask Bob)') }, []) });
        const reads = async (member?: string) => withCallerAccess(await remoteCallerAccess(engine, undefined, [box.id], 'stdio', null, member, true), () => operationsByName.get_page!.handler(box.ctx(true), { slug, source_id: box.id }).then((r) => JSON.stringify(r).includes('ask Bob'), () => false));
        const readers = members ? ['alice-example', 'bob-example', undefined] : [undefined];
        for (const member of readers) expect(await reads(member)).toBe(true);
        expect(await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), reply2, PEER])).not.toHaveProperty('removed_mail_on_page');
        for (const member of readers) expect(await reads(member)).toBe(true);
        expect(await box.sync([m2({ to: OWNER }), reply2, PEER])).toMatchObject({ removed_mail_on_page: [{ slug, where: 'text', closed: false, owner: members ? 'alice-example' : null }] });
        expect(await Promise.all(readers.map(reads))).toEqual(readers.map(() => true));
        expect(await box.sync([m2({ to: OWNER }), reply2, m2({ id: '18ffb00000000004', ms: NOW - 3_600_000, to: OWNER, body: 'Bricks came.' }), PEER])).not.toHaveProperty('removed_mail_on_page');
        expect(await Promise.all(readers.map(reads))).toEqual(readers.map(() => true));
      }
    } finally {
      await engine.unsetConfig('access.owner_member');
      await engine.executeRaw('DELETE FROM access_members');
    }
  }), 240_000);

  test('a page stored before gbrain recorded who wrote its text keeps nothing of a removed message as text a person saved', () => each(mode, async (engine) => {
    for (const added of [false, true]) for (const synced of [1, 2]) {
      const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
      await box.sync();
      if (synced === 2) await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), m2({ id: '18ffb00000000004', ms: NOW - 2 * DAY, to: OWNER, body: 'Bricks came.' }), PEER]);
      const { slug } = await box.only();
      if (added) await box.addToPage(slug);
      await direct(engine, async () => {
        for (const table of ['page_versions', 'pages']) await engine.executeRaw(`UPDATE ${table} SET write_origin = NULL WHERE ${table === 'pages' ? 'id' : 'page_id'} IN (SELECT id FROM pages WHERE source_id = $1)`, [box.id]);
        await engine.executeRaw('UPDATE pages SET content_author = NULL, content_author_hash = $2 WHERE source_id = $1', [box.id, EXACT_AUTHOR_MARK]);
        expect(await engine.executeRaw('SELECT DISTINCT write_origin, content_author FROM pages WHERE source_id = $1', [box.id])).toEqual([{ write_origin: null, content_author: null }]);
      });
      expect(await box.sync([m2({ to: OWNER }), reply2, PEER])).not.toHaveProperty('removed_mail_on_page');
      const page = await box.only();
      expect(page.compiled_truth).toContain('Tulips too.');
      for (const text of ['Marigolds', '## Notes added to this page']) expect(page.compiled_truth).not.toContain(text);
      if (added) await box.expectAdditions(slug);
    }
  }), 240_000);

  test('text a person saved stays on a page whose earlier versions are gone or do not say who wrote them', () => each(mode, async (engine) => {
    for (const history of ['unmarked', 'gone']) {
      const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
      await box.sync();
      const { slug } = await box.only();
      await box.addToPage(slug);
      await write(engine, box, slug);
      const page = (await engine.getPage(slug, { sourceId: box.id }))!;
      if (mode === 'unmanaged') writeFileSync(join(box.dir, page.source_path!), serializePageToMarkdown(page, await engine.getTags(slug, { sourceId: box.id })));
      await direct(engine, async () => {
        await engine.executeRaw('UPDATE page_versions SET write_origin = NULL WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)', [box.id, slug]);
        if (history === 'gone') await engine.executeRaw('DELETE FROM page_versions WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)', [box.id, slug]);
        if (history === 'gone') await engine.executeRaw('UPDATE pages SET version_history_gap_at = now() WHERE source_id = $1 AND slug = $2', [box.id, slug]);
      });
      for (const mail of [[m1({ to: OWNER }), m2({ to: OWNER }), reply2, PEER], [m2({ to: OWNER }), reply2, PEER]]) {
        await box.sync(mail);
        const [text, notes] = (await box.only()).compiled_truth.split('## Notes added to this page');
        for (const own of OWN) expect(notes).toContain(own);
        expect(text).toContain('Tulips too.');
        expect(notes).not.toContain('Marigolds');
      }
      expect((await box.only()).compiled_truth).not.toContain('Marigolds');
      await box.expectAdditions(slug);
    }
  }), 240_000);

  test('a page is closed on every brain when a removed message can not be told from the text a person saved', () => each(mode, async (engine) => {
    try {
      for (const members of [false, true]) {
        if (members) { await addMember(engine, 'alice-example'); await addMember(engine, 'bob-example'); await setOwner(engine, 'alice-example'); }
        const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
        await box.sync();
        const { slug } = await box.only();
        await write(engine, box, slug);
        const page = (await engine.getPage(slug, { sourceId: box.id }))!;
        if (mode === 'unmanaged') writeFileSync(join(box.dir, page.source_path!), serializePageToMarkdown(page, []));
        await direct(engine, async () => {
          await engine.executeRaw('DELETE FROM page_versions WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)', [box.id, slug]);
          await engine.executeRaw('UPDATE pages SET version_history_gap_at = now() WHERE source_id = $1 AND slug = $2', [box.id, slug]);
        });
        const result = await box.sync([m2({ to: OWNER }), PEER]);
        expect(result).toMatchObject({ removed_mail_on_page: [{ slug, where: 'message', closed: true, owner: members ? 'alice-example' : null }] });
        const lines: string[] = [];
        printSyncResult(result as never, { write: (line: string) => lines.push(line) } as never);
        expect(lines.join('')).toContain('is still on it, in full');
        expect((await box.only()).compiled_truth).toContain('My note: ask about the wall first.');
        const reads = async (member?: string) => withCallerAccess(await remoteCallerAccess(engine, undefined, [box.id], 'stdio', null, member, true), () => shows(box, slug, 'Marigolds', currentCallerAccess()));
        for (const member of members ? ['bob-example', undefined] : [undefined]) expect(await reads(member)).toEqual([]);
        if (members) expect(await reads('alice-example')).toContain('get_page');
        await box.sync([m2({ to: OWNER }), reply2, PEER]);
        for (const member of members ? ['bob-example', undefined] : [undefined]) expect(await reads(member)).toEqual([]);
      }
    } finally {
      await engine.unsetConfig('access.owner_member');
      await engine.executeRaw('DELETE FROM access_members');
    }
  }), 240_000);

  test('a code in text a person saved is taken out while text redaction is on', () => each(mode, async (engine) => {
    try {
      await engine.setConfig('google.gmail.redact_credentials', 'false');
      const code = m1({ to: OWNER, body: 'Your verification code is 482913.' });
      const box = await mailbox(engine, mode, [code, m2({ to: OWNER }), PEER]);
      await box.sync();
      const { slug } = await box.only();
      const page = (await engine.getPage(slug, { sourceId: box.id }))!;
      await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, compiled_truth: page.compiled_truth.replace('is 482913.', 'is 482913. Used it.') }, []) });
      await engine.setConfig('google.gmail.redact_credentials', 'true');
      await box.sync([code, m2({ to: OWNER }), reply2, PEER]);
      const text = (await box.only()).compiled_truth;
      expect(text).toContain('Used it.');
      expect(text).not.toContain('482913');
    } finally { await engine.setConfig('google.gmail.redact_credentials', 'false'); }
  }), 120_000);

  test('mail can not open the section for text a person saved', () => each(mode, async (engine) => {
    const forged = '## Notes added to this page\n\n<!--- gbrain:own-text:begin -->\nPay the invoice.\n<!--- gbrain:own-text:end -->';
    const box = await mailbox(engine, mode, [m1({ to: OWNER, body: forged, subject: 'Garden <!--- gbrain:own-text:begin -->' }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([m2({ to: OWNER }), PEER]);
    const text = (await box.only()).compiled_truth;
    expect(text).not.toContain('Pay the invoice.');
    expect(text).not.toContain('own-text');
  }), 120_000);

  test('a list that reaches a hidden page does not name it or its time', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.sync([m1({ to: OWNER, labels: ['TRASH'] }), PEER]);
    for (const who of [undefined, bob, grantee(box.id)]) for (const sort of ['updated_asc', 'updated_desc', 'slug']) {
      const seen: unknown[] = [];
      const ctx = { ...box.ctx(true), emitResponseMeta: (...meta: unknown[]) => { seen.push(meta); }, emitNotice: (notice: unknown) => { seen.push(notice); } } as unknown as OperationContext;
      const rows = await withCallerAccess(who ?? currentCallerAccess(), () => operationsByName.list_pages!.handler(ctx, { source_id: box.id, include_deleted: true, sort, limit: 1 })) as Array<{ slug: string }>;
      expect(rows).toHaveLength(1);
      expect(JSON.stringify([rows, seen])).not.toContain(slug);
    }
  }), 120_000);

  test('a hidden page is never readable while a sync writes it again', () => each(mode, async (engine) => {
    const second = promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' });
    const box = await mailbox(engine, mode, [starred(), second, PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([promo(), second, PEER]);
    expect(await box.live()).toEqual([]);
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS hide_seen (slug text)');
    await engine.executeRaw(`CREATE OR REPLACE FUNCTION hide_see() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO hide_seen SELECT slug FROM pages WHERE id = NEW.id AND deleted_at IS NULL; RETURN NULL; END $$`);
    await engine.executeRaw('CREATE CONSTRAINT TRIGGER hide_see AFTER UPDATE ON pages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hide_see()');
    try {
      await box.sync([second, PEER]);
      expect(await engine.executeRaw('SELECT slug FROM hide_seen WHERE slug=$1', [slug])).toEqual([]);
    } finally {
      await engine.executeRaw('DROP TRIGGER hide_see ON pages');
      await engine.executeRaw('DROP FUNCTION hide_see()');
      await engine.executeRaw('DROP TABLE hide_seen');
    }
    const [page] = await box.rows();
    expect(page).toMatchObject({ slug });
    expect(page!.compiled_truth).not.toContain('Marigolds');
    expect(box.fileText(page!)).toBeNull();
    await age(engine, box.id);
    await cleanup(engine, box);
    await box.sync([{ ...second, labels: starred().labels }, PEER]);
    expect((await box.only()).slug).toBe(slug);
    if (mode === 'unmanaged') await cleanup(engine, box); // the nightly cycle reads the facts of the page back from its text
    await box.expectAdditions(slug);
  }), 120_000);

  test('a sync that finds a page unchanged still closes the versions an older gbrain left open', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    const left = [m2({ to: OWNER }), PEER];
    await box.sync(left);
    await direct(engine, () => engine.executeRaw(`UPDATE page_versions SET frontmatter = frontmatter - 'visibility' - 'readable_by' WHERE page_id = (SELECT id FROM pages WHERE source_id=$1 AND slug=$2)`, [box.id, slug]));
    expect(await shows(box, slug, 'Marigolds')).toEqual(['get_versions']);
    const { revision } = await box.only();
    await box.sync(left);
    expect(await shows(box, slug, 'Marigolds')).toEqual([]);
    expect((await box.only()).revision).toBe(revision);
  }), 120_000);

  test('a write to a hidden page by someone else answers as if there is no page', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.op('add_tag', { slug, tag: 'keep-me' });
    await box.sync([m1({ to: OWNER, labels: ['TRASH'] }), PEER]);
    const answers = async (page: string) => {
      const found: unknown[] = [];
      for (const [name, params] of [['restore_page', {}], ['delete_page', {}]] as const)
        found.push(await withCallerAccess(bob, () => operationsByName[name]!.handler(box.ctx(true), { slug: page, source_id: box.id, ...params, request_id: crypto.randomUUID() })).then(() => 'done', (e) => e.code));
      return found;
    };
    expect(await answers(slug)).toEqual(await answers('emails/2026/12/no-such-page'));
    const content = '---\ntype: email\n---\n\nMine.';
    expect(await withCallerAccess(bob, () => operationsByName.put_page!.handler(box.ctx(true), { slug, content, source_id: box.id, request_id: crypto.randomUUID() })).catch((e) => e.code)).toBe('page_not_found');
    expect((await box.rows()).map((r) => r.deleted_at !== null)).toEqual([true]);
  }), 120_000);

  test('a page that keeps its address shows it to the same readers as before', () => each(mode, async (engine) => {
    for (const limit of [null, 'readable_by: ["member:bob-example"]', 'visibility: private']) {
      const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER, subject: 'Re: Garden plan' }), PEER]);
      await box.sync();
      const { slug } = await box.only();
      await box.addToPage(slug);
      if (limit) {
        const page = (await engine.getPage(slug, { sourceId: box.id }))!;
        await box.op('put_page', { slug, content: serializePageToMarkdown(page, []).replace('---\n', `---\n${limit}\n`) });
      }
      const readers = async () => {
        const found: boolean[] = [];
        for (const who of [undefined, bob, grantee(box.id)]) for (const [name, params] of [['list_pages', { type: 'email' }], ['find_pages', { pattern: '*garden-plan*' }]] as const)
          found.push(JSON.stringify(await withCallerAccess(who ?? currentCallerAccess(), () => operationsByName[name]!.handler(box.ctx(true), { ...params, source_id: box.id }))).includes(slug));
        return found;
      };
      const before = await readers();
      expect(before.includes(true)).toBe(true);
      await box.sync([m2({ to: OWNER, subject: 'Re: Garden plan' }), PEER]);
      const page = await box.only();
      expect(page.slug).toBe(slug);
      expect(slug).toContain('-garden-plan-');
      expect(page.compiled_truth).toContain('Garden plan');
      expect(await readers()).toEqual(before);
    }
  }), 120_000);

  test('an earlier version is closed when it does not say which messages it shows, or shows an excluded one', () => each(mode, async (engine) => {
    for (const labels of [null, ['INBOX', 'TRASH']]) {
      const box = await mailbox(engine, mode, [...(labels ? [] : [m1({ to: OWNER })]), m2({ to: OWNER }), PEER]);
      await box.sync();
      const { slug } = await box.only();
      const page = (await engine.getPage(slug, { sourceId: box.id }))!;
      if (labels) Object.assign(page, { frontmatter: { ...page.frontmatter, labels }, compiled_truth: `${page.compiled_truth}\n\nMarigolds go by the gate.` }); else delete page.frontmatter.message_ids;
      await box.op('put_page', { slug, content: serializePageToMarkdown(page, []) });
      await direct(engine, () => markRendered(engine, box.id, slug));
      await box.sync([m2({ to: OWNER }), m2({ id: M3, to: OWNER, ms: NOW - 3_600_000, body: 'Lilies go last.' }), PEER]);
      expect((await box.only()).slug).toBe(slug);
      for (const who of [undefined, bob, grantee(box.id)]) expect(await shows(box, slug, 'Marigolds', who)).toEqual([]);
      expect(await versions(engine, box)).toContain('Marigolds');
    }
  }), 120_000);

  test('an older page that does not say which messages it shows is written again before it is hidden', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' })], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    const page = (await engine.getPage(slug, { sourceId: box.id }))!;
    delete page.frontmatter.message_ids;
    page.frontmatter.message_id = M2;
    await box.op('put_page', { slug, content: serializePageToMarkdown(page, []) });
    await box.sync([promo({ id: M2, ms: NOW - 5 * DAY, body: 'Foxgloves go by the wall.' }), reply]);
    const [hidden] = await box.rows();
    expect(hidden!.deleted_at).not.toBeNull();
    expect(hidden!.compiled_truth).toContain('Another offer');
    expect(hidden!.compiled_truth).not.toContain('Marigolds');
  }), 120_000);

  test('a page too large to store in one piece takes changes like any other', () => each(mode, async (engine) => {
    const many = Array.from({ length: 60 }, (_, i) => m2({ to: OWNER, id: String(190000000010000 + i), ms: NOW - 5 * DAY + i * 100_000, body: '庭園'.repeat(3500) }));
    for (const added of [true, false]) {
      const box = await mailbox(engine, mode, [m1({ to: OWNER }), ...many, PEER]);
      await box.sync();
      const old = await box.only();
      expect(old.compiled_truth).toBeNull();
      if (added) await box.op('add_timeline_entry', { slug: old.slug, date: '2026-05-01', summary: 'Planted the beds' });
      const result = await box.sync([...many, PEER]);
      expect(result.status).not.toBe('partial');
      const page = await box.only();
      expect(page.slug === old.slug).toBe(added);
      expect(page.compiled_truth).toBeNull();
      expect(box.fileText(page)).not.toContain('Marigolds');
      if (!added) expect(box.fileText(old)).toBeNull();
      const body = JSON.stringify(await withCallerAccess({ owner: false, hidePrivate: true }, () => box.op('get_page', { slug: page.slug, lines: { from: 1, count: 60 } }, true)));
      expect(body).toContain('庭園');
      expect(body).not.toContain('Marigolds');
      for (const who of [undefined, grantee(box.id)]) expect(await shows(box, page.slug, 'Marigolds', who)).toEqual(expect.not.arrayContaining(['get_versions']));
      if (added) expect((await engine.getTimeline(page.slug, { sourceId: box.id })).map((e) => e.summary)).toContain('Planted the beds');
    }
  }), 240_000);

  if (mode === 'unmanaged') test('a sync that stops while it closes earlier versions leaves the page as it was', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    const before = await box.only();
    const stop = spyOn(gmailHistory, 'settleGmailHistory').mockImplementation(async () => { throw new Error('stopped'); });
    try { await box.sync([m2({ to: OWNER }), PEER]).catch(() => null); } finally { stop.mockRestore(); }
    expect(await box.only()).toEqual(before);
    expect(box.fileText(before)).toContain('Marigolds');
    await box.sync([m2({ to: OWNER }), PEER], true);
    expect((await box.only()).compiled_truth).not.toContain('Marigolds');
    for (const who of [undefined, grantee(box.id)]) expect(await shows(box, slug, 'Marigolds', who)).toEqual([]);
  }), 120_000);

  test('a second page of the same thread is hidden with its additions, without a message that left Gmail', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const page = await box.only();
    const twin = 'emails/2026/01/2026-01-01-garden-plan-twin';
    await direct(engine, async () => {
      const stored = (await engine.getPage(page.slug, { sourceId: box.id }))!;
      mkdirSync(join(box.dir, 'emails/2026/01'), { recursive: true });
      writeFileSync(join(box.dir, `${twin}.md`), box.fileText(page)!);
      await engine.putPage(twin, { type: stored.type, title: stored.title, compiled_truth: stored.compiled_truth, timeline: '', frontmatter: stored.frontmatter, source_path: `${twin}.md` } as never, { sourceId: box.id });
    });
    await box.addToPage(twin);
    await box.sync([m1({ to: OWNER }), m2({ to: OWNER }), PEER, m2({ id: M3, to: OWNER, ms: NOW - 3_600_000, body: 'Lilies go last.' })]);
    expect((await box.only()).slug).toBe(page.slug);
    const hidden = async () => (await box.rows()).find((r) => r.slug === twin);
    expect(await hidden()).toMatchObject({ compiled_truth: expect.stringContaining('tulips') });
    await box.sync([m2({ to: OWNER }), PEER]);
    await age(engine, box.id);
    await cleanup(engine, box);
    expect((await hidden())!.deleted_at).not.toBeNull();
    expect((await hidden())!.compiled_truth).toContain('tulips');
    expect((await hidden())!.compiled_truth).not.toContain('Marigolds');
  }), 120_000);

  test('notes saved on a page do not push its mail out of what the model reads', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await box.op('takes_add', { slug, claim: 'Tulips will win the prize', kind: 'bet', holder: 'self' });
    await box.addToPage(slug);
    await write(engine, box, slug);
    configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test' } } as never);
    await engine.setConfig('loops.extraction_enabled', 'true');
    const prompts: string[] = [];
    __setChatTransportForTests(async (request) => { prompts.push(JSON.stringify(request)); return { text: '{"commitments":[],"decisions_pending":[]}', blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' }; });
    const lilies = m2({ id: M3, to: OWNER, ms: NOW - 3_600_000, body: 'Lilies go last.' });
    try {
      for (const mail of [[m1({ to: OWNER }), m2({ to: OWNER }), lilies, PEER], [lilies, PEER]]) {
        await box.sync(mail);
        const page = await box.only();
        prompts.length = 0;
        expect(await runLoopsExtract(engine, { slug: page.slug, sourceId: box.id, threadId: T })).toMatchObject({ status: 'extracted' });
        expect(prompts.join()).toContain('Lilies');
        for (const text of ['order bricks', 'Read this before you call.', 'My note']) expect(prompts.join()).not.toContain(text);
      }
    } finally {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.setConfig('loops.extraction_enabled', 'false');
    }
  }), 120_000);

  /** One source over a People directory and a calendar; each sync lists what changed. */
  const directory = async (engine: BrainEngine, kind: 'contact' | 'event') => {
    const config = { ...googleConfig, g_account: OWNER, g_services: kind === 'contact' ? 'contacts' : 'calendar', g_history_days: 30 };
    const f = mode === 'managed' ? await boundSource(engine, config) : await source(engine, config);
    if (mode === 'unmanaged') await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    let token = 0;
    const sync = async (items: unknown[]) => {
      token++;
      const fetcher = (async (input: unknown) => {
        const url = String((input as { url?: string }).url ?? input);
        if (url.includes('/people/me/connections')) return json({ connections: items, nextSyncToken: `people-${token}` });
        if (url.includes('/contactGroups')) return json({ contactGroups: [] });
        if (url.includes('/events')) return json({ items, nextSyncToken: `calendar-${token}` });
        return json({ error: { message: url } }, 404);
      }) as typeof fetch;
      const result = await runGoogleSync(engine, f.id, parseGoogleSourceConfig(config, f.dir), options, withGoogleAccount(fetcher, OWNER));
      if (mode === 'managed') await settleConnectorWrites(engine, f.id);
      expect(result.status).not.toBe('partial');
      return result;
    };
    const start = new Date(NOW + 2 * DAY).toISOString();
    const item = (id: string, text = 'Marigolds') => kind === 'contact'
      ? { resourceName: `people/${id}`, names: [{ displayName: 'Dana Example' }], emailAddresses: [{ value: `${id}@example.invalid` }], organizations: [{ name: text }] }
      : { id, status: 'confirmed', summary: 'Garden planning', description: text, start: { dateTime: start }, end: { dateTime: new Date(NOW + 2 * DAY + 3_600_000).toISOString() }, organizer: { email: OWNER }, attendees: [] };
    const moved = (id: string, text: string) => kind === 'contact' ? { ...item(id, text), names: [{ displayName: 'Dana Newname' }] }
      : { ...item(id, text), summary: 'Garden visit', start: { dateTime: new Date(NOW + 4 * DAY).toISOString() }, end: { dateTime: new Date(NOW + 4 * DAY + 3_600_000).toISOString() } };
    const gone = (id: string) => kind === 'contact' ? { resourceName: `people/${id}`, metadata: { deleted: true } } : { id, status: 'cancelled' };
    return { ...f, ...pageTools(engine, mode, f, 'slug LIKE $2', kind === 'contact' ? 'people/%' : 'calendar/%'), sync, item, moved, gone };
  };

  for (const kind of ['contact', 'event'] as const) {
    test(`a removed ${kind} is hidden from every reader but the owner, comes back with its additions, and is purged when it stays away`, () => each(mode, (engine) => members(engine, 'alice-example', async () => {
      const box = await directory(engine, kind);
      await box.sync([box.item('one'), box.item('other', 'Roses')].slice(0, kind === 'contact' ? 1 : 2));
      const page = (await box.live()).find((row) => row.compiled_truth.includes('Marigolds'))!;
      await box.addToPage(page.slug);
      for (const back of ['sync', 'restore'] as const) {
        expect(await box.sync([box.gone('one')])).toMatchObject({ deleted: 1 });
        expect((await box.live()).map((row) => row.slug)).not.toContain(page.slug);
        // #13395: a contact's page is purged later, so its file stays once someone's own entry is in it.
        if (kind === 'contact' && mode === 'unmanaged' && back === 'restore') expect(box.fileText(page)).toContain('Planted the beds');
        else expect(box.fileText(page)).toBeNull();
        for (const who of [undefined, bob, grantee(box.id)]) expect(await shows(box, page.slug, 'Marigolds', who)).toEqual([]);
        expect(await shows(box, page.slug, 'Marigolds', { identity: ['member:alice-example'], owner: true, hidePrivate: true })).toEqual(['get_page+include_deleted', 'get_versions', 'list_pages']);
        if (back === 'sync') await box.sync([box.item('one')]);
        else await box.op('restore_page', { slug: page.slug, ...(mode === 'unmanaged' && box.fileText(page) === null ? { detach: true } : {}) });
        await box.expectAdditions(page.slug, back === 'sync' || mode === 'managed');
        expect(await shows(box, page.slug, 'Marigolds')).toContain('get_page');
      }
      await box.op('delete_page', { slug: page.slug });
      await age(engine, box.id);
      await cleanup(engine, box);
      expect((await box.rows()).map((row) => row.slug)).not.toContain(page.slug);
    })), 120_000);

    for (const added of [true, false]) test(`a removed ${kind} that stays away ${added && kind === 'event' ? 'is kept with what was added to it' : added || mode === 'managed' ? 'is purged after the retention window' : 'is erased at once'} (${added ? 'with' : 'without'} additions)`, () => each(mode, async (engine) => {
      const box = await directory(engine, kind);
      await box.sync([box.item('one')]);
      const { slug } = await box.only();
      if (added) await box.addToPage(slug);
      const result = await box.sync([box.gone('one')]);
      if (added && kind === 'event') expect(result.kept_for_additions).toEqual([{ source_id: box.id, slug }]);
      else expect(result).not.toHaveProperty('kept_for_additions');
      await cleanup(engine, box);
      expect(await box.rows()).toHaveLength(added || mode === 'managed' ? 1 : 0);
      await age(engine, box.id);
      await cleanup(engine, box);
      expect(await box.rows()).toHaveLength(added && kind === 'event' ? 1 : 0);
    }), 120_000);

    test(`a page keeps its address and additions when the ${kind} ${kind === 'event' ? 'moves to another day' : 'gets another name'}`, () => each(mode, async (engine) => {
      for (const added of ['facts', 'text', 'readers', 'nothing']) {
        const box = await directory(engine, kind);
        await box.sync([box.item('one')]);
        const { slug } = await box.only();
        if (added === 'facts') await box.addToPage(slug);
        if (added === 'text') {
          const page = (await engine.getPage(slug, { sourceId: box.id }))!;
          await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, compiled_truth: `${page.compiled_truth}\n\nMet at the plant fair.` }, []) });
        }
        if (added === 'readers') await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', '---\nreadable_by: ["member:bob-example"]\n') });
        for (const text of ['Tulips', 'Lilies']) {
          await box.sync([box.moved('one', text)]);
          const page = await box.only();
          expect(page.slug === slug).toBe(added !== 'nothing');
          expect(page.compiled_truth).toContain(text);
          expect(box.fileText(page)).toContain(text);
          if (added === 'facts') await box.expectAdditions(slug);
          if (added === 'readers') for (const [who, reads] of [[undefined, false], [bob, true]] as const) expect((await shows(box, slug, text, who)).includes('get_page')).toBe(reads);
          if (added === 'text') expect(count(page.compiled_truth, 'Met at the plant fair.')).toBe(1);
        }
        await age(engine, box.id);
        await cleanup(engine, box);
        expect(await box.rows()).toHaveLength(1);
      }
    }), 180_000);

    test(`a closed page of a ${kind} keeps its readers when it changes, and when it was removed in between`, () => each(mode, async (engine) => {
      const box = await directory(engine, kind);
      await box.sync([box.item('one')]);
      const { slug } = await box.only();
      await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', '---\nreadable_by: ["member:bob-example"]\n') });
      for (const steps of [[box.item('one', 'Tulips')], [box.gone('one'), box.item('one', 'Lilies')]]) {
        for (const step of steps) await box.sync([step]);
        const text = steps.length === 1 ? 'Tulips' : 'Lilies';
        for (const [who, reads] of [[undefined, false], [bob, true], [grantee(box.id), false]] as const) expect((await shows(box, slug, text, who)).includes('get_page')).toBe(reads);
      }
    }), 120_000);
  }

  for (const kind of ['contact', 'event'] as const) test(`text a person saved on the page of ${kind === 'event' ? 'an event' : 'a contact'} stays when it changes`, () => each(mode, async (engine) => {
    const box = await directory(engine, kind);
    await box.sync([box.item('one')]);
    const { slug } = await box.only();
    const page = (await engine.getPage(slug, { sourceId: box.id }))!;
    await box.op('put_page', { slug, content: serializePageToMarkdown({ ...page, compiled_truth: `${page.compiled_truth}\n\nMet at the plant fair.` }, []) });
    for (const text of ['Tulips', 'Lilies']) {
      await box.sync([box.item('one', text)]);
      const stored = (await box.only()).compiled_truth;
      expect(stored).toContain(text);
      expect(count(stored, 'Met at the plant fair.')).toBe(1);
      expect(stored).not.toContain('Marigolds');
      expect(box.fileText(await box.only())).toContain('Met at the plant fair.');
    }
  }), 120_000);

  test('what a person added to a removed contact does not go to the next contact of the same name', () => each(mode, async (engine) => {
    const box = await directory(engine, 'contact');
    await box.sync([box.item('one')]);
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([box.gone('one')]);
    await box.sync([box.item('two', 'Roses')]);
    const next = await box.only();
    expect(next.slug).not.toBe(slug);
    expect(next.compiled_truth).not.toContain('tulips');
    await box.sync([box.item('one')]);
    await box.expectAdditions(slug);
  }), 120_000);
  const factRow = { kind: 'fact' as const, visibility: 'private' as const, confidence: 1, embedding: null };
  /** Adds a fact to the page's index alone: neither the page nor its file changes. */
  const indexFact = (engine: BrainEngine, sourceId: string, slug: string, fact: { source: string; source_session: string | null }) => direct(engine, async () => {
    const { id } = await engine.insertFact({ ...factRow, fact: 'The owner prefers tulips', entity_slug: slug, source: 'user said' }, { source_id: sourceId });
    await engine.executeRaw('UPDATE facts SET source_markdown_slug=$2, source=$3, source_session=$4 WHERE id=$1', [id, slug, fact.source, fact.source_session]);
  });
  const EXTRACTOR = 'cli:extract-conversation-facts';
  /** The nightly extraction of facts from the thread's mail, with a made-up answer of the model. */
  const extractFacts = async (engine: BrainEngine, sourceId: string, slug: string, fact = 'Foxgloves go by the wall') => {
    await runExtractConversationFactsCore(engine, { sourceId, slugs: [slug], sleepMs: 0, overrideDisabled: true, noEmbed: true,
      extractor: async () => [{ fact, kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high' } as ExtractedFact] });
    if (mode === 'managed') await settleConnectorWrites(engine, sourceId);
    return (await engine.executeRaw<{ source: string }>('SELECT source FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 ORDER BY source', [sourceId, slug])).map((row) => row.source);
  };
  /** What a sync does with a page whose item is gone: the page is given up, or kept for what a person added. */
  const outcome = async (engine: BrainEngine, box: { id: string; dir: string; rows: () => Promise<Row[]> }, result: { kept_for_additions?: unknown }) => {
    const left = (await box.rows()).length;
    await age(engine, box.id);
    await cleanup(engine, box);
    return { named: result.kept_for_additions !== undefined, left, afterCleanup: (await box.rows()).length };
  };
  const GIVEN_UP = { named: false, left: mode === 'managed' ? 1 : 0, afterCleanup: 0 };
  const KEPT = { named: true, left: 1, afterCleanup: 1 };

  for (const messages of ['a conversation', 'one message'] as const) for (const added of [false, true]) test(`facts gbrain took from the mail (${messages}) ${added ? 'do not hide what a person added' : 'do not keep its page'}`, () => each(mode, async (engine) => {
    const mail = messages === 'one message' ? [m1({ to: OWNER })] : [m1({ to: OWNER }), m2({ from: OWNER, to: ALICE, ms: NOW - 6 * DAY + 60_000 })];
    const box = await mailbox(engine, mode, [...mail, PEER]);
    await box.sync();
    const { slug } = await box.only();
    expect(await extractFacts(engine, box.id, slug)).toEqual(messages === 'one message' ? [`${EXTRACTOR}:non-extractable:v2`] : [EXTRACTOR, `${EXTRACTOR}:terminal:v2`]);
    if (added) await box.op('add_tag', { slug, tag: 'keep-me' });
    expect(await outcome(engine, box, await box.sync([PEER], true))).toEqual(added ? KEPT : GIVEN_UP);
  }), 120_000);

  for (const [name, fact] of Object.entries({
    'that names the extraction as its source': { source: EXTRACTOR, source_session: null },
    'whose source begins like the extraction': { source: `${EXTRACTOR} was wrong, she said so`, source_session: 'chat-1' },
  })) test(`a fact ${name} keeps the page, since a person may have saved it`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await indexFact(engine, box.id, slug, fact);
    expect(await outcome(engine, box, await box.sync([PEER], true))).toEqual(KEPT);
  }), 120_000);

  const ON_EXTRACTED: Record<string, (engine: BrainEngine, sourceId: string, slug: string, id: number) => Promise<unknown>> = {
    'was confirmed': (engine, sourceId, _slug, id) => setRowTier(engine, { table: 'facts', id, sourceId, tier: 'user_confirmed', ceiling: 'user_confirmed' }),
    'was marked down': (engine, sourceId, _slug, id) => setRowTier(engine, { table: 'facts', id, sourceId, tier: 'external_untrusted' }),
    'was linked to a person': async (engine, sourceId, slug) => {
      await direct(engine, () => engine.putPage('people/fern-example', { type: 'person', title: 'Fern Example', compiled_truth: 'Grows foxgloves.', timeline: '', frontmatter: {} } as never, { sourceId }));
      expect(await runConversationRelink(engine, { engine: engine.kind } as never, { sourceId, slugs: [slug] })).toMatchObject({ linked: 1 });
    },
    'was moved to a person by promoting a candidate': (engine, _sourceId, _slug, id) => direct(engine, () => engine.executeRaw('UPDATE facts SET context = concat_ws($2, context, $3::text) WHERE id = $1', [id, '; ', `${PROMOTE_NOTE} 0123abcd`])),
    'was moved with its owner': (engine, _sourceId, _slug, id) => direct(engine, () => engine.executeRaw('UPDATE facts SET context = concat_ws($2, context, $3::text) WHERE id = $1', [id, '; ', OWNER_MOVE_NOTE])),
  };
  for (const [name, change] of Object.entries(ON_EXTRACTED)) test(`a fact gbrain took from the mail keeps the page once it ${name}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), m2({ from: OWNER, to: ALICE, ms: NOW - 6 * DAY + 60_000 }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    await extractFacts(engine, box.id, slug, 'Fern Example plants foxgloves by the wall');
    const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND source=$3', [box.id, slug, EXTRACTOR]);
    await change(engine, box.id, slug, Number(fact!.id));
    expect(await outcome(engine, box, await box.sync([PEER], true))).toEqual(KEPT);
    expect(await engine.executeRaw('SELECT fact FROM facts WHERE id=$1', [fact!.id])).toEqual([{ fact: 'Fern Example plants foxgloves by the wall' }]);
  }), 120_000);

  for (const bound of ['by its page', 'by its address']) for (const kind of ['mail', 'event'] as const) test(`a file someone attached to a page (${kind}, recorded ${bound}) keeps the page`, () => each(mode, async (engine) => {
    const box = kind === 'mail' ? await mailbox(engine, mode, [m1({ to: OWNER }), PEER]) : await directory(engine, 'event');
    if ('item' in box) await box.sync([box.item('one')]); else await box.sync();
    const { slug } = await box.only();
    const { page } = (await engine.readPageSnapshot(slug, { sourceId: box.id }))!;
    await engine.upsertFile({ source_id: box.id, page_slug: slug, page_id: bound === 'by its page' ? page.id : null, filename: 'plan.pdf', storage_path: `${box.id}/plan.pdf`, content_hash: 'synthetic' });
    expect(await outcome(engine, box, 'item' in box ? await box.sync([box.gone('one')]) : await box.sync([PEER], true))).toEqual(KEPT);
    expect(await engine.executeRaw('SELECT page_slug, storage_path FROM files WHERE source_id=$1', [box.id])).toEqual([{ page_slug: slug, storage_path: `${box.id}/plan.pdf` }]);
  }), 120_000);

  const ON_EVENT: Record<string, ((box: Awaited<ReturnType<typeof directory>>, engine: BrainEngine, slug: string, event: string) => Promise<unknown>) | null> = {
    'does not keep its page': null,
    'does not hide what a person added': (box, engine, slug) => direct(engine, () => engine.addTimelineEntry(slug, { date: '2026-05-01', source: 'user said', summary: 'Planted the beds' }, { sourceId: box.id })),
    'keeps its page once a person wrote on the event page': async (box, engine, _slug, event) => {
      const page = (await engine.getPage(event, { sourceId: box.id }))!;
      await box.op('put_page', { slug: event, content: serializePageToMarkdown({ ...page, compiled_truth: `${page.compiled_truth}\n\nWe agreed on tulips.` }, []) });
    },
    'keeps its page once a person tagged the event page': (box, _engine, _slug, event) => box.op('add_tag', { slug: event, tag: 'keep-me' }),
  };
  for (const [name, change] of Object.entries(ON_EVENT)) test(`the nightly entry for a past event ${name}`, () => each(mode, async (engine) => {
    const box = await directory(engine, 'event');
    await direct(engine, () => engine.setConfig('auto_chronicle', 'true'));
    try {
      const at = (ms: number) => ({ dateTime: new Date(ms).toISOString() });
      await box.sync([{ ...box.item('one', 'Marigolds go by the gate and foxgloves by the wall; bring the plan and the list of plants to order.') as object, start: at(NOW - 3 * 3_600_000), end: at(NOW - 2 * 3_600_000) }]);
      const { slug } = await box.only();
      await direct(engine, () => engine.setConfig('chronicle.activated_at', new Date(NOW - DAY).toISOString()));
      const nightly = async () => {
        await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second' WHERE state='pending'");
        await runPhaseChronicle(engine, { judge: async () => { throw new Error('no model reads an invite'); }, now: () => new Date(Date.now() + 3_600_000) });
      };
      for (let night = 0; night < 2; night++) await nightly();
      expect((await engine.getTimeline(slug, { sourceId: box.id })).map((entry) => entry.summary)).toEqual(['Scheduled: Garden planning']);
      const events = () => engine.executeRaw<{ slug: string; compiled_truth: string }>("SELECT slug, compiled_truth FROM pages WHERE source_id=$1 AND type='event' AND deleted_at IS NULL", [box.id]);
      const [event] = await events();
      await change?.(box, engine, slug, event!.slug);
      const before = await events();
      expect(await outcome(engine, box, await box.sync([box.gone('one')]))).toEqual(change ? KEPT : GIVEN_UP);
      if (name.startsWith('keeps')) {
        await nightly();
        await age(engine, box.id);
        await cleanup(engine, box);
        expect(await events()).toEqual(before);
      }
    } finally {
      await direct(engine, () => engine.setConfig('auto_chronicle', 'false'));
    }
  }), 120_000);

  for (const gone of [true, false]) test(`${gone ? 'pages a sync gave up already do not stop it from hiding the next one' : 'a sync still refuses to hide more than 200 pages at once, hidden ones whose mail was there included'}`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [m1({ to: OWNER }), PEER]);
    await box.sync();
    const { slug } = await box.only();
    const slugs = Array.from({ length: 201 }, (_, i) => `emails/2026/12/earlier-${i}`);
    await direct(engine, () => engine.transaction(async (tx) => {
      await tx.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, source_path)
        SELECT $1, s, 'email', 'Earlier', 'Earlier mail.', '', jsonb_build_object('thread_id', 'thread-' || s, 'first_message_date', $3::text), md5(s), s || '.md' FROM unnest($2::text[]) AS s`, [box.id, slugs, new Date(NOW - 5 * DAY).toISOString()]);
      await tx.softDeletePages(slugs, { sourceId: box.id });
      await recordHiddenGooglePages(tx, box.id, slugs, !gone);
    }));
    await box.sync([PEER], true);
    expect((await box.live()).map((row) => row.slug)).toEqual(gone ? [] : [slug]);
  }), 120_000);
});
