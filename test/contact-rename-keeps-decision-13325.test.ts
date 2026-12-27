/**
 * #13325: a contact renamed in the address book gets a new page, and the owner's decision about the contact has to follow
 * it: one rejected for a person is not linked to that person, and one marked as not a person stays unlinked.
 *
 * Real PGLite and Postgres (when DATABASE_URL is set), the real Google and Apple importers, a fake People API and a
 * synthetic Apple Contacts helper on 127.0.0.1. No network. Made-up names and .invalid addresses only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { decisionId } from '../src/core/entities/identity-decisions.ts';
import { listEntityIdentities } from '../src/core/entity-identity.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { ContactsStub, STUB_TOKEN, type StubContact } from './helpers/apple-contacts-stub.ts';
import { contact, createConnectorFixture, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ref = (slug: string, source_id: string) => ({ source_id, slug });
const person = (engine: BrainEngine, slug: string, title: string, email: string) =>
  engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} notes.`, timeline: '', frontmatter: { email } } as never, { sourceId: 'default' } as never);
const live = async (engine: BrainEngine, sourceId: string) => (await engine.executeRaw<{ slug: string }>(
  'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [sourceId])).map(r => r.slug);
const groupOf = async (engine: BrainEngine, slug: string, sourceId: string) =>
  (await listEntityIdentities(engine, { slug, slugSourceId: sourceId })).find(m => m.slug === slug && m.source_id === sourceId)?.entity_id ?? null;
const different = (engine: BrainEngine, members: Array<{ source_id: string; slug: string }>) => engine.applyIdentityDecisions({ upsert: [{
  decision_id: decisionId(members), verdict: 'different', members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner', origin: 'database', home_source_id: null, git_blob: null }] });

for (const backend of testBackends()) test(`[${backend}] google contacts: rejected and ignored contacts stay so after a rename`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-contact-rename-'));
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  try {
    await withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture' }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const account = 'owner@example.invalid', dir = join(root, 'google');
        const config = { kind: 'google', g_account: account, g_services: 'contacts', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' };
        await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('gc','gc',$1,$2::text::jsonb)", [dir, JSON.stringify(config)]);
        const names = ['Alice Example', 'Bob Example'];
        const people = () => names.map((name, i) => ({ ...(contact(`c${i}`, name) as Record<string, unknown>), emailAddresses: [{ value: `c${i}@example.invalid` }] }));
        const fetch = withGoogleAccount(async () => json({ connections: people(), nextSyncToken: 'token-1' }), account);
        const sync = async () => expect((await runGoogleSync(engine, 'gc', parseGoogleSourceConfig(config, dir), { ...options, sourceId: 'gc' }, fetch)).failedFiles ?? 0).toBe(0);
        await person(engine, 'people/ann-sample', 'Alice Example', 'c0@example.invalid');
        await person(engine, 'people/ben-sample', 'Bob Example', 'c1@example.invalid');
        await sync();
        expect(await groupOf(engine, 'people/alice-example', 'gc')).not.toBeNull();
        await different(engine, [ref('people/alice-example', 'gc'), ref('people/ann-sample', 'default')]);
        await different(engine, [ref('people/bob-example', 'gc')]);
        names[0] = 'Alice B Example'; names[1] = 'Bob B Example';
        await sync();
        expect(await live(engine, 'gc')).toEqual(['people/alice-b-example', 'people/bob-b-example']);
        expect(await groupOf(engine, 'people/alice-b-example', 'gc')).toBeNull();
        expect(await groupOf(engine, 'people/bob-b-example', 'gc')).toBeNull();
      } finally { await close(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000);

describe('apple contacts on a managed brain', () => {
  const fixture = createConnectorFixture();
  beforeAll(fixture.setup, 120_000);
  afterAll(fixture.teardown);

  test('two contacts renamed in one sync each keep their decision', async () => withEnv(fixture.env, async () => {
    const stub = new ContactsStub().start();
    try {
      const tokenFile = join(fixture.home, 'contacts-token.json');
      writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
      const card = (given: string, email: string): StubContact => ({ given_name: given, family_name: 'Example', emails: [{ label: null, value: email }] });
      for (const engine of fixture.engines) {
        const f = await fixture.source(engine, config);
        const run = async () => {
          await runAppleContactsSync(engine, f.id, parseAppleContactsSourceConfig(config), options as SyncOpts, { log() {} });
          await settleConnectorWrites(engine, f.id).catch(() => {});
          await disposePersistenceConsumer(engine);
        };
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await person(engine, 'people/dana-example', 'Dana Example', 'dana@example.invalid');
        await person(engine, 'people/evan-example', 'Evan Example', 'evan@example.invalid');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        stub.upsert('c1', card('Dana', 'dana@example.invalid'));
        stub.upsert('c2', card('Evan', 'evan@example.invalid'));
        await run();
        const [dana, evan] = await live(engine, f.id);
        expect(await groupOf(engine, dana!, f.id)).not.toBeNull();
        expect(await groupOf(engine, evan!, f.id)).not.toBeNull();
        await different(engine, [ref(dana!, f.id), ref('people/dana-example', 'default')]);
        await different(engine, [ref(evan!, f.id), ref('people/evan-example', 'default')]);
        stub.upsert('c1', card('Daria', 'dana@example.invalid'));
        stub.upsert('c2', card('Everett', 'evan@example.invalid'));
        await run();
        const moved = await live(engine, f.id);
        expect(moved).toHaveLength(2);
        for (const slug of moved) {
          expect([dana, evan]).not.toContain(slug);
          expect(await groupOf(engine, slug, f.id)).toBeNull();
        }
      }
    } finally { stub.stop(); }
  }), 180_000);
});
