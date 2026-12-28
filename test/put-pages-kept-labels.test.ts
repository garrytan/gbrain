import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { importFromContent } from '../src/core/import-file.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
const sourceId = 'default';
const slug = 'notes/guarded';
const content = (visibility: string, body: string) =>
  `---\ntitle: Guarded\ntype: note\nvisibility: ${visibility}\n---\n\n${body}\n`;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

test('a batch write and its status report the retained labels and trust proposal on the affected page', async () => {
  await importFromContent(engine, slug, content('private', 'Original entry.'), { sourceId, noEmbed: true });
  await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
    tx.executeRaw("UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2", [sourceId, slug])));
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  const request_id = randomUUID();
  const batch = async (params: Record<string, unknown>) => {
    const response = await dispatchToolCall(engine, 'put_pages', { request_id, ...params }, {
      remote: false, sourceId, config: { engine: 'pglite', embedding_disabled: true },
    });
    expect(response.isError ?? false).toBe(false);
    return JSON.parse(response.content[0]!.text).pages;
  };
  const pages = await batch({ pages: [
    { slug, expected_revision: snapshot!.revision, content: content('world', 'Revised entry.') },
    { slug: 'notes/plain', content: 'An ordinary new page.' },
  ] });
  expect((await engine.getPage(slug, { sourceId }))?.frontmatter.visibility).toBe('private');
  expect(pages[0]).toMatchObject({ slug, state: 'committed', privacy_labels_kept: { keys: ['visibility'] } });
  const ref = pages[0].privacy_labels_kept.proposal_ref;
  expect(ref).toMatch(/^tp\d+$/);
  expect(pages[0].trust_lowered).toEqual({ proposal_ref: ref });
  expect(pages[1]).toMatchObject({ slug: 'notes/plain', state: 'committed' });
  expect(pages[1]).not.toHaveProperty('privacy_labels_kept');
  expect(pages[1]).not.toHaveProperty('trust_lowered');
  expect(await batch({})).toEqual(pages);
}, 30_000);
