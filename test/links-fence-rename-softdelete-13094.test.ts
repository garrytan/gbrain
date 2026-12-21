/**
 * #13094 — Preserve typed ## Links fence edges & link_transitions across target
 * rename (git mv), temporary soft-delete + restore (including renamed-then-soft-deleted),
 * duplicate old+new alias fence rows (Postgres SQLSTATE 21000 guard), alias-aware
 * add_link coalescing and remove_link (+ remote visibility parity), and Row 11
 * cross-source liveSlugAliases parity in prepareAutomaticLinks / reconcileSourceLinks.
 *
 * Runs on PGLite always and real PostgreSQL 16 when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type AuthInfo, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import { reconcileSourceLinks } from '../src/core/link-reconciliation.ts';
import { sweepStaleRelationships } from '../src/core/link-relationships.ts';
import { previewSingleValue } from '../src/core/link-single-value.ts';
import { edgeValidityStats } from '../src/commands/doctor/checks/edge-validity.ts';
import { loadActivePackForLocalEngine } from '../src/core/schema-pack/best-effort.ts';
import { __setPackLocatorForTests, _resetPackLocatorForTests, _resetPackCacheForTests } from '../src/core/schema-pack/index.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const logger = { info() {}, warn() {}, error() {} };
const addLink = operations.find(o => o.name === 'add_link')!;
const removeLink = operations.find(o => o.name === 'remove_link')!;
const deletePage = operations.find(o => o.name === 'delete_page')!;
const restorePage = operations.find(o => o.name === 'restore_page')!;

const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
const ACME_LABS = 'companies/acme-labs-example';
const BETA = 'companies/beta-example';
const ZEBRA = 'companies/zebra-example';
const ALPHA_CO = 'companies/alpha-example';
const SECRET_OLD = 'companies/secret-old-example';
const SECRET_NEW = 'companies/secret-new-example';

function ctxFor(engine: BrainEngine, sourceId = 'default'): OperationContext {
  return { engine, sourceId, remote: false, config: { engine: engine.kind, embedding_disabled: true } as never, dryRun: false, logger };
}

function note(title: string, body: string, extra: string[] = []): string {
  return ['---', `title: ${title}`, ...extra, '---', '', body].join('\n') + '\n';
}

interface EdgeRow { to_slug: string; link_type: string; link_source: string; origin_field: string | null; context: string }
interface TransitionRow { to_slug: string; link_type: string; kind: string; occurred_on: string; producer: string }
interface RelRow { to_slug: string; link_type: string; status: string; first_start: string | null; last_end: string | null }

async function rawEdgesFrom(engine: BrainEngine, sourceId: string, fromSlug = ALICE): Promise<EdgeRow[]> {
  return engine.executeRaw<EdgeRow>(
    `SELECT t.slug AS to_slug, l.link_type, l.link_source, l.origin_field, l.context
     FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
     WHERE f.source_id=$1 AND f.slug=$2
     ORDER BY t.slug, l.link_type, l.link_source`,
    [sourceId, fromSlug],
  );
}

async function rawTransitionsFrom(engine: BrainEngine, sourceId: string, fromSlug = ALICE): Promise<TransitionRow[]> {
  return engine.executeRaw<TransitionRow>(
    `SELECT t.slug AS to_slug, lt.link_type, lt.kind, lt.occurred_on::text AS occurred_on, lt.producer
     FROM link_transitions lt JOIN pages f ON f.id=lt.from_page_id JOIN pages t ON t.id=lt.to_page_id
     WHERE f.source_id=$1 AND f.slug=$2
     ORDER BY t.slug, lt.link_type, lt.kind DESC, lt.occurred_on`,
    [sourceId, fromSlug],
  );
}

async function rawRelationshipsFrom(engine: BrainEngine, sourceId: string, fromSlug = ALICE): Promise<RelRow[]> {
  return engine.executeRaw<RelRow>(
    `SELECT t.slug AS to_slug, lr.link_type, lr.status_now AS status, lr.first_start::text AS first_start, lr.last_end::text AS last_end
     FROM link_relationships lr JOIN pages f ON f.id=lr.from_page_id JOIN pages t ON t.id=lr.to_page_id
     WHERE lr.scope='all' AND f.source_id=$1 AND f.slug=$2
     ORDER BY t.slug, lr.link_type`,
    [sourceId, fromSlug],
  );
}

async function putManagedPage(engine: BrainEngine, sourceId: string, slug: string, content: string) {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  await submitPageMutation(ctxFor(engine, sourceId), {
    operation: 'put_page',
    params: { slug, content, request_id: randomUUID(), ...(snapshot ? { expected_revision: snapshot.revision } : {}) },
  });
}

async function withManagedGitBrain(
  backend: 'pglite' | 'postgres',
  run: (f: {
    engine: BrainEngine;
    root: string;
    env: Record<string, string | undefined>;
    git: (...args: string[]) => string;
    sync: () => Promise<Awaited<ReturnType<typeof performManagedSync>>>;
    file: (slug: string) => string;
    writeAndCommit: (slug: string, content: string, message: string) => void;
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), `gbrain-13094-${backend}-`));
  const root = join(dir, 'repo');
  const env: Record<string, string | undefined> = {
    GBRAIN_HOME: join(dir, 'home'),
    GBRAIN_SYNC_FAILURES_DIR: join(dir, 'failures'),
    DATABASE_URL: undefined,
    GBRAIN_DATABASE_URL: undefined,
    OPENAI_API_KEY: undefined,
    VOYAGE_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  let engine: BrainEngine | undefined;
  let close: (() => Promise<void>) | undefined;
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    } else {
      const pg = new PGLiteEngine();
      await pg.connect({ database_path: join(dir, 'pglite') });
      await pg.initSchema();
      engine = pg;
      close = () => pg.disconnect();
    }
    __resetPrivateVisibilityCacheForTests();
    mkdirSync(join(root, 'people'), { recursive: true });
    mkdirSync(join(root, 'companies'), { recursive: true });
    git('init', '-q');
    writeFileSync(join(root, `${ALICE}.md`), note('Alice Example', 'Alice works on distributed systems.', ['type: person']));
    writeFileSync(join(root, `${ACME}.md`), note('Acme Example', 'Acme builds widgets.', ['type: company']));
    writeFileSync(join(root, `${BETA}.md`), note('Beta Example', 'Beta builds gadgets.', ['type: company']));
    writeFileSync(join(root, `${ZEBRA}.md`), note('Zebra Example', 'Zebra builds engines.', ['type: company']));
    git('add', '-A');
    git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await engine.setConfig('sync.write_through', 'true');
    await withEnv(env, () => claimWorktree(engine!, 'default', root));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const sync = () => withEnv(env, () => performManagedSync(engine!, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true }));
    expect((await sync()).status).toBe('first_sync');
    const file = (slug: string) => readFileSync(join(root, `${slug}.md`), 'utf8');
    const writeAndCommit = (slug: string, content: string, message: string) => {
      writeFileSync(join(root, `${slug}.md`), content);
      git('add', `${slug}.md`);
      git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
    };
    await withEnv(env, () => run({ engine: engine!, root, env, git, sync, file, writeAndCommit }));
  } finally {
    if (engine) await disposePersistenceConsumer(engine);
    await close?.();
    resetGateway();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const backend of testBackends()) {
  describe(`${backend}: #13094 links fence across target rename, soft-delete/restore, duplicate aliases & remote visibility`, () => {
    test('target rename via git mv preserves fenced edge, transitions, and relationships across sync, put_page, and stale re-extract', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        const ctx = ctxFor(engine);
        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2025-06-01', context: 'Series A',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);

        git('mv', `${ACME}.md`, `${ACME_LABS}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename acme');
        const renameRes = await sync();
        expect(renameRes.renamed).toBe(1);

        // Edit linking page via git + sync (the exact data-loss trigger reported in #13094).
        writeAndCommit(ALICE, file(ALICE).replace('distributed systems.', 'distributed systems and AI.'), 'edit alice');
        await sync();

        const expectedEdge: EdgeRow[] = [{
          to_slug: ACME_LABS, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'Series A',
        }];
        const expectedTx: TransitionRow[] = [{
          to_slug: ACME_LABS, link_type: 'invested_in', kind: 'start', occurred_on: '2025-06-01', producer: 'manual',
        }];
        const expectedRel: RelRow[] = [{
          to_slug: ACME_LABS, link_type: 'invested_in', status: 'event', first_start: '2025-06-01', last_end: null,
        }];

        expect(await rawEdgesFrom(engine, 'default')).toEqual(expectedEdge);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual(expectedTx);
        expect(await rawRelationshipsFrom(engine, 'default')).toEqual(expectedRel);

        // Stale link extraction and put_page re-projection must preserve them too.
        await extractManagedStaleLinks(engine, { sourceId: 'default', slugs: [ALICE] });
        expect(await rawEdgesFrom(engine, 'default')).toEqual(expectedEdge);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual(expectedTx);

        await putManagedPage(engine, 'default', ALICE, file(ALICE).replace('and AI.', 'and databases.'));
        await settleManagedGitEffects(engine);
        expect(await rawEdgesFrom(engine, 'default')).toEqual(expectedEdge);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual(expectedTx);
        expect((await engine.getLinks(ALICE, { sourceId: 'default' })).map(l => l.to_slug)).toEqual([ACME_LABS]);
        expect((await engine.getBacklinks(ACME_LABS, { sourceId: 'default' })).map(l => l.from_slug)).toEqual([ALICE]);

        // Reused old slug: creating a new live page at ACME makes live exact match win over the stale alias.
        writeAndCommit(ACME, note('New Acme Example', 'A brand new company at the old slug.', ['type: company']), 'reuse old slug');
        await sync();
        await extractManagedStaleLinks(engine, { sourceId: 'default', slugs: [ALICE], mentions: false });
        expect(await rawEdgesFrom(engine, 'default')).toEqual([
          { to_slug: ACME, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'Series A' },
        ]);
      });
    }, 120_000);

    test('temporary soft-delete + restore preserves fenced edge and dates while hiding soft-deleted target from all graph/doctor reads', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-13094-sv-pack-'));
      const svPack = {
        api_version: 'gbrain-schema-pack-v1', name: 'sv-13094-fixture', version: '1.0.0', extends: 'gbrain-base',
        page_types: [], frontmatter_links: [], link_types: [{ name: 'works_at', cardinality: 'one_per_from' }],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(svPack));
      __setPackLocatorForTests(name => (name === svPack.name ? join(packDir, 'pack.json') : bundledPackPath(name)));
      _resetPackCacheForTests();
      try {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        await engine.setConfig('schema_pack', svPack.name);
        const ctx = ctxFor(engine);
        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2025-06-01', context: 'lead investor',
        })).toEqual({ status: 'ok' });
        expect(await addLink.handler(ctx, {
          from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2024-01-01',
        })).toEqual({ status: 'ok' });
        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'works_at', valid_from: '2025-01-01',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect((await previewSingleValue(engine, 'default')).groups.filter(g => g.subject === ALICE)).toHaveLength(1);

        // Soft-delete ACME via git rm + sync.
        git('rm', `${ACME}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'soft-delete acme');
        await sync();

        // While ACME is soft-deleted, edit ALICE (including adding valid_until on the fenced edge), sync, stale-extract, and sweep relationships.
        const updatedAlice = file(ALICE)
          .replace('distributed systems.', 'distributed systems while acme is deleted.')
          .replace(`| ${ACME} | invested_in | manual | 2025-06-01 |  | lead investor |`, `| ${ACME} | invested_in | manual | 2025-06-01 | 2025-12-01 | lead investor |`);
        writeAndCommit(ALICE, updatedAlice, 'edit alice during soft-delete');
        await sync();
        await extractManagedStaleLinks(engine, { sourceId: 'default', slugs: [ALICE] });
        await sweepStaleRelationships(engine);

        // DB rows survive recovery window.
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME)).toEqual([
          { to_slug: ACME, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'lead investor' },
          { to_slug: ACME, link_type: 'works_at', link_source: 'manual', origin_field: 'links_fence', context: '' },
        ]);
        expect((await rawTransitionsFrom(engine, 'default')).filter(t => t.to_slug === ACME && t.link_type === 'invested_in')).toEqual([
          { to_slug: ACME, link_type: 'invested_in', kind: 'start', occurred_on: '2025-06-01', producer: 'manual' },
          { to_slug: ACME, link_type: 'invested_in', kind: 'end', occurred_on: '2025-12-01', producer: 'manual' },
        ]);

        // Every graph, single-value, and doctor read must hide soft-deleted ACME!
        expect((await engine.getLinks(ALICE, { sourceId: 'default' })).map(l => l.to_slug)).toEqual([BETA]);
        expect(await engine.getBacklinks(ACME, { sourceId: 'default' })).toEqual([]);
        expect((await engine.traverseGraph(ALICE, 2, { sourceId: 'default' })).map(n => n.slug)).not.toContain(ACME);
        const sv = await previewSingleValue(engine, 'default');
        expect(sv.groups.filter(g => g.subject === ALICE)).toEqual([]);
        const statsDuringDelete = await edgeValidityStats(engine);
        expect(statsDuringDelete?.relationships).toEqual({ live: 1 }); // Only ALICE -> BETA works_at is live!

        // Revert git deletion and sync: ACME revives and edges + transitions + link_relationships come back!
        git('checkout', 'HEAD~2', '--', `${ACME}.md`);
        git('add', `${ACME}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'restore acme');
        await sync();

        expect((await engine.getLinks(ALICE, { sourceId: 'default' })).map(l => `${l.to_slug}:${l.link_type}`).sort()).toEqual([
          `${ACME}:invested_in`, `${ACME}:works_at`, `${BETA}:works_at`,
        ]);
        expect((await engine.getBacklinks(ACME, { sourceId: 'default' })).map(l => `${l.from_slug}:${l.link_type}`).sort()).toEqual([
          `${ALICE}:invested_in`, `${ALICE}:works_at`,
        ]);
        expect((await previewSingleValue(engine, 'default')).groups.filter(g => g.subject === ALICE)).toHaveLength(1);
        expect(await rawRelationshipsFrom(engine, 'default')).toEqual([
          { to_slug: ACME, link_type: 'invested_in', status: 'event', first_start: '2025-06-01', last_end: '2025-12-01' },
          { to_slug: ACME, link_type: 'works_at', status: 'live', first_start: '2025-01-01', last_end: null },
          { to_slug: BETA, link_type: 'works_at', status: 'live', first_start: '2024-01-01', last_end: null },
        ]);

        // Also test restore_page after soft-delete + sweepStaleRelationships!
        const liveSnap = (await engine.readPageSnapshot(ACME, { sourceId: 'default' }))!;
        expect(await deletePage.handler(ctx, { slug: ACME, expected_revision: liveSnap.revision })).toMatchObject({ status: 'soft_deleted' });
        await settleManagedGitEffects(engine);
        await sweepStaleRelationships(engine);
        expect(await engine.getBacklinks(ACME, { sourceId: 'default' })).toEqual([]);
        const delSnap = (await engine.readPageSnapshot(ACME, { sourceId: 'default', includeDeleted: true }))!;
        expect(await restorePage.handler(ctx, { slug: ACME, expected_revision: delSnap.revision })).toMatchObject({ status: 'restored' });
        expect((await rawRelationshipsFrom(engine, 'default')).filter(r => r.to_slug === ACME)).toEqual([
          { to_slug: ACME, link_type: 'invested_in', status: 'event', first_start: '2025-06-01', last_end: '2025-12-01' },
          { to_slug: ACME, link_type: 'works_at', status: 'live', first_start: '2025-01-01', last_end: null },
        ]);
      });
      } finally {
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 120_000);

    test('renamed-then-soft-deleted target survives linking-page edits during recovery window and revives cleanly', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        const ctx = ctxFor(engine);
        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2025-06-01', context: 'seed round',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);

        // 1. Rename ACME -> ACME_LABS.
        git('mv', `${ACME}.md`, `${ACME_LABS}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename acme');
        expect((await sync()).renamed).toBe(1);

        // 2. Soft-delete ACME_LABS (ALICE's fence still references old slug ACME!).
        git('rm', `${ACME_LABS}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'soft-delete renamed acme');
        await sync();

        // 3. Edit ALICE + sync + stale-extract + sweep while ACME_LABS is soft-deleted.
        writeAndCommit(ALICE, file(ALICE).replace('distributed systems.', 'distributed systems after rename+delete.'), 'edit alice');
        await sync();
        await extractManagedStaleLinks(engine, { sourceId: 'default', slugs: [ALICE] });
        await sweepStaleRelationships(engine);

        expect(await engine.getLinks(ALICE, { sourceId: 'default' })).toEqual([]);
        expect(await rawEdgesFrom(engine, 'default')).toEqual([{
          to_slug: ACME_LABS, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'seed round',
        }]);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual([{
          to_slug: ACME_LABS, link_type: 'invested_in', kind: 'start', occurred_on: '2025-06-01', producer: 'manual',
        }]);

        // 4. Restore ACME_LABS and verify edge + transitions + relationships immediately appear.
        git('checkout', 'HEAD~2', '--', `${ACME_LABS}.md`);
        git('add', `${ACME_LABS}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'restore acme-labs');
        await sync();

        expect((await engine.getLinks(ALICE, { sourceId: 'default' })).map(l => l.to_slug)).toEqual([ACME_LABS]);
        expect(await rawRelationshipsFrom(engine, 'default')).toEqual([{
          to_slug: ACME_LABS, link_type: 'invested_in', status: 'event', first_start: '2025-06-01', last_end: null,
        }]);
      });
    }, 120_000);

    test('duplicate old-slug + new-slug fence rows avoid Postgres SQLSTATE 21000, prefer canonical over alias, and add_link coalesces', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine);
        // Rename ZEBRA -> ALPHA_CO (alias 'zebra' sorts AFTER canonical 'alpha'!).
        git('mv', `${ZEBRA}.md`, `${ALPHA_CO}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename zebra to alpha');
        expect((await sync()).renamed).toBe(1);

        // Part A: Write BOTH old alias row and new canonical row in one fence (hits fresh INSERT ON CONFLICT DO UPDATE!).
        const bothRows = [
          file(ALICE).trimEnd(),
          '',
          '## Links',
          '<!--- gbrain:links:begin -->',
          '| to | type | source | valid_from | valid_until | context |',
          '| --- | --- | --- | --- | --- | --- |',
          `| ${ZEBRA} | invested_in | manual | 2024-01-01 |  | old alias context |`,
          `| ${ALPHA_CO} | invested_in | manual | 2025-06-01 |  | canonical context |`,
          '<!--- gbrain:links:end -->',
          '',
        ].join('\n');
        await putManagedPage(engine, 'default', ALICE, bothRows);
        await settleManagedGitEffects(engine);

        expect(await rawEdgesFrom(engine, 'default')).toEqual([{
          to_slug: ALPHA_CO, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'canonical context',
        }]);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual([{
          to_slug: ALPHA_CO, link_type: 'invested_in', kind: 'start', occurred_on: '2025-06-01', producer: 'manual',
        }]);

        // Update with canonical omitting valid_from while alias supplies compatible valid_from + canonical supplies valid_until.
        const mergedDates = bothRows
          .replace(`| ${ALPHA_CO} | invested_in | manual | 2025-06-01 |  | canonical context |`, `| ${ALPHA_CO} | invested_in | manual |  | 2026-01-01 | canonical v2 |`);
        await putManagedPage(engine, 'default', ALICE, mergedDates);
        await settleManagedGitEffects(engine);
        expect(await rawEdgesFrom(engine, 'default')).toEqual([{
          to_slug: ALPHA_CO, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'canonical v2',
        }]);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual([
          { to_slug: ALPHA_CO, link_type: 'invested_in', kind: 'start', occurred_on: '2024-01-01', producer: 'manual' },
          { to_slug: ALPHA_CO, link_type: 'invested_in', kind: 'end', occurred_on: '2026-01-01', producer: 'manual' },
        ]);

        // Part B: add_link on a canonical slug coalesces onto an existing old-slug alias fence row instead of duplicating.
        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'advises', valid_from: '2025-02-01', context: 'initial note',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        git('mv', `${ACME}.md`, `${ACME_LABS}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename acme');
        await sync();

        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME_LABS, link_type: 'advises', valid_until: '2026-02-01',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);

        const fenceText = file(ALICE);
        expect(fenceText).not.toContain(`| ${ACME} | advises |`);
        expect(fenceText).toContain(`| ${ACME_LABS} | advises | manual | 2025-02-01 | 2026-02-01 | initial note |`);
        expect((await rawTransitionsFrom(engine, 'default')).filter(t => t.to_slug === ACME_LABS && t.link_type === 'advises')).toEqual([
          { to_slug: ACME_LABS, link_type: 'advises', kind: 'start', occurred_on: '2025-02-01', producer: 'manual' },
          { to_slug: ACME_LABS, link_type: 'advises', kind: 'end', occurred_on: '2026-02-01', producer: 'manual' },
        ]);
      });
    }, 120_000);

    test('remove_link resolves canonical and old alias slugs accurately, preserves reused old slugs, and enforces remote visibility on renamed hidden targets', async () => {
      await withManagedGitBrain(backend, async ({ engine, env, git, sync, file, writeAndCommit }) => {
        const ctx = ctxFor(engine);
        // Add private page then rename it later for remote visibility check.
        writeAndCommit(SECRET_OLD, note('Secret Co', 'Private target.', ['type: company', 'visibility: private']), 'add private page');
        await sync();

        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2025-06-01',
        })).toEqual({ status: 'ok' });
        expect(await addLink.handler(ctx, {
          from: ALICE, to: SECRET_OLD, link_type: 'invested_in', valid_from: '2025-05-01',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);

        git('mv', `${ACME}.md`, `${ACME_LABS}.md`);
        git('mv', `${SECRET_OLD}.md`, `${SECRET_NEW}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename acme and secret');
        expect((await sync()).renamed).toBe(2);

        // 1. remove_link by NEW canonical slug removes old-slug fence row + DB edge + transitions.
        expect(await removeLink.handler(ctx, { from: ALICE, to: ACME_LABS, link_type: 'invested_in' })).toEqual({ status: 'ok', removed: 1 });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).not.toContain(`| ${ACME} |`);
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME_LABS)).toEqual([]);
        expect((await rawTransitionsFrom(engine, 'default')).filter(t => t.to_slug === ACME_LABS)).toEqual([]);

        // Subsequent edit + sync does NOT resurrect it.
        writeAndCommit(ALICE, file(ALICE).replace('distributed systems.', 'distributed systems updated.'), 'edit alice');
        await sync();
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME_LABS)).toEqual([]);

        // 2. remove_link by OLD alias slug returns removed: 1, removes fence row + edge + transitions, and reports derived_from_text!
        const withOldRowAndWiki = file(ALICE)
          .replace('distributed systems updated.', `distributed systems updated, mentions [[${ACME}]].`)
          .replace('<!--- gbrain:links:end -->', `| ${ACME} | advises | manual | 2025-03-01 |  | old alias row |\n<!--- gbrain:links:end -->`);
        await putManagedPage(engine, 'default', ALICE, withOldRowAndWiki);
        await settleManagedGitEffects(engine);
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME_LABS).map(e => e.link_source).sort()).toEqual(['manual', 'markdown']);

        const removedByAlias = await removeLink.handler(ctx, { from: ALICE, to: ACME }) as Record<string, unknown>;
        expect(removedByAlias).toMatchObject({
          status: 'ok',
          removed: 1,
          derived_from_text: [{ link_source: 'markdown' }],
        });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).not.toContain(`| ${ACME} |`);
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME_LABS && e.link_source === 'manual')).toEqual([]);

        // 3. Reused old slug isolation: a new live page at ACME is NOT touched when removing ACME_LABS.
        writeAndCommit(ACME, note('New Acme', 'Reused slug.', ['type: company']), 'reuse acme');
        await sync();
        expect(await addLink.handler(ctx, { from: ALICE, to: ACME, link_type: 'invested_in' })).toEqual({ status: 'ok' });
        expect(await addLink.handler(ctx, { from: ALICE, to: ACME_LABS, link_type: 'invested_in' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(await removeLink.handler(ctx, { from: ALICE, to: ACME_LABS, link_type: 'invested_in' })).toEqual({ status: 'ok', removed: 1 });
        await settleManagedGitEffects(engine);
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.link_type === 'invested_in' && e.to_slug === ACME).length).toBe(1);
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.link_type === 'invested_in' && e.to_slug === ACME_LABS)).toEqual([]);

        // 4. Remote visibility enforcement: non-private remote writer calling remove_link/add_link via OLD alias slug of renamed private target!
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        const minted = await mintLegacyToken(engine, { name: 'writer-13094', scopes: ['read', 'write'], takesHolders: ['world'] });
        const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
        const callRemote = async (op: string, params: Record<string, unknown>) => {
          const out = await withEnv(env, () => dispatchToolCall(engine, op, params, {
            remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
          }));
          const text = out.content.map(c => c.text).join('\n');
          return { isError: out.isError === true, json: JSON.parse(text) as Record<string, unknown> };
        };

        const beforeSecretEdges = (await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === SECRET_NEW);
        const beforeSecretTx = (await rawTransitionsFrom(engine, 'default')).filter(t => t.to_slug === SECRET_NEW);
        expect(beforeSecretEdges.length).toBe(1);
        expect(beforeSecretTx.length).toBe(1);

        const missingRm = await callRemote('remove_link', { from: ALICE, to: 'companies/never-existed-example', link_type: 'invested_in', request_id: randomUUID() });
        const oldAliasRm = await callRemote('remove_link', { from: ALICE, to: SECRET_OLD, link_type: 'invested_in', request_id: randomUUID() });
        const newCanonRm = await callRemote('remove_link', { from: ALICE, to: SECRET_NEW, link_type: 'invested_in', request_id: randomUUID() });
        expect(oldAliasRm).toEqual(missingRm);
        expect(newCanonRm).toEqual(missingRm);
        expect(oldAliasRm.json).toEqual({ status: 'ok', removed: 0 });

        const missingAdd = await callRemote('add_link', { from: ALICE, to: 'companies/never-existed-example', link_type: 'advises', request_id: randomUUID() });
        const oldAliasAdd = await callRemote('add_link', { from: ALICE, to: SECRET_OLD, link_type: 'advises', request_id: randomUUID() });
        expect({ isError: oldAliasAdd.isError, code: oldAliasAdd.json.code }).toEqual({ isError: missingAdd.isError, code: missingAdd.json.code });

        // Secret edge, transitions, and fence row must remain completely intact!
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === SECRET_NEW)).toEqual(beforeSecretEdges);
        expect((await rawTransitionsFrom(engine, 'default')).filter(t => t.to_slug === SECRET_NEW)).toEqual(beforeSecretTx);
        expect(file(ALICE)).toContain(`| ${SECRET_OLD} | invested_in |`);
      });
    }, 120_000);
  });

  describe(`${backend}: #13094 Row 11 cross-source liveSlugAliases parity and scope isolation`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const ON = { GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: '1' };
    const OFF = { GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: undefined };

    async function setFederated(sourceId: string, federated: boolean) {
      await engine.executeRaw(`UPDATE sources SET config=$2::text::jsonb WHERE id=$1`, [sourceId, JSON.stringify(federated ? { federated: true } : {})]);
    }
    async function derive(sourceId: string, slug: string) {
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId }))!;
      const prepared = await prepareAutomaticLinks(engine, slug, { ...snapshot.page, frontmatter: snapshot.page.frontmatter ?? {} }, sourceId);
      return engine.transaction(async tx => { await tx.lockPageKeys(prepared.pageKeys); return prepared.apply(tx); });
    }
    async function edgesOf(sourceId: string, slug: string) {
      const rows = await engine.executeRaw<{ edge: string }>(
        `SELECT f.source_id||':'||f.slug||' > '||t.source_id||':'||t.slug||' '||l.link_type||' '||l.resolution_type AS edge
         FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
         WHERE f.source_id=$1 AND f.slug=$2 ORDER BY 1`,
        [sourceId, slug],
      );
      return rows.map(r => r.edge);
    }

    beforeAll(async () => {
      const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.executeRaw(`INSERT INTO sources(id,name,config,archived) VALUES('alpha','alpha','{}',false),('beta','beta','{}',false),('gamma','gamma','{}',true)`);
      // Target in beta renamed from people/bob-example -> people/bob-smith-example.
      await engine.putPage('people/bob-smith-example', { type: 'person', title: 'Bob Smith', compiled_truth: 'Bob in beta.', frontmatter: {} }, { sourceId: 'beta' });
      await engine.executeRaw(`INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES('beta', 'people/bob-example', 'people/bob-smith-example')`);
      // Target in archived gamma renamed from people/carol-example -> people/carol-smith-example.
      await engine.putPage('people/carol-smith-example', { type: 'person', title: 'Carol Smith', compiled_truth: 'Carol in archived gamma.', frontmatter: {} }, { sourceId: 'gamma' });
      await engine.executeRaw(`INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES('gamma', 'people/carol-example', 'people/carol-smith-example')`);
      // Origin in alpha references both via source-qualified wikilinks.
      await engine.putPage('notes/origin', {
        type: 'note', title: 'Origin',
        compiled_truth: 'Qualified renamed [[beta:people/bob-example]] and archived [[gamma:people/carol-example]].',
        frontmatter: {},
      }, { sourceId: 'alpha' });
    }, 120_000);
    afterAll(async () => { await close(); });

    test('denies cross-source alias resolution when origin is not federated and cross_source flag is off', () => withEnv(OFF, async () => {
      await setFederated('alpha', false);
      await derive('alpha', 'notes/origin');
      expect(await edgesOf('alpha', 'notes/origin')).toEqual([]);
      const pack = (await loadActivePackForLocalEngine(engine, { sourceId: 'alpha' }))!.manifest;
      await reconcileSourceLinks(engine, 'alpha', { pack });
      expect(await edgesOf('alpha', 'notes/origin')).toEqual([]);
    }), 60_000);

    test('resolves qualified cross-source alias when federated or cross_source flag is on, refuses archived source, and keeps read-side scope isolation', () => withEnv(OFF, async () => {
      await setFederated('alpha', true);
      try {
        await derive('alpha', 'notes/origin');
        expect(await edgesOf('alpha', 'notes/origin')).toEqual(['alpha:notes/origin > beta:people/bob-smith-example mentions qualified']);

        // Stale re-extract and reconcileSourceLinks both preserve the qualified aliased cross-source edge.
        await extractManagedStaleLinks(engine, { sourceId: 'alpha', slugs: ['notes/origin'], maxPages: 1, mentions: false });
        expect(await edgesOf('alpha', 'notes/origin')).toEqual(['alpha:notes/origin > beta:people/bob-smith-example mentions qualified']);

        const pack = (await loadActivePackForLocalEngine(engine, { sourceId: 'alpha' }))!.manifest;
        const swept = await reconcileSourceLinks(engine, 'alpha', { pack });
        expect(swept.ok).toBe(true);
        expect(await edgesOf('alpha', 'notes/origin')).toEqual(['alpha:notes/origin > beta:people/bob-smith-example mentions qualified']);

        // Read-side scope isolation: remote caller granted ONLY alpha sees ZERO cross-source edge; granted alpha+beta sees it.
        const authFor = (allowedSources: string[]) => ({ token: '', clientId: 'client-13094', scopes: ['read'], sourceId: allowedSources[0], allowedSources,
          principal: { kind: 'oauth_client', id: 'client-13094' } }) as AuthInfo;
        const rAlpha = await dispatchToolCall(engine, 'get_links', { slug: 'notes/origin' }, { remote: true, transport: 'http', auth: authFor(['alpha']), sourceId: 'alpha', config: {} as never });
        expect(rAlpha.content.map(c => c.text).join('\n')).not.toContain('bob-smith-example');
        const rBoth = await dispatchToolCall(engine, 'get_links', { slug: 'notes/origin' }, { remote: true, transport: 'http', auth: authFor(['alpha', 'beta']), sourceId: 'alpha', config: {} as never });
        expect(rBoth.content.map(c => c.text).join('\n')).toContain('bob-smith-example');
      } finally {
        await setFederated('alpha', false);
      }

      // Also verify with GBRAIN_LINK_RESOLUTION_CROSS_SOURCE=1 on non-federated alpha.
      await withEnv(ON, async () => {
        await derive('alpha', 'notes/origin');
        expect(await edgesOf('alpha', 'notes/origin')).toEqual(['alpha:notes/origin > beta:people/bob-smith-example mentions qualified']);
      });
    }), 60_000);
  });
}
