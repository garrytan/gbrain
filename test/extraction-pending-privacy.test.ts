/**
 * extraction_pending lists only the unverified auto-extracted pages the caller may read.
 *
 * 1. Protects: a remote member who is not the owner reads the review queue and gets only the pages list_pages and
 *    get_page would show them: no private page, no page under a folder rule that names someone else, no page whose
 *    readable_by names someone else, and no page in an owner-only source. `count` counts the same rows. A member a
 *    folder rule or readable_by names still sees that page. An explicit empty source list reads no rows. The trusted
 *    local caller gets exactly the rows the old statement returned.
 * 2. Fails when: the pending read drops the caller page-read policy (on master it returned all five pages to a member
 *    who may read one), or an empty source list widens to every source.
 * 3. Existing coverage: extraction-review (local queue), remote-privacy-sweep (the op answers remotely, no seeded
 *    restricted pages).
 * 4. Real seams: PGLite, and Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt); tokens from the token
 *    service verified by the OAuth provider; MCP dispatch; folder rules through the access policy; repo-less brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { unverifiedExtractionFragment } from '../src/core/extraction-review.ts';
import { buildVisibilityClause } from '../src/core/search/sql-ranking.ts';
import * as cliReads from '../src/core/engine-sql/cli-reads-ops.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { ALL_SOURCES } from '../src/core/source-id.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SRC = 'team-src';
const OWNER_SRC = 'owner-src';
const OWNER = 'owner-example';
const ALICE = 'alice-example';
const BOB = 'bob-example';

const PUBLIC = 'people/public-stub';
const PRIVATE = 'people/private-stub';
const FOLDER = 'member-b-vault/folder-stub';
const READERS = 'people/readers-stub';
const OWNER_ONLY = 'people/owner-only-stub';

const stub = (title: string, extra: string[] = []) => ['---', 'type: person', `title: ${title}`, 'provenance: auto-extracted',
  'status: unverified', 'source: meetings/2026-12-01-example', ...extra, '---', `# ${title}`, '', 'Auto-extracted stub.'].join('\n');

type Pending = { count: number; pending: Array<{ slug: string; title: string; type: string; source_id: string; extracted_from: string | null; created_at: string }> };

for (const kind of testBackends()) {
  describe(`extraction_pending caller page-read policy (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [SRC, '{}']);
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [OWNER_SRC, JSON.stringify({ owner_only: true })]);
      for (const id of [OWNER, ALICE, BOB]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
      await setOwner(engine, OWNER);
      await proposeRevision(engine, SRC, [{ id: 'member-b-vault', prefix: 'member-b-vault/', readable_by: [`member:${BOB}`] }], { origin: 'cli', store: 'database' });
      for (const member of [ALICE, BOB]) {
        // Both sources granted, so the owner-only source is hidden by its policy and not by the grant.
        const minted = await mintLegacyToken(engine, { name: `pending-${member}`, scopes: ['read'], takesHolders: ['world'], sourceGrant: [SRC, OWNER_SRC] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        tokens[member] = minted.token;
      }
      const put = (slug: string, md: string, sourceId = SRC) => asOwner(engine, tx => importFromContent(tx, slug, md, { sourceId }));
      await put(PUBLIC, stub('Public Stub'));
      await put(PRIVATE, stub('Private Stub', ['visibility: private']));
      await put(FOLDER, stub('Folder Stub'));
      await put(READERS, stub('Readers Stub', [`readable_by: [${BOB}]`]));
      await put(OWNER_ONLY, stub('Owner Only Stub'), OWNER_SRC);
    }, 120_000);
    afterAll(async () => { await close(); });

    async function remoteAs(member: string, params: Record<string, unknown> = { include: ['pending'] }): Promise<Pending> {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(tokens[member]!) as unknown as AuthInfo;
      const sourceId = auth.sourceId ?? SRC;
      const localFederatedSourceIds = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
      const out = await dispatchToolCall(engine, 'extraction_pending', { ...params }, { remote: true, transport: 'http', auth, sourceId,
        takesHoldersAllowList: ['world'], ...(localFederatedSourceIds ? { localFederatedSourceIds } : {}) });
      expect(out.isError).not.toBe(true);
      return JSON.parse(out.content.map(c => c.text).join('')) as Pending;
    }

    const slugs = (r: Pending) => r.pending.map(p => p.slug).sort();

    test('a member named by no restriction sees only the public stub, and count agrees', async () => {
      const got = await remoteAs(ALICE);
      expect(slugs(got)).toEqual([PUBLIC]);
      expect(got.count).toBe(1);
      expect(got.pending[0]).toMatchObject({ slug: PUBLIC, title: 'Public Stub', type: 'person', source_id: SRC, extracted_from: 'meetings/2026-12-01-example' });
    });

    test('a member a folder rule and readable_by name sees those stubs, never the private or owner-only one', async () => {
      const got = await remoteAs(BOB);
      expect(slugs(got)).toEqual([FOLDER, READERS, PUBLIC].sort());
      expect(got.count).toBe(3);
    });

    test('the trusted local caller gets the rows the old statement returned, unchanged', async () => {
      // The statement extraction_pending ran before the fix, for a local caller: every source (the all-sources
      // sentinel) or one named source.
      const reference = (srcClause: string, params: unknown[]) => engine.executeRaw(
        `SELECT p.slug, p.title, p.type, p.source_id,
                p.frontmatter ->> 'source' AS extracted_from,
                p.created_at::text AS created_at
         FROM pages p
         JOIN sources s ON s.id = p.source_id
         WHERE ${unverifiedExtractionFragment('p')}
           ${buildVisibilityClause('p', 's')}
           ${srcClause}
         ORDER BY p.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, 100, 0]);
      const local = async (sourceId: string) => {
        const out = await dispatchToolCall(engine, 'extraction_pending', { include: ['pending'] }, { remote: false, sourceId });
        expect(out.isError).not.toBe(true);
        return JSON.parse(out.content.map(c => c.text).join('')) as Pending;
      };
      const all = await local(ALL_SOURCES);
      expect(all.count).toBe(5);
      expect(JSON.stringify(all.pending)).toBe(JSON.stringify(await reference('', [])));
      const team = await local(SRC);
      expect(team.count).toBe(4);
      expect(JSON.stringify(team.pending)).toBe(JSON.stringify(await reference('AND p.source_id = $1', [SRC])));
    });

    test('an explicit empty source list reads no rows', async () => {
      // The typed read this test asks for does not exist before the fix.
      const read = (cliReads as Record<string, unknown>).listExtractionPendingPages as
        ((raw: unknown, opts: { sourceIds?: string[]; limit: number; offset: number }) => Promise<unknown[]>) | undefined;
      expect(typeof read).toBe('function');
      const rows = await read!((sql: string, params?: unknown[]) => engine.executeRaw(sql, params), { sourceIds: [], limit: 100, offset: 0 });
      expect(rows).toEqual([]);
      expect(rows.length).toBe(0);
    });
  });
}
