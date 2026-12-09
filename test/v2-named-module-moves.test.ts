import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toEngineConfig } from '../src/core/config.ts';
import { toEngineConfig as toEngineConfigImplementation } from '../src/core/config-engine.ts';
import { unimportedBySync } from '../src/core/persistence/sync-unimported.ts';
import { classifyPgliteInitError, stringifyPgliteInitError } from '../src/core/pglite-engine.ts';
import {
  classifyPgliteInitError as classifyPgliteInitErrorImplementation,
  stringifyPgliteInitError as stringifyPgliteInitErrorImplementation,
} from '../src/core/pglite-engine/init-errors.ts';
import { getPostgresSchema } from '../src/core/postgres-engine.ts';
import { getPostgresSchema as getPostgresSchemaImplementation } from '../src/core/postgres-engine/schema.ts';
import { instancePoolOptions } from '../src/core/postgres-engine/instance-pool-options.ts';
import { listExactIdentityCandidates, rankEntities, readRankCoverage } from '../src/core/engine-sql/cli-reads-ranking.ts';
import type { FactAttribution, LinkPageMetadataRow, NewFact } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';

const root = resolve(import.meta.dir, '..');
const source = (relative: string) => readFileSync(resolve(root, relative), 'utf8');

describe('v2 named module moves', () => {
  test('facades depend on the named implementations rather than retaining their moved bodies', () => {
    expect(source('src/core/config.ts')).toContain("from './config-engine.ts'");
    expect(source('src/core/persistence/page-prepare.ts')).toContain("from './sync-unimported.ts'");
    expect(source('src/core/engine.ts')).toContain("from './engine-members/fact-input.ts'");
    expect(source('src/core/engine.ts')).toContain("from './engine-members/link-page-metadata.ts'");
    expect(source('src/core/pglite-engine.ts')).toContain("from './pglite-engine/init-errors.ts'");
    expect(source('src/core/postgres-engine.ts')).toContain("from './postgres-engine/schema.ts'");
    expect(source('src/core/postgres-engine.ts')).toContain("from './postgres-engine/instance-pool-options.ts'");
    expect(source('src/core/engine-sql/cli-reads-ops.ts')).not.toContain("from './exact-identity.ts'");
    expect(source('src/core/engine-sql/cli-reads-ops.ts')).not.toContain("from './graph-rank.ts'");
    expect(source('src/core/engine-sql/cli-reads-ranking.ts')).toMatch(/from ['"]\.\/exact-identity\.ts['"]/);
    expect(source('src/core/engine-sql/cli-reads-ranking.ts')).toMatch(/from ['"]\.\/graph-rank\.ts['"]/);
  });

  test('config projection and sync exclusion preserve their exact inputs', () => {
    const config = {
      engine: 'rust', database_url: 'postgres://example', database_path: '/tmp/brain', search: { keyword_statement_timeout_ms: 17 },
    } as GBrainConfig;
    expect(toEngineConfig(config)).toEqual(toEngineConfigImplementation(config));
    expect(toEngineConfig(config)).toEqual({
      engine: 'rust', database_url: 'postgres://example', database_path: '/tmp/brain', keyword_statement_timeout_ms: 17, guard_store: true,
    });
    expect(unimportedBySync('AGENTS.md', [])).toBe(true);
    expect(unimportedBySync('nested/AGENTS.md', [])).toBe(false);
    expect(unimportedBySync('notes/a.md', ['notes/**'])).toBe(true);
  });

  test('type-only facade projection remains assignable without a runtime re-export', () => {
    const attribution: FactAttribution = 'assistant';
    const fact: Pick<NewFact, 'fact' | 'source' | 'attributed_to'> = { fact: 'x', source: 'test', attributed_to: attribution };
    const metadata: Pick<LinkPageMetadataRow, 'slug' | 'source_id' | 'type' | 'title' | 'knowledge_revision'> = {
      slug: 's', source_id: 'source', type: 'note', title: 'Title', knowledge_revision: '1',
    };
    expect({ fact, metadata }).toEqual({ fact, metadata });
    expect(source('src/core/engine.ts')).toContain("export type { FactAttribution, NewFact }");
    expect(source('src/core/engine.ts')).toContain("export type { LinkPageMetadataRow }");
    expect(source('src/core/engine.ts')).not.toContain("export { FactAttribution, NewFact }");
  });

  test('PGLite init-error facade and implementation classify and stringify identically', () => {
    const value = { name: 'ErrnoError', errno: 20 };
    expect(stringifyPgliteInitError(value)).toBe(stringifyPgliteInitErrorImplementation(value));
    for (const message of ['ENOENT pglite.data', '58P01 internal_load_library', 'Aborted(). Build with -sASSERTIONS', 'ordinary error']) {
      expect(classifyPgliteInitError(message)).toBe(classifyPgliteInitErrorImplementation(message));
    }
  });

  test('Postgres schema facade remains byte-identical to its implementation for defaults, escaping, and index policy', () => {
    for (const [dimensions, model] of [[1024, 'voyage:voyage-4'], [2048, 'voyage-4-large'], [1024, "quoted'model"]] as const) {
      expect(getPostgresSchema(dimensions, model)).toBe(getPostgresSchemaImplementation(dimensions, model));
    }
  });

  test('instance pool options evaluate the hooks callback once and preserve hook identity and startup options', () => {
    const previous = process.env.GBRAIN_STATEMENT_TIMEOUT;
    process.env.GBRAIN_STATEMENT_TIMEOUT = '987';
    try {
      let calls = 0;
      const onpoisoned = () => {};
      const opts = instancePoolOptions('postgres://localhost/gbrain', 7, () => {
        calls += 1;
        return { onpoisoned };
      });
      expect(calls).toBe(1);
      expect(opts.max).toBe(7);
      expect(opts.onpoisoned).toBe(onpoisoned);
      expect(opts.connection).toEqual(expect.objectContaining({ statement_timeout: '987' }));
      expect((opts.connection as { application_name: string }).application_name).toStartWith('gbrain');
    } finally {
      if (previous === undefined) delete process.env.GBRAIN_STATEMENT_TIMEOUT;
      else process.env.GBRAIN_STATEMENT_TIMEOUT = previous;
    }
  });

  test('three moved CLI wrappers preserve raw call parameters, timeout options, and false coverage defaults', async () => {
    const calls: Array<{ sql: string; params?: unknown[]; opts?: unknown }> = [];
    const raw: EngineRawRead = async (sql, params, opts) => {
      calls.push({ sql, params, opts });
      return [];
    };
    await listExactIdentityCandidates(raw, {
      probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [] }, sourceIds: [], types: { types: [], per_source: [] }, limit: 1,
    });
    await rankEntities(raw, { direction: 'both', types: { types: [], per_source: [] }, includeMentions: false, limit: 1, foldedCap: 1 }, 81);
    expect(await readRankCoverage(raw, { sourceId: 'source', excludePrivate: true, versionTs: '2026-01-01', mentionTypes: [] }, 82)).toEqual({ link_behind: false, mention_due: false });
    expect(calls).toHaveLength(3);
    expect(calls[1]?.opts).toEqual({ timeoutMs: 81 });
    expect(calls[2]?.opts).toEqual({ timeoutMs: 82 });
  });
});
