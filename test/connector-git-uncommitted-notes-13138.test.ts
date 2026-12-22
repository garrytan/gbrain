/**
 * Clean-room regression suite for #13138:
 * On an unmanaged Git-backed brain, meetings sync (60m) and Slack sync (30m)
 * must not overwrite or delete page files containing uncommitted local edits,
 * even when nothing changed upstream.
 *
 * Covers both PGLite and PostgreSQL 16 (via testBackends + e2e postgres wrapper),
 * all 7 matrix rows from #13138, plus adversarial data-loss boundaries:
 * - uncommitted notes synced to DB without Git commit before upstream delete
 * - uncommitted YAML frontmatter comment only
 * - committed-but-unindexed user edit
 * - pre-existing untracked file colliding with a new meeting path
 * - hold progression (3 runs -> held with revision_conflict) & recovery
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { CONNECTOR_DB_CURSOR_OP } from '../src/core/connectors/db-cursor.ts';
import { requestHoldRetry } from '../src/core/connectors/item-holds-store.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { meetingPagePath } from '../src/core/meetings/render.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';
const LOCAL_NOTE = '\n## My notes\n\nAlice Example requested the quarterly numbers before Friday.\n';

interface FakeMeeting {
  id: string;
  title: string;
  at: number;
  overview: string;
}

function registerSuite(backend: TestBackend) {
  describe(`unmanaged Git connector uncommitted-note guards (#13138) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let repo: string;

    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    const commitCount = () => Number(git('rev-list', '--count', 'HEAD').trim());

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-git-notes-${backend}-`));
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

    async function createMeetingsSource(id: string, meetings: FakeMeeting[]) {
      const { dir, config } = await createSource(id, {
        kind: 'meetings',
        m_provider: 'fireflies',
        m_record: 'git',
      });
      const fetchImpl = async (_url: string, init: RequestInit) => {
        const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
        if (query.includes('GbrainUser')) {
          return json({ data: { user: { user_id: `u-${id}`, email: OWNER, name: 'Owner Example' } } });
        }
        if (query.includes('GbrainTranscripts')) {
          const skip = Number(variables.skip ?? 0);
          return json({
            data: {
              transcripts: skip > 0 ? [] : meetings.map((m) => ({ id: m.id, title: m.title, date: m.at })),
            },
          });
        }
        const m = meetings.find((x) => x.id === variables.id);
        return json({
          data: {
            transcript: m
              ? {
                  id: m.id,
                  title: m.title,
                  date: m.at,
                  duration: 30,
                  organizer_email: OWNER,
                  participants: [OWNER],
                  meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
                  summary: { overview: m.overview, action_items: [], keywords: [] },
                }
              : null,
          },
        });
      };
      const cfg = parseMeetingsSourceConfig(config, '');
      const sync = (at: number, extraOpts: Record<string, unknown> = {}) =>
        withEnv({ GBRAIN_HOME: home }, () =>
          runMeetingsSync(engine, id, cfg, { ...options, ...extraOpts }, {
            now: () => at,
            provider: firefliesProvider({
              token: 'synthetic-local-key',
              userAgent: 'gbrain-test',
              fetchImpl: fetchImpl as never,
              sleep: async () => {},
              now: () => at,
            }),
          }),
        );
      const pageRow = async () =>
        (await engine.executeRaw<{ slug: string; source_path: string; compiled_truth: string }>(
          'SELECT slug, source_path, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL',
          [id],
        ))[0] ?? null;
      const pageFile = async () => {
        const row = await pageRow();
        if (!row) throw new Error(`No live page for source ${id}`);
        return { slug: row.slug, relPath: row.source_path, fullPath: join(dir, row.source_path) };
      };
      return { dir, cfg, sync, pageRow, pageFile };
    }

    async function createSlackSource(id: string, fake: FakeSlack) {
      const { dir, config } = await createSource(id, {
        kind: 'slack',
        s_channels: fake.channels.map((c) => c.id),
        s_record: 'git',
      });
      const cfg = parseSlackSourceConfig(config, '');
      const sync = (at: number, extraOpts: Record<string, unknown> = {}) =>
        withEnv({ GBRAIN_HOME: home }, () =>
          runSlackSync(engine, id, cfg, { ...options, ...extraOpts }, {
            now: () => at,
            api: slackApi({
              token: slackTestToken(),
              userAgent: 'gbrain-test',
              fetchImpl: slackFetch(fake) as never,
              sleep: async () => {},
              now: () => at,
            }),
          }),
        );
      const pageRow = async () =>
        (await engine.executeRaw<{ slug: string; source_path: string; compiled_truth: string; visibility: string | null }>(
          "SELECT slug, source_path, compiled_truth, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND deleted_at IS NULL",
          [id],
        ))[0] ?? null;
      return { dir, cfg, sync, pageRow };
    }

    async function seedFact(sourceId: string, slug: string, fact: string) {
      await engine.executeRaw(
        "INSERT INTO facts (fact, source, source_id, source_session) VALUES ($1, 'sync:import', $2, $3)",
        [fact, sourceId, connectorFactsSession(sourceId, slug)],
      );
    }

    const activeFacts = async (sourceId: string) =>
      (await engine.executeRaw<{ fact: string }>(
        'SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact',
        [sourceId],
      )).map((r) => r.fact);

    test('Row 1: hourly meetings sync with no upstream change keeps uncommitted notes and reports up_to_date', async () => {
      const { sync, pageFile } = await createMeetingsSource('m-row1', [
        { id: 'mtg-r1', title: 'Quarterly review', at: NOW - DAY, overview: 'Agreed on the Q3 plan.' },
      ]);
      expect((await sync(NOW)).added).toBe(1);
      const { fullPath } = await pageFile();
      appendFileSync(fullPath, LOCAL_NOTE);
      const commitsBefore = commitCount();

      const next = await sync(NOW + 3_600_000);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');
      expect(next.status).toBe('up_to_date');
      expect(next.failedFiles ?? 0).toBe(0);
      expect(commitCount()).toBe(commitsBefore);
    });

    test('Row 2: upstream meeting correction refuses to overwrite uncommitted notes, holds after 3 runs, and recovers via retry-held or discard', async () => {
      const meetings: FakeMeeting[] = [
        { id: 'mtg-r2', title: 'Roadmap review', at: NOW - DAY, overview: 'Launch stays in July.' },
      ];
      const { sync, pageRow, pageFile } = await createMeetingsSource('m-row2', meetings);
      await sync(NOW);
      const { fullPath } = await pageFile();
      appendFileSync(fullPath, LOCAL_NOTE);

      meetings[0]!.overview = 'Launch moved to August.';
      const r1 = await sync(NOW + 3_600_000);
      expect(r1.status).toBe('partial');
      expect(r1.failedFiles).toBe(1);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');
      expect((await pageRow())!.compiled_truth).toContain('Launch stays in July.');
      expect((await pageRow())!.compiled_truth).not.toContain('Launch moved to August.');

      // 2nd and 3rd consecutive failing runs place the item into item_holds with revision_conflict.
      const r2 = await sync(NOW + 2 * 3_600_000);
      expect(r2.status).toBe('partial');
      const r3 = await sync(NOW + 3 * 3_600_000);
      expect(r3.status).toBe('partial');
      expect(r3.connectorHolds?.held).toBe(1);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');

      const [cursor] = await engine.executeRaw<{ keys: Array<{ state: { item_holds: { items: Record<string, { state: string; code: string; message: string }> } } }> }>(
        'SELECT completed_keys AS keys FROM op_checkpoints WHERE op=$1 AND completed_keys::text LIKE $2',
        [CONNECTOR_DB_CURSOR_OP, '%mtg-r2%'],
      );
      expect(cursor!.keys[0]!.state.item_holds.items['mtg-r2']).toMatchObject({ state: 'held', code: 'revision_conflict' });
      expect(cursor!.keys[0]!.state.item_holds.items['mtg-r2']!.message).toContain('uncommitted local edits');

      // Once the user commits their local edit and requests retry-held, a normal sync updates the page cleanly.
      git('add', '--', fullPath);
      git('commit', '-q', '-m', 'notes: commit local edits before retry-held');
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['m-row2']);
      await requestHoldRetry(engine, 'm-row2', srcRow!.incarnation, ['mtg-r2']);
      const recovered = await sync(NOW + 4 * 3_600_000);
      expect(recovered.status).toBe('synced');
      expect(recovered.modified).toBe(1);
      expect(recovered.failedFiles ?? 0).toBe(0);
      expect(readFileSync(fullPath, 'utf8')).toContain('Launch moved to August.');
      expect(git('log', '-p', '--', fullPath)).toContain('quarterly numbers before Friday');

      // Discard recovery path: uncommitted edit followed by git checkout -- allows normal sync to update.
      appendFileSync(fullPath, '\n## Discardable note\n\nTemp draft.\n');
      meetings[0]!.overview = 'Launch moved to September.';
      expect((await sync(NOW + 5 * 3_600_000)).failedFiles).toBe(1);
      git('checkout', '--', fullPath);
      const afterDiscard = await sync(NOW + 6 * 3_600_000);
      expect(afterDiscard.modified).toBe(1);
      expect(afterDiscard.failedFiles ?? 0).toBe(0);
      expect(readFileSync(fullPath, 'utf8')).toContain('Launch moved to September.');
    });

    async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
      let stderr = '';
      const orig = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stderr.write;
      try {
        return { result: await fn(), stderr };
      } finally {
        process.stderr.write = orig;
      }
    }

    test('Row 3: meeting deleted upstream keeps uncommitted file on disk with warning while removing page and facts from DB', async () => {
      const meetings: FakeMeeting[] = [
        { id: 'mtg-r3', title: 'Design critique', at: NOW - DAY, overview: 'Picked option A.' },
      ];
      const { sync, pageRow, pageFile } = await createMeetingsSource('m-row3', meetings);
      await sync(NOW);
      const { slug, relPath, fullPath } = await pageFile();
      await seedFact('m-row3', slug, 'Design uses option A');
      appendFileSync(fullPath, LOCAL_NOTE);

      meetings.length = 0;
      const { result: res, stderr } = await captureStderr(() => sync(NOW + 3_600_000));
      expect(res.deleted).toBe(1);
      expect(res.failedFiles ?? 0).toBe(0);
      expect(existsSync(fullPath)).toBe(true);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');
      expect(await pageRow()).toBeNull();
      expect(await activeFacts('m-row3')).toEqual([]);
      expect(stderr).toContain(relPath);
      expect(stderr).toContain('uncommitted local edits');
    });

    test('Committed notes: kept while unchanged, replaced cleanly with Git history preserved when upstream changes or deletes', async () => {
      const meetings: FakeMeeting[] = [
        { id: 'mtg-committed', title: 'Budget review', at: NOW - DAY, overview: 'Team agreed the budget.' },
      ];
      const { sync, pageRow, pageFile } = await createMeetingsSource('m-committed', meetings);
      await sync(NOW);
      const { fullPath } = await pageFile();
      appendFileSync(fullPath, LOCAL_NOTE);
      git('add', '--', fullPath);
      git('commit', '-q', '-m', 'notes: committed local notes');

      // Nothing changed upstream -> committed notes stay on disk.
      const quiet = await sync(NOW + 3_600_000);
      expect(quiet.status).toBe('up_to_date');
      expect(quiet.failedFiles ?? 0).toBe(0);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');

      // Upstream changes -> committed file is replaced cleanly (no permanent hold) and notes stay in Git history.
      meetings[0]!.overview = 'Team postponed the budget.';
      const updated = await sync(NOW + 2 * 3_600_000);
      expect(updated.modified).toBe(1);
      expect(updated.failedFiles ?? 0).toBe(0);
      expect(readFileSync(fullPath, 'utf8')).toContain('Team postponed the budget.');
      expect(git('log', '-p', '--', fullPath)).toContain('quarterly numbers before Friday');

      // User commits another note and upstream deletes the meeting -> file and DB row both removed cleanly, notes remain in Git history.
      appendFileSync(fullPath, '\n## Second note\n\nArchived follow-up.\n');
      git('add', '--', fullPath);
      git('commit', '-q', '-m', 'notes: second committed note');
      meetings.length = 0;
      const deleted = await sync(NOW + 3 * 3_600_000);
      expect(deleted.deleted).toBe(1);
      expect(deleted.failedFiles ?? 0).toBe(0);
      expect(existsSync(fullPath)).toBe(false);
      expect(await pageRow()).toBeNull();
      expect(git('log', '-p', '--', fullPath)).toContain('Archived follow-up.');
    });

    test('Adversarial: uncommitted notes imported to DB (never committed to Git) still stay on disk on upstream delete', async () => {
      const meetings: FakeMeeting[] = [
        { id: 'mtg-adv-del', title: 'Vendor review', at: NOW - DAY, overview: 'Shortlisted Acme Example.' },
      ];
      const { sync, pageRow, pageFile } = await createMeetingsSource('m-adv-del', meetings);
      await sync(NOW);
      const { slug, relPath, fullPath } = await pageFile();
      appendFileSync(fullPath, LOCAL_NOTE);
      // Simulate importing the dirty file into DB without committing it in Git.
      const imp = await importFromContent(engine, slug, readFileSync(fullPath, 'utf8'), {
        sourceId: 'm-adv-del',
        sourcePath: relPath,
        noEmbed: true,
      });
      expect(imp.status).toBe('imported');

      meetings.length = 0;
      const { result: res, stderr } = await captureStderr(() => sync(NOW + 3_600_000));
      expect(res.deleted).toBe(1);
      expect(res.failedFiles ?? 0).toBe(0);
      expect(existsSync(fullPath)).toBe(true);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');
      expect(await pageRow()).toBeNull();
      expect(stderr).toContain(relPath);
    });

    test('Adversarial: uncommitted YAML comment and untracked colliding file are protected against overwrite', async () => {
      // (a) Uncommitted YAML frontmatter comment only
      const meetingsA: FakeMeeting[] = [
        { id: 'mtg-yaml', title: 'Budget sync', at: NOW - DAY, overview: 'Initial draft.' },
      ];
      const srcA = await createMeetingsSource('m-adv-yaml', meetingsA);
      await srcA.sync(NOW);
      const fileA = (await srcA.pageFile()).fullPath;
      const originalA = readFileSync(fileA, 'utf8');
      writeFileSync(fileA, originalA.replace('---\n', '---\n# owner-note: verify Q4 numbers\n'));
      meetingsA[0]!.overview = 'Revised draft.';
      const resA = await srcA.sync(NOW + 3_600_000);
      expect(resA.status).toBe('partial');
      expect(resA.failedFiles).toBe(1);
      expect(readFileSync(fileA, 'utf8')).toContain('# owner-note: verify Q4 numbers');

      // (b) Untracked pre-existing file at the target path of a brand-new meeting
      const newMeeting: FakeMeeting = { id: 'mtg-collide', title: 'Collision check', at: NOW - DAY, overview: 'Provider text.' };
      const srcC = await createMeetingsSource('m-adv-collide', [newMeeting]);
      const expectedRel = meetingPagePath({ id: newMeeting.id, title: newMeeting.title, startedAt: new Date(newMeeting.at).toISOString() });
      const collidePath = join(srcC.dir, expectedRel);
      mkdirSync(dirname(collidePath), { recursive: true });
      writeFileSync(collidePath, '---\ntitle: Hand-written note\n---\n\nDo not overwrite this untracked file.\n');
      const resC = await srcC.sync(NOW);
      expect(resC.status).toBe('partial');
      expect(resC.failedFiles).toBe(1);
      expect(readFileSync(collidePath, 'utf8')).toContain('Do not overwrite this untracked file.');
      expect(await srcC.pageRow()).toBeNull();

      // (c) User-committed pre-existing unindexed file at the target path of a brand-new meeting
      git('add', '--', collidePath);
      git('commit', '-q', '-m', 'notes: hand-written pre-existing page');
      const resD = await srcC.sync(NOW + 3_600_000);
      expect(resD.status).toBe('partial');
      expect(resD.failedFiles).toBe(1);
      expect(readFileSync(collidePath, 'utf8')).toContain('Do not overwrite this untracked file.');
      expect(await srcC.pageRow()).toBeNull();
    });

    test('Row 4: Slack new message, --full unchanged, and upstream day delete all preserve uncommitted notes', async () => {
      const say = (hoursAgo: number, text: string, seq = 1) => ({
        ts: slackTs(NOW - hoursAgo * 3_600_000, seq),
        user: 'UALICE0001',
        text,
      });
      const general = { id: 'CGENERAL01', name: 'general', messages: [say(0.05, 'Budget call is at ten.')] };
      const fake: FakeSlack = {
        teamId: 'TACME00001',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [general],
      };
      const { dir, sync, pageRow } = await createSlackSource('s-row4', fake);
      expect((await sync(NOW)).added).toBe(1);
      const initialRow = (await pageRow())!;
      const fullPath = join(dir, initialRow.source_path);
      await seedFact('s-row4', initialRow.slug, 'Budget call at ten');
      appendFileSync(fullPath, LOCAL_NOTE);

      // (a) --full with nothing changed upstream keeps uncommitted notes quietly.
      const unchangedFull = await sync(NOW + 30_000, { full: true });
      expect(unchangedFull.status).toBe('up_to_date');
      expect(unchangedFull.failedFiles ?? 0).toBe(0);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');

      // (b) New message arrives in the same day -> refuses overwrite, keeps notes, DB unchanged.
      general.messages.push(say(0.02, 'Budget call moved to eleven.', 2));
      const updated = await sync(NOW + 60_000);
      expect(updated.status).toBe('partial');
      expect(updated.failedFiles).toBe(1);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');
      expect((await pageRow())!.compiled_truth).not.toContain('moved to eleven');

      // (c) All messages in that day deleted upstream -> keeps file and notes on disk with warning while removing DB page and facts.
      general.messages.length = 0;
      const { result: deleted, stderr: delStderr } = await captureStderr(() => sync(NOW + 120_000));
      expect(deleted.deleted).toBe(1);
      expect(deleted.failedFiles ?? 0).toBe(0);
      expect(existsSync(fullPath)).toBe(true);
      expect(readFileSync(fullPath, 'utf8')).toContain('quarterly numbers before Friday');
      expect(await pageRow()).toBeNull();
      expect(await activeFacts('s-row4')).toEqual([]);
      expect(delStderr).toContain(initialRow.source_path);
    });

    test('Row 5: control — unmodified meetings and Slack files still follow upstream updates and deletions', async () => {
      // Meetings control
      const meetings: FakeMeeting[] = [
        { id: 'mtg-r5', title: 'Sprint sync', at: NOW - DAY, overview: 'Initial sprint plan.' },
      ];
      const mSrc = await createMeetingsSource('m-row5', meetings);
      expect((await mSrc.sync(NOW)).added).toBe(1);
      const { slug: mSlug, fullPath: mPath } = await mSrc.pageFile();
      await seedFact('m-row5', mSlug, 'Initial sprint target');

      meetings[0]!.overview = 'Updated sprint plan.';
      const mUpd = await mSrc.sync(NOW + 3_600_000);
      expect(mUpd.modified).toBe(1);
      expect(mUpd.failedFiles ?? 0).toBe(0);
      expect(readFileSync(mPath, 'utf8')).toContain('Updated sprint plan.');
      expect(await activeFacts('m-row5')).toEqual([]);

      await seedFact('m-row5', mSlug, 'Updated sprint target');
      meetings.length = 0;
      const mDel = await mSrc.sync(NOW + 2 * 3_600_000);
      expect(mDel.deleted).toBe(1);
      expect(mDel.failedFiles ?? 0).toBe(0);
      expect(existsSync(mPath)).toBe(false);
      expect(await mSrc.pageRow()).toBeNull();
      expect(await activeFacts('m-row5')).toEqual([]);

      // Slack control
      const general = {
        id: 'CGENERAL02',
        name: 'general',
        messages: [{ ts: slackTs(NOW - 3_600_000, 1), user: 'UALICE0001', text: 'First update.' }],
      };
      const fake: FakeSlack = {
        teamId: 'TACME00002',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [general],
      };
      const sSrc = await createSlackSource('s-row5', fake);
      expect((await sSrc.sync(NOW)).added).toBe(1);
      const sPath = join(sSrc.dir, (await sSrc.pageRow())!.source_path);

      general.messages.push({ ts: slackTs(NOW - 1_800_000, 2), user: 'UALICE0001', text: 'Second update.' });
      const sUpd = await sSrc.sync(NOW + 60_000);
      expect(sUpd.modified).toBe(1);
      expect(readFileSync(sPath, 'utf8')).toContain('Second update.');

      general.messages.length = 0;
      const sDel = await sSrc.sync(NOW + 120_000);
      expect(sDel.deleted).toBe(1);
      expect(existsSync(sPath)).toBe(false);
      expect(await sSrc.pageRow()).toBeNull();
    });

    test('Row 6: control — public Slack channel turned private still removes its checkout file', async () => {
      const general: FakeSlack['channels'][number] = {
        id: 'CGENERAL03',
        name: 'general',
        messages: [{ ts: slackTs(NOW - DAY, 1), user: 'UALICE0001', text: 'Launch notes.' }],
      };
      const fake: FakeSlack = {
        teamId: 'TACME00003',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [general],
      };
      const { dir, sync, pageRow } = await createSlackSource('s-row6', fake);
      await sync(NOW);
      const fullPath = join(dir, (await pageRow())!.source_path);
      appendFileSync(fullPath, LOCAL_NOTE);

      general.isPrivate = true;
      const { result: next, stderr: privStderr } = await captureStderr(() => sync(NOW + 3_600_000));
      expect(next.failedFiles ?? 0).toBe(0);
      expect((await pageRow())!.visibility).toBe('private');
      expect(existsSync(fullPath)).toBe(false);
      expect(privStderr).toContain('became private and was removed from the checkout');
    });

    test('Adversarial: commit hook failure rolls back render without pending-ledger sweep and delete still retires facts', async () => {
      const meetings: FakeMeeting[] = [
        { id: 'mtg-hook-a', title: 'Hook alpha', at: NOW - DAY, overview: 'Alpha v1.' },
        { id: 'mtg-hook-b', title: 'Hook beta', at: NOW - DAY + 60_000, overview: 'Beta v1.' },
      ];
      const { dir, sync } = await createMeetingsSource('m-adv-hook', meetings);
      expect((await sync(NOW)).added).toBe(2);
      const rows = await engine.executeRaw<{ slug: string; source_path: string }>(
        'SELECT slug, source_path FROM pages WHERE source_id=$1 ORDER BY slug',
        ['m-adv-hook'],
      );
      const rowA = rows.find((r) => r.source_path.includes('alpha'))!;
      const pathA = join(dir, rowA.source_path);
      const newMeeting: FakeMeeting = { id: 'mtg-hook-c', title: 'Hook gamma', at: NOW - DAY + 120_000, overview: 'Gamma v1.' };
      const pathC = join(dir, meetingPagePath({ id: newMeeting.id, title: newMeeting.title, startedAt: new Date(newMeeting.at).toISOString() }));

      const hookPath = join(repo, '.git', 'hooks', 'pre-commit');
      writeFileSync(hookPath, '#!/bin/sh\nexit 1\n');
      chmodSync(hookPath, 0o755);
      try {
        meetings[0]!.overview = 'Alpha v2 rejected by hook.';
        meetings.push(newMeeting);
        const failed = await sync(NOW + 3_600_000);
        expect(failed.status).toBe('partial');
        expect(failed.failedFiles).toBe(2);
        // Existing file rolled back cleanly, new file removed cleanly.
        expect(readFileSync(pathA, 'utf8')).toContain('Alpha v1.');
        expect(existsSync(pathC)).toBe(false);
        expect(git('status', '--porcelain', '--', pathA).trim()).toBe('');
      } finally {
        rmSync(hookPath, { force: true });
      }

      // User adds uncommitted notes to Alpha; committing Gamma in the same source MUST NOT sweep Alpha's uncommitted notes via pending ledger!
      appendFileSync(pathA, LOCAL_NOTE);
      meetings[0]!.overview = 'Alpha v3 blocked by local note.';
      meetings[2]!.overview = 'Gamma v2 lands cleanly.';
      const after = await sync(NOW + 2 * 3_600_000);
      expect(after.status).toBe('partial');
      expect(after.failedFiles).toBe(1);
      expect(after.added).toBe(1);
      expect(readFileSync(pathA, 'utf8')).toContain('quarterly numbers before Friday');
      expect(git('log', '-p', '--', pathA)).not.toContain('quarterly numbers before Friday');

      // Upstream delete when Git commit fails still retires facts AND restores the clean preimage so retry removes it from HEAD.
      const rowB = rows.find((r) => r.source_path.includes('beta'))!;
      const pathB = join(dir, rowB.source_path);
      await seedFact('m-adv-hook', rowB.slug, 'Beta milestone fact');
      writeFileSync(hookPath, '#!/bin/sh\nexit 1\n');
      chmodSync(hookPath, 0o755);
      try {
        meetings.splice(1, 1);
        const delFail = await sync(NOW + 3 * 3_600_000);
        expect(delFail.status).toBe('partial');
        expect(await activeFacts('m-adv-hook')).toEqual([]);
        expect(existsSync(pathB)).toBe(true);
      } finally {
        rmSync(hookPath, { force: true });
      }

      // Next sync after hook clears removes Beta cleanly from disk, HEAD, and DB.
      const delRecover = await sync(NOW + 4 * 3_600_000);
      expect(delRecover.deleted).toBe(1);
      expect(existsSync(pathB)).toBe(false);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(rowB.source_path);
      expect(git('status', '--porcelain', '--', pathB).trim()).toBe('');
    });

    if (backend === 'pglite') {
      test('Row 7: control — managed Git-recorded brain refuses overwriting uncommitted notes via coordinator', async () => {
        const managedHome = mkdtempSync(join(tmpdir(), 'gbrain-managed-row7-'));
        const managedEngine = await connectTemplateBrain(join(managedHome, 'database'));
        try {
          const managedRepo = join(managedHome, 'managed-brain');
          mkdirSync(managedRepo, { recursive: true });
          execFileSync('git', ['-C', managedRepo, 'init', '-q', '-b', 'main']);
          execFileSync('git', ['-C', managedRepo, 'config', 'user.email', 'test@example.invalid']);
          execFileSync('git', ['-C', managedRepo, 'config', 'user.name', 'Test Example']);
          execFileSync('git', ['-C', managedRepo, 'commit', '-q', '--allow-empty', '-m', 'init']);

          const id = 'm-row7-managed';
          const cfgObj = { kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_dir: managedRepo, canonical: 'git', federated: false };
          await managedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await managedEngine.executeRaw(
            'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
            [id, managedRepo, JSON.stringify(cfgObj)],
          );
          await withEnv({ GBRAIN_HOME: managedHome }, () => claimWorktree(managedEngine, id, managedRepo));
          await managedEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          const meetings: FakeMeeting[] = [
            { id: 'mtg-r7', title: 'Managed review', at: NOW - DAY, overview: 'Original managed overview.' },
          ];
          const fetchImpl = async (_url: string, init: RequestInit) => {
            const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
            if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-r7', email: OWNER, name: 'Owner Example' } } });
            if (query.includes('GbrainTranscripts')) {
              return json({ data: { transcripts: Number(variables.skip ?? 0) > 0 ? [] : meetings.map((m) => ({ id: m.id, title: m.title, date: m.at })) } });
            }
            const m = meetings.find((x) => x.id === variables.id);
            return json({
              data: {
                transcript: m
                  ? {
                      id: m.id,
                      title: m.title,
                      date: m.at,
                      duration: 30,
                      organizer_email: OWNER,
                      participants: [OWNER],
                      meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
                      summary: { overview: m.overview, action_items: [], keywords: [] },
                    }
                  : null,
              },
            });
          };
          const cfg = parseMeetingsSourceConfig(cfgObj, managedRepo);
          const sync = (at: number) =>
            withEnv({ GBRAIN_HOME: managedHome }, () =>
              runMeetingsSync(managedEngine, id, cfg, options, {
                now: () => at,
                provider: firefliesProvider({
                  token: 'synthetic-local-key',
                  userAgent: 'gbrain-test',
                  fetchImpl: fetchImpl as never,
                  sleep: async () => {},
                  now: () => at,
                }),
              }),
            );

          await sync(NOW);
          await settleConnectorWrites(managedEngine, id);
          const [row] = await managedEngine.executeRaw<{ source_path: string }>(
            'SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL',
            [id],
          );
          const managedPath = join(managedRepo, row!.source_path);
          appendFileSync(managedPath, LOCAL_NOTE);

          meetings[0]!.overview = 'Updated managed overview.';
          await sync(NOW + 3_600_000).catch(() => undefined);
          await settleConnectorWrites(managedEngine, id).catch(() => undefined);
          expect(readFileSync(managedPath, 'utf8')).toContain('quarterly numbers before Friday');
        } finally {
          await disposePersistenceConsumer(managedEngine);
          await managedEngine.disconnect();
          rmSync(managedHome, { recursive: true, force: true });
        }
      }, 120_000);
    }
  });
}

for (const backend of testBackends()) {
  registerSuite(backend);
}
