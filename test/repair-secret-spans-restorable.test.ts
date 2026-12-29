/**
 * `gbrain repair secret-spans` keeps every original restorable and leaves the text beside a credential alone.
 *
 * 1. A second repair, with more rules, never changes a marker the first one wrote, so `gbrain secrets restore` puts
 *    every original back in any order.
 * 2. A rule's match around a key (`https://user:<key>@`) leaves small parts such as `@`. They are replaced where they
 *    stand, never in the page's retained versions, and a search chunk that only holds the same characters keeps its row
 *    and its vector.
 *
 * Runs on PGLite, and on Postgres when DATABASE_URL is set. Credentials are synthetic and assembled at runtime.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { copySpans, redactFields, resolveSecretRules } from '../src/core/secret-spans.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const githubToken = () => ['ghp', randomBytes(18).toString('hex')].join('_');
const GITHUB = githubToken();
const STORED = /<REDACTED:[a-z0-9_]+:ss_[0-9a-f]{12}>/g;
const url = (scheme: string, login: string, rest: string) => `${scheme}:${'//'}${login}@${rest}`;
const logger = { info() {}, warn() {}, error() {} };

const home = mkdtempSync(join(tmpdir(), 'gbrain-restorable-'));
const engines: Array<{ name: string; engine: BrainEngine; close(): Promise<void> }> = [];

beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
  resetGateway();
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) =>
    ({ embeddings: values.map((_, k) => Array.from({ length: 1536 }, (_, i) => i === k ? 1 : 0)), usage: { tokens: values.length } })) as never);
  const backends = testBackends();
  if (backends.includes('pglite')) {
    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    engines.push({ name: 'pglite', engine: lite, close: () => lite.disconnect() });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push({ name: 'postgres', engine: pg.engine, close: pg.close });
  }
}), 120_000);
afterAll(async () => {
  __setEmbedTransportForTests(null);
  resetGateway();
  for (const { close } of engines) await close();
  rmSync(home, { recursive: true, force: true });
});

const save = (engine: BrainEngine, slug: string, body: string, noEmbed = true) =>
  importFromContent(engine, slug, `---\ntype: note\ntitle: access notes\n---\n\n${body}\n`, { noEmbed, sourceId: 'default' });
const read = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;

async function repair(engine: BrainEngine, slug: string, rules?: string[]): Promise<void> {
  const scope = await resolveRepairScope(engine, 'default');
  const run = async (apply: boolean, expect?: string) => (await repairRunner(engine, { apply, noEmbed: true, logger }))
    .run('secret-spans', scope, { explicit: true, sourceFlag: 'default', slugs: [slug], ...(rules ? { rules } : {}), ...(expect ? { expect } : {}) });
  await run(true, (await run(false)).preview_hash);
}

describe('repair secret-spans keeps originals restorable', () => {
  for (const order of ['oldest', 'newest'] as const) test(`repairing twice with more rules, then restoring every entry ${order} first, gives the page back byte for byte`, () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const slug = `notes/round-trip-${order}`, key = githubToken(), password = ['Super', 'Secret', order, '99!'].join('');
      await save(engine, slug, [`token ${key}`, `API_KEY=${key}`, `db ${url('postgres', `admin:${key}`, 'db1.example.com/prod2')}`,
        `web ${url('https', `user:${password}`, 'api.example/v1')}`, 'Nothing else changes: db1.example.com/prod2.'].join('\n\n'));
      const original = await read(engine, slug);
      await repair(engine, slug);
      const once = await read(engine, slug);
      expect(once.includes(key) || once.includes(password), name).toBe(false);
      await repair(engine, slug, ['bearer', 'db_url_credentials', 'github_token', 'high_entropy_assignment', 'labeled_credential', 'url_credentials']);
      const twice = await read(engine, slug);
      const markers = twice.match(STORED)!;
      expect(markers, name).toEqual(expect.arrayContaining(once.match(STORED)!));
      expect(twice.replace(STORED, ''), name).not.toMatch(/REDACTED|ss_/);
      const ids = [...new Set(markers.map(marker => marker.slice(-16, -1)))];
      const created = await engine.executeRaw<{ id: string }>('SELECT id FROM secret_store WHERE id=ANY($1::text[]) ORDER BY created_at, id', [ids]);
      for (const { id } of order === 'oldest' ? created : created.reverse()) await applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test');
      expect(await read(engine, slug), name).toBe(original);
    }
  }), 120_000);

  test('retained versions keep their ordinary text, and a chunk without the key keeps its row and its vector', () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const slug = 'notes/beside-a-key';
      const older = `Ask alice@example.com, read ${'https://'}docs.example/setup or .example.com/v1/health. ${Array.from({ length: 400 }, (_, i) => `Step ${i} of the onboarding is for bob${i}@example.com.`).join(' ')}`;
      await save(engine, slug, older);
      await engine.createVersion(slug, { sourceId: 'default' });
      await save(engine, slug, `${older}\n\n## Access\n\nAuthorization: Bearer ${GITHUB}.example.com/v1/health\n\ngit clone ${url('https', `x:${GITHUB}`, 'git.example/a/b')}`, false);
      await engine.createVersion(slug, { sourceId: 'default' });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id='default' AND slug=$1`, [slug]);
      const versions = async () => (await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM page_versions WHERE page_id=$1 ORDER BY id', [page!.id])).map(row => row.body);
      const chunks = () => engine.executeRaw<{ id: number; text: string; vector: string | null }>('SELECT id, chunk_text AS text, embedding::text AS vector FROM content_chunks WHERE page_id=$1 ORDER BY chunk_index', [page!.id]);
      const before = await versions(), untouched = (await chunks()).filter(chunk => !chunk.text.includes(GITHUB));
      expect(before.some(body => body.trim() === older), name).toBe(true);
      expect(untouched.some(chunk => chunk.text.includes('@') && chunk.vector), name).toBe(true);

      await repair(engine, slug);

      const after = await versions();
      expect(after.filter(body => body.includes('alice@example.com')).length, name).toBe(before.length);
      after.forEach((body, i) => { if (!before[i]!.includes(GITHUB)) expect(body, name).toBe(before[i]!); else expect(body, name).not.toContain(GITHUB); });
      expect(await read(engine, slug), name).toStartWith(older);
      const kept = await chunks();
      for (const chunk of untouched) expect(kept.find(row => row.text === chunk.text)?.vector ?? null, name).toBe(chunk.vector);
    }
  }), 120_000);
});

describe('planning around stored markers', () => {
  const marker = `<REDACTED:github_token:ss_${'0123456789ab'}>`;
  const broad = resolveSecretRules(['db_url_credentials', 'high_entropy_assignment', 'labeled_credential', 'url_credentials']);

  test('no rule claims a marker or any part of one', () => {
    for (const text of [`token ${marker}`, `API_KEY="${marker}"`, `password: ${marker}`, url('postgres', `user:${marker}`, 'host/db'), url('https', marker, 'github.com/a/b')]) {
      const [result] = redactFields([{ key: 'compiled_truth', text }], broad);
      expect({ text, proven: result!.proven, kept: result!.next.includes(marker) }).toEqual({ text, proven: true, kept: true });
    }
  });

  test('a value that also stands in a marker is replaced around it, never in it', () => {
    const value = '0123456789ab', text = `${marker} ${value} ${marker}`;
    expect(copySpans(text, [], new Map([[value, 'high_entropy_assignment']]))).toEqual([{ start: marker.length + 1, end: marker.length + 1 + value.length, rule: 'high_entropy_assignment' }]);
  });
});
