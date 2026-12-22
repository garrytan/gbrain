/**
 * Regression suite for #13207:
 * Editing 5+ unmanaged Git-backed meetings or Slack day pages locally (without
 * committing) must never trip the connector outage breaker or freeze the
 * meetings coverage window, while preserving every uncommitted local edit and
 * keeping real upstream outages stopping the window.
 *
 * Covers both PGLite and PostgreSQL 16 (via testBackends + e2e postgres wrapper).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectorDbCursorKey, readConnectorDbCursor } from '../src/core/connectors/db-cursor.ts';
import { readAllSourceHolds, requestHoldRetry } from '../src/core/connectors/item-holds-store.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { meetingPagePath } from '../src/core/meetings/render.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { connectorIdentity } from '../src/core/persistence/connector-identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const BASE = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';
const LOCAL_NOTE = '\n## My local notes\n\nAlice Example confirmed the Q3 delivery plan.\n';

interface FakeMeeting {
  id: string;
  title: string;
  at: number;
  overview: string;
  failHttp502?: boolean;
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value: T; stderr: string }> {
  let stderr = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await fn(), stderr };
  } finally {
    process.stderr.write = orig;
  }
}

function registerSuite(backend: TestBackend) {
  describe(`uncommitted local edits vs connector outage breaker (#13207) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let repo: string;

    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-breaker-13207-${backend}-`));
      repo = join(home, 'brain');
      mkdirSync(repo, { recursive: true });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@example.invalid');
      git('config', 'user.name', 'Test Example');
      git('commit', '-q', '--allow-empty', '-m', 'init');

      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePg = pg.close;
      } else {
        engine = await connectTemplateBrain(join(home, 'database'));
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    async function createSource(id: string, config: Record<string, unknown>) {
      const dir = join(repo, id);
      mkdirSync(dir, { recursive: true });
      const dirKey = config.kind === 'slack' ? 's_dir' : 'm_dir';
      const full = { ...config, [dirKey]: dir, federated: false };
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [id, dir, JSON.stringify(full)],
      );
      return { dir, config: full };
    }

    async function readCursorState(sourceId: string, kind: 'meetings' | 'slack') {
      const [src] = await engine.executeRaw<{ incarnation: string; local_path: string | null; config: Record<string, unknown> }>(
        'SELECT incarnation::text AS incarnation, local_path, config FROM sources WHERE id=$1',
        [sourceId],
      );
      const id = connectorIdentity(kind, src.config, src.local_path);
      const key = connectorDbCursorKey(sourceId, src.incarnation, id);
      return { incarnation: src.incarnation, state: (await readConnectorDbCursor(engine, key)).state as Record<string, any> };
    }

    async function createMeetingsFixture(id: string, meetings: FakeMeeting[]) {
      const { dir, config } = await createSource(id, { kind: 'meetings', m_provider: 'fireflies', m_record: 'git' });
      const fetchImpl = async (_url: string, init: RequestInit) => {
        const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
        if (query.includes('GbrainUser')) {
          return json({ data: { user: { user_id: `u-${id}`, email: OWNER, name: 'Owner Example' } } });
        }
        if (query.includes('GbrainTranscripts')) {
          const skip = Number(variables.skip ?? 0);
          const fromMs = Date.parse(String(variables.fromDate ?? '1970-01-01T00:00:00Z'));
          const toMs = Date.parse(String(variables.toDate ?? '2100-01-01T00:00:00Z'));
          const inWindow = meetings.filter((m) => m.at >= fromMs && m.at < toMs);
          return json({
            data: {
              transcripts: skip > 0 ? [] : inWindow.map((m) => ({ id: m.id, title: m.title, date: m.at })),
            },
          });
        }
        const m = meetings.find((x) => x.id === variables.id);
        if (m?.failHttp502) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return json({
          data: {
            transcript: m
              ? {
                  id: m.id, title: m.title, date: m.at, duration: 30,
                  organizer_email: OWNER, participants: [OWNER],
                  meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
                  summary: { overview: m.overview, action_items: [], keywords: [] },
                }
              : null,
          },
        });
      };
      const cfg = parseMeetingsSourceConfig(config, '');
      const sync = (at: number) =>
        captureStderr(() =>
          withEnv({ GBRAIN_HOME: home }, () =>
            runMeetingsSync(engine, id, cfg, { ...options }, {
              now: () => at,
              provider: firefliesProvider({ token: 'synthetic', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }),
            }),
          ),
        );
      return { dir, sync };
    }

    test('Meetings >=50% (5 edited + 1 clean): never trips breaker, warns on stderr, holds all 5 on run 3, closes window, delivers new meetings on run 4, and preserves local edits', async () => {
      const id = 'm-ge50';
      const meetings: FakeMeeting[] = Array.from({ length: 6 }, (_, i) => ({
        id: `m-${i + 1}`, title: `Sync Meeting ${i + 1}`, at: BASE - 2 * DAY + i * HOUR, overview: `Initial ${i + 1}`,
      }));
      const { dir, sync } = await createMeetingsFixture(id, meetings);
      expect((await sync(BASE)).value.added).toBe(6);

      const editedFiles: string[] = [];
      for (let i = 0; i < 6; i++) {
        meetings[i]!.overview = `Updated upstream ${i + 1}`;
        if (i < 5) {
          const full = join(dir, meetingPagePath({ startedAt: new Date(meetings[i]!.at).toISOString(), title: meetings[i]!.title, id: meetings[i]!.id }));
          appendFileSync(full, LOCAL_NOTE, 'utf8');
          editedFiles.push(full);
        }
      }

      const r1 = await sync(BASE + 1 * HOUR);
      expect(r1.value.status).toBe('partial');
      expect(r1.value.failedFiles).toBe(5);
      expect(r1.value.modified).toBe(1);
      expect(r1.stderr).toContain('uncommitted local edits');
      expect(r1.stderr).toContain('m-1');

      // Brand-new meeting arrives strictly AFTER Run 1's window.to (BASE + 1h)
      meetings.push({ id: 'm-new-after', title: 'Brand New After Window', at: BASE + 90 * 60_000, overview: 'Fresh post-window meeting.' });

      const r2 = await sync(BASE + 2 * HOUR);
      expect(r2.value.failedFiles).toBe(5);

      const r3 = await sync(BASE + 3 * HOUR);
      expect(r3.value.failedFiles).toBe(5);
      expect(r3.value.connectorHolds).toMatchObject({ held: 5, newly_held: 5 });

      // All 5 are held in sources status, and the coverage window closed cleanly on Run 3.
      const heldAfter3 = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
      expect(heldAfter3).toHaveLength(5);
      expect(heldAfter3.every((h) => h.code === 'revision_conflict' && h.state === 'held')).toBe(true);
      const { incarnation, state: stAfter3 } = await readCursorState(id, 'meetings');
      expect(stAfter3.window).toBeNull();
      expect(stAfter3.committed_to).toBe(new Date(BASE + 1 * HOUR).toISOString());

      // Run 4 opens a fresh window and delivers the brand-new meeting immediately!
      const r4 = await sync(BASE + 4 * HOUR);
      expect(r4.value.status).toBe('synced');
      expect(r4.value.added).toBe(1);
      expect(r4.value.failedFiles ?? 0).toBe(0);
      const pages = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
      expect(pages.some((p) => p.slug.includes('brand-new-after-window'))).toBe(true);

      // Every uncommitted local edit remained untouched on disk.
      for (const f of editedFiles) {
        expect(readFileSync(f, 'utf8')).toContain('Alice Example confirmed the Q3 delivery plan.');
      }

      // Committing all 5 local edits and retrying clears all 5 holds and lands upstream updates while preserving local edits in Git history.
      git('add', '--', ...editedFiles);
      git('commit', '-q', '-m', 'notes: commit 5 local meeting edits');
      await requestHoldRetry(engine, id, incarnation, ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);
      const recovered = await sync(BASE + 5 * HOUR);
      expect(recovered.value.status).toBe('synced');
      expect(recovered.value.modified).toBe(5);
      expect(recovered.value.failedFiles ?? 0).toBe(0);
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
      expect(git('log', '-p', '--', editedFiles[0]!)).toContain('Alice Example confirmed the Q3 delivery plan.');
    });

    test('Meetings <50% on Run 1 (5 edited + 10 clean -> 5/5 on Run 2): never stalls on Run 2 and delivers new meetings on Run 4', async () => {
      const id = 'm-lt50-then-100';
      const meetings: FakeMeeting[] = Array.from({ length: 15 }, (_, i) => ({
        id: `b-${i + 1}`, title: `Batch Meeting ${i + 1}`, at: BASE - 2 * DAY + i * 1800_000, overview: `Initial ${i + 1}`,
      }));
      const { dir, sync } = await createMeetingsFixture(id, meetings);
      expect((await sync(BASE)).value.added).toBe(15);

      const editedFiles: string[] = [];
      for (let i = 0; i < 15; i++) {
        meetings[i]!.overview = `Updated ${i + 1}`;
        if (i < 5) {
          const full = join(dir, meetingPagePath({ startedAt: new Date(meetings[i]!.at).toISOString(), title: meetings[i]!.title, id: meetings[i]!.id }));
          appendFileSync(full, LOCAL_NOTE, 'utf8');
          editedFiles.push(full);
        }
      }

      expect((await sync(BASE + 1 * HOUR)).value.failedFiles).toBe(5);
      meetings.push({ id: 'b-new-after', title: 'Brand New After Batch', at: BASE + 90 * 60_000, overview: 'Fresh batch follow-up.' });
      expect((await sync(BASE + 2 * HOUR)).value.failedFiles).toBe(5);
      const r3 = await sync(BASE + 3 * HOUR);
      expect(r3.value.connectorHolds).toMatchObject({ held: 5, newly_held: 5 });

      const r4 = await sync(BASE + 4 * HOUR);
      expect(r4.value.status).toBe('synced');
      expect(r4.value.added).toBe(1);
      const pages = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
      expect(pages.some((p) => p.slug.includes('brand-new-after-batch'))).toBe(true);
      for (const f of editedFiles) {
        expect(readFileSync(f, 'utf8')).toContain('Alice Example confirmed the Q3 delivery plan.');
      }
    });

    test('Real outage (5 HTTP 502s, and mixed 5 local edits + 5 HTTP 502s) STILL trips the outage breaker and stops the meetings window', async () => {
      // Part A: pure 5/6 HTTP 502 outage
      {
        const id = 'm-real-outage';
        const meetings: FakeMeeting[] = Array.from({ length: 6 }, (_, i) => ({
          id: `o-${i + 1}`, title: `Outage Meeting ${i + 1}`, at: BASE - 2 * DAY + i * HOUR, overview: `Init ${i + 1}`,
        }));
        const { sync } = await createMeetingsFixture(id, meetings);
        expect((await sync(BASE)).value.added).toBe(6);

        for (let i = 0; i < 6; i++) {
          meetings[i]!.overview = `Updated ${i + 1}`;
          if (i < 5) meetings[i]!.failHttp502 = true;
        }
        for (let run = 1; run <= 4; run++) {
          const r = await sync(BASE + run * HOUR);
          expect(r.value.status).toBe('partial');
          expect(r.value.failedFiles).toBe(5);
          expect(r.value.connectorHolds).toBeUndefined();
        }
        expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
        const { state } = await readCursorState(id, 'meetings');
        expect(state.window).not.toBeNull();

        // Once the provider recovers, all 5 meetings import cleanly without needing retry-held.
        for (let i = 0; i < 5; i++) meetings[i]!.failHttp502 = false;
        const recovered = await sync(BASE + 5 * HOUR);
        expect(recovered.value.status).toBe('synced');
        expect(recovered.value.modified).toBe(5);
        expect((await readCursorState(id, 'meetings')).state.window).toBeNull();
      }

      // Part B: mixed 5 uncommitted local edits + 5 HTTP 502s -> real outage is NOT masked by local edits!
      {
        const id = 'm-mixed-outage';
        const meetings: FakeMeeting[] = Array.from({ length: 10 }, (_, i) => ({
          id: `x-${i + 1}`, title: `Mixed Meeting ${i + 1}`, at: BASE - 2 * DAY + i * 1800_000, overview: `Init ${i + 1}`,
        }));
        const { dir, sync } = await createMeetingsFixture(id, meetings);
        expect((await sync(BASE)).value.added).toBe(10);

        for (let i = 0; i < 10; i++) {
          meetings[i]!.overview = `Updated ${i + 1}`;
          if (i < 5) {
            const full = join(dir, meetingPagePath({ startedAt: new Date(meetings[i]!.at).toISOString(), title: meetings[i]!.title, id: meetings[i]!.id }));
            appendFileSync(full, LOCAL_NOTE, 'utf8');
          } else {
            meetings[i]!.failHttp502 = true;
          }
        }
        for (let run = 1; run <= 3; run++) {
          const r = await sync(BASE + run * HOUR);
          expect(r.value.status).toBe('partial');
          expect(r.value.failedFiles).toBe(10);
          expect(r.value.connectorHolds).toBeUndefined();
        }
        expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
        expect((await readCursorState(id, 'meetings')).state.window).not.toBeNull();
      }
    });

    test('Slack 5 edited days: keeps importing new messages, warns on stderr, holds all 5 after 3 runs, prunes retry_days, preserves local edits, and recovers after commit', async () => {
      const id = 's-5-edited';
      const fake: FakeSlack = {
        teamId: 'T1',
        calls: [],
        users: { U1: { name: 'Alice Example' } },
        channels: [
          {
            id: 'C01GENERAL', name: 'general', isPrivate: false,
            messages: [
              { ts: slackTs(Date.parse('2026-06-13T10:00:00Z')), user: 'U1', text: 'C1 day 13 init' },
              { ts: slackTs(Date.parse('2026-06-14T10:00:00Z')), user: 'U1', text: 'C1 day 14 init' },
              { ts: slackTs(Date.parse('2026-06-15T10:00:00Z')), user: 'U1', text: 'C1 day 15 init' },
            ],
          },
          {
            id: 'C02PRODUCT', name: 'product', isPrivate: false,
            messages: [
              { ts: slackTs(Date.parse('2026-06-13T10:00:00Z')), user: 'U1', text: 'C2 day 13 init' },
              { ts: slackTs(Date.parse('2026-06-14T10:00:00Z')), user: 'U1', text: 'C2 day 14 init' },
              { ts: slackTs(Date.parse('2026-06-15T10:00:00Z')), user: 'U1', text: 'C2 day 15 init' },
            ],
          },
        ],
      };
      const chOf = (cid: string) => fake.channels.find((c) => c.id === cid)!;
      const { dir, config } = await createSource(id, {
        kind: 'slack', s_channels: ['C01GENERAL', 'C02PRODUCT'], s_timezone: 'UTC', s_record: 'git', s_history_days: 7, s_lookback_days: 3,
      });
      const cfg = parseSlackSourceConfig(config, '');
      const sync = (at: number) =>
        captureStderr(() =>
          withEnv({ GBRAIN_HOME: home }, () =>
            runSlackSync(engine, id, cfg, { ...options }, {
              now: () => at,
              api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now: () => at }),
            }),
          ),
        );

      expect((await sync(BASE)).value.added).toBe(6);

      const editedDays: Array<[string, string]> = [
        ['C01GENERAL', '2026-06-13'], ['C01GENERAL', '2026-06-14'], ['C01GENERAL', '2026-06-15'],
        ['C02PRODUCT', '2026-06-13'], ['C02PRODUCT', '2026-06-14'],
      ];
      const editedFiles: string[] = [];
      for (const [ch, day] of editedDays) {
        const full = join(dir, slackPagePath(ch, day));
        appendFileSync(full, LOCAL_NOTE, 'utf8');
        editedFiles.push(full);
        chOf(ch).messages.push({ ts: slackTs(Date.parse(`${day}T11:00:00Z`)), user: 'U1', text: `Upstream update ${ch} ${day}` });
      }
      chOf('C02PRODUCT').messages.push({ ts: slackTs(Date.parse('2026-06-15T11:00:00Z')), user: 'U1', text: 'Clean day 15 update' });

      const r1 = await sync(Date.parse('2026-06-15T13:00:00Z'));
      expect(r1.value.status).toBe('partial');
      expect(r1.value.failedFiles).toBe(5);
      expect(r1.value.modified).toBe(1);
      expect(r1.stderr).toContain('uncommitted local edits');

      // New day after Run 1 arrives cleanly on Run 2
      chOf('C01GENERAL').messages.push({ ts: slackTs(Date.parse('2026-06-16T09:00:00Z')), user: 'U1', text: 'New June 16 message' });
      const r2 = await sync(Date.parse('2026-06-16T10:00:00Z'));
      expect(r2.value.added).toBe(1);
      expect(r2.value.failedFiles).toBe(5);

      const r3 = await sync(Date.parse('2026-06-16T11:00:00Z'));
      expect(r3.value.failedFiles).toBe(5);
      expect(r3.value.connectorHolds).toMatchObject({ held: 5, newly_held: 5 });

      const held = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
      expect(held).toHaveLength(5);
      expect(held.every((h) => h.code === 'revision_conflict' && h.state === 'held')).toBe(true);

      const { incarnation, state: st3 } = await readCursorState(id, 'slack');
      expect(st3.channels.C01GENERAL.retry_days).toBeUndefined();
      expect(st3.channels.C02PRODUCT.retry_days).toBeUndefined();

      // Run 4 settles cleanly (all 5 held days skipped; new messages still arrive!)
      chOf('C01GENERAL').messages.push({ ts: slackTs(Date.parse('2026-06-16T11:30:00Z')), user: 'U1', text: 'Second June 16 message' });
      const r4 = await sync(Date.parse('2026-06-16T11:45:00Z'));
      expect(r4.value.status).toBe('synced');
      expect(r4.value.modified).toBe(1);
      expect(r4.value.failedFiles ?? 0).toBe(0);
      expect(r4.value.connectorHolds).toMatchObject({ held: 5, newly_held: 0 });

      for (const f of editedFiles) {
        expect(readFileSync(f, 'utf8')).toContain('Alice Example confirmed the Q3 delivery plan.');
      }

      // Commit all 5 local edits and retry-held -> all 5 recover cleanly!
      git('add', '--', ...editedFiles);
      git('commit', '-q', '-m', 'notes: commit 5 local Slack edits');
      await requestHoldRetry(engine, id, incarnation, editedDays.map(([ch, day]) => `${ch}/${day}`));
      const recovered = await sync(Date.parse('2026-06-16T11:50:00Z'));
      expect(recovered.value.status).toBe('synced');
      expect(recovered.value.modified).toBe(5);
      expect(recovered.value.failedFiles ?? 0).toBe(0);
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
    });

    test('Slack restored held day after >lookbackDays pause with upstream retention drop is NOT deleted by wide incremental or --full sync (#13208)', async () => {
      for (const mode of ['wide', 'full'] as const) {
        const id = `s-restored-${mode}`;
        const dayStr = '2026-06-10';
        const fake: FakeSlack = {
          teamId: 'T1',
          calls: [],
          users: { U1: { name: 'Alice Example' } },
          channels: [
            {
              id: 'C01GENERAL', name: 'general', isPrivate: false,
              messages: [
                { ts: slackTs(Date.parse('2026-06-10T10:00:00Z')), user: 'U1', text: 'Archived Slack day content to preserve.' },
                { ts: slackTs(Date.parse('2026-06-11T10:00:00Z')), user: 'U1', text: 'Day 11 message.' },
              ],
            },
          ],
        };
        const ch = fake.channels[0]!;
        const { dir, config } = await createSource(id, {
          kind: 'slack', s_channels: ['C01GENERAL'], s_timezone: 'UTC', s_record: 'git', s_history_days: 30, s_lookback_days: 3,
        });
        const cfg = parseSlackSourceConfig(config, '');
        const sync = (at: number, full = false) =>
          captureStderr(() =>
            withEnv({ GBRAIN_HOME: home }, () =>
              runSlackSync(engine, id, cfg, { ...options, full }, {
                now: () => at,
                api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now: () => at }),
              }),
            ),
          );

        // Seed cleanly on 2026-06-11T12:00Z (ch.days['2026-06-10'] recorded, committed_to = 2026-06-11T12:00Z).
        expect((await sync(Date.parse('2026-06-11T12:00:00Z'))).value.added).toBe(2);
        const dayFile = join(dir, slackPagePath('C01GENERAL', dayStr));
        const originalBytes = readFileSync(dayFile, 'utf8');

        // Put 2026-06-10 on hold via 3 runs with an uncommitted local edit + upstream reply.
        appendFileSync(dayFile, LOCAL_NOTE, 'utf8');
        ch.messages.push({ ts: slackTs(Date.parse('2026-06-10T11:00:00Z')), user: 'U1', text: 'Upstream reply before hold.' });
        await sync(Date.parse('2026-06-11T13:00:00Z'));
        await sync(Date.parse('2026-06-11T14:00:00Z'));
        await sync(Date.parse('2026-06-11T15:00:00Z'));
        expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(1);

        // Syncing pauses for 10 days (> lookbackDays=3). Meanwhile Slack retention removes 2026-06-10's messages upstream.
        ch.messages = ch.messages.filter((m) => Number(m.ts) >= Date.parse('2026-06-11T00:00:00Z') / 1000);

        // User restores the file cleanly (git checkout --) before running a wide incremental or --full sync on 2026-06-21!
        git('checkout', '--', dayFile);
        expect(readFileSync(dayFile, 'utf8')).toBe(originalBytes);

        const res = await sync(Date.parse('2026-06-21T12:00:00Z'), mode === 'full');
        expect(res.value.deleted).toBe(0);
        expect(existsSync(dayFile)).toBe(true);
        const rows = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path=$2",
          [id, slackPagePath('C01GENERAL', dayStr)],
        );
        expect(rows).toHaveLength(1);
        if (mode === 'full') {
          expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
        }

        // Control: the OLDEST day inside lookbackDays (2026-06-18 with lookbackDays=3 at runStart 2026-06-21T14:00Z)
        // is still deleted cleanly when emptied upstream (deleteFloor aligns to day start via slackAlignToDay).
        ch.messages.push({ ts: slackTs(Date.parse('2026-06-18T18:00:00Z')), user: 'U1', text: 'Oldest lookback day to delete.' });
        expect((await sync(Date.parse('2026-06-21T13:00:00Z'))).value.added).toBe(1);
        ch.messages = ch.messages.filter((m) => Number(m.ts) < Date.parse('2026-06-18T00:00:00Z') / 1000);
        const delRes = await sync(Date.parse('2026-06-21T14:00:00Z'));
        expect(delRes.value.deleted).toBe(1);
        expect(existsSync(join(dir, slackPagePath('C01GENERAL', '2026-06-18')))).toBe(false);
        // Restored old day (2026-06-10) is STILL preserved!
        expect(existsSync(dayFile)).toBe(true);
      }
    });

    test('Slack day emptied during a >lookbackDays pause is STILL deleted when older messages remain in Slack, while retention-aged prefix days stay (#13208 / #13252)', async () => {
      const setupFridayChannel = async (id: string) => {
        const fake: FakeSlack = {
          teamId: 'T1',
          calls: [],
          users: { U1: { name: 'Alice Example' } },
          channels: [{
            id: 'C01GENERAL', name: 'general', isPrivate: false,
            messages: ['10', '11', '12'].map((d) => ({
              ts: slackTs(Date.parse(`2026-06-${d}T10:00:00Z`)),
              user: 'U1',
              text: `June ${d} channel message.`,
            })),
          }],
        };
        const ch = fake.channels[0]!;
        const { dir, config } = await createSource(id, {
          kind: 'slack', s_channels: ['C01GENERAL'], s_timezone: 'UTC', s_record: 'git', s_history_days: 30, s_lookback_days: 3,
        });
        const cfg = parseSlackSourceConfig(config, '');
        const sync = (iso: string, full = false) =>
          withEnv({ GBRAIN_HOME: home }, () =>
            runSlackSync(engine, id, cfg, { ...options, full }, {
              now: () => Date.parse(iso),
              api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now: () => Date.parse(iso) }),
            }),
          );
        expect((await sync('2026-06-12T18:00:00Z')).added).toBe(3);
        const liveDays = async () =>
          (await engine.executeRaw<{ day: string }>(
            "SELECT right(slug, 2) AS day FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug",
            [id],
          )).map((r) => r.day);
        return { ch, dir, sync, liveDays };
      };

      // Weekend pause (Fri Jun 12 -> Mon Jun 15, lookbackDays=3 -> deleteFloor=Jun 12):
      // Thu Jun 11's only message is deleted while Wed Jun 10 still exists in Slack -> MUST delete Jun 11 on both normal and --full sync!
      for (const full of [false, true]) {
        const s = await setupFridayChannel(`s-deleted-pause-${full ? 'full' : 'inc'}`);
        s.ch.messages = s.ch.messages.filter((m) => !m.text.includes('June 11'));
        await s.sync('2026-06-15T18:00:00Z', full);
        expect(await s.liveDays()).toEqual(['10', '12']);
        expect(existsSync(join(s.dir, slackPagePath('C01GENERAL', '2026-06-11')))).toBe(false);
      }

      // Control: Wed Jun 10 and Thu Jun 11 both aged out (oldest remaining message is Fri Jun 12) -> MUST keep all 3!
      const ret = await setupFridayChannel('s-retention-prefix');
      ret.ch.messages = ret.ch.messages.filter((m) => m.text.includes('June 12'));
      await ret.sync('2026-06-15T18:00:00Z');
      expect(await ret.liveDays()).toEqual(['10', '11', '12']);
    });

    test('meetings: 5 of 12 provider-refused meetings across window retries are held instead of wedging the window (#13267, managed + unmanaged)', async () => {
      for (const managed of [false, true]) {
        const runScenario = async (tag: string, refusedCount: number, recoversAtRun = Infinity) => {
          const id = `m-refused-${managed ? 'managed' : 'unmanaged'}-${tag}`;
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          const cfgObj = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false };
          await engine.executeRaw(
            'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)',
            [id, JSON.stringify(cfgObj)],
          );
          await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
          const cfg = parseMeetingsSourceConfig(cfgObj, '');
          const items = [
            ...Array.from({ length: 12 }, (_, i) => ({
              id: `${id}-m${i}`,
              title: `Quarterly Sync ${i}`,
              at: BASE - (30 - i) * HOUR,
            })),
            { id: `${id}-after`, title: 'Follow-up Board Sync', at: BASE + 1.5 * HOUR },
          ];
          let runIdx = 0;
          let lastHeld = 0;
          const fetchImpl = async (_url: string, init?: RequestInit) => {
            const { query, variables } = JSON.parse(String(init?.body ?? '{}')) as { query: string; variables: Record<string, unknown> };
            if (query.includes('GbrainUser')) {
              return json({ data: { user: { user_id: `u-${id}`, email: OWNER, name: 'Owner Example' } } });
            }
            if (query.includes('GbrainTranscripts')) {
              const skip = Number(variables.skip ?? 0);
              const visible = skip > 0 ? [] : items.filter((m) => m.at <= BASE + runIdx * HOUR);
              return json({ data: { transcripts: visible.map((m) => ({ id: m.id, title: m.title, date: m.at })) } });
            }
            const idx = items.findIndex((m) => m.id === variables.id);
            const m = items[idx]!;
            if (idx < refusedCount && runIdx < recoversAtRun) {
              return json({ data: null, errors: [{ message: 'Provider refused transcript', code: 'internal_error' }] });
            }
            return json({
              data: {
                transcript: {
                  id: m.id,
                  title: m.title,
                  date: m.at,
                  duration: 30,
                  organizer_email: OWNER,
                  participants: [OWNER],
                  meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
                  summary: { overview: `${m.title} summary notes.`, action_items: [], keywords: [] },
                },
              },
            });
          };

          await withEnv({ GBRAIN_HOME: home }, async () => {
            for (; runIdx <= 10; runIdx++) {
              const at = BASE + runIdx * HOUR;
              const { value } = await captureStderr(() =>
                runMeetingsSync(engine, id, cfg, options, {
                  now: () => at,
                  provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }),
                }),
              );
              lastHeld = value.connectorHolds?.held ?? 0;
              if (managed) await settleConnectorWrites(engine, id);
            }
          });
          const rows = await engine.executeRaw<{ title: string }>(
            'SELECT title FROM pages WHERE source_id=$1 AND deleted_at IS NULL',
            [id],
          );
          return { held: lastHeld, titles: rows.map((r) => r.title) };
        };

        try {
          // 5 of 12 permanently refused: already-published window.done meetings count as successes
          // so the 5 refused items hold after 3 syncs and newer meetings arrive.
          const five = await runScenario('five', 5);
          expect(five.held).toBe(5);
          expect(five.titles).toContain('Follow-up Board Sync');
          expect(five.titles).toHaveLength(8);

          // Control: 4 of 12 permanently refused behaves the same.
          const four = await runScenario('four', 4);
          expect(four.held).toBe(4);
          expect(four.titles).toContain('Follow-up Board Sync');
          expect(four.titles).toHaveLength(9);

          // Control: real full provider outage for 5 syncs holds nothing; all 13 arrive on recovery.
          const outage = await runScenario('outage', 13, 5);
          expect(outage.held).toBe(0);
          expect(outage.titles).toHaveLength(13);
        } finally {
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        }
      }
    }, 180_000);
  });
}

for (const backend of testBackends()) {
  registerSuite(backend);
}
