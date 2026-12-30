import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runConversationRelink } from '../src/core/facts/conversation-relink.ts';

let db: PGLiteEngine;
const config = { engine: 'pglite' as const, embedding_disabled: true };
const slug = 'notes/sketches';
const target = 'people/juno-wren';
const opts = { sourceId: 'default', slugs: [slug] };

beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({});
  await db.initSchema();
  await db.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await db.putPage(slug, { title: 'Recap', type: 'note', compiled_truth: 'Recap', timeline: '', frontmatter: {} });
  await db.putPage(target, { title: 'Juno Wren', type: 'person', compiled_truth: 'Juno Wren', timeline: '', frontmatter: {} });
  await db.executeRaw('UPDATE pages SET deleted_at=now() WHERE slug=$1', [target]);
  await db.executeRaw(
    `INSERT INTO facts (source_id, fact, source, context, row_num, source_markdown_slug, attributed_to)
     VALUES ('default', 'Juno Wren approved the sketches', 'cli:extract-conversation-facts', 'recap', 0, $1, 'user')`,
    [slug],
  );
}, 120_000);

afterAll(async () => {
  if (db) await db.disconnect();
}, 60_000);

test('a late miss write does not overwrite a completed conversation relink attempt', async () => {
  const write = db.executeRaw;
  let linked = 0;
  db.executeRaw = async (sql, args, signal) => {
    if (sql.includes('INSERT INTO fact_relink_attempts')) {
      db.executeRaw = write;
      await db.executeRaw('UPDATE pages SET deleted_at=NULL WHERE slug=$1', [target]);
      linked = (await runConversationRelink(db, config, opts)).linked;
    }
    return write.call(db, sql, args, signal) as never;
  };
  const error = await runConversationRelink(db, config, opts).then(() => null, String);
  db.executeRaw = write;
  expect(error).toBeNull();
  expect(linked).toBe(1);
  const [row] = await db.executeRaw<{ entity_slug: string | null; outcome: string; target_slug: string | null }>(
    `SELECT f.entity_slug, a.outcome, a.target_slug FROM facts f
     JOIN fact_relink_attempts a ON a.fact_id=f.id AND a.source_id=f.source_id WHERE f.source_markdown_slug=$1`,
    [slug],
  );
  expect(row!.entity_slug).toBe(target);
  expect(row).toMatchObject({ outcome: 'linked', target_slug: target });
});
