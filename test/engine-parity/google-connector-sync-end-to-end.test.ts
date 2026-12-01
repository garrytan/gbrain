/**
 * Engine parity: a managed Google connector sync end to end (row 74a, the google kind), on every engine arm
 * (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1, multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: syncs of one Google source (Gmail, Calendar and Contacts) on a managed brain answer the same on every
 *    arm, and between them they drive every phase of runGoogleSync (google-source.ts) the managed path reaches: the
 *    connector start and state load, the Gmail first listing and the history delta, the per-thread publish with its
 *    reply-owed loop, the item holds (a thread that keeps failing is held, skipped, then retried on request), the
 *    contacts sweep and the calendar sweep (first pass and sync-token delta: a changed contact, a deleted contact, a
 *    moved event, a cancelled event), the full run's Gmail delete reconcile, the loop grace backfill and sender
 *    backfill, the extracted-loop staleness pass after the holds complete, and the state save. The first case syncs four
 *    times: sync 1 imports two threads, two events and two contacts and closes the seeded loop that has been quiet for
 *    100 days, sync 2 applies the deltas, sync 3 finds nothing new, sync 4 is a full run that deletes the page of the
 *    thread that left the mailbox. The second case fails one thread three syncs (it is held), skips it, then asks for a
 *    retry (the `gbrain sources retry-held` request) and publishes it. After each sync, the receipt, the source's pages,
 *    the open loops, the facts, the connector state, the connector checkpoint and the queued jobs are the same as on
 *    PGLite, and the summary matches EXPECTED_SYNCS / EXPECTED_HOLDS.
 *  - Regression: on a managed Rust brain the sync refused `engine_capability_missing` (raw_sql) in the contacts sweep
 *    (people-calendar-sweep.ts contactPageRelPathByContactId), and before that the kind stop refused it outright
 *    (row 74a in docs/designs/RUST_ENGINE.md, persistence/connector-kind-stop.ts).
 *  - Why existing coverage misses it: the google-source, people-calendar-sweep and loop-catchup unit tests run unmanaged
 *    syncs on PGLite and Postgres only; the per-kind refusal pin (retired with row 74a) pinned the refusal, not a sync.
 *  - Seam: the Google HTTP fetch (a synthetic account answering Gmail, Calendar and People requests). Real engines,
 *    real managed mode, the real write consumer.
 *  - Served Rust arm (GBRAIN_TEST_RUST_SERVED=1): the client has no store, so the arm check reads the owner behind it
 *    (expectArmMultiuser); the receipts, pages, state and checkpoint compared are what the client reads back.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { expectArmMultiuser, withManagedConnectorBrain } from './managed-connector-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { options } from '../helpers/connector-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import { runGoogleSync } from '../../src/core/google/google-source.ts';
import { parseGoogleSourceConfig } from '../../src/core/google/source-config.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { requestHoldRetry } from '../../src/core/connectors/item-holds-store.ts';
import { listOpenLoops, upsertOpenLoop } from '../../src/core/loops/loops-store.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'mail';
const ACCOUNT = 'owner@example.invalid';
const SYNC_OPTIONS = { ...options, noExtract: false };
const CONFIG = { kind: 'google', g_account: ACCOUNT, g_services: 'gmail,calendar,contacts', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN',
  g_history_days: 30, federated: false };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Noon yesterday (UTC), so every message is at least 12 hours old whatever the hour the test runs. */
const NOW = Math.floor(Date.now() / DAY) * DAY - 12 * HOUR;
type Cfg = ReturnType<typeof parseGoogleSourceConfig>;

interface Msg { id: string; threadId: string; ms: number; from: string; to: string; subject: string; body: string; labelIds: string[] }
interface Fake {
  historyId: string; messages: Msg[]; history: string[]; failing: Set<string>;
  events: unknown[]; eventsDelta: unknown[]; contacts: unknown[]; contactsDelta: unknown[]; calls: string[];
}

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function googleFetch(fx: Fake) {
  return async (url: string): Promise<Response> => {
    const u = new URL(url);
    fx.calls.push(u.pathname);
    const path = u.pathname;
    if (path.endsWith('/people/me')) return json({ resourceName: 'people/me', emailAddresses: [{ value: ACCOUNT, metadata: { primary: true } }] });
    if (path.endsWith('/v1/userinfo')) return json({ email: ACCOUNT });
    if (path.endsWith('/calendars/primary')) return json({ id: ACCOUNT });
    if (path.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (path.endsWith('/users/me/labels')) return json({ labels: [] });
    if (path.endsWith('/users/me/profile')) return json({ emailAddress: ACCOUNT, historyId: fx.historyId });
    if (path.endsWith('/users/me/history')) return json({ historyId: fx.historyId, history: fx.history.map(threadId => ({ messages: [{ threadId }] })) });
    if (path.endsWith('/users/me/messages')) {
      const q = u.searchParams.get('q') ?? '';
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0);
      const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Number.MAX_SAFE_INTEGER);
      const msgs = fx.messages.filter(m => Math.floor(m.ms / 1000) >= after && Math.floor(m.ms / 1000) < before).sort((a, b) => b.ms - a.ms);
      return json({ messages: msgs.map(m => ({ id: m.id, threadId: m.threadId })) });
    }
    const thread = path.match(/\/users\/me\/threads\/([^/]+)$/)?.[1];
    if (thread) {
      if (fx.failing.has(thread)) return json({ error: { code: 400, message: 'Precondition check failed.' } }, 400);
      const msgs = fx.messages.filter(m => m.threadId === thread).sort((a, b) => a.ms - b.ms);
      if (msgs.length === 0) return json({ error: { code: 404, message: 'Not Found' } }, 404);
      return json({ id: thread, messages: msgs.map(m => ({ id: m.id, threadId: thread, labelIds: m.labelIds, internalDate: String(m.ms), payload: {
        mimeType: 'text/plain', headers: [{ name: 'From', value: m.from }, { name: 'To', value: m.to }, { name: 'Subject', value: m.subject }],
        body: { data: b64(m.body) } } })) });
    }
    if (/\/calendars\/[^/]+\/events$/.test(path)) {
      if (u.searchParams.get('syncToken')) return json({ items: fx.eventsDelta, nextSyncToken: 'cal-sync-delta' });
      return json({ items: fx.events, nextSyncToken: 'cal-sync-full' });
    }
    if (path.endsWith('/people/me/connections')) {
      if (u.searchParams.get('pageSize') === '1' && u.searchParams.get('personFields') === 'emailAddresses') return json({ connections: [] });
      if (u.searchParams.get('syncToken')) return json({ connections: fx.contactsDelta, nextSyncToken: 'ppl-sync-delta' });
      return json({ connections: fx.contacts, nextSyncToken: 'ppl-sync-full' });
    }
    return json({ error: { message: `unhandled ${path}` } }, 400);
  };
}

const contact = (id: string, name: string, email: string) => ({ resourceName: `people/${id}`, etag: `${id}-1`,
  names: [{ displayName: name, metadata: { primary: true } }], emailAddresses: [{ value: email }] });
const event = (id: string, title: string, startMs: number, attendees: string[] = []) => ({ id, status: 'confirmed', summary: title,
  start: { dateTime: new Date(startMs).toISOString() }, end: { dateTime: new Date(startMs + HOUR).toISOString() },
  organizer: { email: ACCOUNT }, attendees: [{ email: ACCOUNT, self: true, responseStatus: 'accepted' }, ...attendees.map(email => ({ email, responseStatus: 'accepted' }))] });
const msg = (id: string, threadId: string, ms: number, from: string, subject: string, body: string): Msg =>
  ({ id, threadId, ms, from, to: ACCOUNT, subject, body, labelIds: ['INBOX'] });

function account(): Fake {
  return { historyId: '1000', history: [], failing: new Set(), calls: [], eventsDelta: [], contactsDelta: [],
    messages: [
      msg('a0000000000000a1', 'a0000000000000a1', NOW - 3 * DAY, 'Alice Example <alice@example.com>', 'Harbor venue', 'Can you confirm the harbor venue by Friday?'),
      msg('b0000000000000b1', 'b0000000000000b1', NOW - 2 * DAY, 'Charlie Example <charlie@example.com>', 'Budget draft', 'The budget draft is attached for review.'),
    ],
    events: [event('evt0001', 'Planning review', NOW - DAY, ['alice@example.com']), event('evt0002', 'Budget sync', NOW + DAY, ['charlie@example.com'])],
    contacts: [contact('c0001', 'Alice Example', 'alice@example.com'), contact('c0002', 'Charlie Example', 'charlie@example.com')],
  };
}

async function afterSync(engine: BrainEngine, result: SyncResult, cfg: Cfg) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
  const state = await readManagedConnectorState(engine, SOURCE, String(source!.incarnation));
  const pages = await Promise.all((await engine.listPages({ sourceId: SOURCE, limit: 100 })).map(p => p.slug).sort()
    .map(async (slug) => {
      const page = await engine.getPage(slug, { sourceId: SOURCE });
      return { slug, type: page?.type, title: page?.title, frontmatter: page?.frontmatter ?? null, body: page?.compiled_truth ?? null };
    }));
  const session = (await beginConnectorSync(engine, SOURCE, 'google', cfg, { ...options }))!;
  const [checkpoint] = await engine.runSyncStatement<{ completed_keys: unknown }>('checkpoint_keys', ['managed-connector', session.checkpointKey]);
  const jobs = (await engine.listJobs({ limit: 200 })).map(job => ({ name: job.name, data: job.data }));
  const loops = (await listOpenLoops(engine, { sourceIds: [SOURCE] })).map(l => ({ type: l.loop_type, status: l.status, detector: l.detector,
    thread: l.thread_id, page: l.page_slug, counterparty: l.counterparty_email, summary: l.summary, closedBy: l.closed_by }))
    .sort((a, b) => `${a.thread}${a.type}`.localeCompare(`${b.thread}${b.type}`));
  const facts = (await engine.listFactsSince(SOURCE, new Date(0), { limit: 200 } as never)).map(f => `${f.entity_slug ?? ''} ${f.fact}`).sort();
  return {
    receipt: { status: result.status, added: result.added, modified: result.modified, deleted: result.deleted, failedFiles: result.failedFiles ?? 0,
      reason: (result as { reason?: string }).reason ?? null, holds: (result as { connectorHolds?: unknown }).connectorHolds ?? null },
    pages, loops, facts, pending: state.pending.length, lastRun: state.last_run, checkpoint: checkpoint?.completed_keys ?? null, jobs,
  };
}

async function syncOnce(engine: BrainEngine, cfg: Cfg, fake: Fake, extra: Record<string, unknown> = {}) {
  const result = await runGoogleSync(engine, SOURCE, cfg, { ...SYNC_OPTIONS, ...extra } as never, googleFetch(fake) as never);
  await disposePersistenceConsumer(engine);
  return afterSync(engine, result, cfg);
}

/** Two loops an earlier extraction opened: the one quiet for 100 days goes stale on the next sync, the other stays open. */
async function seedExtractedLoops(engine: BrainEngine) {
  const loop = (key: string, summary: string, lastActivityMs: number) => upsertOpenLoop(engine, { sourceId: SOURCE, dedupKey: key,
    loopType: 'commitment_owed_by_me', summary, evidence: [{ quote: summary }], threadId: null, pageSlug: null, detector: 'llm_extract', confidence: 0.8,
    lastActivityAt: new Date(lastActivityMs).toISOString() });
  await loop('seed-quiet', 'Send the harbor map', NOW - 100 * DAY);
  await loop('seed-fresh', 'Book the caterer', NOW - 2 * DAY);
}


describe('engine parity: a managed Google connector sync end to end', () => {
  parityTest('four syncs import, update, skip and reconcile mail, events and contacts and close a quiet extracted loop; pages, loops, state and checkpoint match', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async (_home, dir) => {
    const cfg = parseGoogleSourceConfig(CONFIG, dir);
    const fake = account();
    await seedExtractedLoops(engine);
    const first = await syncOnce(engine, cfg, fake);
    fake.messages.push(msg('a0000000000000a2', 'a0000000000000a1', NOW - DAY, 'Alice Example <alice@example.com>', 'Re: Harbor venue', 'Following up on the venue.'));
    fake.messages.push(msg('d0000000000000d1', 'd0000000000000d1', NOW - DAY + 2 * HOUR, 'Charlie Example <charlie@example.com>', 'Dinner', 'Dinner is at seven.'));
    fake.history = ['a0000000000000a1', 'd0000000000000d1'];
    fake.historyId = '1010';
    fake.eventsDelta = [{ ...event('evt0001', 'Planning review (moved)', NOW - DAY + HOUR, ['alice@example.com']) }, { id: 'evt0002', status: 'cancelled' }];
    fake.contactsDelta = [{ ...contact('c0001', 'Alice Example', 'alice@example.com'), etag: 'c0001-2', organizations: [{ name: 'Acme Example' }] },
      { resourceName: 'people/c0002', etag: 'c0002-2', metadata: { deleted: true } }];
    const second = await syncOnce(engine, cfg, fake);
    fake.events = [fake.eventsDelta[0]]; fake.contacts = [fake.contactsDelta[0]];
    fake.history = []; fake.eventsDelta = []; fake.contactsDelta = [];
    const third = await syncOnce(engine, cfg, fake);
    // A full run: the budget thread left the mailbox, so the reconcile deletes its page.
    fake.messages = fake.messages.filter(m => m.threadId !== 'b0000000000000b1');
    const fourth = await syncOnce(engine, cfg, fake, { full: true });
    expectArmMultiuser(engine, backend);
    const out = [first, second, third, fourth];
    expect(summarize(out) as unknown[]).toEqual(EXPECTED_SYNCS);
    return out.map(s => ({ ...s, checkpoint: null, lastRun: null, jobs: s.jobs.map(j => j.name) }));
  }));

  parityTest('a thread that keeps failing is held, skipped, then retried on request and published', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async (_home, dir) => {
    const cfg = parseGoogleSourceConfig(CONFIG, dir);
    const fake = account();
    fake.messages.push(msg('e0000000000000e1', 'e0000000000000e1', NOW - 20 * HOUR, 'Alice Example <alice@example.com>', 'Venue contract', 'The venue contract needs a signature.'));
    fake.failing.add('e0000000000000e1');
    const steps = [];
    for (let i = 0; i < 4; i++) {
      fake.history = i === 0 ? [] : ['e0000000000000e1'];
      fake.historyId = String(1000 + i);
      steps.push(await syncOnce(engine, cfg, fake));
    }
    fake.failing.clear();
    const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
    await requestHoldRetry(engine, SOURCE, String(source!.incarnation), ['e0000000000000e1']);
    fake.history = []; fake.historyId = '1010';
    steps.push(await syncOnce(engine, cfg, fake));
    expectArmMultiuser(engine, backend);
    expect(summarize(steps) as unknown[]).toEqual(EXPECTED_HOLDS);
    return steps.map(s => ({ ...s, checkpoint: null, lastRun: null, jobs: s.jobs.map(j => j.name) }));
  }));
});

/** A slug's dated folder (`YYYY/MM/YYYY-MM-DD-`) as its day relative to NOW (`d-3-`): the dates move with the clock. */
const relative = (slug: string) => slug.replace(/\d{4}\/\d{2}\/(\d{4}-\d{2}-\d{2})-/, (_m, day: string) =>
  `d${Math.round((Date.parse(`${day}T12:00:00Z`) - NOW) / DAY)}-`);

/**
 * The checked projection of each sync (the arms compare everything `afterSync` returns): the receipt, each page's
 * relative slug, type, title and identifying frontmatter, each loop, the facts, the queued jobs and the checkpoint's
 * item holds.
 */
function summarize(steps: Awaited<ReturnType<typeof afterSync>>[]) {
  return steps.map(step => {
    const state = (step.checkpoint as Array<{ state?: { item_holds?: { items: Record<string, { state: string; attempts: number; class: string; code: string }> } } }> | null)?.[0]?.state ?? {};
    return {
      receipt: step.receipt,
      pages: step.pages.map(p => {
        const fm = (p.frontmatter ?? {}) as Record<string, unknown>;
        const keys = ['thread_id', 'message_count', 'event_id', 'google_contact_id', 'company'].filter(k => fm[k] !== undefined).map(k => `${k}=${fm[k]}`);
        return `${relative(p.slug)} ${p.type} "${p.title}" ${keys.join(' ')}`;
      }),
      loops: step.loops.map(l => `${l.type} ${l.status}${l.closedBy ? `/${l.closedBy}` : ''} ${l.detector} ${l.thread ?? '-'} ${l.page ? relative(l.page) : '-'}: ${l.summary}`),
      facts: step.facts, jobs: step.jobs.map(j => j.name), pending: step.pending,
      holds: Object.fromEntries(Object.entries(state.item_holds?.items ?? {}).map(([key, h]) => [key, `${h.class} ${h.code} ${h.state} ${h.attempts}`])),
    };
  });
}

/** The four syncs of the first case, as PGLite answers them. */
const EXPECTED_SYNCS: unknown[] = [
  {
    receipt: {"status": "first_sync", "added": 6, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-96147f83 meeting \"Planning review\" event_id=evt0001",
      "calendar/d1-budget-sync-2a511f22 meeting \"Budget sync\" event_id=evt0002",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=1",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001",
      "people/charlie-example person \"Charlie Example\" google_contact_id=people/c0002",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
      "commitment_owed_by_me open llm_extract - -: Book the caterer",
      "commitment_owed_by_me stale/staleness llm_extract - -: Send the harbor map",
    ],
    facts: [], jobs: [], pending: 0, holds: {},
  },
  {
    receipt: {"status": "synced", "added": 2, "modified": 2, "deleted": 3, "failedFiles": 0, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-moved-96147f83 meeting \"Planning review (moved)\" event_id=evt0001",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=2",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "emails/d-1-dinner-9b0568e9 email \"Dinner\" thread_id=d0000000000000d1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001 company=Acme Example",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
      "unanswered_inbound open deterministic_thread d0000000000000d1 emails/d-1-dinner-9b0568e9: Reply owed to charlie@example.com: \"Dinner\"",
      "commitment_owed_by_me open llm_extract - -: Book the caterer",
      "commitment_owed_by_me stale/staleness llm_extract - -: Send the harbor map",
    ],
    facts: [], jobs: [], pending: 0, holds: {},
  },
  {
    receipt: {"status": "up_to_date", "added": 0, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-moved-96147f83 meeting \"Planning review (moved)\" event_id=evt0001",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=2",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "emails/d-1-dinner-9b0568e9 email \"Dinner\" thread_id=d0000000000000d1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001 company=Acme Example",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
      "unanswered_inbound open deterministic_thread d0000000000000d1 emails/d-1-dinner-9b0568e9: Reply owed to charlie@example.com: \"Dinner\"",
      "commitment_owed_by_me open llm_extract - -: Book the caterer",
      "commitment_owed_by_me stale/staleness llm_extract - -: Send the harbor map",
    ],
    facts: [], jobs: [], pending: 0, holds: {},
  },
  {
    receipt: {"status": "synced", "added": 0, "modified": 0, "deleted": 1, "failedFiles": 0, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-moved-96147f83 meeting \"Planning review (moved)\" event_id=evt0001",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=2",
      "emails/d-1-dinner-9b0568e9 email \"Dinner\" thread_id=d0000000000000d1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001 company=Acme Example",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
      "unanswered_inbound open deterministic_thread d0000000000000d1 emails/d-1-dinner-9b0568e9: Reply owed to charlie@example.com: \"Dinner\"",
      "commitment_owed_by_me open llm_extract - -: Book the caterer",
      "commitment_owed_by_me stale/staleness llm_extract - -: Send the harbor map",
    ],
    facts: [], jobs: [], pending: 0, holds: {},
  },
];

/** The five syncs of the hold case, as PGLite answers them. */
const EXPECTED_HOLDS: unknown[] = [
  {
    receipt: {"status": "partial", "added": 6, "modified": 0, "deleted": 0, "failedFiles": 1, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-96147f83 meeting \"Planning review\" event_id=evt0001",
      "calendar/d1-budget-sync-2a511f22 meeting \"Budget sync\" event_id=evt0002",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=1",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001",
      "people/charlie-example person \"Charlie Example\" google_contact_id=people/c0002",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
    ],
    facts: [], jobs: [], pending: 0, holds: {"e0000000000000e1": "content http_4xx failing 1"},
  },
  {
    receipt: {"status": "partial", "added": 0, "modified": 0, "deleted": 0, "failedFiles": 2, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-96147f83 meeting \"Planning review\" event_id=evt0001",
      "calendar/d1-budget-sync-2a511f22 meeting \"Budget sync\" event_id=evt0002",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=1",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001",
      "people/charlie-example person \"Charlie Example\" google_contact_id=people/c0002",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
    ],
    facts: [], jobs: [], pending: 0, holds: {"e0000000000000e1": "content http_4xx failing 2"},
  },
  {
    receipt: {"status": "partial", "added": 0, "modified": 0, "deleted": 0, "failedFiles": 2, "reason": null, "holds": {"held": 1, "newly_held": 1, "retry_command": "gbrain sources retry-held mail", "status_command": "gbrain sources status mail"}},
    pages: [
      "calendar/d-1-planning-review-96147f83 meeting \"Planning review\" event_id=evt0001",
      "calendar/d1-budget-sync-2a511f22 meeting \"Budget sync\" event_id=evt0002",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=1",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001",
      "people/charlie-example person \"Charlie Example\" google_contact_id=people/c0002",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
    ],
    facts: [], jobs: [], pending: 0, holds: {"e0000000000000e1": "content http_4xx held 3"},
  },
  {
    receipt: {"status": "up_to_date", "added": 0, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null, "holds": {"held": 1, "newly_held": 0, "retry_command": "gbrain sources retry-held mail", "status_command": "gbrain sources status mail"}},
    pages: [
      "calendar/d-1-planning-review-96147f83 meeting \"Planning review\" event_id=evt0001",
      "calendar/d1-budget-sync-2a511f22 meeting \"Budget sync\" event_id=evt0002",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=1",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001",
      "people/charlie-example person \"Charlie Example\" google_contact_id=people/c0002",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
    ],
    facts: [], jobs: [], pending: 0, holds: {"e0000000000000e1": "content http_4xx held 3"},
  },
  {
    receipt: {"status": "synced", "added": 1, "modified": 0, "deleted": 0, "failedFiles": 0, "reason": null, "holds": null},
    pages: [
      "calendar/d-1-planning-review-96147f83 meeting \"Planning review\" event_id=evt0001",
      "calendar/d1-budget-sync-2a511f22 meeting \"Budget sync\" event_id=evt0002",
      "emails/d-3-harbor-venue-075179e7 email \"Harbor venue\" thread_id=a0000000000000a1 message_count=1",
      "emails/d-2-budget-draft-47f322bc email \"Budget draft\" thread_id=b0000000000000b1 message_count=1",
      "emails/d-1-venue-contract-b76f9e49 email \"Venue contract\" thread_id=e0000000000000e1 message_count=1",
      "people/alice-example person \"Alice Example\" google_contact_id=people/c0001",
      "people/charlie-example person \"Charlie Example\" google_contact_id=people/c0002",
    ],
    loops: [
      "unanswered_inbound open deterministic_thread a0000000000000a1 emails/d-3-harbor-venue-075179e7: Reply owed to alice@example.com: \"Harbor venue\"",
      "unanswered_inbound open deterministic_thread b0000000000000b1 emails/d-2-budget-draft-47f322bc: Reply owed to charlie@example.com: \"Budget draft\"",
      "unanswered_inbound open deterministic_thread e0000000000000e1 emails/d-1-venue-contract-b76f9e49: Reply owed to alice@example.com: \"Venue contract\"",
    ],
    facts: [], jobs: [], pending: 0, holds: {},
  },
];
