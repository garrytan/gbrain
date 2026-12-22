/**
 * A page Gmail sync takes away is hidden, never erased at once: what a person added stays with it, and comes back when
 * the thread gets a page again.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { runCycle } from '../src/core/cycle.ts';
import { runPages } from '../src/commands/pages.ts';
import { printSyncResult } from '../src/commands/sync.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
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
  return { ...f, ctx, sweep, sync, rows, live, only, fileText, op, addToPage, expectAdditions, configure };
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
      WHERE op='gmail-hidden-page' AND completed_keys->0->>'source_id'=$1 AND completed_keys->0 ? $2::text`, [sourceId, key, String(hours)]);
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
  for (const [name, left, full] of LEFT) test(`the automatic cleanup leaves a hidden page alone until its mail has left Gmail for the retention window (${name})`, () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred(), PEER], { tiers: true });
    await box.sync();
    const { slug } = await box.only();
    await box.addToPage(slug);
    await box.sync([promo(), PEER]);
    for (let i = 0; i < 2; i++) { await age(engine, box.id); await cleanup(engine, box); }
    expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
    await box.sync(left, full);
    await cleanup(engine, box);
    expect((await box.rows()).map((r) => r.slug)).toEqual([slug]);
    await age(engine, box.id);
    await cleanup(engine, box);
    expect(await box.rows()).toEqual([]);
  }), 120_000);

  test('a purge the owner asks for removes a hidden page whose mail is still in Gmail', () => each(mode, async (engine) => {
    const box = await mailbox(engine, mode, [starred()], { tiers: true });
    await box.sync();
    await box.sync([promo()]);
    await age(engine, box.id);
    await withEnv({ ...env, GBRAIN_ALLOW_BULK_PURGE: '1' }, () => purgeDeletedPagesCoordinated(engine, 72));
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

  test('a code leaves the page and its history once text redaction is on', () => each(mode, async (engine) => {
    const coded = { body: 'Marigolds go by the gate.\nYour verification code is 482913.' };
    try {
      for (const [added, stays] of [[true, true], [true, false], [false, true], [false, false]]) {
        await engine.setConfig('google.gmail.redact_credentials', 'false');
        const box = await mailbox(engine, mode, [starred(coded)], { tiers: true });
        await box.sync();
        const { slug } = await box.only();
        if (added) await box.addToPage(slug);
        await engine.setConfig('google.gmail.redact_credentials', 'true');
        await box.sync(stays ? [starred(coded), reply] : [promo(coded)]);
        const [page] = (await box.rows());
        expect(page!.deleted_at === null).toBe(stays!);
        expect(page!.compiled_truth).toContain('Marigolds');
        expect(page!.compiled_truth).not.toContain('482913');
        expect(await versions(engine, box)).not.toContain('482913');
        await engine.setConfig('google.gmail.redact_credentials', 'false');
        await box.sync([starred({ body: 'Marigolds go by the gate.' })]);
        expect((await box.only()).slug).toBe(slug);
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
    const lines: string[] = [];
    printSyncResult(result as never, { write: (line: string) => lines.push(line) } as never);
    expect(lines.join('')).toContain(`history, for the owner only: ${slug}. 'gbrain pages prune-history <slug> --keep 0'`);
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
    for (const limit of ['readable_by: [bob-example]', 'visibility: private']) {
      const box = await mailbox(engine, mode, [starred()], { tiers: true });
      await box.sync();
      const { slug } = await box.only();
      await box.op('put_page', { slug, content: serializePageToMarkdown((await engine.getPage(slug, { sourceId: box.id }))!, []).replace('---\n', `---\n${limit}\n`) });
      const closed = async () => {
        const page = await box.only();
        expect(page.visibility).toBe('private');
        await expect(box.op('get_page', { slug: page.slug }, true)).rejects.toThrow();
      };
      await box.sync([starred(), reply]);
      await closed();
      if (next) { await box.sync(next); expect(await box.live()).toEqual([]); }
      await box.sync(name.endsWith('first message') ? [starred({ id: M2, ms: NOW - 2 * DAY }), reply] : [starred(), reply, promo({ id: '18ffb0000000000b', ms: NOW - 60_000 })]);
      await closed();
    }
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
});
