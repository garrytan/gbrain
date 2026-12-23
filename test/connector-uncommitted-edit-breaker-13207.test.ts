/**
 * Dual-engine regression suite for #13267:
 *  - Meetings already published earlier in the open coverage window (window.done) count
 *    as successes for the outage breaker so 5+ permanently provider-refused meetings out of a
 *    larger window hold after 3 syncs and let newer meetings arrive (managed + unmanaged), while
 *    a real full provider outage still holds nothing and recovers cleanly.
 *
 * Covers both PGLite and PostgreSQL 16 (via testBackends + e2e postgres wrapper).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { slugifyPath } from '../src/core/sync.ts';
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
  describe(`Meetings window-done outage breaker (#13267) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-connector-holds-${backend}-`));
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

    test('meetings (git, unmanaged): notes in 5 recent meeting files are held after 3 runs, keep their notes, and let newer meetings arrive (first sync + post-hold)', async () => {
      const DAY = 24 * HOUR;
      const NOTE = '\n## My notes\n\nAlice Example asked for the memo before Friday.\n';
      const initGit = (dir: string) => {
        mkdirSync(dir, { recursive: true });
        const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test Example',
            GIT_AUTHOR_EMAIL: 'test@example.invalid',
            GIT_COMMITTER_NAME: 'Test Example',
            GIT_COMMITTER_EMAIL: 'test@example.invalid',
          },
        });
        git('init', '-q', '-b', 'main');
        git('config', 'user.name', 'Test Example');
        git('config', 'user.email', 'test@example.invalid');
        git('commit', '-q', '--allow-empty', '-m', 'init');
        return git;
      };

      const runNoted = async (tag: string, noted: number, commitNotes: boolean) => {
        const id = `m-noted-${backend}-${tag}`;
        const dir = join(home, id);
        const git = initGit(dir);
        const cfgObj = { kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_dir: dir, federated: false };
        await engine.executeRaw(
          'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          [id, dir, JSON.stringify(cfgObj)],
        );
        const meetings = Array.from({ length: 6 }, (_, i) => ({
          id: `${id}-${i + 1}`,
          at: BASE - DAY + i * HOUR,
          overview: `Overview ${i + 1}.`,
        }));
        const fetchImpl = async (_url: string, init?: RequestInit) => {
          const { query, variables } = JSON.parse(String(init?.body ?? '{}')) as { query: string; variables: Record<string, unknown> };
          if (query.includes('GbrainUser')) return json({ data: { user: { user_id: `u-${id}`, email: OWNER, name: 'Owner Example' } } });
          if (query.includes('GbrainTranscripts')) {
            return json({ data: { transcripts: Number(variables.skip) > 0 ? [] : meetings.map(m => ({ id: m.id, title: `Review ${m.id}`, date: m.at })) } });
          }
          const m = meetings.find(x => x.id === variables.id)!;
          return json({
            data: {
              transcript: {
                id: m.id, title: `Review ${m.id}`, date: m.at, duration: 30,
                organizer_email: OWNER, participants: [OWNER], meeting_attendees: [],
                summary: { overview: m.overview, action_items: [], keywords: [] },
              },
            },
          });
        };
        const cfg = parseMeetingsSourceConfig(cfgObj, '');
        const sync = async (hours: number) => {
          const now = () => BASE + hours * HOUR;
          const origNow = Date.now;
          Date.now = now;
          try {
            return await withEnv({ GBRAIN_HOME: home }, () =>
              runMeetingsSync(engine, id, cfg, options, {
                now,
                provider: firefliesProvider({ token: 'synthetic', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now }),
              }),
            );
          } finally {
            Date.now = origNow;
          }
        };
        const pages = () => engine.executeRaw<{ source_path: string; body: string }>(
          'SELECT source_path, compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug',
          [id],
        );

        expect((await sync(0)).added).toBe(6);
        const files = (await pages()).slice(0, noted).map(p => join(dir, p.source_path));
        expect(files).toHaveLength(noted);
        for (const file of files) appendFileSync(file, NOTE);
        if (commitNotes) {
          git('add', ...files);
          git('commit', '-q', '-m', 'user local meeting notes');
        }

        // First new meeting is present during sync 1: arrives on the very first sync while all noted files keep their notes.
        meetings.push({ id: `${id}-first-sync`, at: BASE + 0.5 * HOUR, overview: 'First-sync meeting arrived.' });
        const s1 = await sync(1);
        const afterFirst = (await pages()).filter(p => p.body.includes('First-sync meeting arrived.')).length;
        expect(afterFirst).toBe(1);
        expect(files.filter(f => readFileSync(f, 'utf8').includes('memo before Friday'))).toHaveLength(noted);

        // Second newer meeting arrives after sync 1 opened the window: only reaches the brain once the 5 noted files are held (not treated as an outage) and the window closes.
        meetings.push({ id: `${id}-after-hold`, at: BASE + 1.5 * HOUR, overview: 'Post-hold meeting arrived.' });
        let last = s1;
        for (let hour = 2; hour <= 6; hour++) last = await sync(hour);
        const afterHold = (await pages()).filter(p => p.body.includes('Post-hold meeting arrived.')).length;
        const notesKept = files.filter(f => readFileSync(f, 'utf8').includes('memo before Friday')).length;
        const heldBeforeDiscard = last.connectorHolds?.held ?? 0;

        // Once the user discards uncommitted notes, the next due scheduled sync automatically clears the holds.
        let heldAfterDiscard = heldBeforeDiscard;
        if (!commitNotes) {
          git('checkout', '--', ...files);
          const recovered = await sync(11);
          heldAfterDiscard = recovered.connectorHolds?.held ?? 0;
        }
        return { held: heldBeforeDiscard, afterFirst, afterHold, notesKept, heldAfterDiscard };
      };

      expect(await runNoted('five-uncommitted', 5, false)).toEqual({ held: 5, afterFirst: 1, afterHold: 1, notesKept: 5, heldAfterDiscard: 0 });
      expect(await runNoted('five-committed', 5, true)).toEqual({ held: 5, afterFirst: 1, afterHold: 1, notesKept: 5, heldAfterDiscard: 5 });
      expect(await runNoted('two-control', 2, false)).toEqual({ held: 2, afterFirst: 1, afterHold: 1, notesKept: 2, heldAfterDiscard: 0 });
    }, 180_000);

    test('slack (git, unmanaged): 5 recent days with local notes are held after 3 runs without tripping the outage breaker while new days arrive', async () => {
      const DAY = 24 * HOUR;
      const atDay = (daysAgo: number, hour = 10) => BASE - daysAgo * DAY + (hour - 12) * HOUR;
      const dayOf = (daysAgo: number) => new Date(BASE - daysAgo * DAY).toISOString().slice(0, 10);
      const id = `s-noted-${backend}`;
      const dir = join(home, id);
      mkdirSync(dir, { recursive: true });
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test Example',
          GIT_AUTHOR_EMAIL: 'test@example.invalid',
          GIT_COMMITTER_NAME: 'Test Example',
          GIT_COMMITTER_EMAIL: 'test@example.invalid',
        },
      });
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Test Example');
      git('config', 'user.email', 'test@example.invalid');
      git('commit', '-q', '--allow-empty', '-m', 'init');

      const CH = 'CNOTED0001';
      const fake: FakeSlack = {
        teamId: 'TNOTED0001',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: CH,
          name: 'noted-days',
          messages: [6, 5, 4, 3, 2].map(d => ({ ts: slackTs(atDay(d, 9)), user: 'UALICE0001', text: `Original day ${d}.` })),
        }],
      };
      const cfgObj = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, s_lookback_days: 7, s_history_days: 7, federated: false };
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [id, dir, JSON.stringify(cfgObj)],
      );
      const cfg = parseSlackSourceConfig(cfgObj, '');
      const sync = async (hours: number) => {
        const nowMs = BASE + hours * HOUR;
        const origNow = Date.now;
        Date.now = () => nowMs;
        try {
          return await runSlackSync(engine, id, cfg, { ...options }, {
            now: () => nowMs,
            api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }),
          });
        } finally {
          Date.now = origNow;
        }
      };

      expect((await sync(0)).added).toBe(5);
      const editedFiles = [6, 5, 4, 3, 2].map(d => join(dir, slackPagePath(CH, dayOf(d))));
      for (const file of editedFiles) appendFileSync(file, '\nUSER SLACK NOTE\n');
      // Add new messages on all 5 edited days (forcing rebuild -> revision_conflict) plus a 6th new day.
      for (const d of [6, 5, 4, 3, 2]) {
        fake.channels[0]!.messages.push({ ts: slackTs(atDay(d, 11)), user: 'UALICE0001', text: `Update day ${d}.` });
      }
      fake.channels[0]!.messages.push({ ts: slackTs(atDay(1, 10)), user: 'UALICE0001', text: 'Brand new day arrived.' });

      const r1 = await sync(1);
      expect(r1.added).toBe(1);
      const newPage = await engine.getPage(slugifyPath(slackPagePath(CH, dayOf(1))), { sourceId: id });
      expect(newPage?.compiled_truth).toContain('Brand new day arrived.');
      expect(editedFiles.filter(f => readFileSync(f, 'utf8').includes('USER SLACK NOTE'))).toHaveLength(5);

      await sync(2);
      const r3 = await sync(3);
      expect(r3.connectorHolds?.held).toBe(5);
      expect(editedFiles.filter(f => readFileSync(f, 'utf8').includes('USER SLACK NOTE'))).toHaveLength(5);

      // Once the user discards local edits, scheduled sync automatically catches all 5 days up after the 1h backoff.
      git('checkout', '--', ...editedFiles);
      const rRecovered = await sync(5);
      expect(rRecovered.connectorHolds?.held ?? 0).toBe(0);
      for (const d of [6, 5, 4, 3, 2]) {
        const page = await engine.getPage(slugifyPath(slackPagePath(CH, dayOf(d))), { sourceId: id });
        expect(page?.compiled_truth).toContain(`Update day ${d}.`);
      }
    }, 180_000);
  });
}

for (const backend of testBackends()) {
  registerSuite(backend);
}
