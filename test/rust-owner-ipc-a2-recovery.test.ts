/**
 * A2 confirming-read recovery proof for owner IPC.
 *
 * Protects: when a caller loses its reply after bumpPageRetrievals starts, getPage waits
 * for that orphan before returning a page. The final read therefore observes the exact
 * slug and source and a client does not issue a second retrieval bump. A confirming read
 * that reaches its own deadline reports earlier_call_running without entering the owner.
 *
 * Seam: only the production owner IPC server/client transport. The fake owner deliberately
 * ignores the caller abort, as a real started store call may do. The native case uses the
 * configured addon to verify the digest member's explicit no-cache refusal separately.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { membersWaitingFor } from '../src/core/rust-engine/owner-ipc/confirming-reads.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { OperationError } from '../src/core/ops/contract.ts';

type Page = { id: number; slug: string; source_id: string; title: string };
type PageClient = {
  bumpPageRetrievals(ids: number[]): Promise<void>;
  getPage(slug: string, opts?: { sourceId?: string }): Promise<Page | null>;
  writePageViewDigest(key: unknown, digest: unknown): Promise<void>;
  readPageViewDigest(key: unknown): Promise<unknown>;
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

/** Bounded polling is used only for an observable server state, never as a timing assertion. */
async function waitFor(label: string, ready: () => boolean, timeoutMs = 1_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() >= end) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
}

async function recoveryOwner() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-a2-owner-recovery-'));
  const started = deferred();
  const release = deferred();
  const page: Page = { id: 41, slug: 'notes/a2-recovery', source_id: 'source-a2', title: 'Recovered' };
  const bumpCalls: number[][] = [];
  const getPageCalls: Array<{ slug: string; sourceId: string | undefined }> = [];
  let retrievalWritten = false;
  const owner = {
    kind: 'pglite', capabilities: new Set<string>(),
    // Deliberately does not inspect the owner request signal/abort: it may commit after a lost reply.
    bumpPageRetrievals: async (ids: number[]) => {
      bumpCalls.push([...ids]);
      started.resolve();
      await release.promise;
      retrievalWritten = true;
    },
    getPage: async (slug: string, opts?: { sourceId?: string }) => {
      getPageCalls.push({ slug, sourceId: opts?.sourceId });
      return retrievalWritten && slug === page.slug && opts?.sourceId === page.source_id ? page : null;
    },
    // This models the IPC advice only; native behavior is verified in the separate addon case below.
    writePageViewDigest: async () => {},
    readPageViewDigest: async () => null,
  } as unknown as BrainEngine;
  const server = await serveOwnerEngine(owner, join(dir, 'owner.sock'), { permits: 4 });
  if (!server) throw new Error('owner socket was not created');
  cleanups.push(async () => { release.resolve(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, started: started.promise, release: () => release.resolve(), page, bumpCalls, getPageCalls };
}

async function clientOf(socketPath: string): Promise<PageClient> {
  const connection = await connectOwner(socketPath);
  const client = { kind: 'rust', capabilities: new Set<string>() } as unknown as PageClient;
  const close = installOwnerClient(client as unknown as BrainEngine, connection);
  cleanups.push(() => close());
  return client;
}

describe('A2 owner IPC lost-reply recovery', () => {
  test('a lost bump reply holds getPage until it observes the exact slug and source without a duplicate bump', async () => {
    const owner = await recoveryOwner();
    const client = await clientOf(owner.server.socketPath);
    const controller = new AbortController();
    const first = withRequestSignal(controller.signal, () => client.bumpPageRetrievals([owner.page.id]))
      .then(() => null, error => error as OperationError);

    await owner.started;
    await waitFor('started retrieval bump', () => owner.server.stats().active === 1);
    controller.abort();
    const lost = await first;
    expect(lost).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
    expect(lost!.suggestion).toContain('getPage for that slug and source');

    const confirming = client.getPage(owner.page.slug, { sourceId: owner.page.source_id });
    await waitFor('getPage queued behind orphan', () => owner.server.stats().queued === 1);
    expect(owner.getPageCalls).toEqual([]);
    expect(owner.bumpCalls).toEqual([[owner.page.id]]);

    owner.release();
    await expect(confirming).resolves.toEqual(owner.page);
    expect(owner.getPageCalls).toEqual([{ slug: owner.page.slug, sourceId: owner.page.source_id }]);
    expect(owner.bumpCalls).toEqual([[owner.page.id]]);
    await waitFor('owner drain', () => owner.server.stats().active === 0 && owner.server.stats().queued === 0);
  });

  test('a timeout while getPage is held says earlier_call_running and never reads stale state', async () => {
    const owner = await recoveryOwner();
    const client = await clientOf(owner.server.socketPath);
    await withReadDeadline(Date.now() + 150, () => client.bumpPageRetrievals([owner.page.id])).catch(() => undefined);
    await owner.started;
    const held = await withReadDeadline(Date.now() + 100, () => client.getPage(owner.page.slug, { sourceId: owner.page.source_id }))
      .then(() => null, error => error as OperationError);

    expect(held).toMatchObject({ code: 'owner_unavailable', reason: 'earlier_call_running', retryable: false });
    expect(held!.detail).toContain('earlier=bumpPageRetrievals');
    expect(held!.detail).toContain('ran=false');
    expect(owner.getPageCalls).toEqual([]);
    expect(owner.bumpCalls).toEqual([[owner.page.id]]);
    owner.release();
    await waitFor('orphan drain', () => owner.server.stats().active === 0);
  });

  test('the map holds only the retrieval confirmation and does not hold a refused digest write', () => {
    expect([...membersWaitingFor('bumpPageRetrievals')]).toEqual(['getPage']);
    expect([...membersWaitingFor('writePageViewDigest')]).toEqual([]);
  });
});

// Test processes reserve GBRAIN_RUST_ENGINE_ADDON for the engine loader; keep this explicit test-only
// override so a copied proof can select the required external addon without relying on checkout artifacts.
const addonPath = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON;
const addonRequired = process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
if (!addonPath && addonRequired) throw new Error('GBRAIN_TEST_RUST_ENGINE_ADDON is required for the native digest proof');
let addon: RustAddon | undefined;
const nativeEngines: RustEngine[] = [];
const nativeDirs: string[] = [];
afterEach(async () => {
  for (const engine of nativeEngines.splice(0)) await engine.disconnect().catch(() => undefined);
  for (const dir of nativeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('A2 page-view digest advice on the configured native addon', () => {
  (addonPath ? test : test.skip)('digest reads and writes refuse page_body explicitly without changing a populated page', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-a2-digest-noop-'));
    nativeDirs.push(dir);
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
    const engine = openRustEngine({ addon, databasePath: dir });
    nativeEngines.push(engine);
    await engine.connect({ engine: 'pglite', database_path: dir } as never);
    const page = await engine.putPage('notes/digest-refusal', { type: 'note', title: 'Digest', compiled_truth: 'preserved', timeline: '' });
    const before = await engine.getPage(page.slug, { sourceId: 'default' });
    const key = { pageId: page.id, revision: 'r1', view: 'read' as const, audience: 'trusted' };
    const digest = { total_bytes: 9, total_lines: 1, sha256: null };

    for (const call of [() => engine.readPageViewDigest(key),
      () => engine.writePageViewDigest(key, digest),
      () => engine.writePageViewDigest(key, { ...digest, total_bytes: 10 })]) {
      await expect(call()).rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'page_body' });
    }
    expect(await engine.getPage(page.slug, { sourceId: 'default' })).toEqual(before);
  });
});
