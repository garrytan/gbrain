import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildGazetteer } from '../src/core/by-mention.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('old', 'old') ON CONFLICT (id) DO NOTHING");
  for (const sourceId of ['default', 'old']) {
    await engine.putPage('people/jane-doe', {
      type: 'person', title: 'Jane Doe', compiled_truth: 'Jane Doe profile', timeline: '', frontmatter: {},
    }, { sourceId });
  }
  await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'old'");
}, 240_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('buildGazetteer archived sources', () => {
  it('never offers entity pages in archived sources as mention candidates', async () => {
    const gaz = await buildGazetteer(engine);
    const entries = [...gaz.values()].flat().filter(e => e.slug === 'people/jane-doe');
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.map(e => e.source_id)).not.toContain('old');
  });
});
