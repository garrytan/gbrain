/**
 * The typed embedding migration reads and the frontmatter page-id filter (src/core/engine-sql/embedding-provenance.ts,
 * relational-reads.ts and frontmatter-ids.ts) send Postgres the statement text their callers sent through `executeRaw`
 * before the reads had members. A drift here changes a query plan or a result on Postgres alone, which PGLite parity
 * cannot see.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member sends Postgres exactly the statement text its caller ran through `executeRaw` before the
 *    move, copied from the caller at the commit its `from` names.
 *  - Regression: an edited statement changes what Postgres and PGLite answer while the parity cases may still pass on
 *    a small fixture.
 *  - Why existing coverage misses it: the sql-text goldens cover the W1 domains only (test/engine-sql-sql-text.test.ts),
 *    and these members live outside them.
 *  - Seam: the fake postgres.js driver (test/helpers/fake-postgres-sql.ts) records the text; no database runs.
 */
import { describe, expect, test } from 'bun:test';
import { runCase, withPinnedSqlEnvironment, type SqlCase } from './helpers/postgres-engine-sql-cases.ts';
import { quoteIdentifier } from '../src/core/search/embedding-column.ts';
import { falseStampPageWhere } from '../src/core/embedding-invalidation.ts';

interface Pin {
  /** The caller site the statement came from, at 7470c703ed unless it names another commit. */
  from: string;
  case: SqlCase;
  /** The statement texts, in order, as the caller sent them; a function renders them in the pinned environment. */
  texts: string[] | (() => string[]);
}

const PINS: Pin[] = [
  {
    from: 'src/core/embedding-migration.ts:542 readDimPinnedWidths (one table\'s declared vector width; at 85ad984039)',
    case: { method: 'readEmbeddingColumnTypmod', variant: 'default', run: e => e.readEmbeddingColumnTypmod('facts') },
    texts: [`SELECT a.atttypmod AS dim
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND c.relname = $1 AND a.attname = 'embedding'
            AND a.attnum > 0 AND NOT a.attisdropped`],
  },
  {
    from: 'src/core/embedding-migration.ts:808 readMigrationStatus (the signature census; at 85ad984039)',
    case: { method: 'readEmbeddingSignatureCensus', variant: 'default', run: e => e.readEmbeddingSignatureCensus() },
    texts: [`SELECT embedding_signature AS signature, count(*)::int AS pages
         FROM pages WHERE deleted_at IS NULL
        GROUP BY embedding_signature ORDER BY count(*) DESC LIMIT 5`],
  },
  {
    from: 'src/core/embedding-migration.ts:818 readMigrationStatus (facts pending; at 85ad984039)',
    case: { method: 'countUnembeddedLiveFacts', variant: 'default', run: e => e.countUnembeddedLiveFacts(['audit']) },
    texts: [`SELECT count(*)::int AS n FROM facts
        WHERE embedding IS NULL AND expired_at IS NULL
          AND NOT (source = ANY($1::text[]))`],
  },
  {
    from: 'src/core/embedding-migration.ts:829 readMigrationStatus (the synopsis tier; at 85ad984039)',
    case: { method: 'countSynopsisTierPages', variant: 'default', run: e => e.countSynopsisTierPages() },
    texts: [`SELECT count(*)::int AS n FROM pages
        WHERE deleted_at IS NULL AND contextual_retrieval_mode = 'per_chunk_synopsis'`],
  },
  {
    from: 'src/core/embedding-migration.ts:845 readMigrationStatus (embed_skip chunks with no vector; at 85ad984039)',
    case: { method: 'countEmbedSkipNullChunks', variant: 'default', run: e => e.countEmbedSkipNullChunks() },
    texts: [`SELECT count(*)::int AS n FROM content_chunks cc
         JOIN pages p ON p.id = cc.page_id
        WHERE cc.embedding IS NULL
          AND (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')`],
  },
  {
    from: 'src/core/embedding-invalidation.ts:124 countFalseStampedChunks (#4305; at 85ad984039)',
    case: { method: 'readFalseStampedChunkCounts', variant: 'default', run: e => e.readFalseStampedChunkCounts('embedding', 'openai:text-embedding-3-large:1536', 'openai:text-embedding-3-large') },
    // The caller's interpolations (the quoted column and falseStampPageWhere) are rebuilt from their builders, so a drift fails.
    texts: () => {
      const colId = quoteIdentifier('embedding');
      return [`WITH fs AS (
       SELECT p.id FROM pages p
        WHERE ${falseStampPageWhere(colId)}
     )
     SELECT count(DISTINCT fs.id)::int AS pages,
            count(cc.id)::int AS chunks,
            COALESCE(sum(length(cc.chunk_text)), 0)::bigint AS chars
       FROM fs
       JOIN content_chunks cc ON cc.page_id = fs.id
      WHERE cc.${colId} IS NOT NULL`];
    },
  },
  {
    from: 'src/core/search/frontmatter-where.ts:104 keepFrontmatterMatches (at 26a78ed132)',
    case: { method: 'filterPageIdsByFrontmatter', variant: 'default', run: e => e.filterPageIdsByFrontmatter([1, 2], { status: ['active'], cycle: ['2024'] }) },
    texts: ['SELECT p.id FROM pages p WHERE p.id = ANY($1::bigint[]) AND (p.frontmatter @> $2::text::jsonb OR p.frontmatter @> $3::text::jsonb)'
      + ' AND (p.frontmatter @> $4::text::jsonb OR p.frontmatter @> $5::text::jsonb OR p.frontmatter @> $6::text::jsonb OR p.frontmatter @> $7::text::jsonb)'],
  },
];

describe('embedding migration reads keep their Postgres text byte for byte', () => {
  for (const pin of PINS) {
    test(`${pin.case.method}/${pin.case.variant} (${pin.from})`, async () => {
      let expected: string[] = [];
      const capture = await withPinnedSqlEnvironment(undefined, () => {
        expected = typeof pin.texts === 'function' ? pin.texts() : pin.texts;
        return runCase(pin.case);
      });
      expect(capture.error).toBeUndefined();
      const sent = capture.trace.filter(s => s.kind === 'query').map(s => s.text);
      expect(sent).toEqual(expected);
    });
  }
});
