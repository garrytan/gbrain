/**
 * gskills G8: `known_names` on real Postgres. The unit suite (test/known-names.test.ts) pins the contract on PGLite;
 * this proves the same statement on pgvector Postgres gives the same canonical list (so the digest of the same records
 * is the same on both engines), with a remote caller blind to private pages and ungranted sources.
 *
 * Gated by DATABASE_URL — skips gracefully without real Postgres.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { hasDatabase, setupDB, teardownDB, getEngine } from './helpers.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { knownNamesDigest } from '../../src/core/ops/known-names.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';

const SKIP = !hasDatabase();
const describePg = SKIP ? describe.skip : describe;

function mkCtx(overrides: Record<string, unknown> = {}) {
  return { engine: getEngine(), config: {} as never, logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    dryRun: false, remote: false, sourceId: 'source-a', ...overrides } as never;
}
interface Reply { brain_scope: string; digest: string; complete: boolean; people: Array<{ slug: string; source_id: string; former?: true; names: Array<{ text: string; kind: string }> }> }
const run = (ctx: unknown, params: Record<string, unknown> = {}) => operationsByName['known_names']!.handler(ctx as never, params) as Promise<Reply>;

describePg('known_names on real Postgres (GST-4234)', () => {
  beforeAll(async () => {
    await setupDB();
    const engine = getEngine();
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a','source-a'),('source-b','source-b') ON CONFLICT DO NOTHING");
    const page = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, sourceId = 'source-a') =>
      engine.putPage(slug, { type: 'person', title, compiled_truth: `${title}.`, timeline: '', frontmatter } as never, { sourceId } as never);
    await page('people/alice-example', 'Alice Example', { aliases: ['Ali Example', 'ALI EXAMPLE'], x_handle: '@alice_ex' });
    await page('people/bob-example', 'Bob Example', { twitter: 'https://x.com/bob_ex' });
    await page('people/carol-example', 'Carol Example', {}, 'source-b');
    await page('people/dana-example', 'Dana Example', { visibility: 'private' });
    await page('people/old-erin-example', 'Erin Old-Example', { merged_into: 'people/erin-example' });
    await engine.executeRaw(`INSERT INTO page_aliases (source_id, alias_norm, slug, alias_text) VALUES
      ('source-a', 'bobby example', 'people/bob-example', 'Bobby Example'), ('source-a', 'rob example', 'people/bob-example', NULL)`);
  }, 240_000);

  afterAll(async () => { await teardownDB(); });

  test('the canonical list matches the PGLite contract, and the digest is the hash of that list', async () => {
    const r = await run(mkCtx());
    expect(r.complete).toBe(true);
    expect(r.people.map(p => [p.source_id, p.slug, p.former ?? false, p.names.map(n => `${n.kind}:${n.text}`)])).toEqual([
      ['source-a', 'people/alice-example', false, ['title:Alice Example', 'alias:ALI EXAMPLE', 'handle:@alice_ex']],
      ['source-a', 'people/bob-example', false, ['title:Bob Example', 'alias:Bobby Example', 'alias:rob example', 'handle:@bob_ex']],
      ['source-a', 'people/dana-example', false, ['title:Dana Example']],
      ['source-a', 'people/old-erin-example', true, ['title:Erin Old-Example']],
      ['source-b', 'people/carol-example', false, ['title:Carol Example']],
    ]);
    expect(r.digest).toBe(knownNamesDigest(r.brain_scope, r.people as never));
  });

  test('a remote caller sees no private page and no ungranted source', async () => {
    const remote = mkCtx({ remote: true, transport: 'stdio', auth: { token: '', clientId: 'token-example', scopes: ['read'], allowedSources: ['source-a'] } });
    const r = await withCallerAccess({ restricted: false, identity: [], owner: false }, () => run(remote));
    expect(r.people.map(p => p.slug)).toEqual(['people/alice-example', 'people/bob-example', 'people/old-erin-example']);
  });
});
