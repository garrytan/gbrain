/**
 * Real Postgres E2E regression test for large-page shrink & force-overwrite
 * guard under configured mcp.inline_body_bytes (< 256 KB and > 256 KB).
 */
import { describe, expect, test as bunTest } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { DEFAULT_INLINE_BODY_BYTES, INLINE_BODY_BYTES_KEY } from '../../src/core/ops/get-page-body.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { _resetWriteThroughCacheForTest } from '../../src/core/write-through.ts';

const d = hasDatabase() ? describe : describe.skip;
let engine: PostgresEngine;
let root: string;
let registration: LocalRegistration;
const config = { engine: 'postgres' as const, embedding_disabled: true };

function makeMarkdownPage(title: string, targetBytes: number, marker = 'v1'): string {
  const line = `- 2026-06-15 ${marker} record for acme-example with alice-example reviewing roadmap notes\n`;
  const count = Math.max(1, Math.ceil(targetBytes / Buffer.byteLength(line, 'utf8')));
  return serializeMarkdown({}, `# ${title}\n\n` + line.repeat(count), '', { type: 'note', title, tags: ['example'] });
}

function test(name: string, run: () => Promise<void>) {
  bunTest(name, async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'gbrain-lpg-pg-'));
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine;
    root = join(fixtureDir, 'brain');
    mkdirSync(root);
    resetGateway();
    _resetWriteThroughCacheForTest();
    try {
      await withEnv({ GBRAIN_HOME: join(fixtureDir, 'home') }, async () => {
        await engine.setConfig('sync.repo_path', root);
        await engine.setConfig('pages.segmented_storage', 'off');
        await claimWorktree(engine, 'default', root);
        registration = await registerLocalWriter(engine, 'stdio', {
          sourceIds: ['default'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['notes'],
        });
        try { await run(); } finally { await disposePersistenceConsumer(engine); }
      });
    } finally {
      resetGateway();
      _resetWriteThroughCacheForTest();
      await pg.close();
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 60_000);
}

async function dispatch(name: string, params: Record<string, unknown>) {
  const response = await withVerifiedLocalRegistration(engine, registration, () => dispatchToolCall(engine, name, params, {
    remote: true,
    config,
    sourceId: 'default',
    auth: { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default', boundSlugPrefixes: ['notes'] },
    logger: { info() {}, warn() {}, error() {} },
  }));
  return { response, payload: JSON.parse((response.content[0] as { text: string }).text) };
}

async function requestCountFor(slug: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests WHERE slug = $1', [slug]);
  return Number(rows[0]?.n ?? 0);
}

d('Postgres large-page guard threshold enforcement', () => {
  test('lowered mcp.inline_body_bytes enforces admission and prepare guards across put_page, force, and put_pages', async () => {
    const threshold = 4096;
    const slug = 'notes/pg-lowered-threshold';
    const siblingSlug = 'notes/pg-sibling-ok';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(threshold));

    const original = makeMarkdownPage('Postgres lowered threshold', 20_000, 'v1');
    const created = await dispatch('put_page', { slug, content: original, request_id: randomUUID() });
    expect(created.response.isError).not.toBe(true);
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const beforeReqs = await requestCountFor(slug);

    // 1. get_page returns windowed read
    const read = await dispatch('get_page', { slug });
    expect(read.response.isError).not.toBe(true);
    expect(read.payload.compiled_truth).toBeUndefined();
    expect(typeof read.payload.window?.text).toBe('string');

    // 2. put_page writing back truncated window refuses at admission with active threshold
    const shrunk = await dispatch('put_page', {
      slug,
      content: '---\ntype: note\ntitle: Truncated\n---\n\nOnly window.\n',
      expected_revision: snap.revision,
      request_id: randomUUID(),
    });
    expect(shrunk.response.isError).toBe(true);
    expect(shrunk.payload.code).toBe('page_shrink_refused');
    expect(shrunk.payload.message).toContain(String(threshold));
    expect(JSON.parse(shrunk.payload.detail ?? '{}')).toMatchObject({ inline_body_bytes: threshold });
    expect(await requestCountFor(slug)).toBe(beforeReqs);

    // 3. put_page with force: true without expected_revision refuses at admission without queueing
    const forced = await dispatch('put_page', {
      slug,
      content: original,
      force: true,
      request_id: randomUUID(),
    });
    expect(forced.response.isError).toBe(true);
    expect(forced.payload.code).toBe('revision_required');
    expect(forced.payload.message).toContain(String(threshold));
    expect(JSON.parse(forced.payload.detail ?? '{}')).toMatchObject({ inline_body_bytes: threshold });
    expect(await requestCountFor(slug)).toBe(beforeReqs);

    // 4. put_pages refuses truncated large page at admission while committing healthy sibling
    const batch = await dispatch('put_pages', {
      request_id: randomUUID(),
      pages: [
        { slug, content: '---\ntype: note\ntitle: Truncated\n---\n\nWindow text.\n', expected_revision: snap.revision },
        { slug: siblingSlug, content: '---\ntype: note\ntitle: Sibling\n---\n\nSibling ok.\n' },
      ],
    });
    expect(batch.response.isError).not.toBe(true);
    expect(batch.payload.state).toBe('partial');
    expect(batch.payload.pages[0]).toMatchObject({ slug, state: 'refused', error: { code: 'page_shrink_refused' } });
    expect(batch.payload.pages[0].error.message).toContain(String(threshold));
    expect(batch.payload.pages[1]).toMatchObject({ slug: siblingSlug, state: 'committed' });
    expect(await requestCountFor(slug)).toBe(beforeReqs);

    // 5. Frontmatter-padded shrink caught at preparation
    const padded = serializeMarkdown({ padding: 'p'.repeat(12_000) }, 'Short body.', '', { type: 'note', title: 'Padded', tags: [] });
    const prepRefused = await dispatch('put_page', {
      slug,
      content: padded,
      expected_revision: snap.revision,
      request_id: randomUUID(),
    });
    expect(prepRefused.response.isError).toBe(true);
    expect(prepRefused.payload.code).toBe('page_shrink_refused');
    expect(prepRefused.payload.message).toContain(String(threshold));
    expect((await engine.getPage(slug))!.compiled_truth).toBe(snap.page.compiled_truth);

    // 6. Legitimate non-truncated replacement commits cleanly
    const updated = await dispatch('put_page', {
      slug,
      content: original.replace('v1', 'v2-postgres'),
      expected_revision: snap.revision,
      request_id: randomUUID(),
    });
    expect(updated.response.isError).not.toBe(true);
    expect((await engine.getPage(slug))!.compiled_truth).toContain('v2-postgres');
  });

  test('raised mcp.inline_body_bytes above 256 KB preserves the 256 KB safety floor on Postgres', async () => {
    const slug = 'notes/pg-raised-floor';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(DEFAULT_INLINE_BODY_BYTES * 2));
    const overDefault = makeMarkdownPage('Postgres raised floor', DEFAULT_INLINE_BODY_BYTES + 32_000, 'v1');
    const created = await dispatch('put_page', { slug, content: overDefault, request_id: randomUUID() });
    expect(created.response.isError).not.toBe(true);
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

    const shrunk = await dispatch('put_page', {
      slug,
      content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n',
      expected_revision: snap.revision,
      request_id: randomUUID(),
    });
    expect(shrunk.response.isError).toBe(true);
    expect(shrunk.payload.code).toBe('page_shrink_refused');
    expect(shrunk.payload.message).toContain(String(DEFAULT_INLINE_BODY_BYTES));
    expect(JSON.parse(shrunk.payload.detail ?? '{}')).toMatchObject({ inline_body_bytes: DEFAULT_INLINE_BODY_BYTES });

    const forced = await dispatch('put_page', { slug, content: overDefault, force: true, request_id: randomUUID() });
    expect(forced.response.isError).toBe(true);
    expect(forced.payload.code).toBe('revision_required');
    expect(forced.payload.message).toContain(String(DEFAULT_INLINE_BODY_BYTES));
  });
});
