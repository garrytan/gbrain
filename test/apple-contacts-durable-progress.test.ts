/**
 * #13336: an apple-contacts source keeps what its cursor has already passed. A run that stops between two pages of
 * changes, or while it writes person-page facts, leaves those contacts' facts and identity reviews to the next run,
 * which works each person page out from one complete read of Contacts and the person pages as they are now; a run that
 * could not read or apply everything writes no person page; a fact the user ended stays ended; the weekly checkpoint
 * purge leaves held deletions and waiting reviews of a live source.
 * Synthetic helper and contacts. Real PGLite, and real Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { syncPersonFacts } from '../src/core/apple-contacts/person-facts.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import { appleContactsHelper } from '../src/core/apple/contacts-client.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { decisionId } from '../src/core/entities/identity-decisions.ts';
import { linkEntityIdentity, listEntityIdentities } from '../src/core/entity-identity.ts';
import { operationsByName } from '../src/core/operations.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { ContactsStub, STUB_TOKEN, type StubContact } from './helpers/apple-contacts-stub.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { completeBaselineSweep, createConnectorFixture, options } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const plain = (n: number): StubContact => ({ given_name: `Person${n}`, family_name: 'Sample', emails: [{ label: null, value: `person${n}@example.invalid` }] });
const DOWN = { status: 503, body: { code: 'unavailable' } };
const STATE_OPS = ['apple-contacts-identity-review', 'apple-contacts-pending-deletes'];

for (const backend of testBackends()) describe(`apple-contacts durable progress (${backend})`, () => {
  let home: string;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let stub: ContactsStub;
  let tokenFile: string;
  let n = 0;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-contacts-progress-'));
    if (backend === 'postgres') {
      const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = isolated.engine;
      close = isolated.close;
    } else {
      engine = await connectTemplateBrain(join(home, 'database'));
      close = () => engine.disconnect();
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO sources(id,name) VALUES('people-b','people-b') ON CONFLICT DO NOTHING");
    tokenFile = join(home, 'contacts-token.json');
    writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
  }, 180_000);
  afterAll(async () => { stub?.stop(); await close(); rmSync(home, { recursive: true, force: true }); });

  /** A source whose first run imported `contacts` plain contacts; later runs read one change per page. */
  async function syncedSource(contacts: number) {
    stub?.stop();
    stub = new ContactsStub().start();
    for (let i = 1; i <= contacts; i++) stub.upsert(`c${i}`, plain(i));
    const id = `contacts-${++n}`;
    const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)', [id, JSON.stringify(config)]);
    const cfg = parseAppleContactsSourceConfig(config);
    // A run on an engine of its own is a process of its own: its write loop ends with it instead of ticking on in later tests.
    const run = (opts: Partial<SyncOpts> = {}, on: BrainEngine = engine) => runAppleContactsSync(on, id, cfg, { ...options, ...opts } as SyncOpts,
      { helper: appleContactsHelper({ sourceId: id, cfg, token: STUB_TOKEN, sleep: async () => {} }), log: () => {} })
      .finally(() => on === engine ? undefined : stopPersistenceConsumer(on));
    await run();
    stub.pageSize = 1;
    return { id, run };
  }
  const person = (name: string, email: string, sourceId = 'default') => engine.putPage(`people/${name}-example`,
    { type: 'person', title: `${name} Example`, compiled_truth: 'Keeps notes here.', timeline: '', frontmatter: { email } } as never, { sourceId } as never);
  const worker = (name: string): StubContact => ({ given_name: name, family_name: 'Example', organization: 'Orchard Example', job_title: 'Grower', groups: ['Harbor Club'],
    emails: [{ label: null, value: `${name}@example.invalid` }] });
  const FACTS = ['Company: Orchard Example', 'Contacts group: Harbor Club', 'Job title: Grower'];
  const factsOf = async (sourceId: string) => (await engine.executeRaw<{ fact: string }>(
    'SELECT fact FROM facts WHERE source=$1 AND expired_at IS NULL', [`apple-contacts:${sourceId}`])).map(r => r.fact).sort();
  const livePages = async (sourceId: string) => (await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [sourceId])).length;
  /** Eight days with no run, then the purge the nightly cycle makes. */
  const idleWeek = async (sourceId: string) => {
    await engine.executeRaw("UPDATE op_checkpoints SET updated_at=now() - interval '8 days' WHERE fingerprint=$1", [sourceId]);
    await purgeStaleCheckpoints(engine);
  };
  /** The first page of changes is served; the second is refused through every retry. */
  const stopAfterFirstPage = async (run: () => Promise<unknown>) => {
    stub.queue = [null, DOWN, DOWN, DOWN, DOWN];
    await expect(run()).rejects.toMatchObject({ code: 'apple_contacts_unreachable' });
    stub.queue = [];
  };

  test('a run stopped between two pages leaves the first page\'s person facts to the next run', async () => {
    await person('blair', 'blair@example.invalid');
    const { id, run } = await syncedSource(5);
    stub.upsert('c-blair', worker('blair'));
    stub.upsert('c6', plain(6));
    await stopAfterFirstPage(run);
    expect(await factsOf(id)).toEqual([]);
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    stub.remove('c-blair');
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a run stopped twice keeps what both runs applied', async () => {
    await person('devon', 'devon@example.invalid');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-devon', worker('devon'));
    stub.upsert('c3', plain(3));
    stub.upsert('c4', plain(4));
    await stopAfterFirstPage(run);
    await stopAfterFirstPage(run);
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  test('a run stopped between two pages still lists a contact that matches two people', async () => {
    await person('casey', 'casey@example.invalid');
    await person('casey', 'casey@example.invalid', 'people-b');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-casey', worker('casey'));
    stub.upsert('c3', plain(3));
    await stopAfterFirstPage(run);
    await run();
    const status = await readSyncStatus(engine, id);
    expect(status.identity_reviews?.map(r => r.needs_human)).toEqual([true]);
  }, 60_000);

  for (const [how, name] of [['deletes', 'harper'], ['corrects the email of', 'hollis']] as const) test(`a contact that matched two people gets its facts once the owner ${how} one of them`, async () => {
    await person(name, `${name}@example.invalid`);
    await person(name, `${name}@example.invalid`, 'people-b');
    const { id, run } = await syncedSource(2);
    stub.upsert(`c-${name}`, worker(name));
    stub.upsert('c3', plain(3));
    await stopAfterFirstPage(run);
    await run();
    await run();
    expect(await factsOf(id)).toEqual([]);
    if (how === 'deletes') await engine.executeRaw("DELETE FROM pages WHERE slug=$1 AND source_id='people-b'", [`people/${name}-example`]);
    else await person(name, `${name}-corrected@example.invalid`, 'people-b');
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  test('a run cancelled while it writes person facts leaves the unwritten ones to the next run', async () => {
    await person('ellis', 'ellis@example.invalid');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-ellis', worker('ellis'));
    let stopped = false;
    const cancelling = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return (sql: string, params?: unknown[]) => {
        if (!stopped && sql.includes('gbrain_fact_fingerprint(c)')) { stopped = true; throw new DOMException('The run was cancelled.', 'AbortError'); }
        return target.executeRaw(sql, params);
      };
    } });
    await expect(run({}, cancelling)).rejects.toMatchObject({ name: 'AbortError' });
    expect(stopped).toBe(true);
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  /** An engine that fails the first statement `when` picks and every one after it: the run dies there, as when the process is killed. */
  const dying = (when: (sql: string, params: unknown[]) => boolean | Promise<boolean>) => {
    let died = false;
    return new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: string, params?: unknown[]) => {
        died ||= await when(sql, params ?? []);
        if (died) throw new Error('synthetic stop');
        return target.executeRaw(sql, params);
      };
    } });
  };
  const checkpointWrite = (sql: string) => sql.includes('op_checkpoints') && !sql.startsWith('SELECT');

  test('a contact deleted after a run died with its facts just written leaves none behind', async () => {
    await person('kim', 'kim@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-kim', worker('kim'));
    await expect(run({}, dying(async sql => checkpointWrite(sql) && (await factsOf(id)).length === FACTS.length))).rejects.toThrow('synthetic stop');
    expect(await factsOf(id)).toEqual(FACTS);
    stub.remove('c-kim');
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  for (const full of [false, true]) test(`a run that dies after it deleted a contact page still retires that contact's facts next time (${full ? 'full' : 'changes'})`, async () => {
    const name = full ? 'max' : 'lee';
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    stub.remove(`c-${name}`);
    await expect(run({ full }, dying(async () => await livePages(id) === 6))).rejects.toThrow('synthetic stop');
    expect(await livePages(id)).toBe(6);
    await run({ full });
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a person page one contact leaves takes the facts of the contact that matches it now, whichever is read first', async () => {
    await person('nina', 'nina@example.invalid');
    await person('otto', 'otto@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.pageSize = 500;
    stub.upsert('c-a', worker('nina'));
    await run();
    stub.upsert('c-b', { ...worker('nina'), organization: 'Quarry Example' });
    stub.upsert('c-a', worker('otto'));
    await run();
    const on = async (slug: string) => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source=$1 AND source_markdown_slug=$2 AND expired_at IS NULL', [`apple-contacts:${id}`, slug])).map(r => r.fact).sort();
    expect(await on('people/nina-example')).toEqual(['Company: Quarry Example', ...FACTS.slice(1)]);
    expect(await on('people/otto-example')).toEqual(FACTS);
  }, 60_000);

  test('retiring what a stopped run owed leaves a fact the user stated, and one from another source, with the same text', async () => {
    await person('perry', 'perry@example.invalid');
    const remember = (provenance: string, fact: string) => operationsByName.remember!.handler({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default',
      logger: { info: () => {}, warn: () => {}, error: () => {} } } as never, { fact, entity: 'people/perry-example', source_id: 'default', provenance, infer_entity: false });
    await remember('user: said on the phone', FACTS[0]!);
    await remember('apple-contacts:another-mac', FACTS[2]!);
    const { id, run } = await syncedSource(6);
    stub.upsert('c-perry', worker('perry'));
    await run();
    expect(await factsOf(id)).toEqual([FACTS[1]!]);
    stub.remove('c-perry');
    await expect(run({}, dying(async () => await livePages(id) === 6))).rejects.toThrow('synthetic stop');
    await run();
    const left = await engine.executeRaw<{ fact: string }>("SELECT fact FROM facts WHERE source_markdown_slug='people/perry-example' AND expired_at IS NULL ORDER BY fact");
    expect(left.map(r => r.fact)).toEqual([FACTS[0]!, FACTS[2]!]);
  }, 60_000);

  test('a contact the owner matched still gets its facts when the run that settles it dies before writing them', async () => {
    await person('quinn', 'quinn@example.invalid');
    await person('quinn', 'quinn@example.invalid', 'people-b');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-quinn', worker('quinn'));
    await run();
    await engine.executeRaw("DELETE FROM pages WHERE slug='people/quinn-example' AND source_id='people-b'");
    await expect(run({}, dying(sql => sql.includes('gbrain_fact_fingerprint(c)')))).rejects.toThrow('synthetic stop');
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  const ctxOf = () => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info: () => {}, warn: () => {}, error: () => {} } }) as never;
  const activeOn = async (slug: string) => (await engine.executeRaw<{ fact: string }>(
    'SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY fact', [slug])).map(r => r.fact);
  const factId = async (slug: string, fact: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_markdown_slug=$1 AND fact=$2 AND expired_at IS NULL', [slug, fact]))[0]!.id);
  const ended: Array<[string, (slug: string) => Promise<unknown>, string[]]> = [
    ['replaced', async slug => operationsByName.remember!.handler(ctxOf(), { fact: 'Company: Bakery Example', entity: slug, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(slug, FACTS[0]!) }), ['Company: Bakery Example']],
    ['withdrew', async slug => operationsByName.forget!.handler(ctxOf(), { id: await factId(slug, FACTS[0]!), source_id: 'default' }), []],
    ['purged', async slug => {
      const purge = { id: await factId(slug, FACTS[0]!), source_id: 'default' };
      const dry = await operationsByName.purge_fact!.handler(ctxOf(), { ...purge, dry_run: true }) as { confirm_token: string; expected_revision: string };
      await operationsByName.purge_fact!.handler(ctxOf(), { ...purge, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
    }, []],
  ];
  for (const [how, end, left] of ended) for (const full of [false, true]) test(`a contact fact the user ${how} is not written again while the contact says the same (${full ? 'full' : 'changes'})`, async () => {
    const name = `${how}-${full ? 'full' : 'changes'}`, slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(2);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await activeOn(slug)).toEqual(FACTS);
    await end(slug);
    const expected = [...left, FACTS[1]!, FACTS[2]!].sort();
    expect(await activeOn(slug)).toEqual(expected);
    await run({ full });
    await run({ full });
    expect(await activeOn(slug)).toEqual(expected);
    stub.upsert(`c-${name}`, { ...worker(name), job_title: 'Buyer' });
    await run();
    expect(await activeOn(slug)).toEqual([...left, FACTS[1]!, 'Job title: Buyer'].sort());
    expect(await factsOf(id)).toEqual([FACTS[1]!, 'Job title: Buyer']);
  }, 60_000);

  test('a fact line the user deleted from the page by hand stays out until a full read', async () => {
    await person('hal', 'hal@example.invalid');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-hal', worker('hal'));
    await run();
    const page = (await engine.getPage('people/hal-example', { sourceId: 'default' }))!;
    await engine.putPage('people/hal-example', { ...page, compiled_truth: page.compiled_truth.split('\n').filter(l => !l.includes(FACTS[0]!)).join('\n') } as never, { sourceId: 'default' } as never);
    await engine.executeRaw('DELETE FROM facts WHERE source=$1 AND fact=$2', [`apple-contacts:${id}`, FACTS[0]!]);
    await run();
    expect(await factsOf(id)).toEqual(FACTS.slice(1));
    await run({ full: true });
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  test('a contact with no facts read before one that has them leaves the page to the one that has them', async () => {
    await person('sage', 'sage@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.pageSize = 500;
    stub.upsert('c-empty', { given_name: 'Sage', family_name: 'Example', emails: [{ label: null, value: 'sage@example.invalid' }] });
    stub.upsert('c-sage', worker('sage'));
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    stub.remove('c-sage');
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a second contact of one person fills the page once the first is gone, and never beside it', async () => {
    await person('toby', 'toby@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.pageSize = 500;
    stub.upsert('c-toby', { ...worker('toby'), job_title: undefined });
    stub.upsert('c-toby-2', { ...worker('toby'), organization: 'Quarry Example' });
    await run();
    expect(await factsOf(id)).toEqual(FACTS.slice(0, 2));
    stub.remove('c-toby');
    await run();
    expect(await factsOf(id)).toEqual(['Company: Quarry Example', ...FACTS.slice(1)]);
  }, 60_000);

  test('an incomplete snapshot leaves the facts of a contact that moved to another person until a complete run', async () => {
    await person('ursa', 'ursa@example.invalid');
    await person('vito', 'vito@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.pageSize = 500;
    stub.upsert('c-ursa', worker('ursa'));
    await run();
    stub.upsert('c-ursa-2', { ...worker('ursa'), organization: 'Quarry Example' });
    await run();
    stub.upsert('c-ursa', worker('vito'));
    stub.full = false;
    await run({ full: true });
    expect(await activeOn('people/ursa-example')).toEqual(FACTS);
    stub.full = true;
    await run();
    await run({ full: true });
    expect(await activeOn('people/ursa-example')).toEqual(['Company: Quarry Example', ...FACTS.slice(1)]);
    expect(await activeOn('people/vito-example')).toEqual(FACTS);
    expect((await factsOf(id)).length).toBe(6);
  }, 60_000);

  test('a fact the user replaced is written again once the contact dropped everything and says it anew', async () => {
    await person('wynn', 'wynn@example.invalid');
    const { id, run } = await syncedSource(2);
    const only = { ...worker('wynn'), job_title: undefined, groups: [] };
    stub.upsert('c-wynn', only);
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Company: Bakery Example', entity: 'people/wynn-example', source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId('people/wynn-example', FACTS[0]!) });
    stub.upsert('c-wynn', { ...only, organization: undefined });
    await run();
    expect(await factsOf(id)).toEqual([]);
    stub.upsert('c-wynn', only);
    await run();
    expect(await factsOf(id)).toEqual([FACTS[0]!]);
  }, 60_000);

  for (const gone of ['contact', 'person'] as const) test(`a fact the user replaced stays replaced when the ${gone} page is deleted and restored`, async () => {
    const name = `abel-${gone}`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    const only = { ...worker(name), job_title: undefined, groups: [] };
    stub.upsert(`c-${name}`, only);
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Company: Bakery Example', entity: `people/${name}-example`, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(`people/${name}-example`, FACTS[0]!) });
    const [page] = gone === 'person' ? [{ slug: `people/${name}-example`, source_id: 'default' }]
      : await engine.executeRaw<{ slug: string; source_id: string }>("SELECT slug,source_id FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'=$2", [id, `c-${name}`]);
    await engine.softDeletePage(page!.slug, { sourceId: page!.source_id });
    await run();
    await engine.restorePage(page!.slug, { sourceId: page!.source_id });
    await run();
    expect(await activeOn(`people/${name}-example`)).toEqual(['Company: Bakery Example']);
  }, 60_000);

  test('a purged contact page stays away through a full read, and its group names leave the saved state', async () => {
    const { id, run } = await syncedSource(6);
    stub.upsert('c-orla', worker('orla'));
    await run();
    const [page] = await engine.executeRaw<{ slug: string; content_hash: string }>("SELECT slug,content_hash FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'='c-orla'", [id]);
    // As v0.60.881.0 wrote it: a page purged before an upgrade is recognized by this hash only.
    expect(page!.content_hash).toBe('6f3cc2f0d12eb63b6b9c93c17b57359a661c4c8d8bbca29251ca9135aa863070');
    await operationsByName.delete_page!.handler({ ...(ctxOf() as object), sourceId: id } as never, { slug: page!.slug, source_id: id, purge: true, expected_revision: (await engine.readPageSnapshot(page!.slug, { sourceId: id }))!.revision });
    await run({ full: true });
    await run();
    expect(await livePages(id)).toBe(6);
    const [state] = await engine.executeRaw<{ v: string }>("SELECT completed_keys::text AS v FROM op_checkpoints WHERE op='connector-db-cursor' AND completed_keys->0->'state'->'fps' ? 'c-orla'");
    expect(state!.v).not.toContain('Harbor Club');
  }, 60_000);

  for (const full of [false, true]) test(`a purged contact page holds back no other person's facts (${full ? 'full' : 'changes'})`, async () => {
    const gone = `odd-${full}`, other = `ola-${full}`;
    await person(gone, `${gone}@example.invalid`);
    await person(other, `${other}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${gone}`, worker(gone));
    await run();
    const [page] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'=$2", [id, `c-${gone}`]);
    await operationsByName.delete_page!.handler({ ...(ctxOf() as object), sourceId: id } as never, { slug: page!.slug, source_id: id, purge: true, expected_revision: (await engine.readPageSnapshot(page!.slug, { sourceId: id }))!.revision });
    stub.upsert(`c-${other}`, worker(other));
    await run({ full });
    expect(await activeOn(`people/${other}-example`)).toEqual(FACTS);
  }, 60_000);

  /** Everything a remote caller can read about one person page (with words, also what finds it), and every stored copy of its text. */
  const readable = async (slug: string, words?: string) => {
    const remote = { ...(ctxOf() as object), remote: true } as never;
    const out: unknown[] = [];
    for (const [op, params] of [['get_page', { slug }], ['search', { query: words }], ['recall', { entity: slug }], ['recall', { query: words }], ['get_versions', { slug }], ['get_timeline', { slug }]] as const) {
      if ('query' in params && !words) continue;
      out.push(await operationsByName[op]!.handler(remote, { ...params, ...(op === 'get_versions' ? {} : { source_id: 'default' }) }));
    }
    out.push(await engine.executeRaw("SELECT p.compiled_truth, p.timeline, v.compiled_truth AS old FROM pages p LEFT JOIN page_versions v ON v.page_id=p.id WHERE p.slug=$1", [slug]),
      await engine.executeRaw('SELECT c.chunk_text FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug=$1', [slug]), await engine.executeRaw('SELECT fact FROM facts WHERE source_markdown_slug=$1', [slug]));
    return JSON.stringify(out);
  };
  for (const how of ['fails', 'dies'] as const) test(`a group named after a number the contact no longer has never reaches the person page when the run ${how} after the contact page was written`, async () => {
    const name = `rhea-${how}`, slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, { ...worker(name), groups: ['Team 415 555 0142'], phones: [{ label: null, value: '+1 415 555 0142' }] });
    await run();
    expect(await factsOf(id)).toEqual([FACTS[0]!, FACTS[2]!]);
    const phones = async () => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'=$2 AND frontmatter ? 'phones'`, [id, `c-${name}`]))[0]!.n;
    stub.upsert(`c-${name}`, { ...worker(name), groups: [] });
    let failed = false;
    const once = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: string, params?: unknown[]) => {
        if (!failed && sql.includes('entity_identities') && await phones() === 0) { failed = true; throw new Error('synthetic failure'); }
        return target.executeRaw(sql, params);
      };
    } });
    if (how === 'fails') await run({}, once);
    else await expect(run({}, dying(async () => await phones() === 0))).rejects.toThrow('synthetic stop');
    expect(await phones()).toBe(0);
    for (let i = 0; i < 2; i++) {
      expect(await factsOf(id)).toEqual([FACTS[0]!, FACTS[2]!]);
      const seen = await readable(slug, 'Orchard Team');
      expect(seen).toContain('Orchard Example');
      expect(seen.replace(/[^0-9]/g, '')).not.toContain('4155550142');
      expect(seen).not.toContain('Contacts group');
      await run();
    }
  }, 60_000);

  for (const group of ['Team 415 555 0142', 'Sol Circle']) test(`a purged contact page that comes back in Contacts as it was gives its person page nothing (group ${group})`, async () => {
    const name = group === 'Sol Circle' ? 'sol' : 'sia', slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    const first = { ...worker(name), groups: [group], ...(group === 'Sol Circle' ? {} : { phones: [{ label: null, value: '+1 415 555 0142' }] }) };
    const { groups: _, phones: __, ...second } = { phones: [], ...first };
    stub.upsert(`c-${name}`, first);
    const card = async () => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'apple_contact_id'=$2", [id, `c-${name}`]))[0]!.slug;
    // The owner matches the contact only later, so its first version has written nothing on the person page.
    await person(name, `${name}-later@example.invalid`);
    await run();
    const page = await card();
    await operationsByName.delete_page!.handler({ ...(ctxOf() as object), sourceId: id } as never, { slug: page, source_id: id, purge: true, expected_revision: (await engine.readPageSnapshot(page, { sourceId: id }))!.revision });
    stub.upsert(`c-${name}`, second);
    await run();
    await person(name, `${name}@example.invalid`);
    stub.upsert(`c-${name}`, first);
    for (const full of [false, true, false]) {
      await run({ full });
      const seen = await readable(slug, group);
      expect(seen).not.toContain(`Contacts group: ${group}`);
      expect(seen.replace(/[^0-9]/g, '')).not.toContain('4155550142');
      expect(await factsOf(id)).toEqual([]);
    }
    stub.upsert(`c-${name}`, second);
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a contact that moved to another person gives neither of them its new facts when a step fails after its page was written', async () => {
    await person('tara', 'tara@example.invalid');
    await person('timo', 'timo@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-tara', worker('tara'));
    await run();
    stub.upsert('c-tara', { ...worker('timo'), given_name: 'tara', organization: 'Quarry Example', job_title: 'Buyer' });
    let failed = false;
    const moved = async () => (await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'='c-tara' AND frontmatter->>'role'='Buyer'`, [id])).length === 1;
    await run({}, new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: string, params?: unknown[]) => {
        if (!failed && sql.includes('entity_identities') && await moved()) { failed = true; throw new Error('synthetic failure'); }
        return target.executeRaw(sql, params);
      };
    } }));
    expect(failed).toBe(true);
    expect(await activeOn('people/tara-example')).toEqual(FACTS);
    expect(await activeOn('people/timo-example')).toEqual([]);
    await run({ full: true });
    expect(await activeOn('people/tara-example')).toEqual([]);
    expect(await activeOn('people/timo-example')).toEqual(['Company: Quarry Example', FACTS[1]!, 'Job title: Buyer']);
  }, 60_000);

  /** Everything the run may write. */
  const written = async (sourceId: string) => JSON.stringify([
    await engine.executeRaw('SELECT id,content_hash,deleted_at FROM pages ORDER BY id'), await engine.executeRaw('SELECT id,fact,expired_at FROM facts ORDER BY id'),
    await engine.executeRaw('SELECT id,entity_id FROM entity_identities ORDER BY id'), await engine.executeRaw("SELECT completed_keys->0->'state'->'cursor' AS c, fingerprint FROM op_checkpoints ORDER BY op, fingerprint"), sourceId], (_, v) => (typeof v === 'bigint' ? String(v) : v));
  for (const full of [false, true]) test(`a run that cannot read the country code writes nothing (${full ? 'full' : 'changes'})`, async () => {
    const name = full ? 'ugo' : 'ute', number = full ? '020 7946 0143' : '020 7946 0142';
    await engine.setConfig('identity.phone_country_code', '44');
    try {
      await engine.putPage(`people/${name}-example`, { type: 'person', title: `${name} Example`, compiled_truth: 'Keeps notes here.', timeline: '', frontmatter: { phone: number.replace('0', '+44 ') } } as never, { sourceId: 'default' } as never);
      const { id, run } = await syncedSource(6);
      stub.upsert(`c-${name}`, { ...worker(name), emails: [], phones: [{ label: null, value: number }], groups: ['Harbor Club', `Team ${number}`] });
      const before = await written(id);
      const unreadable = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'getConfig') return async (k: string) => { if (k === 'identity.phone_country_code') throw new Error('synthetic read failure'); return target.getConfig(k); };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      await expect(run({ full }, unreadable)).rejects.toThrow('synthetic read failure');
      expect(await written(id)).toBe(before);
      await run({ full });
      expect(await factsOf(id)).toEqual(FACTS);
      expect((await readable(`people/${name}-example`, 'Orchard Team')).includes('Team 0')).toBe(false);
    } finally { await engine.executeRaw("DELETE FROM config WHERE key='identity.phone_country_code'"); }
  }, 60_000);

  for (const how of ['stops halfway', 'does not end complete'] as const) test(`a read of every contact that ${how} changes no person page, and the next one does`, async () => {
    const name = how === 'stops halfway' ? 'veda' : 'vico', slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.pageSize = 4;
    stub.upsert(`c-${name}`, worker(name));
    await run();
    stub.upsert(`c-${name}`, { ...worker(name), organization: 'Quarry Example' });
    if (how === 'stops halfway') {
      stub.queue = [null, null, DOWN, DOWN, DOWN, DOWN];
      await expect(run()).rejects.toMatchObject({ code: 'apple_contacts_unreachable' });
      stub.queue = [];
    } else { stub.full = false; await run(); stub.full = true; }
    expect(await activeOn(slug)).toEqual(FACTS);
    await run();
    expect(await activeOn(slug)).toEqual(['Company: Quarry Example', ...FACTS.slice(1)]);
    expect((await factsOf(id)).length).toBe(3);
  }, 60_000);

  test('a change the helper left out of its history is applied from the read of every contact', async () => {
    await person('wade', 'wade@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.contacts.set('c-wade', worker('wade'));
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    stub.contacts.delete('c-wade');
    await run();
    expect(await livePages(id)).toBe(6);
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a second person page with the contact\'s email leaves the facts where they are and asks the owner', async () => {
    await person('xavi', 'xavi@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-xavi', worker('xavi'));
    await run();
    await person('xavi', 'xavi@example.invalid', 'people-b');
    stub.upsert('c1', { ...plain(1), nickname: 'One' });
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    expect((await readSyncStatus(engine, id)).identity_reviews?.map(r => r.needs_human)).toEqual([true]);
    await run();
    await engine.executeRaw("DELETE FROM pages WHERE slug='people/xavi-example' AND source_id='people-b'");
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    expect((await readSyncStatus(engine, id)).identity_reviews ?? []).toEqual([]);
  }, 60_000);

  test('a company, title or group with an @ or seven or more digits never reaches a person page; one an earlier gbrain wrote comes off', async () => {
    await person('yara', 'yara@example.invalid');
    const { id, run } = await syncedSource(6);
    const said = { ...worker('yara'), organization: 'desk＠example.invalid', job_title: 'Ext ٤١٥٥٥٥٠١٤٢', groups: ['Harbor Club', 'Class 20261222', 'Class 2026', 'ask yara @ home'] };
    stub.upsert('c-yara', said);
    await run();
    expect(await factsOf(id)).toEqual(['Contacts group: Class 2026', FACTS[1]!]);
    await operationsByName.forget!.handler(ctxOf(), { id: await factId('people/yara-example', FACTS[1]!), source_id: 'default' });
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Contacts group: Class 20261222', entity: 'people/yara-example', source_id: 'default', provenance: `apple-contacts:${id}`, infer_entity: false });
    await asBefore(id, 'c-yara', null);
    await run();
    await run();
    expect(await factsOf(id)).toEqual(['Contacts group: Class 2026']);
  }, 60_000);

  test('one person page that cannot be written leaves the others written, and the next run finishes it', async () => {
    await person('zora', 'zora@example.invalid');
    await person('zuri', 'zuri@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-zora', worker('zora'));
    stub.upsert('c-zuri', worker('zuri'));
    let failed = false;
    const result = await run({}, new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'readPageSnapshot') return typeof value === 'function' ? value.bind(target) : value;
      return async (slug: string, opts: never) => { if (!failed && slug === 'people/zora-example') { failed = true; throw new Error('synthetic failure'); } return target.readPageSnapshot(slug, opts); };
    } }));
    expect(result.status).toBe('partial');
    expect(await activeOn('people/zora-example')).toEqual([]);
    expect(await activeOn('people/zuri-example')).toEqual(FACTS);
    await run();
    expect((await factsOf(id)).length).toBe(6);
  }, 60_000);

  test('after a slow read of every contact the next ones are spaced out, changes still arrive, and doctor shows the time', async () => {
    await person('abby', 'abby@example.invalid');
    const { id, run } = await syncedSource(6);
    let clock = Date.now(), slow = 0;
    const [source] = await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id=$1', [id]);
    const cfg = parseAppleContactsSourceConfig(source!.config);
    const helper = appleContactsHelper({ sourceId: id, cfg, token: STUB_TOKEN, sleep: async () => {} });
    const lines: string[] = [];
    const at = (opts: Partial<SyncOpts> = {}) => runAppleContactsSync(engine, id, cfg, { ...options, ...opts } as SyncOpts,
      { helper: { changes: async (cursor, signal) => { if (cursor === null) clock += slow; return helper.changes(cursor, signal); } }, now: () => clock, log: l => lines.push(l) });
    const check = async () => (await import('../src/commands/doctor/checks/apple-contacts-read.ts')).appleContactsFullReadCheck(engine, [id]);
    stub.pageSize = 500;
    await at();
    expect(await check()).toMatchObject({ status: 'ok' });
    slow = 12_000;
    await at();
    expect(await check()).toMatchObject({ status: 'warn', message: expect.stringContaining('12.0 s') });
    stub.upsert('c-abby', worker('abby'));
    clock += 30 * 60_000;
    stub.requests = [];
    await at();
    expect(stub.requests.length).toBe(1);
    expect(await livePages(id)).toBe(7);
    expect(await factsOf(id)).toEqual([]);
    expect(lines.join('\n')).toContain('person pages are next updated after');
    clock += 7 * 60_000;
    slow = 1_000;
    await at();
    expect(await factsOf(id)).toEqual(FACTS);
    expect(await check()).toMatchObject({ status: 'ok' });
  }, 60_000);

  for (const now of ['nobody', 'someone else'] as const) test(`a contact the owner linked by hand gives its person page facts only while it matches (it now matches ${now})`, async () => {
    const name = now === 'nobody' ? 'tess' : 'thea';
    await person(name, `${name}@example.invalid`);
    await person(`${name}-other`, `${name}-other@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await activeOn(`people/${name}-example`)).toEqual(FACTS);
    const byHand = await engine.executeRaw(`UPDATE entity_identities SET established_by='dedupe:confirm' WHERE entity_id IN (SELECT e.entity_id FROM entity_identities e JOIN pages p ON p.id=e.page_id WHERE p.source_id=$1 AND p.frontmatter->>'apple_contact_id'=$2) RETURNING page_id`, [id, `c-${name}`]);
    expect(byHand.length).toBe(2);
    stub.upsert(`c-${name}`, { ...worker(name), job_title: 'Buyer' });
    await run();
    expect(await activeOn(`people/${name}-example`)).toEqual([FACTS[0]!, FACTS[1]!, 'Job title: Buyer']);
    stub.upsert(`c-${name}`, { ...worker(name), organization: 'Quarry Example', emails: [{ label: null, value: now === 'nobody' ? `${name}-new@example.invalid` : `${name}-other@example.invalid` }] });
    await run();
    expect(await activeOn(`people/${name}-example`)).toEqual([]);
    expect(await activeOn(`people/${name}-other-example`)).toEqual(now === 'nobody' ? [] : ['Company: Quarry Example', ...FACTS.slice(1)]);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await activeOn(`people/${name}-example`)).toEqual(FACTS);
    expect(await activeOn(`people/${name}-other-example`)).toEqual([]);
  }, 60_000);

  for (const full of [false, true]) test(`a contact the owner linked by hand waits for nobody although two people match it, and the sync goes on (${full ? 'full' : 'changes'})`, async () => {
    const name = full ? 'wanda' : 'zeno', next = `${name}-next`;
    await person(name, `${name}@example.invalid`);
    await person(`${name}-other`, `${name}@example.invalid`, 'people-b');
    await person(next, `${next}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect((await readSyncStatus(engine, id)).identity_reviews?.length).toBe(1);
    const [page] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'=$2", [id, `c-${name}`]);
    const entityId = `person-${name}-by-hand`;
    await linkEntityIdentity(engine, { entityId, slug: page!.slug, sourceId: id, establishedBy: 'manual', canonical: false });
    stub.upsert(`c-${next}`, worker(next));
    await run({ full });
    expect((await readSyncStatus(engine, id)).identity_reviews ?? []).toEqual([]);
    expect(await activeOn(`people/${next}-example`)).toEqual(FACTS);
    stub.upsert(`c-${name}`, { ...worker(name), job_title: 'Buyer' });
    await run({ full });
    expect((await readSyncStatus(engine, id)).identity_reviews ?? []).toEqual([]);
    expect((await listEntityIdentities(engine, { slug: page!.slug, slugSourceId: id })).find(m => m.slug === page!.slug)?.entity_id).toBe(entityId);
  }, 60_000);

  for (const full of [false, true]) test(`facts another gbrain version took off a page two contacts match come back (${full ? 'full' : 'changes'})`, async () => {
    const name = full ? 'ulla' : 'yves', slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert('c-first', worker(name));
    await run();
    stub.upsert('c-second', { ...worker(name), organization: 'Quarry Example', job_title: 'Advisor', groups: [] });
    await run();
    expect(await activeOn(slug)).toEqual(FACTS);
    await syncPersonFacts(engine, id, { source_id: 'default', slug }, ['Company: Quarry Example', 'Job title: Advisor'], () => {});
    expect(await activeOn(slug)).toEqual(['Company: Quarry Example', 'Job title: Advisor']);
    await run({ full });
    expect(await activeOn(slug)).toEqual(FACTS);
    await operationsByName.forget!.handler(ctxOf(), { id: await factId(slug, FACTS[1]!), source_id: 'default' });
    await syncPersonFacts(engine, id, { source_id: 'default', slug }, [], () => {});
    await run({ full });
    expect(await activeOn(slug)).toEqual([FACTS[0]!, FACTS[2]!]);
  }, 60_000);

  for (const away of [false, true]) test(`facts a run took off before it died come back once the person matches again (${away ? 'a run in between' : 'at once'})`, async () => {
    const name = away ? 'xiomar' : 'ysolde', slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Job title: Baker', entity: slug, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(slug, FACTS[2]!) });
    const left = await factsOf(id);
    expect(left).toEqual([FACTS[0]!, FACTS[1]!]);
    await person(name, `${name}-new@example.invalid`);
    await expect(run({ full: true }, dying(async sql => checkpointWrite(sql) && !(await factsOf(id)).length))).rejects.toThrow('synthetic stop');
    expect(await factsOf(id)).toEqual([]);
    if (away) await run();
    await person(name, `${name}@example.invalid`);
    await run();
    expect(await factsOf(id)).toEqual(left);
    await run({ full: true });
    expect(await factsOf(id)).toEqual(left);
  }, 60_000);

  for (const how of ['fails', 'is skipped'] as const) test(`facts a run replaced on a page that then ${how} come back when the contact says them again`, async () => {
    const name = how === 'fails' ? 'rhys' : 'soren', slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await activeOn(slug)).toEqual(FACTS);
    stub.upsert(`c-${name}`, { ...worker(name), organization: 'Quarry Example', job_title: 'Advisor' });
    let reads = 0;
    await run({}, new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'readPageSnapshot') return typeof value === 'function' ? value.bind(target) : value;
      return async (at: string, opts: never) => {
        if (at !== slug || !(await activeOn(slug)).includes('Company: Quarry Example') || reads++) return target.readPageSnapshot(at, opts);
        if (how === 'fails') throw new Error('synthetic failure');
        return null;
      };
    } }));
    expect(reads).toBeGreaterThan(0);
    expect(await activeOn(slug)).toEqual(expect.arrayContaining(['Company: Quarry Example', FACTS[2]!]));
    expect(await activeOn(slug)).not.toContain(FACTS[0]!);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect((await activeOn(slug)).sort()).toEqual([...FACTS].sort());
    expect((await factsOf(id)).sort()).toEqual([...FACTS].sort());
  }, 60_000);

  test('a fact line the user deleted by hand stays out although the contact had stopped saying it once before', async () => {
    await person('odile', 'odile@example.invalid');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-odile', worker('odile'));
    await run();
    stub.upsert('c-odile', { ...worker('odile'), organization: '' });
    await run();
    expect(await factsOf(id)).toEqual(FACTS.slice(1));
    stub.upsert('c-odile', worker('odile'));
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    await engine.executeRaw('DELETE FROM facts WHERE source=$1 AND fact=$2 AND expired_at IS NULL', [`apple-contacts:${id}`, FACTS[0]!]);
    await run();
    expect(await factsOf(id)).toEqual(FACTS.slice(1));
    stub.upsert('c-odile', { ...worker('odile'), nickname: 'Odie' });
    await run();
    expect(await factsOf(id)).toEqual(FACTS.slice(1));
  }, 60_000);

  /** Drop one path of the saved state that knows this contact; how many states had it. */
  const dropState = async (contact: string, ...path: string[]) => (await engine.executeRaw(
    "UPDATE op_checkpoints SET completed_keys=completed_keys #- $2::text[] WHERE op='connector-db-cursor' AND completed_keys->0->'state'->'fps' ? $1 AND completed_keys #> $2::text[] IS NOT NULL RETURNING op", [contact, ['0', 'state', ...path]])).length;
  /** The source's saved state and pages as gbrain wrote them before #13336: no applied facts, a holder row. */
  const asBefore = async (sourceId: string, contact: string, holders: Record<string, string> | null) => {
    for (const key of ['facts', 'facts_at']) expect(await dropState(contact, key)).toBe(1);
    if (holders) await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('apple-contacts-person-facts',$1,$2::text::jsonb)`, [sourceId, JSON.stringify([holders])]);
  };
  const factRows = (sourceId: string) => engine.executeRaw('SELECT id,fact,expired_at,valid_until,superseded_by FROM facts WHERE source=$1 ORDER BY id', [`apple-contacts:${sourceId}`]);
  for (const holder of [true, false]) test(`the first run over an earlier gbrain's facts changes nothing that is right (${holder ? 'holder recorded' : 'holder purged'})`, async () => {
    const name = holder ? 'uma' : 'vera';
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(12);
    stub.pageSize = 500;
    stub.upsert(`c-${name}`, worker(name));
    await run();
    stub.upsert(`c-${name}-2`, { ...worker(name), organization: 'Quarry Example' });
    await run();
    await engine.executeRaw("UPDATE facts SET expired_at=now() WHERE source=$1 AND fact=$2", [`apple-contacts:${id}`, FACTS[2]!]);
    await asBefore(id, `c-${name}`, holder ? { [`default\tpeople/${name}-example`]: `c-${name}` } : null);
    const before = await factRows(id);
    await run();
    await run();
    expect(await factRows(id)).toEqual(before);
    stub.remove(`c-${name}`);
    stub.remove(`c-${name}-2`);
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('the first run over an earlier gbrain\'s facts finishes a change that gbrain lost', async () => {
    await person('wren', 'wren@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-wren', worker('wren'));
    await run();
    await asBefore(id, 'c-wren', { 'default\tpeople/wren-example': 'c-wren' });
    // That gbrain wrote the contact page and stopped before the person page; the change history is past it.
    await engine.executeRaw(`UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{company}','"Quarry Example"') WHERE source_id=$1 AND frontmatter->>'apple_contact_id'='c-wren'`, [id]);
    stub.contacts.set('c-wren', { ...worker('wren'), organization: 'Quarry Example' });
    await run();
    expect(await factsOf(id)).toEqual(['Company: Quarry Example', ...FACTS.slice(1)]);
  }, 60_000);

  for (const how of ['ends', 'stops first'] as const) test(`what changes in Contacts just before the first run after an upgrade reaches the person pages (the run ${how})`, async () => {
    const old = `yara-${how[0]}`, late = `yoko-${how[0]}`;
    for (const name of [old, late]) await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${old}`, worker(old));
    stub.upsert(`c-${late}`, { ...worker(late), emails: [{ label: null, value: `${late}-before@example.invalid` }] });
    await run();
    await asBefore(id, `c-${old}`, { [`default\tpeople/${old}-example`]: `c-${old}` });
    stub.upsert(`c-${old}`, { ...worker(old), groups: ['Harbor Club', 'Reef Club'] });
    stub.upsert(`c-${late}`, worker(late));
    stub.upsert('c7', plain(7));
    if (how === 'stops first') {
      stub.queue = [null, null, DOWN, DOWN, DOWN, DOWN];
      await expect(run()).rejects.toMatchObject({ code: 'apple_contacts_unreachable' });
      stub.queue = [];
    }
    await run();
    expect(await activeOn(`people/${old}-example`)).toEqual([FACTS[0]!, FACTS[1]!, 'Contacts group: Reef Club', FACTS[2]!]);
    expect(await activeOn(`people/${late}-example`)).toEqual(FACTS);
  }, 60_000);

  for (const how of ['ends', 'stops first'] as const) test(`a contact an earlier gbrain listed for the owner gets its facts when it is settled before the first run after an upgrade (the run ${how})`, async () => {
    const name = `zelda-${how[0]}`;
    for (const source of ['default', 'people-b']) await person(name, `${name}@example.invalid`, source);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await factsOf(id)).toEqual([]);
    await asBefore(id, `c-${name}`, null);
    await engine.softDeletePage(`people/${name}-example`, { sourceId: 'people-b' });
    if (how === 'stops first') {
      stub.full = false;
      await expect(run({}, dying(async () => (await readSyncStatus(engine, id)).identity_reviews === undefined))).rejects.toThrow('synthetic stop');
      expect(await factsOf(id)).toEqual([]);
      stub.full = true;
    }
    await run();
    expect(await activeOn(`people/${name}-example`)).toEqual(FACTS);
  }, 60_000);

  test('a contact settled before the first run after an upgrade gets its facts on the next run when its page changes during that one', async () => {
    const slug = 'people/zadie-example';
    for (const source of ['default', 'people-b']) await person('zadie', 'zadie@example.invalid', source);
    const { id, run } = await syncedSource(6);
    stub.upsert('c-zadie', worker('zadie'));
    await run();
    await asBefore(id, 'c-zadie', null);
    await engine.softDeletePage(slug, { sourceId: 'people-b' });
    let skipped = 0;
    await run({}, new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'readPageSnapshot') return typeof value === 'function' ? value.bind(target) : value;
      return async (at: string, opts: never) => at === slug && !skipped++ ? null : target.readPageSnapshot(at, opts);
    } }));
    expect(skipped).toBe(1);
    expect(await factsOf(id)).toEqual([]);
    await run();
    expect(await activeOn(slug)).toEqual(FACTS);
  }, 60_000);

  test('a contact an earlier gbrain lists between two unfinished runs after an upgrade gets its facts once it is settled', async () => {
    const both = async (name: string) => { for (const source of ['default', 'people-b']) await person(name, `${name}@example.invalid`, source); };
    await both('zephyr');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-zephyr', worker('zephyr'));
    await run();
    await asBefore(id, 'c-zephyr', null);
    stub.full = false;
    await run();
    await both('zandra');
    stub.upsert('c-zandra', worker('zandra'));
    await run();
    // As that gbrain leaves it: listed for the owner, with nothing owed.
    expect(await dropState('c-zandra', 'deferred')).toBe(1);
    await engine.softDeletePage('people/zandra-example', { sourceId: 'people-b' });
    stub.full = true;
    await run();
    expect(await activeOn('people/zandra-example')).toEqual(FACTS);
  }, 60_000);

  test('what the owner replaced stays replaced when a contact that waited is settled before the first run after an upgrade', async () => {
    const slug = 'people/zinnia-example';
    await person('zinnia', 'zinnia@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-zinnia', worker('zinnia'));
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Job title: Baker', entity: slug, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(slug, FACTS[2]!) });
    await person('zinnia', 'zinnia@example.invalid', 'people-b');
    await run();
    expect((await readSyncStatus(engine, id)).identity_reviews?.map(r => r.needs_human)).toEqual([true]);
    await asBefore(id, 'c-zinnia', { [`default\t${slug}`]: 'c-zinnia' });
    await engine.softDeletePage(slug, { sourceId: 'people-b' });
    await run();
    expect(await activeOn(slug)).toEqual([FACTS[0]!, FACTS[1]!, 'Job title: Baker'].sort());
  }, 60_000);

  for (const how of ['the next run', '--full'] as const) test(`facts an earlier gbrain took off before the upgrade come back with ${how}, and what the owner replaced does not`, async () => {
    const full = how === '--full', name = full ? 'zeke' : 'zola', slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Job title: Baker', entity: slug, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(slug, FACTS[2]!) });
    const left = await activeOn(slug);
    // That gbrain took a waiting contact's facts off its page.
    if (!full) {
      await person(name, `${name}@example.invalid`, 'people-b');
      await run();
      expect((await readSyncStatus(engine, id)).identity_reviews?.map(r => r.needs_human)).toEqual([true]);
    }
    await syncPersonFacts(engine, id, { source_id: 'default', slug }, [], () => {});
    expect(await factsOf(id)).toEqual([]);
    await asBefore(id, `c-${name}`, null);
    if (full) await run(); else await engine.softDeletePage(slug, { sourceId: 'people-b' });
    await run({ full });
    expect(await activeOn(slug)).toEqual(left);
    await run({ full: true });
    expect(await activeOn(slug)).toEqual(left);
  }, 60_000);

  const saved: Array<[full: boolean, taken: boolean, copy: string, where: 'the person' | 'no entity' | 'no page or entity']> = [
    [false, true, '', 'the person'], [false, true, '.', 'the person'], [false, false, '.', 'the person'], [true, true, '', 'the person'], [true, true, '.', 'the person'],
    [false, true, '', 'no entity'], [false, false, '', 'no entity'], [true, true, '', 'no entity'], [true, false, '', 'no entity'], [true, true, '', 'no page or entity'], [true, false, '', 'no page or entity'],
  ];
  for (const [i, [full, taken, copy, where]] of saved.entries()) test(`a company the owner saved ("${FACTS[0]}${copy}", for ${where}${taken ? ', after an earlier gbrain took it off' : ''}) and replaced stays replaced with ${full ? '--full' : 'the next run'}`, async () => {
    const name = `zubin-${i}`, slug = `people/${name}-example`, company = `Company: Orchard Example ${i}`;
    const said = { source_id: 'default', provenance: 'user: said on the phone', infer_entity: false };
    const second = () => person(name, `${name}@example.invalid`, 'people-b');
    let id = 0;
    const save = async () => {
      ({ id } = await operationsByName.remember!.handler(ctxOf(), { ...said, fact: company + copy, ...(where === 'the person' ? { entity: slug } : {}) }) as { id: number });
      if (where === 'no page or entity') await engine.executeRaw('UPDATE facts SET source_markdown_slug=NULL,row_num=NULL WHERE id=$1', [id]);
      expect(await engine.executeRaw('SELECT entity_slug,source_markdown_slug FROM facts WHERE id=$1', [id])).toEqual([where === 'the person' ? { entity_slug: slug, source_markdown_slug: slug }
        : { entity_slug: null, source_markdown_slug: where === 'no entity' ? 'memory/unattributed' : null }]);
    };
    await person(name, `${name}@example.invalid`);
    if (!full && !taken) await second();
    if (full && !taken) await save();
    const source = await syncedSource(6);
    stub.upsert(`c-${name}`, { ...worker(name), organization: `Orchard Example ${i}` });
    await source.run();
    if (taken && !full) { await second(); await source.run(); }
    if (taken) await syncPersonFacts(engine, source.id, { source_id: 'default', slug }, [], () => {});
    if (!full || taken) await save();
    await asBefore(source.id, `c-${name}`, null);
    if (full) await source.run();
    await operationsByName.remember!.handler(ctxOf(), { ...said, entity: slug, fact: 'Company: Bakery Example', replaces: Number(id) });
    if (!full) await engine.softDeletePage(slug, { sourceId: 'people-b' });
    for (let round = 0; round < 2; round++) {
      await source.run({ full });
      expect(await activeOn(slug)).toEqual(['Company: Bakery Example', ...FACTS.slice(1)]);
    }
  }, 60_000);

  for (const record of ['kept', 'none', 'holder'] as const) test(`a contact page the user deleted leaves the facts on the person page while the contact exists (record: ${record})`, async () => {
    const name = `xena-${record}`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    const [page] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'=$2", [id, `c-${name}`]);
    if (record !== 'kept') await asBefore(id, `c-${name}`, record === 'holder' ? { [`default\tpeople/${name}-example`]: `c-${name}` } : null);
    await engine.softDeletePage(page!.slug, { sourceId: id });
    stub.upsert('c1', { ...plain(1), nickname: 'One' });
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    stub.remove(`c-${name}`);
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('rows an earlier gbrain left behind for a deleted contact come off on the next run', async () => {
    await person('ximo', 'ximo@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-ximo', worker('ximo'));
    await run();
    await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'='c-ximo'", [id]);
    await asBefore(id, 'c-ximo', null);
    expect(await dropState('c-ximo', 'fps', 'c-ximo')).toBe(1);
    stub.contacts.delete('c-ximo');
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a contact deleted before the contacts folder setting changed still takes its facts off the person page', async () => {
    await person('yuri', 'yuri@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-yuri', worker('yuri'));
    await run();
    stub.remove('c-yuri');
    await expect(run({}, dying(async () => await livePages(id) === 6))).rejects.toThrow('synthetic stop');
    await engine.executeRaw(`UPDATE sources SET config=jsonb_set(config,'{ac_contacts_dir}','"contacts/mac"') WHERE id=$1`, [id]);
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a run with nothing changed writes no page, fact, link, review or write request', async () => {
    await person('zane', 'zane@example.invalid');
    await person('zed', 'zed@example.invalid');
    await person('zed', 'zed@example.invalid', 'people-b');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-zane', worker('zane'));
    stub.upsert('c-zed', worker('zed'));
    await run();
    const rows = async () => ({
      pages: await engine.executeRaw('SELECT id,updated_at,content_hash FROM pages ORDER BY id'), facts: await engine.executeRaw('SELECT id,expired_at,superseded_by FROM facts ORDER BY id'),
      links: await engine.executeRaw('SELECT id,entity_id,established_at FROM entity_identities ORDER BY id'),
      reviews: await engine.executeRaw("SELECT fingerprint,updated_at FROM op_checkpoints WHERE op='apple-contacts-identity-review' ORDER BY fingerprint"),
      requests: await engine.executeRaw('SELECT count(*)::int AS n FROM persistence_requests'),
    });
    const before = await rows();
    expect(before.reviews.some(r => (r as { fingerprint: string }).fingerprint === id)).toBe(true);
    let perPage = 0;
    const counting = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return (sql: string, params?: unknown[]) => { if (sql.includes('gbrain_fact_fingerprint')) perPage++; return target.executeRaw(sql, params); };
    } });
    await run({}, counting);
    expect(perPage).toBe(0);
    expect(await rows()).toEqual(before);
  }, 60_000);

  test('a tag someone put on the contact page never becomes a Contacts group', async () => {
    await person('riley', 'riley@example.invalid');
    await person('riley', 'riley@example.invalid', 'people-b');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-riley', worker('riley'));
    await run();
    const [page] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'='c-riley'", [id]);
    await engine.addTag(page!.slug, 'private-note', { sourceId: id });
    await engine.executeRaw("DELETE FROM pages WHERE slug='people/riley-example' AND source_id='people-b'");
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  /** The three moments between reading who a person page is and saving a fact on it, by a statement each runs. */
  const moments: Array<[string, string]> = [
    ['right after the pages were read', 'gbrain_fact_fingerprint(c)'],
    ['after the page was looked at again', "config->>'role' AS role FROM sources WHERE id=$1"],
    ['while the fact is being saved', "key IN ('embedding_model','embedding_dimensions')"],
  ];
  for (const [i, [when, statement]] of moments.entries()) for (const changed of [false, true]) test(`a person whose email is corrected ${when} never gets the facts of the contact it no longer is (${changed ? 'contact changed' : 'nothing changed'})`, async () => {
    const quin = `quin-${i}-${changed}`, actual = `actual-${i}-${changed}`, slug = `people/${quin}-example`;
    await person(quin, `${quin}@example.invalid`);
    const { id, run } = await syncedSource(6);
    const contact = { ...worker('shared'), emails: [{ label: null, value: `shared-${i}-${changed}@example.invalid` }] };
    stub.upsert('c-shared', contact);
    await run();
    await person(quin, contact.emails[0]!.value);
    if (changed) stub.upsert('c-shared', { ...contact, nickname: 'Shared' });
    let onPage = null as string[] | null, reading = false;
    // On the engine itself: a save can also run in the write loop an earlier test's engine started.
    const executeRaw = engine.executeRaw;
    engine.executeRaw = async function (this: BrainEngine, sql: string, params?: unknown[], ...rest: unknown[]) {
      if (this !== engine) return Reflect.apply(executeRaw, this, [sql, params, ...rest]);
      reading ||= sql.includes('gbrain_fact_fingerprint(c)');
      if (reading && !onPage && sql.includes(statement)) {
        onPage = [];
        onPage = await activeOn(slug);
        await person(quin, `${quin}@example.invalid`);
        await person(actual, contact.emails[0]!.value);
      }
      return Reflect.apply(executeRaw, engine, [sql, params, ...rest]);
    } as typeof engine.executeRaw;
    try { await run(); } finally { engine.executeRaw = executeRaw; }
    expect(onPage).toEqual([]);
    expect(await activeOn(slug)).toEqual([]);
    await run();
    expect(await activeOn(`people/${actual}-example`)).toEqual(FACTS);
    expect(await readable(slug)).not.toContain('Orchard Example');
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  for (const [i, act] of ['says the contact is someone else', 'purges the contact page'].entries()) test(`a person page gets nothing when the owner ${act} while its facts are worked out`, async () => {
    const name = `ines-${i}`, slug = `people/${name}-example`;
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    await person(name, `${name}@example.invalid`);
    const [card] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND frontmatter->>'apple_contact_id'=$2", [id, `c-${name}`]);
    let acted = false;
    const acting = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: string, params?: unknown[]) => {
        if (!acted && sql.includes('gbrain_fact_fingerprint(c)')) {
          acted = true;
          const members = [{ source_id: 'default', slug }, { source_id: id, slug: card!.slug }];
          if (i === 0) await engine.applyIdentityDecisions({ upsert: [{ decision_id: decisionId(members), verdict: 'different', members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner', origin: 'database', home_source_id: null, git_blob: null }] });
          else await operationsByName.delete_page!.handler({ ...(ctxOf() as object), sourceId: id } as never, { slug: card!.slug, source_id: id, purge: true, expected_revision: (await engine.readPageSnapshot(card!.slug, { sourceId: id }))!.revision });
        }
        return target.executeRaw(sql, params);
      };
    } });
    await run({}, acting);
    expect(acted).toBe(true);
    for (let again = 0; again < 2; again++) {
      expect(await readable(slug)).not.toContain('Orchard Example');
      await run();
    }
  }, 60_000);

  test('a run that saved the first of a person\'s facts before the page changed finishes them next time, or takes them off', async () => {
    for (const leaves of [false, true]) {
      const name = `half-${leaves}`, slug = `people/${name}-example`;
      await person(name, `${name}@example.invalid`);
      const { run } = await syncedSource(6);
      stub.upsert(`c-${name}`, worker(name));
      let saved = false;
      const changing = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== 'readPageSnapshot') return typeof value === 'function' ? value.bind(target) : value;
        return async (...args: Parameters<BrainEngine['readPageSnapshot']>) => {
          if (args[0] === slug && !saved && (await activeOn(slug)).length === 1) {
            saved = true;
            if (leaves) await engine.executeRaw("UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{email}','\"moved@example.invalid\"') WHERE slug=$1", [slug]);
            else await engine.executeRaw("UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{phone}','\"+1 415 555 0199\"') WHERE slug=$1", [slug]);
          }
          return target.readPageSnapshot(...args);
        };
      } });
      await run({}, changing);
      expect(saved).toBe(true);
      expect((await activeOn(slug)).length).toBe(1);
      await run();
      expect(await activeOn(slug)).toEqual(leaves ? [] : FACTS);
    }
  }, 60_000);

  test('the record an earlier gbrain keeps of who filled a page is gone after each run', async () => {
    await person('yael', 'yael@example.invalid');
    const { id, run } = await syncedSource(6);
    const left = () => engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='apple-contacts-person-facts' AND fingerprint=$1", [id]);
    stub.upsert('c-yael', worker('yael'));
    await run();
    await asBefore(id, 'c-yael', { 'default\tpeople/yael-example': 'c-yael' });
    // The contact becomes someone else and another one takes its place: by the old record that gbrain would take off the other's facts.
    stub.upsert('c-yael', { ...worker('yael'), emails: [{ label: null, value: 'yael-elsewhere@example.invalid' }] });
    stub.upsert('c-yael-2', { ...worker('yael'), organization: 'Quarry Example' });
    await run();
    expect(await factsOf(id)).toEqual(['Company: Quarry Example', ...FACTS.slice(1)]);
    expect(await left()).toEqual([]);
    await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('apple-contacts-person-facts',$1,'[{"default\\tpeople/yael-example":"c-yael"}]'::jsonb)`, [id]);
    await run();
    expect(await left()).toEqual([]);
  }, 60_000);

  test('a purged fact holds back no other fact of that person in a full read', async () => {
    await person('zora', 'zora@example.invalid');
    const { id, run } = await syncedSource(6);
    stub.upsert('c-zora', worker('zora'));
    await run();
    await ended[2]![1]('people/zora-example');
    stub.upsert('c-zora', { ...worker('zora'), job_title: 'Buyer', groups: [] });
    expect((await run({ full: true })).failedFiles ?? 0).toBe(0);
    expect(await factsOf(id)).toEqual(['Job title: Buyer']);
  }, 60_000);

  for (const [i, taken] of [false, true].entries()) test(`a fact the user replaced stays replaced when the person stops matching for a while (${taken ? 'another contact matches meanwhile' : 'nobody matches meanwhile'})`, async () => {
    const name = `amos-${i}`, slug = `people/${name}-example`;
    await person(name, `${name}@example.invalid`);
    const { run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    if (taken) stub.upsert('c-other', { ...worker('other'), organization: 'Quarry Example', emails: [{ label: null, value: `${name}-away@example.invalid` }] });
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Company: Bakery Example', entity: slug, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(slug, FACTS[0]!) });
    const email = (value: string) => engine.executeRaw("UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{email}',to_jsonb($2::text)) WHERE slug=$1", [slug, value]);
    for (let round = 0; round < 2; round++) {
      await email(`${name}-away@example.invalid`);
      await run();
      await run();
      expect(await activeOn(slug)).toEqual(taken ? ['Company: Bakery Example', 'Company: Quarry Example', ...FACTS.slice(1)] : ['Company: Bakery Example']);
      await email(`${name}@example.invalid`);
      await run();
      expect(await activeOn(slug)).toEqual(['Company: Bakery Example', ...FACTS.slice(1)]);
    }
    // Once the contact has stopped saying it, it may be said anew.
    await email(`${name}-away@example.invalid`);
    stub.upsert(`c-${name}`, { ...worker(name), organization: undefined });
    await run();
    await email(`${name}@example.invalid`);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    expect(await activeOn(slug)).toEqual(['Company: Bakery Example', ...FACTS]);
  }, 60_000);

  for (const full of [false, true]) for (const how of ['renamed', 'renamed twice', 'renamed onto a page already there'] as const) test(`a fact the user replaced stays replaced when the person page is ${how}, and a new page that takes the name starts afresh (${full ? 'full' : 'changes'})`, async () => {
    const name = `ruth-${full}-${how.split(' ')[1] ?? 'once'}`, slug = `people/${name}-example`, to = `people/${name}-renamed-example`;
    await person(name, `${name}@example.invalid`);
    const { id, run } = await syncedSource(6);
    stub.upsert(`c-${name}`, worker(name));
    await run();
    await operationsByName.remember!.handler(ctxOf(), { fact: 'Company: Bakery Example', entity: slug, source_id: 'default', provenance: 'user: said on the phone', infer_entity: false, replaces: await factId(slug, FACTS[0]!) });
    if (how === 'renamed onto a page already there') {
      const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
      await engine.putPage(to, { type: page.type, title: page.title, compiled_truth: page.compiled_truth, timeline: page.timeline, frontmatter: page.frontmatter } as never, { sourceId: 'default' } as never);
      await carryRenameIdentity(engine, 'default', slug, to);
      await engine.softDeletePage(slug, { sourceId: 'default' });
      await engine.executeRaw("DELETE FROM pages WHERE slug=$1 AND source_id='default'", [slug]);
    } else if (how === 'renamed twice') { await engine.updateSlug(slug, `${slug}-between`, { sourceId: 'default' }); await engine.updateSlug(`${slug}-between`, to, { sourceId: 'default' }); }
    else await engine.updateSlug(slug, to, { sourceId: 'default' });
    const kept = ['Company: Bakery Example', ...FACTS.slice(1)];
    expect(await activeOn(to)).toEqual(kept);
    // Another person takes the old name, with a contact that says the very same.
    await person(name, `${name}-namesake@example.invalid`);
    stub.upsert(`c-${name}-namesake`, { ...worker(name), emails: [{ label: null, value: `${name}-namesake@example.invalid` }] });
    for (let again = 0; again < 2; again++) {
      await run({ full });
      expect(await activeOn(to)).toEqual(kept);
      expect(await activeOn(slug)).toEqual(FACTS);
    }
    stub.upsert(`c-${name}`, { ...worker(name), organization: 'Quarry Example' });
    await run();
    expect(await activeOn(to)).toEqual(['Company: Bakery Example', 'Company: Quarry Example', ...FACTS.slice(1)]);
    stub.remove(`c-${name}`);
    await run();
    expect(await activeOn(to)).toEqual(['Company: Bakery Example']);
    expect(await factsOf(id)).toEqual(FACTS);
  }, 60_000);

  test('a read of every contact the delete floor refused leaves the place in the change history where it was', async () => {
    const { run } = await syncedSource(5);
    stub.upsert('c6', plain(6));
    const before = stub.seq;
    const answer = stub.answer.bind(stub);
    let halved = false;
    stub.answer = req => {
      if (!halved && !new URL(req.url).searchParams.has('cursor')) {
        halved = true;
        for (const c of ['c1', 'c2', 'c3']) stub.contacts.delete(c);
        stub.upsert('c7', plain(7));
      }
      return answer(req);
    };
    await expect(run()).rejects.toMatchObject({ code: 'apple_contacts_delete_floor' });
    for (const n of [1, 2, 3]) stub.contacts.set(`c${n}`, plain(n));
    stub.requests = [];
    await run();
    expect(new URL(stub.requests[0]!.path, 'http://x').searchParams.get('cursor')).toBe(`seq:${before}`);
  }, 60_000);

  test('deletions the floor holds survive an idle week and apply when allowed', async () => {
    const { id, run } = await syncedSource(5);
    for (const c of ['c1', 'c2', 'c3']) stub.remove(c);
    await expect(run()).rejects.toMatchObject({ code: 'apple_contacts_delete_floor' });
    await idleWeek(id);
    expect((await readSyncStatus(engine, id)).held_deletes?.contacts).toBe(3);
    for (let i = 6; i <= 20; i++) stub.upsert(`c${i}`, plain(i));
    await run();
    expect(await livePages(id)).toBe(17);
  }, 60_000);

  test('a contact deleted after an idle week takes its facts off the person page', async () => {
    await person('frankie', 'frankie@example.invalid');
    const { id, run } = await syncedSource(5);
    stub.upsert('c-frankie', worker('frankie'));
    await run();
    expect(await factsOf(id)).toEqual(FACTS);
    await idleWeek(id);
    stub.remove('c-frankie');
    await run();
    expect(await factsOf(id)).toEqual([]);
  }, 60_000);

  test('a contact waiting for the owner is still listed after an idle week', async () => {
    await person('gray', 'gray@example.invalid');
    await person('gray', 'gray@example.invalid', 'people-b');
    const { id, run } = await syncedSource(2);
    stub.upsert('c-gray', worker('gray'));
    await run();
    await idleWeek(id);
    expect((await readSyncStatus(engine, id)).identity_reviews?.length).toBe(1);
  }, 60_000);

  test('the purge keeps the records of an archived source and drops those of a removed one, its id reused or not', async () => {
    await engine.executeRaw(`INSERT INTO sources(id,name,archived,config) VALUES('contacts-archived','contacts-archived',true,'{"kind":"apple-contacts"}'),('contacts-reused','contacts-reused',false,'{}')`);
    for (const source of ['contacts-archived', 'contacts-gone', 'contacts-reused']) for (const op of STATE_OPS) {
      await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,'[{}]'::jsonb,now() - interval '8 days')`, [op, source]);
    }
    await purgeStaleCheckpoints(engine);
    const left = await engine.executeRaw<{ op: string; fingerprint: string }>("SELECT op, fingerprint FROM op_checkpoints WHERE fingerprint IN ('contacts-archived','contacts-gone','contacts-reused') ORDER BY op");
    expect(left).toEqual(STATE_OPS.map(op => ({ op, fingerprint: 'contacts-archived' })));
  }, 60_000);
});

describe('apple-contacts durable progress on a managed brain', () => {
  const fixture = createConnectorFixture();
  beforeAll(fixture.setup, 180_000);
  afterAll(fixture.teardown, 60_000);

  for (const [i, backend] of fixture.backends.entries()) test(`a stopped run has already listed the contact that waits, and its groups reach the person page once it is settled (${backend})`, async () => {
    const engine = fixture.engines[i]!;
    const stub = new ContactsStub().start();
    try {
      await withEnv(fixture.env, async () => {
        const tokenFile = join(fixture.home, `contacts-token-${backend}.json`);
        writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
        const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
        await engine.executeRaw("INSERT INTO sources(id,name) VALUES('people-b','people-b') ON CONFLICT DO NOTHING");
        const { id } = await fixture.boundSource(engine, config);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        for (const sourceId of ['default', 'people-b']) await engine.putPage('people/indigo-example',
          { type: 'person', title: 'Indigo Example', compiled_truth: 'Keeps notes here.', timeline: '', frontmatter: { email: 'indigo@example.invalid' } } as never, { sourceId } as never);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const cfg = parseAppleContactsSourceConfig(config);
        const run = () => runAppleContactsSync(engine, id, cfg, { ...options } as SyncOpts,
          { helper: appleContactsHelper({ sourceId: id, cfg, token: STUB_TOKEN, sleep: async () => {} }), log: () => {} });
        stub.upsert('c1', plain(1));
        await completeBaselineSweep(engine, id, run);
        stub.pageSize = 1;
        stub.upsert('c-indigo', { given_name: 'Indigo', family_name: 'Example', groups: ['Harbor Club'], emails: [{ label: null, value: 'indigo@example.invalid' }] });
        stub.upsert('c2', plain(2));
        stub.queue = [null, DOWN, DOWN, DOWN, DOWN];
        await expect(run()).rejects.toMatchObject({ code: 'apple_contacts_unreachable' });
        stub.queue = [];
        expect((await readSyncStatus(engine, id)).identity_reviews?.length).toBe(1);
        await completeBaselineSweep(engine, id, run);
        expect((await readSyncStatus(engine, id)).identity_reviews?.length).toBe(1);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("DELETE FROM pages WHERE slug='people/indigo-example' AND source_id='people-b'");
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await completeBaselineSweep(engine, id, run);
        expect((await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source=$1 AND expired_at IS NULL', [`apple-contacts:${id}`])).map(r => r.fact)).toEqual(['Contacts group: Harbor Club']);
      });
    } finally { stub.stop(); }
  }, 120_000);

  for (const [i, backend] of fixture.backends.entries()) for (const between of ['a tag added by hand', 'another group'] as const) test(`a version of a contact the owner purged gives no person page anything once another version is there with ${between} (${backend})`, async () => {
    const engine = fixture.engines[i]!, name = between === 'another group' ? 'opal' : 'otis';
    const stub = new ContactsStub().start();
    try {
      await withEnv(fixture.env, async () => {
        const tokenFile = join(fixture.home, `contacts-token-${backend}-${name}.json`);
        writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
        const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
        const { id } = await fixture.boundSource(engine, config);
        const cfg = parseAppleContactsSourceConfig(config);
        const run = () => runAppleContactsSync(engine, id, cfg, { ...options } as SyncOpts,
          { helper: appleContactsHelper({ sourceId: id, cfg, token: STUB_TOKEN, sleep: async () => {} }), log: () => {} });
        const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: id, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never;
        const card = async () => (await engine.executeRaw<{ slug: string; company: string; tags: number }>(`SELECT slug, frontmatter->>'company' AS company, (SELECT count(*)::int FROM tags t WHERE t.page_id=p.id AND t.tag='Harbor Club') AS tags
          FROM pages p WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'apple_contact_id'=$2`, [id, `c-${name}`]))[0];
        const first: StubContact = { given_name: name, family_name: 'Example', organization: 'Orchard Example', job_title: 'Grower', groups: ['Harbor Club'], emails: [{ label: null, value: `${name}@example.invalid` }] };
        for (const n of [1, 2, 3]) stub.upsert(`c${n}`, plain(n));
        stub.upsert(`c-${name}`, first);
        await completeBaselineSweep(engine, id, run);
        const page = (await card())!.slug;
        await operationsByName.delete_page!.handler(ctx, { slug: page, source_id: id, purge: true, expected_revision: (await engine.readPageSnapshot(page, { sourceId: id }))!.revision });
        stub.upsert(`c-${name}`, { ...first, nickname: 'Again', groups: between === 'another group' ? ['Harbor Club', 'Reef Club'] : [] });
        await completeBaselineSweep(engine, id, run);
        if (between === 'a tag added by hand') await operationsByName.add_tag!.handler(ctx, { slug: (await card())!.slug, tag: 'Harbor Club', source_id: id });
        stub.upsert(`c-${name}`, first);
        await completeBaselineSweep(engine, id, run);
        expect(await card()).toMatchObject({ company: 'Orchard Example', tags: 1 });
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.putPage(`people/${name}-example`, { type: 'person', title: `${name} Example`, compiled_truth: 'Keeps notes here.', timeline: '', frontmatter: { email: `${name}@example.invalid` } } as never, { sourceId: 'default' } as never);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const facts = () => engine.executeRaw('SELECT fact FROM facts WHERE source=$1', [`apple-contacts:${id}`]);
        for (let again = 0; again < 2; again++) {
          await completeBaselineSweep(engine, id, run);
          expect(await facts()).toEqual([]);
        }
        // What the contact says after that is its own again.
        stub.upsert(`c-${name}`, { ...first, organization: 'Quarry Example', groups: [] });
        await completeBaselineSweep(engine, id, run);
        expect((await facts() as Array<{ fact: string }>).map(r => r.fact).sort()).toEqual(['Company: Quarry Example', 'Job title: Grower']);
      });
    } finally { stub.stop(); }
  }, 120_000);
});
