/**
 * 1. Protects: a purge of a page on the Rust engine leaves no secret store occurrence and no sealed original of it behind,
 *    including an occurrence recorded under the slug the page had before a rename.
 * 2. Fails when: the Rust member `listPageSecretOccurrences` answers no occurrences for a page that holds some (the purge reads
 *    the page's occurrences before its rows go, because deleting the page clears the page id that finds a stale-slug one),
 *    so an occurrence or a sealed original outlives the purge.
 * 3. Existing coverage: test/secret-store-purge.test.ts runs the cascade through raw SQL on PGLite and Postgres;
 *    test/purge-slug-stores-rust-secret-counts.test.ts mocks the member, so it cannot see what the store does.
 * 4. Real seam: the member, the batch hard delete and the sweep's own call order (persistence/purge-slug-stores.ts) on a
 *    real Rust engine with the typed secret store members; no mock. (delete_page --purge and the tombstone expiry are refused on this engine until the chunk members are served, so the sweep's own
 *    call order stands in for them.)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { pageSecretOccurrences, scrubPurgedSlugStores } from '../src/core/persistence/purge-slug-stores.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { occurrencesOf, recordOccurrence, seal } from '../src/core/secret-store/store.ts';
import { SECRET_STORE_KEY_ENV } from '../src/core/secret-store/keyring.ts';
import { rustArmRequested, openRustBrain, removeBrainDir, type RustBrainDir } from './engine-parity/rust-arm.ts';

const SRC = 'default';
const rustTest = test.skipIf(!rustArmRequested());
const value = (tag: string) => ['ghp', tag.padEnd(36, 'Q')].join('_');

let brain: RustBrainDir;
let savedKey: string | undefined;
beforeAll(async () => {
  savedKey = process.env[SECRET_STORE_KEY_ENV];
  process.env[SECRET_STORE_KEY_ENV] = Buffer.alloc(32, 7).toString('base64');
  if (rustArmRequested()) brain = await openRustBrain();
}, 120_000);
afterAll(async () => {
  if (savedKey === undefined) delete process.env[SECRET_STORE_KEY_ENV]; else process.env[SECRET_STORE_KEY_ENV] = savedKey;
  if (!brain) return;
  await disposePersistenceConsumer(brain.engine).catch(() => undefined);
  await brain.engine.disconnect().catch(() => undefined);
  removeBrainDir(brain.dir);
});

/** A page holding secrets: `only` is sealed for it alone, `shared` also on `other`. One occurrence of `only` is recorded under the slug the page had before a rename. */
async function renamedPageWithSecrets() {
  const engine = brain.engine;
  const before = `notes/before-${randomUUID().slice(0, 6)}`, after = `notes/after-${randomUUID().slice(0, 6)}`, other = `notes/other-${randomUUID().slice(0, 6)}`;
  await engine.putPage(before, { type: 'note', title: 'Deploy', compiled_truth: 'Deploy notes.', frontmatter: {} }, { sourceId: SRC });
  await engine.putPage(other, { type: 'note', title: 'Other', compiled_truth: 'Other notes.', frontmatter: {} }, { sourceId: SRC });
  const page = await engine.getPage(before, { sourceId: SRC });
  const only = (await seal(engine, { sourceId: SRC, rule: 'github_token', value: value(`only${randomUUID().slice(0, 6)}`) })).id;
  const shared = (await seal(engine, { sourceId: SRC, rule: 'github_token', value: value(`shared${randomUUID().slice(0, 6)}`) })).id;
  const record = (entryId: string, slug: string, pageId?: number) => recordOccurrence(engine, { entryId, sourceId: SRC, slug, pageId, field: 'compiled_truth', origin: 'repair' });
  await record(only, before, page!.id);
  await record(shared, before, page!.id);
  await record(shared, other);
  await engine.updateSlug(before, after, { sourceId: SRC });
  // Recorded after the rename, under the old slug, bound to the page: the occurrence only its page id finds.
  await record(only, before, page!.id);
  return { engine, before, after, other, only, shared, pageId: page!.id };
}

async function expectNothingLeft(w: Awaited<ReturnType<typeof renamedPageWithSecrets>>) {
  expect(await w.engine.getPage(w.after, { sourceId: SRC, includeDeleted: true })).toBeNull();
  expect(await occurrencesOf(w.engine, w.only)).toEqual([]);
  expect(await w.engine.readSecretEntry(w.only)).toBeNull();
  expect((await occurrencesOf(w.engine, w.shared)).map(o => o.slug)).toEqual([w.other]);
  expect(await w.engine.readSecretEntry(w.shared)).not.toBeNull();
  expect(await w.engine.countUnreferencedSecretEntries()).toBe(0);
}

describe('a page purge on the Rust engine and the secret store', () => {
  rustTest('listPageSecretOccurrences names the page-level occurrences of a page, whatever slug they were recorded under', async () => {
    const w = await renamedPageWithSecrets();
    const found = await w.engine.listPageSecretOccurrences([w.pageId]);
    expect(found.map(o => o.page_id)).toEqual([w.pageId, w.pageId, w.pageId]);
    expect(await w.engine.listPageSecretOccurrences([])).toEqual([]);
    await w.engine.deletePages([w.after], { sourceId: SRC });
  }, 120_000);

  rustTest('a batch hard delete of a renamed page that holds a secret leaves no occurrence and no sealed original', async () => {
    const w = await renamedPageWithSecrets();
    await w.engine.deletePages([w.after], { sourceId: SRC });
    await expectNothingLeft(w);
  }, 120_000);

  rustTest('the purge sweep order (read the occurrences, delete the page, scrub the slug stores) leaves no occurrence and no sealed original', async () => {
    const w = await renamedPageWithSecrets();
    const secrets = await pageSecretOccurrences(w.engine, [w.pageId]);
    await w.engine.deletePage(w.after, { sourceId: SRC });
    await scrubPurgedSlugStores(w.engine, SRC, [w.after], { secretOccurrences: secrets.map(o => o.id), pageIds: [w.pageId] });
    await expectNothingLeft(w);
  }, 120_000);
});
