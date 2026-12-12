/**
 * reindex-search-vector run by a second process on a Rust brain, a client of the brain's owner (owner-ipc/client.ts).
 *
 * 1. Protects: the command's progress callbacks (`tick` of backfillSearchVectors, the line hook of
 *    ensureFactsKeywordIndex) are void notifications the owner sends back, so the client runs the whole reindex: both
 *    backfills report progress and the fts.reindex_in_progress marker the command set first is cleared at the end.
 * 2. Fails on: a client that refuses a callback argument after the marker was written (the run fails half way and
 *    leaves keyword search split, with doctor reporting fts_reindex_incomplete until someone reruns it).
 * 3. Existing coverage: test/reindex-search-vector-pages.serial.test.ts runs the command on an engine in process.
 * 4. Seam: a real PGLite owner served on a real owner socket; the client engine is a bare object with the owner
 *    members installed, as RustEngine.connect does (test/rust-owner-forwarded-writes.test.ts `clientOf`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { runReindexSearchVector } from '../src/commands/reindex-search-vector.ts';
import { FTS_REINDEX_MARKER_KEY, resetFtsLanguageCache } from '../src/core/fts-language.ts';

const ENV_KEY = 'GBRAIN_FTS_LANGUAGE';
const saved = process.env[ENV_KEY];
let dir: string;
let owner: PGLiteEngine;
let served: { close(): Promise<void> };
let client: BrainEngine;
let closeClient: () => void;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-reindex-'));
  owner = new PGLiteEngine();
  await owner.connect({});
  await owner.initSchema();
  for (const n of [1, 2, 3]) {
    await owner.putPage(`notes/n${n}`, { type: 'note', title: `Running dogs ${n}`, compiled_truth: `body ${n}`, timeline: '', frontmatter: {} });
  }
  const server = await serveOwnerEngine(owner, ownerSocketPath(join(dir, 'brain.rust')));
  if (!server) throw new Error('no socket');
  served = server as unknown as { close(): Promise<void> };
  const connection = await connectOwner((server as unknown as { socketPath: string }).socketPath);
  client = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  closeClient = installOwnerClient(client, connection);
}, 120_000);

afterAll(async () => {
  closeClient?.();
  await served?.close();
  await owner?.disconnect();
  if (saved === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = saved;
  resetFtsLanguageCache();
  rmSync(dir, { recursive: true, force: true });
});

describe('reindex-search-vector from a client of the owner', () => {
  test('the backfill progress and the facts index line hook cross the socket, and the marker is cleared', async () => {
    process.env[ENV_KEY] = 'simple';
    resetFtsLanguageCache();
    let error: unknown = null;
    const result = await runReindexSearchVector(client, { yes: true, json: true }).catch((e: unknown) => { error = e; return null; });
    expect(error === null ? null : String((error as Error).message)).toBeNull();
    expect(result?.status).toBe('ok');
    expect(result?.language).toBe('simple');
    expect(await owner.getConfig(FTS_REINDEX_MARKER_KEY)).toBeNull();
    const [row] = await owner.executeRaw<{ v: string }>(`SELECT search_vector::text AS v FROM pages WHERE slug = 'notes/n1'`);
    // 'simple' keeps the word as written; the english stemmer would store 'run' and 'dog'.
    expect(row!.v).toContain("'running'");
  }, 120_000);

  test('a tick passed to backfillSearchVectors runs on the client', async () => {
    const ticks: number[] = [];
    await client.backfillSearchVectors('pages', { lang: 'simple', checkpoint: 'owner_ipc_tick_probe', tick: n => ticks.push(n) });
    expect(ticks.reduce((a, b) => a + b, 0)).toBe(3);
  }, 60_000);
});
