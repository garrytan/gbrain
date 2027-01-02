/**
 * A connector never deletes a page's file that holds the only copy of what a person wrote, in its text or as a comment
 * in its header: when the page turns private and when its item is deleted. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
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
import { TYPED_LATE, typedDuring } from './helpers/typed-late.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const OWNER = 'owner@example.invalid';
const TEXT = 'The zebracorn launch moves to spring.';
const NOTE = '\n## My notes\n\nAlice Example needs the budget before Friday.\n';
const COMMENT = '# Alice Example needs the budget before Friday.';

interface Provider {
  config: Record<string, unknown>;
  dirKey?: string;
  /** Makes the item private; returns the source settings that change when the settings do it. */
  turnPrivate: () => Record<string, unknown>;
  /** The item is deleted at the provider. */
  gone?: () => void;
  sync: (engine: BrainEngine, id: string, config: Record<string, unknown>, dir: string, at: number) => Promise<unknown>;
}

function slack(): Provider {
  const fake: FakeSlack = { teamId: 'T00000001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [],
    channels: [{ id: 'CGENERAL01', name: 'general', messages: [{ ts: slackTs(NOW - 2 * DAY), user: 'UALICE0001', text: TEXT }], olderAt: NOW - 40 * DAY }] };
  const channel = fake.channels[0]!;
  return { config: { kind: 'slack', s_channels: [channel.id], s_record: 'git' }, dirKey: 's_dir',
    turnPrivate: () => { channel.isPrivate = true; return {}; },
    gone: () => { channel.messages.length = 0; },
    sync: (engine, id, config, _dir, at) => runSlackSync(engine, id, parseSlackSourceConfig(config, ''), options, { now: () => at,
      api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now: () => at }) }) };
}

function meetings(): Provider {
  const m = { id: 'm-one', title: 'Alpha Planning', at: NOW - 20 * HOUR };
  const fetchImpl = async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-one', email: OWNER, name: 'Owner Example' } } });
    if (query.includes('GbrainTranscripts')) return json({ data: { transcripts: Number(variables.skip ?? 0) > 0 ? [] : [{ id: m.id, title: m.title, date: m.at }] } });
    return json({ data: { transcript: { id: m.id, title: m.title, date: m.at, duration: 30, organizer_email: OWNER, participants: [OWNER], meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
      summary: { overview: TEXT, action_items: [], keywords: [] } } } });
  };
  return { config: { kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_token_env: 'CONNECTOR_TEST_TOKEN' }, dirKey: 'm_dir', turnPrivate: () => ({ m_visibility: 'private' }),
    sync: (engine, id, config, _dir, at) => runMeetingsSync(engine, id, parseMeetingsSourceConfig(config, ''), { ...options, full: true }, { now: () => at,
      provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }) }) };
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function annotate(file: string): void {
  writeFileSync(file, readFileSync(file, 'utf8').replace('---\n', `---\n${COMMENT}\n`));
}

function registerSuite(backend: TestBackend) {
  describe(`connector files keep what a person wrote [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let n = 0;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-connector-notes-${backend}-`));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePg = pg.close;
      } else {
        engine = await connectTemplateBrain(join(home, 'database'));
      }
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    async function start(provider: Provider, managed: boolean) {
      const id = `notes-${++n}`;
      const dir = join(home, id);
      mkdirSync(dir);
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.name', 'Test Example');
      git(dir, 'config', 'user.email', 'test@example.invalid');
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
      const config: Record<string, unknown> = { ...provider.config, ...(provider.dirKey ? { [provider.dirKey]: dir } : {}), federated: false };
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
      if (managed) {
        await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, id, dir));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      const heard = async (work: () => Promise<unknown>): Promise<string> => {
        const write = process.stderr.write.bind(process.stderr);
        const error = console.error;
        let said = '';
        process.stderr.write = ((text: string | Uint8Array) => { said += typeof text === 'string' ? text : Buffer.from(text).toString(); return true; }) as typeof process.stderr.write;
        console.error = (...args: unknown[]) => { said += `${args.join(' ')}\n`; };
        try { await withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, work); } finally { process.stderr.write = write; console.error = error; }
        return said;
      };
      const sync = (at: number) => heard(async () => {
        await provider.sync(engine, id, config, dir, at);
        if (managed) await settleConnectorWrites(engine, id);
      });
      await sync(NOW);
      const page = async () => (await engine.executeRaw<{ slug: string; source_path: string; visibility: string | null; compiled_truth: string }>(
        `SELECT slug, source_path, frontmatter->>'visibility' AS visibility, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%zebracorn%'`, [id]))[0]!;
      const { slug, source_path } = await page();
      const turnPrivate = async () => {
        Object.assign(config, provider.turnPrivate());
        await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [id, JSON.stringify(config)]);
      };
      const has = async (word: string) => (await engine.executeRaw(`SELECT 1 FROM pages p LEFT JOIN page_versions v ON v.page_id=p.id
        WHERE p.source_id=$1 AND (p.compiled_truth LIKE $2 OR v.compiled_truth LIKE $2)`, [id, `%${word}%`])).length > 0;
      return { id, dir, slug, path: source_path, file: join(dir, source_path), heard, sync, page, turnPrivate, has };
    }

    const EDITS = {
      'notes in the body': (file: string) => appendFileSync(file, NOTE),
      'a comment in the header': annotate,
    };

    for (const [name, make, old] of [['slack', slack, false], ['slack', slack, true], ['meetings', meetings, false]] as const) {
      const item = `${name}, managed writes off, ${old ? 'an item the sync no longer reads' : 'a recent item'}`;
      const begin = async () => {
        const s = await start(make(), false);
        if (old) { await s.sync(NOW + 60 * DAY); await s.sync(NOW + 120 * DAY); }
        return { ...s, at: NOW + (old ? 120 * DAY : 0) + HOUR };
      };

      for (const [how, edit] of Object.entries(EDITS)) {
        test(`${item}: ${how} of its file stay when it turns private`, async () => {
          const s = await begin();
          edit(s.file);
          const edited = readFileSync(s.file, 'utf8');
          const head = git(s.dir, 'rev-parse', 'HEAD');
          await s.turnPrivate();
          const said = await s.sync(s.at);
          expect(existsSync(s.file) && readFileSync(s.file, 'utf8')).toBe(edited);
          expect(said).toContain(`its file ${s.path} has text that is neither in the brain nor in Git`);
          expect((await s.page()).visibility).toBe('private');
          expect(git(s.dir, 'rev-parse', 'HEAD')).toBe(head);
          await s.sync(s.at + HOUR);
          expect(readFileSync(s.file, 'utf8')).toBe(edited);
          expect((await s.page()).visibility).toBe('private');
        }, 180_000);
      }

      for (const kept of ['as gbrain wrote it', 'with notes in Git history', 'with notes the brain has'] as const) {
        test(`${item}: its file ${kept} leaves the checkout when it turns private`, async () => {
          const s = await begin();
          if (kept !== 'as gbrain wrote it') appendFileSync(s.file, NOTE);
          if (kept === 'with notes in Git history') git(s.dir, 'commit', '-q', '-a', '-m', 'My notes');
          if (kept === 'with notes the brain has') await s.heard(() => importFromContent(engine, s.slug, readFileSync(s.file, 'utf8'), { sourceId: s.id, sourcePath: s.path, noEmbed: true }));
          await s.turnPrivate();
          await s.sync(s.at);
          expect(existsSync(s.file)).toBe(false);
          expect(git(s.dir, 'ls-files').split('\n')).not.toContain(s.path);
          expect((await s.page()).visibility).toBe('private');
          if (kept === 'with notes in Git history') expect(git(s.dir, 'log', '-p', '--', s.path)).toContain('budget before Friday');
          if (kept === 'with notes the brain has') expect(await s.has('budget before Friday')).toBe(true);
        }, 180_000);
      }
    }

    for (const [how, edit] of Object.entries(EDITS)) {
      test(`slack, managed writes off: ${how} of a day's file stay when the day is gone at Slack`, async () => {
        const provider = slack();
        const s = await start(provider, false);
        edit(s.file);
        const edited = readFileSync(s.file, 'utf8');
        provider.gone!();
        const said = await s.sync(NOW + HOUR);
        expect(existsSync(s.file) && readFileSync(s.file, 'utf8')).toBe(edited);
        expect(said).toContain(`its file ${s.path} has text that is neither in the brain nor in Git`);
        expect(await s.page()).toBeUndefined();
        await s.sync(NOW + 2 * HOUR);
        expect(readFileSync(s.file, 'utf8')).toBe(edited);
      }, 180_000);
    }

    test("slack, managed writes off: notes in a day's file that only the brain has too stay in the file when the day is gone at Slack", async () => {
      const provider = slack();
      const s = await start(provider, false);
      appendFileSync(s.file, NOTE);
      const edited = readFileSync(s.file, 'utf8');
      await s.heard(() => importFromContent(engine, s.slug, edited, { sourceId: s.id, sourcePath: s.path, noEmbed: true }));
      provider.gone!();
      const said = await s.sync(NOW + HOUR);
      expect(existsSync(s.file) && readFileSync(s.file, 'utf8')).toBe(edited);
      expect(said).toContain(`its file ${s.path} has text that is neither in the brain nor in Git`);
      expect(await s.page()).toBeUndefined();
    }, 180_000);

    test("slack, managed writes off: what somebody types into a day's file while the sync deletes it stays", async () => {
      const provider = slack();
      const s = await start(provider, false), before = readFileSync(s.file, 'utf8');
      provider.gone!();
      expect(await withEnv({ GBRAIN_HOME: home }, () => typedDuring(s.file, () => s.sync(NOW + HOUR), () => expect(existsSync(s.file)).toBe(false)))).toBe(before + TYPED_LATE);
    }, 180_000);

    test('slack, managed writes off: the file of a day that is gone at Slack leaves the checkout', async () => {
      const provider = slack();
      const s = await start(provider, false);
      provider.gone!();
      await s.sync(NOW + HOUR);
      expect(existsSync(s.file)).toBe(false);
      expect(git(s.dir, 'ls-files').split('\n')).not.toContain(s.path);
      expect(await s.page()).toBeUndefined();
    }, 180_000);
  });
}

for (const backend of testBackends()) registerSuite(backend);
