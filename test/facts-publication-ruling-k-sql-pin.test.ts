/** RULE1 K44 exact-master cron admission SQL pin. */
import { expect, test } from 'bun:test';
import { makeEngineWithFake, withPinnedSqlEnvironment } from './helpers/postgres-engine-sql-cases.ts';

const CRON_TEMPLATE = `(NOT $6::boolean OR NOT (
    p.frontmatter->'transcript_archive'->>'harness' = 'openclaw'
    AND (p.frontmatter->'transcript_archive'->>'cron_job' IS NOT NULL OR p.slug ~ '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-[^/]+-[0-9a-f]{8}(-p[0-9]+)?$')
    AND NOT (
      (trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(p.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g')) <> '' AND trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(p.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g')) = ANY($7::text[]))
      OR (p.frontmatter->'transcript_archive'->>'cron_job' IS NULL AND char_length(coalesce(lower((regexp_match(p.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '')) BETWEEN 1 AND 22 AND coalesce(lower((regexp_match(p.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '') = ANY($7::text[]))
    )
  ))`;
const COUNT_SQL = `SELECT count(*)::int AS n FROM pages p
    WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type=ANY($2::text[])
      AND ${CRON_TEMPLATE}
      AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug
        AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source IN ($4,$5) AND f.expired_at IS NULL))`;

test('RULE1 K44 keeps the exact master cron template and explicit default option binds', async () => {
  await withPinnedSqlEnvironment(undefined, async () => {
    const { engine, fake } = makeEngineWithFake([[/./, []]]);
    await engine.countConversationPagesToExtract('src-a', ['note'], false);
    expect(fake.statements().map(({ text, params }) => ({ text, params }))).toEqual([{
      text: COUNT_SQL,
      params: ['src-a', ['note'], false, 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', false, []],
    }]);
  });
});
