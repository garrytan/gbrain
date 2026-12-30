/**
 * #14949: over MCP, get_stats / get_health / get_brain_identity / sources_list answered for one source while the reads
 * on the same connection reached every federated one, and nothing in the answer said so.
 *
 * - A connection without a grant counts every source its reads span, and names them in `counted_sources`.
 * - A connection bound to one source counts that one and says so; sources_list also lists what it may name in a read.
 * - A source the caller cannot read is in no answer: not counted, not named, and sources_status answers for it as for
 *   a source that does not exist.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { resolveMcpStdioSourceScope } from '../src/mcp/server.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) {
  describe(`#14949 counts say which sources they cover (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => undefined;
    const cwd = mkdtempSync(join(tmpdir(), 'gbrain-14949-'));

    beforeAll(async () => {
      if (kind === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite; close = () => pglite.disconnect();
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine; close = pg.close;
      }
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('team-notes', 'team-notes', '{"federated":true}'::jsonb),
        ('closed-notes', 'closed-notes', '{"federated":false}'::jsonb)`);
      const put = (sourceId: string, slug: string) => engine.putPage(slug, { title: slug, type: 'note', compiled_truth: `Text of ${slug}.` }, { sourceId });
      await put('default', 'notes/one'); await put('default', 'notes/two');
      await put('team-notes', 'notes/three'); await put('team-notes', 'notes/four'); await put('team-notes', 'notes/five');
      await put('closed-notes', 'notes/six');
    }, 120_000);
    afterAll(async () => { await close(); rmSync(cwd, { recursive: true, force: true }); });

    async function call(name: string, params: Record<string, unknown>, opts: DispatchOpts): Promise<{ text: string; json: any; isError: boolean }> {
      const result = await dispatchToolCall(engine, name, params, { config: { engine: kind } as never, ...opts });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      return { text, json: JSON.parse(text), isError: result.isError === true };
    }
    const stdio = async (): Promise<DispatchOpts> => {
      const { sourceId, localFederatedSourceIds, explicitReadBinding } = await resolveMcpStdioSourceScope(engine, cwd);
      return { remote: true, transport: 'stdio', sourceId, localFederatedSourceIds, explicitReadBinding } as DispatchOpts;
    };
    async function census(opts: DispatchOpts) {
      const answers = {
        stats: await call('get_stats', {}, opts), bySource: await call('get_stats', { by: 'source' }, opts),
        health: await call('get_health', {}, opts), identity: await call('get_brain_identity', {}, opts),
        list: await call('sources_list', { include_archived: true }, opts),
      };
      return { pages: [answers.stats.json.page_count, answers.bySource.json.total_pages, answers.health.json.page_count, answers.identity.json.page_count],
        counted: [answers.stats, answers.bySource, answers.health, answers.identity].map(a => [...(a.json.counted_sources ?? [])].sort().join(',')),
        listed: answers.list.json.sources.map((s: { id: string }) => s.id).sort(), text: Object.values(answers).map(a => a.text).join('\n') };
    }

    test('a connection without a grant counts every source it reads and names them', () => withEnv({ GBRAIN_SOURCE: undefined }, async () => {
      const opts = await stdio(), seen = await census(opts);
      expect(seen.pages).toEqual([5, 5, 5, 5]);
      expect(seen.counted).toEqual(Array(4).fill('default,team-notes'));
      expect(seen.listed).toEqual(['default', 'team-notes']);
      expect(seen.text).not.toContain('closed-notes');
      expect((await call('sources_status', { id: 'team-notes' }, opts)).isError).toBe(false);
      const closed = await call('sources_status', { id: 'closed-notes' }, opts), absent = await call('sources_status', { id: 'absent-notes' }, opts);
      expect(closed.isError).toBe(true);
      expect(closed.text.replaceAll('closed-notes', 'X')).toBe(absent.text.replaceAll('absent-notes', 'X'));
    }), 60_000);

    test('a connection bound to one source counts that one, says so, and lists what it may name', () => withEnv({ GBRAIN_SOURCE: 'team-notes' }, async () => {
      const seen = await census(await stdio());
      expect(seen.pages).toEqual([3, 3, 3, 3]);
      expect(seen.counted).toEqual(Array(4).fill('team-notes'));
      expect(seen.listed).toEqual(['default', 'team-notes']);
      expect(seen.text).not.toContain('closed-notes');
    }), 60_000);

    test('a grant stays exactly as wide as it is, whatever the transport federates', () => withEnv({ GBRAIN_SOURCE: undefined }, async () => {
      const auth = { token: 'test-token', clientId: 'alice-example', scopes: ['read', 'admin'], sourceId: 'default', allowedSources: ['default'] };
      const opts = { ...await stdio(), transport: 'http', auth } as unknown as DispatchOpts, seen = await census(opts);
      expect(seen.pages).toEqual([2, 2, 2, 2]);
      expect(seen.counted).toEqual(Array(4).fill('default'));
      expect(seen.listed).toEqual(['default']);
      expect(seen.text).not.toMatch(/team-notes|closed-notes/);
      expect((await call('sources_status', { id: 'team-notes' }, opts)).isError).toBe(true);
    }), 60_000);
  });
}
