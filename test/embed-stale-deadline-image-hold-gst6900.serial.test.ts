/**
 * GST-6900: `gbrain embed --stale` shared deadline, fair text priority,
 * deterministic content-specific HTTP 400 non-retry + per-content-hash hold,
 * non-quarantine of generic HTTP 400s, untouched originals, and privacy-safe
 * bounded diagnostics.
 *
 * Dual-engine: runs on PGLite and, when DATABASE_URL is set, real PostgreSQL 16.
 * Zero live provider calls: all text/multimodal endpoints are synthetic stubs ($0).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { embedStaleImages } from '../src/core/embed-stale-images.ts';
import { importFromContent, importImageFile } from '../src/core/import-file.ts';
import { runEmbed } from '../src/commands/embed.ts';
import {
  __setEmbedTransportForTests,
  configureGateway,
  embedMultimodal,
  embedMultimodalSafe,
  resetGateway,
} from '../src/core/ai/gateway.ts';
import { AIConfigError, AITransientError } from '../src/core/ai/errors.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const CORRUPT_BYTES = Buffer.from('not-a-valid-png-synthetic-corrupt-image-payload-bytes');
const REPAIRED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const SENTINEL_PAYLOAD_B64 = Buffer.from('SYNTHETIC_SENTINEL_IMAGE_PAYLOAD_BYTES_9911').toString('base64');
const SENTINEL_BYTES = Buffer.from(SENTINEL_PAYLOAD_B64, 'base64');

const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'gbrain-gst6900-'));
const backends: Array<{ name: string; engine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;
const origFetch = globalThis.fetch;

const baseEnv = {
  GBRAIN_HOME: home,
  GBRAIN_EMBEDDING_MULTIMODAL: 'true',
  GBRAIN_EMBEDDING_IMAGE_OCR: 'false',
};

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
}

async function seedUnmanagedSource(
  engine: BrainEngine,
  files: Record<string, Buffer>,
  textPages: Record<string, string> = {},
  dirLabel = 'src',
) {
  const sourceId = `u${randomUUID().replace(/-/g, '').slice(0, 18)}`;
  const root = join(home, `${dirLabel}-${sourceId}`);
  mkdirSync(root, { recursive: true });
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
  for (const [relPath, body] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
    const slug = relPath.replace(/\\/g, '/').toLowerCase();
    if (body.byteLength === 0) {
      await engine.putPage(slug, {
        type: 'image', page_kind: 'image', title: slug, compiled_truth: '', timeline: '',
        frontmatter: { mime_type: 'image/png', bytes: 0 }, source_path: relPath, content_hash: sha256(body),
      }, { sourceId });
    } else {
      const imp = await importImageFile(engine, abs, relPath, { sourceId, noEmbed: true });
      expect(imp.status).toBe('imported');
    }
  }
  for (const [slug, body] of Object.entries(textPages)) {
    await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: note\n---\n\n${body}\n`, { sourceId, noEmbed: true });
  }
  await engine.executeRaw(
    'UPDATE content_chunks SET embedding = NULL, embedded_at = NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)',
    [sourceId],
  );
  return { sourceId, root };
}

async function seedManagedSource(
  engine: BrainEngine,
  files: Record<string, Buffer>,
  textPages: Record<string, string> = {},
) {
  const sourceId = `m${randomUUID().replace(/-/g, '').slice(0, 18)}`;
  const root = join(home, `managed-${sourceId}`);
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q');
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
  for (const [relPath, body] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  commit(root, 'initial');
  for (const [relPath, body] of Object.entries(files)) {
    const imp = await importImageFile(engine, join(root, relPath), relPath, { sourceId, noEmbed: true });
    expect(imp.status).toBe('imported');
  }
  for (const [slug, body] of Object.entries(textPages)) {
    await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: note\n---\n\n${body}\n`, { sourceId, noEmbed: true });
  }
  await engine.executeRaw(
    'UPDATE content_chunks SET embedding = NULL, embedded_at = NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)',
    [sourceId],
  );
  await claimWorktree(engine, sourceId, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  return { sourceId, root };
}

async function countUnembeddedTextChunks(engine: BrainEngine, sourceId: string): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id
      WHERE p.source_id = $1 AND p.page_kind <> 'image' AND p.deleted_at IS NULL AND c.embedding IS NULL`,
    [sourceId],
  );
  return Number(row?.n ?? 0);
}

async function hasVisualVector(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const [row] = await engine.executeRaw<{ has_vec: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id = p.id AND c.embedding_image IS NOT NULL) AS has_vec
      FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`,
    [sourceId, slug],
  );
  return Boolean(row?.has_vec);
}

async function countImageHolds(engine: BrainEngine): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    "SELECT count(*)::int AS n FROM op_checkpoints WHERE op = 'embed-image-bad-bytes-hold'",
  );
  return Number(row?.n ?? 0);
}

function okMultimodalResponse(count = 1): Response {
  return new Response(
    JSON.stringify({
      data: Array.from({ length: count }, (_, index) => ({
        embedding: Array.from({ length: 1024 }, () => 0.1),
        index,
      })),
      model: 'voyage-multimodal-3',
      usage: { total_tokens: 10 * count },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function setupGateway(opts: {
  onText?: (values: string[]) => Promise<void> | void;
  onImageFetch: (url: string, init: RequestInit | undefined) => Promise<Response>;
}) {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const s = String(url);
    if (!s.includes('voyageai.com') && !s.includes('litellm.example')) {
      return origFetch(url as string, init);
    }
    return opts.onImageFetch(s, init);
  }) as typeof fetch;

  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    await opts.onText?.(values);
    return {
      embeddings: values.map(() => Array.from({ length: 1536 }, () => 0.1)),
      usage: { tokens: values.length * 4 },
    };
  }) as never);

  configureGateway({
    embedding_model: 'openai:text-embedding-3-small',
    embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    embedding_dimensions: 1536,
    env: { OPENAI_API_KEY: 'sk-test-synthetic', VOYAGE_API_KEY: 'pa-test-synthetic' },
  });
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  const origOutWrite = process.stdout.write;
  const origErrWrite = process.stderr.write;
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  console.warn = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  process.stdout.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { result, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
  }
}

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  backends.push({ name: 'pglite', engine: lite });
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    backends.push({ name: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
}, 120_000);

afterEach(() => {
  globalThis.fetch = origFetch;
  __setEmbedTransportForTests(null);
  resetGateway();
});

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { engine } of backends) {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

describe('GST-6900 gateway multimodal HTTP 400 classification and non-retry', () => {
  test('confirmed content-specific HTTP 400 throws non-retryable AIConfigError with status and strips echoed base64 payload', async () => {
    let calls = 0;
    setupGateway({
      onImageFetch: async () => {
        calls++;
        return new Response(
          `Invalid image: cannot identify image file (data:image/png;base64,${SENTINEL_PAYLOAD_B64})`,
          { status: 400 },
        );
      },
    });
    let thrown: unknown;
    try {
      await embedMultimodal([{ kind: 'image_base64', data: SENTINEL_PAYLOAD_B64, mime: 'image/png' }]);
    } catch (e) {
      thrown = e;
    }
    expect(calls).toBe(1);
    expect(thrown).toBeInstanceOf(AIConfigError);
    expect((thrown as AIConfigError).status).toBe(400);
    expect((thrown as { invalidImageReason?: string }).invalidImageReason).toBe('invalid_image_bytes');
    expect((thrown as Error).message).not.toContain(SENTINEL_PAYLOAD_B64);
  });

  test('generic HTTP 400 throws AIConfigError without invalidImageReason and makes 1 attempt only', async () => {
    for (const body of [
      'Bad Request',
      'Invalid request: unknown parameter "input_type"',
      'Model voyage-text-3 does not support image inputs',
      'Missing required field: inputs',
      'Malformed JSON in request body',
    ]) {
      let calls = 0;
      setupGateway({
        onImageFetch: async () => {
          calls++;
          return new Response(body, { status: 400 });
        },
      });
      let thrown: unknown;
      try {
        await embedMultimodal([{ kind: 'image_base64', data: VALID_PNG.toString('base64'), mime: 'image/png' }]);
      } catch (e) {
        thrown = e;
      }
      expect(calls).toBe(1);
      expect(thrown).toBeInstanceOf(AIConfigError);
      expect((thrown as AIConfigError).status).toBe(400);
      expect((thrown as { invalidImageReason?: string }).invalidImageReason).toBeUndefined();
    }
  });

  test('embedMultimodalSafe makes 0 retries on single invalid image 400 and stops immediately on generic 400', async () => {
    let calls = 0;
    setupGateway({
      onImageFetch: async () => {
        calls++;
        return new Response('Invalid image', { status: 400 });
      },
    });
    const single = await embedMultimodalSafe([{ kind: 'image_base64', data: CORRUPT_BYTES.toString('base64'), mime: 'image/png' }]);
    expect(calls).toBe(1);
    expect(single.failedIndices).toEqual([0]);

    calls = 0;
    setupGateway({
      onImageFetch: async () => {
        calls++;
        return new Response('Invalid request: unknown parameter "bad_opt"', { status: 400 });
      },
    });
    const genericBatch = await embedMultimodalSafe([
      { kind: 'image_base64', data: VALID_PNG.toString('base64'), mime: 'image/png' },
      { kind: 'image_base64', data: REPAIRED_PNG.toString('base64'), mime: 'image/png' },
    ]);
    expect(calls).toBe(1);
    expect(genericBatch.failedIndices).toEqual([0, 1]);
  });

  test('transient 429 and 503 remain AITransientError (retry behavior untouched)', async () => {
    for (const status of [429, 503]) {
      setupGateway({
        onImageFetch: async () => new Response('temporary outage', { status }),
      });
      let thrown: unknown;
      try {
        await embedMultimodal([{ kind: 'image_base64', data: VALID_PNG.toString('base64'), mime: 'image/png' }]);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(AITransientError);
      expect((thrown as AITransientError).status).toBe(status);
    }
  });

  test('OpenAI-compatible multimodal path also classifies confirmed 400 vs generic 400 without retry', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('Unsupported image format: image/bmp', { status: 415 });
    }) as unknown as typeof fetch;
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_multimodal_model: 'litellm:multimodal-embed',
      embedding_dimensions: 1536,
      base_urls: { litellm: 'https://litellm.example/v1' },
      env: { OPENAI_API_KEY: 'sk-test-synthetic', LITELLM_API_KEY: 'sk-litellm-synthetic' },
    });
    let confirmedErr: unknown;
    try {
      await embedMultimodal([{ kind: 'image_base64', data: CORRUPT_BYTES.toString('base64'), mime: 'image/bmp' }]);
    } catch (e) {
      confirmedErr = e;
    }
    expect(calls).toBe(1);
    expect(confirmedErr).toBeInstanceOf(AIConfigError);
    expect((confirmedErr as AIConfigError).status).toBe(415);
    expect((confirmedErr as AIConfigError).invalidImageReason).toBe('unsupported_image_format');

    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('Model multimodal-embed does not support multimodal inputs', { status: 400 });
    }) as unknown as typeof fetch;
    let genericErr: unknown;
    try {
      await embedMultimodal([{ kind: 'image_base64', data: VALID_PNG.toString('base64'), mime: 'image/png' }]);
    } catch (e) {
      genericErr = e;
    }
    expect(calls).toBe(1);
    expect(genericErr).toBeInstanceOf(AIConfigError);
    expect((genericErr as AIConfigError).status).toBe(400);
    expect((genericErr as AIConfigError).invalidImageReason).toBeUndefined();
  });

  test('embedMultimodal threads caller abortSignal to fetch so shared deadlines cancel in-flight calls', async () => {
    let observedSignal: AbortSignal | undefined;
    setupGateway({
      onImageFetch: async (_url, init) => {
        observedSignal = init?.signal ?? undefined;
        await new Promise((resolve, reject) => {
          if (observedSignal?.aborted) { reject(observedSignal.reason ?? new Error('aborted')); return; }
          observedSignal?.addEventListener('abort', () => reject(observedSignal?.reason ?? new Error('aborted')), { once: true });
          setTimeout(resolve, 10_000);
        });
        return okMultimodalResponse(1);
      },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('deadline reached')), 30);
    await expect(
      embedMultimodal([{ kind: 'image_base64', data: VALID_PNG.toString('base64'), mime: 'image/png' }], { abortSignal: ac.signal }),
    ).rejects.toThrow();
    expect(observedSignal?.aborted).toBe(true);
  });
});

describe('GST-6900 embed --stale shared deadline, text priority, content-hash hold & privacy (PGLite + PG16)', () => {
  test('text priority + shared deadline: text runs first, image phase obeys shared deadline without starving text', async () => {
    await withEnv({ ...baseEnv, GBRAIN_EMBED_TIME_BUDGET_MS: '600' }, async () => {
      for (const { engine } of backends) {
        const order: string[] = [];
        let imageCalls = 0;
        let sawAbortedImageCall = false;
        const { sourceId } = await seedUnmanagedSource(
          engine,
          {
            'img/a.png': VALID_PNG,
            'img/b.png': REPAIRED_PNG,
            'img/c.png': VALID_PNG,
          },
          {
            'notes/alpha': 'Synthetic alpha note body for text priority test.',
            'notes/beta': 'Synthetic beta note body for text priority test.',
          },
        );
        setupGateway({
          onText: async () => {
            order.push('text');
            await new Promise(r => setTimeout(r, 10));
          },
          onImageFetch: async (_url, init) => {
            order.push('image');
            imageCalls++;
            // First image succeeds quickly; second image stalls past the shared deadline and must be aborted.
            const delayMs = imageCalls === 1 ? 40 : 5_000;
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, delayMs);
              init?.signal?.addEventListener('abort', () => {
                sawAbortedImageCall = true;
                clearTimeout(timer);
                reject(init.signal?.reason ?? new Error('aborted'));
              }, { once: true });
            });
            return okMultimodalResponse(1);
          },
        });

        const { result } = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(order[0]).toBe('text');
        expect(order.indexOf('image')).toBeGreaterThan(order.lastIndexOf('text'));
        expect(await countUnembeddedTextChunks(engine, sourceId)).toBe(0);
        expect(result && 'reason' in result ? result.reason : undefined).toBe('time_budget');
        const images = result && 'images' in result ? result.images : undefined;
        expect(images).toBeDefined();
        expect(images!.rebuilt).toBe(1);
        expect(images!.failures).toBe(0);
        expect((images as { deferred_by_budget?: number }).deferred_by_budget).toBe(2);
        expect((result as { remaining_images?: number }).remaining_images).toBe(2);
        expect(sawAbortedImageCall).toBe(true);
        expect(imageCalls).toBe(2);
      }
    });
  }, 180_000);

  test('--catch-up disables the shared time budget for both text and image phases', async () => {
    await withEnv({ ...baseEnv, GBRAIN_EMBED_TIME_BUDGET_MS: '0' }, async () => {
      for (const { engine } of backends) {
        const { sourceId } = await seedUnmanagedSource(
          engine,
          { 'img/catchup.png': VALID_PNG },
          { 'notes/catchup': 'Synthetic text for catch-up test.' },
        );
        setupGateway({ onImageFetch: async () => okMultimodalResponse(1) });
        const { result } = await captureOutput(() => runEmbed(engine, ['--stale', '--catch-up', '--source', sourceId, '--json']));
        expect(await countUnembeddedTextChunks(engine, sourceId)).toBe(0);
        expect(await hasVisualVector(engine, sourceId, 'img/catchup.png')).toBe(true);
        expect(result && 'reason' in result ? result.reason : undefined).toBeUndefined();
        expect((result as { images?: Record<string, unknown> })?.images).toMatchObject({ rebuilt: 1, deferred_by_budget: 0, failures: 0 });
      }
    });
  }, 180_000);

  test('when shared deadline is already exhausted (budget=0), image phase makes 0 provider calls and reports deferred count', async () => {
    await withEnv({ ...baseEnv, GBRAIN_EMBED_TIME_BUDGET_MS: '0' }, async () => {
      for (const { engine } of backends) {
        let imageCalls = 0;
        const { sourceId } = await seedUnmanagedSource(
          engine,
          { 'img/one.png': VALID_PNG, 'img/two.png': REPAIRED_PNG },
          { 'notes/zero-budget': 'Synthetic text under zero budget.' },
        );
        setupGateway({
          onImageFetch: async () => {
            imageCalls++;
            return okMultimodalResponse(1);
          },
        });
        const { result } = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(imageCalls).toBe(0);
        expect(result && 'reason' in result ? result.reason : undefined).toBe('time_budget');
        const images = result && 'images' in result ? result.images : undefined;
        expect(images?.rebuilt).toBe(0);
        expect(images?.failures).toBe(0);
        expect((images as { deferred_by_budget?: number })?.deferred_by_budget).toBe(2);
        expect((result as { remaining_images?: number }).remaining_images).toBe(2);
      }
    });
  }, 180_000);

  test('confirmed invalid-image 400: 1 attempt only, text advances, unchanged bad bytes skipped on next cycles, repaired bytes auto-retry & succeed, originals untouched', async () => {
    await withEnv(baseEnv, async () => {
      for (const { engine } of backends) {
        const imageFetchesByHash: string[] = [];
        const callOrder: string[] = [];
        const { sourceId, root } = await seedUnmanagedSource(
          engine,
          {
            'media/corrupt.png': CORRUPT_BYTES,
            'media/healthy.png': VALID_PNG,
          },
          {
            'notes/cycle-1': 'Synthetic text note for cycle 1.',
          },
        );
        const corruptFile = join(root, 'media/corrupt.png');
        const healthyFile = join(root, 'media/healthy.png');
        const corruptBefore = readFileSync(corruptFile);
        const healthyBefore = readFileSync(healthyFile);

        setupGateway({
          onText: () => { callOrder.push('text'); },
          onImageFetch: async (_url, init) => {
            callOrder.push('image');
            const body = JSON.parse(String(init?.body)) as { inputs: Array<{ content: Array<{ image_base64?: string }> }> };
            const b64 = String(body.inputs[0]?.content[0]?.image_base64 ?? '').replace(/^data:[^;]+;base64,/, '');
            const bytes = Buffer.from(b64, 'base64');
            imageFetchesByHash.push(sha256(bytes));
            if (bytes.equals(CORRUPT_BYTES)) {
              return new Response('Invalid image: cannot identify image file', { status: 400 });
            }
            return okMultimodalResponse(1);
          },
        });

        // Cycle 1: text advances first; corrupt image fails once (0 retries) and enters hold; healthy image embeds.
        const cycle1 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(callOrder[0]).toBe('text');
        expect(await countUnembeddedTextChunks(engine, sourceId)).toBe(0);
        expect(imageFetchesByHash.filter(h => h === sha256(CORRUPT_BYTES)).length).toBe(1);
        expect(await hasVisualVector(engine, sourceId, 'media/healthy.png')).toBe(true);
        expect(await hasVisualVector(engine, sourceId, 'media/corrupt.png')).toBe(false);
        const img1 = cycle1.result && 'images' in cycle1.result ? cycle1.result.images : undefined;
        expect(img1).toMatchObject({ candidates: 2, rebuilt: 1, failures: 1, held: 1, held_new: 1, skipped_held: 0 });
        expect(img1?.hold_reasons).toEqual({ invalid_image_bytes: 1 });
        // Originals untouched on disk
        expect(readFileSync(corruptFile).equals(corruptBefore)).toBe(true);
        expect(readFileSync(healthyFile).equals(healthyBefore)).toBe(true);

        // Cycle 2: add another stale text note while corrupt bytes stay UNCHANGED.
        await importFromContent(engine, 'notes/cycle-2', '---\ntitle: Cycle 2\ntype: note\n---\n\nSecond cycle text note.\n', { sourceId, noEmbed: true });
        await engine.executeRaw(
          "UPDATE content_chunks SET embedding = NULL, embedded_at = NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug = 'notes/cycle-2')",
          [sourceId],
        );
        imageFetchesByHash.length = 0;

        const cycle2 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(await countUnembeddedTextChunks(engine, sourceId)).toBe(0);
        // Zero provider calls for unchanged corrupt bytes!
        expect(imageFetchesByHash).toEqual([]);
        expect(cycle2.result?.failures).toBe(0);
        const img2 = cycle2.result && 'images' in cycle2.result ? cycle2.result.images : undefined;
        expect(img2).toMatchObject({ candidates: 1, rebuilt: 0, failures: 0, held: 1, held_new: 0, skipped_held: 1, remaining: 0 });
        expect(readFileSync(corruptFile).equals(corruptBefore)).toBe(true);

        // Cycle 3: replace corrupt file bytes with valid PNG bytes (changed content hash) -> auto-retries and succeeds!
        writeFileSync(corruptFile, REPAIRED_PNG);
        imageFetchesByHash.length = 0;

        const cycle3 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(imageFetchesByHash).toEqual([sha256(REPAIRED_PNG)]);
        expect(cycle3.result?.failures).toBe(0);
        const img3 = cycle3.result && 'images' in cycle3.result ? cycle3.result.images : undefined;
        expect(img3).toMatchObject({ candidates: 1, rebuilt: 1, failures: 0, held: 0, held_new: 0, skipped_held: 0 });
        expect(await hasVisualVector(engine, sourceId, 'media/corrupt.png')).toBe(true);
        expect(readFileSync(corruptFile).equals(REPAIRED_PNG)).toBe(true);
      }
    });
  }, 180_000);

  test('generic / non-content-specific HTTP 400 NEVER enters content-hash hold and valid image succeeds on later cycle (unmanaged + managed)', async () => {
    await withEnv(baseEnv, async () => {
      for (const { engine } of backends) {
        for (const mode of ['unmanaged', 'managed'] as const) {
          const { sourceId, root } = mode === 'managed'
            ? await seedManagedSource(engine, { 'assets/valid.png': VALID_PNG }, { 'notes/m1': 'Managed note text.' })
            : await seedUnmanagedSource(engine, { 'assets/valid.png': VALID_PNG }, { 'notes/u1': 'Unmanaged note text.' });
          const filePath = join(root, 'assets/valid.png');
          const originalBytes = readFileSync(filePath);
          const holdsBefore = await countImageHolds(engine);

          let modeFailGeneric = true;
          let imageCalls = 0;
          setupGateway({
            onImageFetch: async () => {
              imageCalls++;
              if (modeFailGeneric) {
                return new Response('Invalid request: unknown parameter "experimental_flag"', { status: 400 });
              }
              return okMultimodalResponse(1);
            },
          });

          // Cycle 1: generic 400 -> 1 attempt (0 retries), fails, NEVER enters content-hash hold.
          const c1 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
          expect(imageCalls).toBe(1);
          const img1 = c1.result && 'images' in c1.result ? c1.result.images : undefined;
          expect(img1).toMatchObject({ candidates: 1, rebuilt: 0, failures: 1, held: 0, held_new: 0, skipped_held: 0 });
          expect(await countImageHolds(engine)).toBe(holdsBefore);
          expect(readFileSync(filePath).equals(originalBytes)).toBe(true);

          // Cycle 2: provider recovers, file bytes UNCHANGED -> image is still eligible and succeeds!
          modeFailGeneric = false;
          imageCalls = 0;
          const c2 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
          expect(imageCalls).toBe(1);
          const img2 = c2.result && 'images' in c2.result ? c2.result.images : undefined;
          expect(img2).toMatchObject({ candidates: 1, rebuilt: 1, failures: 0, held: 0, held_new: 0, skipped_held: 0 });
          expect(await hasVisualVector(engine, sourceId, 'assets/valid.png')).toBe(true);
          expect(readFileSync(filePath).equals(originalBytes)).toBe(true);
        }
      }
    });
  }, 240_000);

  test('managed brain confirmed invalid-image 400 persists content-hash hold, skips unchanged bytes, auto-retries on change', async () => {
    await withEnv(baseEnv, async () => {
      for (const { engine } of backends) {
        const { sourceId, root } = await seedManagedSource(
          engine,
          { 'media/bad-managed.png': CORRUPT_BYTES },
          { 'notes/managed-text': 'Managed text advances cleanly.' },
        );
        const filePath = join(root, 'media/bad-managed.png');
        const originalBytes = readFileSync(filePath);
        let calls = 0;

        setupGateway({
          onImageFetch: async (_url, init) => {
            calls++;
            const body = JSON.parse(String(init?.body)) as { inputs: Array<{ content: Array<{ image_base64?: string }> }> };
            const b64 = String(body.inputs[0]?.content[0]?.image_base64 ?? '').replace(/^data:[^;]+;base64,/, '');
            if (Buffer.from(b64, 'base64').equals(CORRUPT_BYTES)) {
              return new Response('Invalid image', { status: 400 });
            }
            return okMultimodalResponse(1);
          },
        });

        const c1 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(calls).toBe(1);
        expect(await countUnembeddedTextChunks(engine, sourceId)).toBe(0);
        expect((c1.result as { images?: Record<string, unknown> })?.images).toMatchObject({ held: 1, held_new: 1, skipped_held: 0, failures: 1 });
        expect(readFileSync(filePath).equals(originalBytes)).toBe(true);

        // Cycle 2: unchanged bad bytes -> 0 provider calls!
        calls = 0;
        const c2 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(calls).toBe(0);
        expect(c2.result?.failures).toBe(0);
        expect((c2.result as { images?: Record<string, unknown> })?.images).toMatchObject({ held: 1, held_new: 0, skipped_held: 1, failures: 0, remaining: 0 });
        expect(readFileSync(filePath).equals(originalBytes)).toBe(true);

        // Cycle 3: repaired file bytes committed to managed checkout -> auto-retries & succeeds!
        writeFileSync(filePath, REPAIRED_PNG);
        commit(root, 'repair bad-managed image');
        calls = 0;
        const c3 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        expect(calls).toBe(1);
        expect(c3.result?.failures).toBe(0);
        expect((c3.result as { images?: Record<string, unknown> })?.images).toMatchObject({ rebuilt: 1, held: 0, skipped_held: 0, failures: 0 });
        expect(await hasVisualVector(engine, sourceId, 'media/bad-managed.png')).toBe(true);
      }
    });
  }, 240_000);

  test('bounded structured diagnostics emit zero raw private paths, filenames, slugs, or sample payloads', async () => {
    await withEnv(baseEnv, async () => {
      for (const { engine } of backends) {
        const sentinelDir = 'vault-sentinel-dir';
        const sentinelSlug = 'private-folder/secret-receipt-9876.png';
        const { sourceId } = await seedUnmanagedSource(
          engine,
          { [sentinelSlug]: SENTINEL_BYTES },
          {},
          sentinelDir,
        );
        setupGateway({
          onImageFetch: async () => new Response(
            `Invalid image at /${sentinelDir}/${sentinelSlug}: data:image/png;base64,${SENTINEL_PAYLOAD_B64}`,
            { status: 400 },
          ),
        });

        const c1 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        const c2 = await captureOutput(() => runEmbed(engine, ['--stale', '--source', sourceId, '--json']));
        const directSweep = await embedStaleImages(engine, { sourceId, dryRun: true });

        const serialized = [
          JSON.stringify(c1.result),
          c1.stdout,
          c1.stderr,
          JSON.stringify(c2.result),
          c2.stdout,
          c2.stderr,
          JSON.stringify(directSweep),
        ].join('\n');

        expect(serialized).not.toContain(sentinelDir);
        expect(serialized).not.toContain('secret-receipt-9876.png');
        expect(serialized).not.toContain(sentinelSlug);
        expect(serialized).not.toContain(SENTINEL_PAYLOAD_B64);

        const img2 = (c2.result as { images?: Record<string, unknown> })?.images;
        expect(img2).toMatchObject({ held: 1, skipped_held: 1, held_new: 0, remaining: 0 });
        expect(img2?.hold_reasons).toEqual({ invalid_image_bytes: 1 });
        expect(directSweep).toMatchObject({ candidates: 1, held: 1, skipped_held: 1, remaining: 0 });
      }
    });
  }, 180_000);
});
