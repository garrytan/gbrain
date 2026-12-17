/**
 * get_timeline on a brain with federated sources (#3242, #5827 for get_page and the link reads).
 *
 * Contract protected: an unqualified trusted-local get_timeline reads the timeline of the page get_page reads for the
 * same slug: exact slug before an alias, the caller's own source before the other federated ones, then source id, then
 * the fresher of two proven copies. One page's rows, never a union of same-slug pages. A named or pinned source, a
 * non-federated source and remote callers read exactly what they read before.
 *
 * Regression that fails it: get_timeline reading `sourceScopeOpts` (the scalar `default`) again, which answered []
 * for a page get_page had just returned, timeline section included.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operationsByName, type AuthInfo, type OperationContext } from '../src/core/operations.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const FEDERATED = ['default', 'fa', 'fb', 'synced'];

for (const kind of testBackends()) {
  describe(`get_timeline over federated sources (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    async function page(sourceId: string, slug: string, body = `A page only ${sourceId} holds under ${slug}.`) {
      const result = await importFromContent(engine, slug,
        serializeMarkdown({}, body, '', { type: 'note', title: slug, tags: [] }), { sourceId, noEmbed: true, forceRechunk: true });
      expect(result.status).toBe('imported');
      await engine.addTimelineEntry(slug, { date: '2026-03-10', summary: `event in ${sourceId}` }, { sourceId });
    }
    const localCtx = (overrides: Partial<OperationContext> = {}): OperationContext => ({
      engine, config: {} as never, logger: { info: () => {}, warn: () => {}, error: () => {} },
      dryRun: false, remote: false, sourceId: 'default', localFederatedSourceIds: [...FEDERATED], ...overrides,
    });
    const events = async (params: Record<string, unknown>, ctx = localCtx()) =>
      (await operationsByName.get_timeline.handler(ctx, params) as { summary: string }[]).map(e => e.summary).sort();
    const getPageSource = async (slug: string) =>
      ((await operationsByName.get_page.handler(localCtx(), { slug })) as { source_id: string }).source_id;
    async function remoteEvents(opts: DispatchOpts, slug: string) {
      const result = await dispatchToolCall(engine, 'get_timeline', { slug }, opts);
      expect(result.isError).not.toBe(true);
      return (JSON.parse(result.content[0]!.text) as { summary: string }[]).map(e => e.summary.match(/event in [a-z]+/)?.[0]).sort();
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
      await engine.executeRaw(`INSERT INTO sources (id, name, config, last_sync_at) VALUES
        ('fa', 'fa', '{"federated": true}'::jsonb, NULL), ('fb', 'fb', '{"federated": true}'::jsonb, NULL),
        ('synced', 'synced', '{"federated": true}'::jsonb, now()), ('iso', 'iso', '{"federated": false}'::jsonb, NULL)`);
      await page('fa', 'people/ada-example');
      await page('iso', 'people/iso-example');
      await page('fb', 'people/twice-example');
      await page('fa', 'people/twice-example');
      await page('fa', 'people/home-example');
      await page('default', 'people/home-example');
      const copy = 'The same meeting notes about the quarterly roadmap, imported once by hand and once by sync.';
      await page('default', 'notes/copied-example', copy);
      await page('synced', 'notes/copied-example', copy);
      await page('fa', 'people/legacy-example');
      await engine.executeRaw(`UPDATE pages SET slug = 'people/Legacy-Example' WHERE source_id = 'fa' AND slug = 'people/legacy-example'`);
      await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('fa', 'people/ada-former', 'people/ada-example')`);
    }, 120_000);

    afterAll(async () => {
      if (close) await close();
    }, 60_000);

    test('an unqualified read returns the timeline of a page that lives in a federated source', async () => {
      expect(await getPageSource('people/ada-example')).toBe('fa');
      expect(await events({ slug: 'people/ada-example' })).toEqual(['event in fa']);
      expect(await events({ slug: 'people/ada-example', after: '2026-03-11' })).toEqual([]);
    });

    test('a slug held by two federated sources reads the one page get_page picks, not both', async () => {
      expect(await getPageSource('people/twice-example')).toBe('fa');
      expect(await events({ slug: 'people/twice-example' })).toEqual(['event in fa']);
    });

    test("the caller's own source wins over another federated source holding the slug", async () => {
      expect(await getPageSource('people/home-example')).toBe('default');
      expect(await events({ slug: 'people/home-example' })).toEqual(['event in default']);
      expect(await events({ slug: 'people/twice-example' }, localCtx({ sourceId: 'fb', localFederatedSourceIds: ['fb', 'default', 'fa'] }))).toEqual(['event in fb']);
    });

    test('of two copies of one page, the timeline comes from the copy get_page reads', async () => {
      expect(await getPageSource('notes/copied-example')).toBe('synced');
      expect(await events({ slug: 'notes/copied-example' })).toEqual(['event in synced']);
    });

    test('a former slug and a slug stored with capitals resolve as they do for get_page', async () => {
      expect(await events({ slug: 'people/ada-former' })).toEqual(['event in fa']);
      expect(await events({ slug: 'people/Legacy-Example' })).toEqual(['event in fa']);
    });

    test('a named or pinned source stays narrow', async () => {
      expect(await events({ slug: 'people/twice-example', source_id: 'fb' })).toEqual(['event in fb']);
      expect(await events({ slug: 'people/ada-example', source_id: 'default' })).toEqual([]);
      expect(await events({ slug: 'people/ada-example' }, localCtx({ localFederatedSourceIds: undefined }))).toEqual([]);
      expect(await events({ slug: 'people/twice-example' }, localCtx({ sourceId: 'fb', localFederatedSourceIds: undefined }))).toEqual(['event in fb']);
    });

    test('a non-federated source stays out of an unqualified read', async () => {
      expect(await events({ slug: 'people/iso-example' })).toEqual([]);
      expect(await events({ slug: 'people/iso-example', source_id: 'iso' }, localCtx({ sourceId: 'iso', localFederatedSourceIds: undefined }))).toEqual(['event in iso']);
    });

    test('remote callers read what they read before', async () => {
      const noGrant: DispatchOpts = {
        remote: true, transport: 'http', sourceId: 'default',
        auth: { token: '', clientId: 'legacy', scopes: ['read'], sourceId: 'default', hasSourceGrant: false } as AuthInfo,
        localFederatedSourceIds: await noGrantFederatedScope(engine, false, 'default'),
      };
      expect(noGrant.localFederatedSourceIds).toContain('fa');
      expect(await remoteEvents(noGrant, 'people/ada-example')).toEqual([]);
      expect(await remoteEvents(noGrant, 'people/home-example')).toEqual(['event in default']);
      const granted: DispatchOpts = {
        remote: true, transport: 'http', sourceId: 'fa',
        auth: { token: '', clientId: 'client-a', scopes: ['read'], sourceId: 'fa', allowedSources: ['fa', 'fb'], principal: { kind: 'oauth_client', id: 'client-a' } } as AuthInfo,
      };
      expect(await remoteEvents(granted, 'people/twice-example')).toEqual(['event in fa', 'event in fb']);
    });
  });
}
