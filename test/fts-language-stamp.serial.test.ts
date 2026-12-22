/**
 * #12596: a brain's keyword index is built in one language. A process that sets no GBRAIN_FTS_LANGUAGE uses the
 * language the brain is stamped with, for queries and for a schema replay.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: keyword search from a process without the variable finds words of a Portuguese brain, through the CLI,
 *    a mount, a command or hook that opens its own connection, and a schema replay, which also keeps the trigger
 *    functions Portuguese; a set variable still wins; a database without the schema leaves the default. A graduation
 *    target takes the source's language, and a replay that splits an index makes doctor ask for the rebuild.
 * 2. Fails when: a startup path skips adoptBrainFtsLanguage, so queries (or initSchema's templates) use 'english'; a
 *    graduation target keeps its own language; a replay under another language leaves no marker.
 * 3. Existing coverage: test/fts-language*.test.ts set the variable in the process under test.
 * 4. Seams: none. PGLite always, Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt lane).
 *
 * Serial: the language is process-wide state.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ftsReindexIncompleteCheck } from '../src/commands/doctor/checks/fts-reindex.ts';
import { runGoogleSetupTail } from '../src/commands/google-setup-tail.ts';
import { runReindexSearchVector } from '../src/commands/reindex-search-vector.ts';
import { loadRegistry } from '../src/core/brain-registry.ts';
import { disposeReflex, getDirectPostgresEngine } from '../src/core/context/reflex.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { adoptBrainFtsLanguage } from '../src/core/fts-language-stamp.ts';
import { FTS_REINDEX_MARKER_KEY, getFtsLanguage, resetFtsLanguageCache } from '../src/core/fts-language.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { defaultGraduationDeps } from '../src/core/persistence/engine-graduation.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PORTUGUESE = { GBRAIN_FTS_LANGUAGE: 'portuguese', GBRAIN_PGLITE_SNAPSHOT: undefined };
const UNSET = { GBRAIN_FTS_LANGUAGE: undefined, GBRAIN_PGLITE_SNAPSHOT: undefined };
const SENTENCE = 'As criancas brincavam no parque central.';

beforeEach(resetFtsLanguageCache);
afterEach(resetFtsLanguageCache);

const triggerLanguages = async (engine: BrainEngine) => {
  const rows = await engine.executeRaw<{ prosrc: string }>(
    `SELECT prosrc FROM pg_proc WHERE proname IN ('update_page_search_vector', 'update_chunk_search_vector') AND pronamespace = current_schema()::regnamespace`);
  expect(rows).toHaveLength(2);
  return [...new Set(rows.flatMap(row => [...row.prosrc.matchAll(/to_tsvector\('([^']+)'/g)].map(match => match[1]!)))];
};
const slugs = async (engine: BrainEngine, word: string) => (await engine.searchKeyword(word, { limit: 5 })).map(hit => hit.slug);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: a brain built with GBRAIN_FTS_LANGUAGE=portuguese`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let home: string; let mount: Record<string, unknown>;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-fts-stamp-'));
      await withEnv(PORTUGUESE, async () => {
        resetFtsLanguageCache();
        if (databaseUrl) {
          const isolated = await isolatedPersistencePostgres(databaseUrl);
          engine = isolated.engine; close = isolated.close;
          mount = { engine: 'postgres', database_url: isolated.databaseUrl };
        } else {
          const path = join(home, 'brain');
          engine = new PGLiteEngine();
          await engine.connect({ database_path: path });
          await engine.initSchema();
          close = () => engine.disconnect();
          mount = { engine: 'pglite', database_path: path };
        }
        await importFromContent(engine, 'notes/parque', `---\ntitle: Parque\n---\n\n${SENTENCE}\n`, { noEmbed: true });
      });
    }, 180_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    test('a process without the variable searches in Portuguese once it read the brain', async () => {
      await withEnv(UNSET, async () => {
        await adoptBrainFtsLanguage(engine);
        expect(getFtsLanguage()).toBe('portuguese');
        for (const word of ['brincavam', 'brincar']) expect(await slugs(engine, word)).toEqual(['notes/parque']);
      });
    });

    test('a set variable still wins, and an invalid one falls back to the brain', async () => {
      await withEnv({ GBRAIN_FTS_LANGUAGE: 'english' }, async () => {
        await adoptBrainFtsLanguage(engine);
        expect(getFtsLanguage()).toBe('english');
      });
      resetFtsLanguageCache();
      await withEnv({ GBRAIN_FTS_LANGUAGE: 'Not Valid' }, async () => {
        await adoptBrainFtsLanguage(engine);
        expect(getFtsLanguage()).toBe('portuguese');
      });
    });

    test('a schema replay without the variable keeps the trigger functions Portuguese', async () => {
      await withEnv(UNSET, async () => {
        await engine.initSchema();
        const rows = await engine.executeRaw<{ proname: string; prosrc: string }>(
          `SELECT proname, prosrc FROM pg_proc WHERE proname IN ('update_page_search_vector', 'update_chunk_search_vector') ORDER BY 1`);
        expect(rows.map(row => row.proname)).toEqual(['update_chunk_search_vector', 'update_page_search_vector']);
        for (const row of rows) {
          expect(row.prosrc).toContain(`to_tsvector('portuguese'`);
          expect(row.prosrc).not.toContain(`to_tsvector('english'`);
        }
        expect(await slugs(engine, 'brincar')).toEqual(['notes/parque']);
      });
    }, 120_000);

    test('a mounted brain is searched in its own language', async () => {
      if (!databaseUrl) await engine.disconnect();
      const mounts = join(home, 'mounts.json');
      writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [{ id: 'parks', path: home, ...mount }] }));
      const registry = loadRegistry(mounts);
      try {
        await withEnv(UNSET, async () => {
          const { engine: mounted } = await registry.getBrain('parks');
          expect(await slugs(mounted, 'brincar')).toEqual(['notes/parque']);
        });
      } finally {
        await registry.disconnectAll();
        if (!databaseUrl) await engine.connect({ database_path: mount.database_path as string });
      }
    }, 60_000);

    test('gbrain google setup, which opens its own connection, imports in the brain\'s language', async () => {
      if (!databaseUrl) await engine.disconnect();
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(mount));
      try {
        await withEnv({ ...UNSET, GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          await expect(runGoogleSetupTail({ account: 'alice@example.com', json: true, args: [] })).rejects.toThrow('alice@example.com');
          expect(getFtsLanguage()).toBe('portuguese');
        });
      } finally {
        if (!databaseUrl) await engine.connect({ database_path: mount.database_path as string });
      }
    }, 60_000);

    if (databaseUrl) test('an agent hook that opens Postgres itself searches in the brain\'s language', async () => {
      await withEnv(UNSET, async () => {
        const direct = await getDirectPostgresEngine({ engine: 'postgres', database_url: mount.database_url as string });
        try { expect(await slugs(direct!, 'brincar')).toEqual(['notes/parque']); }
        finally { await disposeReflex(); }
      });
    }, 60_000);
  });
}

test('opening the source of gbrain migrate --to postgres fixes its language, also over a set variable', async () => {
  const path = mkdtempSync(join(tmpdir(), 'gbrain-fts-graduate-'));
  try {
    await withEnv(PORTUGUESE, async () => {
      const brain = new PGLiteEngine();
      await brain.connect({ database_path: path }); await brain.initSchema(); await brain.disconnect();
    });
    for (const env of [UNSET, { ...UNSET, GBRAIN_FTS_LANGUAGE: 'english' }]) {
      resetFtsLanguageCache();
      await withEnv(env, async () => {
        const source = await defaultGraduationDeps().openSource(path, { migrate: false });
        try { expect(getFtsLanguage()).toBe('portuguese'); } finally { await source.disconnect(); }
      });
    }
  } finally { rmSync(path, { recursive: true, force: true }); }
}, 120_000);

if (testBackends().includes('postgres')) test('gbrain migrate --to postgres gives an initialized target of another language the language of the source', async () => {
  const path = mkdtempSync(join(tmpdir(), 'gbrain-fts-graduate-'));
  const deps = defaultGraduationDeps();
  try {
    await withEnv(UNSET, async () => {
      const brain = new PGLiteEngine();
      await brain.connect({ database_path: path }); await brain.initSchema(); await brain.disconnect();
      // The target was created with the variable set, so its stamp and its facts index are Portuguese.
      const target = await withEnv(PORTUGUESE, async () => { resetFtsLanguageCache(); return await isolatedPersistencePostgres(requirePostgresTestDatabase()); });
      try {
        resetFtsLanguageCache();
        const source = await deps.openSource(path, { migrate: false });
        try {
          await deps.initTargetSchema(target.engine, source);
          expect(getFtsLanguage()).toBe('english');
        } finally { await source.disconnect(); }
        expect(await triggerLanguages(target.engine)).toEqual(['english']);
        const [index] = await target.engine.executeRaw<{ def: string }>(`SELECT pg_get_indexdef('idx_facts_fts'::regclass) AS def`);
        expect(index!.def).toContain(`'english'::regconfig`);
        expect(await target.engine.getConfig(FTS_REINDEX_MARKER_KEY)).toBeNull();
      } finally { await target.close(); }
    });
  } finally { rmSync(path, { recursive: true, force: true }); }
}, 240_000);

for (const backend of testBackends()) {
  test(`${backend}: a schema replay that changes the language of an indexed brain makes doctor ask for the rebuild`, async () => {
    const open = async (): Promise<{ engine: BrainEngine; close: () => Promise<void> }> => {
      if (backend === 'postgres') return await isolatedPersistencePostgres(requirePostgresTestDatabase());
      const engine = new PGLiteEngine();
      await engine.connect({}); await engine.initSchema();
      return { engine, close: () => engine.disconnect() };
    };
    const { engine, close } = await withEnv(UNSET, open);
    try {
      await withEnv(PORTUGUESE, async () => {
        resetFtsLanguageCache();
        await engine.initSchema(); // no page yet: nothing to rebuild
        expect(await ftsReindexIncompleteCheck(engine)).toBeNull();
        await importFromContent(engine, 'notes/parque', `---\ntitle: Parque\n---\n\n${SENTENCE}\n`, { noEmbed: true });
      });
      await withEnv({ ...UNSET, GBRAIN_FTS_LANGUAGE: 'english' }, async () => {
        await engine.setConfig('backfill.fts_pages.last_id', '9000');
        resetFtsLanguageCache();
        await engine.initSchema();
        expect(await triggerLanguages(engine)).toEqual(['english']);
        expect((await ftsReindexIncompleteCheck(engine))?.message).toContain('GBRAIN_FTS_LANGUAGE=english gbrain reindex-search-vector --yes');
        expect(await engine.getConfig('backfill.fts_pages.last_id')).toBeNull();
        await runReindexSearchVector(engine, { yes: true, json: true });
        expect(await ftsReindexIncompleteCheck(engine)).toBeNull();
        await engine.initSchema(); // the same language again: nothing to rebuild
        expect(await ftsReindexIncompleteCheck(engine)).toBeNull();
      });
    } finally { await close(); }
  }, 240_000);
}

test('a brain whose language cannot be read is closed again', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-fts-closed-'));
  const connect = spyOn(PGLiteEngine.prototype, 'connect');
  const disconnect = spyOn(PGLiteEngine.prototype, 'disconnect');
  const read = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async (sql: string) => {
    if (sql.includes('update_page_search_vector')) throw new Error('statement timeout');
    return [];
  });
  try {
    writeFileSync(join(home, 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'parks', path: home, engine: 'pglite', database_path: join(home, 'brain') }] }));
    await expect(loadRegistry(join(home, 'mounts.json')).getBrain('parks')).rejects.toThrow('statement timeout');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  } finally {
    for (const spy of [connect, disconnect, read]) spy.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

describe('without a stamped brain', () => {
  test('a database without the schema leaves the default', async () => {
    await withEnv(UNSET, async () => {
      const bare = new PGLiteEngine();
      await bare.connect({});
      try {
        await adoptBrainFtsLanguage(bare);
        expect(getFtsLanguage()).toBe('english');
      } finally { await bare.disconnect(); }
    });
  }, 60_000);
});

test('gbrain search without the variable finds a word of a Portuguese brain', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-fts-cli-'));
  const cli = async (args: string[], env: Record<string, string> = {}, stdin = '') => {
    const proc = Bun.spawn(['bun', 'run', join(import.meta.dir, '..', 'src', 'cli.ts'), ...args], {
      env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, ...env }, cwd: home, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode, stderr).toBe(0);
    return stdout;
  };
  try {
    const env = { GBRAIN_FTS_LANGUAGE: 'portuguese' };
    await cli(['init', '--pglite', '--no-embedding'], env);
    await cli(['put', 'notes/parque', '--content-origin', 'user_said'], env, `---\ntitle: Parque\n---\n${SENTENCE}\n`);
    expect(await cli(['search', 'brincar'])).toContain('notes/parque');
    expect(await cli(['reindex-search-vector', '--dry-run', '--json'])).toContain('"language": "portuguese"');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 240_000);
