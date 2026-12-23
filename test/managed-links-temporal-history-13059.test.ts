/**
 * Issue #13059: Managed manual-link mutations must preserve multi-period temporal history
 * and earliest-start semantics matching buildRelationshipState and unmanaged brains.
 *
 * Covers:
 * 1. Multi-period closed stints (stint 1 closed, later stint 2 added; also reverse arrival order)
 *    with exact managed == unmanaged parity across link_transitions, link_relationships,
 *    get_links/get_backlinks, canonical Markdown files, and fresh re-import.
 * 2. Rejoin with valid_from only after a prior closed stint (plus closing the rejoin and
 *    earlier valid_until before an existing stint) without bogus "does not parse cleanly" refusals.
 * 3. Repeated add_link with a later valid_from only (follow-on invested_in event and later
 *    sighting/promotion on an open works_at stint), preserving earliest valid_from and
 *    matching unmanaged brains (plus earlier valid_from moving start back).
 * 4. Controls (in-place valid_until adjustment), genuine multi-period overlap refusal without
 *    corrupting stored rows or blaming a valid fence, dropped-fence reconstruction
 *    (keptLinksFenceRows), and orthogonal remove_link selectors.
 * 5. Pack-declared temporal semantics (state + event) primed inside coordinator/worker
 *    preparation (prepareManualLinkMutation and prepareCanonicalProjections) even when the
 *    worker process has not run CLI/serve add_link validation.
 * 6. memory_propose link approvals through the same prepareManualLinkMutation path.
 *
 * Runs on PGLite and, with DATABASE_URL (and test/postgres-unit-arms.txt), real PostgreSQL 16.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { approveMemoryProposal } from '../src/core/persistence/memory-proposals.ts';
import { prepareManualLinkMutation } from '../src/core/persistence/manual-links.ts';
import { pageNotVisibleError } from '../src/core/persistence/page-visibility.ts';
import { admitPageMutation, awaitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { parseLinksFence, readPageLinksFence, type LinksFenceRow } from '../src/core/links-fence.ts';
import { pruneInlineVersionsById } from '../src/core/page-state/versions.ts';
import { sweepStaleRelationships } from '../src/core/link-relationships.ts';
import { isPackSemanticsFallback, requireRelationSemantics } from '../src/core/link-semantics-pack.ts';
import { parseMultirange, relationSemantics, setPackRelationSemantics, type Stint } from '../src/core/link-validity.ts';
import { __setPackLocatorForTests, _resetPackCacheForTests, _resetPackLocatorForTests } from '../src/core/schema-pack/index.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const ACME = 'companies/acme-example';
const BETA = 'companies/beta-example';
const ATTEST_OPS = ['cancel_write_request', 'get_write_request', 'list_write_requests', 'memory_propose', 'memory_recall', 'memory_write'];

const PERSON_MD = (title: string, body = 'Example person notes.') =>
  `---\ntype: person\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;
const COMPANY_MD = (title: string) =>
  `---\ntype: company\ntitle: ${title}\n---\n\n# ${title}\n\nExample company notes.\n`;

const gitSetup = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitignore'), '\n');
  durableGitRepo(root, ['.gitignore']);
};

const op = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;

async function putManaged(ctx: OperationContext, slug: string, content: string) {
  const prior = await ctx.engine.readPageSnapshot(slug, { sourceId: ctx.sourceId ?? 'default' });
  await op(ctx, 'put_page', { slug, content, ...(prior ? { expected_revision: prior.revision } : {}) });
}

interface RelSnapshot {
  transitions: string[];
  stints: Stint[];
  statusNow: string | null;
  firstStart: string | null;
  lastStart: string | null;
  lastEnd: string | null;
  semantics: string | null;
}

async function readRelState(engine: BrainEngine, from: string, to: string, linkType: string, sourceId = 'default'): Promise<RelSnapshot> {
  const transitions = (await engine.executeRaw<{ t: string }>(
    `SELECT lt.kind || ' ' || to_char(lt.occurred_on, 'YYYY-MM-DD') AS t
       FROM link_transitions lt
       JOIN pages f ON f.id = lt.from_page_id
       JOIN pages t ON t.id = lt.to_page_id
      WHERE f.source_id = $1 AND f.slug = $2 AND t.source_id = $1 AND t.slug = $3
        AND lt.link_type = $4 AND lt.producer = 'manual'
      ORDER BY lt.occurred_on, lt.kind`,
    [sourceId, from, to, linkType],
  )).map(r => r.t);
  const [rel] = await engine.executeRaw<{
    valid_ranges: string; status_now: string; semantics: string;
    first_start: string | null; last_start: string | null; last_end: string | null;
  }>(
    `SELECT lr.valid_ranges::text AS valid_ranges, lr.status_now, lr.semantics,
            to_char(lr.first_start, 'YYYY-MM-DD') AS first_start,
            to_char(lr.last_start, 'YYYY-MM-DD') AS last_start,
            to_char(lr.last_end, 'YYYY-MM-DD') AS last_end
       FROM link_relationships lr
       JOIN pages f ON f.id = lr.from_page_id
       JOIN pages t ON t.id = lr.to_page_id
      WHERE f.source_id = $1 AND f.slug = $2 AND t.source_id = $1 AND t.slug = $3
        AND lr.link_type = $4 AND lr.scope = 'all'`,
    [sourceId, from, to, linkType],
  );
  return {
    transitions,
    stints: rel ? parseMultirange(rel.valid_ranges) : [],
    statusNow: rel?.status_now ?? null,
    firstStart: rel?.first_start ?? null,
    lastStart: rel?.last_start ?? null,
    lastEnd: rel?.last_end ?? null,
    semantics: rel?.semantics ?? null,
  };
}

async function getLinksTargets(ctx: OperationContext, slug: string, extra: Record<string, unknown> = {}): Promise<string[]> {
  const rows = await op(ctx, 'get_links', { slug, ...extra }) as unknown as Array<{ to_slug: string }>;
  return rows.map(r => r.to_slug).sort();
}

async function getBacklinksSources(ctx: OperationContext, slug: string, extra: Record<string, unknown> = {}): Promise<string[]> {
  const rows = await op(ctx, 'get_backlinks', { slug, ...extra }) as unknown as Array<{ from_slug: string }>;
  return rows.map(r => r.from_slug).sort();
}

async function runUnmanaged(
  open: () => Promise<{ engine: BrainEngine; close(): Promise<void> }>,
  fn: (ctx: OperationContext, engine: BrainEngine) => Promise<void>,
): Promise<void> {
  const { engine, close } = await open();
  try {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    const ctx: OperationContext = {
      engine,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      sourceId: 'default',
      remote: false,
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    };
    await importFromContent(engine, ALICE, PERSON_MD('Alice Example'), { sourceId: 'default', noEmbed: true });
    await importFromContent(engine, BOB, PERSON_MD('Bob Example'), { sourceId: 'default', noEmbed: true });
    await importFromContent(engine, ACME, COMPANY_MD('Acme Example'), { sourceId: 'default', noEmbed: true });
    await importFromContent(engine, BETA, COMPANY_MD('Beta Example'), { sourceId: 'default', noEmbed: true });
    await fn(ctx, engine);
  } finally {
    await disposePersistenceConsumer(engine).catch(() => undefined);
    await close();
  }
}

async function seedManaged(ctx: OperationContext) {
  await putManaged(ctx, ALICE, PERSON_MD('Alice Example'));
  await putManaged(ctx, BOB, PERSON_MD('Bob Example'));
  await putManaged(ctx, ACME, COMPANY_MD('Acme Example'));
  await putManaged(ctx, BETA, COMPANY_MD('Beta Example'));
}

async function remoteWriteCtx(ctx: OperationContext, engine: BrainEngine): Promise<OperationContext> {
  const clientId = `agent-${randomUUID().slice(0, 8)}`;
  await engine.executeRaw(
    `INSERT INTO oauth_clients(client_id, client_secret_hash, client_name, scope, source_id) VALUES ($1, 'fixture-hash', 'Example Agent', 'read write', 'default')`,
    [clientId],
  );
  return {
    ...ctx,
    remote: true,
    transport: 'http',
    auth: {
      token: 'fixture-token',
      clientId,
      principal: { kind: 'oauth_client', id: clientId },
      scopes: ['read', 'write'],
      sourceId: 'default',
      allowedSources: ['default'],
    },
  };
}

for (const backend of testBackends()) {
  let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  const open = async (): Promise<{ engine: BrainEngine; close(): Promise<void> }> => {
    if (backend === 'postgres') return pgTemplate!.clone();
    return isolatedSharedSkillsEngine();
  };

  describe(`managed manual-links temporal history #13059 (${backend})`, () => {
    beforeAll(async () => {
      if (backend === 'postgres') {
        pgTemplate = await persistencePostgresTemplate(requirePostgresTestDatabase());
      }
    }, 180_000);

    afterAll(async () => {
      await pgTemplate?.dispose();
    });

    test('failure 1: multi-period closed stints preserve earlier stint (managed == unmanaged, git rebuild, and reverse arrival order)', async () => {
      const sequence = async (ctx: OperationContext) => {
        await op(ctx, 'add_link', {
          from: ALICE, to: ACME, link_type: 'works_at',
          valid_from: '2020-01-01', valid_until: '2022-06-30', context: 'first stint',
        });
        await op(ctx, 'add_link', {
          from: ALICE, to: ACME, link_type: 'works_at',
          valid_from: '2024-01-01', valid_until: '2025-06-30', context: 'second stint',
        });
      };

      let unmanaged!: RelSnapshot;
      await runUnmanaged(open, async (ctx, engine) => {
        await sequence(ctx);
        unmanaged = await readRelState(engine, ALICE, ACME, 'works_at');
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2021' })).toEqual([ACME]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2023' })).toEqual([]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2024' })).toEqual([ACME]);
      });

      let savedMarkdown = '';
      await managedBrain(async ({ engine, ctx, root }) => {
        await seedManaged(ctx);
        const remote = await remoteWriteCtx(ctx, engine);
        await sequence(remote);
        await settleManagedGitEffects(engine);

        const managed = await readRelState(engine, ALICE, ACME, 'works_at');
        expect(managed).toEqual(unmanaged);
        expect(managed.transitions).toEqual(['start 2020-01-01', 'end 2022-06-30', 'start 2024-01-01', 'end 2025-06-30']);
        expect(managed.stints).toEqual([
          { from: '2020-01-01', until: '2022-06-30' },
          { from: '2024-01-01', until: '2025-06-30' },
        ]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2021' })).toEqual([ACME]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2023' })).toEqual([]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2024' })).toEqual([ACME]);
        expect(await getBacklinksSources(ctx, ACME, { link_type: 'works_at', as_of: '2021-03-01' })).toEqual([ALICE]);
        expect(await getBacklinksSources(ctx, ACME, { link_type: 'works_at', as_of: '2023-03-01' })).toEqual([]);
        expect(await getBacklinksSources(ctx, ACME, { link_type: 'works_at', as_of: '2024-06-01' })).toEqual([ALICE]);

        savedMarkdown = readFileSync(join(root, `${ALICE}.md`), 'utf8');
        const parsed = parseLinksFence(savedMarkdown);
        expect(parsed).toEqual({
          state: 'parsed',
          warnings: [],
          rows: [
            { to: ACME, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'first stint' },
            { to: ACME, type: 'works_at', source: 'manual', validFrom: '2024-01-01', validUntil: '2025-06-30', context: 'second stint' },
          ],
        });
      }, { open, setup: gitSetup });

      // Fresh managed brain rebuilt from the canonical Markdown keeps both periods intact.
      await managedBrain(async ({ engine, ctx }) => {
        await putManaged(ctx, ACME, COMPANY_MD('Acme Example'));
        await putManaged(ctx, ALICE, savedMarkdown);
        expect(await readRelState(engine, ALICE, ACME, 'works_at')).toEqual(unmanaged);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2021' })).toEqual([ACME]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', during: '2024' })).toEqual([ACME]);
      }, { open });

      // Reverse arrival order (later stint added first, earlier stint added second) is order-invariant.
      await managedBrain(async ({ engine, ctx }) => {
        await seedManaged(ctx);
        await op(ctx, 'add_link', {
          from: ALICE, to: ACME, link_type: 'works_at',
          valid_from: '2024-01-01', valid_until: '2025-06-30', context: 'second stint',
        });
        await op(ctx, 'add_link', {
          from: ALICE, to: ACME, link_type: 'works_at',
          valid_from: '2020-01-01', valid_until: '2022-06-30', context: 'first stint',
        });
        expect(await readRelState(engine, ALICE, ACME, 'works_at')).toEqual(unmanaged);
        const rows = readPageLinksFence((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page).rows;
        expect(rows.map(r => [r.validFrom, r.validUntil])).toEqual([
          ['2020-01-01', '2022-06-30'],
          ['2024-01-01', '2025-06-30'],
        ]);
      }, { open });
    }, 180_000);

    test('failure 2: rejoin with valid_from only after closed stint succeeds (managed == unmanaged), closing rejoin keeps first stint, and earlier valid_until works', async () => {
      let unmanagedRejoin!: RelSnapshot;
      let unmanagedEarlierEnd!: RelSnapshot;
      await runUnmanaged(open, async (ctx, engine) => {
        await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2022-06-30' });
        await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', valid_from: '2024-01-01' });
        unmanagedRejoin = await readRelState(engine, ALICE, ACME, 'works_at');

        await op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2022-06-30' });
        await op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_until: '2019-06-30' });
        unmanagedEarlierEnd = await readRelState(engine, BOB, ACME, 'works_at');
      });

      await managedBrain(async ({ engine, ctx, root }) => {
        await seedManaged(ctx);
        const remote = await remoteWriteCtx(ctx, engine);

        // Rejoin after closed stint (previously failed with bogus "does not parse cleanly").
        await op(remote, 'add_link', {
          from: ALICE, to: ACME, link_type: 'works_at',
          valid_from: '2020-01-01', valid_until: '2022-06-30', context: 'stint 1',
        });
        await op(remote, 'add_link', {
          from: ALICE, to: ACME, link_type: 'works_at',
          valid_from: '2024-01-01', context: 'rejoined',
        });
        await settleManagedGitEffects(engine);

        expect(await readRelState(engine, ALICE, ACME, 'works_at')).toEqual(unmanagedRejoin);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at' })).toEqual([ACME]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', as_of: '2021-03-01' })).toEqual([ACME]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', as_of: '2023-03-01' })).toEqual([]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', as_of: '2025-01-01' })).toEqual([ACME]);

        const fileRows = parseLinksFence(readFileSync(join(root, `${ALICE}.md`), 'utf8')).rows;
        expect(fileRows).toEqual([
          { to: ACME, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-06-30', context: 'stint 1' },
          { to: ACME, type: 'works_at', source: 'manual', validFrom: '2024-01-01', context: 'rejoined' },
        ]);

        // Closing the open rejoin leaves stint 1 untouched.
        await op(remote, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', valid_until: '2025-06-30' });
        const afterClose = await readRelState(engine, ALICE, ACME, 'works_at');
        expect(afterClose.stints).toEqual([
          { from: '2020-01-01', until: '2022-06-30' },
          { from: '2024-01-01', until: '2025-06-30' },
        ]);
        expect(afterClose.statusNow).toBe('ended');

        // Earlier valid_until alone before an existing stint (previously failed with bogus "does not parse cleanly").
        await op(remote, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2022-06-30' });
        await op(remote, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_until: '2019-06-30' });
        expect(await readRelState(engine, BOB, ACME, 'works_at')).toEqual(unmanagedEarlierEnd);
      }, { open, setup: gitSetup });
    }, 180_000);

    test('failure 3: repeated add_link with later valid_from preserves earliest start on event (invested_in) and open state (works_at) relations', async () => {
      let unmanagedEvent!: RelSnapshot;
      let unmanagedOpenState!: RelSnapshot;
      await runUnmanaged(open, async (ctx, engine) => {
        await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2021-03-01', context: 'Seed' });
        await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2023-06-01', context: 'Series A' });
        unmanagedEvent = await readRelState(engine, ALICE, ACME, 'invested_in');

        await op(ctx, 'add_link', { from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', context: 'Engineer' });
        await op(ctx, 'add_link', { from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2023-01-01', context: 'Staff Engineer' });
        unmanagedOpenState = await readRelState(engine, ALICE, BETA, 'works_at');
      });

      let savedMarkdown = '';
      await managedBrain(async ({ engine, ctx, root }) => {
        await seedManaged(ctx);
        const remote = await remoteWriteCtx(ctx, engine);

        // Event relation: follow-on investment round keeps earliest start (and both round dates).
        await op(remote, 'add_link', { from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2021-03-01', context: 'Seed' });
        await op(remote, 'add_link', { from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2023-06-01', context: 'Series A' });

        // Open state relation: later sighting / promotion keeps earliest valid_from.
        await op(remote, 'add_link', { from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', context: 'Engineer' });
        await op(remote, 'add_link', { from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2023-01-01', context: 'Staff Engineer' });

        // Control: earlier valid_from discovered later moves open state start earlier.
        await op(remote, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2023-01-01' });
        await op(remote, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2020-01-01' });

        await settleManagedGitEffects(engine);

        const managedEvent = await readRelState(engine, ALICE, ACME, 'invested_in');
        expect(managedEvent).toEqual(unmanagedEvent);
        expect(managedEvent.firstStart).toBe('2021-03-01');
        expect(managedEvent.stints).toEqual([{ from: '2021-03-01', until: null }]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'invested_in', as_of: '2022-01-01' })).toEqual([ACME]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'invested_in', as_of: '2020-01-01' })).toEqual([]);

        const managedOpenState = await readRelState(engine, ALICE, BETA, 'works_at');
        expect(managedOpenState.stints).toEqual(unmanagedOpenState.stints);
        expect(managedOpenState.firstStart).toBe('2020-01-01');
        expect(managedOpenState.statusNow).toBe('live');
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', as_of: '2021-06-01' })).toEqual([BETA]);
        expect(await getLinksTargets(ctx, ALICE, { link_type: 'works_at', as_of: '2019-06-01' })).toEqual([]);

        const bobState = await readRelState(engine, BOB, BETA, 'works_at');
        expect(bobState.stints).toEqual([{ from: '2020-01-01', until: null }]);
        expect(bobState.firstStart).toBe('2020-01-01');

        savedMarkdown = readFileSync(join(root, `${ALICE}.md`), 'utf8');
        const rows = parseLinksFence(savedMarkdown).rows;
        expect(rows).toEqual([
          { to: ACME, type: 'invested_in', source: 'manual', validFrom: '2021-03-01', context: 'Seed' },
          { to: ACME, type: 'invested_in', source: 'manual', validFrom: '2023-06-01', context: 'Series A' },
          { to: BETA, type: 'works_at', source: 'manual', validFrom: '2020-01-01', context: 'Staff Engineer' },
        ]);

        // Closing the open state stint after absorbed later sighting closes from 2020-01-01 cleanly.
        await op(remote, 'add_link', { from: ALICE, to: BETA, link_type: 'works_at', valid_until: '2025-06-30' });
        expect((await readRelState(engine, ALICE, BETA, 'works_at')).stints).toEqual([{ from: '2020-01-01', until: '2025-06-30' }]);
      }, { open, setup: gitSetup });

      // Fresh rebuild from canonical Markdown keeps earliest starts for both invested_in and works_at.
      await managedBrain(async ({ engine, ctx }) => {
        await putManaged(ctx, ACME, COMPANY_MD('Acme Example'));
        await putManaged(ctx, BETA, COMPANY_MD('Beta Example'));
        await putManaged(ctx, ALICE, savedMarkdown);
        expect(await readRelState(engine, ALICE, ACME, 'invested_in')).toEqual(unmanagedEvent);
        expect((await readRelState(engine, ALICE, BETA, 'works_at')).stints).toEqual([{ from: '2020-01-01', until: null }]);
      }, { open });
    }, 180_000);

    test('controls, ambiguous overlap refusal, dropped-fence reconstruction, and 2D remove_link selectors', () => managedBrain(async ({ engine, ctx }) => {
      await seedManaged(ctx);

      // Control: adjusting valid_until on an existing closed period updates it in place.
      await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2022-06-30', context: 'Senior Engineer' });
      await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', valid_until: '2023-01-01' });
      expect((await readRelState(engine, ALICE, ACME, 'works_at')).stints).toEqual([{ from: '2020-01-01', until: '2023-01-01' }]);

      // Add a second closed stint with a distinct note and a second source, plus two invested_in rounds with distinct notes.
      await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', valid_from: '2024-01-01', valid_until: '2025-06-30', context: 'VP Engineering' });
      await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'works_at', link_source: 'crm-import', valid_from: '2018-01-01', valid_until: '2019-01-01', context: 'CRM record' });
      await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2021-03-01', context: 'Seed' });
      await op(ctx, 'add_link', { from: ALICE, to: ACME, link_type: 'invested_in', valid_from: '2023-06-01', context: 'Series A' });

      // Genuine unrepresentable overlap spanning two distinct stored periods refuses cleanly without blaming the table.
      const beforeRows = readPageLinksFence((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page).rows;
      const conflictErr = await op(ctx, 'add_link', {
        from: ALICE, to: ACME, link_type: 'works_at', valid_from: '2021-01-01', valid_until: '2024-06-01',
      }).then(() => null, err => err as { code?: string; message?: string });
      expect(conflictErr).not.toBeNull();
      expect(conflictErr!.code).toBe('invalid_params');
      expect(conflictErr!.message).not.toContain('does not parse cleanly');
      expect(conflictErr!.message).toContain('2020-01-01');
      expect(conflictErr!.message).toContain('2024-01-01');
      expect(readPageLinksFence((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page).rows).toEqual(beforeRows);

      // Regression for d89d80443556: when a page rewrite drops ## Links on an edge with multiple periods/notes
      // under one (to, type, source), add_link MUST refuse link_dates_unattributed instead of rebuilding every
      // period with the latest note (which overwrote 'Senior Engineer' with 'VP Engineering' and 'Seed' with 'Series A').
      await putManaged(ctx, ALICE, PERSON_MD('Alice Example', 'Rewritten without links section.'));
      const droppedRev = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.revision;
      await expect(op(ctx, 'add_link', { from: ALICE, to: BETA, link_type: 'advises', valid_from: '2025-01-01' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed', message: expect.stringContaining("Restore the page's complete ## Links section from page history") });
      expect((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.revision).toBe(droppedRev);
      expect((await readRelState(engine, ALICE, ACME, 'works_at')).transitions).toEqual([
        'start 2018-01-01', 'end 2019-01-01', 'start 2020-01-01', 'end 2023-01-01', 'start 2024-01-01', 'end 2025-06-30',
      ]);
      expect((await readRelState(engine, ALICE, ACME, 'invested_in')).transitions).toEqual([
        'start 2021-03-01', 'start 2023-06-01',
      ]);

      // 2D remove_link removes only (works_at x manual) while keeping (works_at x crm-import) and (invested_in x manual).
      expect(await op(ctx, 'remove_link', { from: ALICE, to: ACME, link_type: 'works_at', link_source: 'manual' })).toEqual({ status: 'ok', removed: 1 });
      expect((await readRelState(engine, ALICE, ACME, 'works_at')).stints).toEqual([{ from: '2018-01-01', until: '2019-01-01' }]);
      // Multi-round invested_in still refuses dropped-fence rebuild rather than overwriting 'Seed' with 'Series A'.
      await expect(op(ctx, 'add_link', { from: ALICE, to: BETA, link_type: 'advises', valid_from: '2025-01-01' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      // Once only single-period edges remain, dropped-fence rebuild succeeds and preserves the single row's exact dates and note.
      expect(await op(ctx, 'remove_link', { from: ALICE, to: ACME, link_type: 'invested_in', link_source: 'manual' })).toEqual({ status: 'ok', removed: 1 });
      await op(ctx, 'add_link', { from: ALICE, to: BETA, link_type: 'advises', valid_from: '2025-01-01', context: 'Board advisor' });
      const rebuilt = readPageLinksFence((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page).rows;
      expect(rebuilt.map((r: LinksFenceRow) => [r.to, r.type, r.source, r.validFrom ?? '', r.validUntil ?? '', r.context])).toEqual([
        [ACME, 'works_at', 'crm-import', '2018-01-01', '2019-01-01', 'CRM record'],
        [BETA, 'advises', 'manual', '2025-01-01', '', 'Board advisor'],
      ]);

      // Replaying a same-day valid_until close is idempotent and never corrupts an earlier closed stint.
      await op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2022-01-01', context: 'stint 1' });
      await op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_from: '2025-03-01', context: 'stint 2' });
      await op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_until: '2025-03-01', context: 'canceled same day' });
      await op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'works_at', valid_until: '2025-03-01', context: 'canceled same day' });
      const bobAcmeRows = readPageLinksFence((await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!.page).rows
        .filter(r => r.to === ACME && r.type === 'works_at');
      expect(bobAcmeRows).toEqual([
        { to: ACME, type: 'works_at', source: 'manual', validFrom: '2020-01-01', validUntil: '2022-01-01', context: 'stint 1' },
        { to: ACME, type: 'works_at', source: 'manual', validFrom: '2025-03-01', validUntil: '2025-03-01', context: 'canceled same day' },
      ]);

      // Dropped-fence multi-period edges refuse link_dates_unattributed (both shared-boundary ACME and
      // multi-period BETA) so neither per-period notes nor row boundaries are ever guessed or overwritten.
      await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_until: '2022-01-01', context: 'prior stint' });
      await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2023-01-01', valid_until: '2025-01-01', context: 'disjoint rejoin' });
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Rewritten without links section.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: ALICE, link_type: 'advises', context: 'rebuild bob fence' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed', message: expect.stringContaining("Restore the page's complete ## Links section from page history") });
      expect((await readRelState(engine, BOB, ACME, 'works_at')).transitions).toEqual([
        'start 2020-01-01', 'end 2022-01-01', 'end 2025-03-01', 'start 2025-03-01',
      ]);
      await op(ctx, 'remove_link', { from: BOB, to: ACME, link_type: 'works_at' });
      await expect(op(ctx, 'add_link', { from: BOB, to: ALICE, link_type: 'advises', context: 'rebuild bob fence' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      const bobBeta = await readRelState(engine, BOB, BETA, 'works_at');
      expect(bobBeta.transitions).toEqual(['end 2022-01-01', 'start 2023-01-01', 'end 2025-01-01']);

      // Dropped-fence round-trip guard: ambiguous { start: D, end: D } (lone [D, D] vs [, D)+[D, )),
      // mixed event start + dated range, and hand-edited overlapping rows ALL refuse link_dates_unattributed
      // instead of inventing ranges or deleting stored transitions.
      // (a) Lone same-day [D, D] and multiple disjoint same-day [D1, D1] + [D2, D2] both refuse rather than
      // mutating into contiguous open-bounded rows [, D1) + [D1, D2) + [D2, ).
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2020-01-01', context: 'same day 1' });
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with lone same-day row.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual(['end 2020-01-01', 'start 2020-01-01']);
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2020-01-01', context: 'same day 1' });
      await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2024-01-01', valid_until: '2024-01-01', context: 'same day 2' });
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with two disjoint same-day rows.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
        'end 2020-01-01', 'start 2020-01-01', 'end 2024-01-01', 'start 2024-01-01',
      ]);

      // (b) Event with mixed open start + dated range (via page body) refuses rather than inventing a span and dropping start 2024-05-01.
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      const mixedEventFence = [
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | attended | manual | 2023-01-10 |  | day 1 |`,
        `| ${BETA} | attended | manual | 2024-05-01 | 2024-05-03 | conf |`,
        '<!--- gbrain:links:end -->',
      ].join('\n');
      await putManaged(ctx, BOB, `${PERSON_MD('Bob Example', 'Events.')}\n## Links\n\n${mixedEventFence}\n`);
      expect((await readRelState(engine, BOB, BETA, 'attended')).transitions).toEqual([
        'start 2023-01-10', 'start 2024-05-01', 'end 2024-05-03',
      ]);
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with mixed event rows.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'attended')).transitions).toEqual([
        'start 2023-01-10', 'start 2024-05-01', 'end 2024-05-03',
      ]);

      // (c) Hand-edited overlapping state rows [2020..2023] + [2021..2024] refuse rather than dropping 2021/2024.
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'attended' });
      const overlapFence = [
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual | 2020-01-01 | 2023-01-01 | r1 |`,
        `| ${BETA} | works_at | manual | 2021-01-01 | 2024-01-01 | r2 |`,
        '<!--- gbrain:links:end -->',
      ].join('\n');
      await putManaged(ctx, BOB, `${PERSON_MD('Bob Example', 'Overlap.')}\n## Links\n\n${overlapFence}\n`);
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with overlapping rows.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
        'start 2020-01-01', 'start 2021-01-01', 'end 2023-01-01', 'end 2024-01-01',
      ]);

      // (d) Mixed same-day overlap [2020..2024] + [2022..2022] shares identical transitions with touching
      // [2020..2022] + [2022..2024] (2022 in starts ∩ ends); dropped-fence rebuild MUST refuse link_dates_unattributed
      // so a follow-up correction cannot mis-pair the rows and delete end:2022-01-01.
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      const mixedSameDayFence = [
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual | 2020-01-01 | 2024-01-01 | span |`,
        `| ${BETA} | works_at | manual | 2022-01-01 | 2022-01-01 | same-day |`,
        '<!--- gbrain:links:end -->',
      ].join('\n');
      await putManaged(ctx, BOB, `${PERSON_MD('Bob Example', 'Mixed same-day.')}\n## Links\n\n${mixedSameDayFence}\n`);
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with mixed same-day overlap.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2021-01-01' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
        'start 2020-01-01', 'end 2022-01-01', 'start 2022-01-01', 'end 2024-01-01',
      ]);

      // (e) Touching [2020..2022] + [2022..2022] also shares 2022 in starts ∩ ends and refuses rather than mutating into [2020..2022]+[2022..).
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      const touchingSameDayFence = [
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual | 2020-01-01 | 2022-01-01 | span |`,
        `| ${BETA} | works_at | manual | 2022-01-01 | 2022-01-01 | same-day |`,
        '<!--- gbrain:links:end -->',
      ].join('\n');
      await putManaged(ctx, BOB, `${PERSON_MD('Bob Example', 'Touching same-day.')}\n## Links\n\n${touchingSameDayFence}\n`);
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with touching same-day row.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
        'start 2020-01-01', 'end 2022-01-01', 'start 2022-01-01',
      ]);

      // (f) Disjoint starts/ends without intersection ([,2022)+[2020,2025)+[2024,)) share transitions
      // {starts:2020,2024; ends:2022,2025} with [2020,2022)+[2024,2025); after dropping the fence,
      // add_link(valid_from:2023) MUST refuse link_dates_unattributed instead of inventing the wrong
      // pairing and deleting start:2024-01-01.
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      const disjointAmbiguousFence = [
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual |  | 2022-01-01 | early |`,
        `| ${BETA} | works_at | manual | 2020-01-01 | 2025-01-01 | span |`,
        `| ${BETA} | works_at | manual | 2024-01-01 |  | current |`,
        '<!--- gbrain:links:end -->',
      ].join('\n');
      await putManaged(ctx, BOB, `${PERSON_MD('Bob Example', 'Disjoint ambiguous rows.')}\n## Links\n\n${disjointAmbiguousFence}\n`);
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence with disjoint ambiguous rows.'));
      await expect(op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2023-01-01' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
        'start 2020-01-01', 'end 2022-01-01', 'start 2024-01-01', 'end 2025-01-01',
      ]);
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });

      // (g) Overlapping hand-written pairs whose link_transitions collapse to 1 start + 1 end
      //     ([,2024)+[2020,), [2020,2024)+[2020,), and undated+[2020,2021)) MUST refuse link_dates_unattributed
      //     after a dropped fence instead of collapsing into one row and deleting surviving dates or notes.
      for (const [label, rows] of [
        ['open-start + open-end crossing', [
          `| ${BETA} | works_at | manual |  | 2024-01-01 | note A |`,
          `| ${BETA} | works_at | manual | 2020-01-01 |  | note B |`,
        ]],
        ['shared-start closed + open', [
          `| ${BETA} | works_at | manual | 2020-01-01 | 2024-01-01 | note A |`,
          `| ${BETA} | works_at | manual | 2020-01-01 |  | note B |`,
        ]],
        ['undated + dated sibling', [
          `| ${BETA} | works_at | manual |  |  | note A |`,
          `| ${BETA} | works_at | manual | 2020-01-01 | 2024-01-01 | note B |`,
        ]],
      ] as const) {
        const overlappingFence = [
          '<!--- gbrain:links:begin -->',
          '| to | type | source | valid_from | valid_until | context |',
          '|---|---|---|---|---|---|',
          ...rows,
          '<!--- gbrain:links:end -->',
        ].join('\n');
        await putManaged(ctx, BOB, `${PERSON_MD('Bob Example', `Overlapping pair: ${label}.` )}\n## Links\n\n${overlappingFence}\n`);
        await putManaged(ctx, BOB, PERSON_MD('Bob Example', `Dropped fence: ${label}.`));
        await expect(op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_until: '2025-01-01' }))
          .rejects.toMatchObject({ code: 'link_dates_unattributed' });
        await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises', context: 'unrelated add' }))
          .rejects.toMatchObject({ code: 'link_dates_unattributed' });
        expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
          'start 2020-01-01', 'end 2024-01-01',
        ]);
        await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });
      }

      // (h) Single-period dropped fence whose archived page_versions history was pruned MUST fail closed
      //     with link_dates_unattributed instead of trusting link_transitions without an archived canonical fence.
      await putManaged(ctx, BOB, [
        PERSON_MD('Bob Example', 'Single period before history prune.'),
        '## Links',
        '',
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual | 2020-01-01 | 2024-01-01 | pruned history note |`,
        '<!--- gbrain:links:end -->',
        '',
      ].join('\n'));
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence before history prune.'));
      await engine.executeRaw(
        `DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id='default' AND slug=$1)`,
        [BOB],
      );
      await expect(op(ctx, 'add_link', { from: BOB, to: ACME, link_type: 'advises', context: 'prune test' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });

      // (i) Selective history pruning (--version): saving [2020,2024), changing to [,2024)+[2020,), dropping the
      //     fence, and pruning ONLY the overlapping-pair version leaves the stale single-row version behind with
      //     successor_pruned=true and pages.version_history_gap_at set. Rebuilding MUST still refuse
      //     link_dates_unattributed instead of matching the stale single row and deleting end:2024.
      await putManaged(ctx, BOB, [
        PERSON_MD('Bob Example', 'Version 1 single row.'),
        '## Links',
        '',
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual | 2020-01-01 | 2024-01-01 | note B |`,
        '<!--- gbrain:links:end -->',
        '',
      ].join('\n'));
      await putManaged(ctx, BOB, [
        PERSON_MD('Bob Example', 'Version 2 overlapping pair.'),
        '## Links',
        '',
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual |  | 2024-01-01 | note A |`,
        `| ${BETA} | works_at | manual | 2020-01-01 |  | note B |`,
        '<!--- gbrain:links:end -->',
        '',
      ].join('\n'));
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Version 3 dropped fence.'));
      const bobSnap = (await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!;
      const bobVersions = await engine.getVersions(BOB, { sourceId: 'default', includeBody: true, limit: 10 });
      const pairVersion = bobVersions.find(v => (v.compiled_truth ?? '').includes('Version 2 overlapping pair'));
      expect(pairVersion).toBeDefined();
      const prunedCount = await pruneInlineVersionsById(
        engine,
        { pageId: Number(bobSnap.page.id), sourceId: 'default', slug: BOB },
        [Number(pairVersion!.id)],
      );
      expect(prunedCount).toBe(1);
      await expect(op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_until: '2025-01-01' }))
        .rejects.toMatchObject({ code: 'link_dates_unattributed' });
      expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual([
        'start 2020-01-01', 'end 2024-01-01',
      ]);
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });

      // (j) TOCTOU race: selective prune committing AFTER storedFenceState saw history_gap=false and BEFORE
      //     latestArchivedFenceRows reads getVersions MUST still refuse link_dates_unattributed via monotonic
      //     post-read history_gap verification (since prune does not bump knowledge_revision).
      await putManaged(ctx, BOB, [
        PERSON_MD('Bob Example', 'TOCTOU v1 single row.'),
        '## Links',
        '',
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual | 2020-01-01 | 2024-01-01 | note B |`,
        '<!--- gbrain:links:end -->',
        '',
      ].join('\n'));
      await putManaged(ctx, BOB, [
        PERSON_MD('Bob Example', 'TOCTOU v2 overlapping pair.'),
        '## Links',
        '',
        '<!--- gbrain:links:begin -->',
        '| to | type | source | valid_from | valid_until | context |',
        '|---|---|---|---|---|---|',
        `| ${BETA} | works_at | manual |  | 2024-01-01 | note A |`,
        `| ${BETA} | works_at | manual | 2020-01-01 |  | note B |`,
        '<!--- gbrain:links:end -->',
        '',
      ].join('\n'));
      await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'TOCTOU v3 dropped fence.'));
      // Clear any earlier history gap from control (i) so storedFenceState genuinely starts at history_gap=false.
      await engine.executeRaw(
        `UPDATE pages SET version_history_gap_at = NULL WHERE source_id='default' AND slug=$1`,
        [BOB],
      );
      const toctouSnap = (await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!;
      const toctouPair = (await engine.getVersions(BOB, { sourceId: 'default', includeBody: true, limit: 10 }))
        .find(v => (v.compiled_truth ?? '').includes('TOCTOU v2 overlapping pair'))!;
      expect(toctouPair).toBeDefined();
      await disposePersistenceConsumer(engine);
      const toctouAdmitted = await admitPageMutation(ctx, {
        operation: 'add_link',
        params: { request_id: randomUUID(), slug: BOB, to: BETA, link_type: 'works_at', link_source: 'manual', valid_until: '2025-01-01' },
      });
      let pruneInjected = false;
      const racedEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
        getVersions: async (slug: string, opts?: Record<string, unknown>) => {
          if (!pruneInjected && slug === BOB) {
            pruneInjected = true;
            await pruneInlineVersionsById(
              engine,
              { pageId: Number(toctouSnap.page.id), sourceId: 'default', slug: BOB },
              [Number(toctouPair.id)],
            );
          }
          return engine.getVersions(slug, opts as never);
        },
      });
      const toctouErr = await prepareManualLinkMutation(
        racedEngine,
        toctouAdmitted.row,
        { engine: engine.kind, embedding_disabled: true } as never,
      ).then(() => null, e => e as { code?: string });
      expect(pruneInjected).toBe(true);
      expect(toctouErr?.code).toBe('link_dates_unattributed');
      await op(ctx, 'remove_link', { from: BOB, to: BETA, link_type: 'works_at' });

      // Direct worker preparation with inverted dates throws LinksFenceInvalidRowError mapped to invalid_params
      // without blaming the stored fence.
      await disposePersistenceConsumer(engine);
      const badRow = await admitPageMutation(ctx, {
        operation: 'add_link',
        params: { request_id: randomUUID(), slug: BOB, to: ACME, link_type: 'works_at', link_source: 'manual', valid_from: '2025-01-01', valid_until: '2024-01-01' },
      });
      const badErr = await prepareManualLinkMutation(engine, badRow.row, { engine: engine.kind, embedding_disabled: true } as never)
        .then(() => null, e => e as { code?: string; message?: string });
      expect(badErr?.code).toBe('invalid_params');
      expect(badErr?.message).toContain('Invalid links row');
      expect(badErr?.message).not.toContain('does not parse cleanly');
    }, { open }), 180_000);

    test('pack-declared temporal semantics are primed inside coordinator/worker preparation (prepareManualLinkMutation and put_page)', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-pack-13059-'));
      const customPack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'org-temporal-13059',
        version: '1.0.0',
        extends: null,
        page_types: [],
        frontmatter_links: [],
        link_types: [
          { name: 'reports_to', inverse: 'manages', temporal: 'state' },
          { name: 'promoted', temporal: 'event' },
          { name: 'works_at', temporal: 'state' },
        ],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(customPack));
      __setPackLocatorForTests(name => name === customPack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      try {
        await managedBrain(async ({ engine, ctx }) => {
          await engine.setConfig('schema_pack', customPack.name);
          await seedManaged(ctx);

          // Seed first event and first state period.
          await op(ctx, 'add_link', { from: ALICE, to: BOB, link_type: 'promoted', valid_from: '2021-03-01', context: 'L5' });
          await op(ctx, 'add_link', { from: ALICE, to: BOB, link_type: 'reports_to', valid_from: '2020-01-01', valid_until: '2022-06-30' });
          await op(ctx, 'add_link', { from: ALICE, to: BOB, link_type: 'reports_to', valid_from: '2024-01-01' });

          // 1. Pack-declared event (promoted): stop any background consumer from the seed writes first so it
          //    cannot race with clearing packSemantics, then verify BOTH direct worker preparation AND a fresh
          //    unprimed PersistenceConsumer commit prime pack semantics.
          await disposePersistenceConsumer(engine);
          const admittedEvent = await admitPageMutation(ctx, {
            operation: 'add_link',
            params: { request_id: randomUUID(), slug: ALICE, to: BOB, link_type: 'promoted', link_source: 'manual', context: 'L6', valid_from: '2023-06-01' },
          });
          setPackRelationSemantics(new Map());
          expect(relationSemantics('promoted')).toBe('reference');
          const preparedEvent = await prepareManualLinkMutation(
            engine,
            admittedEvent.row,
            { engine: engine.kind, embedding_disabled: true } as never,
          );
          expect(relationSemantics('promoted')).toBe('event');
          const eventContent = typeof preparedEvent.file?.content === 'string' ? preparedEvent.file.content : '';
          expect(parseLinksFence(eventContent).rows.filter(r => r.type === 'promoted').map(r => r.validFrom)).toEqual(['2021-03-01', '2023-06-01']);

          setPackRelationSemantics(new Map());
          expect(relationSemantics('promoted')).toBe('reference');
          await awaitPageMutation(ctx, { operation: 'add_link', params: {} }, admittedEvent);
          const alicePromoted = await readRelState(engine, ALICE, BOB, 'promoted');
          expect(alicePromoted.semantics).toBe('event');
          expect(alicePromoted.firstStart).toBe('2021-03-01');
          expect(alicePromoted.lastStart).toBe('2023-06-01');

          // 2. Pack-declared state (reports_to): stop background consumer, verify direct worker preparation
          //    AND a fresh unprimed consumer commit prime semantics and absorb a later open valid_from
          //    (keeping earliest start 2024-01-01 alongside 2020..2022).
          await disposePersistenceConsumer(engine);
          const admittedState = await admitPageMutation(ctx, {
            operation: 'add_link',
            params: { request_id: randomUUID(), slug: ALICE, to: BOB, link_type: 'reports_to', link_source: 'manual', context: 'org check', valid_from: '2025-01-01' },
          });
          setPackRelationSemantics(new Map());
          expect(relationSemantics('reports_to')).toBe('reference');
          const preparedState = await prepareManualLinkMutation(
            engine,
            admittedState.row,
            { engine: engine.kind, embedding_disabled: true } as never,
          );
          expect(relationSemantics('reports_to')).toBe('state');
          const stateContent = typeof preparedState.file?.content === 'string' ? preparedState.file.content : '';
          expect(parseLinksFence(stateContent).rows.filter(r => r.type === 'reports_to').map(r => [r.validFrom, r.validUntil])).toEqual([
            ['2020-01-01', '2022-06-30'],
            ['2024-01-01', undefined],
          ]);

          setPackRelationSemantics(new Map());
          expect(relationSemantics('reports_to')).toBe('reference');
          await awaitPageMutation(ctx, { operation: 'add_link', params: {} }, admittedState);
          const aliceReports = await readRelState(engine, ALICE, BOB, 'reports_to');
          expect(aliceReports.semantics).toBe('state');
          expect(aliceReports.stints).toEqual([
            { from: '2020-01-01', until: '2022-06-30' },
            { from: '2024-01-01', until: null },
          ]);

          // 3. Canonical projection (put_page with a ## Links fence) in an unprimed worker must refresh link_relationships for pack-declared types!
          await disposePersistenceConsumer(engine);
          setPackRelationSemantics(new Map());
          const withCustomLinks = [
            PERSON_MD('Bob Example', 'Bob notes.'),
            '## Links',
            '',
            '<!--- gbrain:links:begin -->',
            '| to | type | source | valid_from | valid_until | context |',
            '|---|---|---|---|---|---|',
            `| ${ALICE} | reports_to | manual | 2020-01-01 | 2022-06-30 | stint 1 |`,
            `| ${ALICE} | reports_to | manual | 2024-01-01 |  | stint 2 |`,
            `| ${ALICE} | promoted | manual | 2021-03-01 |  | L5 |`,
            `| ${ALICE} | promoted | manual | 2023-06-01 |  | L6 |`,
            '<!--- gbrain:links:end -->',
            '',
          ].join('\n');
          await putManaged(ctx, BOB, withCustomLinks);
          const bobReports = await readRelState(engine, BOB, ALICE, 'reports_to');
          expect(bobReports.semantics).toBe('state');
          expect(bobReports.stints).toEqual([
            { from: '2020-01-01', until: '2022-06-30' },
            { from: '2024-01-01', until: null },
          ]);
          const bobPromoted = await readRelState(engine, BOB, ALICE, 'promoted');
          expect(bobPromoted.semantics).toBe('event');
          expect(bobPromoted.firstStart).toBe('2021-03-01');
          expect(bobPromoted.lastStart).toBe('2023-06-01');

          // 4. Fail-closed on unreadable active pack on a cold worker: a queued custom event add_link (promoted)
          //    admitted while the pack was readable MUST refuse unavailable instead of falling back to state merge
          //    and deleting stored event occurrence 2023-06-01.
          await disposePersistenceConsumer(engine);
          await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'promoted', valid_from: '2023-06-01', context: 'L6' });
          await disposePersistenceConsumer(engine);
          const admittedEarlierEvent = await admitPageMutation(ctx, {
            operation: 'add_link',
            params: { request_id: randomUUID(), slug: BOB, to: BETA, link_type: 'promoted', link_source: 'manual', context: 'L5', valid_from: '2021-03-01' },
          });
          setPackRelationSemantics(new Map());
          _resetPackCacheForTests();
          __setPackLocatorForTests(() => null);
          const packErr = await prepareManualLinkMutation(
            engine,
            admittedEarlierEvent.row,
            { engine: engine.kind, embedding_disabled: true } as never,
          ).then(() => null, e => e as { code?: string; message?: string });
          expect(packErr?.code).toBe('unavailable');
          expect(packErr?.message).toContain('Could not load the active schema pack');
          expect(packErr?.message).not.toContain(packDir);
          // Stored 2023-06-01 occurrence remains untouched in both canonical fence and link_transitions.
          expect(readPageLinksFence((await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!.page).rows
            .filter(r => r.to === BETA && r.type === 'promoted')
            .map(r => r.validFrom)).toEqual(['2023-06-01']);
          expect((await readRelState(engine, BOB, BETA, 'promoted')).transitions).toEqual(['start 2023-06-01']);

          // Once the pack is readable again, preparation succeeds and preserves BOTH 2021-03-01 and 2023-06-01.
          __setPackLocatorForTests(name => name === customPack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
          _resetPackCacheForTests();
          await awaitPageMutation(ctx, { operation: 'add_link', params: {} }, admittedEarlierEvent);
          const bobBetaPromoted = await readRelState(engine, BOB, BETA, 'promoted');
          expect(bobBetaPromoted.semantics).toBe('event');
          expect(bobBetaPromoted.transitions).toEqual(['start 2021-03-01', 'start 2023-06-01']);

          // Undated add_link on a dropped-fence page with an unreadable pack also fails closed before rebuilding rows,
          // and error.suggestion carries no raw host path or exception detail.
          await putManaged(ctx, BOB, PERSON_MD('Bob Example', 'Dropped fence before unreadable pack check.'));
          await disposePersistenceConsumer(engine);
          const admittedDroppedAdd = await admitPageMutation(ctx, {
            operation: 'add_link',
            params: { request_id: randomUUID(), slug: BOB, to: ACME, link_type: 'advises', link_source: 'manual', context: 'rebuild check' },
          });
          setPackRelationSemantics(new Map());
          _resetPackCacheForTests();
          __setPackLocatorForTests(() => null);
          const droppedPackErr = await prepareManualLinkMutation(
            engine,
            admittedDroppedAdd.row,
            { engine: engine.kind, embedding_disabled: true } as never,
          ).then(() => null, e => e as { code?: string; message?: string; suggestion?: string });
          expect(droppedPackErr?.code).toBe('unavailable');
          expect(droppedPackErr?.suggestion).not.toMatch(/unknown schema pack/i);
          expect(droppedPackErr?.suggestion).not.toContain(packDir);
          expect((await readRelState(engine, BOB, BETA, 'promoted')).transitions).toEqual(['start 2021-03-01', 'start 2023-06-01']);

        }, { open, setup: gitSetup });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 180_000);

    test('file-config-only custom pack fails closed on malformed/absent config, honors worker config, propagates DB errors, and preserves remote anti-oracle', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-pack-fileonly-13059-'));
      const customPack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'org-fileonly-13059',
        version: '1.0.0',
        extends: null,
        page_types: [],
        frontmatter_links: [],
        link_types: [
          { name: 'promoted', temporal: 'event' },
          { name: 'works_at', temporal: 'state' },
        ],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(customPack));
      __setPackLocatorForTests(name => name === customPack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      try {
        await managedBrain(async ({ engine, ctx }) => {
          const cfgFile = join(process.env.GBRAIN_HOME!, '.gbrain', 'config.json');
          mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });
          await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
            writeFileSync(cfgFile, JSON.stringify({ engine: engine.kind, schema_pack: customPack.name }));
            _resetPackCacheForTests();
            await seedManaged(ctx);
            await putManaged(ctx, BOB, [
              PERSON_MD('Bob Example', 'File-only pack page.'),
              '## Links',
              '',
              '<!--- gbrain:links:begin -->',
              '| to | type | source | valid_from | valid_until | context |',
              '|---|---|---|---|---|---|',
              `| ${BETA} | promoted | manual | 2023-06-01 |  | L6 |`,
              '<!--- gbrain:links:end -->',
              '',
            ].join('\n'));
            const hiddenSlug = 'companies/hidden-13059-example';
            await putManaged(ctx, hiddenSlug, '---\ntype: company\ntitle: Hidden Example\nvisibility: private\n---\n\n# Hidden Example\n');
            await putManaged(ctx, ALICE, [
              PERSON_MD('Alice Example', 'Has private target.'),
              '## Links',
              '',
              '<!--- gbrain:links:begin -->',
              '| to | type | source | valid_from | valid_until | context |',
              '|---|---|---|---|---|---|',
              `| ${hiddenSlug} | works_at | manual | 2020-01-01 |  | secret |`,
              '<!--- gbrain:links:end -->',
              '',
            ].join('\n'));
            await putManaged(ctx, ALICE, PERSON_MD('Alice Example', 'Dropped fence with private target.'));
            await disposePersistenceConsumer(engine);

            const admittedFileEvent = await admitPageMutation(ctx, {
              operation: 'add_link',
              params: { request_id: randomUUID(), slug: BOB, to: BETA, link_type: 'promoted', link_source: 'manual', context: 'L5', valid_from: '2021-03-01' },
            });
            const admittedOtherLink = await admitPageMutation(ctx, {
              operation: 'add_link',
              params: { request_id: randomUUID(), slug: BOB, to: ACME, link_type: 'works_at', link_source: 'manual', context: 'side link' },
            });
            const admittedOtherRemove = await admitPageMutation(ctx, {
              operation: 'remove_link',
              params: { request_id: randomUUID(), slug: BOB, to: ACME, link_type: 'works_at' },
            });

            // (a) Malformed home config.json fails closed instead of silently falling back to gbrain-base and deleting 2023-06-01.
            writeFileSync(cfgFile, '{ malformed json');
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const malformedErr = await prepareManualLinkMutation(
              engine,
              admittedFileEvent.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string; suggestion?: string });
            expect(malformedErr?.code).toBe('unavailable');
            expect(malformedErr?.suggestion).not.toContain(process.env.GBRAIN_HOME!);

            // (b) Remote hidden/deleted target check runs BEFORE strict pack loading (zero pack leak on malformed config).
            const clientId = `client-13059-${randomUUID().slice(0, 8)}`;
            await engine.executeRaw(
              `INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,scope,source_id) VALUES($1,'fixture-hash','example-client','read write','default')`,
              [clientId],
            );
            const remoteCtx = {
              ...ctx,
              remote: true,
              transport: 'http',
              auth: { token: 'fixture', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId: 'default' },
            } as OperationContext;
            const admittedRemote = await admitPageMutation(remoteCtx, {
              operation: 'add_link',
              params: { request_id: randomUUID(), slug: ALICE, to: ACME, link_type: 'works_at', link_source: 'manual', context: 'probe' },
            });
            const remoteErr = await prepareManualLinkMutation(
              engine,
              admittedRemote.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string; message?: string });
            expect(remoteErr?.code).toBe('page_not_found');
            expect(remoteErr?.message).toBe(pageNotVisibleError().message);

            // (c) Absent home config.json without worker schema_pack resolves gbrain-base -> dated 'promoted' (reference),
            //     unrelated add_link, and unrelated remove_link on the page holding kept dated 'promoted' ALL fail closed (unavailable).
            rmSync(cfgFile, { force: true });
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const missingHomeErr = await prepareManualLinkMutation(
              engine,
              admittedFileEvent.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string });
            expect(missingHomeErr?.code).toBe('unavailable');
            const keptAddErr = await prepareManualLinkMutation(
              engine,
              admittedOtherLink.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string });
            expect(keptAddErr?.code).toBe('unavailable');
            const keptRemoveErr = await prepareManualLinkMutation(
              engine,
              admittedOtherRemove.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string });
            expect(keptRemoveErr?.code).toBe('unavailable');
            expect((await readRelState(engine, BOB, BETA, 'promoted')).transitions).toEqual(['start 2023-06-01']);

            // (d) Transient DB failure during schema_pack lookup propagates unwrapped (retryable, not terminal pack unavailable).
            const transientDbErr = new Error('transient connection reset');
            const failingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
              getConfig: async (key: string) => {
                if (key === 'schema_pack') throw transientDbErr;
                return engine.getConfig(key);
              },
            });
            const dbErr = await prepareManualLinkMutation(
              failingEngine,
              admittedFileEvent.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e);
            expect(dbErr).toBe(transientDbErr);

            // (e) Absent home config.json while worker config still names the custom pack preserves BOTH event dates
            //     in the fence AND projects BOTH through linksFenceProjectionRows with event semantics.
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const preparedWithWorkerCfg = await prepareManualLinkMutation(
              engine,
              admittedFileEvent.row,
              { engine: engine.kind, embedding_disabled: true, schema_pack: customPack.name } as never,
            );
            const workerContent = typeof preparedWithWorkerCfg.file?.content === 'string' ? preparedWithWorkerCfg.file.content : '';
            expect(parseLinksFence(workerContent).rows.filter(r => r.type === 'promoted').map(r => r.validFrom)).toEqual(['2021-03-01', '2023-06-01']);
            await awaitPageMutation(
              { ...ctx, config: { engine: engine.kind, embedding_disabled: true, schema_pack: customPack.name } },
              { operation: 'add_link', params: {} },
              admittedFileEvent,
            );
            const bobPromoted = await readRelState(engine, BOB, BETA, 'promoted');
            expect(bobPromoted.semantics).toBe('event');
            expect(bobPromoted.transitions).toEqual(['start 2021-03-01', 'start 2023-06-01']);
          });
        }, { open, setup: gitSetup });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 180_000);

    test('missing home-only pack overriding built-in works_at as event fails closed instead of reinterpreting as state', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-pack-override-13059-'));
      const overridePack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'org-works-at-event-13059',
        version: '1.0.0',
        extends: 'gbrain-base',
        page_types: [],
        frontmatter_links: [],
        link_types: [
          { name: 'works_at', temporal: 'event' },
        ],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(overridePack));
      __setPackLocatorForTests(name => name === overridePack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      try {
        await managedBrain(async ({ engine, ctx }) => {
          const cfgFile = join(process.env.GBRAIN_HOME!, '.gbrain', 'config.json');
          mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });
          await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
            writeFileSync(cfgFile, JSON.stringify({ engine: engine.kind, schema_pack: overridePack.name }));
            _resetPackCacheForTests();
            await seedManaged(ctx);
            await putManaged(ctx, BOB, [
              PERSON_MD('Bob Example', 'Built-in override pack page.'),
              '## Links',
              '',
              '<!--- gbrain:links:begin -->',
              '| to | type | source | valid_from | valid_until | context |',
              '|---|---|---|---|---|---|',
              `| ${BETA} | works_at | manual | 2023-06-01 |  | event 2023 |`,
              '<!--- gbrain:links:end -->',
              '',
            ].join('\n'));
            await disposePersistenceConsumer(engine);

            // Admit an earlier works_at event while the home-only override pack is active.
            const admittedOverrideEvent = await admitPageMutation(ctx, {
              operation: 'add_link',
              params: { request_id: randomUUID(), slug: BOB, to: BETA, link_type: 'works_at', link_source: 'manual', context: 'event 2021', valid_from: '2021-03-01' },
            });

            // Also admit an unrelated undated link and hold a dated memory_propose while override pack is active.
            const admittedUnrelated = await admitPageMutation(ctx, {
              operation: 'add_link',
              params: { request_id: randomUUID(), slug: BOB, to: ACME, link_type: 'advises', link_source: 'manual', context: 'side note' },
            });
            __resetPrivateVisibilityCacheForTests();
            await addMember(engine, 'alice-example');
            const provider = new GBrainOAuthProvider({
              sql: sqlQueryForEngine(engine),
              transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
            });
            const qm = await provider.registerClientManual(`qm-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
            await bindCredential(engine, { kind: 'client', id: qm.clientId }, { attestActor: 'qm', attestOps: ATTEST_OPS });
            const accessToken = (await provider.exchangeClientCredentials(qm.clientId, qm.clientSecret ?? '')).access_token;
            await linkMember(engine, 'alice-example', 'qm', 'alice-example@acme.test');
            const auth = await provider.verifyAccessToken(accessToken) as unknown as AuthInfo;
            const proposedOut: ToolResult = await dispatchToolCall(engine, 'memory_propose', {
              idempotency_key: randomUUID(),
              kind: 'link',
              target: ALICE,
              to: ACME,
              link_type: 'works_at',
              valid_from: '2020-05-01',
              context: 'proposed event',
            }, {
              remote: true,
              transport: 'http',
              auth,
              sourceId: 'default',
              takesHoldersAllowList: ['world'],
              actor: { header: 'alice-example@acme.test' },
            });
            expect(proposedOut.isError).not.toBe(true);
            const proposedReqId = (proposedOut.structuredContent as { request_id: string }).request_id;

            // Remove home config before cold worker runs with no worker/DB/env schema_pack -> resolves gbrain-base (works_at: state).
            // Worker MUST refuse unavailable on BOTH the admitted event != state mismatch AND the unrelated add_link
            // (stored link_relationships.semantics='event' disagrees with default gbrain-base fallback).
            rmSync(cfgFile, { force: true });
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const mismatchErr = await prepareManualLinkMutation(
              engine,
              admittedOverrideEvent.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string; message?: string });
            expect(mismatchErr?.code).toBe('unavailable');
            expect(mismatchErr?.message).toContain('disagrees');
            const driftErr = await prepareManualLinkMutation(
              engine,
              admittedUnrelated.row,
              { engine: engine.kind, embedding_disabled: true } as never,
            ).then(() => null, e => e as { code?: string; message?: string });
            expect(driftErr?.code).toBe('unavailable');
            expect(driftErr?.message).toContain('disagrees');
            expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual(['start 2023-06-01']);

            // With worker config naming the override pack, preparation + commit succeed and preserve BOTH event dates.
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            await awaitPageMutation(
              { ...ctx, config: { engine: engine.kind, embedding_disabled: true, schema_pack: overridePack.name } },
              { operation: 'add_link', params: {} },
              admittedOverrideEvent,
            );
            const finalRows = readPageLinksFence((await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!.page).rows
              .filter(r => r.to === BETA && r.type === 'works_at');
            expect(finalRows.map(r => r.validFrom)).toEqual(['2021-03-01', '2023-06-01']);
            const bobWorks = await readRelState(engine, BOB, BETA, 'works_at');
            expect(bobWorks.semantics).toBe('event');
            expect(bobWorks.transitions).toEqual(['start 2021-03-01', 'start 2023-06-01']);

            // Approving the memory_propose on ALICE (which has no prior works_at edge) on a fresh cold worker after
            // home config disappeared MUST still refuse unavailable because qm-memory.ts stamped relation_semantics='event'.
            await disposePersistenceConsumer(engine);
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const approvedDrift = await approveMemoryProposal(
              { ...ctx, config: { engine: engine.kind, embedding_disabled: true } },
              proposedReqId,
              { decidedBy: 'cli:test', waitMs: 30_000 },
            );
            expect(approvedDrift).toMatchObject({ status: 'approved', write_request: { state: 'failed', write_error: 'unavailable' } });
            expect(readPageLinksFence((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page).rows).toEqual([]);

            // Ordinary add_link callers cannot forge relation_semantics='event' when gbrain-base resolves works_at='state'.
            await disposePersistenceConsumer(engine);
            const forgedAttempt = await admitPageMutation(ctx, {
              operation: 'add_link',
              params: { request_id: randomUUID(), slug: ALICE, to: ACME, link_type: 'works_at', link_source: 'manual', valid_from: '2022-01-01', relation_semantics: 'event' },
            });
            expect(forgedAttempt.row.intent?.relation_semantics).toBe('state');

            // Extract sweep (sweepStaleRelationships) on a cold host with home override missing MUST preserve stored
            // link_relationships.semantics='event' even after an unrelated prose edit advances origin.updated_at, so a
            // newly admitted 2020 works_at event on the cold host still refuses unavailable instead of collapsing 2023.
            writeFileSync(cfgFile, JSON.stringify({ engine: engine.kind, schema_pack: overridePack.name }));
            _resetPackCacheForTests();
            const bobCurrent = (await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!;
            await putManaged(ctx, BOB, bobCurrent.page.compiled_truth.replace('Built-in override pack page.', 'Updated prose after override pack.'));
            // Ensure origin.updated_at > lr.refreshed_at deterministically so staleRelationshipKeys selects BOB->BETA works_at.
            await engine.executeRaw(
              `UPDATE link_relationships SET refreshed_at = refreshed_at - interval '5 minutes'
                WHERE from_page_id=(SELECT id FROM pages WHERE source_id='default' AND slug=$1) AND link_type='works_at'`,
              [BOB],
            );
            // Bind an unrelated source to gbrain-base (mixed-source brain): default source still fell back when
            // home config disappears, so sweepStaleRelationships and engine.addLink MUST preserve BOB's event semantics.
            await engine.setConfig('schema_pack.source.other', 'gbrain-base');
            await disposePersistenceConsumer(engine);
            rmSync(cfgFile, { force: true });
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            await sweepStaleRelationships(engine);
            expect((await readRelState(engine, BOB, BETA, 'works_at')).semantics).toBe('event');
            // Intervening scoped resolution for an unrelated bound source ('other') MUST NOT clear the brain-wide
            // fallback flag for unscoped default-source refreshes (engine.addLink / addLinksBatch).
            const otherReq = await requireRelationSemantics(engine, { sourceId: 'other' });
            expect(otherReq.sourceFallback).toBe(false);
            expect(isPackSemanticsFallback()).toBe(true);
            await engine.addLink(BOB, BETA, 'derived mention', 'works_at', 'markdown');
            expect((await readRelState(engine, BOB, BETA, 'works_at')).semantics).toBe('event');
            await engine.addLinksBatch([{ from_slug: BOB, to_slug: BETA, link_type: 'works_at', context: 'batch mention', link_source: 'ner' }]);
            expect((await readRelState(engine, BOB, BETA, 'works_at')).semantics).toBe('event');
            await expect(op(
              { ...ctx, config: { engine: engine.kind, embedding_disabled: true } },
              'add_link',
              { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', context: 'event 2020' },
            )).rejects.toMatchObject({ code: 'unavailable' });
            expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual(['start 2021-03-01', 'start 2023-06-01']);

          });
        }, { open, setup: gitSetup });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 180_000);

    test('bound source (schema_pack.source.default=gbrain-base) inheriting home-only event override fails closed and preserves event semantics when home config disappears', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-pack-bound-source-13059-'));
      const overridePack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'org-bound-source-event-13059',
        version: '1.0.0',
        extends: 'gbrain-base',
        page_types: [],
        frontmatter_links: [],
        link_types: [{ name: 'works_at', temporal: 'event' }],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(overridePack));
      __setPackLocatorForTests(name => name === overridePack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      try {
        await managedBrain(async ({ engine, ctx }) => {
          const cfgFile = join(process.env.GBRAIN_HOME!, '.gbrain', 'config.json');
          mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });
          await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
            writeFileSync(cfgFile, JSON.stringify({ engine: engine.kind, schema_pack: overridePack.name }));
            _resetPackCacheForTests();
            await seedManaged(ctx);
            // Explicitly bind the default source to gbrain-base BEFORE writing Bob's works_at event.
            // Because temporal semantics are brain-wide, the home-only brain pack makes works_at an event for default too.
            await engine.setConfig('schema_pack.source.default', 'gbrain-base');
            await putManaged(ctx, BOB, '# Bob Example\n\nBound-source override pack page.\n');
            await op(ctx, 'add_link', { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2023-06-01', context: 'event 2023' });
            await op(ctx, 'add_link', { from: ALICE, to: BETA, link_type: 'works_at', valid_from: '2023-06-01', context: 'alice event 2023' });
            expect((await readRelState(engine, BOB, BETA, 'works_at')).semantics).toBe('event');
            expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual(['start 2023-06-01']);
            expect((await readRelState(engine, ALICE, BETA, 'works_at')).semantics).toBe('event');

            // Home config disappears on a cold host; schema_pack.source.default='gbrain-base' remains bound so
            // sourceFallback is false, while brainFallback is true.
            await disposePersistenceConsumer(engine);
            rmSync(cfgFile, { force: true });
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const coldCtx = { ...ctx, config: { engine: engine.kind, embedding_disabled: true } };
            const defaultReq = await requireRelationSemantics(engine, { sourceId: 'default' });
            expect(defaultReq.sourceFallback).toBe(false);
            expect(defaultReq.brainFallback).toBe(true);

            // Canonical put_page on the bound source modifying a dated fence row MUST preserve stored event semantics instead of flipping to state.
            const aliceNow = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
            await putManaged(coldCtx, ALICE, aliceNow.page.compiled_truth.replace('2023-06-01', '2023-06-02'));
            expect((await readRelState(engine, ALICE, BETA, 'works_at')).semantics).toBe('event');

            // Fresh add_link on the bound source MUST fail closed (unavailable) and preserve the 2023 row and note.
            await expect(op(
              coldCtx,
              'add_link',
              { from: BOB, to: BETA, link_type: 'works_at', valid_from: '2020-01-01', context: 'event 2020' },
            )).rejects.toMatchObject({ code: 'unavailable' });
            const bobAfter = (await engine.readPageSnapshot(BOB, { sourceId: 'default' }))!;
            const parsed = parseLinksFence(bobAfter.page.compiled_truth);
            expect(parsed.state).toBe('parsed');
            if (parsed.state === 'parsed') {
              expect(parsed.rows.map(r => [r.to, r.type, r.validFrom, r.validUntil, r.context])).toEqual([
                [BETA, 'works_at', '2023-06-01', undefined, 'event 2023'],
              ]);
            }
            expect((await readRelState(engine, BOB, BETA, 'works_at')).semantics).toBe('event');
            expect((await readRelState(engine, BOB, BETA, 'works_at')).transitions).toEqual(['start 2023-06-01']);
          });
        }, { open, setup: gitSetup });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 180_000);

    test('dropped-fence remote remove_link does not leak an unrelated hidden target verb when home override pack is absent', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-pack-rm-meta-13059-'));
      const overridePack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'org-rm-meta-event-13059',
        version: '1.0.0',
        extends: 'gbrain-base',
        page_types: [],
        frontmatter_links: [],
        link_types: [
          { name: 'works_at', temporal: 'event' },
          { name: 'secret_relation', temporal: 'event' },
        ],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(overridePack));
      __setPackLocatorForTests(name => name === overridePack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      try {
        await managedBrain(async ({ engine, ctx }) => {
          const cfgFile = join(process.env.GBRAIN_HOME!, '.gbrain', 'config.json');
          mkdirSync(join(process.env.GBRAIN_HOME!, '.gbrain'), { recursive: true });
          await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
            writeFileSync(cfgFile, JSON.stringify({ engine: engine.kind, schema_pack: overridePack.name }));
            _resetPackCacheForTests();
            await seedManaged(ctx);
            const hiddenSlug = 'companies/hidden-override-example';
            await putManaged(ctx, hiddenSlug, '---\ntype: company\ntitle: Hidden Override\nvisibility: private\n---\n\n# Hidden Override\n\nPrivate.\n');
            await putManaged(ctx, ALICE, [
              PERSON_MD('Alice Example', 'Readable origin with hidden drifted edge and readable edge.'),
              '## Links',
              '',
              '<!--- gbrain:links:begin -->',
              '| to | type | source | valid_from | valid_until | context |',
              '|---|---|---|---|---|---|',
              `| ${hiddenSlug} | secret_relation | manual | 2023-01-01 |  | secret event |`,
              `| ${hiddenSlug} | works_at | manual | 2023-01-01 |  | secret override |`,
              `| ${ACME} | advises | manual |  |  | public edge |`,
              '<!--- gbrain:links:end -->',
              '',
            ].join('\n'));
            await putManaged(ctx, ALICE, PERSON_MD('Alice Example', 'Dropped fence keeping hidden drifted edges.'));
            await disposePersistenceConsumer(engine);
            rmSync(cfgFile, { force: true });
            setPackRelationSemantics(new Map());
            _resetPackCacheForTests();
            const remoteClient = `remote-rm-${randomUUID().slice(0, 8)}`;
            await engine.executeRaw(
              `INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,scope,source_id) VALUES($1,'fixture-hash','example-client','read write','default')`,
              [remoteClient],
            );
            const remoteRemoveCtx = {
              ...ctx,
              config: { engine: engine.kind, embedding_disabled: true },
              remote: true,
              transport: 'http',
              auth: { token: 'fixture', clientId: remoteClient, principal: { kind: 'oauth_client', id: remoteClient }, scopes: ['read', 'write'], sourceId: 'default' },
            } as OperationContext;
            const rmOut = await op(remoteRemoveCtx, 'remove_link', { from: ALICE, to: ACME, link_type: 'advises' });
            expect(rmOut.removed).toBe(1);

            // A remote writer adding a malformed or unbalanced links fence to the page MUST receive the normal
            // invalid_params malformed-fence refusal and MUST NOT learn hidden verbs (secret_relation / works_at).
            for (const malformedBlock of [
              '<!--- gbrain:links:begin -->\n| to | colour |\n|---|---|\n<!--- gbrain:links:end -->',
              '<!--- gbrain:links:begin -->',
            ]) {
              const curAlice = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
              await op(remoteRemoveCtx, 'put_page', {
                slug: ALICE,
                content: `${PERSON_MD('Alice Example', 'Remote malformed probe.')}\n\n${malformedBlock}\n`,
                expected_revision: curAlice.revision,
              });
              for (const runAttempt of [
                () => op(remoteRemoveCtx, 'remove_link', { from: ALICE, to: ACME, link_type: 'advises' }),
                () => op(remoteRemoveCtx, 'add_link', { from: ALICE, to: ACME, link_type: 'advises', context: 'probe' }),
              ]) {
                const err = await runAttempt().then(() => null, e => e as { code?: string; message?: string });
                expect(err?.code).toBe('invalid_params');
                expect(err?.message ?? '').not.toContain('secret_relation');
                expect(err?.message ?? '').not.toContain('works_at');
              }
            }
          });
        }, { open, setup: gitSetup });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 180_000);

    test('memory_propose link approvals preserve multi-period history, rejoin, earliest start, and pack-declared semantics', async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'gbrain-propose-pack-13059-'));
      const customPack = {
        api_version: 'gbrain-schema-pack-v1',
        name: 'org-propose-13059',
        version: '1.0.0',
        extends: null,
        page_types: [],
        frontmatter_links: [],
        link_types: [
          { name: 'works_at', temporal: 'state' },
          { name: 'invested_in', temporal: 'event' },
          { name: 'promoted', temporal: 'event' },
        ],
      };
      writeFileSync(join(packDir, 'pack.json'), JSON.stringify(customPack));
      __setPackLocatorForTests(name => name === customPack.name ? join(packDir, 'pack.json') : bundledPackPath(name));
      _resetPackCacheForTests();
      try {
        await managedBrain(async ({ engine, ctx }) => {
          __resetPrivateVisibilityCacheForTests();
          await engine.setConfig('schema_pack', customPack.name);
          await seedManaged(ctx);
          await addMember(engine, 'alice-example');
          const provider = new GBrainOAuthProvider({
            sql: sqlQueryForEngine(engine),
            transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
          });
          const qm = await provider.registerClientManual(`qm-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
          await bindCredential(engine, { kind: 'client', id: qm.clientId }, { attestActor: 'qm', attestOps: ATTEST_OPS });
          const accessToken = (await provider.exchangeClientCredentials(qm.clientId, qm.clientSecret ?? '')).access_token;
          await linkMember(engine, 'alice-example', 'qm', 'alice-example@acme.test');

          const proposeAndApprove = async (params: Record<string, unknown>, resetPackBeforeApprove = false) => {
            const auth = await provider.verifyAccessToken(accessToken) as unknown as AuthInfo;
            const out: ToolResult = await dispatchToolCall(engine, 'memory_propose', {
              idempotency_key: randomUUID(),
              kind: 'link',
              target: ALICE,
              ...params,
            }, {
              remote: true,
              transport: 'http',
              auth,
              sourceId: 'default',
              takesHoldersAllowList: ['world'],
              actor: { header: 'alice-example@acme.test' },
            });
            expect(out.isError).not.toBe(true);
            const requestId = (out.structuredContent as { request_id: string }).request_id;
            if (resetPackBeforeApprove) {
              await disposePersistenceConsumer(engine);
              setPackRelationSemantics(new Map());
            }
            const approved = await approveMemoryProposal(ctx, requestId, { decidedBy: 'cli:test', waitMs: 30_000 });
            expect(approved).toMatchObject({ status: 'approved', write_request: { state: 'committed' } });
          };

          // 1. Two works_at stints + rejoin through memory_propose (all share link_source = 'qm-proposal').
          await proposeAndApprove({ to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2022-06-30', context: 'first stint' });
          await proposeAndApprove({ to: ACME, link_type: 'works_at', valid_from: '2024-01-01', context: 'rejoined' });
          await proposeAndApprove({ to: ACME, link_type: 'works_at', valid_from: '2025-01-01', context: 'promoted' });

          const worksState = await readRelState(engine, ALICE, ACME, 'works_at');
          expect(worksState.stints).toEqual([
            { from: '2020-01-01', until: '2022-06-30' },
            { from: '2024-01-01', until: null },
          ]);
          expect(worksState.statusNow).toBe('live');

          // 2. Two invested_in rounds through memory_propose.
          await proposeAndApprove({ to: BETA, link_type: 'invested_in', valid_from: '2021-03-01', context: 'Seed' });
          await proposeAndApprove({ to: BETA, link_type: 'invested_in', valid_from: '2023-06-01', context: 'Series A' });
          const invState = await readRelState(engine, ALICE, BETA, 'invested_in');
          expect(invState.firstStart).toBe('2021-03-01');
          expect(invState.lastStart).toBe('2023-06-01');
          expect(invState.stints).toEqual([{ from: '2021-03-01', until: null }]);

          // 3. Pack-declared event (promoted) approved in an unprimed owner/worker process.
          await proposeAndApprove({ to: BOB, link_type: 'promoted', valid_from: '2021-05-01', context: 'L5' }, true);
          await proposeAndApprove({ to: BOB, link_type: 'promoted', valid_from: '2023-08-01', context: 'L6' }, true);
          const promState = await readRelState(engine, ALICE, BOB, 'promoted');
          expect(promState.semantics).toBe('event');
          expect(promState.firstStart).toBe('2021-05-01');
          expect(promState.lastStart).toBe('2023-08-01');

          // 4. Direct remote=true MCP add_link (OAuth write client) preserves multi-period stints, rejoins,
          //    and refuses ambiguous multi-period overlap cleanly without corrupting stored rows.
          const writer = await provider.registerClientManual(`writer-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
          const writerToken = (await provider.exchangeClientCredentials(writer.clientId, writer.clientSecret ?? '')).access_token;
          const remoteAdd = async (params: Record<string, unknown>) => {
            const auth = await provider.verifyAccessToken(writerToken) as unknown as AuthInfo;
            return dispatchToolCall(engine, 'add_link', params, {
              remote: true,
              transport: 'http',
              auth,
              sourceId: 'default',
            });
          };
          expect((await remoteAdd({ from: BOB, to: ACME, link_type: 'works_at', valid_from: '2019-01-01', valid_until: '2021-06-30', context: 'stint 1' })).isError).not.toBe(true);
          expect((await remoteAdd({ from: BOB, to: ACME, link_type: 'works_at', valid_from: '2023-01-01', context: 'rejoined' })).isError).not.toBe(true);
          expect((await remoteAdd({ from: BOB, to: ACME, link_type: 'works_at', valid_from: '2024-01-01', context: 'still here' })).isError).not.toBe(true);
          const overlapRemote = await remoteAdd({ from: BOB, to: ACME, link_type: 'works_at', valid_from: '2020-01-01', valid_until: '2024-06-01' });
          expect(overlapRemote.isError).toBe(true);
          const bobAcme = await readRelState(engine, BOB, ACME, 'works_at');
          expect(bobAcme.stints).toEqual([
            { from: '2019-01-01', until: '2021-06-30' },
            { from: '2023-01-01', until: null },
          ]);
        }, { open });
      } finally {
        setPackRelationSemantics(new Map());
        _resetPackLocatorForTests();
        _resetPackCacheForTests();
        rmSync(packDir, { recursive: true, force: true });
      }
    }, 180_000);
  });
}
