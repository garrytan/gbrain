/**
 * v0.28.5 (A4) — Existing-brain dimension-mismatch detection unit tests.
 *
 * Pairs with `gbrain init` and `gbrain doctor`'s loud-failure paths. Validates
 * that:
 *   1. readContentChunksEmbeddingDim correctly reports null on a fresh brain.
 *   2. After initSchema, it returns the actual templated dim (1536 default).
 *   3. embeddingMismatchMessage produces a recipe that explicitly drops the
 *      HNSW index, alters the column, wipes embeddings, and conditionally
 *      reindexes — codex's #8 finding from plan review.
 */

import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  readContentChunksEmbeddingDim,
  embeddingMismatchMessage,
  resolveSchemaEmbeddingDim,
  resolveSchemaMultimodalDim,
  PGVECTOR_COLUMN_MAX_DIMS,
} from '../src/core/embedding-dim-check.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

// Canonical pattern: single engine per file, init once, disconnect once.
// The two tests below diverge in whether they want a migrated brain or a
// pre-initSchema brain — handled by inline reset / second-engine instead of
// resetting in beforeEach (keeps the migrated state cached for the LATEST case).
let engine: PGLiteEngine;

beforeAll(async () => {
  // Hermeticity guard (cross-file gateway-state leak class — see CLAUDE.md
  // "Test-isolation lint and helpers"). initSchema builds the
  // content_chunks vector column at the gateway's configured dim. The
  // bunfig preload pins OpenAI/1536, but its beforeEach only re-applies
  // legacy when the gateway was RESET (throws) — it does NOT correct a
  // sibling that configured a different LIVE dim (e.g. Voyage/1024) and never
  // reset. Under weight-based shard bin-packing, such a sibling can run
  // first, so pin 1536 explicitly here BEFORE initSchema (this is exactly
  // the "call configureGateway() in your own beforeAll" escape hatch the
  // preload documents). Reset in afterAll so we don't leak 1536 onward.
  configureGateway({
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
    env: { ...process.env },
  });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  resetGateway();
});

describe('readContentChunksEmbeddingDim', () => {
  test('returns dims from a migrated brain (1536d via legacy-embedding preload)', async () => {
    // v0.37 fix wave: the canonical gateway default is now 1024 (Voyage).
    // However, `bunfig.toml` preloads `test/helpers/legacy-embedding-preload.ts`
    // which configures the gateway to OpenAI/1536 BEFORE any test runs.
    // This preserves the 20+ test files with hardcoded 1536-d
    // Float32Array fixtures. So initSchema() under tests produces a
    // 1536-d column.
    //
    // New v0.37 tests that need to assert the Voyage/1024 default can call
    // configureGateway() explicitly in their own beforeAll, which
    // overrides the preload.
    const result = await readContentChunksEmbeddingDim(engine);
    expect(result.exists).toBe(true);
    expect(result.dims).toBe(1536);
  }, 30000);

  test('returns { exists: false, dims: null } on a fresh brain (no initSchema)', async () => {
    // One-off engine for the fresh-brain case. Never call initSchema so
    // content_chunks doesn't exist yet. Cleaned up at end of test.
    // W0: the default-on snapshot loads a fully-migrated schema at connect,
    // which breaks this test's truly-empty-DB premise — opt out for this boot.
    const fresh = new PGLiteEngine();
    await withEnv({ GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
      await fresh.connect({});
    });
    try {
      const result = await readContentChunksEmbeddingDim(fresh);
      expect(result.exists).toBe(false);
      expect(result.dims).toBeNull();
    } finally {
      await fresh.disconnect();
    }
  }, 30000);
});

describe('embeddingMismatchMessage', () => {
  test('Postgres branch inlines all four recipe steps for HNSW-eligible dims', () => {
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 768,
      requestedModel: 'nomic-embed-text',
      source: 'init',
      engineKind: 'postgres',
    });
    expect(msg).toContain('vector(1536)');
    expect(msg).toContain('vector(768)');
    expect(msg).toContain('DROP INDEX IF EXISTS idx_chunks_embedding');
    expect(msg).toContain('ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(768)');
    expect(msg).toContain('UPDATE content_chunks SET embedding = NULL');
    expect(msg).toContain('CREATE INDEX IF NOT EXISTS idx_chunks_embedding');
    expect(msg).toContain('docs/embedding-migrations.md');
  });

  test('Postgres recipe NULLs embeddings BEFORE the column alter (pgvector refuses cross-dim casts)', () => {
    // pgvector aborts `ALTER COLUMN TYPE vector(N)` with "expected N
    // dimensions, not M" while rows still hold old-width vectors — which is
    // every brain running this recipe. The UPDATE must precede the ALTER
    // (NULLs cast fine). Order pinned so the printed recipe can't drift from
    // the corrected docs/embedding-migrations.md again.
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 768,
      requestedModel: 'nomic-embed-text',
      source: 'init',
      engineKind: 'postgres',
    });
    const nullIdx = msg.indexOf('UPDATE content_chunks SET embedding = NULL');
    const alterIdx = msg.indexOf('ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(768)');
    expect(nullIdx).toBeGreaterThan(-1);
    expect(alterIdx).toBeGreaterThan(-1);
    expect(nullIdx).toBeLessThan(alterIdx);
  });

  test('Postgres recipe stamps embedding_pending_since where it NULLs the vectors', () => {
    // Doctor's embeddings check ages the re-embed backlog from the stamp; a
    // recipe that NULLs without it leaves the backlog's age unknown.
    const msg = embeddingMismatchMessage({ currentDims: 1536, requestedDims: 768, source: 'init', engineKind: 'postgres' });
    expect(msg).toContain('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL, embedding_pending_since = now();');
  });

  test('Postgres branch skips HNSW recreate when requested dims exceed pgvector cap', () => {
    // Codex finding #8: 2048d (Voyage 4 Large) cannot be HNSW-indexed in pgvector.
    // The recipe must NOT instruct a CREATE INDEX HNSW for that dim.
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 2048,
      requestedModel: 'voyage-4-large',
      source: 'init',
      engineKind: 'postgres',
    });
    expect(msg).toContain('vector(2048)');
    expect(msg).toContain('Skip reindex');
    expect(msg).toContain("exceeds pgvector's HNSW cap");
    // The HNSW CREATE INDEX line must NOT appear in the 2048d recipe.
    expect(msg).not.toContain('CREATE INDEX IF NOT EXISTS idx_chunks_embedding\n  ON content_chunks USING hnsw');
  });

  test('Postgres recipe drops idx_chunks_embedding_halfvec before ALTER and clears search.vector_halfvec_state', () => {
    const msg = embeddingMismatchMessage({
      currentDims: 3072,
      requestedDims: 1536,
      requestedModel: 'openai:text-embedding-3-large',
      source: 'init',
      engineKind: 'postgres',
    });
    const dropHvIdx = msg.indexOf('DROP INDEX IF EXISTS idx_chunks_embedding_halfvec;');
    const alterIdx = msg.indexOf('ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(1536);');
    expect(dropHvIdx).toBeGreaterThan(-1);
    expect(alterIdx).toBeGreaterThan(-1);
    expect(dropHvIdx).toBeLessThan(alterIdx);
    expect(msg).toContain("DELETE FROM config WHERE key = 'search.vector_halfvec_state'");
  });

  test('Postgres branch recommends gbrain embeddings halfvec build for 2001-4000d and exact scan above 4000d', () => {
    for (const targetDim of [2001, 2048, 3072, 4000]) {
      const msg = embeddingMismatchMessage({
        currentDims: 1536,
        requestedDims: targetDim,
        requestedModel: 'openai:text-embedding-3-large',
        source: 'init',
        engineKind: 'postgres',
      });
      expect(msg).toContain('gbrain embeddings halfvec build');
      expect(msg).not.toContain('falls back to exact scan');
      expect(msg).not.toContain('CREATE INDEX IF NOT EXISTS idx_chunks_embedding\n  ON content_chunks USING hnsw');
    }
    const overCap = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 4096,
      requestedModel: 'custom:wide',
      source: 'init',
      engineKind: 'postgres',
    });
    expect(overCap).toContain('falls back to exact scan');
    expect(overCap).not.toContain('gbrain embeddings halfvec build');
  });

  test('source: doctor uses a different header than source: init', () => {
    const initMsg = embeddingMismatchMessage({ currentDims: 1536, requestedDims: 768, source: 'init', engineKind: 'postgres' });
    const doctorMsg = embeddingMismatchMessage({ currentDims: 1536, requestedDims: 768, source: 'doctor', engineKind: 'postgres' });
    expect(initMsg).toContain('Refusing to silently re-template');
    expect(doctorMsg).toContain('Embedding dimension mismatch detected');
  });

  // PGLite can't ALTER vector column types. A7 (agent operator wave): the
  // recipe keeps pages and DB-only facts (keep-width init, previewed
  // migration) and never prints a hand-run wipe of the datastore.
  test('PGLite branch keeps data: keep-width init and migration, no hand-run wipe, not ALTER COLUMN', () => {
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 1024,
      requestedModel: 'openai:text-embedding-3-small',
      source: 'init',
      engineKind: 'pglite',
      databasePath: '/tmp/test-brain.pglite',
    });
    expect(msg).toContain('vector(1536)');
    expect(msg).toContain('vector(1024)');
    expect(msg).toContain('gbrain init --force --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --path /tmp/test-brain.pglite');
    expect(msg).toContain('gbrain migrate embeddings --to openai:text-embedding-3-small --dim 1024 --dry-run');
    expect(msg).toContain('PGLite cannot ALTER vector column types');
    expect(msg).not.toMatch(/\bmv /);
    // Must NOT contain the Postgres-only SQL recipe.
    expect(msg).not.toContain('ALTER TABLE content_chunks ALTER COLUMN');
    expect(msg).not.toContain('DROP INDEX IF EXISTS idx_chunks_embedding');
  });

  test('PGLite branch omits the keep-width line when the model cannot produce the existing width', () => {
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 1024,
      requestedModel: 'voyage:voyage-4',
      source: 'init',
      engineKind: 'pglite',
      databasePath: '/tmp/test-brain.pglite',
    });
    expect(msg).not.toContain('gbrain init --force');
    expect(msg).toContain('gbrain migrate embeddings --to voyage:voyage-4 --dim 1024 --dry-run');
  });

  test('PGLite branch falls back to default database path when omitted', () => {
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 1280,
      requestedModel: 'openai:text-embedding-3-small',
      source: 'init',
      engineKind: 'pglite',
    });
    // Default falls back to gbrainPath('brain.pglite').
    expect(msg).toMatch(/--embedding-dimensions 1536 --path \S+brain\.pglite/);
  });

  test('PGLite branch must NOT recommend `gbrain config set embedding_model` (no-op after Lane C.2)', () => {
    const msg = embeddingMismatchMessage({
      currentDims: 1536,
      requestedDims: 1280,
      requestedModel: 'voyage:voyage-4',
      source: 'doctor',
      engineKind: 'pglite',
    });
    // The pre-v0.37 recipe pointed at `gbrain config set embedding_model X`
    // which is a no-op after C.2. Recipe must point at init instead.
    expect(msg).not.toContain('gbrain config set embedding_model');
    expect(msg).not.toContain('gbrain config set embedding_dimensions');
  });
});

// ============================================================================
// v0.37.x — D11 + D12 preflight resolvers
// ============================================================================

describe('resolveSchemaEmbeddingDim', () => {
  test('OpenAI text-embedding-3-large resolves at default 1536', () => {
    const got = resolveSchemaEmbeddingDim({ embedding_model: 'openai:text-embedding-3-large' });
    expect(got).toEqual({
      ok: true,
      dim: 1536,
      model: 'openai:text-embedding-3-large',
      provider: 'openai',
      recipeDefault: 1536,
    });
  });

  test('Voyage voyage-4 resolves at recipe default', () => {
    const got = resolveSchemaEmbeddingDim({ embedding_model: 'voyage:voyage-4' });
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.provider).toBe('voyage');
      expect(got.model).toBe('voyage:voyage-4');
      expect(got.dim).toBeGreaterThan(0);
    }
  });

  test('Voyage Matryoshka explicit dim (512) accepted', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'voyage:voyage-4',
      embedding_dimensions: 512,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.dim).toBe(512);
  });

  test('Voyage Matryoshka invalid dim (1280) rejected — 1280 is not a Voyage step', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'voyage:voyage-4',
      embedding_dimensions: 1280,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toBe('Voyage model "voyage-4" rejects custom dimensions 1280 (allowed: 256, 512, 1024, 2048).');
  });

  test('OpenAI text-3-large rejects 2048 (not in declared dims_options)', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 2048,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/rejects custom dimensions 2048|does not support custom dimensions/);
  });

  test('OpenAI text-3-large accepts 768 (declared in recipe dims_options)', () => {
    // text-embedding-3-large declares dims_options including 768.
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 768,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.dim).toBe(768);
  });

  // #2271 — trust_custom_dims passthrough for local / BYO-backend recipes.
  test('ollama accepts a custom dim for a modern model via trust_custom_dims', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'ollama:qwen3-embed-8b',
      embedding_dimensions: 4096,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.dim).toBe(4096);
  });

  test('litellm accepts a user-declared custom dim via trust_custom_dims', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'litellm:bge-large',
      embedding_dimensions: 1024,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.dim).toBe(1024);
  });

  test('llama-server accepts a user-declared custom dim via trust_custom_dims', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'llama-server:nomic-embed-text-v1.5',
      embedding_dimensions: 2560,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.dim).toBe(2560);
  });

  test('[REGRESSION] openrouter (declares dims_options, NOT flagged) still fail-closed on an unlisted dim', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openrouter:openai/text-embedding-3-small',
      embedding_dimensions: 4096,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/rejects custom dimensions 4096|does not support custom dimensions/);
  });

  test('[REGRESSION] trust_custom_dims does NOT bypass the pgvector column cap', () => {
    // The passthrough tier trusts the user's dim, but the pgvector cap check runs
    // BEFORE it — pin that ordering so a future refactor can't let an oversized
    // dim through for a trusted local recipe.
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'ollama:qwen3-embed-8b',
      embedding_dimensions: PGVECTOR_COLUMN_MAX_DIMS + 1,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/exceed pgvector|column cap/i);
  });

  test('unknown provider rejected with provider list hint', () => {
    const got = resolveSchemaEmbeddingDim({ embedding_model: 'notarealprovider:foo' });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/unknown provider/i);
  });

  test('missing colon rejected', () => {
    const got = resolveSchemaEmbeddingDim({ embedding_model: 'openai' });
    expect(got.ok).toBe(false);
  });

  test('negative dim rejected', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: -100,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/positive integer/);
  });

  test('zero dim rejected', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 0,
    });
    expect(got.ok).toBe(false);
  });

  test('non-integer dim rejected', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536.5,
    });
    expect(got.ok).toBe(false);
  });

  test('dim exceeding pgvector column cap rejected', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: PGVECTOR_COLUMN_MAX_DIMS + 1,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/exceed pgvector's column cap/);
  });

  test('regression: bug-reporter scenario — OpenAI auto-pick resolves at 1536', () => {
    const got = resolveSchemaEmbeddingDim({ embedding_model: 'openai:text-embedding-3-large' });
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.dim).toBe(1536);
      expect(got.model).toBe('openai:text-embedding-3-large');
    }
  });
});

describe('resolveSchemaMultimodalDim', () => {
  test('voyage voyage-multimodal-3 accepted', () => {
    const got = resolveSchemaMultimodalDim({ embedding_multimodal_model: 'voyage:voyage-multimodal-3' });
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.provider).toBe('voyage');
      expect(got.dim).toBeGreaterThan(0);
    }
  });

  test('OpenAI text-embedding-3-large rejected — not multimodal', () => {
    const got = resolveSchemaMultimodalDim({
      embedding_multimodal_model: 'openai:text-embedding-3-large',
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/does not support multimodal/);
  });

  test('voyage text-only model (voyage-3-large) rejected via allow-list', () => {
    const got = resolveSchemaMultimodalDim({
      embedding_multimodal_model: 'voyage:voyage-3-large',
    });
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toMatch(/not in provider "voyage"'s multimodal allow-list/);
  });

  test('unknown provider rejected', () => {
    const got = resolveSchemaMultimodalDim({
      embedding_multimodal_model: 'notarealprovider:foo',
    });
    expect(got.ok).toBe(false);
  });

  test('dim above pgvector cap rejected', () => {
    const got = resolveSchemaMultimodalDim({
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
      embedding_multimodal_dimensions: PGVECTOR_COLUMN_MAX_DIMS + 1,
    });
    expect(got.ok).toBe(false);
  });
});

describe('cased embedding configs fail loud at init (#4123 WIDE — behavior change, pinned deliberately)', () => {
  test('cased Voyage id at an unsupported width is REJECTED with the valid-sizes hint (was: silently wrong-width vectors)', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'voyage:Voyage-3-Large',
      embedding_dimensions: 1536,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) {
      expect(got.error).toMatch(/256, 512, 1024, 2048/);
    }
  });

  test('cased Voyage id at a SUPPORTED width passes', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'voyage:Voyage-3-Large',
      embedding_dimensions: 1024,
    });
    expect(got.ok).toBe(true);
  });

  test('cased OpenAI id out of range is rejected with the allowed-sizes hint (Tier-1 recipe options)', () => {
    const got = resolveSchemaEmbeddingDim({
      embedding_model: 'openai:Text-Embedding-3-Small',
      embedding_dimensions: 5000,
    });
    expect(got.ok).toBe(false);
    if (!got.ok) {
      expect(got.error).toMatch(/rejects custom dimensions 5000/);
      expect(got.error).toMatch(/allowed: .*1536/);
      // Paste-ready: the ORIGINAL casing survives into the message.
      expect(got.error).toContain('Text-Embedding-3-Small');
    }
  });
});
