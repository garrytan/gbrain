/** #13012: a fence_absent hold on a page whose ## Facts fence parses again must not tell the user the section is gone. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { fenceHoldEntries } from '../src/core/generations/fence.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';

describe('#13012 stale fence_absent hold fix', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const hold = async (slug: string) => engine.executeRaw(
      `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, attempts)
       VALUES ('default', 'fact_fence', $1, 0, 'held', $2, $2, 'h', 'fence_absent', '{"read":"absent","writer":"projection","rows":3}'::jsonb, 1)`, [`page:${slug}`, `hold-${slug}`]);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/present', 'note', 'P', $1)`,
      [`Body.\n\n## Facts\n\n${FACTS_FENCE_BEGIN}\n| # | claim |\n${FACTS_FENCE_END}\n`]);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/gone', 'note', 'G', 'Body only.')`);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/differs', 'note', 'D', $1)`,
      [`Body.\n\n## Facts\n\n${FACTS_FENCE_BEGIN}\n| # | claim |\n${FACTS_FENCE_END}\n`]);
    await engine.executeRaw(`INSERT INTO facts (source_id, source_markdown_slug, row_num, fact, visibility, kind, source) VALUES ('default', 'notes/differs', 1, 'A live claim', 'private', 'fact', 'test')`);
    await hold('notes/differs');
    await hold('notes/present');
    await hold('notes/gone');
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('present fence: not "gone"; absent fence keeps the ask-the-user fix', async () => {
    const present = (await fenceHoldEntries(engine, ['default'], { slug: 'notes/present' }))[0]!;
    const gone = (await fenceHoldEntries(engine, ['default'], { slug: 'notes/gone' }))[0]!;
    expect(present.fix.user_message).not.toContain('is gone');
    expect(gone.fix.user_message).toContain('is gone');
    expect(present.fix.user_message).toContain('dream --phase extract_facts');
    const differs = (await fenceHoldEntries(engine, ['default'], { slug: 'notes/differs' }))[0]!;
    expect(differs.fix.user_message).not.toContain('is gone');
    expect(differs.fix.user_message).not.toContain('dream --phase extract_facts');
  });
});
