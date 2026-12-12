/**
 * refuseRustReadBeforeWrite (src/core/search/rust-empty-read.ts): the stop `query` and `search` take just before
 * their first write. An engine with raw SQL never stops. An engine without it (Rust) passes only an empty answer on a
 * brain with embeddings off, from a read the store already served for this caller before the caller-tier fix: a
 * keyword page, a caller who sees private pages, or a caller whose page filter is a callerless form. The end-to-end
 * cases against master's answers are in rust-empty-keyless-read.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { callerlessPagePolicy } from '../src/core/rust-engine/store-members/private-provenance.ts';
import { refuseRustReadBeforeWrite, type EmptyReadPath } from '../src/core/search/rust-empty-read.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';

/** An engine without raw SQL (the Rust engine's capability set) whose `embedding_disabled` config is `embeddingsOff`. */
function rustLike(embeddingsOff: boolean) {
  return { capabilities: { has: (cap: string) => cap !== 'raw_sql' }, getConfig: async (k: string) => (k === 'embedding_disabled' && embeddingsOff ? 'true' : null) };
}
const sqlLike = { capabilities: { has: () => true }, getConfig: async () => null };

const ROW = [{ slug: 'notes/a' }];
const STDIO: EmptyReadPath = { excludePrivate: true, keywordPage: false };
const KEYWORD_PAGE: EmptyReadPath = { excludePrivate: true, keywordPage: true };
const SEES_PRIVATE: EmptyReadPath = { excludePrivate: false, keywordPage: false };

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({ engine: 'pglite' } as never);
  await pglite.initSchema();
});
afterAll(async () => { await pglite.disconnect(); });

/** Runs `fn` as the no-grant stdio caller: the access src/mcp/dispatch.ts builds for a stdio read with no auth. */
async function asStdioCaller<T>(fn: () => Promise<T>): Promise<T> {
  const access = await withEngineScope(pglite, () => remoteCallerAccess(pglite, undefined, undefined, 'stdio', null, undefined, true));
  return withEngineScope(pglite, () => withCallerAccess(access, fn));
}

const refusal = (member: string) => ({ code: 'engine_capability_missing', message: capabilityMissing('raw_sql', member).message });

describe('refuseRustReadBeforeWrite', () => {
  test('an engine with raw SQL never stops', async () => {
    for (const path of [STDIO, KEYWORD_PAGE, SEES_PRIVATE]) {
      await refuseRustReadBeforeWrite(sqlLike, 'search', ROW, path);
      await refuseRustReadBeforeWrite(sqlLike, 'search', [], path);
    }
  });

  test('without raw SQL, any row refuses, whatever the path', async () => {
    for (const path of [STDIO, KEYWORD_PAGE, SEES_PRIVATE]) {
      await expect(refuseRustReadBeforeWrite(rustLike(true), 'query', ROW, path)).rejects.toMatchObject(refusal('query'));
    }
  });

  test('without raw SQL, embeddings on refuses even an empty answer (master stopped on countEmbeddingHeldPages)', async () => {
    for (const path of [STDIO, KEYWORD_PAGE, SEES_PRIVATE]) {
      await expect(refuseRustReadBeforeWrite(rustLike(false), 'search', [], path)).rejects.toMatchObject(refusal('search'));
    }
  });

  test('without raw SQL and embeddings off, an empty keyword page or a caller who sees private pages passes', async () => {
    await asStdioCaller(async () => {
      await refuseRustReadBeforeWrite(rustLike(true), 'search', [], KEYWORD_PAGE);
      await refuseRustReadBeforeWrite(rustLike(true), 'search', [], SEES_PRIVATE);
    });
  });

  test('without raw SQL and embeddings off, the no-grant stdio caller\'s empty query refuses (master refused on searchKeyword)', async () => {
    expect(await asStdioCaller(async () => callerlessPagePolicy())).toBe(false);
    await asStdioCaller(async () => {
      await expect(refuseRustReadBeforeWrite(rustLike(true), 'query', [], STDIO)).rejects.toMatchObject(refusal('query'));
    });
  });

  test('without raw SQL and embeddings off, a read with no caller record (a callerless page filter) passes', async () => {
    expect(callerlessPagePolicy()).toBe(true);
    await refuseRustReadBeforeWrite(rustLike(true), 'query', [], STDIO);
  });
});
