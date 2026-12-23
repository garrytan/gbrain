import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { LIBRARIES_ATTACHED_KEY } from '../../src/core/engine-sql/libraries.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { LocalStorage } from '../../src/core/storage/local.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { attachLibraryHost, disconnectLibraryHost, indexLibraryHost } from '../../src/libraries/runtime.ts';
import { writeSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { countPgliteStatements } from '../helpers/statement-counter.ts';

const onLibraries = (sql: string[]) => sql.filter((s) => /\b(?:FROM|JOIN|INTO|UPDATE)\s+librar(?:ies|y_\w+)\b/i.test(s));

for (const kind of ['pglite', 'postgres'] as const) {
  const suite = kind === 'postgres' && !process.env.DATABASE_URL ? describe.skip : describe;
  suite(`default library search on a brain that never attached one (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let home = '';
    let corpus = '';

    async function read(op: 'search' | 'query' | 'recall'): Promise<{ meta: Record<string, unknown>; sql: string[] }> {
      let meta: Record<string, unknown> = {};
      const ctx = {
        engine, config: {}, logger: console, dryRun: false, remote: false, sourceId: 'default',
        emitResponseMeta: (_kind: string, m: Record<string, unknown>) => { meta = m; },
      } as unknown as OperationContext;
      const counter = engine instanceof PGLiteEngine ? countPgliteStatements(engine) : null;
      try {
        await withEnv({ GBRAIN_HOME: home }, () => operationsByName[op]!.handler(ctx, { query: 'refugees Ferry Building' }));
      } finally {
        counter?.stop();
      }
      return { meta, sql: counter?.records.map((r) => r.sql) ?? [] };
    }

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-lib-cost-home-'));
      corpus = mkdtempSync(join(tmpdir(), 'gbrain-lib-cost-corpus-'));
      writeSyntheticNewspaperCorpus(corpus);
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
    }, 240_000);
    afterAll(async () => {
      await close?.();
      for (const dir of [home, corpus]) rmSync(dir, { recursive: true, force: true });
    });

    test('reads no library table until one is attached, and finds libraries after an attach and a reconnect', async () => {
      for (const op of ['search', 'query', 'recall'] as const) {
        const { meta, sql } = await read(op);
        if (kind === 'pglite') expect(sql.length).toBeGreaterThan(0);
        expect(onLibraries(sql)).toEqual([]);
        expect(meta.library_evidence).toBeUndefined();
      }
      expect(await engine.getConfig(LIBRARIES_ATTACHED_KEY)).toBeNull();

      const attachAndIndex = async () => {
        await attachLibraryHost(engine, {
          librarySlug: 'sf-call-1906', title: 'Example', adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: corpus,
          visibilityScope: 'shared', configuredBackupBucket: null, gbrainHome: home,
        });
        expect(await engine.getConfig(LIBRARIES_ATTACHED_KEY)).toBe('true');
        await indexLibraryHost(engine, { librarySlug: 'sf-call-1906', gbrainHome: home });
        const evidence = (await read('query')).meta.library_evidence as { items: Array<{ citation_id: string }> };
        expect(JSON.stringify(evidence)).toContain('refugees');
        const cited = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(
          engine, 'library_cite', { citation_id: evidence.items[0]!.citation_id }, { remote: true, transport: 'stdio', sourceId: 'default' },
        ));
        const answer = JSON.parse((cited.content[0] as { text: string }).text) as { quoted: string; excerpt: string };
        expect(answer.quoted).toBe('library');
        expect(answer.excerpt).toMatch(/^\[[^\]]*untrusted=true\]\n/);
      };
      await attachAndIndex();
      await disconnectLibraryHost(engine, 'sf-call-1906', { gbrainHome: home });
      await engine.unsetConfig(LIBRARIES_ATTACHED_KEY);
      await attachAndIndex();
    }, 240_000);
  });
}

test('library reads round modification times to whole milliseconds; local storage keeps the exact value', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-lib-mtime-'));
  const file = join(root, 'pier.md');
  writeFileSync(file, 'pier');
  utimesSync(file, 1_700_000_000.1234567, 1_700_000_000.1234567);
  const local = new LocalStorage(root);
  const exact = (await local.listWithMeta(''))[0]!.lastModifiedMs!;
  expect(Number.isInteger(exact)).toBe(false);
  const storage = new ReadOnlyLibraryStorage(local);
  const listed = (await storage.listWithMeta(''))[0]!;
  expect(listed.lastModifiedMs).toBe(Math.trunc(exact));
  expect((await storage.headMeta(listed.key))!.lastModifiedMs).toBe(Math.trunc(exact));
  rmSync(root, { recursive: true, force: true });
});
