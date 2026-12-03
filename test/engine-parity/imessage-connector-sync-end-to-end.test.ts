/**
 * Engine parity: a managed iMessage connector sync end to end (row 74a, the imessage kind), on every engine arm
 * (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1, multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: syncs of one iMessage source on a managed brain answer the same on every arm, and between them they
 *    drive every phase of runIMessageSync (imessage-source.ts): the speaker-owner stamp (the source's bound members,
 *    then the owner), the helper's chat listing, the source row read, the per-chat window (the message read, the day
 *    publish, the unchanged-day skip, the emptied-day delete), a chat the helper no longer lists, the held-day rebuild
 *    (one day published again from its own read, one found empty with no page), the database-mode apply, the window
 *    close and the state save. The first case syncs three times: sync 1 publishes three days over two chats, sync 2
 *    edits one day, empties one and adds one, sync 3 skips the unchanged day and deletes the days of the chat the
 *    helper stopped listing. The second case renders two days too large three syncs (they are held), skips them, then
 *    asks for a retry (the `gbrain sources retry-held` request) once both days are outside the window and rebuilds them:
 *    one publishes, one has no messages left and no page. After each sync, the receipt, the source's pages, the
 *    connector state, the connector checkpoint and the fact extractions the publications queued are the same as on
 *    PGLite.
 *  - Regression: on a managed Rust brain the sync refused `engine_capability_missing` (raw_sql) before it asked the
 *    helper for anything (row 74a in docs/designs/RUST_ENGINE.md, persistence/connector-kind-stop.ts).
 *  - Why existing coverage misses it: imessage-source.test.ts and imessage-owned-folder.test.ts run unmanaged syncs on
 *    PGLite and Postgres only; the per-kind refusal pin (retired with row 74a) pinned the refusal, not a sync.
 *  - Seam: the GBrain Helper transport (test/helpers/imessage-helper-fixture.ts over a mutable synthetic Mac). Real
 *    engines, real managed mode, the real write consumer.
 *  - Served Rust arm (GBRAIN_TEST_RUST_SERVED=1): the client has no store, so the arm check reads the owner behind it
 *    (expectArmMultiuser); the receipts, pages, state and checkpoint compared are what the client reads back.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { expectArmMultiuser, withManagedConnectorBrain } from './managed-connector-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { options } from '../helpers/connector-fixture.ts';
import { helperFetch, HELPER_TEST_TOKEN, type FakeChat, type FakeHelper } from '../helpers/imessage-helper-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import { runIMessageSync, type IMessageChatState } from '../../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../../src/core/imessage/source-config.ts';
import { imessageChatKey } from '../../src/core/imessage/render.ts';
import { imessageHelper } from '../../src/core/apple/helper-client.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { requestHoldRetry } from '../../src/core/connectors/item-holds-store.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'texts';
/** A real sync's options: fact extraction stays on, embedding is off (no provider key). */
const SYNC_OPTIONS = { ...options, noExtract: false };
const CONFIG = { kind: 'imessage', i_lookback_days: 1, i_timezone: 'UTC', federated: false };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-06-15T12:00:00Z');
const ALICE = '+15555550100';
const GROUP = 'chat-group-0001';
const TOO_LARGE = 'x'.repeat(2_200_000);
type Cfg = ReturnType<typeof parseIMessageSourceConfig>;

/** The Mac now; each sync edits it. */
function mac(): FakeHelper {
  return { token: HELPER_TEST_TOKEN, calls: [], chats: [
    { threadId: ALICE, displayName: 'Alice Example', participants: [ALICE], messages: [
      { rowid: 10, at: T0 - 2 * DAY, text: 'Lunch at noon tomorrow?' },
      { rowid: 11, at: T0 - 2 * DAY + HOUR, text: 'Yes, see you there.', fromMe: true },
      { rowid: 12, at: T0 - DAY, text: 'Running ten minutes late.' },
    ] },
    { threadId: GROUP, displayName: 'Harbor Planning', participants: [ALICE, '+15555550101'], isGroup: true, messages: [
      { rowid: 20, at: T0 - DAY + HOUR, text: 'The venue is booked.', from: 'Charlie Example' },
    ] },
  ] };
}

/** What one sync left: its receipt, the source's pages, the connector state and the run's checkpoint. */
async function afterSync(engine: BrainEngine, result: SyncResult, cfg: Cfg) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
  const state = await readManagedConnectorState(engine, SOURCE, String(source!.incarnation));
  const pages = await Promise.all((await engine.listPages({ sourceId: SOURCE, limit: 100 })).map(p => p.slug).sort()
    .map(async (slug) => {
      const page = await engine.getPage(slug, { sourceId: SOURCE });
      const fm = (page?.frontmatter ?? {}) as { visibility?: string; imessage_chat?: string; date?: string; messages?: number; speaker_owner?: unknown };
      return { slug, title: page?.title, chat: fm.imessage_chat ?? null, date: fm.date ?? null, visibility: fm.visibility ?? null,
        messages: fm.messages ?? null, speakerOwner: fm.speaker_owner ?? null,
        lines: page?.compiled_truth.split('\n').filter(line => line.startsWith('**') && !line.startsWith('**Chat:**')).map(line => line.trim()) ?? [] };
    }));
  const session = (await beginConnectorSync(engine, SOURCE, 'imessage', cfg, { ...options }))!;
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
    checkpoint: (checkpoint?.completed_keys as Array<{ run: string; state: { item_holds?: { items: Record<string, Record<string, unknown>> }; record_status?: Record<string, unknown> } }> | undefined)
      ?.map(key => ({ ...key, state: { ...key.state,
        record_status: key.state.record_status && { ...key.state.record_status, checked_at: typeof key.state.record_status.checked_at },
        item_holds: key.state.item_holds && { ...key.state.item_holds, items: Object.fromEntries(
          Object.entries(key.state.item_holds.items).map(([id, hold]) => [id, { ...hold, first_failed_at: typeof hold.first_failed_at, last_failed_at: typeof hold.last_failed_at,
            next_attempt_at: typeof hold.next_attempt_at, held_at: typeof hold.held_at }])) } } })) ?? null,
  };
}

/** One sync of SOURCE over `fake` at Mac time `now`, then what it left. */
async function syncOnce(engine: BrainEngine, cfg: Cfg, fake: FakeHelper, now: number) {
  const helper = imessageHelper({ sourceId: SOURCE, port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(fake) as never });
  const result = await runIMessageSync(engine, SOURCE, cfg, SYNC_OPTIONS as never, { helper, now: () => now });
  await disposePersistenceConsumer(engine);
  return afterSync(engine, result, cfg);
}

/** Run ids are random per arm: each becomes the number of the sync that wrote it. */
function labelRuns<T extends { checkpoint: Array<{ run: string }> | null }>(steps: T[]): T[] {
  const runs = new Map<string, string>();
  const label = (run: string) => runs.get(run) ?? (runs.set(run, `sync ${runs.size + 1}`), runs.get(run)!);
  return steps.map(step => ({ ...step, checkpoint: step.checkpoint?.map(key => ({ ...key, run: label(key.run) })) ?? null }));
}


describe('engine parity: a managed iMessage connector sync end to end', () => {
  parityTest('three syncs publish, edit, empty, add, skip and drop unlisted iMessage days; the pages, state and checkpoint match', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async () => {
    const cfg = parseIMessageSourceConfig(CONFIG);
    const fake = mac();
    const [alice, group] = fake.chats as [FakeChat, FakeChat];
    const first = await syncOnce(engine, cfg, fake, T0);
    // 06-14 is edited; 06-15 (only in the group) gains a message; the group's 06-14 is emptied by an unsend.
    alice.messages[2]!.text = 'Running twenty minutes late.';
    alice.messages[2]!.edited = true;
    group.messages[0]!.retracted = true;
    group.messages.push({ rowid: 21, at: T0 + 2 * HOUR, text: 'Dinner is at seven.', from: 'Charlie Example' });
    const second = await syncOnce(engine, cfg, fake, T0 + DAY);
    // The group chat is deleted on the Mac: the helper stops listing it, so its days in the window are removed.
    fake.chats.splice(1, 1);
    const third = await syncOnce(engine, cfg, fake, T0 + DAY + 2 * HOUR);
    expectArmMultiuser(engine, backend);
    const out = labelRuns([first, second, third]);
    expect(summarize(out) as unknown[]).toEqual(EXPECTED_SYNCS);
    return out;
  }));

  parityTest('two days too large to render are held for three syncs, then rebuilt on their own after a retry request once outside the window', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async () => {
    const cfg = parseIMessageSourceConfig(CONFIG);
    const fake: FakeHelper = { token: HELPER_TEST_TOKEN, calls: [], chats: [{ threadId: ALICE, displayName: 'Alice Example', participants: [ALICE], messages: [
      { rowid: 30, at: T0 - DAY, text: TOO_LARGE },
      { rowid: 31, at: T0 - 2 * HOUR, text: TOO_LARGE },
    ] }] };
    const alice = fake.chats[0]!;
    const steps = [];
    for (let hour = 0; hour < 3; hour++) steps.push(await syncOnce(engine, cfg, fake, T0 + hour * HOUR));
    // A content hold has no automatic retry: both days stay held and are skipped.
    steps.push(await syncOnce(engine, cfg, fake, T0 + 2 * DAY));
    // The retry request (what `gbrain sources retry-held` schedules), once both days are outside the window: the 06-14
    // message was shortened on the Mac, and the 06-15 message was deleted, leaving that day with no messages.
    alice.messages = [{ rowid: 30, at: T0 - DAY, text: 'A shorter note.' }];
    const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
    const chat = imessageChatKey(ALICE);
    await requestHoldRetry(engine, SOURCE, String(source!.incarnation), [`${chat}/2026-06-14`, `${chat}/2026-06-15`]);
    steps.push(await syncOnce(engine, cfg, fake, T0 + 4 * DAY));
    expectArmMultiuser(engine, backend);
    const out = labelRuns(steps);
    expect(summarize(out) as unknown[]).toEqual(EXPECTED_HOLDS);
    return out;
  }));
});

/** Chat keys are hashes of the thread id: the summary names the chat instead. */
const CHAT_NAMES: Record<string, string> = { [imessageChatKey(ALICE)]: 'alice', [imessageChatKey(GROUP)]: 'group' };
const named = (text: string) => Object.entries(CHAT_NAMES).reduce((out, [key, name]) => out.split(key).join(name), text);

/**
 * The checked projection of each sync (the arms compare everything `afterSync` returns): the receipt, the queued
 * extractions, each page's chat, date, visibility, owner stamp and message lines, and the checkpoint's chats and holds.
 */
function summarize(steps: Awaited<ReturnType<typeof afterSync>>[]) {
  return steps.map(step => {
    const state = (step.checkpoint?.[0]?.state ?? {}) as { chats?: Record<string, IMessageChatState>; item_holds?: { items: Record<string, { state: string; attempts: number; class: string; code: string }> }; record_status?: { record: string; reason: string | null } };
    return {
      receipt: step.receipt, extractions: step.extractions.map(e => named(e.split(' ')[0]!)), admissions: step.lastRun?.page_admissions,
      pages: step.pages.map(p => `${named(p.slug)} ${p.visibility} ${p.messages} owner=${JSON.stringify(p.speakerOwner)}: ${p.lines.join(' | ')}`),
      chats: Object.fromEntries(Object.entries(state.chats ?? {}).map(([key, c]) => [CHAT_NAMES[key] ?? key, `to ${c.committed_to} days ${Object.keys(c.days).sort().join(',')}`])),
      holds: Object.fromEntries(Object.entries(state.item_holds?.items ?? {}).map(([key, h]) => [named(key), `${h.class} ${h.code} ${h.state} ${h.attempts}`])),
      record: state.record_status ? `${state.record_status.record} ${state.record_status.reason}` : null,
    };
  });
}

const OWNER_ME = 'owner={"basis":"is_from_me","label":"Me","turns":1}';
const page = {
  lunch: `imessage/alice/2026-06-13 private 2 ${OWNER_ME}: **Alice Example** (2026-06-13 12:00 PM): Lunch at noon tomorrow? | **Me** (2026-06-13 1:00 PM): Yes, see you there.`,
  late: 'imessage/alice/2026-06-14 private 1 owner=null: **Alice Example** (2026-06-14 12:00 PM): Running ten minutes late.',
  edited: 'imessage/alice/2026-06-14 private 1 owner=null: **Alice Example** (2026-06-14 12:00 PM): Running twenty minutes late. _(edited)_',
  venue: 'imessage/group/2026-06-14 private 1 owner=null: **Charlie Example** (2026-06-14 1:00 PM): The venue is booked.',
  dinner: 'imessage/group/2026-06-15 private 1 owner=null: **Charlie Example** (2026-06-15 2:00 PM): Dinner is at seven.',
};
const receipt = (status: string, added: number, modified: number, deleted: number, failedFiles = 0, holds: unknown = null) =>
  ({ status, added, modified, deleted, failedFiles, reason: failedFiles ? 'connector_item_failures' : null, holds });
const MANAGED = 'database managed';

// The pages are private, so no fact extraction is queued for them. Pages sort by slug, and the group's chat key sorts first.
const EXPECTED_SYNCS: unknown[] = [
  { receipt: receipt('synced', 3, 0, 0), extractions: [], admissions: 3, pages: [page.venue, page.lunch, page.late],
    chats: { group: 'to 2026-06-15T12:00:00.000Z days 2026-06-14', alice: 'to 2026-06-15T12:00:00.000Z days 2026-06-13,2026-06-14' }, holds: {}, record: MANAGED },
  // The edited day re-publishes, the unsent group day is deleted, the new group day is added.
  { receipt: receipt('synced', 1, 1, 1), extractions: [], admissions: 3, pages: [page.dinner, page.lunch, page.edited],
    chats: { group: 'to 2026-06-16T12:00:00.000Z days 2026-06-15', alice: 'to 2026-06-16T12:00:00.000Z days 2026-06-14' }, holds: {}, record: MANAGED },
  // The unchanged 06-14 day is skipped; the unlisted group chat's 06-15 day is deleted.
  { receipt: receipt('synced', 0, 0, 1), extractions: [], admissions: 1, pages: [page.lunch, page.edited],
    chats: { group: 'to 2026-06-16T14:00:00.000Z days ', alice: 'to 2026-06-16T14:00:00.000Z days 2026-06-14' }, holds: {}, record: MANAGED },
];

const heldSummary = (newlyHeld: number) => ({ held: 2, newly_held: newlyHeld, retry_command: `gbrain sources retry-held ${SOURCE}`, status_command: `gbrain sources status ${SOURCE}` });
const tooLarge = (rec: unknown, committedTo: string, state: string, attempts: number) => ({
  receipt: rec, extractions: [], admissions: 0, pages: [], chats: { alice: `to ${committedTo} days ` },
  holds: { 'alice/2026-06-14': `content connector_item_too_large ${state} ${attempts}`, 'alice/2026-06-15': `content connector_item_too_large ${state} ${attempts}` },
  record: MANAGED,
});

const EXPECTED_HOLDS: unknown[] = [
  tooLarge(receipt('partial', 0, 0, 0, 2), '2026-06-15T12:00:00.000Z', 'failing', 1),
  tooLarge(receipt('partial', 0, 0, 0, 2), '2026-06-15T13:00:00.000Z', 'failing', 2),
  tooLarge(receipt('partial', 0, 0, 0, 2, heldSummary(2)), '2026-06-15T14:00:00.000Z', 'held', 3),
  // Not retried: both held days are skipped, and the run is up to date.
  tooLarge(receipt('up_to_date', 0, 0, 0, 0, heldSummary(0)), '2026-06-17T12:00:00.000Z', 'held', 3),
  // Retried and outside the window: 06-14 is read again and published; 06-15 has no messages and no page, so nothing is written.
  { receipt: receipt('synced', 1, 0, 0), extractions: [], admissions: 1,
    pages: ['imessage/alice/2026-06-14 private 1 owner=null: **Alice Example** (2026-06-14 12:00 PM): A shorter note.'],
    chats: { alice: 'to 2026-06-19T12:00:00.000Z days ' }, holds: {}, record: MANAGED },
];
