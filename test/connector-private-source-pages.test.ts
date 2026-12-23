/**
 * When a connector's channel, meeting, event or mail becomes private, its pages are private in the brain in that same
 * sync, for every read of a caller other than the owner, whatever state the page's file is in. A later sync or an import
 * of the earlier file leaves them private. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectorHeldItemsCheck } from '../src/commands/doctor/checks/connector-holds.ts';
import { runExport } from '../src/commands/export.ts';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { PRIVATE_PENDING_KEY, WITHHELD_KEY } from '../src/core/connectors/private-pending.ts';
import { hidePagesOfPrivateSource } from '../src/core/connectors/source-private.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { syncLockId } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseFactsFence, upsertFactRow } from '../src/core/facts-fence.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { acquireWorktree, claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { runReconcileApply, runReconcilePreview } from '../src/core/persistence/reconcile.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { disposePersistenceConsumer, waitForWrites } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options, settleConnectorWrites, withGoogleAccount, withPausedOwnerBudget } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const OWNER = 'owner@example.invalid';
const SECRET = 'The zebracorn launch moves to spring.';
const WORD = 'zebracorn';
const NOTE = '\n## My notes\n\nAlice Example needs the budget before Friday.\n';
const MINE = 'budget before Friday';

interface Provider {
  config: Record<string, unknown>;
  dirKey?: string;
  /** What the source's own settings change to when that is what makes it private. */
  privateConfig?: Record<string, unknown>;
  turnPrivate: () => void;
  turnPublic?: () => void;
  say?: (text: string) => void;
  /** Another item with this text arrives. */
  other?: (text: string) => void;
  /** The item is no longer among those a sync reads. */
  drop?: () => void;
  /** The item gets another title and day, or lies in the past. */
  move?: () => void;
  past?: () => void;
  /** The next answer from the provider waits for this. */
  pause?: (wait: () => Promise<void>) => void;
  sync: (engine: BrainEngine, id: string, config: Record<string, unknown>, dir: string | null, at: number) => Promise<unknown>;
}

function slack(text = SECRET, second?: string): Provider & { second: { isPrivate?: boolean } } {
  const fake: FakeSlack = { teamId: 'T00000001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [],
    channels: [{ id: 'CGENERAL01', name: 'general', messages: [{ ts: slackTs(NOW - 2 * DAY), user: 'UALICE0001', text }] },
      ...(second ? [{ id: 'CSECOND001', name: 'second', messages: [{ ts: slackTs(NOW - 2 * DAY), user: 'UALICE0001', text: second }] }] : [])] };
  let wait: (() => Promise<void>) | null = null;
  const respond = slackFetch(fake);
  const fetchImpl = async (...args: Parameters<typeof respond>) => {
    const answer = await respond(...args);
    if (wait && String(args[0]).includes('conversations.history')) { const held = wait; wait = null; await held(); }
    return answer;
  };
  return { config: { kind: 'slack', s_channels: fake.channels.map(channel => channel.id), s_record: 'git' }, dirKey: 's_dir', second: fake.channels[1]!,
    turnPrivate: () => { fake.channels[0]!.isPrivate = true; }, pause: work => { wait = work; }, turnPublic: () => { fake.channels[0]!.isPrivate = false; },
    say: more => { fake.channels[0]!.messages.push({ ts: slackTs(NOW - 2 * DAY, 2), user: 'UALICE0001', text: more }); }, drop: () => { fake.channels[0]!.messages = []; },
    other: more => { fake.channels[0]!.messages.push({ ts: slackTs(NOW - DAY), user: 'UALICE0001', text: more }); },
    sync: (engine, id, config, _dir, at) => runSlackSync(engine, id, parseSlackSourceConfig(config, ''), options, { now: () => at,
      api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }) }) };
}

function meetings(): Provider & { fetch: (url: string, init: RequestInit) => Promise<Response> } {
  let list = [{ id: 'm-one', title: 'Alpha Planning', at: NOW - 20 * HOUR }];
  const fetchImpl = async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-one', email: OWNER, name: 'Owner Example' } } });
    if (query.includes('GbrainTranscripts')) return json({ data: { transcripts: Number(variables.skip ?? 0) > 0 ? [] : list.map(m => ({ id: m.id, title: m.title, date: m.at })) } });
    const m = list.find(x => x.id === variables.id);
    return json({ data: { transcript: m ? { id: m.id, title: m.title, date: m.at, duration: 30, organizer_email: OWNER, participants: [OWNER], meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }],
      summary: { overview: SECRET, action_items: [], keywords: [] } } : null } });
  };
  const config: Record<string, unknown> = { kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_token_env: 'CONNECTOR_TEST_TOKEN' };
  return { config, fetch: fetchImpl, dirKey: 'm_dir', privateConfig: { m_visibility: 'private' }, turnPrivate: () => {}, drop: () => { list = []; },
    say: title => { list.push({ id: 'm-two', title, at: NOW + 121 * DAY - 20 * HOUR }); },
    sync: (engine, id, cfg, _dir, at) => runMeetingsSync(engine, id, parseMeetingsSourceConfig(cfg, ''), options, { now: () => at,
      provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }) }) };
}

function calendar(): Provider {
  const event: Record<string, any> = { id: 'evt00000000000001', etag: 'one', status: 'confirmed', summary: 'Alpha review', description: SECRET, organizer: { email: OWNER },
    start: { dateTime: new Date(NOW + DAY).toISOString() }, end: { dateTime: new Date(NOW + DAY + HOUR).toISOString() } };
  const more: Array<Record<string, any>> = [];
  const fetchImpl = async (url: string) => {
    if (!new URL(url).pathname.endsWith('/events')) throw new Error(`Unexpected route ${url}`);
    return json({ items: [event, ...more], nextSyncToken: 'next' });
  };
  return { config: { kind: 'google', g_account: OWNER, g_services: 'calendar', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' },
    turnPrivate: () => { Object.assign(event, { visibility: 'private', etag: 'two' }); }, turnPublic: () => { Object.assign(event, { visibility: 'default', etag: 'four' }); }, say: text => { Object.assign(event, { description: `${SECRET} ${text}`, etag: 'three' }); },
    move: () => { Object.assign(event, { summary: 'Gamma review', start: { dateTime: new Date(NOW + 2 * DAY).toISOString() }, end: { dateTime: new Date(NOW + 2 * DAY + HOUR).toISOString() } }); },
    past: () => { Object.assign(event, { start: { dateTime: new Date(NOW - 4000 * DAY).toISOString() }, end: { dateTime: new Date(NOW - 4000 * DAY + HOUR).toISOString() } }); },
    other: text => { more.push({ ...event, id: 'evt00000000000002', etag: 'one', summary: 'Beta review', description: text }); },
    sync: (engine, id, config, dir) => runGoogleSync(engine, id, parseGoogleSourceConfig(config, dir!), options, withGoogleAccount(fetchImpl as never, OWNER)) };
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function stderrOf(work: () => Promise<unknown>): Promise<string> {
  const write = process.stderr.write.bind(process.stderr);
  let said = '';
  process.stderr.write = ((text: string | Uint8Array) => { said += typeof text === 'string' ? text : Buffer.from(text).toString(); return true; }) as typeof process.stderr.write;
  try { await work(); } finally { process.stderr.write = write; }
  return said;
}

function registerSuite(backend: TestBackend) {
  describe(`pages of a source that turned private [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let n = 0;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-private-source-${backend}-`));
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

    async function start(provider: Provider, managed: boolean, opts: { strict?: boolean; database?: boolean } = {}) {
      const id = `private-${++n}`;
      const dir = opts.database ? null : join(home, id);
      if (dir) {
        mkdirSync(dir);
        git(dir, 'init', '-q', '-b', 'main');
        git(dir, 'config', 'user.name', 'Test Example');
        git(dir, 'config', 'user.email', 'test@example.invalid');
        git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
      }
      const config: Record<string, unknown> = { ...provider.config, ...(provider.dirKey && dir ? { [provider.dirKey]: dir } : {}), ...(dir ? {} : { s_record: 'database' }), ...(opts.strict ? { canonical: 'git' } : {}), federated: false };
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
      if (managed) {
        if (dir) await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, id, dir));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
        const write = process.stderr.write.bind(process.stderr);
        const error = console.error;
        process.stderr.write = (() => true) as typeof process.stderr.write;
        console.error = () => {};
        try { return await withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, work); }
        finally { process.stderr.write = write; console.error = error; }
      };
      const syncOnly = (at: number) => quietly(() => provider.sync(engine, id, config, dir, at).catch((error: unknown) => ({ status: 'threw', error })) as Promise<{ status: string; error?: unknown }>);
      const syncNoisy = (at: number) => withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, () => provider.sync(engine, id, config, dir, at).catch((error: unknown) => ({ status: 'threw', error })) as Promise<{ status: string; error?: unknown }>);
      const sync = (at: number) => quietly(async () => {
        const result = await syncOnly(at);
        if (managed) await settleConnectorWrites(engine, id);
        return result;
      });
      expect(['synced', 'first_sync']).toContain((await sync(NOW)).status);
      const page = async () => (await engine.executeRaw<{ slug: string; source_path: string; frontmatter: Record<string, unknown>; compiled_truth: string }>(
        `SELECT slug, source_path, frontmatter, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${WORD}%'`, [id]))[0]!;
      const { slug, source_path } = await page();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`INSERT INTO facts(fact, source, source_id, source_session, entity_slug, visibility) VALUES ($1,'sync:import',$2,$3,'acme-example','world')`,
        [`Acme Example said: ${SECRET}`, id, connectorFactsSession(id, slug)]);
      await engine.executeRaw("INSERT INTO pages(source_id,slug,type,title,compiled_truth) VALUES ($1,'people/alice-example','person','Alice Example','A person.')", [id]);
      await engine.executeRaw(`INSERT INTO links(from_page_id,to_page_id,link_type,context) SELECT f.id,t.id,'mentions','' FROM pages f, pages t
        WHERE f.source_id=$1 AND t.source_id=$1 AND f.slug=$2 AND t.slug='people/alice-example'`, [id, slug]);
      if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const configure = async (values: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(values)) if (value === undefined) delete config[key]; else config[key] = value;
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [id, JSON.stringify(config)]);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      };
      const turnPrivate = async () => {
        provider.turnPrivate();
        if (provider.privateConfig) await configure(provider.privateConfig);
      };
      const turnPublic = async () => {
        provider.turnPublic?.();
        if (provider.privateConfig) await configure(Object.fromEntries(Object.keys(provider.privateConfig).map(key => [key, undefined])));
      };
      const call = async (name: string, params: Record<string, unknown>, remote: boolean) => {
        const auth = { token: 't', clientId: 'old-audience', scopes: ['read'], sourceId: id, allowedSources: [id] };
        const result = await dispatchToolCall(engine, name, params, remote
          ? { remote: true, transport: 'stdio', sourceId: id, auth, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {} } }
          : { remote: false, sourceId: id, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {} } });
        return result.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      };
      const reads: Array<[string, Record<string, unknown>, string]> = [
        ['get_page', { slug }, WORD], ['search', { query: WORD, match: 'keyword' }, slug], ['query', { query: `When is the ${WORD} launch?`, expand: false }, slug],
        ['list_pages', { limit: 50 }, slug], ['get_chunks', { slug }, WORD], ['resolve_slugs', { partial: slug }, slug],
        ['get_backlinks', { slug: 'people/alice-example' }, slug], ['recall', { query: WORD }, WORD], ['recall', { entity: 'acme-example' }, WORD],
      ];
      const shownTo = async (remote: boolean) => {
        const shown: string[] = [];
        for (const [name, params, text] of reads) if ((await call(name, params, remote)).includes(text)) shown.push(`${name} ${Object.keys(params)[0]}`);
        return shown;
      };
      return { id, dir, slug, config, sync, syncOnly, syncNoisy, turnPrivate, turnPublic, page, call, shownTo, quietly, file: dir ? join(dir, source_path) : null };
    }

    const before = async (s: Awaited<ReturnType<typeof start>>) => {
      const shown = await s.shownTo(true);
      expect(shown).toContain('get_page slug');
      expect(shown).toContain('search query');
      expect(shown).toContain('list_pages limit');
      expect(shown).toContain('recall entity');
      expect(shown).toContain('get_backlinks slug');
    };

    for (const [name, make] of Object.entries({ slack, meetings, calendar })) {
      for (const strict of [false, true]) {
        test(`${name}, managed writes on${strict ? ', canonical in Git' : ''}: with an edited file the page is private at once; the file stays, and the page is finished once it is settled`, async () => {
          const provider = make();
          const s = await start(provider, true, { strict });
          await before(s);
          const original = readFileSync(s.file!, 'utf8');
          const head = git(s.dir!, 'rev-parse', 'HEAD');
          appendFileSync(s.file!, NOTE);
          await s.turnPrivate();
          for (let run = 1; run <= 3; run++) {
            await s.sync(NOW + run * HOUR);
            expect(await s.shownTo(true)).toEqual([]);
            expect((await s.page()).frontmatter).toMatchObject({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
            expect(readFileSync(s.file!, 'utf8')).toBe(original + NOTE);
            expect(git(s.dir!, 'rev-parse', 'HEAD')).toBe(head);
          }
          expect(await s.shownTo(false)).toContain('search query');
          writeFileSync(s.file!, original);
          await s.sync(NOW + 3 * DAY);
          expect(await s.shownTo(true)).toEqual([]);
          const { frontmatter } = await s.page();
          expect(frontmatter.visibility).toBe('private');
          expect(PRIVATE_PENDING_KEY in frontmatter).toBe(false);
          if (strict) expect(existsSync(s.file!)).toBe(false);
          else expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
        }, 180_000);
      }

      test(`${name}, managed writes on: an untouched page turns private in one sync, as before`, async () => {
        const provider = make();
        const s = await start(provider, true);
        await s.turnPrivate();
        expect(['synced', 'first_sync']).toContain((await s.sync(NOW + HOUR)).status);
        const { frontmatter } = await s.page();
        expect(frontmatter.visibility).toBe('private');
        expect(PRIVATE_PENDING_KEY in frontmatter).toBe(false);
        expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
        expect(readFileSync(s.file!, 'utf8')).not.toContain(PRIVATE_PENDING_KEY);
        expect(await s.shownTo(true)).toEqual([]);
        expect((await s.sync(NOW + 2 * HOUR)).status).toBe('up_to_date');
      }, 180_000);
    }

    for (const [name, make] of Object.entries({ slack, meetings })) {
      test(`${name}, managed writes off: with a failed commit the page is private at once, and an import of the old file leaves it private`, async () => {
        const provider = make();
        const s = await start(provider, false);
        await before(s);
        const original = readFileSync(s.file!, 'utf8');
        const hook = join(s.dir!, '.git/hooks/pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        expect(await s.shownTo(true)).toEqual([]);
        expect((await s.page()).frontmatter).toMatchObject({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
        writeFileSync(s.file!, original);
        await s.quietly(() => runImport(engine, [s.dir!, '--source-id', s.id, '--no-embed']) as never);
        await s.quietly(() => importFromContent(engine, s.slug, `${original}\nAnother line.\n`, { noEmbed: true, sourceId: s.id, sourcePath: `${s.slug}.md` }));
        expect((await s.page()).compiled_truth).toContain('Another line.');
        expect(await s.shownTo(true)).toEqual([]);
        rmSync(hook);
        await s.sync(NOW + 3 * DAY);
        expect(await s.shownTo(true)).toEqual([]);
        expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
        expect(existsSync(s.file!)).toBe(false);
      }, 180_000);

      for (const managed of [true, false]) {
        test(`${name}, managed writes ${managed ? 'on' : 'off'}: an item the sync no longer reads turns private too, and its file is settled`, async () => {
          const provider = make();
          const s = await start(provider, managed);
          await s.sync(NOW + 60 * DAY);
          await s.sync(NOW + 120 * DAY);
          await before(s);
          await s.turnPrivate();
          provider.drop!();
          await s.sync(NOW + 121 * DAY);
          expect(await s.shownTo(true)).toEqual([]);
          expect((await s.page()).frontmatter.visibility).toBe('private');
          expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
          if (managed) expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
          else expect(existsSync(s.file!)).toBe(false);
        }, 180_000);
      }
    }

    /** The syncs after the owner is free again: the page never opens, is finished, and nothing is left to do. */
    const finish = async (s: Awaited<ReturnType<typeof start>>) => {
      const statuses: string[] = [];
      for (let run = 3; run <= 6; run++) {
        statuses.push((await s.syncOnly(NOW + run * DAY)).status);
        const rows = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE source_id=$1', [s.id]);
        await waitForWrites(engine, rows, { engine: engine.kind }, 30_000);
        expect(await s.shownTo(true)).toEqual([]);
      }
      expect(statuses.at(-1)).toBe('up_to_date');
      expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
      expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
    };

    test('managed writes on: with a busy owner the page is private at once', async () => {
      const provider = slack();
      const s = await start(provider, true);
      const binding = (await s.quietly(() => getWorktreeBinding(engine, s.id)))!;
      const lock = (await s.quietly(() => acquireWorktree(binding, 5_000, undefined, engine)))!;
      await s.turnPrivate();
      try {
        await withPausedOwnerBudget(() => s.syncOnly(NOW + HOUR));
        expect(await s.shownTo(true)).toEqual([]);
      } finally { await lock.release(); }
      await finish(s);
    }, 180_000);

    test('managed writes on: a change still waiting for a busy owner when the channel turns private is not published after it', async () => {
      const provider = slack();
      const s = await start(provider, true);
      const binding = (await s.quietly(() => getWorktreeBinding(engine, s.id)))!;
      const lock = (await s.quietly(() => acquireWorktree(binding, 5_000, undefined, engine)))!;
      try {
        provider.say!('A second line for everyone.');
        await withPausedOwnerBudget(() => s.syncOnly(NOW + HOUR));
        await s.turnPrivate();
        await withPausedOwnerBudget(() => s.syncOnly(NOW + 2 * HOUR));
        expect(await s.shownTo(true)).toEqual([]);
      } finally { await lock.release(); }
      await finish(s);
      expect((await s.page()).compiled_truth).toContain('A second line for everyone.');
    }, 180_000);

    test('managed writes on: reconcile keeps the page private while the person settles the file', async () => {
      const provider = slack();
      const s = await start(provider, true);
      appendFileSync(s.file!, NOTE);
      await s.turnPrivate();
      await s.sync(NOW + HOUR);
      const preview = JSON.stringify(await s.quietly(async () => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), () => runReconcilePreview(engine, { source_id: s.id, slug: s.slug }))));
      expect(preview).toContain(MINE);
      expect(await s.shownTo(true)).toEqual([]);
    }, 180_000);

    const COMMENT = `# Alice Example needs the ${MINE}.`;
    const annotate = (file: string) => { const original = readFileSync(file, 'utf8'); writeFileSync(file, original.replace('---\n', `---\n${COMMENT}\n`)); return original; };
    const stored = async (s: Awaited<ReturnType<typeof start>>) => JSON.stringify(await engine.executeRaw(
      'SELECT p.compiled_truth, p.frontmatter, v.compiled_truth AS body, v.frontmatter AS head FROM pages p LEFT JOIN page_versions v ON v.page_id=p.id WHERE p.source_id=$1 AND p.slug=$2', [s.id, s.slug]));

    for (const [name, make] of Object.entries({ slack, calendar })) {
      for (const managed of name === 'slack' ? [true] : [true, false]) {
        test(`${name}, managed writes ${managed ? 'on' : 'off'}: a comment in the header of the page's file is an edit, so the file waits until it is taken out`, async () => {
          const provider = make();
          const s = await start(provider, managed);
          const original = annotate(s.file!);
          const annotated = readFileSync(s.file!, 'utf8');
          const head = git(s.dir!, 'rev-parse', 'HEAD');
          provider.say!('The quokkaberry budget is final.');
          provider.other!('The marmaladefox review is on.');
          for (let run = 1; run <= 2; run++) {
            const said = await stderrOf(async () => { const { status } = await s.syncNoisy(NOW + run * HOUR); expect(status).not.toBe('threw'); if (managed) await settleConnectorWrites(engine, s.id); });
            expect(said).toContain('has a comment in its header');
            expect((await engine.executeRaw("SELECT 1 FROM pages WHERE source_id=$1 AND compiled_truth LIKE '%marmaladefox%'", [s.id])).length).toBe(1);
            expect(readFileSync(s.file!, 'utf8')).toBe(annotated);
            expect(git(s.dir!, 'rev-parse', 'HEAD')).toBe(head);
            expect(await stored(s)).not.toContain('quokkaberry');
          }
          writeFileSync(s.file!, original);
          await s.sync(NOW + 3 * DAY);
          expect(readFileSync(s.file!, 'utf8')).toContain('quokkaberry');
          expect(await stored(s)).toContain('quokkaberry');
        }, 180_000);
      }
    }

    for (const [name, make] of Object.entries({ slack, meetings, calendar })) {
      for (const strict of [false, true]) {
        test(`${name}, managed writes on${strict ? ', canonical in Git' : ''}: with a comment in the header of its file the page is private at once, and the file is left alone until the comment is taken out`, async () => {
          const s = await start(make(), true, { strict });
          await before(s);
          const original = annotate(s.file!);
          const annotated = readFileSync(s.file!, 'utf8');
          const head = git(s.dir!, 'rev-parse', 'HEAD');
          await s.turnPrivate();
          for (let run = 1; run <= 2; run++) {
            await s.sync(NOW + run * HOUR);
            expect(await s.shownTo(true)).toEqual([]);
            expect((await s.page()).frontmatter).toMatchObject({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
            expect(readFileSync(s.file!, 'utf8')).toBe(annotated);
            expect(git(s.dir!, 'rev-parse', 'HEAD')).toBe(head);
          }
          writeFileSync(s.file!, original);
          await s.sync(NOW + 3 * DAY);
          expect(await s.shownTo(true)).toEqual([]);
          expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
          if (strict) expect(existsSync(s.file!)).toBe(false);
          else expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
        }, 180_000);
      }
    }

    for (const how of ['notes in the body', 'a comment in the header'] as const) {
      test(`meetings, managed writes on: ${how} of an old meeting's file keep only that page waiting, and new meetings still arrive`, async () => {
        const provider = meetings();
        const s = await start(provider, true);
        await s.sync(NOW + 60 * DAY);
        await s.sync(NOW + 120 * DAY);
        const original = how === 'notes in the body' ? readFileSync(s.file!, 'utf8') : annotate(s.file!);
        if (how === 'notes in the body') appendFileSync(s.file!, NOTE);
        const edited = readFileSync(s.file!, 'utf8');
        await s.turnPrivate();
        provider.say!('Beta Planning');
        for (let run = 0; run < 5; run++) {
          expect((await s.sync(NOW + 121 * DAY + run * HOUR)).status).toBe('partial');
          expect(await s.shownTo(true)).toEqual([]);
          expect(readFileSync(s.file!, 'utf8')).toBe(edited);
        }
        expect((await engine.executeRaw<{ title: string }>("SELECT title FROM pages WHERE source_id=$1 AND title='Beta Planning'", [s.id])).length).toBe(1);
        writeFileSync(s.file!, original);
        expect((await s.sync(NOW + 124 * DAY)).status).toBe('synced');
        expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
        expect((await s.sync(NOW + 124 * DAY + HOUR)).status).toBe('up_to_date');
      }, 180_000);
    }

    for (const [name, make] of Object.entries({ slack, meetings })) {
      for (const age of ['recent', 'old'] as const) {
        for (const how of ['notes in the body', 'a comment in the header'] as const) {
          test(`${name}, managed writes off: ${how} of the file of ${age === 'old' ? 'an item the sync no longer reads' : 'a recent item'} stay when it turns private, and the page is finished once they are settled`, async () => {
            const s = await start(make(), false);
            const day = age === 'old' ? 120 : 0;
            if (age === 'old') { await s.sync(NOW + 60 * DAY); await s.sync(NOW + 120 * DAY); }
            await before(s);
            const original = how === 'notes in the body' ? readFileSync(s.file!, 'utf8') : annotate(s.file!);
            if (how === 'notes in the body') appendFileSync(s.file!, NOTE);
            const edited = readFileSync(s.file!, 'utf8');
            const head = git(s.dir!, 'rev-parse', 'HEAD');
            await s.turnPrivate();
            for (let run = 1; run <= 2; run++) {
              const said = await stderrOf(async () => { expect((await s.syncNoisy(NOW + day * DAY + run * HOUR)).status).not.toBe('threw'); });
              expect(existsSync(s.file!) && readFileSync(s.file!, 'utf8')).toBe(edited);
              expect(said).toContain('unindexed local edits');
              expect(await s.shownTo(true)).toEqual([]);
              expect(git(s.dir!, 'rev-parse', 'HEAD')).toBe(head);
              expect((await s.page()).frontmatter).toMatchObject({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
            }
            if (how === 'notes in the body') {
              git(s.dir!, 'add', '-A');
              git(s.dir!, 'commit', '-q', '-m', 'My notes');
              await s.quietly(() => importFromContent(engine, s.slug, edited, { sourceId: s.id, sourcePath: `${s.slug}.md`, noEmbed: true }));
              expect(await s.shownTo(true)).toEqual([]);
            } else {
              writeFileSync(s.file!, original);
            }
            await s.sync(NOW + (day + 3) * DAY);
            expect(existsSync(s.file!)).toBe(false);
            expect(git(s.dir!, 'ls-files').split('\n')).not.toContain(`${s.slug}.md`);
            expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
            if (how === 'notes in the body' && age === 'old') expect((await s.page()).compiled_truth).toContain(MINE);
            expect(await s.shownTo(true)).toEqual([]);
          }, 180_000);
        }
      }
    }

    for (const [name, make] of Object.entries({ slack, meetings })) {
      test(`${name}, managed writes off: a page someone wrote about the item stays as it is when the item turns private`, async () => {
        const s = await start(make(), false);
        const about = name === 'slack' ? 'slack_channel_id: CGENERAL01' : 'meeting_id: m-one';
        const text = `---\ntype: note\ntitle: Project notes\ndate: 2026-01-05\n${about}\n---\n${NOTE}`;
        const file = join(s.dir!, 'notes.md');
        writeFileSync(file, text);
        git(s.dir!, 'add', 'notes.md');
        git(s.dir!, 'commit', '-q', '-m', 'notes');
        await s.quietly(() => importFromContent(engine, 'notes', text, { sourceId: s.id, sourcePath: 'notes.md', noEmbed: true }));
        await s.turnPrivate();
        for (let run = 1; run <= 2; run++) await s.sync(NOW + run * HOUR);
        expect(await s.shownTo(true)).toEqual([]);
        expect(await s.call('get_page', { slug: 'notes' }, true)).toContain(MINE);
        expect((await engine.getPage('notes', { sourceId: s.id }))!.frontmatter.visibility).toBeUndefined();
        expect(readFileSync(file, 'utf8')).toBe(text);
      }, 180_000);
    }

    test('managed writes off: a channel that is public again before its page was finished opens the page', async () => {
      const provider = slack();
      const s = await start(provider, false);
      const hook = join(s.dir!, '.git/hooks/pre-commit');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      await s.turnPrivate();
      await s.sync(NOW + HOUR);
      expect(await s.shownTo(true)).toEqual([]);
      rmSync(hook);
      provider.turnPublic!();
      await s.sync(NOW + 2 * HOUR);
      expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
      expect(await s.shownTo(true)).toContain('search query');
      expect(existsSync(s.file!)).toBe(true);
      expect((await s.sync(NOW + 3 * HOUR)).status).toBe('up_to_date');
    }, 180_000);

    test('managed writes on: reconcile settles a file with a comment in its header and keeps the comment in its backup', async () => {
      const provider = slack();
      const s = await start(provider, true);
      annotate(s.file!);
      provider.say!('The quokkaberry budget is final.');
      await s.sync(NOW + HOUR);
      const asCli = <T>(work: () => Promise<T>) => s.quietly(async () => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), work));
      const { preview } = await asCli(() => runReconcilePreview(engine, { source_id: s.id, slug: s.slug }));
      const applied = await asCli(() => runReconcileApply(engine, { source_id: s.id, slug: s.slug, preview, request_id: crypto.randomUUID() }));
      expect(applied.status).toBe('reconciled');
      const [backup] = execFileSync('find', [home, '-name', String(applied.backup_reference)], { encoding: 'utf8' }).trim().split('\n');
      const kept = JSON.parse(readFileSync(backup!, 'utf8')) as { preview: { preimages: { file_base64: string } } };
      expect(Buffer.from(kept.preview.preimages.file_base64, 'base64').toString()).toContain(COMMENT);
      await s.sync(NOW + 2 * HOUR);
      expect(readFileSync(s.file!, 'utf8')).toContain('quokkaberry');
    }, 180_000);

    test('calendar, managed writes off: with an edited file the page is private at once; the file stays, and the page is finished once it is settled', async () => {
      const s = await start(calendar(), false);
      await before(s);
      const original = readFileSync(s.file!, 'utf8');
      appendFileSync(s.file!, NOTE);
      await s.turnPrivate();
      await s.sync(NOW + HOUR);
      expect(await s.shownTo(true)).toEqual([]);
      expect(readFileSync(s.file!, 'utf8')).toBe(original + NOTE);
      writeFileSync(s.file!, original);
      await s.sync(NOW + 3 * DAY);
      expect(await s.shownTo(true)).toEqual([]);
      expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
      expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
    }, 180_000);

    test('managed writes off: a page stored in pieces turns private', async () => {
      const provider = slack();
      const s = await start(provider, false, { database: true });
      await s.sync(NOW + 60 * DAY);
      await s.sync(NOW + 120 * DAY);
      const { frontmatter } = await s.page();
      const head = Object.entries(frontmatter).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
      const imported = (extra: string) => s.quietly(() => importFromContent(engine, s.slug, `---\ntype: slack\ntitle: Long day\n${head}\n---\n\n${SECRET}\n\n${'lorem ipsum '.repeat(8)}`.concat(`\n\n${'lorem ipsum '.repeat(8)}`.repeat(12_000), extra),
        { noEmbed: true, sourceId: s.id, sourcePath: `${s.slug}.md` }));
      await imported('');
      const stored = () => engine.executeRaw<{ body_storage: string; visibility: string | null }>("SELECT body_storage, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND slug=$2", [s.id, s.slug]);
      expect(await stored()).toEqual([{ body_storage: 'segmented', visibility: null }]);
      expect(await s.shownTo(true)).toContain('list_pages limit');
      await s.turnPrivate();
      await s.sync(NOW + 121 * DAY);
      expect(await stored()).toEqual([{ body_storage: 'segmented', visibility: 'private' }]);
      expect(await s.shownTo(true)).toEqual([]);
      await imported('\n\nAnother line.\n');
      expect(await stored()).toEqual([{ body_storage: 'segmented', visibility: 'private' }]);
      expect(await s.shownTo(true)).toEqual([]);
    }, 180_000);

    test('managed writes off: a source that keeps no files turns private at once', async () => {
      const provider = slack();
      const s = await start(provider, false, { database: true });
      await before(s);
      await s.turnPrivate();
      await s.sync(NOW + HOUR);
      expect(await s.shownTo(true)).toEqual([]);
      expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
    }, 180_000);

    test('managed writes off: a channel that is public again opens its page', async () => {
      const provider = slack();
      const s = await start(provider, false);
      await s.turnPrivate();
      await s.sync(NOW + HOUR);
      expect(await s.shownTo(true)).toEqual([]);
      provider.turnPublic!();
      await s.sync(NOW + 2 * HOUR);
      expect(await s.shownTo(true)).toContain('search query');
      expect(existsSync(s.file!)).toBe(true);
    }, 180_000);

    const BOB = 'people/bob-example';
    /** A person's page in the source whose table states a fact taken from the item's page. */
    const factOnPerson = async (s: Awaited<ReturnType<typeof start>>, managed: boolean) => {
      const { body } = upsertFactRow('Bob Example works on launches.\n', { claim: `Bob heard: ${SECRET}`, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'sync:import', context: s.slug });
      const file = join(s.dir!, `${BOB}.md`);
      const content = `---\ntype: person\ntitle: Bob Example\n---\n\n${body}\n`;
      if (managed) {
        await s.quietly(async () => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), () => s.call('put_page', { slug: BOB, content }, false)));
        await settleConnectorWrites(engine, s.id);
      } else {
        mkdirSync(join(s.dir!, 'people'), { recursive: true });
        writeFileSync(file, content);
        git(s.dir!, 'add', '-A');
        git(s.dir!, 'commit', '-q', '-m', 'Bob');
        await s.quietly(() => importFromContent(engine, BOB, content, { sourceId: s.id, sourcePath: `${BOB}.md`, noEmbed: true }));
      }
      await s.quietly(() => runExtractFacts(engine, { sourceId: s.id, slugs: [BOB] }));
      expect(readFileSync(file, 'utf8')).toContain(`Bob heard: ${SECRET}`);
      expect((await factsOnPerson(s))).toEqual([{ visibility: 'world', active: true }]);
      expect(await personShown(s)).toEqual(['get_page', 'get_chunks', 'search', 'recall', 'recall']);
      return file;
    };
    const factsOnPerson = (s: Awaited<ReturnType<typeof start>>) => engine.executeRaw<{ visibility: string; active: boolean }>(
      'SELECT visibility, expired_at IS NULL AS active FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL ORDER BY id', [s.id, BOB]);
    const openFacts = async (s: Awaited<ReturnType<typeof start>>) => (await factsOnPerson(s)).filter(fact => fact.active && fact.visibility !== 'private').length;
    const waitingInDoctor = async (s: Awaited<ReturnType<typeof start>>) => (await connectorHeldItemsCheck(engine, [s.id])).details?.private_facts_waiting;
    const writesEnd = async (s: Awaited<ReturnType<typeof start>>) => waitForWrites(engine, await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE source_id=$1', [s.id]), { engine: engine.kind }, 30_000);
    const statedRows = (text: string) => { const { facts } = parseFactsFence(text); expect(facts.length).toBe(1); return facts.filter(fact => fact.active || fact.visibility !== 'private'); };
    const personShown = async (s: Awaited<ReturnType<typeof start>>) => (await Promise.all(([['get_page', { slug: BOB }], ['get_chunks', { slug: BOB }], ['search', { query: 'zebracorn', match: 'keyword' }], ['recall', { entity: BOB }], ['recall', { query: WORD }]] as const)
      .map(async ([name, params]) => (await s.call(name, params, true)).includes(name === 'search' ? BOB : `${WORD} launch`) ? name : ''))).filter(Boolean);

    for (const managed of [true, false]) {
      test(`managed writes ${managed ? 'on' : 'off'}: a fact taken from the item and written on a person's page is struck there in the same sync`, async () => {
        const s = await start(slack(), managed);
        const file = await factOnPerson(s, managed);
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        await s.sync(NOW + 2 * HOUR);
        expect(await openFacts(s)).toBe(0);
        expect(statedRows(readFileSync(file, 'utf8'))).toEqual([]);
        expect(await waitingInDoctor(s)).toBeUndefined();
        expect(await personShown(s)).toEqual([]);
        await s.quietly(() => runExtractFacts(engine, { sourceId: s.id }));
        expect(await openFacts(s)).toBe(0);
        expect(await personShown(s)).toEqual([]);
      }, 180_000);

      test(`managed writes ${managed ? 'on' : 'off'}: while the person's file has an edit the fact stays private in the database, and it is struck once that is settled, also after the item's own page is finished`, async () => {
        const s = await start(slack(), managed);
        const file = await factOnPerson(s, managed);
        const original = readFileSync(file, 'utf8');
        appendFileSync(file, NOTE);
        await s.turnPrivate();
        for (let run = 1; run <= 3; run++) {
          const said = await stderrOf(async () => { await s.syncNoisy(NOW + run * HOUR); if (managed) await writesEnd(s); });
          expect(said).toContain(`${BOB} still states 1 fact(s)`);
          await s.quietly(() => runExtractFacts(engine, { sourceId: s.id }));
          expect(await openFacts(s)).toBe(0);
          expect(await s.call('recall', { entity: BOB }, true)).not.toContain(WORD);
          expect(readFileSync(file, 'utf8')).toBe(original + NOTE);
          expect(await waitingInDoctor(s)).toBe(1);
        }
        expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
        writeFileSync(file, original);
        for (const at of [0, HOUR]) { await s.syncOnly(NOW + 3 * DAY + at); if (managed) await writesEnd(s); }
        expect(statedRows(readFileSync(file, 'utf8'))).toEqual([]);
        expect(await waitingInDoctor(s)).toBeUndefined();
        await s.quietly(() => runExtractFacts(engine, { sourceId: s.id }));
        expect(await openFacts(s)).toBe(0);
        expect(await personShown(s)).toEqual([]);
      }, 180_000);
    }

    const ABOUT_BOB = 'Bob Example works on launches';
    const bobReads: Array<[string, Record<string, unknown>, string]> = [
      ['get_page', { slug: BOB }, ABOUT_BOB], ['get_page', { slug: BOB, as_of: new Date(NOW + DAY).toISOString().slice(0, 10) }, ABOUT_BOB], ['get_versions', { slug: BOB, include_body: true }, 'compiled_truth'],
      ['get_chunks', { slug: BOB }, ABOUT_BOB], ['search', { query: 'works on launches', match: 'keyword' }, BOB], ['query', { query: 'What does Bob Example work on?', expand: false }, BOB], ['list_pages', { limit: 50 }, BOB],
    ];
    /** What a caller is shown of the person's page, and whether anything it is shown has the sentence. */
    const bobShown = async (s: Awaited<ReturnType<typeof start>>, remote: boolean) => {
      const answers = await Promise.all(bobReads.map(async ([name, params, text]) => ({ name, params, answer: await s.call(name, params, remote), text })));
      return { pages: answers.filter(({ answer, text }) => answer.includes(text)).map(({ name, params }) => `${name}${params.as_of ? ' as_of' : ''}`),
        sentence: answers.filter(({ answer }) => answer.includes(`${WORD} launch`)).map(({ name }) => name) };
    };
    const ALL_READS = ['get_page', 'get_page as_of', 'get_versions', 'get_chunks', 'search', 'query', 'list_pages'];
    const bobRow = async (s: Awaited<ReturnType<typeof start>>) => (await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown> }>('SELECT compiled_truth,frontmatter FROM pages WHERE source_id=$1 AND slug=$2', [s.id, BOB]))[0]!;
    const asWriter = <T>(s: Awaited<ReturnType<typeof start>>, work: () => Promise<T>) => s.quietly(async () => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), work));

    for (const kind of ['managed writes on', 'managed writes off', 'managed writes off, no files'] as const) {
      test(`${kind}: a fact in a table below the timeline of a person's page is struck there, and everyone reads the page again without it`, async () => {
        const managed = kind === 'managed writes on';
        const database = kind === 'managed writes off, no files';
        const s = await start(slack(), managed, { database });
        const { body } = upsertFactRow('', { claim: `Bob heard: ${SECRET}`, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'sync:import', context: s.slug });
        const content = `---\ntype: person\ntitle: Bob Example\n---\n\nBob Example works on launches.\n\n<!-- timeline -->\n\n- **2026-01-05** | Joined Acme Example.\n\n${body}\n`;
        if (managed) await asWriter(s, async () => { await s.call('put_page', { slug: BOB, content }, false); await writesEnd(s); });
        else {
          if (!database) {
            mkdirSync(join(s.dir!, 'people'), { recursive: true });
            writeFileSync(join(s.dir!, `${BOB}.md`), content);
            git(s.dir!, 'add', '-A');
            git(s.dir!, 'commit', '-q', '-m', 'Bob');
          }
          await s.quietly(() => importFromContent(engine, BOB, content, { sourceId: s.id, sourcePath: `${BOB}.md`, noEmbed: true }));
        }
        const row = async () => (await engine.executeRaw<{ compiled_truth: string; timeline: string; frontmatter: Record<string, unknown> }>('SELECT compiled_truth,timeline,frontmatter FROM pages WHERE source_id=$1 AND slug=$2', [s.id, BOB]))[0]!;
        expect((await row()).timeline).toContain(`Bob heard: ${SECRET}`);
        expect((await row()).compiled_truth).not.toContain(WORD);
        await s.quietly(() => runExtractFacts(engine, { sourceId: s.id, slugs: [BOB] }));
        expect(await factsOnPerson(s)).toEqual([{ visibility: 'world', active: true }]);
        await s.turnPrivate();
        for (let run = 1; run <= 2; run++) { await s.syncOnly(NOW + run * HOUR); if (managed) await writesEnd(s); }
        const after = await row();
        expect(after.frontmatter).not.toHaveProperty(WITHHELD_KEY);
        expect(after.frontmatter.visibility).toBeUndefined();
        expect(statedRows(after.timeline)).toEqual([]);
        expect(after.timeline).toContain('Joined Acme Example.');
        if (!database) expect(statedRows(readFileSync(join(s.dir!, `${BOB}.md`), 'utf8'))).toEqual([]);
        expect(await waitingInDoctor(s)).toBeUndefined();
        expect(await openFacts(s)).toBe(0);
        const page = await s.call('get_page', { slug: BOB }, true);
        expect(page).toContain('works on launches');
        expect(page).not.toContain(WORD);
        expect(await personShown(s)).toEqual([]);
      }, 180_000);
    }

    for (const mode of ['off', 'on', 'on, canonical in Git'] as const) {
      for (const settle of ['the edit is undone', 'the edit is in the brain'] as const) {
        test(`managed writes ${mode}: only the owner reads the person's page while its file has an edit and it states the fact; once ${settle}, everyone reads it without the fact`, async () => {
          const managed = mode !== 'off';
          const s = await start(slack(), managed, { strict: mode === 'on, canonical in Git' });
          const file = await factOnPerson(s, managed);
          const longer = readFileSync(file, 'utf8').replace(`${ABOUT_BOB}.`, `${ABOUT_BOB}. He likes tea.`).replace('type: person', "type: person\nvalid_from: '2026-01-01'");
          if (managed) {
            await asWriter(s, async () => s.call('put_page', { slug: BOB, content: longer, expected_revision: (await engine.readPageSnapshot(BOB, { sourceId: s.id }))!.revision }, false));
            await settleConnectorWrites(engine, s.id);
          } else {
            writeFileSync(file, longer);
            git(s.dir!, 'commit', '-q', '-a', '-m', 'Tea');
            await s.quietly(() => importFromContent(engine, BOB, longer, { sourceId: s.id, sourcePath: `${BOB}.md`, noEmbed: true }));
          }
          expect((await bobShown(s, true)).pages).toEqual(ALL_READS);
          const original = readFileSync(file, 'utf8');
          const stored = await bobRow(s);
          expect(original).toContain('He likes tea.');
          appendFileSync(file, NOTE);
          await s.turnPrivate();
          for (let run = 1; run <= 3; run++) {
            await s.syncOnly(NOW + run * HOUR);
            if (managed) await writesEnd(s);
            expect(await bobShown(s, true)).toEqual({ pages: [], sentence: [] });
            expect((await bobShown(s, false)).pages).toEqual(ALL_READS);
            expect(readFileSync(file, 'utf8')).toBe(original + NOTE);
            expect((await bobRow(s)).compiled_truth).toBe(stored.compiled_truth);
            const check = await connectorHeldItemsCheck(engine, [s.id]);
            expect(check.details).toMatchObject({ private_facts_waiting: 1, withheld_pages: 1 });
            expect(check.message).toContain('Only the owner can read 1 page(s) until that is settled.');
          }
          if (settle === 'the edit is undone') writeFileSync(file, original);
          else if (managed) {
            const { preview } = await asWriter(s, () => runReconcilePreview(engine, { source_id: s.id, slug: BOB }));
            expect(preview.conflicts.map(conflict => conflict.path)).toEqual(['/compiled_truth']);
            const resolved = await asWriter(s, () => runReconcilePreview(engine, { source_id: s.id, slug: BOB, from: preview, decisions: [{ path: '/compiled_truth', action: 'take_file' }] } as never));
            expect((await asWriter(s, () => runReconcileApply(engine, { source_id: s.id, slug: BOB, preview: resolved.preview, request_id: crypto.randomUUID() }))).status).toBe('reconciled');
          } else {
            git(s.dir!, 'commit', '-q', '-a', '-m', 'My notes');
            await s.quietly(() => runImport(engine, [s.dir!, '--source-id', s.id, '--no-embed']) as never);
          }
          expect((await bobShown(s, true)).sentence).toEqual([]);
          for (const at of [0, HOUR]) { await s.syncOnly(NOW + 3 * DAY + at); if (managed) await writesEnd(s); }
          expect((await bobShown(s, true)).pages).toContain('get_page');
          if (!managed) await s.quietly(() => runImport(engine, [s.dir!, '--source-id', s.id, '--no-embed']) as never);
          const { pages, sentence } = await bobShown(s, true);
          expect(sentence).toEqual([]);
          expect(pages).toEqual(expect.arrayContaining(['get_page', 'get_chunks', 'search', 'query', 'list_pages']));
          expect((await bobShown(s, false)).sentence).toContain('get_versions');
          expect({ ...(await bobRow(s)).frontmatter, trust_tier: null }).toEqual({ ...stored.frontmatter, trust_tier: null });
          expect((await connectorHeldItemsCheck(engine, [s.id])).details?.withheld_pages).toBeUndefined();
          const text = readFileSync(file, 'utf8');
          expect(text.includes(MINE)).toBe(settle === 'the edit is in the brain');
          expect(text.includes('visibility: private') || text.includes(WITHHELD_KEY)).toBe(false);
          expect(git(s.dir!, 'log', '-p', '--all')).not.toContain(WITHHELD_KEY);
          if (mode !== 'on') expect(git(s.dir!, 'show', `HEAD:${BOB}.md`)).toContain('He likes tea.');
        }, 180_000);
      }
    }

    test('managed writes off: a page only the owner reads for now keeps the visibility it is given meanwhile, and stays private when its own source turns private', async () => {
      const s = await start(slack(), false);
      const file = await factOnPerson(s, false);
      const original = readFileSync(file, 'utf8');
      appendFileSync(file, NOTE);
      await s.turnPrivate();
      await s.syncOnly(NOW + HOUR);
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [WITHHELD_KEY]: '' });
      const write = (content: string, content_author?: string) => s.quietly(() => importFromContent(engine, BOB, content, { sourceId: s.id, sourcePath: `${BOB}.md`, noEmbed: true, ...(content_author ? { content_author } : {}) }));
      await write(original.replace('type: person', 'type: person\nvisibility: world'), 'connector:google');
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [WITHHELD_KEY]: 'world' });
      await write(original.replace('type: person', 'type: person\nvisibility: private'));
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [WITHHELD_KEY]: 'private' });
      await write(original);
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [WITHHELD_KEY]: '' });
      await hidePagesOfPrivateSource(engine, s.id, { slugs: [BOB] }, null);
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [PRIVATE_PENDING_KEY]: '', [WITHHELD_KEY]: 'private' });
      expect(await bobShown(s, true)).toEqual({ pages: [], sentence: [] });
      await write(original.replace('launches', 'launches now'), 'connector:google');
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [WITHHELD_KEY]: '' });
      await hidePagesOfPrivateSource(engine, s.id, { slugs: [BOB] }, null);
      await write(original);
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [PRIVATE_PENDING_KEY]: '', [WITHHELD_KEY]: 'private' });
      writeFileSync(file, original);
      for (const at of [0, HOUR]) await s.syncOnly(NOW + 3 * DAY + at);
      expect((await bobRow(s)).frontmatter).toEqual({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
      expect(await bobShown(s, true)).toEqual({ pages: [], sentence: [] });
    }, 180_000);

    /** `gbrain sync --source`, with the provider's answers. */
    const commandSync = async (s: Awaited<ReturnType<typeof start>>, provider: ReturnType<typeof meetings>, fetchImpl = provider.fetch) => {
      const real = globalThis.fetch;
      globalThis.fetch = ((url: unknown, init: RequestInit) => fetchImpl(String(url), init)) as typeof fetch;
      try { return await s.quietly(() => performSync(engine, { sourceId: s.id, noPull: true, noEmbed: true, noExtract: true } as never)).catch((error: Error) => ({ status: 'threw', error })); }
      finally { globalThis.fetch = real; }
    };

    for (const managed of [true, false]) {
      test(`managed writes ${managed ? 'on' : 'off'}: the sync command hides the pages, also while a page's file has an edit; a second one that starts meanwhile is refused`, async () => {
        const provider = meetings();
        const s = await start(provider, managed);
        await before(s);
        appendFileSync(s.file!, NOTE);
        await s.turnPrivate();
        let second: { status: string; error?: Error } | null = null;
        const first = await commandSync(s, provider, async (url, init) => {
          if (!second) {
            second = { status: 'running' };
            second = await commandSync(s, provider) as { status: string; error?: Error };
          }
          return provider.fetch(url, init);
        });
        expect((first as { error?: Error & { detail?: string } }).error?.detail).toBe(managed ? 'file_database_drift' : undefined);
        expect(first.status).toBe(managed ? 'threw' : 'synced');
        expect(second!.error?.name).toBe(managed ? 'LockUnavailableError' : 'SyncLockBusyError');
        expect(await s.shownTo(true)).toEqual([]);
        if (managed) expect(readFileSync(s.file!, 'utf8')).toContain(MINE);
      }, 180_000);

      test(`managed writes ${managed ? 'on' : 'off'}: the sync command after one that died is not refused`, async () => {
        const provider = meetings();
        const s = await start(provider, managed);
        await engine.executeRaw(`INSERT INTO gbrain_cycle_locks(id,holder_pid,holder_host,acquired_at,ttl_expires_at,last_refreshed_at)
          VALUES($1,999999999,$2,now()-interval '5 minutes',now()+interval '25 minutes',now()-interval '4 minutes')`, [syncLockId(s.id), hostname()]);
        await s.turnPrivate();
        expect((await commandSync(s, provider) as { error?: Error }).error).toBeUndefined();
        expect(await s.shownTo(true)).toEqual([]);
        expect(await engine.executeRaw('SELECT 1 FROM gbrain_cycle_locks WHERE id=$1', [syncLockId(s.id)])).toEqual([]);
      }, 180_000);
    }

    test('managed writes off: a page whose stored frontmatter is JSON null turns private', async () => {
      const s = await start(slack(), false);
      await engine.executeRaw("UPDATE pages SET frontmatter='null'::jsonb WHERE source_id=$1 AND slug=$2", [s.id, s.slug]);
      const hook = join(s.dir!, '.git/hooks/pre-commit');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      await s.turnPrivate();
      await s.sync(NOW + HOUR);
      expect((await s.page()).frontmatter).toEqual({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
      expect(await s.shownTo(true)).toEqual([]);
    }, 180_000);

    for (const managed of [true, false]) {
      test(`calendar, managed writes ${managed ? 'on' : 'off'}: an event renamed and moved while it turns private is hidden under its earlier name too, also when its file has an edit`, async () => {
        const provider = calendar();
        const s = await start(provider, managed);
        await before(s);
        appendFileSync(s.file!, NOTE);
        const edited = readFileSync(s.file!, 'utf8');
        provider.move!();
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        expect(await s.shownTo(true)).toEqual([]);
        if (existsSync(s.file!)) expect(readFileSync(s.file!, 'utf8')).toBe(edited);
      }, 180_000);

      test(`calendar, managed writes ${managed ? 'on' : 'off'}: an event that already ended before the synced window is hidden when it turns private`, async () => {
        const provider = calendar();
        const s = await start(provider, managed);
        provider.past!();
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        expect(await s.shownTo(true)).toEqual([]);
      }, 180_000);
    }

    for (const [name, make] of Object.entries({ slack, meetings })) {
      for (const managed of [true, false]) {
        test(`${name}, managed writes ${managed ? 'on' : 'off'}: a claim purged from the source's private facts does not keep the pages open`, async () => {
          const s = await start(make(), managed);
          await before(s);
          await engine.executeRaw("INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) SELECT source_id,'private','*',gbrain_fact_fingerprint(fact) FROM facts WHERE source_id=$1", [s.id]);
          await s.turnPrivate();
          for (let run = 1; run <= 2; run++) {
            expect((await s.sync(NOW + run * HOUR)).status).not.toBe('threw');
            expect(await s.shownTo(true)).toEqual([]);
            for (const read of [{ query: WORD }, { entity: 'acme-example' }]) expect(await s.call('recall', { ...read, include_expired: true }, true)).not.toContain(WORD);
          }
          expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
        }, 180_000);
      }
    }

    /** The person's page waits: its source is private now, its table states the fact and its file has an edit. */
    const bobWaits = async (managed: boolean, prepare?: (s: Awaited<ReturnType<typeof start>>, file: string) => Promise<void>) => {
      const s = await start(slack(), managed);
      const file = await factOnPerson(s, managed);
      await prepare?.(s, file);
      const original = readFileSync(file, 'utf8');
      appendFileSync(file, NOTE);
      await s.turnPrivate();
      const syncs = async (at: number) => { for (const later of [0, HOUR]) { await s.syncOnly(NOW + at + later); if (managed) await writesEnd(s); } };
      await syncs(HOUR);
      expect((await bobRow(s)).frontmatter).toMatchObject({ visibility: 'private' });
      expect(WITHHELD_KEY in (await bobRow(s)).frontmatter).toBe(true);
      return { s, file, original, syncs };
    };

    for (const managed of [true, false]) {
      const writes = `managed writes ${managed ? 'on' : 'off'}`;

      test(`${writes}: a page made from a private page keeps its label when that page is purged while it waits`, async () => {
        const { s, file, original, syncs } = await bobWaits(managed, async (s, file) => {
          const content = readFileSync(file, 'utf8').replace('type: person', 'type: person\nderived_from: [notes/secret]');
          const secret = '---\ntype: note\ntitle: Notes\nvisibility: private\n---\n\nAbout Bob Example.\n';
          if (managed) {
            await asWriter(s, () => s.call('put_page', { slug: 'notes/secret', content: secret }, false));
            await asWriter(s, async () => s.call('put_page', { slug: BOB, content, expected_revision: (await engine.readPageSnapshot(BOB, { sourceId: s.id }))!.revision }, false));
            await settleConnectorWrites(engine, s.id);
          } else {
            mkdirSync(join(s.dir!, 'notes'), { recursive: true });
            for (const [slug, text] of [['notes/secret', secret], [BOB, content]] as const) {
              writeFileSync(join(s.dir!, `${slug}.md`), text);
              git(s.dir!, 'add', '-A');
              git(s.dir!, 'commit', '-q', '-m', slug);
              await s.quietly(() => importFromContent(engine, slug, text, { sourceId: s.id, sourcePath: `${slug}.md`, noEmbed: true }));
            }
          }
          expect((await bobRow(s)).frontmatter.derived_from).toEqual(['notes/secret']);
          expect((await bobShown(s, true)).pages).toEqual([]);
        });
        const revision = (await engine.readPageSnapshot('notes/secret', { sourceId: s.id }))!.revision;
        await asWriter(s, () => s.call('delete_page', { slug: 'notes/secret', purge: true, expected_revision: revision }, false));
        if (managed) await writesEnd(s);
        writeFileSync(file, original);
        await syncs(3 * DAY);
        expect(await bobShown(s, true)).toEqual({ pages: [], sentence: [] });
      }, 180_000);

      test(`${writes}: a claim purged from the source's private facts that a person's page states is not readable while the page waits, nor afterwards`, async () => {
        const { s, file, original, syncs } = await bobWaits(managed, async s => {
          await engine.executeRaw("INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) SELECT DISTINCT source_id,'private','*',gbrain_fact_fingerprint(fact) FROM facts WHERE source_id=$1", [s.id]);
        });
        const hidden = async () => {
          for (const read of [{ query: WORD }, { entity: BOB }]) expect(await s.call('recall', { ...read, include_expired: true }, true)).not.toContain(WORD);
          expect((await bobShown(s, true)).sentence).toEqual([]);
        };
        await hidden();
        await s.quietly(() => runExtractFacts(engine, { sourceId: s.id }));
        await hidden();
        writeFileSync(file, original);
        await syncs(3 * DAY);
        await hidden();
        await s.quietly(() => runExtractFacts(engine, { sourceId: s.id }));
        await hidden();
      }, 180_000);

      test(`${writes}: a claim purged from the source's private facts is not readable after the owner takes only its row out of a person's page`, async () => {
        const { s, file, original, syncs } = await bobWaits(managed, async (s, file) => {
          const content = upsertFactRow(readFileSync(file, 'utf8'), { claim: 'Bob likes tea.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'manual', context: 'A talk' }).body.replace(`| ${s.slug} |`, '| In the team channel |');
          expect(content).toContain('In the team channel');
          if (managed) {
            await asWriter(s, async () => s.call('put_page', { slug: BOB, content, expected_revision: (await engine.readPageSnapshot(BOB, { sourceId: s.id }))!.revision }, false));
            await settleConnectorWrites(engine, s.id);
          } else {
            writeFileSync(file, content);
            git(s.dir!, 'commit', '-q', '-a', '-m', 'Tea');
            await s.quietly(() => importFromContent(engine, BOB, content, { sourceId: s.id, sourcePath: `${BOB}.md`, noEmbed: true }));
          }
          await s.quietly(() => runExtractFacts(engine, { sourceId: s.id, slugs: [BOB] }));
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw(`UPDATE facts SET source_session=$2,context='In the team channel' WHERE source_id=$1 AND source_markdown_slug='${BOB}' AND fact LIKE 'Bob heard%'`, [s.id, connectorFactsSession(s.id, s.slug)]);
          await engine.executeRaw("INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) SELECT DISTINCT source_id,'private','*',gbrain_fact_fingerprint(fact) FROM facts WHERE source_id=$1 AND fact LIKE '%zebracorn%'", [s.id]);
          if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          expect(await s.call('recall', { entity: BOB }, true)).toContain(WORD);
        });
        const without = original.split('\n').filter(line => !line.includes(WORD)).join('\n');
        writeFileSync(file, original);
        if (managed) {
          await asWriter(s, async () => s.call('put_page', { slug: BOB, content: without, expected_revision: (await engine.readPageSnapshot(BOB, { sourceId: s.id }))!.revision }, false));
          await writesEnd(s);
        } else {
          writeFileSync(file, without);
          git(s.dir!, 'add', '-A');
          git(s.dir!, 'commit', '-q', '--allow-empty', '-m', 'Without');
          await s.quietly(() => importFromContent(engine, BOB, without, { sourceId: s.id, sourcePath: `${BOB}.md`, noEmbed: true }));
        }
        expect((await bobRow(s)).compiled_truth).not.toContain(WORD);
        await s.quietly(() => runExtractFacts(engine, { sourceId: s.id, slugs: [BOB] }));
        await syncs(3 * DAY);
        expect((await bobShown(s, true)).pages).toContain('get_page');
        expect(await s.call('recall', { entity: BOB }, true)).toContain('Bob likes tea.');
        for (const read of [{ query: WORD }, { entity: BOB }]) expect(await s.call('recall', { ...read, include_expired: true }, true)).not.toContain(WORD);
      }, 180_000);

      for (const how of ['renamed', 'saved again under another name', 'saved again under another name and deleted under its own'] as const) {
        test(`${writes}: the person's page stays with the owner when it is ${how} while it waits`, async () => {
          const { s, file, syncs } = await bobWaits(managed);
          const other = 'people/robert-example';
          const readable = async () => {
            const answers = await Promise.all([['get_page', { slug: other }], ['get_chunks', { slug: other }], ['get_page', { slug: BOB }], ['search', { query: WORD, match: 'keyword' }], ['recall', { query: WORD }], ['recall', { entity: other }]].map(([name, params]) => s.call(name as string, params as Record<string, unknown>, true)));
            return answers.filter(answer => answer.includes(`${WORD} launch`) || answer.includes(ABOUT_BOB));
          };
          const moved = join(s.dir!, `${other}.md`);
          if (how === 'renamed') {
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            await s.quietly(() => engine.updateSlug(BOB, other, { sourceId: s.id }));
            await engine.executeRaw('UPDATE pages SET source_path=$2 WHERE source_id=$1 AND slug=$3', [s.id, `${other}.md`, other]);
            if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            writeFileSync(moved, readFileSync(file, 'utf8'));
            rmSync(file);
          } else {
            const content = readFileSync(file, 'utf8');
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            await s.quietly(() => importFromContent(engine, other, content, { sourceId: s.id, sourcePath: `${other}.md`, noEmbed: true }));
            await s.quietly(() => runExtractFacts(engine, { sourceId: s.id, slugs: [other] }));
            if (how.endsWith('own')) {
              await s.quietly(() => engine.softDeletePage(BOB, { sourceId: s.id }));
              rmSync(file);
            }
            if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            writeFileSync(moved, `${content}\nMore.\n`);
          }
          for (const at of [3, 4]) {
            await syncs(at * DAY);
            expect(await readable()).toEqual([]);
          }
        }, 180_000);
      }

      for (const first of ['its own channel', 'the other channel'] as const) {
        test(`slack, ${writes}: a page that states a fact of another channel does not show it when both turn private, ${first} first, and its own is public again`, async () => {
          const provider = slack(SECRET, 'The garden needs water.');
          const s = await start(provider, managed);
          const [own] = await engine.executeRaw<{ slug: string; source_path: string }>("SELECT slug,source_path FROM pages WHERE source_id=$1 AND compiled_truth LIKE '%garden needs water%'", [s.id]);
          const file = join(s.dir!, own!.source_path);
          const { body } = upsertFactRow(readFileSync(file, 'utf8'), { claim: `Bob heard: ${SECRET}`, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'sync:import', context: s.slug });
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          writeFileSync(file, body);
          git(s.dir!, 'add', '-A');
          git(s.dir!, 'commit', '-q', '--allow-empty', '-m', 'A fact');
          await s.quietly(() => importFromContent(engine, own!.slug, body, { sourceId: s.id, sourcePath: own!.source_path, noEmbed: true }));
          await s.quietly(() => runExtractFacts(engine, { sourceId: s.id, slugs: [own!.slug] }));
          await engine.executeRaw("INSERT INTO fact_purges(source_id,visibility,subject,fact_hash) SELECT DISTINCT source_id,'private','*',gbrain_fact_fingerprint(fact) FROM facts WHERE source_id=$1", [s.id]);
          if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          expect(await s.call('get_page', { slug: own!.slug }, true)).toContain(WORD);
          appendFileSync(file, NOTE);
          const step = async (hours: number) => {
            await s.syncOnly(NOW + hours * HOUR);
            if (managed) await writesEnd(s);
            if (first === 'its own channel' && hours === 1) return;
            for (const [name, params] of [['get_page', { slug: own!.slug }], ['get_chunks', { slug: own!.slug }], ['search', { query: WORD, match: 'keyword' }], ['recall', { query: WORD, include_expired: true }]] as const) {
              expect(await s.call(name, params, true)).not.toContain(name === 'search' ? own!.slug : WORD);
            }
          };
          if (first === 'its own channel') provider.second.isPrivate = true; else await s.turnPrivate();
          await step(1);
          if (first === 'its own channel') await s.turnPrivate(); else provider.second.isPrivate = true;
          await step(2);
          provider.second.isPrivate = false;
          for (const hours of [3, 4]) await step(hours);
        }, 180_000);
      }

      test(`${writes}: an export of a page that waits says that it is private, without saying why`, async () => {
        const { s } = await bobWaits(managed);
        appendFileSync(s.file!, NOTE);
        await hidePagesOfPrivateSource(engine, s.id, { slugs: [s.slug] }, null).catch(() => undefined);
        const dir = join(home, `export-${s.id}`);
        await s.quietly(async () => {
          const log = console.log;
          console.log = () => {};
          try { await runExport(engine, ['--dir', dir, '--source', s.id]); } finally { console.log = log; }
        });
        for (const slug of [BOB, s.slug]) {
          const text = execFileSync('find', [dir, '-path', `*${slug}.md`], { encoding: 'utf8' }).trim().split('\n').map(path => readFileSync(path, 'utf8')).join('\n');
          expect(text).toMatch(/^visibility: private$/m);
          expect(text).not.toContain(WITHHELD_KEY);
          expect(text).not.toContain(PRIVATE_PENDING_KEY);
        }
      }, 180_000);

      test(`${writes}: a claim withdrawn from the source's private facts before is struck on the person's page too, and the page is readable again`, async () => {
        const { s, file, original, syncs } = await bobWaits(managed, async s => {
          await engine.executeRaw("INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) SELECT DISTINCT source_id,'private','*',gbrain_fact_fingerprint(fact) FROM facts WHERE source_id=$1", [s.id]);
        });
        expect(await bobShown(s, true)).toEqual({ pages: [], sentence: [] });
        writeFileSync(file, original);
        await syncs(3 * DAY);
        expect(statedRows(readFileSync(file, 'utf8'))).toEqual([]);
        expect((await bobShown(s, true)).sentence).toEqual([]);
        expect((await bobShown(s, true)).pages).toContain('get_page');
      }, 180_000);

      test(`calendar, ${writes}: the earlier page of a moved event is hidden too when it is stored without a file path`, async () => {
        const provider = calendar();
        const s = await start(provider, managed);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('UPDATE pages SET source_path=NULL WHERE source_id=$1 AND slug=$2', [s.id, s.slug]);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        provider.move!();
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        expect(await s.shownTo(true)).toEqual([]);
      }, 180_000);

      test(`calendar, ${writes}: the earlier page of a moved event stays private when the event turns private while that page is deleted and it is restored afterwards`, async () => {
        const provider = calendar();
        const s = await start(provider, managed);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.softDeletePage(s.slug, { sourceId: s.id });
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        provider.move!();
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.restorePage(s.slug, { sourceId: s.id });
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        expect(await s.shownTo(true)).toEqual([]);
      }, 180_000);
    }

    test('managed writes on: a long page that states the fact is readable again once the owner takes it out', async () => {
      const long = `\n\n${'lorem ipsum '.repeat(8)}`.repeat(12_000);
      const save = async (s: Awaited<ReturnType<typeof start>>, change: (content: string) => string) => {
        await asWriter(s, async () => s.call('put_page', { slug: BOB, content: change(readFileSync(join(s.dir!, `${BOB}.md`), 'utf8')), expected_revision: (await engine.readPageSnapshot(BOB, { sourceId: s.id }))!.revision }, false));
        await settleConnectorWrites(engine, s.id);
      };
      const s = await start(slack(), true);
      const file = await factOnPerson(s, true);
      await save(s, content => content.replace(`${ABOUT_BOB}.`, `${ABOUT_BOB}.${long}`));
      const stored = async () => (await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE source_id=$1 AND slug=$2', [s.id, BOB]))[0]!.body_storage;
      expect(await stored()).toBe('segmented');
      await s.turnPrivate();
      for (const at of [HOUR, 2 * HOUR]) { await s.syncOnly(NOW + at); await writesEnd(s); }
      expect((await bobShown(s, true)).sentence).toEqual([]);
      if (WITHHELD_KEY in (await bobRow(s)).frontmatter) await save(s, content => content.split('\n').filter(line => !line.includes(WORD)).join('\n'));
      for (const at of [3 * DAY, 4 * DAY]) { await s.syncOnly(NOW + at); await writesEnd(s); }
      expect((await bobRow(s)).frontmatter.visibility).toBeUndefined();
      expect((await bobShown(s, true)).sentence).toEqual([]);
      expect(parseFactsFence(readFileSync(file, 'utf8')).facts.filter(fact => fact.active || fact.visibility !== 'private')).toEqual([]);
    }, 180_000);

    for (const [name, make] of Object.entries({ slack, meetings, calendar })) {
      for (const how of name === 'slack' ? ['managed writes on', 'managed writes on, canonical in Git'] : ['managed writes on', 'managed writes off']) {
        test(`${name}, ${how}: an item that is public again before its page was finished opens the page and keeps its file`, async () => {
          const provider = make();
          const managed = how !== 'managed writes off';
          const s = await start(provider, managed, { strict: how.endsWith('Git') });
          const original = readFileSync(s.file!, 'utf8');
          const hook = join(s.dir!, '.git/hooks/pre-commit');
          if (managed || name === 'calendar') appendFileSync(s.file!, NOTE);
          else { writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755); }
          await s.turnPrivate();
          await s.sync(NOW + HOUR);
          expect(await s.shownTo(true)).toEqual([]);
          expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(true);
          rmSync(hook, { force: true });
          writeFileSync(s.file!, original);
          await s.turnPublic();
          for (let run = 2; run <= 3; run++) await s.sync(NOW + run * HOUR);
          expect(await s.shownTo(true)).toContain('get_page slug');
          expect((await s.page()).frontmatter.visibility).toBeUndefined();
          expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
          expect(existsSync(s.file!)).toBe(true);
        }, 180_000);
      }
    }

    test('slack, managed writes off: a page someone wrote at the path of a channel day stays as it is when the channel turns private', async () => {
      const s = await start(slack(), false);
      const slug = 'slack/cgeneral01/2026-01-05';
      const text = `---\ntype: note\ntitle: Project notes\ndate: '2026-01-05'\nslack_channel_id: CGENERAL01\n---\n${NOTE}`;
      const file = join(s.dir!, `slack/CGENERAL01/2026-01-05.md`);
      writeFileSync(file, text);
      git(s.dir!, 'add', '-A');
      git(s.dir!, 'commit', '-q', '-m', 'notes');
      await s.quietly(() => importFromContent(engine, slug, text, { sourceId: s.id, sourcePath: 'slack/CGENERAL01/2026-01-05.md', noEmbed: true }));
      await s.turnPrivate();
      for (let run = 1; run <= 2; run++) await s.sync(NOW + run * HOUR);
      expect(await s.shownTo(true)).toEqual([]);
      expect((await engine.getPage(slug, { sourceId: s.id }))!.frontmatter.visibility).toBeUndefined();
      expect(readFileSync(file, 'utf8')).toBe(text);
    }, 180_000);

    for (const managed of [true, false]) {
      test(`Gmail, managed writes ${managed ? 'on' : 'off'}: mail of a newly private sender is hidden before any thread is read, also when Gmail no longer has it, refuses it or a later sweep reads it, and when its page is deleted`, async () => {
        const id = `private-${++n}`;
        const dir = join(home, id);
        mkdirSync(dir);
        git(dir, 'init', '-q', '-b', 'main');
        git(dir, 'config', 'user.name', 'Test Example');
        git(dir, 'config', 'user.email', 'test@example.invalid');
        git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
        const list = join(home, `${id}.txt`);
        writeFileSync(list, 'alice@example.invalid\n');
        const config = { kind: 'google', g_account: OWNER, g_services: 'gmail', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN', g_history_days: 30, g_private_senders_file: list, federated: false };
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
        await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter,source_path,deleted_at)
          SELECT $1,'emails/'||t,'email','Mail '||t,$2,jsonb_build_object('type','email','thread_id',t,'participants',jsonb_build_array($3::text,CASE WHEN t='00ff' THEN 'carol@example.invalid' ELSE 'alice@example.invalid' END)),
            'emails/'||t||'.md',CASE WHEN t='00dd' THEN now() END FROM (SELECT '00ff' AS t UNION ALL SELECT '00dd' UNION ALL SELECT to_hex(4096+i) FROM generate_series(1,205) i) threads`, [id, SECRET, OWNER]);
        const unread = { type: 'email', thread_id: '00ee', participants: ['alice@example.invalid'], extract_atoms: false, facts_backstop: false, visibility: 'private', [WITHHELD_KEY]: '' };
        await engine.executeRaw("INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter,source_path) VALUES($1,'emails/00ee','email','Mail 00ee',$2,$3::text::jsonb,'emails/00ee.md')", [id, SECRET, JSON.stringify(unread)]);
        if (managed) {
          await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, id, dir));
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        const fetchImpl = async (url: string) => {
          const { pathname } = new URL(url);
          if (pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
          if (pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId: '1' });
          if (pathname.endsWith('/users/me/messages')) return json({ messages: [] });
          if (pathname.endsWith('/users/me/history')) return json({ historyId: '1', history: [] });
          return json({ error: { code: pathname.endsWith('1') ? 404 : 400, message: 'synthetic' } }, pathname.endsWith('1') ? 404 : 400);
        };
        const said = await stderrOf(() => withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, () => runGoogleSync(engine, id, parseGoogleSourceConfig(config, dir), options, withGoogleAccount(fetchImpl as never, OWNER)).catch(error => process.stderr.write(String(error)))));
        const open = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND COALESCE(frontmatter->>'visibility','')<>'private'", [id]);
        expect({ open: open.map(page => page.slug), said: open.length === 1 ? '' : said.slice(0, 2_000) }).toEqual({ open: ['emails/00ff'], said: '' });
        const [mail] = await engine.executeRaw<{ frontmatter: Record<string, unknown> }>("SELECT frontmatter FROM pages WHERE source_id=$1 AND slug='emails/00ee'", [id]);
        expect(mail!.frontmatter).toMatchObject({ visibility: 'private', [PRIVATE_PENDING_KEY]: '' });
      }, 180_000);
    }

    for (const managed of [true, false]) {
      test(`Gmail, managed writes ${managed ? 'on' : 'off'}: the deleted page of mail from before the synced window is hidden when Gmail reports the mail and it is private now`, async () => {
        const id = `private-${++n}`;
        const dir = join(home, id);
        mkdirSync(dir);
        git(dir, 'init', '-q', '-b', 'main');
        git(dir, 'config', 'user.name', 'Test Example');
        git(dir, 'config', 'user.email', 'test@example.invalid');
        git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
        const list = join(home, `${id}.txt`);
        writeFileSync(list, 'alice@example.invalid\n');
        const config = { kind: 'google', g_account: OWNER, g_services: 'gmail', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN', g_history_days: 30, g_private_senders_file: list, federated: false };
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
        if (managed) {
          await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, id, dir));
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        let changed: string[] = [];
        const read: string[] = [];
        const message = (thread: string, from: string) => ({ id: `${thread}01`, threadId: thread, labelIds: ['INBOX'], internalDate: String(NOW - 60 * DAY), payload: { mimeType: 'text/plain',
          headers: [{ name: 'From', value: from }, { name: 'To', value: OWNER }, { name: 'Subject', value: 'Launch' }], body: { data: Buffer.from(SECRET).toString('base64url') } } });
        const fetchImpl = async (url: string) => {
          const { pathname } = new URL(url);
          if (pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
          if (pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId: '1' });
          if (pathname.endsWith('/users/me/messages')) return json({ messages: [] });
          if (pathname.endsWith('/users/me/history')) return json({ historyId: '2', history: changed.map(thread => ({ id: '2', messagesAdded: [{ message: { id: `${thread}01`, threadId: thread } }] })) });
          const thread = pathname.split('/').at(-1)!;
          read.push(thread);
          return json({ id: thread, messages: [message(thread, thread === '00aa' ? 'Alice Example <alice@example.invalid>' : 'Carol Example <carol@example.invalid>')] });
        };
        const sync = () => stderrOf(() => withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, () => runGoogleSync(engine, id, parseGoogleSourceConfig(config, dir), options, withGoogleAccount(fetchImpl as never, OWNER))));
        await sync();
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter,source_path,deleted_at)
          SELECT $1,'emails/'||t,'email','Mail '||t,$2,jsonb_build_object('type','email','thread_id',t,'participants',jsonb_build_array($3::text)),'emails/'||t||'.md',now() FROM unnest(ARRAY['00aa','00cc']) t`, [id, SECRET, OWNER]);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        changed = ['00aa', '00cc'];
        await sync();
        expect(read.sort()).toEqual(['00aa', '00cc']);
        expect(await engine.executeRaw("SELECT slug,frontmatter->>'visibility' AS visibility,deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 ORDER BY slug", [id]))
          .toEqual([{ slug: 'emails/00aa', visibility: 'private', deleted: true }, { slug: 'emails/00cc', visibility: null, deleted: true }]);
      }, 180_000);
    }

    for (const strict of [false, true]) {
      test(`managed writes on${strict ? ', canonical in Git' : ''}: reconcile settles the edited file of a page that waits; the page stays private, is finished by the next sync, and the notes are in the backup and the page's history`, async () => {
        const s = await start(slack(), true, { strict });
        appendFileSync(s.file!, NOTE);
        await s.turnPrivate();
        await s.sync(NOW + HOUR);
        const asCli = <T>(work: () => Promise<T>) => s.quietly(async () => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), work));
        const { preview } = await asCli(() => runReconcilePreview(engine, { source_id: s.id, slug: s.slug }));
        expect(preview.conflicts.map(conflict => conflict.path)).toEqual(['/compiled_truth']);
        const resolved = await asCli(() => runReconcilePreview(engine, { source_id: s.id, slug: s.slug, from: preview, decisions: [{ path: '/compiled_truth', action: 'take_file' }] } as never));
        const applied = await asCli(() => runReconcileApply(engine, { source_id: s.id, slug: s.slug, preview: resolved.preview, request_id: crypto.randomUUID() }));
        expect(applied.status).toBe('reconciled');
        expect(await s.shownTo(true)).toEqual([]);
        expect((await s.page()).compiled_truth).toContain(MINE);
        if (strict) expect(existsSync(s.file!)).toBe(false);
        else expect(readFileSync(s.file!, 'utf8')).toContain(MINE);
        if (!strict) expect(readFileSync(s.file!, 'utf8')).not.toContain(PRIVATE_PENDING_KEY);
        expect(git(s.dir!, 'log', '-p', '--all')).not.toContain(strict ? MINE : PRIVATE_PENDING_KEY);
        const [backup] = execFileSync('find', [home, '-name', String(applied.backup_reference)], { encoding: 'utf8' }).trim().split('\n');
        expect(Buffer.from((JSON.parse(readFileSync(backup!, 'utf8')) as { preview: { preimages: { file_base64: string } } }).preview.preimages.file_base64, 'base64').toString()).toContain(MINE);
        await s.sync(NOW + 2 * HOUR);
        expect(await s.shownTo(true)).toEqual([]);
        expect(PRIVATE_PENDING_KEY in (await s.page()).frontmatter).toBe(false);
        expect(await stored(s)).toContain(MINE);
        if (strict) expect(existsSync(s.file!)).toBe(false);
        else expect(readFileSync(s.file!, 'utf8')).toMatch(/^visibility: private$/m);
      }, 180_000);
    }
  });
}

for (const backend of testBackends()) registerSuite(backend);
