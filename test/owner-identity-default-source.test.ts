/** The owner's curated page in the default source wins over connector-built copies in other sources. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ownerIdentity } from '../src/core/identity/owner.ts';

const MAIL = 'alice@example.com';

describe('owner page with connector copies', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-a', 'mail-a', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [MAIL]);
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('cal', 'cal', '{}'::jsonb)");
    for (const source_id of ['default', 'mail-a', 'cal']) {
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: { email: MAIL } }, { sourceId: source_id } as never);
    }
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('uses the default-source page instead of reporting a conflict', async () => {
    const id = await ownerIdentity(engine);
    const outcome = { conflicts: id.conflicts.map(c => c.kind), entity: id.entity };
    expect(outcome).toEqual({ conflicts: [], entity: { slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' } });
  });
});
