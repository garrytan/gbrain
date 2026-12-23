/**
 * Dual-engine regression suite for #13208:
 * Slack sync never deletes an emptied day page automatically. Instead, it keeps
 * the page, its facts, and its Git copy as they were, and prints
 * `gbrain delete <slug> --source <id> [--brain <id>] --expected-revision <rev>`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { operations } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

const DAY = 86_400_000;
const BASE = Date.parse('2026-06-20T12:00:00Z');
const at = (daysAgo: number, hour = 10) => BASE - daysAgo * DAY + (hour - 12) * 3_600_000;
const dayOf = (daysAgo: number) => new Date(BASE - daysAgo * DAY).toISOString().slice(0, 10);
const daySlug = (ch: string, daysAgo: number) => slugifyPath(slackPagePath(ch, dayOf(daysAgo)));

function initGitDir(dir: string): (...args: string[]) => string {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(dir, '.gitkeep'), '');
  git('add', '.gitkeep');
  git('commit', '-m', 'init');
  return git;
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

function capturePrint(result: Parameters<typeof printSyncResult>[0]): string {
  let out = '';
  const sink = { write: (s: string) => { out += s; return true; } } as NodeJS.WriteStream;
  printSyncResult(result, sink);
  return out;
}

function registerSuite(backend: TestBackend) {
  describe(`Slack never auto-deletes emptied days (#13208) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let seq = 0;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-slack-13208-${backend}-`));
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

    async function makeSource(
      fake: FakeSlack,
      extra: { lookbackDays?: number; historyDays?: number; dir?: string; managed?: boolean; privateOnly?: boolean } = {},
    ) {
      const id = `slack13208-${++seq}`;
      const managed = extra.managed ?? false;
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      const cfgObj: Record<string, unknown> = {
        kind: 'slack',
        s_channels: fake.channels.map(c => c.id).join(','),
        s_record: extra.dir ? 'git' : 'database',
        ...(extra.dir ? { s_dir: extra.dir } : {}),
        ...(extra.lookbackDays ? { s_lookback_days: extra.lookbackDays } : {}),
        ...(extra.historyDays ? { s_history_days: extra.historyDays } : {}),
        ...(extra.privateOnly ? { s_private: true } : {}),
        federated: false,
      };
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [id, extra.dir ?? null, JSON.stringify(cfgObj)],
      );
      if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const cfg = parseSlackSourceConfig(cfgObj, '');
      const sync = (nowMs: number, extraOpts: { full?: boolean; failOnce?: boolean } = {}) => {
        let shouldFail = extraOpts.failOnce ?? false;
        const baseFetch = slackFetch(fake);
        const fetchImpl = async (url: string, init: RequestInit) => {
          if (shouldFail && String(url).includes('conversations.replies')) {
            shouldFail = false;
            return new Response(JSON.stringify({ ok: false, error: 'fatal_error' }), {
              status: 400, headers: { 'content-type': 'application/json' },
            });
          }
          return baseFetch(url, init ?? {});
        };
        const api = slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, fetchImpl, now: () => nowMs });
        return runSlackSync(engine, id, cfg, { ...options, ...(extraOpts.full ? { full: true } : {}) }, { api, now: () => nowMs });
      };
      const addFact = (slug: string, fact: string) =>
        engine.executeRaw(
          `INSERT INTO facts (fact, source, source_id, source_session) VALUES ($1, 'sync:import', $2, $3)`,
          [fact, id, connectorFactsSession(id, slug)],
        );
      const activeFacts = async (slug: string) =>
        (await engine.executeRaw<{ fact: string }>(
          'SELECT fact FROM facts WHERE source_id=$1 AND source_session=$2 AND expired_at IS NULL ORDER BY fact',
          [id, connectorFactsSession(id, slug)],
        )).map(r => r.fact);
      return { id, cfg, sync, addFact, activeFacts };
    }

    test('emptied Slack day keeps page, visibility, and facts untouched, prints delete command once, and updates if messages return', async () => {
      const fake: FakeSlack = {
        teamId: 'T013208A', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CGENERAL01', name: 'general', isPrivate: false,
          messages: [
            { ts: slackTs(at(2, 10)), user: 'UALICE', text: 'Quarterly kickoff agenda' },
            { ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Archived message from yesterday' },
          ],
        }],
      };
      const { id, sync, addFact, activeFacts } = await makeSource(fake, { lookbackDays: 7, historyDays: 7 });
      await sync(BASE);

      const emptiedSlug = daySlug('CGENERAL01', 1);
      const keptSlug = daySlug('CGENERAL01', 2);
      await addFact(emptiedSlug, 'Yesterday had an archived update');
      const snapBefore = await engine.readPageSnapshot(emptiedSlug, { sourceId: id });
      expect(snapBefore).not.toBeNull();

      // Empty day 1 upstream (retention roll-off or deletion).
      fake.channels[0]!.messages.splice(1, 1);
      const { value: res, stderr } = await captureStderr(() => sync(BASE + 3_600_000));

      expect(res.deleted).toBe(0);
      expect(res.modified).toBe(0);
      expect(res.factsRetired ?? 0).toBe(0);
      expect(await activeFacts(emptiedSlug)).toEqual(['Yesterday had an archived update']);

      const pageAfter = await engine.getPage(emptiedSlug, { sourceId: id });
      expect(pageAfter).not.toBeNull();
      expect(pageAfter!.compiled_truth).toContain('Archived message from yesterday');
      expect((pageAfter!.frontmatter as Record<string, unknown>)?.visibility).toBeUndefined();
      const snapAfter = await engine.readPageSnapshot(emptiedSlug, { sourceId: id });
      expect(snapAfter!.revision).toBe(snapBefore!.revision);
      expect(await engine.getPage(keptSlug, { sourceId: id })).not.toBeNull();

      const expectedCmd = `gbrain delete ${emptiedSlug} --source ${id} --expected-revision ${snapBefore!.revision}`;
      expect(res.slackKeptUnverified).toEqual([{
        slug: emptiedSlug,
        channelId: 'CGENERAL01',
        day: dayOf(1),
        command: expectedCmd,
      }]);
      expect(stderr).toContain(expectedCmd);
      expect(stderr).not.toContain('hidden as private');
      const printed = capturePrint(res);
      expect(printed).toContain(expectedCmd);
      expect(printed).not.toContain('hidden as private');

      // A subsequent sync with the day still empty stays quiet.
      const { value: again, stderr: againStderr } = await captureStderr(() => sync(BASE + 7_200_000));
      expect(again.deleted).toBe(0);
      expect(again.slackKeptUnverified).toBeUndefined();
      expect(againStderr).toBe('');

      // If messages appear again for that day, sync rebuilds it cleanly.
      fake.channels[0]!.messages.push({ ts: slackTs(at(1, 14)), user: 'UALICE', text: 'Follow-up posted later' });
      const restored = await sync(BASE + 10_800_000);
      expect(restored.modified).toBe(1);
      const rebuilt = await engine.getPage(emptiedSlug, { sourceId: id });
      expect(rebuilt!.compiled_truth).toContain('Follow-up posted later');
      expect((rebuilt!.frontmatter as Record<string, unknown>)?.visibility).toBeUndefined();
    });

    test('printed command omits --brain on default host brain and includes --brain <id> on non-default brain', async () => {
      const fake: FakeSlack = {
        teamId: 'T013208B', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CGENERAL01', name: 'general', isPrivate: false,
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Will age out' }],
        }],
      };
      const { id, sync } = await makeSource(fake, { lookbackDays: 7, historyDays: 7 });
      await sync(BASE);
      const slug = daySlug('CGENERAL01', 1);
      const snap = await engine.readPageSnapshot(slug, { sourceId: id });

      fake.channels[0]!.messages.length = 0;
      const prevCli = getCliOptions();
      try {
        setCliOptions({ ...prevCli, brain: 'team-acme' });
        const { value: res, stderr } = await captureStderr(() => sync(BASE + 3_600_000));
        const expected = `gbrain delete ${slug} --source ${id} --brain team-acme --expected-revision ${snap!.revision}`;
        expect(res.slackKeptUnverified?.[0]?.command).toBe(expected);
        expect(stderr).toContain(expected);
        expect(capturePrint(res)).toContain(expected);
      } finally {
        setCliOptions(prevCli);
      }
    });

    test('printed delete command includes --expected-revision and executes cleanly without --force, then stays quiet', async () => {
      const fake: FakeSlack = {
        teamId: 'T013208C', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CEXEC00001', name: 'exec-test', isPrivate: false,
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Owner can delete explicitly' }],
        }],
      };
      const { id, sync } = await makeSource(fake, { lookbackDays: 7, historyDays: 7 });
      await sync(BASE);
      const slug = daySlug('CEXEC00001', 1);

      fake.channels[0]!.messages.length = 0;
      const res = await sync(BASE + 3_600_000);
      const cmd = res.slackKeptUnverified?.[0]?.command ?? '';
      const revMatch = /--expected-revision\s+(\S+)/.exec(cmd);
      expect(revMatch).not.toBeNull();

      const getOp = operations.find(o => o.name === 'get_page');
      expect(getOp).toBeDefined();
      const remoteRead = await getOp!.handler(
        { engine, remote: true, sourceId: id } as never,
        { slug, source_id: id } as never,
      ) as { page?: { slug: string }; slug?: string };
      expect(remoteRead.page?.slug ?? remoteRead.slug).toBe(slug);

      const deleteOp = operations.find(o => o.name === 'delete_page');
      expect(deleteOp).toBeDefined();
      const delRes = await deleteOp!.handler(
        { engine, remote: false, sourceId: id } as never,
        { slug, source_id: id, expected_revision: revMatch![1]! } as never,
      ) as { status?: string; deleted?: boolean };
      expect(delRes.status).toBe('soft_deleted');
      expect(await engine.getPage(slug, { sourceId: id })).toBeNull();

      // Re-syncing after manual deletion stays quiet.
      const { value: afterDel, stderr: afterDelStderr } = await captureStderr(() => sync(BASE + 7_200_000, { full: true }));
      expect(afterDel.deleted).toBe(0);
      expect(afterDel.slackKeptUnverified).toBeUndefined();
      expect(afterDelStderr).toBe('');
    });

    test('aged-out Slack Connect, long pause, held day, and private channel days are never auto-deleted', async () => {
      // 1. Slack Connect / custom retention aging out 2 days
      const fakeConnect: FakeSlack = {
        teamId: 'T013208D', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CCONNECT01', name: 'partner-connect', isPrivate: false,
          messages: [
            { ts: slackTs(at(4, 10)), user: 'UALICE', text: 'Connect day 4' },
            { ts: slackTs(at(3, 10)), user: 'UALICE', text: 'Connect day 3' },
            { ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Connect day 1' },
          ],
        }],
      };
      const connectSrc = await makeSource(fakeConnect, { lookbackDays: 7, historyDays: 7 });
      await connectSrc.sync(BASE);
      fakeConnect.channels[0]!.messages.splice(0, 2);
      const connectRes = await connectSrc.sync(BASE + 3_600_000);
      expect(connectRes.deleted).toBe(0);
      expect(connectRes.slackKeptUnverified?.map(k => k.slug)).toEqual([
        daySlug('CCONNECT01', 4),
        daySlug('CCONNECT01', 3),
      ]);
      expect(await engine.getPage(daySlug('CCONNECT01', 4), { sourceId: connectSrc.id })).not.toBeNull();
      expect(await engine.getPage(daySlug('CCONNECT01', 3), { sourceId: connectSrc.id })).not.toBeNull();

      // 2. Held day outside lookback window that later returns empty
      const fakeHeld: FakeSlack = {
        teamId: 'T013208E', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CHELD00001', name: 'held-day', isPrivate: false,
          messages: [
            { ts: slackTs(at(2, 10)), user: 'UALICE', text: 'Parent', reply_count: 1, replies: [{ ts: slackTs(at(2, 11)), user: 'UALICE', text: 'Reply' }] },
          ],
        }],
      };
      const heldSrc = await makeSource(fakeHeld, { lookbackDays: 5, historyDays: 5 });
      await heldSrc.sync(BASE);
      const heldSlug = daySlug('CHELD00001', 2);
      fakeHeld.channels[0]!.messages[0]!.replies!.push({ ts: slackTs(at(2, 12)), user: 'UALICE', text: 'Second reply' });
      await heldSrc.sync(BASE + 3_600_000, { failOnce: true });
      await heldSrc.sync(BASE + 7_200_000, { failOnce: true });
      await heldSrc.sync(BASE + 10_800_000, { failOnce: true });
      // Age the day out and advance past lookback so it is checked via dueHeldKeys.
      fakeHeld.channels[0]!.messages.length = 0;
      const heldRes = await heldSrc.sync(BASE + 10 * DAY);
      expect(heldRes.deleted).toBe(0);
      expect(await engine.getPage(heldSlug, { sourceId: heldSrc.id })).not.toBeNull();
      expect(heldRes.slackKeptUnverified?.map(k => k.slug)).toEqual([heldSlug]);

      // 3. Private channel day emptied upstream stays private and untouched
      const fakePriv: FakeSlack = {
        teamId: 'T013208F', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CPRIV00001', name: 'exec-priv', isPrivate: true,
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Private channel note' }],
        }],
      };
      const privSrc = await makeSource(fakePriv, { lookbackDays: 7, historyDays: 7 });
      await privSrc.sync(BASE);
      const privSlug = daySlug('CPRIV00001', 1);
      fakePriv.channels[0]!.messages.length = 0;
      const privRes = await privSrc.sync(BASE + 3_600_000);
      expect(privRes.deleted).toBe(0);
      const privPage = await engine.getPage(privSlug, { sourceId: privSrc.id });
      expect(privPage).not.toBeNull();
      expect((privPage!.frontmatter as Record<string, unknown>)?.visibility).toBe('private');
      expect(privRes.slackKeptUnverified?.map(k => k.slug)).toEqual([privSlug]);
    });

    test('segmented Slack day page over 1 MiB is kept untouched on both unmanaged and managed brains', async () => {
      const bigChunk = 'x'.repeat(125_000);
      const makeMessages = () => Array.from({ length: 10 }, (_, i) => ({
        ts: slackTs(at(1, 10) + i * 60_000),
        user: 'UALICE',
        text: `Segment ${i}: ${bigChunk}`,
      }));
      for (const managed of [false, true]) {
        const chId = managed ? 'CSEG000002' : 'CSEG000001';
        const fake: FakeSlack = {
          teamId: managed ? 'T013208H' : 'T013208G', calls: [],
          users: { UALICE: { name: 'Alice Example' } },
          channels: [{ id: chId, name: managed ? 'seg-managed' : 'seg-unmanaged', isPrivate: false, messages: makeMessages() }],
        };
        const { id, sync } = await makeSource(fake, { lookbackDays: 7, historyDays: 7, managed });
        await sync(BASE);
        if (managed) await settleConnectorWrites(engine);

        const slug = daySlug(chId, 1);
        const snapBefore = await engine.readPageSnapshot(slug, { sourceId: id });
        expect(snapBefore).not.toBeNull();

        fake.channels[0]!.messages.length = 0;
        const res = await sync(BASE + 3_600_000);
        if (managed) await settleConnectorWrites(engine);
        expect(res.deleted).toBe(0);
        expect(res.modified).toBe(0);
        expect(res.slackKeptUnverified?.[0]?.command).toBe(
          `gbrain delete ${slug} --source ${id} --expected-revision ${snapBefore!.revision}`,
        );
        const snapAfter = await engine.readPageSnapshot(slug, { sourceId: id });
        expect(snapAfter!.revision).toBe(snapBefore!.revision);
      }
    });

    test('Git-recorded unmanaged and managed sources keep both DB row and Git file untouched', async () => {
      // 1. Unmanaged Git-recorded source
      const dirU = join(home, 'git-unmanaged');
      const gitU = initGitDir(dirU);
      const fakeU: FakeSlack = {
        teamId: 'T013208I', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CGIT000001', name: 'git-u', isPrivate: false,
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Unmanaged git message' }],
        }],
      };
      const u = await makeSource(fakeU, { lookbackDays: 7, historyDays: 7, dir: dirU, managed: false });
      await u.sync(BASE);
      const relU = slackPagePath('CGIT000001', dayOf(1));
      const slugU = slugifyPath(relU);
      expect(existsSync(join(dirU, relU))).toBe(true);
      expect(gitU('ls-files', '--', relU).trim()).toBe(relU);

      fakeU.channels[0]!.messages.length = 0;
      const uRes = await u.sync(BASE + 3_600_000);
      expect(uRes.deleted).toBe(0);
      expect(uRes.modified).toBe(0);
      expect(existsSync(join(dirU, relU))).toBe(true);
      expect(gitU('ls-files', '--', relU).trim()).toBe(relU);
      const uPage = await engine.getPage(slugU, { sourceId: u.id });
      expect(uPage).not.toBeNull();
      expect((uPage!.frontmatter as Record<string, unknown>)?.visibility).toBeUndefined();
      expect(uRes.slackKeptUnverified?.map(k => k.slug)).toEqual([slugU]);

      // 2. Managed Git-recorded source
      const managedDir = join(home, 'git-managed');
      mkdirSync(managedDir, { recursive: true });
      writeFileSync(join(managedDir, '.gitkeep'), '');
      durableGitRepo(managedDir, ['.gitkeep']);
      const fakeM: FakeSlack = {
        teamId: 'T013208J', calls: [],
        users: { UALICE: { name: 'Alice Example' } },
        channels: [{
          id: 'CMANAGED01', name: 'git-m', isPrivate: false,
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE', text: 'Managed git message' }],
        }],
      };
      const m = await makeSource(fakeM, { lookbackDays: 7, historyDays: 7, dir: managedDir, managed: true });
      await claimWorktree(engine, m.id, managedDir);
      await m.sync(BASE);
      await settleConnectorWrites(engine);
      await settleManagedGitEffects(engine);
      const relM = slackPagePath('CMANAGED01', dayOf(1));
      const slugM = slugifyPath(relM);
      expect(existsSync(join(managedDir, relM))).toBe(true);

      fakeM.channels[0]!.messages.length = 0;
      const mRes = await m.sync(BASE + 3_600_000);
      await settleConnectorWrites(engine);
      await settleManagedGitEffects(engine);
      expect(mRes.deleted).toBe(0);
      expect(mRes.modified).toBe(0);
      expect(existsSync(join(managedDir, relM))).toBe(true);
      const mPage = await engine.getPage(slugM, { sourceId: m.id });
      expect(mPage).not.toBeNull();
      expect((mPage!.frontmatter as Record<string, unknown>)?.visibility).toBeUndefined();
      expect(mRes.slackKeptUnverified?.map(k => k.slug)).toEqual([slugM]);
    });
  });
}

for (const backend of testBackends()) registerSuite(backend);
