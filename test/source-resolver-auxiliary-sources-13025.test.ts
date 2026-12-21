/**
 * #13025 — auxiliary / non-knowledge sources (personal_skills, shared_skills,
 * storage_manifest, API connectors, guest sources, and qm_scope sources) must
 * never participate in pickSoleNonDefaultSource or false-trigger --source-guard
 * on seed_default, while code-strategy repos and read-only mirrors remain
 * eligible for sole_non_default and GST-7048 ambient duplicate-checkout guards.
 *
 * 1. Protects:
 *    - Fresh default brain + personal-skills / shared-skills (and every other
 *      auxiliary kind/role): bare CLI put/sync/dream AND unqualified local stdio
 *      MCP (put_page, remember, add_timeline_entry) stay routed to 'default'
 *      across live, request-snapshot, and legacy fallback branches; --source-guard
 *      keeps seed_default unblocked while keeping local_path fail-closed.
 *    - Single-knowledge-source brain ('notes') + personal-skills / shared-skills
 *      (and other auxiliary sources): bare CLI put, bare sync, bare dream --phase sync,
 *      and unqualified local stdio MCP writes stay routed to 'notes' (sole_non_default)
 *      across live, request-snapshot, and legacy branches.
 *    - Explicit targeting (--source personal-skills / shared-skills, GBRAIN_SOURCE,
 *      local_path) and genuine multi-knowledge-source ambiguity ('notes' + 'wiki')
 *      remain unchanged.
 *    - Single-code-repo (strategy: 'code') and single-mirror (mirror_read_only)
 *      brains still auto-route via sole_non_default (including resolveScopedSourceOrThrow).
 *    - noteSuppressedSourceFlip shares the auxiliary-source exclusion, GST-7048
 *      ambient_cwd detectNonCanonicalDuplicateCheckout stays strict for skills
 *      checkouts while still exempting code/mirror/storage, and remote=true
 *      confinement holds.
 * 2. Fails when: pickSoleNonDefaultSource (any branch), sourceGuardBlocksWrite
 *    on seed_default (including legacy pre-archived schema), or
 *    noteSuppressedSourceFlip treats auxiliary/non-knowledge sources as knowledge
 *    sources, or when strategy='code' / mirror_read_only regresses sole_non_default.
 * 3. Backends: PGLite and PostgreSQL 16 (via testBackends() + postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { CONNECTOR_SOURCE_KINDS } from '../src/core/persistence/connector-kinds.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { noteSuppressedSourceFlip } from '../src/core/persistence/unsourced-put-fork.ts';
import {
  __resetSourceGuardQueryShape,
  detectNonCanonicalDuplicateCheckout,
  localFederatedSourceIds,
  resolveImplicitDefaultSourceId,
  resolveSourceId,
  resolveSourceWithTier,
  sourceGuardBlocksWrite,
} from '../src/core/source-resolver.ts';
import { resolveScopedSourceOrThrow } from '../src/core/sources-ops.ts';
import { enablePersonalSource } from '../src/commands/skill-follow.ts';
import { provisionSkillSource } from '../src/commands/skill-brain-bridge.ts';
import { runSync } from '../src/commands/sync.ts';
import { runDream } from '../src/commands/dream.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resolveMcpStdioSourceScope } from '../src/mcp/server.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const put_page = operations.find(o => o.name === 'put_page')!;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function initGitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { env: GIT_ENV });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  execFileSync('git', ['-C', dir, 'add', '-A'], { env: GIT_ENV });
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'initial'], { env: GIT_ENV });
}

function commitGitFile(dir: string, rel: string, body: string, msg: string): void {
  const full = join(dir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body, 'utf8');
  execFileSync('git', ['-C', dir, 'add', rel], { env: GIT_ENV });
  execFileSync('git', ['-C', dir, 'commit', '-qm', msg], { env: GIT_ENV });
}

function makeLegacyRoutingProxy(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (key === 'listSourceRoutingRows') {
        return async () => {
          throw new Error('column "archived" does not exist');
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

for (const kind of testBackends()) {
  describe(`#13025 auxiliary non-knowledge source routing isolation (${kind})`, () => {
    let root: string;
    let home: string;
    let neutralCwd: string;
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let closeCaseEngine: (() => Promise<void>) | undefined;
    let engine: BrainEngine;

    beforeAll(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-aux-route-${kind}-`)));
      if (kind === 'postgres') {
        pgTemplate = await persistencePostgresTemplate(process.env.DATABASE_URL!);
      }
    }, 120_000);

    afterAll(async () => {
      if (pgTemplate) await pgTemplate.dispose();
      rmSync(root, { recursive: true, force: true });
    }, 120_000);

    beforeEach(async () => {
      __resetSourceGuardQueryShape();
      const caseDir = join(root, `case-${randomUUID().slice(0, 8)}`);
      home = join(caseDir, 'home');
      neutralCwd = join(caseDir, 'outside');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });
      if (kind === 'pglite') {
        const isolated = await isolatedSharedSkillsEngine();
        engine = isolated.engine;
        closeCaseEngine = isolated.close;
      } else {
        const cloned = await pgTemplate!.clone();
        engine = cloned.engine;
        closeCaseEngine = cloned.close;
      }
      await engine.setConfig('embedding_disabled', 'true');
    }, 120_000);

    afterEach(async () => {
      if (engine) {
        await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined }, async () => {
          await disposePersistenceConsumer(engine);
          await closeCaseEngine?.();
        });
      }
      closeCaseEngine = undefined;
    }, 60_000);

    async function runBare<T>(fn: () => Promise<T>): Promise<T> {
      return withEnv(
        {
          GBRAIN_HOME: home,
          GBRAIN_SOURCE: undefined,
          GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE: '1',
          DATABASE_URL: undefined,
        },
        fn,
      );
    }

    async function bareCliCtx(overrides: Partial<OperationContext> = {}): Promise<OperationContext> {
      const resolved = await resolveSourceWithTier(engine, null, neutralCwd);
      const localFederated = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier);
      return {
        engine,
        config: { engine: kind, embedding_disabled: true },
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: false,
        sourceId: resolved.source_id,
        localSourceImplicit: resolved.tier !== 'flag' && resolved.tier !== 'env' && resolved.tier !== 'dotfile',
        localSourceFromCheckout: resolved.tier === 'local_path',
        ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
        ...overrides,
      } as OperationContext;
    }

    async function assertAllThreeBranches(expected: { source_id: string; tier: 'sole_non_default' | 'seed_default' }) {
      // 1. Live branch
      expect(await resolveSourceWithTier(engine, null, neutralCwd)).toMatchObject(expected);
      expect(await resolveSourceId(engine, null, neutralCwd)).toBe(expected.source_id);
      expect(await resolveImplicitDefaultSourceId(engine)).toBe(
        expected.tier === 'sole_non_default' ? expected.source_id : null,
      );
      // 2. Request-snapshot branch
      const snap = await withRequestConfigSnapshot(engine, () => resolveSourceWithTier(engine, null, neutralCwd));
      expect(snap).toMatchObject(expected);
      // 3. Legacy fallback branch (pre-archived / failed listSourceRoutingRows)
      const legacy = makeLegacyRoutingProxy(engine);
      expect(await resolveSourceWithTier(legacy, null, neutralCwd)).toMatchObject(expected);
      expect(await resolveSourceId(legacy, null, neutralCwd)).toBe(expected.source_id);
    }

    test('fresh brain + personal-source --enable keeps bare CLI and unqualified local stdio MCP writes in default', async () => {
      await runBare(async () => {
        await assertAllThreeBranches({ source_id: 'default', tier: 'seed_default' });

        await enablePersonalSource({
          engine,
          yes: true,
          env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined },
        });
        const [skillsRow] = await engine.executeRaw<{ local_path: string | null; config: unknown }>(
          "SELECT local_path, config FROM sources WHERE id = 'personal-skills'",
        );
        expect(skillsRow?.local_path).toBeTruthy();

        // All 3 pickSoleNonDefaultSource branches stay on 'default' (seed_default).
        await assertAllThreeBranches({ source_id: 'default', tier: 'seed_default' });

        // Unqualified local stdio MCP scope stays on 'default' and --source-guard stays unblocked on seed_default.
        const scope = await resolveMcpStdioSourceScope(engine, neutralCwd);
        expect(scope.sourceId).toBe('default');
        expect(scope.tier).toBe('seed_default');
        expect(await sourceGuardBlocksWrite(engine, scope.tier)).toBe(false);

        // Explicit targeting of personal-skills still resolves cleanly across flag, env, and local_path.
        expect(await resolveSourceWithTier(engine, 'personal-skills', neutralCwd)).toMatchObject({
          source_id: 'personal-skills',
          tier: 'flag',
        });
        await withEnv({ GBRAIN_SOURCE: 'personal-skills' }, async () => {
          expect(await resolveSourceWithTier(engine, null, neutralCwd)).toMatchObject({
            source_id: 'personal-skills',
            tier: 'env',
          });
        });
        expect(await resolveSourceWithTier(engine, null, skillsRow!.local_path!)).toMatchObject({
          source_id: 'personal-skills',
          tier: 'local_path',
        });
        // Under --source-guard, landing via local_path (e.g. cwd inside personal-skills) still fails closed.
        expect(await sourceGuardBlocksWrite(engine, 'local_path')).toBe(true);

        // Bare local CLI put_page writes to 'default', never 'personal-skills'.
        const cliPut = await put_page.handler(await bareCliCtx(), {
          slug: 'notes/cli-fresh-example',
          content: '---\ntype: note\ntitle: CLI Fresh\n---\nSaved on fresh brain.\n',
        }) as Record<string, unknown>;
        expect(cliPut.source_id).toBe('default');

        // Unqualified local stdio MCP put_page, remember, and add_timeline_entry all write to 'default'.
        const mcpPut = await dispatchToolCall(
          engine,
          'put_page',
          {
            slug: 'people/alice-example',
            content: '---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\n\nWorks at acme-example.\n',
            request_id: randomUUID(),
          },
          { remote: true, transport: 'stdio', sourceId: scope.sourceId, sourceGuardTier: scope.tier },
        );
        expect(mcpPut.isError, mcpPut.content.map(c => c.text).join('\n')).not.toBe(true);
        expect(JSON.parse(mcpPut.content[0]!.text).source_id).toBe('default');

        const mcpRemember = await dispatchToolCall(
          engine,
          'remember',
          {
            fact: 'Alice Example prefers filter coffee.',
            entity: 'people/alice-example',
            provenance: 'user said during test',
            request_id: randomUUID(),
          },
          { remote: true, transport: 'stdio', sourceId: scope.sourceId, sourceGuardTier: scope.tier },
        );
        expect(mcpRemember.isError, mcpRemember.content.map(c => c.text).join('\n')).not.toBe(true);

        const mcpTimeline = await dispatchToolCall(
          engine,
          'add_timeline_entry',
          {
            slug: 'people/alice-example',
            date: '2026-12-21',
            summary: 'Met at acme-example kickoff',
            request_id: randomUUID(),
          },
          { remote: true, transport: 'stdio', sourceId: scope.sourceId, sourceGuardTier: scope.tier },
        );
        expect(mcpTimeline.isError, mcpTimeline.content.map(c => c.text).join('\n')).not.toBe(true);

        // Confirm zero pages or facts leaked into personal-skills.
        const [skillsPages] = await engine.executeRaw<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM pages WHERE source_id = 'personal-skills'",
        );
        const [defaultPages] = await engine.executeRaw<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM pages WHERE source_id = 'default' AND deleted_at IS NULL",
        );
        const [skillsFacts] = await engine.executeRaw<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM facts WHERE source_id = 'personal-skills'",
        );
        const [defaultFacts] = await engine.executeRaw<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM facts WHERE source_id = 'default'",
        );
        expect(Number(skillsPages?.n ?? 0)).toBe(0);
        expect(Number(defaultPages?.n ?? 0)).toBeGreaterThanOrEqual(2);
        expect(Number(skillsFacts?.n ?? 0)).toBe(0);
        expect(Number(defaultFacts?.n ?? 0)).toBeGreaterThanOrEqual(1);
      });
    }, 180_000);

    test('single knowledge source (notes) + personal-skills & shared-skills keeps bare put, sync, dream, and stdio MCP on notes', async () => {
      await runBare(async () => {
        const notesDir = join(home, 'notes-repo');
        const sharedSkillsDir = join(home, 'shared-skills-repo');
        mkdirSync(sharedSkillsDir, { recursive: true });
        initGitRepo(notesDir, {
          'topics/seed-example.md': '---\ntype: concept\ntitle: Seed Example\n---\n# Seed Example\n\nInitial body.\n',
        });
        await engine.executeRaw(
          "INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'Notes', $1, '{}'::jsonb)",
          [notesDir],
        );

        await assertAllThreeBranches({ source_id: 'notes', tier: 'sole_non_default' });

        // Claim canonical owner for notes (just like `gbrain sources add` on a managed brain),
        // then enable personal-skills AND add a shared-skills source alongside it.
        await claimWorktree(engine, 'notes', notesDir);
        await enablePersonalSource({
          engine,
          yes: true,
          env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined },
        });
        await provisionSkillSource(engine, await bareCliCtx({ sourceId: 'team-skills' }), {
          sourceId: 'team-skills',
          ownerOnly: false,
          rootPath: sharedSkillsDir,
          env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined },
        });

        // All 3 branches keep routing to 'notes' as sole_non_default.
        await assertAllThreeBranches({ source_id: 'notes', tier: 'sole_non_default' });

        // Explicit --source targeting of both skills sources still works.
        expect(await resolveSourceWithTier(engine, 'personal-skills', neutralCwd)).toMatchObject({
          source_id: 'personal-skills',
          tier: 'flag',
        });
        expect(await resolveSourceWithTier(engine, 'team-skills', neutralCwd)).toMatchObject({
          source_id: 'team-skills',
          tier: 'flag',
        });

        // Unqualified local stdio MCP scope stays on 'notes' (sole_non_default, write-safe).
        const scope = await resolveMcpStdioSourceScope(engine, neutralCwd);
        expect(scope.sourceId).toBe('notes');
        expect(scope.tier).toBe('sole_non_default');
        expect(await sourceGuardBlocksWrite(engine, scope.tier)).toBe(false);

        // Bare CLI put_page lands in 'notes'.
        const cliPut = await put_page.handler(await bareCliCtx(), {
          slug: 'topics/bare-put-example',
          content: '---\ntype: concept\ntitle: Bare Put\n---\nLands in notes.\n',
        }) as Record<string, unknown>;
        expect(cliPut.source_id).toBe('notes');

        // Unqualified local stdio MCP put_page, remember, and add_timeline_entry land in 'notes'.
        const mcpPut = await dispatchToolCall(
          engine,
          'put_page',
          {
            slug: 'people/bob-example',
            content: '---\ntype: person\ntitle: Bob Example\n---\n# Bob Example\n\nNotes colleague.\n',
            request_id: randomUUID(),
          },
          { remote: true, transport: 'stdio', sourceId: scope.sourceId, sourceGuardTier: scope.tier },
        );
        expect(mcpPut.isError, mcpPut.content.map(c => c.text).join('\n')).not.toBe(true);
        expect(JSON.parse(mcpPut.content[0]!.text).source_id).toBe('notes');

        const mcpRemember = await dispatchToolCall(
          engine,
          'remember',
          {
            fact: 'Bob Example leads platform reliability at acme-example.',
            entity: 'people/bob-example',
            provenance: 'user said during test',
            request_id: randomUUID(),
          },
          { remote: true, transport: 'stdio', sourceId: scope.sourceId, sourceGuardTier: scope.tier },
        );
        expect(mcpRemember.isError, mcpRemember.content.map(c => c.text).join('\n')).not.toBe(true);

        const mcpTimeline = await dispatchToolCall(
          engine,
          'add_timeline_entry',
          {
            slug: 'people/bob-example',
            date: '2026-12-21',
            summary: 'Reviewed routing fix',
            request_id: randomUUID(),
          },
          { remote: true, transport: 'stdio', sourceId: scope.sourceId, sourceGuardTier: scope.tier },
        );
        expect(mcpTimeline.isError, mcpTimeline.content.map(c => c.text).join('\n')).not.toBe(true);

        // Bare `gbrain sync` routes to 'notes' without refusing and imports topics/seed-example.md.
        await runSync(engine, ['--full', '--no-pull', '--no-embed', '--no-extract']);
        const syncedSeed = await engine.getPage('topics/seed-example', { sourceId: 'notes' });
        expect(syncedSeed?.compiled_truth).toContain('Initial body.');

        // Commit an edit in notes, then run bare `gbrain dream --phase sync --json`:
        // must sync 'notes' (NOT skip with reason: 'no_brain_dir') and ingest the updated text!
        commitGitFile(
          notesDir,
          'topics/seed-example.md',
          '---\ntype: concept\ntitle: Seed Example\n---\n# Seed Example\n\nUpdated via dream sync.\n',
          'update seed example',
        );
        const origLog = console.log;
        console.log = () => {};
        let dreamReport: Awaited<ReturnType<typeof runDream>>;
        try {
          dreamReport = await runDream(engine, ['--phase', 'sync', '--json']);
        } finally {
          console.log = origLog;
        }
        expect(dreamReport).toBeTruthy();
        const syncPhase = dreamReport!.phases.find(p => p.phase === 'sync');
        expect(syncPhase?.status).toBe('ok');
        expect((syncPhase?.details as { reason?: string } | undefined)?.reason).not.toBe('no_brain_dir');

        const afterDream = await engine.getPage('topics/seed-example', { sourceId: 'notes' });
        expect(afterDream?.compiled_truth).toContain('Updated via dream sync.');

        // Zero stray pages in default, personal-skills, or team-skills.
        const strayRows = await engine.executeRaw<{ source_id: string; slug: string }>(
          "SELECT source_id, slug FROM pages WHERE source_id IN ('default', 'personal-skills', 'team-skills')",
        );
        expect(strayRows).toEqual([]);
      });
    }, 180_000);

    test('each auxiliary non-knowledge source kind/role is individually excluded across all 3 branches, while a 2nd knowledge source still disambiguates', async () => {
      await runBare(async () => {
        const auxConfigs: Array<{ id: string; config: unknown }> = [
          { id: 'aux-storage', config: { role: 'storage_manifest', federated: false } },
          { id: 'aux-personal-skills', config: { kind: 'personal_skills', owner_only: true } },
          { id: 'aux-shared-skills', config: { kind: 'shared_skills', owner_only: false } },
          ...CONNECTOR_SOURCE_KINDS.map((ck, idx) => ({ id: `aux-conn-${idx}`, config: { kind: ck, federated: true } })),
          { id: 'aux-guest-bool', config: { guest: true } },
          { id: 'aux-guest-str', config: { guest: 'true' } },
          { id: 'aux-qm-bool', config: { qm_scope: true, federated: false } },
          { id: 'aux-qm-str', config: { qm_scope: 'true', federated: false } },
          // JSON-string-wrapped config shape (historical double-stringified config).
          { id: 'aux-str-skills', config: JSON.stringify({ kind: 'personal_skills', owner_only: true }) },
        ];

        // 1. Individually: NO single auxiliary source may hijack sole_non_default on a fresh brain.
        for (const item of auxConfigs) {
          await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
          const dir = join(home, 'solo-' + item.id);
          mkdirSync(dir, { recursive: true });
          const rawJson = typeof item.config === 'string' ? JSON.stringify(item.config) : JSON.stringify(item.config);
          await engine.executeRaw(
            'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
            [item.id, dir, rawJson],
          );
          await assertAllThreeBranches({ source_id: 'default', tier: 'seed_default' });
          expect(await sourceGuardBlocksWrite(engine, 'seed_default')).toBe(false);
        }

        // 2. Collectively: all auxiliary sources together still leave a fresh brain on 'default',
        // and adding ONE genuine knowledge source ('notes') routes bare commands to 'notes'.
        await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
        for (const item of auxConfigs) {
          const dir = join(home, 'all-' + item.id);
          mkdirSync(dir, { recursive: true });
          const rawJson = typeof item.config === 'string' ? JSON.stringify(item.config) : JSON.stringify(item.config);
          await engine.executeRaw(
            'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
            [item.id, dir, rawJson],
          );
        }
        await assertAllThreeBranches({ source_id: 'default', tier: 'seed_default' });
        expect(await sourceGuardBlocksWrite(engine, 'seed_default')).toBe(false);

        // Pre-archived legacy fallback path in sourceGuardBlocksWrite also ignores auxiliary sources on seed_default.
        __resetSourceGuardQueryShape();
        const legacyGuardProxy = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop === 'listAllSources') {
              return async () => { throw new Error('column "archived" does not exist'); };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        expect(await sourceGuardBlocksWrite(legacyGuardProxy, 'seed_default')).toBe(false);
        __resetSourceGuardQueryShape();

        // Non-auxiliary single sources (strategy:'code', mirror_read_only, explicit falsy flags) MUST still auto-route via sole_non_default.
        for (const eligible of [
          { id: 'sole-code-repo', config: { strategy: 'code' } },
          { id: 'sole-mirror-repo', config: { mirror_read_only: true } },
          { id: 'sole-falsy-flags', config: { guest: false, qm_scope: 'false' } },
        ]) {
          await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
          const dir = join(home, eligible.id);
          mkdirSync(dir, { recursive: true });
          await engine.executeRaw(
            'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
            [eligible.id, dir, JSON.stringify(eligible.config)],
          );
          await assertAllThreeBranches({ source_id: eligible.id, tier: 'sole_non_default' });
          if (eligible.id === 'sole-code-repo') {
            expect(await resolveScopedSourceOrThrow(engine, neutralCwd)).toMatchObject({
              source_id: 'sole-code-repo',
              tier: 'sole_non_default',
            });
          }
        }

        // Re-seed all auxiliary sources before adding 'notes' + 'wiki'.
        await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
        for (const item of auxConfigs) {
          const dir = join(home, 'all-' + item.id);
          const rawJson = typeof item.config === 'string' ? JSON.stringify(item.config) : JSON.stringify(item.config);
          await engine.executeRaw(
            'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
            [item.id, dir, rawJson],
          );
        }

        const notesDir = join(home, 'notes');
        mkdirSync(notesDir, { recursive: true });
        await engine.executeRaw(
          "INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'Notes', $1, '{}'::jsonb)",
          [notesDir],
        );
        await assertAllThreeBranches({ source_id: 'notes', tier: 'sole_non_default' });

        // 3. Adding a SECOND genuine knowledge source ('wiki') drops sole_non_default and triggers --source-guard.
        const wikiDir = join(home, 'wiki');
        mkdirSync(wikiDir, { recursive: true });
        await engine.executeRaw(
          "INSERT INTO sources (id, name, local_path, config) VALUES ('wiki', 'Wiki', $1, '{}'::jsonb)",
          [wikiDir],
        );
        await assertAllThreeBranches({ source_id: 'default', tier: 'seed_default' });
        expect(await sourceGuardBlocksWrite(engine, 'seed_default')).toBe(true);
      });
    }, 120_000);

    test('noteSuppressedSourceFlip, ambient duplicate-checkout guard, and remote=true confinement respect auxiliary sources', async () => {
      await runBare(async () => {
        // 1. noteSuppressedSourceFlip: federated personal-skills alone stays silent; federated notes + personal-skills notifies for notes.
        const skillsDir = join(home, 'skills-flip');
        const notesDir = join(home, 'notes-flip');
        mkdirSync(skillsDir, { recursive: true });
        mkdirSync(notesDir, { recursive: true });
        await engine.executeRaw(
          "INSERT INTO sources (id, name, local_path, config) VALUES ('personal-skills', 'Personal skills', $1, $2::text::jsonb)",
          [skillsDir, JSON.stringify({ kind: 'personal_skills', owner_only: true, federated: true })],
        );

        const origErr = console.error;
        const lines: string[] = [];
        console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
        try {
          await withEnv({ GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE: undefined }, async () => {
            await noteSuppressedSourceFlip(
              { engine, remote: false, localSourceImplicit: true, localSourceFromCheckout: false } as OperationContext,
              'default',
              { slug: 'notes/a' },
            );
            expect(lines).toEqual([]);

            await engine.executeRaw(
              "INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'Notes', $1, '{\"federated\": true}'::jsonb)",
              [notesDir],
            );
            await noteSuppressedSourceFlip(
              { engine, remote: false, localSourceImplicit: true, localSourceFromCheckout: false } as OperationContext,
              'default',
              { slug: 'notes/b' },
            );
            expect(lines.length).toBe(1);
            expect(lines[0]).toContain("'notes'");
          });
        } finally {
          console.error = origErr;
        }

        // 2. detectNonCanonicalDuplicateCheckout (GST-7048): ambient_cwd stays strict for sparse duplicate checkouts of personal-skills,
        // while keeping code-strategy / mirror_read_only / storage_manifest exempt in ambient_cwd mode.
        const bare = join(home, 'skills-remote.git');
        const canonicalSkills = join(home, 'skills-canonical');
        const duplicateSkills = join(home, 'skills-duplicate-sparse');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env: GIT_ENV });
        execFileSync('git', ['clone', '-q', bare, canonicalSkills], { env: GIT_ENV });
        execFileSync('git', ['-C', canonicalSkills, 'checkout', '-q', '-b', 'main'], { env: GIT_ENV });
        mkdirSync(join(canonicalSkills, 'skills', 'demo'), { recursive: true });
        writeFileSync(join(canonicalSkills, 'skills', 'demo', 'SKILL.md'), '# Demo\n', 'utf8');
        execFileSync('git', ['-C', canonicalSkills, 'add', '-A'], { env: GIT_ENV });
        execFileSync('git', ['-C', canonicalSkills, 'commit', '-qm', 'init'], { env: GIT_ENV });
        execFileSync('git', ['-C', canonicalSkills, 'push', '-q', '-u', 'origin', 'main'], { env: GIT_ENV });
        execFileSync('git', ['clone', '-q', '--sparse', bare, duplicateSkills], { env: GIT_ENV });
        execFileSync('git', ['-C', duplicateSkills, 'sparse-checkout', 'set', '--cone', 'skills'], { env: GIT_ENV });

        await engine.executeRaw(
          "UPDATE sources SET local_path = $1 WHERE id = 'personal-skills'",
          [canonicalSkills],
        );
        const ambientSkillsConflict = await detectNonCanonicalDuplicateCheckout(engine, duplicateSkills, { mode: 'ambient_cwd' });
        expect(ambientSkillsConflict?.canonicalSourceId).toBe('personal-skills');
        const explicitConflict = await detectNonCanonicalDuplicateCheckout(engine, duplicateSkills, { mode: 'explicit_checkout' });
        expect(explicitConflict?.canonicalSourceId).toBe('personal-skills');

        await engine.executeRaw(
          "UPDATE sources SET config = $1::text::jsonb WHERE id = 'personal-skills'",
          [JSON.stringify({ strategy: 'code' })],
        );
        expect(await detectNonCanonicalDuplicateCheckout(engine, duplicateSkills, { mode: 'ambient_cwd' })).toBeNull();
        await engine.executeRaw(
          "UPDATE sources SET config = $1::text::jsonb WHERE id = 'personal-skills'",
          [JSON.stringify({ kind: 'personal_skills', owner_only: true, federated: true })],
        );

        // 3. remote=true confinement: a remote OAuth caller granted only 'notes' writes only to 'notes' and is refused targeting 'personal-skills'.
        await engine.setConfig('persistence.unbound_write', 'database_only');
        await engine.executeRaw(
          "INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('remote-notes-client', 'Remote Notes Client', 'read write', 'notes') ON CONFLICT (client_id) DO NOTHING",
        );
        const remoteAuth = {
          token: 'test-token-13025',
          clientId: 'remote-notes-client',
          scopes: ['read', 'write'],
          allowedSources: ['notes'],
          hasSourceGrant: true,
          principal: { kind: 'oauth_client' as const, id: 'remote-notes-client' },
        };
        const remoteOk = await dispatchToolCall(
          engine,
          'put_page',
          {
            slug: 'notes/remote-confined-example',
            content: '---\ntype: note\ntitle: Remote Confined\n---\nRemote note.\n',
            request_id: randomUUID(),
          },
          {
            remote: true,
            transport: 'http',
            sourceId: 'notes',
            auth: remoteAuth,
          },
        );
        expect(remoteOk.isError, remoteOk.content.map(c => c.text).join('\n')).not.toBe(true);
        expect(JSON.parse(remoteOk.content[0]!.text).source_id).toBe('notes');

        const remoteDenied = await dispatchToolCall(
          engine,
          'put_page',
          {
            slug: 'notes/remote-denied-example',
            source_id: 'personal-skills',
            content: '---\ntype: note\ntitle: Denied\n---\nDenied.\n',
            request_id: randomUUID(),
          },
          {
            remote: true,
            transport: 'http',
            sourceId: 'notes',
            auth: remoteAuth,
          },
        );
        expect(remoteDenied.isError).toBe(true);
      });
    }, 120_000);
  });
}
