import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runCompileContext } from '../src/commands/compile-context.ts';
import { BrainRegistry } from '../src/core/brain-registry.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { compiledCoreRevision } from '../src/core/context/compiled-core.ts';
import { IPC_UNAVAILABLE, resolveViaIpc } from '../src/core/context/resolve-ipc.ts';
import { loadCoreBlock } from '../src/core/core-memory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectEngineForServe } from '../src/core/engine-connect.ts';
import { withEngineScope, withLocalScope } from '../src/core/engine-scope.ts';
import { getBrainHotMemoryMeta } from '../src/core/facts/meta-hook.ts';
import { noteSchemaVersion, schemaVersionSeen } from '../src/core/migrate-pending.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { bindResolveIpcForServe, turnContextWithBrief } from '../src/mcp/resolve-ipc-binding.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

async function seedOwnerOnlyFixtures(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter) VALUES
    ('default', 'companies/harbor-example', 'Harbor Example', 'company', 'Ordinary project notes.', '{}'),
    ('default', 'companies/summit-example', 'Summit Example', 'company', 'Private project notes.', '{"visibility":"private"}')`);
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault', 'vault', '{"owner_only":true}')`);
  await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth) VALUES
    ('vault', 'notes/input', 'Input', 'note', 'Synthetic source note.'),
    ('default', 'companies/orchard-example', 'Orchard Example', 'company', 'Derived project notes.')`);
  await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
    SELECT 'pages', d.id, 'pages', i.id, d.source_id FROM pages d CROSS JOIN pages i
    WHERE d.slug = 'companies/orchard-example' AND i.slug = 'notes/input'`);
}

async function compileSource(engine: BrainEngine, sourceId: string, extraArgs: string[] = []) {
  let output = '';
  const stdout = spyOn(process.stdout, 'write').mockImplementation((chunk) => { output += chunk; return true; });
  try {
    const args = ['--target', 'claude-code', '--source', sourceId, '--stdout', '--json', ...extraArgs];
    expect(await withLocalScope(() => runCompileContext(engine, args))).toBe(0);
  } finally {
    stdout.mockRestore();
  }
  return JSON.parse(output) as { entries_used: number; text: string };
}

const turnForSource = (engine: BrainEngine, sourceId: string, title: string) =>
  withLocalScope(() => turnContextWithBrief(engine, sourceId, {
    protocol: 2, kind: 'turn_context', secret: 'fixture',
    window: [{ role: 'user', text: `meeting with ${title} tomorrow` }],
  }));

for (const backend of testBackends()) {
  describe(`ordinary context alongside an owner-only source (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        close = () => engine.disconnect();
        await engine.initSchema();
      }
      await seedOwnerOnlyFixtures(engine);
    }, 120_000);

    afterAll(async () => { await close?.(); });

    test('compile-context includes only the eligible page and excludes direct owner-only source', async () => {
      const compiled = await compileSource(engine, 'default');
      expect(compiled.entries_used).toBe(1);
      expect(compiled.text).toContain('companies/harbor-example');
      expect(compiled.text).not.toContain('companies/summit-example');
      expect(compiled.text).not.toContain('companies/orchard-example');

      const vaultCompiled = await compileSource(engine, 'vault');
      expect(vaultCompiled.entries_used).toBe(0);
      expect(vaultCompiled.text).not.toContain('notes/input');
    });

    test('turn_context, resolve, and context_pack return ordinary context and exclude direct owner-only source', async () => {
      expect((await turnForSource(engine, 'default', 'Harbor Example')).text).toContain('companies/harbor-example');
      expect((await turnForSource(engine, 'default', 'Summit Example')).text).not.toContain('companies/summit-example');
      expect((await turnForSource(engine, 'default', 'Orchard Example')).text).not.toContain('companies/orchard-example');
      expect((await turnForSource(engine, 'vault', 'Input')).text).toBe('');

      const pack = await withLocalScope(() => makeContextPackIpcHandler(engine, 'default')({
        protocol: 2, kind: 'context_pack', secret: 'fixture',
        trigger: 'session-start:startup',
        entities: ['Harbor Example', 'Summit Example', 'Orchard Example'],
      }));
      expect(pack).not.toBeNull();
      expect(pack!.text).toContain('companies/harbor-example');
      expect(pack!.text).not.toContain('companies/summit-example');
      expect(pack!.text).not.toContain('companies/orchard-example');
      expect(pack!.text).not.toContain('notes/input');

      const ipcHome = mkdtempSync(join(tmpdir(), 'gb-scope-ipc-'));
      try {
        const ipcDataDir = join(ipcHome, 'db');
        mkdirSync(ipcDataDir, { recursive: true });
        mkdirSync(join(ipcHome, '.gbrain'), { recursive: true });
        writeFileSync(join(ipcHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: ipcDataDir }));
        await withEnv({ GBRAIN_HOME: ipcHome, HOME: ipcHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const binding = await withLocalScope(() => bindResolveIpcForServe(engine, 'default', undefined, { lean: true }));
          try {
            expect(binding.socketPath).toBeTruthy();
            const block = await resolveViaIpc(binding.socketPath!, {
              kind: 'resolve',
              candidates: [
                { query: 'Harbor Example', display: 'Harbor Example' },
                { query: 'Summit Example', display: 'Summit Example' },
                { query: 'Orchard Example', display: 'Orchard Example' },
              ],
            });
            expect(block).not.toBe(IPC_UNAVAILABLE);
            const slugs = block && block !== IPC_UNAVAILABLE ? block.pointers.map(p => p.slug) : [];
            expect(slugs).toContain('companies/harbor-example');
            expect(slugs).not.toContain('companies/summit-example');
            expect(slugs).not.toContain('companies/orchard-example');
          } finally {
            const closed = [binding.server, binding.persistence?.server].filter(Boolean).map(s => once(s!, 'close'));
            binding.close();
            await Promise.all(closed);
          }
        });
      } finally {
        rmSync(ipcHome, { recursive: true, force: true });
      }
    });
  });

  describe(`hot-memory cache isolation across owner-only forms (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        close = () => engine.disconnect();
        await engine.initSchema();
      }
      await seedOwnerOnlyFixtures(engine);
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug) VALUES
        ('default', 'companies/harbor-example', 'Harbor Example ships weekly builds.', 'fact', 'world', 'fixture', 'companies/harbor-example'),
        ('vault', 'notes/input', 'Vault confidential note fact.', 'fact', 'world', 'fixture', 'notes/input')`);
    }, 120_000);

    afterAll(async () => { await close?.(); });

    test('isolates owner-only forms without poisoning or fail-closed bypass', async () => {
      const metaCtx: OperationContext = {
        engine,
        config: {} as GBrainConfig,
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: true,
        sourceId: 'default',
        sessionId: 'scope-cache-session',
        takesHoldersAllowList: ['world'],
      };
      const callOpts = { untrusted: true, allowWidenedFallback: true };

      const unscopedFirst = await withLocalScope(() => getBrainHotMemoryMeta('turn_context', metaCtx, callOpts));
      expect(unscopedFirst).toBeUndefined();

      const scoped = await withEngineScope(engine, () => getBrainHotMemoryMeta('turn_context', metaCtx, callOpts));
      const scopedFacts = (scoped?.brain_hot_memory as { facts?: Array<{ fact: string }> } | undefined)?.facts ?? [];
      const scopedText = scopedFacts.map(f => f.fact).join('\n');
      expect(scopedText).toContain('Harbor Example ships weekly builds.');
      expect(scopedText).not.toContain('Vault confidential note fact.');

      const unknownRemote = await withCallerAccess(
        { owner: false, remotePolicy: { privacyRelaxed: false, restricted: false, schemaVersion: undefined } },
        () => getBrainHotMemoryMeta('turn_context', metaCtx, callOpts),
      );
      expect(unknownRemote).toBeUndefined();

      const unscopedAfter = await withLocalScope(() => getBrainHotMemoryMeta('turn_context', metaCtx, callOpts));
      expect(unscopedAfter).toBeUndefined();

      // Local --as preview (remote:false with applyRemoteReadPolicy:true) must never hit an
      // unrestricted remote:false cache entry or share cache across owner-only forms.
      const localCtx: OperationContext = { ...metaCtx, remote: false, sessionId: 'scope-as-preview-session' };
      const localOpts = { untrusted: false, allowWidenedFallback: true };
      const unrestricted = await withEngineScope(engine, () => getBrainHotMemoryMeta('turn_context', localCtx, localOpts));
      const unrestrictedText = ((unrestricted?.brain_hot_memory as { facts?: Array<{ fact: string }> } | undefined)?.facts ?? [])
        .map(f => f.fact).join('\n');
      expect(unrestrictedText).toContain('Harbor Example ships weekly builds.');

      const asMemberClosed = await withLocalScope(() => withCallerAccess(
        { applyRemoteReadPolicy: true, hidePrivate: true, owner: false, identity: ['member-a'] },
        () => getBrainHotMemoryMeta('turn_context', localCtx, localOpts),
      ));
      expect(asMemberClosed).toBeUndefined();

      const asMemberScoped = await withEngineScope(engine, () => withCallerAccess(
        { applyRemoteReadPolicy: true, hidePrivate: true, owner: false, identity: ['member-a'] },
        () => getBrainHotMemoryMeta('turn_context', localCtx, localOpts),
      ));
      const asMemberText = ((asMemberScoped?.brain_hot_memory as { facts?: Array<{ fact: string }> } | undefined)?.facts ?? [])
        .map(f => f.fact).join('\n');
      expect(asMemberText).toContain('Harbor Example ships weekly builds.');
      expect(asMemberText).not.toContain('Vault confidential note fact.');
    });
  });

  describe(`probeOnly and BrainRegistry schema-version connect (${backend})`, () => {
    let databaseUrl: string | undefined;
    let dataDir: string | undefined;
    let pgliteDir: string | undefined;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        await seedOwnerOnlyFixtures(pg.engine);
        databaseUrl = pg.databaseUrl;
        close = pg.close;
      } else {
        pgliteDir = mkdtempSync(join(tmpdir(), 'gb-scope-pglite-'));
        dataDir = join(pgliteDir, 'brain.pglite');
        const engine = new PGLiteEngine();
        await engine.connect({ database_path: dataDir });
        await engine.initSchema();
        await seedOwnerOnlyFixtures(engine);
        await engine.disconnect();
        close = async () => { rmSync(pgliteDir!, { recursive: true, force: true }); };
      }
    }, 120_000);

    afterAll(async () => { await close?.(); });

    test('records known schema version on probeOnly and mount connects without migrating uninitialized DBs', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gb-scope-probe-'));
      try {
        mkdirSync(join(home, '.gbrain'), { recursive: true });
        const cfg = backend === 'postgres'
          ? { engine: 'postgres', database_url: databaseUrl }
          : { engine: 'pglite', database_path: dataDir };
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(cfg));

        await withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          let startupCalled = false;
          const probed = await connectEngineForServe(
            { SELECTED_CONFIG_BY_ENGINE: new WeakMap(), completeStartup: async () => { startupCalled = true; } },
            { probeOnly: true },
          );
          try {
            expect(startupCalled).toBe(false);
            expect(schemaVersionSeen(probed)).toBeGreaterThanOrEqual(328);
            const compiled = await compileSource(probed, 'default');
            expect(compiled.entries_used).toBe(1);
            expect(compiled.text).toContain('companies/harbor-example');
            expect(compiled.text).not.toContain('companies/orchard-example');
          } finally {
            await probed.disconnect();
          }

          const mountDir = join(home, 'mount-repo');
          mkdirSync(mountDir, { recursive: true });
          const registry = new BrainRegistry([{
            id: 'mnt',
            path: mountDir,
            engine: backend,
            ...(backend === 'postgres' ? { database_url: databaseUrl } : { database_path: dataDir }),
          }]);
          try {
            const handle = await registry.getBrain('mnt');
            expect(schemaVersionSeen(handle.engine)).toBeGreaterThanOrEqual(328);
            const compiled = await compileSource(handle.engine, 'default');
            expect(compiled.entries_used).toBe(1);
            expect(compiled.text).toContain('companies/harbor-example');
            expect((await turnForSource(handle.engine, 'default', 'Harbor Example')).text).toContain('companies/harbor-example');
          } finally {
            await registry.disconnectAll();
          }
        });

        if (backend === 'pglite') {
          const rawHome = mkdtempSync(join(tmpdir(), 'gb-scope-raw-'));
          try {
            const rawDataDir = join(rawHome, '.gbrain', 'raw.pglite');
            mkdirSync(join(rawHome, '.gbrain'), { recursive: true });
            const raw = await PGlite.create({ dataDir: rawDataDir, extensions: { vector, pg_trgm } });
            await raw.close();
            writeFileSync(join(rawHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawDataDir }));
            await withEnv({ GBRAIN_HOME: rawHome, HOME: rawHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
              const uninit = await connectEngineForServe(
                { SELECTED_CONFIG_BY_ENGINE: new WeakMap(), completeStartup: async () => { throw new Error('must not run'); } },
                { probeOnly: true },
              );
              try {
                expect(schemaVersionSeen(uninit)).toBeUndefined();
                const [reg] = await uninit.executeRaw<{ pages: string | null }>("SELECT to_regclass('public.pages')::text AS pages");
                expect(reg?.pages ?? null).toBeNull();
              } finally {
                await uninit.disconnect();
              }
            });
          } finally {
            rmSync(rawHome, { recursive: true, force: true });
          }
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe(`core memory parity alongside an owner-only source (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        close = () => engine.disconnect();
        await engine.initSchema();
      }
      await seedOwnerOnlyFixtures(engine);
      await engine.setConfig('memory.core.enabled', 'true');
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(COALESCE(frontmatter, '{}'::jsonb), '{always_load}', 'true'::jsonb)
        WHERE slug IN ('companies/harbor-example', 'notes/input')`);
    }, 120_000);

    afterAll(async () => { await close?.(); });

    test('loadCoreBlock matches compile-context --include-core under withLocalScope and fails closed on unknown schema', async () => {
      const compiled = await compileSource(engine, 'default', ['--include-core']);
      const block = await withLocalScope(() => loadCoreBlock(engine, {
        sessionSourceId: 'default', excludePrivate: true, notices: [],
      }));
      expect(block.pages.map(p => p.slug)).toEqual(['companies/harbor-example']);
      expect(block.text).not.toContain('notes/input');
      expect(compiledCoreRevision(compiled.text, { isSplice: false })).toBe(block.revision);

      const recordedVersion = schemaVersionSeen(engine);
      noteSchemaVersion(engine, Number.NaN);
      try {
        const closedBlock = await withLocalScope(() => loadCoreBlock(engine, {
          sessionSourceId: 'default', excludePrivate: true, notices: [],
        }));
        expect(closedBlock.pages).toEqual([]);
      } finally {
        if (recordedVersion !== undefined) noteSchemaVersion(engine, recordedVersion);
      }
    });
  });

  describe(`post-removal owner-only marks and unknown-schema fail-closed (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        close = () => engine.disconnect();
        await engine.initSchema();
      }
      await seedOwnerOnlyFixtures(engine);
    }, 120_000);

    afterAll(async () => { await close?.(); });

    test('after source removal, marks stay enforced and unknown schema fails closed', async () => {
      const recordedVersion = schemaVersionSeen(engine);
      expect(recordedVersion).toBeGreaterThanOrEqual(328);
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'vault'`);
      const [heldRow] = await engine.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_held() AS held');
      expect(heldRow?.held).toBe(true);

      const compiled = await compileSource(engine, 'default');
      expect(compiled.entries_used).toBe(1);
      expect(compiled.text).toContain('companies/harbor-example');
      expect(compiled.text).not.toContain('companies/summit-example');
      expect(compiled.text).not.toContain('companies/orchard-example');
      expect((await turnForSource(engine, 'default', 'Harbor Example')).text).toContain('companies/harbor-example');
      expect((await turnForSource(engine, 'default', 'Summit Example')).text).not.toContain('companies/summit-example');
      expect((await turnForSource(engine, 'default', 'Orchard Example')).text).not.toContain('companies/orchard-example');

      const pack = await withLocalScope(() => makeContextPackIpcHandler(engine, 'default')({
        protocol: 2, kind: 'context_pack', secret: 'fixture',
        trigger: 'session-start:startup',
        entities: ['Harbor Example', 'Summit Example', 'Orchard Example'],
      }));
      expect(pack).not.toBeNull();
      expect(pack!.text).toContain('companies/harbor-example');
      expect(pack!.text).not.toContain('companies/orchard-example');

      noteSchemaVersion(engine, Number.NaN);
      try {
        expect(schemaVersionSeen(engine)).toBeUndefined();
        const closedCompile = await compileSource(engine, 'default');
        expect(closedCompile.entries_used).toBe(0);
        expect(closedCompile.text).not.toContain('companies/harbor-example');
        expect((await turnForSource(engine, 'default', 'Harbor Example')).text).toBe('');
        const closedPack = await withLocalScope(() => makeContextPackIpcHandler(engine, 'default')({
          protocol: 2, kind: 'context_pack', secret: 'fixture',
          trigger: 'session-start:startup',
          entities: ['Harbor Example'],
        }));
        expect(closedPack).not.toBeNull();
        expect(closedPack!.text).toBe('');
      } finally {
        if (recordedVersion !== undefined) noteSchemaVersion(engine, recordedVersion);
      }
    });
  });
}
