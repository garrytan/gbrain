/**
 * Dual-engine regression suite for #13208:
 *  Rule 1: A day whose messages were really deleted within lookbackDays disappears on the next
 *    normal sync, including when it is the first day of the window or its page is content-held.
 *  Rule 2: A day that only aged out of Slack is never deleted — including custom retention
 *    shorter than lookbackDays and an old deleted-message placeholder (tombstone / message_deleted
 *    / hidden). When Slack gives no way to tell them apart (no earlier real message exists in the
 *    channel), keep the page, report it in syncResult.slackKeptUnverified, and name `gbrain delete <slug>`.
 *
 * Covers both PGLite and PostgreSQL 16 (via testBackends + e2e postgres wrapper).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { readAllSourceHolds } from '../src/core/connectors/item-holds-store.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { MAX_SLACK_PAGE_BYTES, slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { printSyncResult } from '../src/commands/sync.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack, type FakeSlackMessage } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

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
  describe(`Slack aged-out vs truly deleted days (#13208) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let repo: string;

    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-slack-13208-${backend}-`));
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

    async function setupChannel(id: string, messages: FakeSlackMessage[], opts: { lookbackDays?: number; historyDays?: number; record?: 'git' | 'database' } = {}) {
      const record = opts.record ?? 'database';
      const dir = record === 'git' ? join(repo, id) : null;
      if (dir) mkdirSync(dir, { recursive: true });
      const config = {
        kind: 'slack',
        s_channels: ['C01GENERAL'],
        s_timezone: 'UTC',
        s_record: record,
        ...(dir ? { s_dir: dir } : {}),
        s_history_days: opts.historyDays ?? 30,
        s_lookback_days: opts.lookbackDays ?? 3,
        federated: false,
      };
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [id, dir, JSON.stringify(config)],
      );
      const fake: FakeSlack = {
        teamId: 'T1',
        calls: [],
        users: { U1: { name: 'Alice Example' } },
        channels: [{ id: 'C01GENERAL', name: 'general', isPrivate: false, messages: [...messages] }],
      };
      const cfg = parseSlackSourceConfig(config, '');
      const sync = (iso: string, extra: { full?: boolean; fetchImpl?: typeof fetch } = {}) =>
        captureStderr(() =>
          withEnv({ GBRAIN_HOME: home }, () =>
            runSlackSync(engine, id, cfg, { ...options, ...(extra.full ? { full: true } : {}) }, {
              now: () => Date.parse(iso),
              api: slackApi({
                token: slackTestToken(),
                userAgent: 'gbrain-test',
                fetchImpl: (extra.fetchImpl ?? slackFetch(fake)) as never,
                sleep: async () => {},
                minDelayMs: 0,
                now: () => Date.parse(iso),
              }),
            }),
          ),
        );
      const liveDays = async () =>
        (await engine.executeRaw<{ day: string }>(
          'SELECT right(slug, 2) AS day FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug',
          [id],
        )).map((r) => r.day);
      return { id, dir, fake, ch: fake.channels[0]!, sync, liveDays };
    }

    test('Rule 1: normal daily sync deletes emptied first day of the lookback window when earlier messages exist before window.from', async () => {
      const msgs = ['07', '08', '09', '10', '11', '12'].map((d) => ({
        ts: slackTs(Date.parse(`2026-06-${d}T10:00:00Z`)),
        user: 'U1',
        text: `June ${d} message.`,
      }));
      const s = await setupChannel('s-daily-first-day', msgs, { lookbackDays: 3 });
      expect((await s.sync('2026-06-12T12:00:00Z')).value.added).toBe(6);

      // Empty 06-09 (first day of window on 06-13 sync, with 06-07 and 06-08 earlier than window.from).
      s.ch.messages = s.ch.messages.filter((m) => !m.text.includes('June 09'));
      const r1 = await s.sync('2026-06-13T12:00:00Z');
      expect(r1.value.deleted).toBe(1);
      expect(r1.value.slackKeptUnverified).toBeUndefined();
      expect(await s.liveDays()).toEqual(['07', '08', '10', '11', '12']);
    }, 180_000);

    test('Rule 1: content-held day emptied upstream inside lookbackDays is deleted and its hold clears', async () => {
      const msgs = ['10', '11', '12'].map((d) => ({
        ts: slackTs(Date.parse(`2026-06-${d}T10:00:00Z`)),
        user: 'U1',
        text: `June ${d} normal message.`,
      }));
      const s = await setupChannel('s-content-held-del', msgs, { lookbackDays: 3 });
      expect((await s.sync('2026-06-12T12:00:00Z')).value.added).toBe(3);

      // Grow 06-11 past MAX_SLACK_PAGE_BYTES across 3 runs so it becomes content-held (connector_item_too_large).
      s.ch.messages.push({
        ts: slackTs(Date.parse('2026-06-11T11:00:00Z')),
        user: 'U1',
        text: 'x'.repeat(MAX_SLACK_PAGE_BYTES + 1024),
      });
      await s.sync('2026-06-12T13:00:00Z');
      await s.sync('2026-06-12T14:00:00Z');
      await s.sync('2026-06-12T15:00:00Z');
      expect((await readAllSourceHolds(engine, { sourceIds: [s.id] }))[0]?.held ?? []).toHaveLength(1);

      // Now empty 06-11 upstream while 06-10 still exists.
      s.ch.messages = s.ch.messages.filter((m) => !m.ts.startsWith(String(Math.floor(Date.parse('2026-06-11T00:00:00Z') / 1000)).slice(0, 5)) && !m.text.includes('June 11') && m.text.length < 1000);
      const del = await s.sync('2026-06-13T12:00:00Z');
      expect(del.value.deleted).toBe(1);
      expect(await s.liveDays()).toEqual(['10', '12']);
      expect((await readAllSourceHolds(engine, { sourceIds: [s.id] }))[0]?.held ?? []).toHaveLength(0);
    }, 180_000);

    test('Rule 1: day emptied during >lookbackDays pause is deleted when an earlier real message still exists (normal + --full)', async () => {
      for (const full of [false, true]) {
        const msgs = ['10', '11', '12'].map((d) => ({
          ts: slackTs(Date.parse(`2026-06-${d}T10:00:00Z`)),
          user: 'U1',
          text: `June ${d} channel message.`,
        }));
        const s = await setupChannel(`s-pause-real-del-${full ? 'full' : 'inc'}`, msgs, { lookbackDays: 3 });
        expect((await s.sync('2026-06-12T18:00:00Z')).value.added).toBe(3);
        s.ch.messages = s.ch.messages.filter((m) => !m.text.includes('June 11'));
        const res = await s.sync('2026-06-16T18:00:00Z', { full });
        expect(res.value.deleted).toBe(1);
        expect(await s.liveDays()).toEqual(['10', '12']);
      }
    }, 180_000);

    test('Rule 2: aged-out days (long pause, held day, custom retention < lookbackDays, and old tombstone/hidden placeholder) are NEVER deleted and report gbrain delete <slug>', async () => {
      // 2a: Custom retention shorter than lookbackDays (lookbackDays=7, retention drops 06-10 and 06-11 inside lookback).
      const customMsgs = ['10', '11', '12'].map((d) => ({
        ts: slackTs(Date.parse(`2026-06-${d}T10:00:00Z`)),
        user: 'U1',
        text: `June ${d} retained.`,
      }));
      const c = await setupChannel('s-custom-short-retention', customMsgs, { lookbackDays: 7 });
      expect((await c.sync('2026-06-12T12:00:00Z')).value.added).toBe(3);
      c.ch.messages = c.ch.messages.filter((m) => m.text.includes('June 12'));
      const rc = await c.sync('2026-06-13T12:00:00Z');
      expect(rc.value.deleted).toBe(0);
      expect(await c.liveDays()).toEqual(['10', '11', '12']);
      const slug10 = slugifyPath(slackPagePath('C01GENERAL', '2026-06-10'));
      const slug11 = slugifyPath(slackPagePath('C01GENERAL', '2026-06-11'));
      expect(rc.value.slackKeptUnverified?.map((k) => k.slug).sort()).toEqual([slug10, slug11].sort());
      expect(rc.stderr).toContain(`gbrain delete ${slug10}`);
      expect(rc.stderr).toContain(`gbrain delete ${slug11}`);
      let printed = '';
      printSyncResult(rc.value, { write(chunk: string) { printed += chunk; return true; } } as never);
      expect(printed).toContain(`gbrain delete ${slug10} --source ${c.id}`);

      // 2b: Old deleted-message placeholder (tombstone / message_deleted) before aged-out day must NOT trigger deletion.
      const phMsgs: FakeSlackMessage[] = [
        { ts: slackTs(Date.parse('2026-06-07T10:00:00Z')), hidden: true, text: 'Hidden event.' },
        { ts: slackTs(Date.parse('2026-06-08T10:00:00Z')), subtype: 'tombstone', text: 'This message was deleted.' },
        { ts: slackTs(Date.parse('2026-06-09T10:00:00Z')), subtype: 'message_deleted', text: '' },
        { ts: slackTs(Date.parse('2026-06-10T10:00:00Z')), user: 'U1', text: 'June 10 archived.' },
        { ts: slackTs(Date.parse('2026-06-11T10:00:00Z')), user: 'U1', text: 'June 11 archived.' },
      ];
      const p = await setupChannel('s-placeholder-guard', phMsgs, { lookbackDays: 3 });
      expect((await p.sync('2026-06-11T12:00:00Z')).value.added).toBeGreaterThanOrEqual(2);
      // Retention ages out 06-10 while the 06-08 tombstone and 06-09 message_deleted linger in history.
      p.ch.messages = p.ch.messages.filter((m) => !m.text.includes('June 10'));
      const rp = await p.sync('2026-06-15T12:00:00Z');
      expect(rp.value.deleted).toBe(0);
      expect(await p.liveDays()).toContain('10');
      expect(rp.value.slackKeptUnverified?.some((k) => k.slug === slug10)).toBe(true);
      expect(rp.stderr).toContain(`gbrain delete ${slug10}`);

      // 2c: Restored held day aged out during a long pause (wide incremental and --full, Git-recorded) keeps file + page and clears hold on --full.
      for (const mode of ['wide', 'full'] as const) {
        const hMsgs: FakeSlackMessage[] = [
          {
            ts: slackTs(Date.parse('2026-06-10T10:00:00Z')),
            user: 'U1',
            text: 'Archived held day to preserve.',
            replies: [{ ts: slackTs(Date.parse('2026-06-10T10:30:00Z')), user: 'U1', text: 'Reply.' }],
          },
          { ts: slackTs(Date.parse('2026-06-11T10:00:00Z')), user: 'U1', text: 'Day 11 message.' },
        ];
        const h = await setupChannel(`s-held-aged-${mode}`, hMsgs, { lookbackDays: 3, record: 'git' });
        let failReplies = false;
        const served = slackFetch(h.fake);
        const fetchImpl = (async (url: string, init?: RequestInit) =>
          failReplies && url.includes('conversations.replies')
            ? json({ ok: false, error: 'thread_not_found' })
            : served(url, init as RequestInit)) as typeof fetch;

        expect((await h.sync('2026-06-11T12:00:00Z', { fetchImpl })).value.added).toBe(2);
        const dayFile = join(h.dir!, slackPagePath('C01GENERAL', '2026-06-10'));
        const originalBytes = readFileSync(dayFile, 'utf8');

        failReplies = true;
        h.ch.messages.push({ ts: slackTs(Date.parse('2026-06-10T11:00:00Z')), user: 'U1', text: 'Reply before hold.' });
        await h.sync('2026-06-11T13:00:00Z', { fetchImpl });
        await h.sync('2026-06-11T14:00:00Z', { fetchImpl });
        await h.sync('2026-06-11T15:00:00Z', { fetchImpl });
        expect((await readAllSourceHolds(engine, { sourceIds: [h.id] }))[0]?.held ?? []).toHaveLength(1);
        failReplies = false;

        // Long pause + retention removes 06-10 upstream.
        h.ch.messages = h.ch.messages.filter((m) => Number(m.ts) >= Date.parse('2026-06-11T00:00:00Z') / 1000);
        const rh = await h.sync('2026-06-21T12:00:00Z', { full: mode === 'full', fetchImpl });
        expect(rh.value.deleted).toBe(0);
        expect(existsSync(dayFile)).toBe(true);
        expect(readFileSync(dayFile, 'utf8')).toBe(originalBytes);
        expect(await h.liveDays()).toContain('10');
        expect(rh.value.slackKeptUnverified?.some((k) => k.slug === slug10)).toBe(true);
        expect(rh.stderr).toContain(`gbrain delete ${slug10}`);
        if (mode === 'full') {
          expect((await readAllSourceHolds(engine, { sourceIds: [h.id] }))[0]?.held ?? []).toHaveLength(0);
        }
      }
    }, 180_000);
  });
}

for (const backend of testBackends()) {
  registerSuite(backend);
}
