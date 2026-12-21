import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { scan } from '../src/commands/dedupe.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config) VALUES ('src-a', 'src-a', '{"federated":true}'::jsonb), ('src-b', 'src-b', '{"federated":true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
  );
  await engine.putPage('people/alice-example', {
    type: 'person',
    title: 'Alice Example',
    frontmatter: { email: 'alice@acme-example.invalid' },
    compiled_truth: 'Alice Example in source A.',
    timeline: '',
  }, { sourceId: 'src-a' });
  await engine.putPage('people/alice-example', {
    type: 'person',
    title: 'Alice Example',
    frontmatter: { email: 'alice@acme-example.invalid' },
    compiled_truth: 'Alice Example in source B.',
    timeline: '',
  }, { sourceId: 'src-b' });
  await engine.putPage('people/bob-example', {
    type: 'person',
    title: 'Bob Example',
    frontmatter: { email: 'bob@acme-example.invalid' },
    compiled_truth: 'Bob Example in source A.',
    timeline: '',
  }, { sourceId: 'src-a' });
  await engine.putPage('people/bob-example', {
    type: 'person',
    title: 'Bob Example',
    frontmatter: { email: 'bob@acme-example.invalid' },
    compiled_truth: 'Bob Example in source B.',
    timeline: '',
  }, { sourceId: 'src-b' });
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11863: dedupe scan excludes groups whose members already share one identity', () => {
  test('omits settled identity group and recomputes summary counts', async () => {
    const before = await scan(engine);
    const aliceGroupBefore = before.result.groups.find(g => g.members.some(m => m.slug === 'people/alice-example'));
    const bobGroupBefore = before.result.groups.find(g => g.members.some(m => m.slug === 'people/bob-example'));
    expect(aliceGroupBefore).toBeDefined();
    expect(bobGroupBefore).toBeDefined();
    const initialTotal = before.result.groups.length;

    await linkEntityIdentity(engine, { entityId: 'person/alice-example', slug: 'people/alice-example', sourceId: 'src-a', establishedBy: 'manual' });
    await linkEntityIdentity(engine, { entityId: 'person/alice-example', slug: 'people/alice-example', sourceId: 'src-b', establishedBy: 'manual' });

    const after = await scan(engine);
    expect(after.result.groups.find(g => g.members.some(m => m.slug === 'people/alice-example'))).toBeUndefined();
    expect(after.result.groups.find(g => g.members.some(m => m.slug === 'people/bob-example'))).toBeDefined();
    expect(after.result.groups.length).toBe(initialTotal - 1);
    const sumByKind = Object.values(after.result.counts.by_kind).reduce((a, b) => a + b, 0);
    const sumByClass = Object.values(after.result.counts.by_class).reduce((a, b) => a + b, 0);
    expect(sumByKind).toBe(after.result.groups.length);
    expect(sumByClass).toBe(after.result.groups.length);
  });
});
