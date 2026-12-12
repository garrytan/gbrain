/**
 * extract_entities (enrichment-service.ts) decided on the bare `remote` flag, which a local `gbrain extract-entities --as <member>`
 * preview runs with false: a remote member never writes onto, or learns anything from, a page the member cannot read. The entity
 * page it cannot read is skipped as not found, and a retired page whose successor it cannot read never names that successor. A
 * --as preview of the same member found the hidden entity page and updated it, and followed the retirement into the hidden successor.
 * Controls on every row: the member's remote key gets the skip, and the trusted local caller still updates the page. A source page
 * the member cannot read already answers as a missing one for the preview (the op fences it); that row pins it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
import { asCliCall, asText } from './helpers/as-cli.ts';

import { importFromContent } from '../src/core/import-file.ts';
const OWNER = 'alice-example';
const MEMBER = 'bob-example';
const SRC = 'default';
const OPEN = 'notes/zqenrich-open';
const SOURCE_HIDDEN = 'notes/zqenrich-restricted-source';
const MISSING = 'notes/zqenrich-never-written';
const ENTITY_HIDDEN = 'people/zqenrichvesper-example';
const SUCCESSOR = 'people/zqenrich-hidden-successor';
const RETIRED = 'people/zqenrich-olden-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-enrich-'));
const note = (title: string, body: string, extra: string[] = []) => ['---', ...extra, 'title: ' + title, '---', '# ' + title, '', body].join('\n');

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as enrichment (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const run = async (who: 'remote' | 'as' | 'local', params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      if (who === 'as') return asCliCall(engine, MEMBER, 'extract_entities', { ...params });
      const out = await dispatchToolCall(engine, 'extract_entities', { ...params },
        who === 'remote' ? { remote: true, transport: 'http', auth: bob, sourceId: SRC, takesHoldersAllowList: ['world'] } : { remote: false, sourceId: SRC });
      return JSON.parse(asText(out).split('\n')[0]!);
    });
    const entities = (out: unknown) => ((out as { entities?: Array<Record<string, unknown>> }).entities ?? []).map(e => ({ slug: e.slug, action: e.action, skipped_reason: e.skipped_reason, backlinkCreated: e.backlinkCreated }));
    const shape = (out: unknown) => ({ error: (out as { error?: unknown }).error, entities: entities(out).map(({ slug: _s, ...rest }) => rest) });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'enrich-as-token', scopes: ['read', 'write'], sourceGrant: [SRC], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'enrich-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: SRC, allowedSources: [SRC], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      await importFromContent(engine, OPEN, note('Open plan', 'Open planning notes.', ['type: note']), { sourceId: SRC, noEmbed: true });
      await importFromContent(engine, SOURCE_HIDDEN, note('Restricted source', 'Restricted notes.', ['type: note', `readable_by: [${OWNER}]`]), { sourceId: SRC, noEmbed: true });
      await importFromContent(engine, ENTITY_HIDDEN, note('Zqenrichvesper Example', 'Person notes.', ['type: person', `readable_by: [${OWNER}]`]), { sourceId: SRC, noEmbed: true });
      await importFromContent(engine, SUCCESSOR, note('Zqenrich Hidden Successor', 'Person notes.', ['type: person', `readable_by: [${OWNER}]`]), { sourceId: SRC, noEmbed: true });
      await importFromContent(engine, RETIRED, note('Zqenrich Olden Example', 'Retired.', ['type: person', `superseded_by: ${SUCCESSOR}`]), { sourceId: SRC, noEmbed: true });
    }), 240_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('an entity page the member cannot read is skipped as not found for a --as preview, as for the member\'s key', async () => {
      const params = { text: 'Zqenrichvesper Example joined Zqenricherin Example on the planning call.', source_slug: OPEN };
      const hidden = async (who: 'remote' | 'as' | 'local') => entities(await run(who, params)).find(e => e.slug === ENTITY_HIDDEN);
      const seen = { remote: await hidden('remote'), as: await hidden('as') };
      expect(seen.remote).toMatchObject({ action: 'skipped', skipped_reason: 'page_not_found', backlinkCreated: false });
      expect(seen.as).toEqual(seen.remote);
      expect((await hidden('local'))?.action).toBe('updated');
    }, 240_000);

    test('a retired page whose successor the member cannot read never names the successor for a --as preview, as for the member\'s key', async () => {
      const params = { text: 'Zqenrich Olden Example joined the planning call.', source_slug: OPEN };
      const leaked = async (who: 'remote' | 'as') => JSON.stringify(await run(who, params)).includes('zqenrich-hidden-successor');
      expect({ remote: await leaked('remote'), as: await leaked('as') }).toEqual({ remote: false, as: false });
      expect(JSON.stringify(await run('local', params))).toContain('zqenrich-hidden-successor');
    }, 240_000);

    test('a source page the member cannot read answers as a missing one for a --as preview, as for the member\'s key', async () => {
      const text = 'Zqenrichcarol Example met with Zqenrichdana Example.';
      for (const who of ['remote', 'as'] as const) {
        await run(who, { text, source_slug: MISSING });
        const hidden = shape(await run(who, { text, source_slug: SOURCE_HIDDEN }));
        const missing = shape(await run(who, { text, source_slug: MISSING }));
        expect({ who, ...hidden }).toEqual({ who, ...missing });
      }
      const local = entities(await run('local', { text, source_slug: SOURCE_HIDDEN }));
      expect(local.some(e => e.backlinkCreated === true)).toBe(true);
    }, 240_000);
  });
}
