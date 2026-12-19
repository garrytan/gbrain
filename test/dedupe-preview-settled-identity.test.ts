/**
 * Protects: dedupe --preview and the confirm list leave out a group whose members all share one identity, whoever made
 * the link (here a manual entity_identity_link); a group where only some members share one stays, with its `already:` hint.
 * Fails when: the preview keeps listing settled groups and its counts never go down.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runDedupe } from '../src/commands/dedupe.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const s of ['source-b', 'source-c']) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('${s}', '${s}') ON CONFLICT DO NOTHING`);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

async function cliJson(args: string[]) {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try { await runDedupe(engine, [...args, '--json']); } finally { spy.mockRestore(); }
  return JSON.parse(lines.join('\n'));
}

test('a group whose members already share one identity drops out; a partly linked group stays', async () => {
  const put = (slug: string, title: string, github: string, sourceId: string) =>
    engine.putPage(slug, { type: 'person', title, compiled_truth: `${title}.`, timeline: '', frontmatter: { github } } as never, { sourceId });
  for (const s of ['default', 'source-b']) await put('people/alice-example', 'Alice Example', 'alice-example', s);
  for (const s of ['default', 'source-b', 'source-c']) await put('people/bob-example', 'Bob Example', 'bob-example', s);
  const slugsOf = (r: any) => r.groups.map((g: { members: Array<{ slug: string }> }) => g.members[0]!.slug).sort();
  expect(slugsOf(await cliJson(['--preview']))).toEqual(['people/alice-example', 'people/bob-example']);

  for (const s of ['default', 'source-b']) {
    await linkEntityIdentity(engine, { entityId: 'alice-identity', slug: 'people/alice-example', sourceId: s });
    await linkEntityIdentity(engine, { entityId: 'bob-identity', slug: 'people/bob-example', sourceId: s });
  }
  const preview = await cliJson(['--preview']);
  expect(slugsOf(preview)).toEqual(['people/bob-example']);
  expect(Object.values(preview.counts.by_class).reduce((a: number, b) => a + (b as number), 0)).toBe(1);
  const list = await cliJson(['confirm']);
  expect(list.entries.map((e: { members: Array<{ slug: string }>; in_identity?: string[] }) => [e.members[0]!.slug, e.in_identity])).toEqual([['people/bob-example', ['bob-identity']]]);
});
