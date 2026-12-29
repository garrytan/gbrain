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

import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { mergeTwinInto } from '../src/core/persistence/twin-merge.ts';
import { importManagedFile, importManagedFiles } from '../src/core/persistence/import-mutations.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import { reconcileSourceLinks } from '../src/core/link-reconciliation.ts';
import { sweepStaleRelationships } from '../src/core/link-relationships.ts';
import { previewSingleValue } from '../src/core/link-single-value.ts';
import { edgeValidityStats } from '../src/commands/doctor/checks/edge-validity.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { loadActivePackForLocalEngine } from '../src/core/schema-pack/best-effort.ts';
import { __setPackLocatorForTests, _resetPackLocatorForTests, _resetPackCacheForTests } from '../src/core/schema-pack/index.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { loadEffectiveScopedSlugAliases, loadScopedLiveSlugAliases, resolveLinksFenceTargets, resolveLinkTargetWithAliases, retireStaleSlugAlias } from '../src/core/engine-sql/links-fence-targets.ts';
import { prepareManualLinkMutation } from '../src/core/persistence/manual-links.ts';
import { remoteWriteTargetHidden } from '../src/core/persistence/page-visibility.ts';
import { readPhantomResidueTombstones } from '../src/core/engine-sql/phantom-residue.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { projectLinksFence } from '../src/core/links-fence-projection.ts';
import { setPackRelationSemantics } from '../src/core/link-validity.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';

import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const logger = { info() {}, warn() {}, error() {} };
const addLink = operations.find(o => o.name === 'add_link')!;
const removeLink = operations.find(o => o.name === 'remove_link')!;
const deletePage = operations.find(o => o.name === 'delete_page')!;
const restorePage = operations.find(o => o.name === 'restore_page')!;
const getLinksOp = operations.find(o => o.name === 'get_links')!;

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
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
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
        expect(await addLink.handler(ctx, { from: ALICE, to: ZEBRA, link_type: 'invested_in', valid_from: '2024-01-01', context: 'old alias context' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        const beforeRename = file(ALICE);
        // Rename ZEBRA -> ALPHA_CO (alias 'zebra' sorts AFTER canonical 'alpha'!).
        git('mv', `${ZEBRA}.md`, `${ALPHA_CO}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename zebra to alpha');
        expect((await sync()).renamed).toBe(1);

        // Part A: write a new canonical row beside the old alias row in one fence.
        const bothRows = beforeRename.replace('<!--- gbrain:links:end -->',
          `| ${ALPHA_CO} | invested_in | manual | 2025-06-01 |  | canonical context |\n<!--- gbrain:links:end -->`);
        await putManagedPage(engine, 'default', ALICE, bothRows);
        await settleManagedGitEffects(engine);

        expect(await rawEdgesFrom(engine, 'default')).toEqual([{
          to_slug: ALPHA_CO, link_type: 'invested_in', link_source: 'manual', origin_field: 'links_fence', context: 'canonical context',
        }]);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual(['2024-01-01', '2025-06-01'].map(occurred_on => ({
          to_slug: ALPHA_CO, link_type: 'invested_in', kind: 'start', occurred_on, producer: 'manual',
        })));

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

        // expiry-clock-ok: static historical link transition date round-tripped through fence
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
        expect(await addLink.handler(ctx, {
          from: ALICE, to: ACME, link_type: 'advises', valid_from: '2025-03-01', context: 'old alias row',
        })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);

        git('mv', `${ACME}.md`, `${ACME_LABS}.md`);
        git('mv', `${SECRET_OLD}.md`, `${SECRET_NEW}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename acme and secret');
        expect((await sync()).renamed).toBe(2);

        // 1. remove_link by NEW canonical slug removes old-slug fence row + DB edge + transitions.
        expect(await removeLink.handler(ctx, { from: ALICE, to: ACME_LABS, link_type: 'invested_in' })).toEqual({ status: 'ok', removed: 1 });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).not.toContain(`| ${ACME} | invested_in |`);
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME_LABS && e.link_type === 'invested_in')).toEqual([]);
        expect((await rawTransitionsFrom(engine, 'default')).filter(t => t.to_slug === ACME_LABS && t.link_type === 'invested_in')).toEqual([]);

        // Subsequent edit + sync does NOT resurrect it.
        writeAndCommit(ALICE, file(ALICE).replace('distributed systems.', 'distributed systems updated.'), 'edit alice');
        await sync();
        expect((await rawEdgesFrom(engine, 'default')).filter(e => e.to_slug === ACME_LABS && e.link_type === 'invested_in')).toEqual([]);

        // 2. remove_link by OLD alias slug returns removed: 1, removes fence row + edge + transitions, and reports derived_from_text!
        await putManagedPage(engine, 'default', ALICE, file(ALICE).replace('distributed systems updated.', `distributed systems updated, mentions [[${ACME}]].`));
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
    afterAll(async () => { await close?.(); });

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

  describe(`${backend}: #13094 Pass 2 hardening — reused-slug soft-delete, tx-safe to_regclass, publish-time TOCTOU/owner parity, and fresh-process pack restore`, () => {
    test('reused-then-soft-deleted slug never hijacks links to legacy target, while twin-merge redirects remain active', async () => {
      const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const ALICE = 'people/alice-reuse-example';
        const OLD = 'companies/reused-example';
        const LEGACY = 'companies/legacy-example';
        const TWIN_OLD = 'companies/twin-old-example';
        const TWIN_CANON = 'companies/twin-canon-example';

        await engine.putPage(ALICE, { type: 'person', title: 'Alice Reuse', compiled_truth: 'Alice.', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(OLD, { type: 'company', title: 'Old Corp', compiled_truth: 'Original.', frontmatter: {} }, { sourceId: 'default' });
        expect(await engine.updateSlug(OLD, LEGACY, { sourceId: 'default' })).toBe(1);
        await engine.executeRaw("UPDATE slug_aliases SET created_at = now() - interval '10 seconds' WHERE source_id = 'default' AND alias_slug = $1", [OLD]);

        await engine.putPage(OLD, { type: 'company', title: 'Reused Corp', compiled_truth: 'Brand new page at OLD.', frontmatter: {} }, { sourceId: 'default' });
        const reusedPage = (await engine.getPage(OLD, { sourceId: 'default' }))!;
        const legacyPage = (await engine.getPage(LEGACY, { sourceId: 'default' }))!;
        expect(reusedPage.id).not.toBe(legacyPage.id);

        await engine.softDeletePage(OLD, { sourceId: 'default' });

        const resolved = await resolveLinksFenceTargets(engine, 'default', [OLD, LEGACY]);
        expect(resolved.get(OLD)).toMatchObject({ id: Number(reusedPage.id), slug: OLD, rank: 3, deleted: true });
        expect(resolved.get(LEGACY)).toMatchObject({ id: Number(legacyPage.id), slug: LEGACY, rank: 0, deleted: false });

        const legacyWithAliases = await resolveLinkTargetWithAliases(engine, 'default', LEGACY);
        expect(legacyWithAliases?.aliases ?? []).not.toContain(OLD);

        const scoped = await loadScopedLiveSlugAliases(engine, 'default', [{ sourceId: 'default', targetSlug: OLD }]);
        expect(scoped.has(`default\u0000${OLD}`)).toBe(false);
        const eff = await loadEffectiveScopedSlugAliases(engine, 'default', false);
        expect(eff.has(`default\u0000${OLD}`)).toBe(false);

        const alicePage = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
        await engine.transaction(tx => projectLinksFence(tx, { id: alicePage.id, source_id: 'default' }, [
          { to: OLD, type: 'advises', source: 'manual', context: 'reused target' },
        ]));
        const edges = await engine.executeRaw<{ to_page_id: number; to_slug: string }>(
          'SELECT l.to_page_id, p.slug AS to_slug FROM links l JOIN pages p ON p.id = l.to_page_id WHERE l.from_page_id = $1',
          [alicePage.id],
        );
        expect(edges.map(e => ({ id: Number(e.to_page_id), slug: e.to_slug }))).toEqual([
          { id: Number(reusedPage.id), slug: OLD },
        ]);

        await engine.transaction(tx => retireStaleSlugAlias(tx, 'default', OLD));
        const remainingAlias = await engine.executeRaw("SELECT 1 FROM slug_aliases WHERE source_id = 'default' AND alias_slug = $1", [OLD]);
        expect(remainingAlias).toEqual([]);
        const archivedHistory = await engine.executeRaw<{ new_slug: string }>(
          "SELECT new_slug FROM slug_rename_history WHERE source_id = 'default' AND old_slug = $1",
          [OLD],
        );
        expect(archivedHistory.map(r => r.new_slug)).toContain(LEGACY);

        // Twin-merge / page-to-alias control: soft-deleted redirect created BEFORE alias still resolves to canonical.
        await engine.putPage(TWIN_OLD, { type: 'company', title: 'Twin Old', compiled_truth: 'Redirect.', frontmatter: {} }, { sourceId: 'default' });
        await engine.putPage(TWIN_CANON, { type: 'company', title: 'Twin Canon', compiled_truth: 'Survivor.', frontmatter: {} }, { sourceId: 'default' });
        await engine.executeRaw("UPDATE pages SET created_at = now() - interval '10 seconds' WHERE source_id = 'default' AND slug = $1", [TWIN_OLD]);
        await engine.softDeletePage(TWIN_OLD, { sourceId: 'default' });
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'page_to_alias')",
          [TWIN_OLD, TWIN_CANON],
        );
        const twinResolved = await resolveLinksFenceTargets(engine, 'default', [TWIN_OLD]);
        expect(twinResolved.get(TWIN_OLD)?.slug).toBe(TWIN_CANON);
        expect(twinResolved.get(TWIN_OLD)?.rank).toBe(1);
      } finally {
        await close();
      }
    }, 60_000);

    test('resolveLinksFenceTargets and alias loaders probe to_regclass without aborting an active Postgres transaction when slug_aliases is absent', async () => {
      const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.putPage('companies/no-alias-table-example', {
          type: 'company', title: 'No Alias Table', compiled_truth: 'Live page.', frontmatter: {},
        }, { sourceId: 'default' });
        const result = await engine.transaction(async tx => {
          await tx.executeRaw('DROP TABLE IF EXISTS slug_aliases CASCADE');
          const targets = await resolveLinksFenceTargets(tx, 'default', ['companies/no-alias-table-example']);
          const withAliases = await resolveLinkTargetWithAliases(tx, 'default', 'companies/no-alias-table-example');
          const scoped = await loadScopedLiveSlugAliases(tx, 'default', [{ sourceId: 'default', targetSlug: 'companies/no-alias-table-example' }]);
          const effective = await loadEffectiveScopedSlugAliases(tx, 'default', false);
          await retireStaleSlugAlias(tx, 'default', 'companies/no-alias-table-example');
          const [ping] = await tx.executeRaw<{ ok: number }>('SELECT 1 AS ok');
          return { target: targets.get('companies/no-alias-table-example'), aliases: withAliases?.aliases, scopedSize: scoped.size, effSize: effective.size, ok: Number(ping?.ok) };
        });
        expect(result.target?.slug).toBe('companies/no-alias-table-example');
        expect(result.aliases).toEqual([]);
        expect(result.scopedSize).toBe(0);
        expect(result.effSize).toBe(0);
        expect(result.ok).toBe(1);
      } finally {
        await close();
      }
    }, 60_000);

    test('prepareManualLinkMutation enforces publish-time visibility, OV3 canonicalTo, TOCTOU additionalPageKeys/validate(tx), and remote owner parity', async () => {
      await withManagedGitBrain(backend, async ({ engine, env, git, sync, writeAndCommit }) => {
        await engine.setConfig('access.owner_member', 'alice-example');
        await engine.executeRaw("INSERT INTO access_members (id) VALUES ('alice-example'), ('bob-example') ON CONFLICT DO NOTHING");
        __resetPrivateVisibilityCacheForTests();

        const PUB = 'people/public-writer-example';
        const SECRET_V1 = 'companies/secret-v1-example';
        const SECRET_V2 = 'companies/secret-v2-example';
        const FLIP_TARGET = 'companies/flip-target-example';
        const ctx = ctxFor(engine);
        const config = ctx.config;

        writeAndCommit(PUB, note('Public Writer', 'Open page.', ['type: person']), 'add pub');
        writeAndCommit(SECRET_V1, note('Secret Corp', 'Private page.', ['type: company', 'visibility: private']), 'add secret');
        writeAndCommit(FLIP_TARGET, note('Flip Corp', 'Initially public.', ['type: company']), 'add flip');
        await sync();
        await addLink.handler(ctx, { from: PUB, to: SECRET_V1, link_type: 'advises', context: 'owner link' });
        await settleManagedGitEffects(engine);

        git('mv', `${SECRET_V1}.md`, `${SECRET_V2}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-m', 'rename secret target');
        await sync();

        const ownerMinted = await mintLegacyToken(engine, { name: 'owner-alice', scopes: ['read', 'write'], takesHolders: ['world'] });
        await engine.executeRaw("UPDATE access_tokens SET member_id = 'alice-example' WHERE id = $1::uuid", [ownerMinted.id]);
        const bobMinted = await mintLegacyToken(engine, { name: 'member-bob', scopes: ['read', 'write'], takesHolders: ['world'] });
        await engine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE id = $1::uuid", [bobMinted.id]);

        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        const ownerAuth = await provider.verifyAccessToken(ownerMinted.token) as unknown as AuthInfo;
        const bobAuth = await provider.verifyAccessToken(bobMinted.token) as unknown as AuthInfo;
        const pubSnap = (await engine.readPageSnapshot(PUB, { sourceId: 'default' }))!;

        const makeRow = (operation: 'add_link' | 'remove_link', tokenId: string, to: string, extraAuth: Record<string, unknown> = {}): WriteRequest => ({
          request_id: randomUUID(),
          operation,
          source_id: 'default',
          source_incarnation: 'inc-1',
          slug: PUB,
          page_id: pubSnap.page.id,
          intent: { slug: PUB, to, link_type: 'advises', ...(operation === 'add_link' ? { context: 'queued' } : {}) },
          authority: {
            remote: true,
            principal: { kind: 'legacy_token', id: tokenId },
            scopes: ['read', 'write'],
            sourceId: 'default',
            sourceIncarnation: 'inc-1',
            slug: PUB,
            excludePrivate: true,
            ...extraAuth,
          },
        } as unknown as WriteRequest);

        const bobRmPrep = await prepareManualLinkMutation(engine, makeRow('remove_link', bobMinted.id, SECRET_V1), config);
        expect(bobRmPrep.noop).toBe(true);
        expect(await bobRmPrep.apply(engine)).toEqual({ status: 'ok', removed: 0 });

        await expect(prepareManualLinkMutation(engine, makeRow('add_link', bobMinted.id, SECRET_V1), config))
          .rejects.toMatchObject({ code: 'page_not_found' });

        await expect(prepareManualLinkMutation(engine, makeRow('add_link', bobMinted.id, SECRET_V1, {
          attestedOp: 'memory_propose',
          actingFor: ['member:bob-example'],
        }), config)).rejects.toMatchObject({ code: 'page_not_found' });

        const addPrep = await prepareManualLinkMutation(engine, makeRow('add_link', bobMinted.id, FLIP_TARGET), config);
        expect(addPrep.additionalPageKeys).toContainEqual({ sourceId: 'default', slug: FLIP_TARGET });
        const rmPrep = await prepareManualLinkMutation(engine, makeRow('remove_link', bobMinted.id, FLIP_TARGET), config);
        expect(rmPrep.additionalPageKeys).toContainEqual({ sourceId: 'default', slug: FLIP_TARGET });

        await putManagedPage(engine, 'default', FLIP_TARGET, note('Flip Corp', 'Now private.', ['type: company', 'visibility: private']));
        await settleManagedGitEffects(engine);
        await expect(engine.transaction(tx => addPrep.validate!(tx))).rejects.toMatchObject({ code: 'page_not_found' });
        await expect(engine.transaction(tx => rmPrep.validate!(tx))).rejects.toMatchObject({ code: 'revision_conflict' });

        const callAs = async (auth: AuthInfo, op: string, params: Record<string, unknown>) => {
          const out = await withEnv(env, () => dispatchToolCall(engine, op, params, {
            remote: true, transport: 'http', auth, sourceId: 'default', config, takesHoldersAllowList: ['world'],
          }));
          return { isError: out.isError === true, json: JSON.parse(out.content.map(c => c.text).join('\n')) as Record<string, unknown> };
        };
        const ownerRm = await callAs(ownerAuth, 'remove_link', { from: PUB, to: SECRET_V1, link_type: 'advises', request_id: randomUUID() });
        expect(ownerRm.isError).toBe(false);
        expect(ownerRm.json).toMatchObject({ status: 'ok', removed: 1 });
        await settleManagedGitEffects(engine);

        const ownerAdd = await callAs(ownerAuth, 'add_link', { from: PUB, to: SECRET_V2, link_type: 'advises', context: 'owner re-add', request_id: randomUUID() });
        expect(ownerAdd.isError).toBe(false);
        expect(ownerAdd.json).toMatchObject({ status: 'ok' });
        await settleManagedGitEffects(engine);

        const bobRm = await callAs(bobAuth, 'remove_link', { from: PUB, to: SECRET_V2, link_type: 'advises', request_id: randomUUID() });
        expect(bobRm.json).toEqual({ status: 'ok', removed: 0 });
        const bobAdd = await callAs(bobAuth, 'add_link', { from: PUB, to: SECRET_V2, link_type: 'advises', request_id: randomUUID() });
        expect(bobAdd.isError).toBe(true);
        expect(bobAdd.json.code).toBe('page_not_found');

        // 6. Alias-set lock + validate(tx) check: targetAliases are included in additionalPageKeys and mid-prep alias changes fail with revision_conflict.
        const ALIAS_OLD = 'companies/alias-lock-v1-example';
        const ALIAS_NEW = 'companies/alias-lock-v2-example';
        writeAndCommit(ALIAS_OLD, note('Alias Lock', 'Public target.', ['type: company']), 'add alias lock');
        await sync();
        git('mv', `${ALIAS_OLD}.md`, `${ALIAS_NEW}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-m', 'rename alias lock');
        await sync();
        const aliasAddPrep = await prepareManualLinkMutation(engine, makeRow('add_link', bobMinted.id, ALIAS_NEW), config);
        expect(aliasAddPrep.additionalPageKeys).toContainEqual({ sourceId: 'default', slug: ALIAS_NEW });
        expect(aliasAddPrep.additionalPageKeys).toContainEqual({ sourceId: 'default', slug: ALIAS_OLD });
        await putManagedPage(engine, 'default', ALIAS_OLD, note('Reused Alias Lock', 'Claims old alias.', ['type: company']));
        await settleManagedGitEffects(engine);
        await expect(engine.transaction(tx => aliasAddPrep.validate!(tx))).rejects.toMatchObject({ code: 'revision_conflict' });

        // 7. Restoring a soft-deleted tombstone that had a slug_aliases redirect retires the stale alias so a later soft-delete never resurrects it.
        const REV_OLD = 'companies/revive-old-example';
        const REV_CANON = 'companies/revive-canon-example';
        writeAndCommit(REV_OLD, note('Revive Old', 'Will be tombstoned.', ['type: company']), 'add rev old');
        writeAndCommit(REV_CANON, note('Revive Canon', 'Survivor.', ['type: company']), 'add rev canon');
        await sync();
        const revOldSnap = (await engine.readPageSnapshot(REV_OLD, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: REV_OLD, expected_revision: revOldSnap.revision });
        await settleManagedGitEffects(engine);
        const attr = await maintenanceAttribution(engine);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'rename') ON CONFLICT DO NOTHING", [REV_OLD, REV_CANON]), attr));
        const revDelSnap = (await engine.readPageSnapshot(REV_OLD, { sourceId: 'default', includeDeleted: true }))!;
        await restorePage.handler(ctx, { slug: REV_OLD, expected_revision: revDelSnap.revision });
        await settleManagedGitEffects(engine);
        expect(await engine.executeRaw("SELECT 1 FROM slug_aliases WHERE source_id = 'default' AND alias_slug = $1", [REV_OLD])).toEqual([]);
        const revRestoredSnap = (await engine.readPageSnapshot(REV_OLD, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: REV_OLD, expected_revision: revRestoredSnap.revision });
        await settleManagedGitEffects(engine);
        const revAfterRedel = await resolveLinksFenceTargets(engine, 'default', [REV_OLD]);
        expect(revAfterRedel.get(REV_OLD)).toMatchObject({ slug: REV_OLD, rank: 3, deleted: true });
      });
    }, 120_000);

    test('fresh-process restore of soft-deleted target primes pack-declared temporal semantics so ended edges never resurface as live', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-13094-pack-manifest-'));
      const customPack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'custom-board-13094',
        version: '1.0.0',
        extends: null,
        page_types: [],
        frontmatter_links: [],
        link_types: [
          { name: 'board_member', temporal: 'state' as const },
        ],
      };
      try {
        writeFileSync(join(packDir, 'pack.json'), JSON.stringify(customPack));
        __setPackLocatorForTests(name => name === customPack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
        _resetPackCacheForTests();
        await withManagedGitBrain(backend, async ({ engine }) => {
          await engine.setConfig('schema_pack', customPack.name);
          const ctx = ctxFor(engine);
          const BOB = 'people/bob-board-example';
          const BETA_BOARD = 'companies/beta-board-example';

          await putManagedPage(engine, 'default', BOB, note('Bob Board', 'Person.', ['type: person']));
          await putManagedPage(engine, 'default', BETA_BOARD, note('Beta Board', 'Company.', ['type: company']));
          await addLink.handler(ctx, {
            from: BOB, to: BETA_BOARD, link_type: 'board_member',
            valid_from: '2020-01-01', valid_until: '2022-01-01', context: 'former seat',
          });
          await settleManagedGitEffects(engine);

          const liveBefore = (await getLinksOp.handler(ctx, { slug: BOB, link_type: 'board_member', status: 'live' }) as Array<Record<string, unknown>>);
          const endedBefore = (await getLinksOp.handler(ctx, { slug: BOB, link_type: 'board_member', status: 'ended' }) as Array<Record<string, unknown>>);
          expect(liveBefore).toEqual([]);
          expect(endedBefore.length).toBe(1);

          const betaSnap = (await engine.readPageSnapshot(BETA_BOARD, { sourceId: 'default' }))!;
          await deletePage.handler(ctx, { slug: BETA_BOARD, expected_revision: betaSnap.revision });
          await settleManagedGitEffects(engine);
          setPackRelationSemantics(new Map());

          const deletedSnap = (await engine.readPageSnapshot(BETA_BOARD, { sourceId: 'default', includeDeleted: true }))!;
          await restorePage.handler(ctx, { slug: BETA_BOARD, expected_revision: deletedSnap.revision });
          await settleManagedGitEffects(engine);

          const liveAfter = (await getLinksOp.handler(ctx, { slug: BOB, link_type: 'board_member', status: 'live' }) as Array<Record<string, unknown>>);
          const endedAfter = (await getLinksOp.handler(ctx, { slug: BOB, link_type: 'board_member', status: 'ended' }) as Array<Record<string, unknown>>);
          expect(liveAfter).toEqual([]);
          expect(endedAfter.length).toBe(1);
        });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 120_000);

    test('p3 security fix: private soft-deleted twin aliased to public survivor stays hidden on unmanaged & managed remove_link/add_link, remoteWriteTargetHidden works outside withEngineScope with owner_only sources, and OV3/mid-prep soft-delete execute directly', async () => {
      // 1. Unmanaged brain: soft-deleted private twin aliased to live public survivor must NOT be mutable via remote remove_link.
      const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      const { engine: rawEngine, close: rawClose } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const PUB = 'people/pub-twin-example';
        const SURVIVOR = 'companies/public-survivor-example';
        const PRIV_TWIN = 'companies/private-twin-example';
        await rawEngine.putPage(PUB, { type: 'person', title: 'Pub Twin', compiled_truth: 'Public person.', frontmatter: {} }, { sourceId: 'default' });
        await rawEngine.putPage(SURVIVOR, { type: 'company', title: 'Public Survivor', compiled_truth: 'Public survivor.', frontmatter: {} }, { sourceId: 'default' });
        await rawEngine.putPage(PRIV_TWIN, { type: 'company', title: 'Private Twin', compiled_truth: 'Private twin.', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
        await rawEngine.executeRaw("UPDATE pages SET created_at = now() - interval '10 seconds' WHERE source_id = 'default' AND slug = $1", [PRIV_TWIN]);
        await rawEngine.addLink(PUB, PRIV_TWIN, 'private twin edge', 'advises', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
        await rawEngine.softDeletePage(PRIV_TWIN, { sourceId: 'default' });
        await rawEngine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'twin_merge')", [PRIV_TWIN, SURVIVOR]);
        await rawEngine.executeRaw("INSERT INTO access_members (id) VALUES ('bob-example') ON CONFLICT DO NOTHING");
        const bobTok = await mintLegacyToken(rawEngine, { name: 'bob-unmanaged', scopes: ['read', 'write'], takesHolders: ['world'] });
        await rawEngine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE id = $1::uuid", [bobTok.id]);
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(rawEngine), transaction: fn => rawEngine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        const bobAuth = await provider.verifyAccessToken(bobTok.token) as unknown as AuthInfo;
        __resetPrivateVisibilityCacheForTests();

        const unmOut = await dispatchToolCall(rawEngine, 'remove_link', { from: PUB, to: PRIV_TWIN, link_type: 'advises' }, {
          remote: true, transport: 'http', auth: bobAuth, sourceId: 'default', config: { engine: backend, embedding_disabled: true } as never, takesHoldersAllowList: ['world'],
        });
        expect(JSON.parse(unmOut.content.map(c => c.text).join('\n'))).toEqual({ status: 'ok', removed: 0 });
        const twinEdges = await rawEngine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.slug=$1 AND t.slug=$2', [PUB, PRIV_TWIN]);
        expect(Number(twinEdges[0]?.n ?? 0)).toBe(1);

        // 2. remoteWriteTargetHidden outside withEngineScope with an owner_only source (imessage) must NOT hide public default-source target.
        await rawEngine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('imessage-13094', 'iMessage', '{\"kind\":\"imessage\"}'::jsonb) ON CONFLICT (id) DO NOTHING");
        __resetPrivateVisibilityCacheForTests();
        const bobAuthority = {
          remote: true,
          principal: { kind: 'legacy_token' as const, id: bobTok.id },
          scopes: ['read', 'write'],
          sourceId: 'default',
          sourceIncarnation: 'inc-1',
          slug: PUB,
          excludePrivate: true,
        };
        expect(await remoteWriteTargetHidden(rawEngine, bobAuthority as never, 'default', SURVIVOR)).toBe(false);
        expect(await remoteWriteTargetHidden(rawEngine, bobAuthority as never, 'default', PRIV_TWIN)).toBe(true);
      } finally {
        await rawClose();
      }

      // 3. Managed brain: private soft-deleted twin aliased to public survivor + direct OV3 linkTargetReadable + mid-prepare soft-delete in validate(tx).
      await withManagedGitBrain(backend, async ({ engine, env, git, sync, writeAndCommit }) => {
        await engine.executeRaw("INSERT INTO access_members (id) VALUES ('bob-example') ON CONFLICT DO NOTHING");
        const bobMinted = await mintLegacyToken(engine, { name: 'bob-managed', scopes: ['read', 'write'], takesHolders: ['world'] });
        await engine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE id = $1::uuid", [bobMinted.id]);
        __resetPrivateVisibilityCacheForTests();

        const PUB = 'people/pub-managed-twin-example';
        const SURVIVOR = 'companies/pub-survivor-managed-example';
        const PRIV_TWIN = 'companies/priv-twin-managed-example';
        const OV3_OLD = 'companies/ov3-old-example';
        const OV3_NEW = 'companies/ov3-new-example';
        const MID_DEL = 'companies/mid-del-example';
        const ctx = ctxFor(engine);
        const config = ctx.config;

        writeAndCommit(PUB, note('Pub Managed', 'Public.', ['type: person']), 'add pub managed');
        writeAndCommit(SURVIVOR, note('Pub Survivor', 'Public.', ['type: company']), 'add survivor');
        writeAndCommit(PRIV_TWIN, note('Priv Twin', 'Private.', ['type: company', 'visibility: private']), 'add priv twin');
        writeAndCommit(OV3_OLD, note('OV3 Target', 'Public OV3.', ['type: company']), 'add ov3 target');
        writeAndCommit(MID_DEL, note('Mid Del', 'Public target.', ['type: company']), 'add mid del');
        await sync();

        await addLink.handler(ctx, { from: PUB, to: SURVIVOR, link_type: 'advises', context: 'survivor edge' });
        await settleManagedGitEffects(engine);
        const privSnap = (await engine.readPageSnapshot(PRIV_TWIN, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: PRIV_TWIN, expected_revision: privSnap.revision });
        await settleManagedGitEffects(engine);
        const attr = await maintenanceAttribution(engine);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw("UPDATE pages SET created_at = now() - interval '10 seconds' WHERE source_id = 'default' AND slug = $1", [PRIV_TWIN]);
          await tx.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'twin_merge') ON CONFLICT DO NOTHING", [PRIV_TWIN, SURVIVOR]);
        }, attr));

        const pubSnap = (await engine.readPageSnapshot(PUB, { sourceId: 'default' }))!;
        const makeRow = (operation: 'add_link' | 'remove_link', to: string, extraAuth: Record<string, unknown> = {}): WriteRequest => ({
          request_id: randomUUID(),
          operation,
          source_id: 'default',
          source_incarnation: 'inc-1',
          slug: PUB,
          page_id: pubSnap.page.id,
          intent: { slug: PUB, to, link_type: 'advises', ...(operation === 'add_link' ? { context: 'queued' } : {}) },
          authority: {
            remote: true,
            principal: { kind: 'legacy_token', id: bobMinted.id },
            scopes: ['read', 'write'],
            sourceId: 'default',
            sourceIncarnation: 'inc-1',
            slug: PUB,
            excludePrivate: true,
            ...extraAuth,
          },
        } as unknown as WriteRequest);

        // Managed prepareManualLinkMutation must hide PRIV_TWIN even though it aliases to public SURVIVOR.
        const twinRmPrep = await prepareManualLinkMutation(engine, makeRow('remove_link', PRIV_TWIN), config);
        expect(twinRmPrep.noop).toBe(true);
        expect(await twinRmPrep.apply(engine)).toEqual({ status: 'ok', removed: 0 });
        await expect(prepareManualLinkMutation(engine, makeRow('add_link', PRIV_TWIN), config)).rejects.toMatchObject({ code: 'page_not_found' });

        // Direct OV3 linkTargetReadable on a renamed-then-soft-deleted PUBLIC target (remoteWriteTargetHidden returns false).
        git('mv', `${OV3_OLD}.md`, `${OV3_NEW}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-m', 'rename ov3 target');
        await sync();
        const ov3Snap = (await engine.readPageSnapshot(OV3_NEW, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: OV3_NEW, expected_revision: ov3Snap.revision });
        await settleManagedGitEffects(engine);
        await expect(prepareManualLinkMutation(engine, makeRow('add_link', OV3_OLD, {
          attestedOp: 'memory_propose',
          actingFor: ['member:bob-example'],
        }), config)).rejects.toThrow(/was removed or is no longer readable/);

        // Mid-prepare soft-delete of a live public add_link target rejected inside validate(tx).
        const midPrep = await prepareManualLinkMutation(engine, makeRow('add_link', MID_DEL), config);
        const midSnap = (await engine.readPageSnapshot(MID_DEL, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: MID_DEL, expected_revision: midSnap.revision });
        await settleManagedGitEffects(engine);
        await expect(engine.transaction(tx => midPrep.validate!(tx))).rejects.toMatchObject({ code: 'page_not_found' });
        void env;
      });
    }, 120_000);
  });

  describe(`${backend}: #13094 several dated rows for one relationship, and redirects under a page that came back`, () => {
    const NOTE = ['type: person'];
    const twoPeriods = (rows: string[]) => note('Alice Example', ['Alice works on distributed systems.', '', '## Links', '<!--- gbrain:links:begin -->',
      '| to | type | source | valid_from | valid_until | context |', '| --- | --- | --- | --- | --- | --- |', ...rows, '<!--- gbrain:links:end -->'].join('\n'), NOTE);
    const FIRST = `| ${ZEBRA} | works_at | manual | 2019-01-01 | 2020-01-01 | first period |`;
    const SECOND = `| ${ALPHA_CO} | works_at | manual | 2022-01-01 | 2023-01-01 | second period |`;
    // expiry-clock-ok: static historical link transition dates round-tripped through the fence
    const BOTH_PERIODS = ['start 2019-01-01', 'start 2022-01-01', 'end 2020-01-01', 'end 2023-01-01'];
    const dates = async (engine: BrainEngine) => (await rawTransitionsFrom(engine, 'default')).map(t => {
      expect(t.to_slug).toBe(ALPHA_CO);
      return `${t.kind} ${t.occurred_on}`;
    });
    const renameZebra = async (git: (...args: string[]) => string, sync: () => Promise<{ renamed?: number }>) => {
      git('mv', `${ZEBRA}.md`, `${ALPHA_CO}.md`);
      git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename zebra to alpha');
      expect((await sync()).renamed).toBe(1);
    };
    /** Stores the first period under the page's first name, then renames the page. */
    const firstPeriodThenRename = async (engine: BrainEngine, git: (...args: string[]) => string, sync: () => Promise<{ renamed?: number }>) => {
      await putManagedPage(engine, 'default', ALICE, twoPeriods([FIRST]));
      await settleManagedGitEffects(engine);
      await renameZebra(git, sync);
    };

    test('two separate periods under the old and the new name both survive projection and add_link, in the file and the database', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        await firstPeriodThenRename(engine, git, sync);
        await putManagedPage(engine, 'default', ALICE, twoPeriods([FIRST, SECOND]));
        await settleManagedGitEffects(engine);
        expect(await dates(engine)).toEqual(BOTH_PERIODS);
        expect(await rawRelationshipsFrom(engine, 'default')).toMatchObject([{ to_slug: ALPHA_CO, link_type: 'works_at', first_start: '2019-01-01', last_end: '2023-01-01' }]);

        const add = () => addLink.handler(ctxFor(engine), { from: ALICE, to: ALPHA_CO, link_type: 'works_at', context: 'second period, corrected' });
        for (let i = 0; i < 2; i++) {
          expect(await add()).toEqual({ status: 'ok' });
          await settleManagedGitEffects(engine);
          expect(file(ALICE)).toContain(FIRST);
          expect(file(ALICE)).toContain(`| ${ALPHA_CO} | works_at | manual | 2022-01-01 | 2023-01-01 | second period, corrected |`);
          expect(await dates(engine)).toEqual(BOTH_PERIODS);
        }
        expect((await rawEdgesFrom(engine, 'default')).map(e => e.context)).toEqual(['second period, corrected']);
      });
    }, 120_000);

    test('an unchanged links section keeps its date and note while its page is deleted and after it is restored, whatever the row order', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync }) => {
        await firstPeriodThenRename(engine, git, sync);
        for (const rows of [[FIRST, SECOND], [SECOND, FIRST]]) {
          const body = twoPeriods(rows);
          const check = async () => {
            expect(await dates(engine)).toEqual(BOTH_PERIODS);
            expect((await rawEdgesFrom(engine, 'default')).map(e => ({ to: e.to_slug, context: e.context }))).toEqual([{ to: ALPHA_CO, context: 'second period' }]);
          };
          await putManagedPage(engine, 'default', ALICE, body);
          await settleManagedGitEffects(engine);
          await check();
          const live = (await engine.readPageSnapshot(ALPHA_CO, { sourceId: 'default' }))!;
          await deletePage.handler(ctxFor(engine), { slug: ALPHA_CO, expected_revision: live.revision });
          await settleManagedGitEffects(engine);
          await putManagedPage(engine, 'default', ALICE, body.replace('distributed systems.', 'distributed systems and storage.'));
          await settleManagedGitEffects(engine);
          await check();
          const gone = (await engine.readPageSnapshot(ALPHA_CO, { sourceId: 'default', includeDeleted: true }))!;
          await restorePage.handler(ctxFor(engine), { slug: ALPHA_CO, expected_revision: gone.revision });
          await settleManagedGitEffects(engine);
          await check();
          expect(await rawRelationshipsFrom(engine, 'default')).toMatchObject([{ to_slug: ALPHA_CO, first_start: '2019-01-01', last_end: '2023-01-01' }]);
        }
      });
    }, 180_000);

    test('a page brought back by file import, alone or in a batch, or by sync drops its old redirect, so a later delete keeps its dated edge', async () => {
      await withManagedGitBrain(backend, async ({ engine, root, git, sync, writeAndCommit }) => {
        const ctx = ctxFor(engine), attribution = await maintenanceAttribution(engine);
        const IMPORTED = 'companies/revived-import-example', BATCHED = 'companies/revived-batch-example', SYNCED = 'companies/revived-sync-example';
        const remove = async (slug: string) => {
          const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          await deletePage.handler(ctx, { slug, expected_revision: live.revision });
          await settleManagedGitEffects(engine);
        };
        const redirect = (slug: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'rename')", [slug, BETA]), attribution));
        const redirects = async () => (await engine.executeRaw<{ alias_slug: string }>("SELECT alias_slug FROM slug_aliases WHERE source_id='default'")).map(r => r.alias_slug);
        for (const slug of [IMPORTED, BATCHED, SYNCED]) writeAndCommit(slug, note('Revived Example', 'First life.', ['type: company']), `add ${slug}`);
        await sync();
        await remove(IMPORTED);
        await remove(BATCHED);
        git('rm', '-q', `${SYNCED}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'remove a page');
        await sync();
        for (const slug of [IMPORTED, BATCHED, SYNCED]) await redirect(slug);
        expect((await redirects()).sort()).toEqual([BATCHED, IMPORTED, SYNCED]);

        const input = join(root, '..', 'input.md');
        writeFileSync(input, note('Revived Example', 'Second life.', ['type: company']));
        expect((await importManagedFile(engine, input, `${IMPORTED}.md`, { noEmbed: true })).status).toBe('imported');
        await settleManagedGitEffects(engine);
        expect((await redirects()).sort()).toEqual([BATCHED, SYNCED]);

        const batch = await importManagedFiles(engine, [BATCHED, 'companies/other-import-example'].map(slug => ({ filePath: input, sourcePath: `${slug}.md` })), { noEmbed: true });
        expect(batch.map(entry => entry.status === 'fulfilled' && entry.value.status)).toEqual(['imported', 'imported']);
        await settleManagedGitEffects(engine);
        expect(await redirects()).toEqual([SYNCED]);

        writeAndCommit(SYNCED, note('Revived Example', 'Second life.', ['type: company']), 'bring a page back');
        await sync();
        expect((await engine.getPage(SYNCED, { sourceId: 'default' }))?.compiled_truth).toContain('Second life.');
        expect(await redirects()).toEqual([]);

        for (const slug of [IMPORTED, BATCHED, SYNCED]) {
          expect(await addLink.handler(ctx, { from: ALICE, to: slug, link_type: 'works_at', valid_from: '2021-03-04' })).toEqual({ status: 'ok' });
          await settleManagedGitEffects(engine);
          await remove(slug);
        }
        expect(await addLink.handler(ctx, { from: ALICE, to: ACME, link_type: 'advises' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect((await rawTransitionsFrom(engine, 'default')).map(t => `${t.to_slug} ${t.kind} ${t.occurred_on}`)).toEqual([
          `${BATCHED} start 2021-03-04`, `${IMPORTED} start 2021-03-04`, `${SYNCED} start 2021-03-04`]);
      });
    }, 120_000);

    test('purging a page that reused an old name never sends its dated link to the renamed page, while a merged page keeps its dated link', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine), attribution = await maintenanceAttribution(engine);
        const write = <T>(fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => fn(tx), attribution));
        await renameZebra(git, sync);
        for (const route of ['purge', 'retention'] as const) {
          await putManagedPage(engine, 'default', ZEBRA, note('Second Zebra', `Another company, ${route}.`, ['type: company']));
          await settleManagedGitEffects(engine);
          expect(await addLink.handler(ctx, { from: ALICE, to: ZEBRA, link_type: 'works_at', valid_from: '2021-03-04', context: 'second company' })).toEqual({ status: 'ok' });
          await settleManagedGitEffects(engine);
          const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
          await deletePage.handler(ctx, { slug: ZEBRA, expected_revision: live.revision, ...(route === 'purge' ? { purge: true } : {}) });
          await settleManagedGitEffects(engine);
          if (route === 'retention') {
            await write(tx => tx.executeRaw("UPDATE pages SET deleted_at = now() - interval '80 hours' WHERE source_id = 'default' AND slug = $1", [ZEBRA]));
            expect((await purgeDeletedPagesCoordinated(engine, 72)).slugs).toEqual([ZEBRA]);
          }
          expect(await engine.readPageSnapshot(ZEBRA, { sourceId: 'default', includeDeleted: true })).toBeNull();
          expect(await addLink.handler(ctx, { from: ALICE, to: ACME, link_type: 'advises', context: route })).toEqual({ status: 'ok' });
          await settleManagedGitEffects(engine);
          expect((await rawEdgesFrom(engine, 'default')).map(e => e.to_slug)).toEqual([ACME]);
          expect(await rawTransitionsFrom(engine, 'default')).toEqual([]);
          expect(await engine.resolveSlugWithAlias(ZEBRA, 'default')).toBe(ALPHA_CO);
        }
        expect(await addLink.handler(ctx, { from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2020-05-06' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        const twin = (await engine.getPage(BETA, { sourceId: 'default' }))!, survivor = (await engine.getPage(ALPHA_CO, { sourceId: 'default' }))!;
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        await write(tx => mergeTwinInto(tx, { sourceId: 'default', incarnation: source!.incarnation,
          survivor: { page_id: Number(survivor.id), slug: ALPHA_CO }, twin: { page_id: Number(twin.id), slug: BETA } }));
        await write(tx => tx.executeRaw("UPDATE pages SET deleted_at = now() - interval '80 hours' WHERE source_id = 'default' AND slug = $1", [BETA]));
        expect((await purgeDeletedPagesCoordinated(engine, 72)).slugs).toEqual([BETA]);
        expect(await addLink.handler(ctx, { from: ALICE, to: ACME, link_type: 'advises', context: 'after the merge' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(`| ${BETA} | works_at |`);
        expect((await rawEdgesFrom(engine, 'default')).map(e => e.to_slug)).toEqual([ACME, ALPHA_CO]);
        expect((await rawTransitionsFrom(engine, 'default')).map(t => `${t.to_slug} ${t.kind} ${t.occurred_on}`)).toEqual([`${ALPHA_CO} start 2020-05-06`]);
      });
    }, 180_000);

    test('a dated row the database had not stored when its page was purged is left unlinked, and a later rename keeps the link of the page it moves', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        await renameZebra(git, sync);
        const reuse = async (title: string) => {
          await putManagedPage(engine, 'default', ZEBRA, note(title, `Another company, ${title}.`, ['type: company']));
          await settleManagedGitEffects(engine);
          writeAndCommit(ZEBRA, file(ZEBRA), title);
          await sync();
        };
        await reuse('Second Zebra');
        const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
        await deletePage.handler(ctxFor(engine), { slug: ZEBRA, expected_revision: live.revision, purge: true });
        await settleManagedGitEffects(engine);
        writeAndCommit(ALICE, twoPeriods([`| ${ZEBRA} | works_at | manual | 2021-03-04 | | second company |`]), 'a row written before the purge arrives after it');
        await sync();
        expect(await rawEdgesFrom(engine, 'default')).toEqual([]);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual([]);

        const THIRD = 'companies/third-zebra-example';
        await reuse('Third Zebra');
        expect(await addLink.handler(ctxFor(engine), { from: ALICE, to: ZEBRA, link_type: 'works_at', valid_from: '2022-05-06', context: 'third company' }))
          .toEqual({ status: 'ok', replaced_dates: { valid_from: '2021-03-04' }, message: expect.stringContaining('valid_from 2021-03-04') });
        await settleManagedGitEffects(engine);
        git('mv', `${ZEBRA}.md`, `${THIRD}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename the third page of the name');
        expect((await sync()).renamed).toBe(1);
        await putManagedPage(engine, 'default', ALICE, file(ALICE).replace('distributed systems.', 'distributed systems and storage.'));
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(`| ${ZEBRA} | works_at |`);
        expect((await rawTransitionsFrom(engine, 'default')).map(t => `${t.to_slug} ${t.kind} ${t.occurred_on}`)).toEqual([`${THIRD} start 2022-05-06`]);
      });
    }, 180_000);

    test("a purged page's row stays its own beside a link to the page its name now opens", async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine);
        const GONE = `| ${ZEBRA} | works_at | manual | 2021-03-04 |  | second company |`, KEPT = `| ${ALPHA_CO} | works_at | manual |  |  |  |`;
        const linked = async () => ({ edges: (await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.context}`), dates: await rawTransitionsFrom(engine, 'default') });
        const act = async (op: typeof addLink, params: Record<string, unknown>) => {
          const result = await op.handler(ctx, { from: ALICE, link_type: 'works_at', ...params });
          await settleManagedGitEffects(engine);
          return result;
        };
        await renameZebra(git, sync);
        await putManagedPage(engine, 'default', ZEBRA, note('Second Zebra', 'Another company.', ['type: company']));
        await settleManagedGitEffects(engine);
        await act(addLink, { to: ZEBRA, valid_from: '2021-03-04', context: 'second company' });
        const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: ZEBRA, expected_revision: live.revision, purge: true });
        await settleManagedGitEffects(engine);
        expect(await engine.resolveSlugWithAlias(ZEBRA, 'default')).toBe(ALPHA_CO);
        // The state any purge leaves, whatever version or path ran it: a redirect with nothing to show the name was reused.
        const attribution = await maintenanceAttribution(engine);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE slug_aliases SET created_at = now() - interval '1 hour' WHERE alias_slug = $1", [ZEBRA]), attribution));
        await putManagedPage(engine, 'default', ALICE, file(ALICE).replace('distributed systems.', 'distributed systems and storage.'));
        await settleManagedGitEffects(engine);
        await extractManagedStaleLinks(engine, { sourceId: 'default', slugs: [ALICE], mentions: false });
        expect(file(ALICE)).toContain(GONE);
        expect(await linked()).toEqual({ edges: [], dates: [] });

        // Linking the page the name now opens takes neither the row nor its date and note.
        for (let i = 0; i < 2; i++) {
          expect(await act(addLink, { to: ALPHA_CO })).toEqual({ status: 'ok' });
          expect(file(ALICE)).toContain(GONE);
          expect(file(ALICE)).toContain(KEPT);
          expect(await linked()).toEqual({ edges: [`${ALPHA_CO} `], dates: [] });
        }
        // Unlinking either name removes that name's row only, however often it runs.
        const both = file(ALICE);
        expect(await act(removeLink, { to: ALPHA_CO })).toMatchObject({ status: 'ok', removed: 1 });
        expect(file(ALICE)).toContain(GONE);
        expect(await linked()).toEqual({ edges: [], dates: [] });
        await putManagedPage(engine, 'default', ALICE, both);
        await settleManagedGitEffects(engine);
        for (let i = 0; i < 2; i++) {
          expect(await act(removeLink, { to: ZEBRA })).toEqual({ status: 'ok', removed: 0 });
          expect(file(ALICE)).not.toContain(ZEBRA);
          expect(file(ALICE)).toContain(KEPT);
          expect(await linked()).toEqual({ edges: [`${ALPHA_CO} `], dates: [] });
        }
        // Another type, or a page whose links section was dropped, does not lead from the old name to the link either.
        await putManagedPage(engine, 'default', ALICE, both);
        await settleManagedGitEffects(engine);
        await act(addLink, { to: ALPHA_CO, link_type: 'advises', valid_from: '2015-01-01' });
        const kept = await linked();
        expect(kept.edges).toHaveLength(2);
        expect(await act(removeLink, { to: ZEBRA, link_type: 'advises' })).toEqual({ status: 'ok', removed: 0 });
        expect(await linked()).toEqual(kept);
        await putManagedPage(engine, 'default', ALICE, note('Alice Example', 'Alice works on distributed systems.', NOTE));
        await settleManagedGitEffects(engine);
        expect(await act(removeLink, { to: ZEBRA, link_type: undefined })).toEqual({ status: 'ok', removed: 0 });
        expect(await linked()).toEqual(kept);
      });
    }, 180_000);

    test("a purged page's row that looks like the renamed page's link is not taken for it", async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine);
        const linked = async () => ({ edges: (await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.link_source} ${e.context}`),
          dates: (await rawTransitionsFrom(engine, 'default')).map(t => `${t.kind} ${t.occurred_on}`) });
        const put = async (rows: string[]) => {
          await putManagedPage(engine, 'default', ALICE, twoPeriods(rows));
          await settleManagedGitEffects(engine);
        };
        const act = async (op: typeof addLink, to: string) => {
          const result = await op.handler(ctx, { from: ALICE, to, link_type: 'works_at' });
          await settleManagedGitEffects(engine);
          return result;
        };
        await renameZebra(git, sync);
        for (const dates of ['|  | ', '| 2022-01-01 | ']) {
          const GONE = `| ${ZEBRA} | works_at | manual ${dates} | second company |`;
          const KEPT = `| ${ALPHA_CO} | works_at | manual ${dates}${dates.includes('2022') ? '2023-01-01' : ''} |  |`;
          const stored = { edges: [`${ALPHA_CO} manual `], dates: dates.includes('2022') ? ['start 2022-01-01', 'end 2023-01-01'] : [] };
          await putManagedPage(engine, 'default', ZEBRA, note('Second Zebra', `Another company${dates}`, ['type: company']));
          await settleManagedGitEffects(engine);
          await put([GONE, KEPT]);
          const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
          await deletePage.handler(ctx, { slug: ZEBRA, expected_revision: live.revision, purge: true });
          await settleManagedGitEffects(engine);
          for (let i = 0; i < 2; i++) {
            expect(await act(addLink, ALPHA_CO)).toEqual({ status: 'ok' });
            expect(file(ALICE)).toContain(GONE);
            expect(await linked()).toEqual(stored);
          }
          // Its own row removed by hand or by unlink, the link is gone and the purged page's row does not hold it.
          await put([GONE]);
          expect(await linked()).toEqual({ edges: [], dates: [] });
          await put([GONE, KEPT]);
          expect(await linked()).toEqual(stored);
          expect(await act(removeLink, ALPHA_CO)).toEqual({ status: 'ok', removed: 1 });
          expect(file(ALICE)).toContain(GONE);
          expect(await linked()).toEqual({ edges: [], dates: [] });
        }
      });
    }, 180_000);

    test('a row still under the old name takes edited dates and notes, and unlinking either name removes it', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const act = async (to: string) => {
          const result = await removeLink.handler(ctxFor(engine), { from: ALICE, to });
          await settleManagedGitEffects(engine);
          return result;
        };
        const put = async (row: string) => {
          await putManagedPage(engine, 'default', ALICE, twoPeriods([row]));
          await settleManagedGitEffects(engine);
        };
        await firstPeriodThenRename(engine, git, sync);
        await put(`| ${ZEBRA} | works_at | manual | 2019-02-01 | 2020-02-01 | first period, corrected |`);
        expect((await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.context}`)).toEqual([`${ALPHA_CO} first period, corrected`]);
        expect(await dates(engine)).toEqual(['start 2019-02-01', 'end 2020-02-01']);
        expect(await act(ZEBRA)).toEqual({ status: 'ok', removed: 1 });
        expect(file(ALICE)).not.toContain(ZEBRA);
        expect(await rawEdgesFrom(engine, 'default')).toEqual([]);
        expect(await dates(engine)).toEqual([]);

        await put(`| ${ALPHA_CO} | works_at | manual | 2019-01-01 |  |  |`);
        await put(`| ${ALPHA_CO} | works_at | manual | 2019-01-01 |  | kept |`);
        expect(await act(ZEBRA)).toEqual({ status: 'ok', removed: 0 });
        expect(await dates(engine)).toEqual(['start 2019-01-01']);
      });
    }, 120_000);

    /** A page whose one link still has the target's old name, and `edit`, which changes its file, syncs and returns its links and dates. */
    const editedInGit = (row: string, run: (f: { engine: BrainEngine; stored: string[]; edit: (content: string) => Promise<string[]> }) => Promise<void>) =>
      withManagedGitBrain(backend, async ({ engine, git, sync, writeAndCommit }) => {
        const linked = async () => [...(await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.link_type} ${e.link_source}`),
          ...(await rawTransitionsFrom(engine, 'default')).map(t => `${t.link_type} ${t.kind} ${t.occurred_on}`)];
        const edit = async (content: string) => {
          await settleManagedGitEffects(engine);
          writeAndCommit(ALICE, content, 'edit alice');
          await sync();
          return linked();
        };
        await edit(twoPeriods([row]));
        await renameZebra(git, sync);
        const stored = await linked();
        expect(stored[0]).toBe(`${ALPHA_CO} works_at manual`);
        await run({ engine, stored, edit });
      });
    const DATED = `| ${ZEBRA} | works_at | manual | 2019-01-01 |  | first period |`, UNDATED = `| ${ZEBRA} | works_at | manual |  |  |  |`;
    const NO_SECTION = note('Alice Example', 'Alice works on distributed systems.', NOTE);

    test.each([['dated', DATED], ['undated', UNDATED]])('a %s row under the old name whose type or source is corrected stays that link', async (_name, row) => {
      await editedInGit(row, async ({ stored, edit }) => {
        const advises = stored.map(line => line.replace('works_at', 'advises'));
        expect(await edit(twoPeriods([row.replace('works_at', 'advises')]))).toEqual(advises);
        expect(await edit(twoPeriods([row.replace('works_at', 'advises').replace('manual', 'registry').replace('first period', 'first period, corrected')]))).toEqual(advises.map(line => line.replace('manual', 'registry')));
      });
    }, 120_000);

    test.each([
      ['a dated row', DATED, NO_SECTION],
      ['an undated row', UNDATED, NO_SECTION],
      ['a dated row', DATED, twoPeriods([DATED]).replace('<!--- gbrain:links:end -->', '')],
      ['an undated row', UNDATED, twoPeriods([UNDATED]).replace('<!--- gbrain:links:end -->', '')],
    ])('%s under the old name keeps its link when its section was gone or unreadable for a while (%#)', async (_name, row, broken) => {
      await editedInGit(row, async ({ stored, edit }) => {
        expect(await edit(broken)).toEqual(stored);
        expect(await edit(twoPeriods([row]))).toEqual(stored);
      });
    }, 120_000);

    test('a row added under the old name, or put back with another date, is not taken for the stored link', async () => {
      await editedInGit(DATED, async ({ engine, stored, edit }) => {
        expect(await edit(twoPeriods([DATED, DATED.replace('works_at', 'advises')]))).toEqual(stored);
        expect(await edit(NO_SECTION)).toEqual(stored);
        await putManagedPage(engine, 'default', ZEBRA, note('Second Zebra', 'Another company.', ['type: company']));
        await settleManagedGitEffects(engine);
        const second = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
        await deletePage.handler(ctxFor(engine), { slug: ZEBRA, expected_revision: second.revision, purge: true });
        expect(await edit(twoPeriods([DATED.replace('2019-01-01', '2021-03-04')]))).toEqual([]);
      });
    }, 120_000);

    test('one row under the old name is corrected to one row, not to two', async () => {
      await editedInGit(DATED, async ({ edit }) => {
        expect(await edit(twoPeriods([DATED.replace('works_at', 'advises'), DATED.replace('manual', 'registry')]))).toEqual([]);
      });
    }, 120_000);

    test('a row corrected to the type of another old-name row leaves the note of the link that was stored', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync }) => {
        const first = `| ${ZEBRA} | advises | manual | 2019-01-01 |  | first period |`, second = `| ${ALPHA_CO} | works_at | manual | 2022-01-01 |  | second period |`;
        const put = async (rows: string[]) => {
          await putManagedPage(engine, 'default', ALICE, twoPeriods(rows));
          await settleManagedGitEffects(engine);
          return (await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.link_type} ${e.context}`).sort();
        };
        await put([first]);
        await renameZebra(git, sync);
        await put([first, second]);
        git('mv', `${ALPHA_CO}.md`, 'companies/third-name.md');
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename again');
        await sync();
        expect(await put([first, second])).toEqual(['companies/third-name advises first period', 'companies/third-name works_at second period']);
        expect(await put([first, second.replace('works_at', 'advises')])).toEqual(['companies/third-name advises first period']);
      });
    }, 120_000);

    test.each([['undated', '|  | ', ''], ['dated', '| 2022-01-01 | ', '2023-01-01']])("a purged page's %s row that comes back alone after the section was gone is not taken for the renamed page's link", async (_name, start, end) => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine);
        const put = async (content: string) => {
          await putManagedPage(engine, 'default', ALICE, content);
          await settleManagedGitEffects(engine);
          return (await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.context}`);
        };
        await renameZebra(git, sync);
        const gone = `| ${ZEBRA} | works_at | manual ${start} | second company |`, kept = `| ${ALPHA_CO} | works_at | manual ${start}${end} | first company |`;
        await putManagedPage(engine, 'default', ZEBRA, note('Second Zebra', 'Another company.', ['type: company']));
        await settleManagedGitEffects(engine);
        await put(twoPeriods([gone, kept]));
        const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: ZEBRA, expected_revision: live.revision, purge: true });
        await settleManagedGitEffects(engine);
        expect(await put(NO_SECTION)).toEqual([`${ALPHA_CO} first company`]);
        expect(await put(twoPeriods([gone]))).toEqual([]);
        expect(await rawTransitionsFrom(engine, 'default')).toEqual([]);
        await removeLink.handler(ctx, { from: ALICE, to: ALPHA_CO, link_type: 'works_at' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(gone);
      });
    }, 120_000);

    test('a local unlink or link queued before the upgrade changes only the name it was accepted for', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine);
        expect(await addLink.handler(ctx, { from: ALICE, to: ZEBRA, link_type: 'works_at', valid_from: '2021-03-04' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        await renameZebra(git, sync);
        const alice = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
        const before = { text: file(ALICE), edges: await rawEdgesFrom(engine, 'default'), dates: await rawTransitionsFrom(engine, 'default') };
        // The link is held under the page's current name, as after an add_link.
        await putManagedPage(engine, 'default', ALICE, before.text.replace(`| ${ZEBRA} |`, `| ${ALPHA_CO} |`));
        await settleManagedGitEffects(engine);
        const prepare = (authority: Record<string, unknown>, operation: string, filter: Record<string, unknown>) => prepareManualLinkMutation(engine, {
          request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: alice.id, operation, intent: { slug: ALICE, to: ZEBRA, context: 'a new note', ...filter },
          authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, scopes: [], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1', ...authority },
        } as unknown as WriteRequest, ctx.config);
        const attribution = await maintenanceAttribution(engine);
        const publish = async (authority: Record<string, unknown>, operation = 'remove_link', filter: Record<string, unknown> = { link_type: 'works_at' }) => {
          const prepared = await prepare(authority, operation, filter);
          return engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => prepared.apply(tx, null), attribution));
        };
        expect(await publish({})).toMatchObject({ status: 'ok', removed: 0 });
        expect({ edges: await rawEdgesFrom(engine, 'default'), dates: await rawTransitionsFrom(engine, 'default') }).toEqual({ edges: before.edges, dates: before.dates });
        expect(await publish({}, 'add_link')).toMatchObject({ status: 'ok' });
        expect(file(ALICE)).toContain(`| ${ALPHA_CO} | works_at | manual | 2021-03-04 |`);
        expect({ edges: await rawEdgesFrom(engine, 'default'), dates: await rawTransitionsFrom(engine, 'default') }).toEqual({ edges: before.edges, dates: before.dates });
        await engine.addLink(ALICE, ALPHA_CO, 'from the text', 'mentions', 'markdown');
        const old = await publish({}, 'remove_link', {});
        expect(old).toMatchObject({ status: 'ok', removed: 0 });
        expect(old).not.toHaveProperty('derived_from_text');
        expect(old).not.toHaveProperty('derived_message');
        expect(await publish({ enforcedMember: null }, 'remove_link', {})).toHaveProperty('derived_from_text', [{ link_type: 'mentions', link_source: 'markdown' }]);
      });
    }, 120_000);

    test("an enforced member's link or unlink is refused when a page it leads to is hidden after the check", async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        const SECRET = 'companies/secret-example', member = 'alice-example';
        const trusted = ctxFor(engine), asMember = { ...trusted, enforcedWriteMember: member };
        const restrict = (slug: string) => file(slug).replace('---\n', '---\nreadable_by: [bob-example]\n');
        const state = async () => ({ edges: await rawEdgesFrom(engine, 'default'), dates: await rawTransitionsFrom(engine, 'default'), text: file(ALICE) });
        const refused = { code: 'page_not_found', message: 'Page not found.' };
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        await renameZebra(git, sync);
        for (const to of [BETA, ALPHA_CO]) {
          expect(await addLink.handler(trusted, { from: ALICE, to, link_type: 'works_at', valid_from: '2021-03-04' })).toEqual({ status: 'ok' });
          await settleManagedGitEffects(engine);
        }
        const row = (operation: 'add_link' | 'remove_link', page: { id: number | string }, to: string) => ({
          request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: page.id, operation, intent: { slug: ALICE, to, link_type: 'works_at', context: '' },
          authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, enforcedMember: member, scopes: [], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1' },
        }) as unknown as WriteRequest;
        const alice = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
        const prepared = await Promise.all((['add_link', 'remove_link'] as const).map(op => prepareManualLinkMutation(engine, row(op, alice, ZEBRA), trusted.config)));

        // The page the old name leads to is restricted between preparation and publication.
        writeAndCommit(ALPHA_CO, restrict(ALPHA_CO), 'restrict alpha');
        await sync();
        const before = await state();
        expect(before.edges.map(e => e.to_slug)).toEqual([ALPHA_CO, BETA]);
        for (const p of prepared) await expect(engine.transaction(tx => p.validate!(tx))).rejects.toMatchObject(refused);
        await expect(removeLink.handler(asMember, { from: ALICE, to: ZEBRA })).rejects.toMatchObject(refused);

        // The named page is renamed and restricted, then another is merged into a page the member never read.
        git('mv', `${ACME}.md`, `${SECRET}.md`);
        writeAndCommit(SECRET, restrict(SECRET), 'rename and restrict acme');
        await sync();
        await expect(submitPageMutation(asMember, { operation: 'add_link', params: { slug: ALICE, to: ACME, link_type: 'works_at', link_source: 'manual', context: '', request_id: randomUUID() } }))
          .rejects.toMatchObject(refused);
        await putManagedPage(engine, 'default', 'companies/open-twin-example', note('Open Twin', 'Readable.', ['type: company']));
        await settleManagedGitEffects(engine);
        const twin = (await engine.getPage('companies/open-twin-example', { sourceId: 'default' }))!, survivor = (await engine.getPage(ALPHA_CO, { sourceId: 'default' }))!;
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        const attribution = await maintenanceAttribution(engine);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => mergeTwinInto(tx, { sourceId: 'default', incarnation: source!.incarnation,
          survivor: { page_id: Number(survivor.id), slug: ALPHA_CO }, twin: { page_id: Number(twin.id), slug: twin.slug } }), attribution));
        await expect(removeLink.handler(asMember, { from: ALICE, to: twin.slug })).rejects.toMatchObject(refused);
        // A page that is gone gives the same answer as a hidden one.
        await expect(removeLink.handler(asMember, { from: ALICE, to: 'companies/never-existed-example' })).rejects.toMatchObject(refused);
        await settleManagedGitEffects(engine);
        expect(await state()).toEqual(before);

        expect(await removeLink.handler(asMember, { from: ALICE, to: BETA })).toMatchObject({ status: 'ok', removed: 1 });
        await settleManagedGitEffects(engine);
        await engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = $1", [member]);
        await expect(addLink.handler(asMember, { from: ALICE, to: BETA, link_type: 'works_at' })).rejects.toMatchObject(refused);
      });
    }, 180_000);

    test('a link prepared for a page is not saved for another page that got the same names since', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const ctx = ctxFor(engine);
        await firstPeriodThenRename(engine, git, sync);
        const alice = (await engine.getPage(ALICE, { sourceId: 'default' }))!, first = (await engine.readPageSnapshot(ALPHA_CO, { sourceId: 'default' }))!;
        const prepared = await prepareManualLinkMutation(engine, { request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: alice.id, operation: 'add_link',
          intent: { slug: ALICE, to: ALPHA_CO, link_type: 'works_at', context: '' },
          authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, enforcedMember: null, scopes: [], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1' },
        } as unknown as WriteRequest, ctx.config);
        await engine.transaction(tx => prepared.validate!(tx));
        await deletePage.handler(ctx, { slug: ALPHA_CO, expected_revision: first.revision, purge: true });
        await settleManagedGitEffects(engine);
        await putManagedPage(engine, 'default', ZEBRA, note('Second Zebra', 'Another company.', ['type: company']));
        await settleManagedGitEffects(engine);
        const attribution = await maintenanceAttribution(engine);
        expect(await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.updateSlug(ZEBRA, ALPHA_CO, { sourceId: 'default' }), attribution))).toBe(1);
        const second = (await engine.getPage(ALPHA_CO, { sourceId: 'default' }))!;
        expect(Number(second.id)).not.toBe(Number(first.page.id));
        expect((await resolveLinkTargetWithAliases(engine, 'default', ALPHA_CO))?.aliases).toEqual([ZEBRA]);
        await expect(engine.transaction(tx => prepared.validate!(tx))).rejects.toMatchObject({ code: 'revision_conflict' });
        expect(file(ALICE)).toContain(FIRST);
      });
    }, 120_000);

    test("a purged page's row is not taken for the link of a page whose later name was used again too", async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file }) => {
        const GAMMA = 'companies/gamma-example', ctx = ctxFor(engine);
        const put = async (slug: string, content: string) => {
          await putManagedPage(engine, 'default', slug, content);
          await settleManagedGitEffects(engine);
        };
        const linked = async () => ({ edges: (await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.context}`),
          dates: (await rawTransitionsFrom(engine, 'default')).map(t => `${t.to_slug} ${t.kind} ${t.occurred_on}`) });
        const GONE = `| ${ZEBRA} | works_at | manual | 2021-03-04 |  | second employer |`, KEPT = `| ${ALPHA_CO} | works_at | manual | 2019-01-01 |  | first employer |`;
        await renameZebra(git, sync);
        await put(ZEBRA, note('Second Zebra', 'Another company.', ['type: company']));
        await put(ALICE, twoPeriods([GONE, KEPT]));
        const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
        await deletePage.handler(ctx, { slug: ZEBRA, expected_revision: live.revision, purge: true });
        await settleManagedGitEffects(engine);
        git('mv', `${ALPHA_CO}.md`, `${GAMMA}.md`);
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename alpha to gamma');
        expect((await sync()).renamed).toBe(1);
        await put(ALPHA_CO, note('Second Alpha', 'A third company.', ['type: company']));
        expect((await resolveLinksFenceTargets(engine, 'default', [ZEBRA])).get(ZEBRA)).toMatchObject({ slug: GAMMA });
        expect(await linked()).toEqual({ edges: [`${GAMMA} first employer`], dates: [`${GAMMA} start 2019-01-01`] });

        await removeLink.handler(ctx, { from: ALICE, to: GAMMA, link_type: 'works_at' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(GONE);
        expect(file(ALICE)).toContain(KEPT);
        for (const text of ['storage.', 'storage and queues.']) {
          await put(ALICE, file(ALICE).replace(/distributed systems.*\n/, `distributed systems and ${text}\n`));
          expect(await linked()).toEqual({ edges: [`${ALPHA_CO} first employer`], dates: [`${ALPHA_CO} start 2019-01-01`] });
        }
        // A link to the renamed page under its first name stays beside a stored link to the page that has a later name now.
        await put(ALICE, twoPeriods([]));
        await addLink.handler(ctx, { from: ALICE, to: GAMMA, link_type: 'works_at', context: 'the first company' });
        await settleManagedGitEffects(engine);
        const DELTA = 'companies/delta-example';
        for (const [from, to] of [[GAMMA, DELTA], [DELTA, 'companies/epsilon-example']]) {
          git('mv', `${from}.md`, `${to}.md`);
          git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', `rename to ${to}`);
          expect((await sync()).renamed).toBe(1);
        }
        await put(DELTA, note('Second Delta', 'A fourth company.', ['type: company']));
        await addLink.handler(ctx, { from: ALICE, to: DELTA, link_type: 'works_at' });
        await settleManagedGitEffects(engine);
        await put(ALICE, file(ALICE).replace('distributed systems.', 'distributed systems and storage.'));
        expect((await linked()).edges).toEqual([`${DELTA} `, 'companies/epsilon-example the first company']);
      });
    }, 180_000);

    test('add_link through the name of a merged page keeps the note only the database had', async () => {
      await withManagedGitBrain(backend, async ({ engine, file }) => {
        const ctx = ctxFor(engine), attribution = await maintenanceAttribution(engine);
        const write = <T>(fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => fn(tx), attribution));
        const twin = (await engine.getPage(ZEBRA, { sourceId: 'default' }))!, survivor = (await engine.getPage(BETA, { sourceId: 'default' }))!;
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        await write(tx => mergeTwinInto(tx, { sourceId: 'default', incarnation: source!.incarnation,
          survivor: { page_id: Number(survivor.id), slug: BETA }, twin: { page_id: Number(twin.id), slug: ZEBRA } }));
        const edges = async () => (await rawEdgesFrom(engine, 'default')).map(e => `${e.to_slug} ${e.link_type} ${e.origin_field} ${e.context}`).sort();
        for (const type of ['works_at', 'advises']) await write(tx => tx.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context)
          SELECT f.id, t.id, $3, 'manual', $4 FROM pages f, pages t WHERE f.slug=$1 AND t.slug=$2`, [ALICE, BETA, type, `only record, ${type}`]));

        expect(await addLink.handler(ctx, { from: ALICE, to: ZEBRA, link_type: 'works_at' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(`| ${BETA} | works_at | manual |  |  |  |`);
        expect(await addLink.handler(ctx, { from: ALICE, to: ZEBRA, link_type: 'advises', context: 'another note' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(await edges()).toEqual([`${BETA} advises links_fence another note`, `${BETA} advises null only record, advises`, `${BETA} works_at links_fence `, `${BETA} works_at null only record, works_at`]);
      });
    }, 120_000);

    test('a redirect that holds a note keeps it when its page comes back or a later page of the name is merged', async () => {
      await withManagedGitBrain(backend, async ({ engine }) => {
        const ctx = ctxFor(engine), attribution = await maintenanceAttribution(engine), NOTED = 'text of the page this name replaced';
        const write = <T>(fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => fn(tx), attribution));
        const redirect = async () => engine.executeRaw("SELECT canonical_slug, notes FROM slug_aliases WHERE source_id='default' AND alias_slug=$1", [ZEBRA]);
        const target = async () => (await resolveLinksFenceTargets(engine, 'default', [ZEBRA])).get(ZEBRA)?.slug;
        const remove = async () => {
          const live = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default' }))!;
          await deletePage.handler(ctx, { slug: ZEBRA, expected_revision: live.revision });
          await settleManagedGitEffects(engine);
        };
        await remove();
        await write(tx => tx.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, $3)", [ZEBRA, BETA, NOTED]));
        expect(await target()).toBe(BETA);
        const deleted = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default', includeDeleted: true }))!;
        await restorePage.handler(ctx, { slug: ZEBRA, expected_revision: deleted.revision });
        await settleManagedGitEffects(engine);
        await remove();
        expect(await redirect()).toEqual([{ canonical_slug: BETA, notes: NOTED }]);
        expect(await target()).toBe(ZEBRA);

        const again = (await engine.readPageSnapshot(ZEBRA, { sourceId: 'default', includeDeleted: true }))!;
        await restorePage.handler(ctx, { slug: ZEBRA, expected_revision: again.revision });
        await settleManagedGitEffects(engine);
        const twin = (await engine.getPage(ZEBRA, { sourceId: 'default' }))!, survivor = (await engine.getPage(ACME, { sourceId: 'default' }))!;
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        await write(tx => mergeTwinInto(tx, { sourceId: 'default', incarnation: source!.incarnation,
          survivor: { page_id: Number(survivor.id), slug: ACME }, twin: { page_id: Number(twin.id), slug: ZEBRA } }));
        expect(await redirect()).toEqual([{ canonical_slug: ACME, notes: NOTED }]);
        expect(await target()).toBe(ACME);
      });
    }, 120_000);

    test('a page deleted again after a restore is not taken for a merged one because its name has a redirect with a note', async () => {
      await withManagedGitBrain(backend, async ({ engine }) => {
        const NAME = 'zebra-example', ctx = ctxFor(engine), attribution = await maintenanceAttribution(engine);
        await putManagedPage(engine, 'default', NAME, note('Zebra Example', 'Zebra builds engines.', ['type: company', 'tags: [engines]']));
        await settleManagedGitEffects(engine);
        const remove = async () => {
          const live = (await engine.readPageSnapshot(NAME, { sourceId: 'default' }))!;
          await deletePage.handler(ctx, { slug: NAME, expected_revision: live.revision });
          await settleManagedGitEffects(engine);
        };
        await remove();
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'text of the page this name replaced')", [NAME, BETA]), attribution));
        const deleted = (await engine.readPageSnapshot(NAME, { sourceId: 'default', includeDeleted: true }))!;
        await restorePage.handler(ctx, { slug: NAME, expected_revision: deleted.revision });
        await settleManagedGitEffects(engine);
        await remove();
        expect(await engine.executeRaw("SELECT 1 AS kept FROM slug_rename_history WHERE source_id='default' AND old_slug=$1 AND new_slug=$2", [NAME, BETA])).toEqual([{ kept: 1 }]);
        expect(await readPhantomResidueTombstones(engine, 72)).toEqual([]);
      });
    }, 120_000);

    test("an enforced member's link is checked against every page the saved section names", async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        const member = 'alice-example', trusted = ctxFor(engine), asMember = { ...trusted, enforcedWriteMember: member };
        const restrict = (slug: string) => file(slug).replace('---\n', '---\nreadable_by: [bob-example]\n');
        const refused = { code: 'page_not_found', message: 'Page not found.' };
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        await firstPeriodThenRename(engine, git, sync);
        await putManagedPage(engine, 'default', ALICE, file(ALICE).replace('distributed systems.', 'distributed systems and storage.'));
        await settleManagedGitEffects(engine);
        await putManagedPage(engine, 'default', ALICE, note('Alice Example', 'Alice works on distributed systems.', NOTE));
        await settleManagedGitEffects(engine);
        const alice = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
        const prepared = await prepareManualLinkMutation(engine, { request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: alice.id, operation: 'add_link',
          intent: { slug: ALICE, to: BETA, link_type: 'works_at', context: '' },
          authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, enforcedMember: member, scopes: [], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1' },
        } as unknown as WriteRequest, trusted.config);
        await engine.transaction(tx => prepared.validate!(tx));
        writeAndCommit(ALPHA_CO, restrict(ALPHA_CO), 'restrict alpha');
        await sync();
        await expect(engine.transaction(tx => prepared.validate!(tx))).rejects.toMatchObject(refused);
        await expect(addLink.handler(asMember, { from: ALICE, to: BETA, link_type: 'works_at' })).rejects.toMatchObject(refused);
        expect(file(ALICE)).not.toContain('companies/');
        expect(prepared.additionalPageKeys).toContainEqual({ sourceId: 'default', slug: ALPHA_CO });

        writeAndCommit(ALPHA_CO, file(ALPHA_CO).replace('readable_by: [bob-example]\n', ''), 'open alpha again');
        await sync();
        expect(await addLink.handler(asMember, { from: ALICE, to: BETA, link_type: 'works_at' })).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(`| ${ALPHA_CO} | works_at | manual | 2019-01-01 | 2020-01-01 |`);
      });
    }, 120_000);

    test('a saved section is written back only when everyone who reads the page may read every page it names', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
        const member = 'alice-example', trusted = ctxFor(engine), asMember = { ...trusted, enforcedWriteMember: member };
        const label = async (slug: string, line: string) => { writeAndCommit(slug, file(slug).replace(/^(?:readable_by|visibility|pinned_question): .*\n(?:[ -].*\n)*/gm, '').replace('---\n', `---\n${line}`), `label ${slug}`); await sync(); };
        const add = (ctx: OperationContext) => addLink.handler(ctx, { from: ALICE, to: BETA, link_type: 'works_at' });
        const refused = { code: 'page_not_found', message: 'Page not found.' };
        const token = await mintLegacyToken(engine, { name: 'member-alice', scopes: ['read', 'write'], takesHolders: ['world'] });
        const remote = async () => prepareManualLinkMutation(engine, { request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: (await engine.getPage(ALICE, { sourceId: 'default' }))!.id, operation: 'add_link',
          intent: { slug: ALICE, to: BETA, link_type: 'works_at', context: '' },
          authority: { version: 1, remote: true, principal: { kind: 'legacy_token', id: token.id }, scopes: ['read', 'write'], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1', excludePrivate: true },
        } as unknown as WriteRequest, trusted.config);
        const both = async () => {
          await expect(remote()).rejects.toMatchObject(refused);
          await expect(add(asMember)).rejects.toMatchObject(refused);
          const error = await (add(trusted) as Promise<unknown>).then(() => null, (e: Error) => e);
          expect(error).toMatchObject({ code: 'invalid_params' });
          expect(JSON.stringify(error) + error!.message).not.toContain(ALPHA_CO);
          expect(file(ALICE)).not.toContain('companies/');
          expect(await dates(engine)).toEqual(['start 2019-01-01', 'end 2020-01-01']);
        };
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        await engine.executeRaw('UPDATE access_tokens SET member_id=$1 WHERE id=$2::uuid', [member, token.id]);
        await firstPeriodThenRename(engine, git, sync);
        await putManagedPage(engine, 'default', ALICE, note('Alice Example', 'Alice works on distributed systems.', NOTE));
        await settleManagedGitEffects(engine);
        expect((await remote()).noop).toBeFalsy();

        for (const line of ['readable_by: [alice-example]\n', 'visibility: private\n']) {
          await label(ALPHA_CO, line);
          await both();
        }
        await label(ALICE, 'visibility: private\n');
        await label(ALPHA_CO, 'pinned_question: true\n');
        await expect(add(trusted)).rejects.toMatchObject({ code: 'invalid_params' });
        await label(ALPHA_CO, 'visibility: private\n');
        expect(await add(trusted)).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(`| ${ALPHA_CO} | works_at | manual | 2019-01-01 | 2020-01-01 |`);

        await putManagedPage(engine, 'default', ALICE, note('Alice Example', 'Alice works on storage.', NOTE));
        await settleManagedGitEffects(engine);
        await label(ALICE, 'readable_by: [alice-example]\n');
        await label(ALPHA_CO, 'readable_by: [alice-example, bob-example]\n');
        expect((await remote()).noop).toBeFalsy();
        expect(await add(asMember)).toEqual({ status: 'ok' });
        await settleManagedGitEffects(engine);
        expect(file(ALICE)).toContain(`| ${ALPHA_CO} | works_at | manual | 2019-01-01 | 2020-01-01 |`);
      });
    }, 180_000);

    for (const unclear of ['older labels', 'a summary', 'a member page'] as const) {
      test(`a saved section is not written back while it is unclear who reads the pages: ${unclear}`, async () => {
        await withManagedGitBrain(backend, async ({ engine, git, sync, file, writeAndCommit }) => {
          const ORIGIN = 'notes/origin-example', MEMBER_PAGE = 'memory/members/bob-example', bob = 'readable_by: [bob-example]\n';
          const label = async (slug: string, lines: string) => { writeAndCommit(slug, file(slug).replace(/^(?:visibility|access): .*\n/gm, '').replace('---\n', `---\n${lines}`), `label ${slug}`); await sync(); };
          await engine.executeRaw("INSERT INTO access_members (id, labelled_only) VALUES ('bob-example', $1)", [unclear === 'a summary']);
          await firstPeriodThenRename(engine, git, sync);
          await putManagedPage(engine, 'default', ALICE, note('Alice Example', 'Alice works on distributed systems.', NOTE));
          await settleManagedGitEffects(engine);
          const page = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
          let unreadable = false;
          const reading = new Proxy(engine, { get: (target, key) => {
            const value = Reflect.get(target, key, target) as unknown;
            if (typeof value !== 'function') return value;
            if (key !== 'getConfig') return value.bind(target);
            return async (name: string, opts?: never) => {
              if (unreadable && name === 'visibility.honor_aliases') throw new Error('setting unavailable');
              return target.getConfig(name, opts);
            };
          } });
          const add = () => prepareManualLinkMutation(reading, { request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: page.id, operation: 'add_link',
            intent: { slug: ALICE, to: BETA, link_type: 'works_at', context: '' },
            authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, enforcedMember: null, scopes: [], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1' },
          } as unknown as WriteRequest, ctxFor(engine).config);

          if (unclear === 'older labels') {
            await engine.setConfig('visibility.honor_aliases', 'false');
            await label(ALICE, 'access: private\n');
            expect((await add()).noop).toBeFalsy();
            await label(ALPHA_CO, 'visibility: private\n');
            unreadable = true;
          } else if (unclear === 'a summary') {
            mkdirSync(join(git('rev-parse', '--show-toplevel'), 'notes'), { recursive: true });
            writeAndCommit(ORIGIN, note('Origin Example', 'Text.', ['readable_by: [bob-example]']), 'add origin');
            await sync();
            expect((await add()).noop).toBeFalsy();
            await label(ALICE, `visibility: world\nderived_from: ${ORIGIN}\n`);
          } else {
            await label(ALICE, bob);
            await label(ALPHA_CO, bob);
            expect((await add()).noop).toBeFalsy();
            mkdirSync(join(git('rev-parse', '--show-toplevel'), 'memory/members'), { recursive: true });
            git('mv', `${ALPHA_CO}.md`, `${MEMBER_PAGE}.md`);
            git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'move to a member page');
            await sync();
            expect((await rawEdgesFrom(engine, 'default')).map(e => e.to_slug)).toEqual([MEMBER_PAGE]);
          }
          await expect(add()).rejects.toMatchObject({ code: 'invalid_params' });
        });
      }, 120_000);
    }

    test('a saved section is checked and written from one read of its links', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync, writeAndCommit, file }) => {
        const LATER = 'companies/later-example', member = 'alice-example';
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        await firstPeriodThenRename(engine, git, sync);
        await putManagedPage(engine, 'default', ALICE, note('Alice Example', 'Alice works on distributed systems.', NOTE));
        await settleManagedGitEffects(engine);
        const attribution = await maintenanceAttribution(engine);
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, link_source, kind, occurred_on, producer, origin_page_id)
          SELECT source_id, from_page_id, to_page_id, link_type, NULL, kind, '2018-01-01', producer, origin_page_id FROM link_transitions WHERE kind='start' LIMIT 1`), attribution));
        const alice = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
        const prepareAround = async (readOf: string) => {
          let reads = 0;
          const move = async () => {
            git('mv', `${ALPHA_CO}.md`, `${LATER}.md`);
            writeAndCommit(LATER, file(LATER).replace('---\n', '---\nreadable_by: [bob-example]\n'), 'rename and restrict');
            await sync();
          };
          const between = new Proxy(engine, { get: (target, key) => {
            const value = Reflect.get(target, key, target) as unknown;
            if (typeof value !== 'function') return value;
            if (key !== 'executeRaw') return value.bind(target);
            return async (sql: string, params?: unknown[]) => {
              const saved = sql.includes('l.origin_page_id=$1 AND l.origin_field=$2 ORDER BY t.slug');
              if (saved && ++reads === 2 && readOf === 'before the second') await move();
              const rows = await target.executeRaw(sql, params);
              if (saved && reads === 1 && readOf === 'after the first') await move();
              return rows;
            };
          } });
          const error = await prepareManualLinkMutation(between, { request_id: randomUUID(), source_id: 'default', slug: ALICE, page_id: alice.id, operation: 'add_link',
            intent: { slug: ALICE, to: BETA, link_type: 'works_at', context: '' },
            authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, enforcedMember: member, scopes: [], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: 'inc-1' },
          } as unknown as WriteRequest, ctxFor(engine).config).then(() => null, (e: Error) => e);
          expect(error).toBeInstanceOf(Error);
          expect(JSON.stringify(error) + error!.message).not.toContain(LATER);
          return { reads, error };
        };
        expect(await prepareAround('before the second')).toMatchObject({ reads: 1, error: { code: 'link_dates_unattributed' } });
        expect(await prepareAround('after the first')).toMatchObject({ reads: 1, error: { code: 'page_not_found' } });
      });
    }, 120_000);

    test('merging a page that reused an old name sends its links to the page it was merged into, not to the first page of that name', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
      try {
        const REUSED = 'companies/reused-twin-example', FIRST_PAGE = 'companies/first-page-example', SURVIVOR = 'companies/survivor-example';
        const put = (slug: string) => engine.putPage(slug, { type: 'company', title: slug, compiled_truth: 'Text.', frontmatter: {} }, { sourceId: 'default' });
        await put(REUSED);
        expect(await engine.updateSlug(REUSED, FIRST_PAGE, { sourceId: 'default' })).toBe(1);
        const twin = await put(REUSED), survivor = await put(SURVIVOR);
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        await engine.transaction(tx => mergeTwinInto(tx, { sourceId: 'default', incarnation: source!.incarnation,
          survivor: { page_id: Number(survivor.id), slug: SURVIVOR }, twin: { page_id: Number(twin.id), slug: REUSED } }));
        expect((await resolveLinksFenceTargets(engine, 'default', [REUSED])).get(REUSED)).toMatchObject({ slug: SURVIVOR, rank: 1 });
      } finally {
        await close();
      }
    }, 60_000);

    test('a page that reused an old name and was then moved by sync sends its links to the page it became', async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
      try {
        const REUSED = 'companies/reused-moved-example', FIRST_PAGE = 'companies/first-page-example', MOVED = 'companies/moved-example';
        const put = (slug: string) => engine.putPage(slug, { type: 'company', title: slug, compiled_truth: 'Text.', frontmatter: {} }, { sourceId: 'default' });
        await put(REUSED);
        expect(await engine.updateSlug(REUSED, FIRST_PAGE, { sourceId: 'default' })).toBe(1);
        await put(REUSED);
        await put(MOVED);
        await carryRenameIdentity(engine, 'default', REUSED, MOVED);
        await engine.softDeletePage(REUSED, { sourceId: 'default' });
        expect((await resolveLinksFenceTargets(engine, 'default', [REUSED])).get(REUSED)).toMatchObject({ slug: MOVED, rank: 1 });
      } finally {
        await close();
      }
    }, 60_000);

    test('a row naming a page that was merged into this one makes no link from the page to itself', async () => {
      await withManagedGitBrain(backend, async ({ engine, git, sync }) => {
        await renameZebra(git, sync);
        const page = (await engine.getPage(ALPHA_CO, { sourceId: 'default' }))!;
        const attribution = await maintenanceAttribution(engine);
        const project = (to: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'],
          () => projectLinksFence(tx, { id: page.id, source_id: 'default' }, [{ to, type: 'works_at', source: 'manual', context: '' }]), attribution));
        expect(await project(ZEBRA)).toEqual({ created: 0, removed: 0 });
        expect(await rawEdgesFrom(engine, 'default', ALPHA_CO)).toEqual([]);
        expect(await project(BETA)).toEqual({ created: 1, removed: 0 });
      });
    }, 120_000);
  });
}
