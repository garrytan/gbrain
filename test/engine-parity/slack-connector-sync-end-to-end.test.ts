/**
 * Engine parity: a managed Slack connector sync end to end (row 74a, the slack kind), on every engine arm
 * (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1, multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: syncs of one Slack source on a managed brain answer the same on every arm, and between them they drive
 *    every phase of runSlackSync (slack-source.ts): the account probe and pin, the source row read, the first-sync
 *    channel probe, the per-channel window (history read, thread replies, the user listing, the day publish, the
 *    unchanged-day skip, the deleted-day sweep), the private re-stamp of a channel that became private, the held-day
 *    rebuild (one day published again from its own history read, one found empty with no page), the window close and
 *    the state save. The first case syncs three times: sync 1 publishes four days over two channels, sync 2 edits one
 *    day, removes one and adds one, sync 3 skips the unchanged days and re-stamps the channel that became private. The
 *    second case fails two days' thread reads three syncs (they are held), skips them while their retry is not due, and
 *    then, once it is due and both days are outside the window, rebuilds them: one publishes, one has no messages left.
 *    After each sync, the receipt, the source's pages, the connector state, the connector checkpoint and the fact
 *    extractions the publications queued are the same as on PGLite.
 *  - Regression: on a managed Rust brain the sync refused `engine_capability_missing` (raw_sql) before it asked Slack
 *    for anything (row 74a in docs/designs/RUST_ENGINE.md, persistence/connector-kind-stop.ts).
 *  - Why existing coverage misses it: slack-source.test.ts runs an unmanaged sync, and slack-source-managed.test.ts runs
 *    on PGLite only; the per-kind refusal pin (retired with row 74a) pinned the refusal, not a sync.
 *  - Seam: the Slack Web API transport (test/helpers/slack-fixture.ts over a mutable synthetic workspace). Real
 *    engines, real managed mode, the real write consumer.
 *  - Served Rust arm (GBRAIN_TEST_RUST_SERVED=1): the client has no store, so the arm check reads the owner behind it
 *    (expectArmMultiuser); the receipts, pages, state and checkpoint compared are what the client reads back.
 */
import { describe, expect, setSystemTime } from 'bun:test';
import { parityArms } from './harness.ts';
import { expectArmMultiuser, withManagedConnectorBrain } from './managed-connector-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { json, options } from '../helpers/connector-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from '../helpers/slack-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import { runSlackSync, type SlackChannelState } from '../../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../../src/core/slack/source-config.ts';
import { slackApi } from '../../src/core/slack/client.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'chat';
/** A real sync's options: fact extraction stays on, embedding is off (no provider key). */
const SYNC_OPTIONS = { ...options, noExtract: false };
const CONFIG = { kind: 'slack', s_channels: 'CGENERAL01,CRANDOM001', s_record: 'database', s_lookback_days: 1, federated: false };
const ONE_CHANNEL = { ...CONFIG, s_channels: 'CGENERAL01' };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-06-15T12:00:00Z');
type Cfg = ReturnType<typeof parseSlackSourceConfig>;

/** The workspace now; each sync edits it. */
function world(): FakeSlack {
  return { teamId: 'TACME00001', calls: [], users: { UALICE0001: { name: 'Alice Example' }, UCHARLIE01: { name: 'Charlie Example' } }, channels: [
    { id: 'CGENERAL01', name: 'general', messages: [
      { ts: slackTs(T0 - 2 * DAY), user: 'UALICE0001', text: 'Kickoff notes.', replies: [{ ts: slackTs(T0 - 2 * DAY + HOUR), user: 'UCHARLIE01', text: 'Thanks <@UALICE0001>.' }] },
      { ts: slackTs(T0 - DAY), user: 'UCHARLIE01', text: 'Planning for the launch.' },
      { ts: slackTs(T0 - 2 * HOUR), user: 'UALICE0001', text: 'Status update.' },
    ] },
    { id: 'CRANDOM001', name: 'random', messages: [{ ts: slackTs(T0 - DAY + HOUR), user: 'UALICE0001', text: 'Lunch plans.' }] },
  ] };
}

/** The fake transport, with the thread reads of `failing` parent timestamps refused (an item-scoped Slack error). */
function transport(fake: FakeSlack, failing: Set<string>) {
  const base = slackFetch(fake);
  return async (url: string, init: RequestInit) => {
    const ts = new URL(url).searchParams.get('ts');
    if (url.includes('conversations.replies') && ts && failing.has(ts)) return json({ ok: false, error: 'internal_error' });
    return base(url, init);
  };
}

/** What one sync left: its receipt, the source's pages, the connector state and the run's checkpoint. */
async function afterSync(engine: BrainEngine, result: SyncResult, cfg: Cfg) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
  const state = await readManagedConnectorState(engine, SOURCE, String(source!.incarnation));
  const pages = await Promise.all((await engine.listPages({ sourceId: SOURCE, limit: 100 })).map(p => p.slug).sort()
    .map(async (slug) => {
      const page = await engine.getPage(slug, { sourceId: SOURCE });
      const fm = (page?.frontmatter ?? {}) as { visibility?: string; slack_channel_id?: string; date?: string };
      return { slug, title: page?.title, channel: fm.slack_channel_id ?? null, date: fm.date ?? null, visibility: fm.visibility ?? null,
        lines: page?.compiled_truth.split('\n').filter(line => /Example|notes|launch|update|plans|Thanks|Follow|edited/i.test(line)).map(line => line.trim()) ?? [] };
    }));
  const session = (await beginConnectorSync(engine, SOURCE, 'slack', cfg, { ...options }))!;
  const [checkpoint] = await engine.runSyncStatement<{ completed_keys: unknown }>('checkpoint_keys', ['managed-connector', session.checkpointKey]);
  const holds = (result as { connectorHolds?: unknown }).connectorHolds ?? null;
  const extractions = (await engine.listJobs({ name: 'facts-absorb', limit: 100 }))
    .map(job => job.data as { sourceId?: string; slug?: string; source?: string; visibility?: string; notabilityFilter?: string })
    .filter(data => data.sourceId === SOURCE)
    .map(({ slug, source, visibility, notabilityFilter }) => `${slug} ${source} ${visibility} ${notabilityFilter}`).sort();
  return {
    extractions,
    receipt: { status: result.status, added: result.added, modified: result.modified, deleted: result.deleted, failedFiles: result.failedFiles ?? 0,
      reason: (result as { reason?: string }).reason ?? null, holds },
    pages, pending: state.pending.length, account: state.account !== null,
    lastRun: state.last_run && { ...state.last_run, finished_at: typeof state.last_run.finished_at as string },
    checkpoint: (checkpoint?.completed_keys as Array<{ run: string; state: { item_holds?: { items: Record<string, Record<string, unknown>> } } }> | undefined)
      ?.map(key => ({ ...key, state: { ...key.state, item_holds: key.state.item_holds && { ...key.state.item_holds, items: Object.fromEntries(
        Object.entries(key.state.item_holds.items).map(([id, hold]) => [id, { ...hold, first_failed_at: typeof hold.first_failed_at, last_failed_at: typeof hold.last_failed_at,
          next_attempt_at: typeof hold.next_attempt_at, held_at: typeof hold.held_at }])) } } })) ?? null,
  };
}

/** One sync of SOURCE over `fake` at Slack time `now`, then what it left. */
async function syncOnce(engine: BrainEngine, cfg: Cfg, fake: FakeSlack, now: number, failing = new Set<string>()) {
  const api = slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: transport(fake, failing) as never, sleep: async () => {}, minDelayMs: 0, now: () => now });
  const result = await runSlackSync(engine, SOURCE, cfg, SYNC_OPTIONS as never, { api, now: () => now });
  await disposePersistenceConsumer(engine);
  return afterSync(engine, result, cfg);
}

/** Run ids are random per arm: each becomes the number of the sync that wrote it. */
function labelRuns<T extends { checkpoint: Array<{ run: string }> | null }>(steps: T[]): T[] {
  const runs = new Map<string, string>();
  const label = (run: string) => runs.get(run) ?? (runs.set(run, `sync ${runs.size + 1}`), runs.get(run)!);
  return steps.map(step => ({ ...step, checkpoint: step.checkpoint?.map(key => ({ ...key, run: label(key.run) })) ?? null }));
}


describe('engine parity: a managed Slack connector sync end to end', () => {
  parityTest('three syncs publish, edit, remove, add, skip and re-stamp private Slack days; the pages, state and checkpoint match', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async () => {
    const cfg = parseSlackSourceConfig(CONFIG, '');
    const fake = world();
    const [general, random] = fake.channels as [FakeSlack['channels'][number], FakeSlack['channels'][number]];
    const first = await syncOnce(engine, cfg, fake, T0);
    general.messages[1]!.text = 'Planning for the launch, edited.';
    general.messages[1]!.edited = { ts: slackTs(T0 + HOUR) };
    general.messages.splice(2, 1);
    general.messages.push({ ts: slackTs(T0 + DAY - HOUR), user: 'UCHARLIE01', text: 'Follow-up from Charlie.' });
    const second = await syncOnce(engine, cfg, fake, T0 + DAY);
    random.isPrivate = true;
    const third = await syncOnce(engine, cfg, fake, T0 + 2 * DAY);
    expectArmMultiuser(engine, backend);
    const out = labelRuns([first, second, third]);
    expect(summarize(out) as unknown[]).toEqual(EXPECTED_SYNCS);
    return out;
  }));

  parityTest('two days whose thread reads fail three syncs are held, then rebuilt on their own once due and outside the window', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => ONE_CHANNEL, async () => {
    const cfg = parseSlackSourceConfig(ONE_CHANNEL, '');
    const fake = world();
    fake.channels.splice(1, 1);
    const general = fake.channels[0]!;
    // Two threads, on 06-14 and 06-15; their reply reads fail.
    general.messages = [
      { ts: slackTs(T0 - DAY), user: 'UCHARLIE01', text: 'Planning for the launch.', replies: [{ ts: slackTs(T0 - DAY + HOUR), user: 'UALICE0001', text: 'Thanks <@UCHARLIE01>.' }] },
      { ts: slackTs(T0 - 2 * HOUR), user: 'UALICE0001', text: 'Status update.', replies: [{ ts: slackTs(T0 - HOUR), user: 'UCHARLIE01', text: 'Follow-up.' }] },
    ];
    const failing = new Set(general.messages.map(m => m.ts));
    const steps = [];
    for (let hour = 0; hour < 3; hour++) steps.push(await syncOnce(engine, cfg, fake, T0 + hour * HOUR, failing));
    // Not due yet: both days stay held and are skipped.
    steps.push(await syncOnce(engine, cfg, fake, T0 + 2 * DAY));
    // Due (the retry clock is the wall clock: past the first transient backoff), and both days are outside the window:
    // the 06-14 thread reads again, and the 06-15 day has no messages left upstream.
    failing.clear();
    general.messages.splice(1, 1);
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    try { steps.push(await syncOnce(engine, cfg, fake, T0 + 4 * DAY)); } finally { setSystemTime(); }
    expectArmMultiuser(engine, backend);
    const out = labelRuns(steps);
    expect(summarize(out) as unknown[]).toEqual(EXPECTED_HOLDS);
    return out;
  }));
});

/**
 * The checked projection of each sync (the arms compare everything `afterSync` returns): the receipt, the queued
 * extractions, each page's channel, date, visibility and message lines, and the checkpoint's channels and holds.
 */
function summarize(steps: Awaited<ReturnType<typeof afterSync>>[]) {
  return steps.map(step => {
    const state = (step.checkpoint?.[0]?.state ?? {}) as { channels?: Record<string, SlackChannelState>; item_holds?: { items: Record<string, { state: string; attempts: number; class: string }> }; users_listed_at?: string | null };
    return {
      receipt: step.receipt, extractions: step.extractions.map(e => e.split(' ')[0]), admissions: step.lastRun?.page_admissions,
      pages: step.pages.map(p => `${p.slug} ${p.visibility ?? 'public'}: ${p.lines.join(' | ')}`),
      channels: Object.fromEntries(Object.entries(state.channels ?? {}).map(([id, c]) => [id, `${c.private ? 'private' : 'public'} to ${c.committed_to} days ${Object.keys(c.days).join(',')}`])),
      holds: Object.fromEntries(Object.entries(state.item_holds?.items ?? {}).map(([key, h]) => [key, `${h.class} ${h.state} ${h.attempts}`])),
      usersListedAt: state.users_listed_at ?? null,
    };
  });
}

const page = {
  kickoff: 'slack/cgeneral01/2026-06-13 public: **Alice Example** (2026-06-13 12:00 PM): Kickoff notes. | **Charlie Example** (2026-06-13 1:00 PM): \u21b3 Thanks @Alice Example.',
  planning: 'slack/cgeneral01/2026-06-14 public: **Charlie Example** (2026-06-14 12:00 PM): Planning for the launch.',
  edited: 'slack/cgeneral01/2026-06-14 public: **Charlie Example** (2026-06-14 12:00 PM): Planning for the launch, edited. _(edited)_',
  status: 'slack/cgeneral01/2026-06-15 public: **Alice Example** (2026-06-15 10:00 AM): Status update.',
  followUp: 'slack/cgeneral01/2026-06-16 public: **Charlie Example** (2026-06-16 11:00 AM): Follow-up from Charlie.',
  lunch: (visibility: string) => `slack/crandom001/2026-06-14 ${visibility}: **Alice Example** (2026-06-14 1:00 PM): Lunch plans.`,
};
const synced = (added: number, modified: number, deleted: number) => ({ status: 'synced', added, modified, deleted, failedFiles: 0, reason: null, holds: null });
const slugs = { kickoff: 'slack/cgeneral01/2026-06-13', planning: 'slack/cgeneral01/2026-06-14', status: 'slack/cgeneral01/2026-06-15',
  followUp: 'slack/cgeneral01/2026-06-16', lunch: 'slack/crandom001/2026-06-14' };

const EXPECTED_SYNCS: unknown[] = [
  { receipt: synced(4, 0, 0), extractions: [slugs.kickoff, slugs.planning, slugs.status, slugs.lunch], admissions: 4,
    pages: [page.kickoff, page.planning, page.status, page.lunch('public')],
    channels: { CGENERAL01: 'public to 2026-06-15T12:00:00.000Z days 2026-06-13,2026-06-14,2026-06-15', CRANDOM001: 'public to 2026-06-15T12:00:00.000Z days 2026-06-14' },
    holds: {}, usersListedAt: '2026-06-15T12:00:00.000Z' },
  // The edited day re-publishes (a second extraction), the emptied day is deleted, the new day is added.
  { receipt: synced(1, 1, 1), extractions: [slugs.kickoff, slugs.planning, slugs.planning, slugs.status, slugs.followUp, slugs.lunch], admissions: 3,
    pages: [page.kickoff, page.edited, page.followUp, page.lunch('public')],
    channels: { CGENERAL01: 'public to 2026-06-16T12:00:00.000Z days 2026-06-14,2026-06-16', CRANDOM001: 'public to 2026-06-16T12:00:00.000Z days 2026-06-14' },
    holds: {}, usersListedAt: '2026-06-15T12:00:00.000Z' },
  // The unchanged 06-16 day is skipped; #random became private, so its day outside the window is re-stamped private.
  { receipt: synced(0, 1, 0), extractions: [slugs.kickoff, slugs.planning, slugs.planning, slugs.status, slugs.followUp, slugs.lunch, slugs.lunch], admissions: 1,
    pages: [page.kickoff, page.edited, page.followUp, page.lunch('private')],
    channels: { CGENERAL01: 'public to 2026-06-17T12:00:00.000Z days 2026-06-16', CRANDOM001: 'private to 2026-06-17T12:00:00.000Z days ' },
    holds: {}, usersListedAt: '2026-06-15T12:00:00.000Z' },
];

const partial = (holds: Record<string, unknown> | null = null) =>
  ({ status: 'partial', added: 0, modified: 0, deleted: 0, failedFiles: 2, reason: 'connector_item_failures', holds });
const failing = (receipt: unknown, committedTo: string, state: string, attempts: number) => ({
  receipt, extractions: [], admissions: 0, pages: [],
  channels: { CGENERAL01: `public to ${committedTo} days ` },
  holds: { 'CGENERAL01/2026-06-14': `transient ${state} ${attempts}`, 'CGENERAL01/2026-06-15': `transient ${state} ${attempts}` },
  usersListedAt: null,
});
const heldSummary = (newlyHeld: number) => ({ held: 2, newly_held: newlyHeld, retry_command: `gbrain sources retry-held ${SOURCE}`, status_command: `gbrain sources status ${SOURCE}` });

const EXPECTED_HOLDS: unknown[] = [
  failing(partial(), '2026-06-15T12:00:00.000Z', 'failing', 1),
  failing(partial(), '2026-06-15T13:00:00.000Z', 'failing', 2),
  failing(partial(heldSummary(2)), '2026-06-15T14:00:00.000Z', 'held', 3),
  // Not due: both held days are skipped, and the run is up to date.
  failing({ ...synced(0, 0, 0), status: 'up_to_date', holds: heldSummary(0) }, '2026-06-17T12:00:00.000Z', 'held', 3),
  // Due and outside the window: 06-14 is read again and published; 06-15 has no messages and no page, so nothing is written.
  { receipt: synced(1, 0, 0), extractions: [slugs.planning], admissions: 1,
    pages: ['slack/cgeneral01/2026-06-14 public: **Charlie Example** (2026-06-14 12:00 PM): Planning for the launch. | **Alice Example** (2026-06-14 1:00 PM): \u21b3 Thanks @Charlie Example.'],
    channels: { CGENERAL01: 'public to 2026-06-19T12:00:00.000Z days ' }, holds: {}, usersListedAt: '2026-06-19T12:00:00.000Z' },
];
