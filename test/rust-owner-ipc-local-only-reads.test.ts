/**
 * The hand reads refused for a remote caller still only read for a local caller.
 *
 * Fourteen hand reads left OWNER_IPC_REMOTE_HAND_READS for OWNER_IPC_REMOTE_DENY: ten that read across every caller
 * with no scope a server can narrow (getAllConfig and the nine of UNSCOPED_UNREACHED), and four that no remote operation
 * reaches (coordinator ruling EMBER-L3-excl-candidates). Leaving the remote list took them out of
 * `ownerMemberOnlyReads` (routes.ts), which a local caller reads for two things: a lost answer of a read is safe to
 * rerun, and a local call of a read waits in the store's read lane, not behind queued writes (rust-engine.ts, readView).
 * Each of the fourteen only reads: its Rust store method takes `&self` and reaches the store only through `self.read()`,
 * a snapshot reader that has no write, lock or cache-fill method (gbrain-store lib.rs).
 *
 * Authoring gate:
 *  1. Protects: for each of the fourteen, a local caller gets "safe to rerun" after a lost answer and the read lane;
 *     a remote caller is still refused by name.
 *  2. Fails when: a hand read moves to OWNER_IPC_REMOTE_DENY without OWNER_IPC_LOCAL_ONLY_READS (the state of
 *     6029b159c8), or one of them goes back to the remote list.
 *  3. Existing coverage: test/rust-owner-ipc-confirming-reads.test.ts reads the classes only through the confirming
 *     table; no test pinned rerun advice or the read lane for these members by name.
 *  4. No production seam: the test reads exported route helpers and swaps the store's read-lane handle, as
 *     test/rust-store-read-lane.test.ts does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import {
  OWNER_IPC_REMOTE_DENY, OWNER_IPC_REMOTE_READS, ownerCallCancelled, ownerCallTimeout, ownerGone, ownerMemberOnlyReads,
} from '../src/core/rust-engine/owner-ipc/routes.ts';
import type { RustStore } from '../src/core/rust-engine/store.ts';
import { withEnv } from './helpers/with-env.ts';

/** Each refused hand read, with arguments a local caller may send, and the store member its call reaches. */
const DENIED_READS: ReadonlyArray<[member: string, args: unknown[], storeMember: string]> = [
  ['getAllConfig', [], 'getAllConfig'],
  ['batchLoadEmotionalInputs', [['notes/seed']], 'batchLoadEmotionalInputs'],
  ['getChunkReuseRows', ['notes/seed', {}], 'getChunkReuseRows'],
  ['getContradictionCacheEntry', [{ chunk_a_hash: 'a', chunk_b_hash: 'b', model_id: 'm', prompt_version: 'p', truncation_policy: 't' }],
    'getContradictionCacheEntry'],
  ['getDreamVerdict', ['notes/seed.md', 'hash'], 'getDreamVerdict'],
  ['getFile', ['default', 'notes/seed.md'], 'getFile'],
  ['listEvalCandidates', [{}], 'listEvalCandidates'],
  ['listStalePagesForExtraction', [{ batchSize: 10 }], 'listStalePagesForExtraction'],
  ['listStaleTakes', [{}], 'listStaleTakes'],
  ['sumStaleChunkChars', [{}], 'sumStaleChunkChars'],
  ['getPageTimestamps', [['notes/seed']], 'getPageTimestamps'],
  ['getTakeEmbeddings', [[1]], 'getTakeEmbeddings'],
  ['resolveSlugWithAliasDetailed', ['notes/seed', 'default'], 'resolveSlugWithAliasDetailed'],
  ['searchKeywordChunks', ['seed', {}], 'searchKeywordChunks'],
];
const MEMBERS = DENIED_READS.map(([member]) => member);

describe('a refused hand read for a local caller', () => {
  test('each one only reads, so a lost answer is safe to rerun', () => {
    expect(MEMBERS.filter(member => !ownerMemberOnlyReads(member))).toEqual([]);
    for (const member of MEMBERS) {
      for (const error of [ownerCallCancelled(member, true), ownerCallTimeout(member, 300, 'sent'), ownerGone(member, 42, true)]) {
        expect({ member, ...error }).toMatchObject({ member, code: 'owner_unavailable', reason: 'outcome_unknown', retryable: true });
        expect(error.suggestion).toContain(`Before you rerun ${member}: it only reads, so nothing was written and running it again is safe.`);
      }
    }
  });

  test('each one is still refused for a remote caller by name', () => {
    // The refusal on the served wire is pinned by test/rust-served-hand-reads.serial.test.ts (both routes).
    expect(MEMBERS.filter(member => OWNER_IPC_REMOTE_READS.has(member))).toEqual([]);
    expect(MEMBERS.filter(member => !(member in OWNER_IPC_REMOTE_DENY))).toEqual([]);
  });
});

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON || BUILT;
const HAVE_ADDON = TARGET !== null && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${ADDON} does not exist; run bun run rust:build`);
}

(HAVE_ADDON ? describe : describe.skip)('a refused hand read on a local Rust brain', () => {
  let dir: string;
  let engine: RustEngine;

  beforeAll(async () => {
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } });
    dir = mkdtempSync(join(tmpdir(), 'gbrain-local-only-reads-'));
    const databasePath = join(dir, 'brain');
    await withEnv({ GBRAIN_RUST_MULTIUSER: undefined, GBRAIN_RUST_COMMIT_LOG: undefined }, async () => {
      engine = openRustEngine({ addon, databasePath } as never);
      await engine.connect({ engine: 'rust', database_path: databasePath } as never);
    });
    await engine.putPage('notes/seed', { type: 'note', title: 'seed', compiled_truth: 'seed text', timeline: '' } as never);
  });

  afterAll(async () => {
    await engine?.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('each one waits in the read lane, not behind queued writes', async () => {
    const store = engine.openStoreIfOpen('getPage') as RustStore & { readBrain?: object };
    const real = store.readBrain!;
    expect(real).toBeDefined();
    const seen = new Set<string>();
    (store as { readBrain?: object }).readBrain = new Proxy(real, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => { seen.add(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); };
      },
    });
    const missed: string[] = [];
    try {
      for (const [member, args, storeMember] of DENIED_READS) {
        await (engine as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[member](...args);
        if (!seen.has(storeMember)) missed.push(member);
      }
    } finally {
      (store as { readBrain?: object }).readBrain = real;
    }
    expect(missed).toEqual([]);
  });
});
