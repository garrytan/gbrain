/**
 * #8729: a managed sync replace of a page stored in segments, where each write changes only the eof tail row. Shared by
 * the PGLite arm (test/large-pages/segmented-sync-replace-8729.test.ts) and the Postgres arm
 * (test/e2e/segmented-sync-replace-8729-postgres.test.ts).
 *
 * 1. Protects: every replace commits in its own sync run while each write's version prunes the page's segmented history
 *    (versions.segmented_max_per_page 1, so every version prunes and sweeps); the live generation tiles the body; no
 *    staging is left live after a run (the no-op screen aborts the staging its preparation opened, the admitted write
 *    commits its own); a refusal of body_staging_expired records its staging in error_detail, and the run prepares the
 *    page again in the same invocation and commits it.
 * 2. Fails when: the version's prune sweep runs beside the flip (Postgres pipelines the publication's calls), deletes the
 *    tail row the flip just published and the flip refuses body_staging_expired (generation_incomplete), blocking the
 *    source; the screen's staging stays prepared until the idle sweep; or the refusal's error_detail is NULL.
 *    A page's old pieces stop matching: a header-only change then rewrites every chunk row and vector of the page, a screen
 *    stores pieces the write stores again, a page that moves to segments loses its vectors, or a preparation the deadline
 *    stopped never gets through.
 * 3. PGLite runs pipelined calls in order, so only the Postgres arm can interleave the sweep with the flip; both arms
 *    check the staging and error_detail contracts.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { materializeSegmentedBody, segmentChunkWork } from '../../src/core/page-body/ingest.ts';
import { embeddingInputHash } from '../../src/core/embedding-input-hash.ts';
import { embeddingInputContext, embeddingWriteTarget } from '../../src/core/page-state/projections.ts';
import { resetWriteSwitches } from '../../src/core/persistence/switches.ts';
import { buildSegmentedProjection } from '../../src/core/page-body/projection.ts';
import { pageOutline, type PageOutline } from '../../src/core/page-window/window.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { withEnv } from './with-env.ts';
import { withManagedFixtureWrite } from './managed-e2e-fixture-write.ts';
import { conversationBody } from './conversation-page.ts';

const SLUG = 'conversations/chat-example';
const PATH = 'conversations/chat-example.md';

function git(root: string, ...args: string[]): string { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function commit(root: string): void { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'test content'); }

export function defineSegmentedSyncReplaceCases(opts: { getEngine: () => BrainEngine; home: string }): void {
  const env = () => ({ GBRAIN_HOME: opts.home, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });

  async function fixture(name: string, body = conversationBody(2000 * 1024, { seed: 3 }), sync: { noEmbed?: boolean; noExtract?: boolean } = {}, storage: 'segmented' | 'inline' = 'segmented') {
    const engine = opts.getEngine();
    await disposePersistenceConsumer(engine);
    await engine.setConfig('pages.segmented_storage', storage === 'inline' ? 'off' : 'on');
    await engine.setConfig('versions.segmented_max_per_page', '1');
    const sourceId = name;
    const root = join(opts.home, sourceId);
    mkdirSync(join(root, 'conversations'), { recursive: true });
    git(root, 'init', '-q');
    writeFileSync(join(root, PATH), '---\ntype: conversation\ntitle: Chat Example\n---\n\n' + body);
    commit(root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
    await claimWorktree(engine, sourceId, root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    expect(await performManagedSync(engine, { sourceId, noPull: true, ...sync })).toMatchObject({ status: 'first_sync', filesImported: 1 });
    const [page] = await engine.executeRaw<{ id: number; body_storage: string }>('SELECT id, body_storage FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, SLUG]);
    expect(page!.body_storage).toBe(storage);
    return { engine, sourceId, root, pageId: Number(page!.id) };
  }

  async function appendTurn(f: { engine: BrainEngine; sourceId: string; root: string }, n: number) {
    appendFileSync(join(f.root, PATH), '\n\n**alice-example**: another turn number ' + n + ' for the tail.\n\n**bob-example**: reply ' + n + '.');
    commit(f.root);
    return performManagedSync(f.engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
  }

  async function pageState(engine: BrainEngine, pageId: number) {
    const [page] = await engine.executeRaw<{ gen: string; body_bytes: string; covered: string }>(
      'SELECT p.body_generation::text AS gen, p.body_bytes::text AS body_bytes, (SELECT COALESCE(sum(m.byte_len),0)::text FROM page_body_manifest m WHERE m.page_id=p.id AND m.staging_id IS NULL AND m.gen_from<=p.body_generation AND (m.gen_to IS NULL OR m.gen_to>p.body_generation)) AS covered FROM pages p WHERE p.id=$1', [pageId]);
    const [live] = await engine.executeRaw<{ n: string }>("SELECT count(*)::text AS n FROM page_body_stagings WHERE page_id=$1 AND state IN ('open','sealed','prepared')", [pageId]);
    return { generation: Number(page!.gen), bodyBytes: Number(page!.body_bytes), covered: Number(page!.covered), liveStagings: Number(live!.n) };
  }

  /** Rows written behind the coordinator, as an older release left them. */
  async function unmanaged(engine: BrainEngine, write: () => Promise<unknown>) {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try { await write(); } finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
  }

  /** The manifest as releases before `outline.fenceOpener` stored it. */
  const storedBeforeFenceOpener = (f: { engine: BrainEngine; pageId: number }) => unmanaged(f.engine, async () => {
    const rows = await f.engine.executeRaw("UPDATE page_body_manifest SET entry_state = entry_state #- '{outline,fenceOpener}' WHERE page_id=$1 AND entry_state->'outline' ? 'fenceOpener' RETURNING 1", [f.pageId]);
    expect(rows.length).toBeGreaterThan(1);
  });

  /** A vector with its recorded input on every chunk row of the page. */
  async function embedAll(f: { engine: BrainEngine; pageId: number }) {
    const [page] = await f.engine.executeRaw<{ title: string; mode: string | null; generation: string | null }>('SELECT title, contextual_retrieval_mode AS mode, corpus_generation AS generation FROM pages WHERE id=$1', [f.pageId]);
    const target = await embeddingWriteTarget(f.engine);
    const provenance = embeddingInputContext(target, page!.title, page!.generation, []);
    const rows = await f.engine.executeRaw<{ id: number; chunk_text: string; chunk_source: string }>('SELECT id, chunk_text, chunk_source FROM content_chunks WHERE page_id=$1', [f.pageId]);
    const vector = '[' + Array.from({ length: target.column.dimensions }, () => '0.1').join(',') + ']';
    await unmanaged(f.engine, () => f.engine.executeRaw(`UPDATE content_chunks c SET embedding=$1::vector, model=$2, embedded_at=now(), embedded_text_hash=md5(c.chunk_text), embedding_pending_since=NULL, embedding_input_hash=u.hash
      FROM unnest($3::int[], $4::text[]) AS u(id, hash) WHERE c.id=u.id`, [vector, target.provenanceModel, rows.map(row => row.id), rows.map(row => embeddingInputHash(provenance, page!.mode === 'title' ? 'title' : 'none', row))]));
  }

  const chunkRows = async (f: { engine: BrainEngine; pageId: number }) => (await f.engine.executeRaw<{ id: number; embedded: boolean }>(
    'SELECT id, embedding IS NOT NULL AS embedded FROM content_chunks WHERE page_id=$1 ORDER BY id', [f.pageId])).map(row => ({ id: Number(row.id), embedded: row.embedded }));

  const chunkTexts = (f: { engine: BrainEngine; pageId: number }) => f.engine.executeRaw<{ text: string; embedded: boolean }>(
    "SELECT chunk_source || E'\\n' || chunk_text AS text, embedding IS NOT NULL AS embedded FROM content_chunks WHERE page_id=$1 ORDER BY chunk_index", [f.pageId]);

  /** One sync of the file after `edit`, with the chunk batches and chunk rows its preparations stored. */
  async function syncEdit(f: { engine: BrainEngine; sourceId: string; root: string }, edit: (file: string) => string) {
    writeFileSync(join(f.root, PATH), edit(readFileSync(join(f.root, PATH), 'utf8')));
    commit(f.root);
    const before = { ...segmentChunkWork };
    const result = await performManagedSync(f.engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
    return { result, batches: segmentChunkWork.batches - before.batches, chunks: segmentChunkWork.chunks - before.chunks };
  }
  const makePrivate = (file: string) => file.replace('title: Chat Example\n', 'title: Chat Example\nvisibility: private\n');
  const visibility = async (f: { engine: BrainEngine; pageId: number }) =>
    (await f.engine.executeRaw<{ v: string | null }>("SELECT frontmatter->>'visibility' AS v FROM pages WHERE id=$1", [f.pageId]))[0]!.v;

  test('a header-only change keeps every chunk row and vector, on a page an older release stored too', async () => withEnv(env(), async () => {
    const f = await fixture('header-only', undefined, { noEmbed: true, noExtract: true });
    await embedAll(f);
    await storedBeforeFenceOpener(f);
    const before = await chunkRows(f);
    expect(before.every(row => row.embedded)).toBe(true);
    const { result, batches } = await syncEdit(f, makePrivate);
    expect(result.status).toBe('synced');
    expect(await visibility(f)).toBe('private');
    expect(batches).toBe(0);
    expect(await chunkRows(f)).toEqual(before);
    const state = await pageState(f.engine, f.pageId);
    expect(state.covered).toBe(state.bodyBytes);
  }), 600_000);

  test('a header-only change on a 12 MB page an older release stored finishes inside the default two-minute budget and keeps all its text', async () => withEnv(env(), async () => {
    const f = await fixture('header-only-12mb', conversationBody(12 * 1024 * 1024, { seed: 7 }), { noEmbed: true, noExtract: true });
    // A create this large is chunked after its commit; the change comes to a page that is indexed.
    await buildSegmentedProjection(f.engine, { sourceId: f.sourceId, slug: SLUG });
    await embedAll(f);
    await storedBeforeFenceOpener(f);
    const rows = await chunkRows(f), text = await materializeSegmentedBody(f.engine, f.pageId, f.sourceId);
    expect(Buffer.byteLength(text.compiled_truth) + Buffer.byteLength(text.timeline)).toBeGreaterThanOrEqual(12 * 1024 * 1024);
    expect(await f.engine.getConfig('persistence.sync_preparation_ms')).toBeNull();
    const started = Date.now();
    const { result, batches } = await syncEdit(f, makePrivate);
    expect(Date.now() - started).toBeLessThan(120_000);
    expect(result.status).toBe('synced');
    expect(await visibility(f)).toBe('private');
    const after = await materializeSegmentedBody(f.engine, f.pageId, f.sourceId);
    expect(after.compiled_truth === text.compiled_truth && after.timeline === text.timeline).toBe(true);
    expect(batches).toBe(0);
    expect(await chunkRows(f)).toEqual(rows);
    expect(await f.engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id=$1 AND (state='failed' OR preparation_attempts > 0)`, [f.sourceId])).toEqual([]);
  }), 900_000);

  test('a text change stores each changed piece once and leaves the others in place', async () => withEnv(env(), async () => {
    const f = await fixture('changed-once', undefined, { noEmbed: true, noExtract: true });
    await storedBeforeFenceOpener(f);
    const before = new Set((await chunkRows(f)).map(row => row.id));
    const { result, batches, chunks } = await syncEdit(f, file => file + '\n\n**alice-example**: one more turn for the tail.');
    expect(result.status).toBe('synced');
    const fresh = (await chunkRows(f)).filter(row => !before.has(row.id)).length;
    expect(batches).toBe(1);
    expect(chunks).toBe(fresh);
    expect(fresh).toBeGreaterThan(0);
    expect(fresh).toBeLessThan(before.size / 2);
  }), 600_000);

  test('a page that moves from inline storage to segments keeps the vectors of its unchanged text', async () => withEnv(env(), async () => {
    const f = await fixture('promotion', conversationBody(1500 * 1024, { seed: 3 }), { noEmbed: true, noExtract: true }, 'inline');
    await embedAll(f);
    const texts = new Set((await chunkTexts(f)).map(row => row.text));
    await f.engine.setConfig('pages.segmented_storage', 'on');
    const { result } = await syncEdit(f, makePrivate);
    expect(result.status).toBe('synced');
    const [page] = await f.engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id=$1', [f.pageId]);
    expect(page!.body_storage).toBe('segmented');
    // Each segment is chunked from its own start, so a chunk whose text differs from every old one is new text.
    const rows = await chunkTexts(f), kept = rows.filter(row => texts.has(row.text));
    expect(kept.length).toBeGreaterThan(rows.length / 2);
    expect(rows.filter(row => row.embedded !== texts.has(row.text))).toEqual([]);
  }), 600_000);

  test('a write whose first preparation the deadline stopped gets through on the next one', async () => withEnv(env(), async () => {
    const f = await fixture('stopped-once', undefined, { noEmbed: true, noExtract: true });
    await embedAll(f);
    await storedBeforeFenceOpener(f);
    const before = await chunkRows(f);
    await f.engine.setConfig('persistence.sync_preparation_ms', '15000');
    resetWriteSwitches();
    let stopped = 0;
    installFaultHook(async point => {
      if (point !== 'segmented:texts_staged' || stopped > 0) return;
      stopped++;
      await new Promise(resolve => setTimeout(resolve, 17_000));
    });
    let edited: Awaited<ReturnType<typeof syncEdit>>;
    try { edited = await syncEdit(f, makePrivate); } finally {
      installFaultHook(undefined);
      await f.engine.unsetConfig('persistence.sync_preparation_ms');
      resetWriteSwitches();
    }
    expect(stopped).toBe(1);
    expect(edited.result.status).toBe('synced');
    expect(edited.batches).toBe(0);
    expect((await f.engine.executeRaw<{ state: string }>('SELECT DISTINCT state FROM persistence_requests WHERE source_id=$1', [f.sourceId])).map(row => row.state)).toEqual(['committed']);
    expect(await visibility(f)).toBe('private');
    expect(await chunkRows(f)).toEqual(before);
  }), 600_000);

  test('sync preserves impossible dates in prose without indexing them as days (#11570)', async () => withEnv(env(), async () => {
    const body = '# Example\nThe parser accepted 2026-02-31.\n\n# Dates\n2024-02-29 and 2024-03-01.\n\n# Log\n'
      + 'A line of ordinary text.\n'.repeat(45_000) + 'Another typo: 2026-09-31.';
    const { engine, pageId, sourceId } = await fixture('dates-11570', body, { noEmbed: true, noExtract: true });
    const stored = await materializeSegmentedBody(engine, pageId, sourceId);
    expect(stored.compiled_truth === body).toBe(true);
    const rows = await engine.executeRaw(`SELECT date_min::text, date_max::text FROM page_body_manifest
      WHERE page_id=$1 AND staging_id IS NULL AND gen_to IS NULL AND (date_min IS NOT NULL OR date_max IS NOT NULL)`, [pageId]);
    expect(rows).toEqual([{ date_min: '2024-02-29', date_max: '2024-03-01' }]);
    const remote = { remote: true, transport: 'stdio', sourceId } as const;
    const result = await dispatchToolCall(engine, 'get_page', { slug: SLUG, body: 'outline' }, remote);
    const { outline } = JSON.parse(result.content[0]!.text) as { outline: PageOutline };
    expect(outline.entries).toEqual(pageOutline(Buffer.from(body)).entries);
    expect(outline.entries.map(e => [e.date_min, e.date_max])).toEqual([
      [undefined, undefined], ['2024-02-29', '2024-03-01'], [undefined, undefined],
    ]);
    const window = await dispatchToolCall(engine, 'get_page', { slug: SLUG, body: 'window', bytes: { offset: 0, length: 128 } }, remote);
    expect(JSON.parse(window.content[0]!.text).window.text).toContain('The parser accepted 2026-02-31.');
  }), 120_000);

  test('each tail-only replace commits in its own run while every version prunes, and leaves no staging live', async () => withEnv(env(), async () => {
    const f = await fixture('replace-8729');
    let generation = (await pageState(f.engine, f.pageId)).generation;
    const liveAfterRun: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const result = await appendTurn(f, n);
      expect(result.failures).toBeUndefined();
      expect(result.status).toBe('synced');
      const state = await pageState(f.engine, f.pageId);
      expect(state.generation).toBe(generation + 1);
      expect(state.covered).toBe(state.bodyBytes);
      liveAfterRun.push(state.liveStagings);
      generation = state.generation;
    }
    expect(await f.engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id=$1 AND state='failed'", [f.sourceId])).toEqual([]);
    expect(liveAfterRun).toEqual([0, 0, 0]);
  }), 600_000);

  test('a body_staging_expired refusal records its staging in error_detail and the run prepares the page again', async () => withEnv(env(), async () => {
    const f = await fixture('expired-8729');
    let expired: string | null = null;
    installFaultHook(async point => {
      if (point !== 'segmented:chunks_staged' || expired !== null) return;
      const running = await f.engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id=$1 AND state='running'", [f.sourceId]);
      if (!running.length) return;
      const [row] = await withManagedFixtureWrite(f.engine, [f.sourceId], tx => tx.executeRaw<{ id: string }>(
        "UPDATE page_body_stagings SET state='expired' WHERE page_id=$1 AND state IN ('open','sealed','prepared') RETURNING id::text AS id", [f.pageId]));
      expired = row?.id ?? null;
    });
    let result: Awaited<ReturnType<typeof appendTurn>>;
    try { result = await appendTurn(f, 1); } finally { installFaultHook(undefined); }
    expect(expired).not.toBeNull();
    expect(result.status).toBe('synced');
    const [failed] = await f.engine.executeRaw<{ error_code: string; error_detail: Record<string, unknown> | null }>(
      "SELECT error_code, error_detail FROM persistence_requests WHERE source_id=$1 AND state='failed'", [f.sourceId]);
    expect(failed?.error_code).toBe('body_staging_expired');
    expect(failed?.error_detail).toMatchObject({ origin: 'body_staging', staging: { staging_id: expired, state: 'expired' } });
    const state = await pageState(f.engine, f.pageId);
    expect(state.covered).toBe(state.bodyBytes);
    expect(state.liveStagings).toBe(0);
  }), 600_000);
}
