/**
 * The typed explain, by-mention rebuild and synthesize page statements (src/core/engine-sql/mention-reads.ts,
 * src/core/engine-sql/dream-cycle.ts) send Postgres the statement text and binds their callers sent through
 * `executeRaw` before they were members (src/commands/extract-mentions-explain.ts, the by-mention rebuild in
 * src/commands/extract.ts, src/core/cycle/synthesize-concepts.ts, src/core/cycle/synthesize-generations.ts). A drift
 * here changes a query plan or a result on Postgres alone, which PGLite parity cannot see.
 *
 * Protects: each member's recorded text and params equal the old raw statement byte for byte. Fails when a member
 * reorders a clause, renumbers a placeholder or binds a value differently. No database: the engine runs on the
 * recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { privatePagesFilterFragment } from '../src/core/search/private-visibility.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const last = () => {
    const s = fake.statements().at(-1)!;
    return { text: s.text, params: s.params };
  };
  return { engine, last };
}

test('readPageRevisionForShare sends the old row-locked revision statement', async () => {
  const { engine, last } = recordingEngine();
  await engine.readPageRevisionForShare('src-a', 'notes/a');
  expect(last()).toEqual({
    text: 'SELECT knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE',
    params: ['src-a', 'notes/a'],
  });
});

test('readExplainPage sends the old live-page statement', async () => {
  const { engine, last } = recordingEngine();
  await engine.readExplainPage('src-a', 'notes/a');
  expect(last()).toEqual({
    text: 'SELECT slug, type, title FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL',
    params: ['src-a', 'notes/a'],
  });
});

test('readExplainScanPage sends the old scan statement with the extractor version bound third', async () => {
  const { engine, last } = recordingEngine();
  await engine.readExplainScanPage('src-a', 'notes/a', 8);
  expect(last()).toEqual({
    text: `SELECT p.id, p.slug, p.title, p.compiled_truth, p.timeline, p.frontmatter->'mention_ignore' AS mention_ignore,
            (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $3) AS due
       FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`,
    params: ['src-a', 'notes/a', 8],
  });
});

test('countMentionLinksTo sends the old mention-link count with the targets bound as one text array', async () => {
  const { engine, last } = recordingEngine();
  await engine.countMentionLinksTo(7, 'src-a', ['people/a', 'companies/b']);
  expect(last()).toEqual({
    text: `SELECT count(*)::int AS n FROM links l JOIN pages t ON t.id = l.to_page_id
      WHERE l.from_page_id = $1 AND l.link_source = 'mentions' AND t.source_id = $2 AND t.slug = ANY($3::text[])`,
    params: [7, 'src-a', ['people/a', 'companies/b']],
  });
});

test('readPageNameText sends the old page-text statement', async () => {
  const { engine, last } = recordingEngine();
  await engine.readPageNameText('src-a', 'notes/a');
  expect(last()).toEqual({
    text: 'SELECT title, compiled_truth, timeline, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL',
    params: ['src-a', 'notes/a'],
  });
});

test('listFrontmatterAliasNorms sends the old frontmatter-alias statement', async () => {
  const { engine, last } = recordingEngine();
  await engine.listFrontmatterAliasNorms('src-a', 'notes/a');
  expect(last()).toEqual({
    text: `SELECT alias_norm FROM page_aliases WHERE source_id = $1 AND slug = $2 AND origin = 'frontmatter' ORDER BY alias_norm`,
    params: ['src-a', 'notes/a'],
  });
});

test('listRejectedDeclarationPages sends the old declaration search with the types and pattern bound', async () => {
  const { engine, last } = recordingEngine();
  await engine.listRejectedDeclarationPages('src-a', ['person', 'company'], '%QX-7%');
  expect(last()).toEqual({
    text: `SELECT title, compiled_truth, timeline, frontmatter FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND type = ANY($2::text[])
        AND (compiled_truth ILIKE $3 OR title ILIKE $3) LIMIT 50`,
    params: ['src-a', ['person', 'company'], '%QX-7%'],
  });
});

test('listDreamAtomPages sends the old source-scoped atom statement with the privacy filter over pages', async () => {
  const { engine, last } = recordingEngine();
  await engine.listDreamAtomPages('src-a');
  expect(last()).toEqual({
    text: `SELECT slug, title, compiled_truth, knowledge_revision::text AS revision, frontmatter, NOT (${privatePagesFilterFragment('pages')}) AS private
           FROM pages
          WHERE type = 'atom'
            AND source_id = $1
            AND deleted_at IS NULL
            AND (frontmatter->>'imported_from') IS NULL`,
    params: ['src-a'],
  });
});

test('listSynthesisPageBodies sends the old body statement with the slugs bound as one text array', async () => {
  const { engine, last } = recordingEngine();
  await engine.listSynthesisPageBodies('src-a', ['synth/a', 'synth/b']);
  expect(last()).toEqual({
    text: `SELECT slug, title, COALESCE(compiled_truth, '') || E'\\n' || COALESCE(timeline, '') AS body FROM pages
      WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL AND body_storage <> 'segmented' ORDER BY slug`,
    params: ['src-a', ['synth/a', 'synth/b']],
  });
});
