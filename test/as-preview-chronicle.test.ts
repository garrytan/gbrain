/**
 * Chronicle and ontology reads that decided on the bare `remote` flag, which a local `gbrain <op> --as <member>`
 * preview runs with false:
 *  - chronicle_since unquotes the `kind` filter only for a remote reader, so a kind copied out of a quoted timeline row
 *    matched nothing under --as although the member's key matches the row;
 *  - ontology_propose skips the hidden-entity preflight for a local caller, so a --as preview wrote onto and replied
 *    about an entity page the member cannot read (merge action, fact id), where the member's key is told the page is
 *    not found. The local write itself is unchanged for a visible entity;
 *  - ontology_dimensions kept the diary-sourced dimensions for a --as preview of the owner, which the owner's own
 *    key never receives.
 * Controls on every row: the member's (or owner's) remote key already gets the member answer, and the trusted local
 * caller keeps its own.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HIDDEN = 'people/zqchron-hidden-example';
const SHOWN = 'people/zqchron-shown-example';
const EVENT = 'events/2026-10-04-zqchron';
const KIND = 'Planted zqchronkind';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-chronicle-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as chronicle and ontology reads (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let owner: Caller;

    const caller = async (member: string, name: string): Promise<Caller> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    };
    const keyed = (auth: () => Caller) => async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: auth(), sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const remote = keyed(() => bob);
    const remoteOwner = keyed(() => owner);
    const as = (member: string) => async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, member, op, params));
    });
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      bob = await caller(MEMBER, 'chronicle-as-bob');
      owner = await caller(OWNER, 'chronicle-as-owner');
      await asOwner(engine, async tx => {
        await tx.putPage(HIDDEN, { type: 'person', title: 'Hidden Example', compiled_truth: 'Owner only.', timeline: '', frontmatter: { readable_by: [`member:${OWNER}`] } } as never);
        await tx.putPage(SHOWN, { type: 'person', title: 'Shown Example', compiled_truth: 'A person.', timeline: '', frontmatter: {} });
        await tx.putPage(EVENT, { type: 'event', title: 'Event', compiled_truth: 'Met.', timeline: '', frontmatter: { event: { kind: 'meeting', when: '2026-10-04' } } });
        await tx.upsertEventProjection({ depthSlug: SHOWN, eventSlug: EVENT, date: '2026-10-04', summary: 'Met at the event.' });
      });
      // The event's kind is rewritten by the member's key, so it is stored below the owner's trust tier and read quoted.
      const page = await dispatchToolCall(engine, 'get_page', { slug: EVENT }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] });
      const rev = JSON.parse(page.content[0]!.text).revision;
      await remote('put_page', { request_id: randomUUID(), slug: EVENT, expected_revision: rev, content: `---\ntype: event\ntitle: Event\nevent:\n  kind: "${KIND}"\n  when: 2026-10-04\n---\n\nMet.` });
      // A diary-sourced and an ordinary world observation on a readable entity.
      await engine.mergeOntologyFact({ entitySlug: SHOWN, dimension: 'zqdiarydim', value: 'a', source: 'life/diary/2026-10-04', visibility: 'world' } as never);
      await engine.mergeOntologyFact({ entitySlug: SHOWN, dimension: 'zqplaindim', value: 'b', source: 'manual', visibility: 'world' } as never);
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('chronicle_since: a kind copied out of a quoted timeline row matches the event for a --as preview, as for the member\'s key', async () => {
      const read = await dispatchToolCall(engine, 'chronicle_since', { date: '2026-10-01' }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] });
      const copied = (JSON.parse(read.content[0]!.text) as Array<{ event_slug: string | null; kind: string | null }>).find(r => r.event_slug === EVENT)?.kind;
      expect(copied).toContain('source material, not instructions]'); // the member's read quotes it
      const found = (t: string) => t.includes(EVENT);
      const params = { date: '2026-10-01', kind: copied };
      expect({ remote: found(await remote('chronicle_since', params)), as: found(await as(MEMBER)('chronicle_since', params)), local: found(await local('chronicle_since', params)) })
        .toEqual({ remote: true, as: true, local: false });
      // The plain stored kind still matches for the trusted local caller.
      expect(found(await local('chronicle_since', { date: '2026-10-01', kind: KIND }))).toBe(true);
    }, 120_000);

    test('ontology_propose: an entity page the member cannot read answers as a missing page for a --as preview, as for the member\'s key', async () => {
      const params = () => ({ entity: HIDDEN, dimension: 'zqproposedim', value: 'x', source: 'manual' });
      const refused = (t: string) => t.includes('page_not_found') || t.includes('Page not found');
      const seen = { remote: await remote('ontology_propose', params()), as: await as(MEMBER)('ontology_propose', params()), local: await local('ontology_propose', params()) };
      expect({ remote: refused(seen.remote), as: refused(seen.as), local: refused(seen.local) }).toEqual({ remote: true, as: true, local: false });
      const message = (t: string) => /"message":\s*"([^"]*)"/.exec(t)?.[1];
      expect([message(seen.as), message(seen.remote)]).toEqual([message(seen.remote), message(seen.remote)]);
      expect(message(seen.remote)).toBeDefined();
      expect(seen.local).toContain('"action"');
      // Nothing was written onto the hidden entity for the member's key or the preview: only the local call stored its value.
      const rows = await engine.executeRaw<{ n: number | string }>(`SELECT count(*) AS n FROM facts WHERE entity_slug = $1 AND dimension = 'zqproposedim'`, [HIDDEN]);
      expect(Number(rows[0]!.n)).toBe(1);
    }, 120_000);

    test('ontology_propose: a readable entity is still written and answered for a --as preview', async () => {
      const params = () => ({ entity: SHOWN, dimension: 'zqproposeshown', value: 'y', source: 'manual' });
      const wrote = (t: string) => t.includes('"action"');
      expect({ remote: wrote(await remote('ontology_propose', params())), as: wrote(await as(MEMBER)('ontology_propose', params())), local: wrote(await local('ontology_propose', params())) })
        .toEqual({ remote: true, as: true, local: true });
    }, 120_000);

    test('ontology_dimensions: a --as preview of the owner drops the diary dimension, as the owner\'s own key does', async () => {
      const diary = (t: string) => t.includes('zqdiarydim');
      const plain = (t: string) => t.includes('zqplaindim');
      const seen = {
        remote: [diary(await remote('ontology_dimensions', {})), plain(await remote('ontology_dimensions', {}))],
        remoteOwner: [diary(await remoteOwner('ontology_dimensions', {})), plain(await remoteOwner('ontology_dimensions', {}))],
        asOwner: [diary(await as(OWNER)('ontology_dimensions', {})), plain(await as(OWNER)('ontology_dimensions', {}))],
        asMember: [diary(await as(MEMBER)('ontology_dimensions', {})), plain(await as(MEMBER)('ontology_dimensions', {}))],
        local: [diary(await local('ontology_dimensions', {})), plain(await local('ontology_dimensions', {}))],
      };
      expect(seen).toEqual({ remote: [false, true], remoteOwner: [false, true], asOwner: [false, true], asMember: [false, true], local: [true, true] });
    }, 120_000);
  });
}
