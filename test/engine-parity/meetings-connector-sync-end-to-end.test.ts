/**
 * Engine parity: a managed meetings connector sync end to end (row 74a, the meetings kind), on every engine arm
 * (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1, multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: three syncs of one meetings source on a managed brain answer the same on every arm, and between them
 *    they drive every phase of runMeetingsSync (meetings-source.ts): the account probe and pin, the deferred-meeting
 *    pass, the window listing and fetch, the held-item retry, the deleted-upstream sweep, the window close and the
 *    state save. Sync 1 publishes a finished meeting, defers one whose summary is not ready and fails one whose fetch
 *    breaks (its window stays open). Sync 2 publishes the deferred one from the deferred pass, fetches the failed one
 *    again from the listing and closes the window. Sync 3 rewrites the second meeting (its title and summary changed),
 *    removes the first, which the provider no longer has, and skips the unchanged third. A second case drives the
 *    held-item pass: a meeting whose fetch fails three syncs is held, and a fourth sync, once its retry is due and the
 *    listing no longer shows it, publishes it. After each, the receipt, the source's pages, the connector state, the
 *    connector checkpoint and the fact extractions the publications queued (meetings is a facts connector, so the
 *    syncs run with extraction on) are the same as on PGLite.
 *  - Regression: on a managed Rust brain the sync refused `engine_capability_missing` (raw_sql) before it asked the
 *    provider for anything (row 74a in docs/designs/RUST_ENGINE.md, persistence/connector-kind-stop.ts).
 *  - Why existing coverage misses it: meetings-sync.test.ts runs an unmanaged sync, and the managed meetings suites run
 *    on PGLite only; the per-kind refusal pin (retired with row 74a) pinned the refusal, not a sync.
 *  - Seam: the Fireflies transport (a scripted fetch over a mutable list of synthetic meetings). Real engines, real
 *    managed mode, the real write consumer.
 *  - Served Rust arm (GBRAIN_TEST_RUST_SERVED=1): the client has no store, so the arm check reads the owner behind it
 *    (expectArmMultiuser); the receipts, pages, state and checkpoint compared are what the client reads back.
 */
import { describe, expect, setSystemTime } from 'bun:test';
import { parityArms } from './harness.ts';
import { expectArmMultiuser, withManagedConnectorBrain } from './managed-connector-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { json, options } from '../helpers/connector-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import { runMeetingsSync } from '../../src/core/meetings/meetings-source.ts';
import { parseMeetingsSourceConfig } from '../../src/core/meetings/source-config.ts';
import { firefliesProvider } from '../../src/core/meetings/providers/fireflies.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'meet';
/** A real sync's options: fact extraction stays on (meetings is a facts connector), embedding is off (no provider key). */
const SYNC_OPTIONS = { ...options, noExtract: false };
const CONFIG = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';

interface Meeting { id: string; title: string; date: number; summary: string | null; fails?: boolean; down?: boolean; unlisted?: boolean }

/** The provider's meetings now; each sync edits it. */
function world(): Meeting[] {
  return [
    { id: 'm-1', title: 'Planning', date: T0 - DAY, summary: 'Summary of planning.' },
    { id: 'm-2', title: 'Retro', date: T0 - 2 * HOUR, summary: null },
    { id: 'm-3', title: 'Review', date: T0 - 3 * HOUR, summary: 'Summary of review.', fails: true },
  ];
}

function fireflies(meetings: Meeting[]) {
  return async (_url: string, init: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-1', email: OWNER, name: 'Owner Example' } } });
    if (query.includes('GbrainTranscripts')) {
      return json({ data: { transcripts: Number(variables.skip ?? 0) ? [] : meetings.filter(m => !m.unlisted).map(({ id, title, date }) => ({ id, title, date })) } });
    }
    const m = meetings.find(x => x.id === variables.id);
    if (!m) return json({ data: { transcript: null } });
    if (m.fails) return json({ data: {} });
    if (m.down) return new Response('unavailable', { status: 503 });
    const attendees = [OWNER, 'alice@example.invalid'];
    return json({ data: { transcript: {
      id: m.id, title: m.title, date: m.date, duration: 30, transcript_url: `https://app.fireflies.example/view/${m.id}`,
      organizer_email: OWNER, participants: attendees, meeting_attendees: attendees.map(email => ({ email, displayName: email.split('@')[0] })),
      summary: m.summary ? { overview: m.summary, action_items: '', keywords: [] } : null,
    } } });
  };
}

/** What one sync left: its receipt, the source's pages, the connector state and the run's checkpoint. */
async function afterSync(engine: BrainEngine, result: SyncResult, cfg: ReturnType<typeof parseMeetingsSourceConfig>) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
  const state = await readManagedConnectorState(engine, SOURCE, String(source!.incarnation));
  const pages = await Promise.all((await engine.listPages({ sourceId: SOURCE, limit: 100 })).map(p => p.slug).sort()
    .map(async (slug) => {
      const page = await engine.getPage(slug, { sourceId: SOURCE });
      return { slug, title: page?.title, meetingId: (page?.frontmatter as { meeting_id?: string } | undefined)?.meeting_id,
        summary: page?.compiled_truth.match(/Summary of [\w ,]+\./)?.[0] ?? null };
    }));
  const session = (await beginConnectorSync(engine, SOURCE, 'meetings', cfg, { ...options }))!;
  const [checkpoint] = await engine.runSyncStatement<{ completed_keys: unknown }>('checkpoint_keys', ['managed-connector', session.checkpointKey]);
  const holds = (result as { connectorHolds?: unknown }).connectorHolds ?? null;
  // The fact extraction each publication queued (#9552: the publication outbox's facts-backstop effect enqueues it).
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
        Object.entries(key.state.item_holds.items).map(([id, hold]) => [id, { ...hold, first_failed_at: typeof hold.first_failed_at, last_failed_at: typeof hold.last_failed_at }])) } } })) ?? null,
  };
}

/** One sync of SOURCE over `meetings` at provider time `now`, then what it left. */
async function syncOnce(engine: BrainEngine, cfg: ReturnType<typeof parseMeetingsSourceConfig>, meetings: Meeting[], now: number) {
  const result = await runMeetingsSync(engine, SOURCE, cfg, SYNC_OPTIONS as never, {
    provider: firefliesProvider({ token: 'synthetic-fixture-key', userAgent: 'gbrain-test', now: () => now, fetchImpl: fireflies(meetings) as never, sleep: async () => {} }),
    now: () => now,
  });
  await disposePersistenceConsumer(engine);
  return afterSync(engine, result, cfg);
}

/** Run ids are random per arm: each becomes the number of the sync that wrote it. */
function labelRuns<T extends { checkpoint: Array<{ run: string }> | null }>(steps: T[]): T[] {
  const runs = new Map<string, string>();
  const label = (run: string) => runs.get(run) ?? (runs.set(run, `sync ${runs.size + 1}`), runs.get(run)!);
  return steps.map(step => ({ ...step, checkpoint: step.checkpoint?.map(key => ({ ...key, run: label(key.run) })) ?? null }));
}

describe('engine parity: a managed meetings connector sync end to end', () => {
  parityTest('three syncs publish, defer, fail, retry, rewrite and remove meetings; the pages, state and checkpoint match', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async (_home, dir) => {
    const cfg = parseMeetingsSourceConfig(CONFIG, dir);
    const meetings = world();
    let now = T0;
    const sync = () => syncOnce(engine, cfg, meetings, now);
    const first = await sync();
    now = T0 + DAY;
    meetings[1]!.summary = 'Summary of retro.';
    meetings[2]!.fails = false;
    const second = await sync();
    now = T0 + 2 * DAY;
    Object.assign(meetings[1]!, { title: 'Retro, revised', summary: 'Summary of retro, revised.' });
    meetings.splice(0, 1);
    const third = await sync();
    expectArmMultiuser(engine, backend);
    const out = labelRuns([first, second, third]);
    const page = (id: string, slug: string, title: string, summary: string) => ({ slug: `meetings/${slug}`, title, meetingId: id, summary });
    const planning = page('m-1', '2026-06-14-planning-a461b472cb', 'Planning', 'Summary of planning.');
    const retro = page('m-2', '2026-06-15-retro-8ae2a41095', 'Retro', 'Summary of retro.');
    const review = page('m-3', '2026-06-15-review-6a7199fb97', 'Review', 'Summary of review.');
    const seen = (...pages: Array<{ slug: string; meetingId: string }>) => Object.fromEntries(pages.map(p => [p.meetingId,
      { path: `${p.slug}.md`, started_at: { 'm-1': '2026-06-14T12:00:00.000Z', 'm-2': '2026-06-15T10:00:00.000Z', 'm-3': '2026-06-15T09:00:00.000Z' }[p.meetingId] }]));
    const receipt = (status: string, added: number, modified: number, deleted: number, failedFiles = 0) =>
      ({ status, added, modified, deleted, failedFiles, reason: failedFiles ? 'connector_item_failures' : null, holds: null });
    const lastRun = (pageAdmissions: number, skippedUnchanged: number) => ({ pending: 0, finished_at: 'string', page_admissions: pageAdmissions,
      dropped_upstream: 0, skipped_unchanged: skippedUnchanged, checkpoint_admissions: 1, stopped_on_wait_budget: false });
    const drift = { 'm-3': { key: 'm-3', ref: null, code: 'connector_shape_drift', meta: { title: null, sender: null, subject: null, upstream_at: null },
      slug: null, class: 'content', state: 'failing', legacy: false, held_at: null,
      message: "fireflies: the response is missing data.transcript; the provider's API may have changed", attempts: 1, request_id: null,
      last_failed_at: 'string', first_failed_at: 'string', next_attempt_at: null, reconsiderations: 0, upstream_version: null } };
    const checkpoint = (run: string, state: Record<string, unknown>, items: Record<string, unknown> = {}) =>
      [{ run, generation: Number(run.slice(-1)), state: { ...state, item_holds: { items, version: 1 } } }];
    const queued = (...pages: Array<{ slug: string }>) => pages.map(p => `${p.slug} sync:import private high-only`).sort();
    expect(out as unknown).toEqual([
      { extractions: queued(planning), receipt: receipt('partial', 1, 0, 0, 1), pages: [planning], pending: 0, account: true, lastRun: lastRun(1, 0),
        checkpoint: checkpoint('sync 1', { seen: seen(planning), window: { from: '2026-05-16T12:00:00.000Z', to: '2026-06-15T12:00:00.000Z', done: ['m-1', 'm-2'] },
          pending: { 'm-2': { started_at: '2026-06-15T10:00:00.000Z' } }, committed_to: null }, drift) },
      { extractions: queued(planning, retro, review), receipt: receipt('synced', 2, 0, 0), pages: [planning, retro, review], pending: 0, account: true, lastRun: lastRun(2, 0),
        checkpoint: checkpoint('sync 2', { seen: seen(planning, retro, review), window: null, pending: {}, committed_to: '2026-06-15T12:00:00.000Z' }) },
      // The rewritten meeting queues its extraction again; the removed one keeps its earlier job.
      { extractions: queued(planning, retro, retro, review), receipt: receipt('synced', 0, 1, 1), pages: [{ ...retro, title: 'Retro, revised', summary: 'Summary of retro, revised.' }, review], pending: 0, account: true,
        lastRun: lastRun(2, 1), checkpoint: checkpoint('sync 3', { seen: seen(retro, review), window: null, pending: {}, committed_to: '2026-06-17T12:00:00.000Z' }) },
    ]);
    return out;
  }));

  parityTest('a meeting that fails three syncs is held, and a later sync publishes it from the held-item pass once its retry is due', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, () => CONFIG, async (_home, dir) => {
    const cfg = parseMeetingsSourceConfig(CONFIG, dir);
    const meetings: Meeting[] = [{ id: 'm-9', title: 'Standup', date: T0 - DAY, summary: 'Summary of standup.', down: true }];
    const steps = [];
    for (let day = 0; day < 3; day++) steps.push(await syncOnce(engine, cfg, meetings, T0 + day * DAY));
    // The hold's retry clock is the wall clock: move it past the first transient backoff (1 h) for the fourth sync.
    Object.assign(meetings[0]!, { down: false, unlisted: true });
    setSystemTime(new Date(Date.now() + 2 * 3_600_000));
    try { steps.push(await syncOnce(engine, cfg, meetings, T0 + 3 * DAY)); } finally { setSystemTime(); }
    const out = labelRuns(steps).map(step => ({ ...step, checkpoint: step.checkpoint?.map(key => ({ ...key, state: { ...key.state as object,
      item_holds: Object.fromEntries(Object.entries((key.state as { item_holds: { items: Record<string, Record<string, unknown>> } }).item_holds.items)
        .map(([id, hold]) => [id, { state: hold.state, class: hold.class, code: hold.code, attempts: hold.attempts, next: typeof hold.next_attempt_at, held: typeof hold.held_at }])) } })) ?? null }));
    const failed = (attempts: number, state = 'failing') => ({ 'm-9': { state, class: 'transient', code: 'unknown', attempts,
      next: state === 'held' ? 'string' : 'object', held: state === 'held' ? 'string' : 'object' } });
    const standup = 'meetings/2026-06-14-standup-beebc761f4';
    const step = (status: string, added: number, holds: Record<string, unknown> | null, items: Record<string, unknown>, run: string) => ({
      extractions: added ? [`${standup} sync:import private high-only`] : [],
      receipt: { status, added, modified: 0, deleted: 0, failedFiles: added ? 0 : 1, reason: added ? null : 'connector_item_failures', holds },
      pages: added ? [{ slug: standup, title: 'Standup', meetingId: 'm-9', summary: 'Summary of standup.' }] : [],
      pending: 0, account: true,
      lastRun: { pending: 0, finished_at: 'string', page_admissions: added, dropped_upstream: 0, skipped_unchanged: 0, checkpoint_admissions: 1, stopped_on_wait_budget: false },
      checkpoint: [{ run, generation: Number(run.slice(-1)), state: expect.objectContaining({ item_holds: items }) }],
    });
    expect(out as unknown).toEqual([
      step('partial', 0, null, failed(1), 'sync 1'),
      step('partial', 0, null, failed(2), 'sync 2'),
      step('partial', 0, { held: 1, newly_held: 1, retry_command: `gbrain sources retry-held ${SOURCE}`, status_command: `gbrain sources status ${SOURCE}` }, failed(3, 'held'), 'sync 3'),
      step('synced', 1, null, {}, 'sync 4'),
    ]);
    return out;
  }));
});
