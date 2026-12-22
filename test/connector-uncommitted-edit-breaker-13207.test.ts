/**
 * Dual-engine regression suite for #13208, #13252, and #13267:
 *  - #13208 / #13252: Slack days that aged out together at the head of Slack's retention window
 *    during a pause longer than lookbackDays (including held days) are preserved on wide
 *    incremental and --full sync, while emptied days inside lookbackDays (including the oldest
 *    lookback day) or with older messages still present in Slack delete cleanly.
 *  - #13267: Meetings already published earlier in the open coverage window (window.done) count
 *    as successes for the outage breaker so 5+ permanently provider-refused meetings out of a
 *    larger window hold after 3 syncs and let newer meetings arrive (managed + unmanaged), while
 *    a real full provider outage still holds nothing and recovers cleanly.
 *
 * Covers both PGLite and PostgreSQL 16 (via testBackends + e2e postgres wrapper).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { readAllSourceHolds } from '../src/core/connectors/item-holds-store.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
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

const HOUR = 3_600_000;
const BASE = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';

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
  describe(`Slack pause-retention deletion (#13208/#13252) & Meetings window-done outage breaker (#13267) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let repo: string;

    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-connector-holds-${backend}-`));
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

    test('Slack held day paused >lookbackDays with upstream retention drop is NOT deleted by wide incremental or --full sync, while oldest lookback day deletes cleanly (#13208)', async () => {
      for (const mode of ['wide', 'full'] as const) {
        const id = `s-restored-${mode}`;
        const dayStr = '2026-06-10';
        const fake: FakeSlack = {
          teamId: 'T1',
          calls: [],
          users: { U1: { name: 'Alice Example' } },
          channels: [{
            id: 'C01GENERAL', name: 'general', isPrivate: false,
            messages: [
              {
                ts: slackTs(Date.parse('2026-06-10T10:00:00Z')), user: 'U1', text: 'Archived Slack day content to preserve.',
                replies: [{ ts: slackTs(Date.parse('2026-06-10T10:30:00Z')), user: 'U1', text: 'Thread reply.' }],
              },
              { ts: slackTs(Date.parse('2026-06-11T10:00:00Z')), user: 'U1', text: 'Day 11 message.' },
            ],
          }],
        };
        const ch = fake.channels[0]!;
        const { dir, config } = await createSource(id, {
          kind: 'slack', s_channels: ['C01GENERAL'], s_timezone: 'UTC', s_record: 'git', s_history_days: 30, s_lookback_days: 3,
        });
        const cfg = parseSlackSourceConfig(config, '');
        let failReplies = false;
        const served = slackFetch(fake);
        const fetchImpl = async (url: string, init?: RequestInit) =>
          failReplies && url.includes('conversations.replies')
            ? json({ ok: false, error: 'thread_not_found' })
            : served(url, init as RequestInit);

        const sync = (at: number, full = false) =>
          captureStderr(() =>
            withEnv({ GBRAIN_HOME: home }, () =>
              runSlackSync(engine, id, cfg, { ...options, full }, {
                now: () => at,
                api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }),
              }),
            ),
          );

        // Seed cleanly on 2026-06-11T12:00Z (ch.days['2026-06-10'] recorded).
        expect((await sync(Date.parse('2026-06-11T12:00:00Z'))).value.added).toBe(2);
        const dayFile = join(dir, slackPagePath('C01GENERAL', dayStr));
        const originalBytes = readFileSync(dayFile, 'utf8');

        // Put 2026-06-10 on hold via 3 runs with reply fetch failures; stderr names the failing item.
        failReplies = true;
        ch.messages.push({ ts: slackTs(Date.parse('2026-06-10T11:00:00Z')), user: 'U1', text: 'Upstream reply before hold.' });
        const f1 = await sync(Date.parse('2026-06-11T13:00:00Z'));
        expect(f1.stderr).toContain(`[slack] ${id}: item C01GENERAL/${dayStr} failed:`);
        await sync(Date.parse('2026-06-11T14:00:00Z'));
        await sync(Date.parse('2026-06-11T15:00:00Z'));
        expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(1);
        failReplies = false;

        // Syncing pauses for 10 days (> lookbackDays=3). Meanwhile Slack retention removes 2026-06-10 upstream.
        ch.messages = ch.messages.filter((m) => Number(m.ts) >= Date.parse('2026-06-11T00:00:00Z') / 1000);

        const res = await sync(Date.parse('2026-06-21T12:00:00Z'), mode === 'full');
        expect(res.value.deleted).toBe(0);
        expect(existsSync(dayFile)).toBe(true);
        expect(readFileSync(dayFile, 'utf8')).toBe(originalBytes);
        const rows = await engine.executeRaw<{ slug: string }>(
          'SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path=$2',
          [id, slackPagePath('C01GENERAL', dayStr)],
        );
        expect(rows).toHaveLength(1);
        if (mode === 'full') {
          expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
        }

        // Control: oldest day inside lookbackDays (2026-06-18 at runStart 2026-06-21T14:00Z with lookbackDays=3)
        // still deletes cleanly when emptied upstream (deleteFloor aligns to day start via slackAlignToDay).
        ch.messages.push({ ts: slackTs(Date.parse('2026-06-18T18:00:00Z')), user: 'U1', text: 'Oldest lookback day to delete.' });
        expect((await sync(Date.parse('2026-06-21T13:00:00Z'))).value.added).toBe(1);
        ch.messages = ch.messages.filter((m) => Number(m.ts) < Date.parse('2026-06-18T00:00:00Z') / 1000);
        const delRes = await sync(Date.parse('2026-06-21T14:00:00Z'));
        expect(delRes.value.deleted).toBe(1);
        expect(existsSync(join(dir, slackPagePath('C01GENERAL', '2026-06-18')))).toBe(false);
        expect(existsSync(dayFile)).toBe(true);
      }
    }, 180_000);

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
            'SELECT right(slug, 2) AS day FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug',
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
    }, 180_000);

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
          let stderrAll = '';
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
              const { value, stderr } = await captureStderr(() =>
                runMeetingsSync(engine, id, cfg, options, {
                  now: () => at,
                  provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }),
                }),
              );
              stderrAll += stderr;
              lastHeld = value.connectorHolds?.held ?? 0;
              if (managed) await settleConnectorWrites(engine, id);
            }
          });
          const rows = await engine.executeRaw<{ title: string }>(
            'SELECT title FROM pages WHERE source_id=$1 AND deleted_at IS NULL',
            [id],
          );
          return { held: lastHeld, titles: rows.map((r) => r.title), stderr: stderrAll };
        };

        try {
          const five = await runScenario('five', 5);
          expect(five.held).toBe(5);
          expect(five.titles).toContain('Follow-up Board Sync');
          expect(five.titles).toHaveLength(8);
          expect(five.stderr).toContain('[meetings]');

          const four = await runScenario('four', 4);
          expect(four.held).toBe(4);
          expect(four.titles).toContain('Follow-up Board Sync');
          expect(four.titles).toHaveLength(9);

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
