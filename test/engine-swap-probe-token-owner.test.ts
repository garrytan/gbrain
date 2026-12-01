/**
 * The engine swap run's probe token under its store fence (src/core/rust-engine/swap-probe-token-op.ts,
 * src/core/rust-engine/swap-run.ts, src/commands/engine-swap.ts `defaultProbeTokenCall`).
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 * Fails on: a probe token the fence refuses (the run could never check its brain server), a probe token minted as an
 * owner token (full owner scopes for a brain id check), a probe key left behind after the removal, a mint with no
 * expiry, a mint for a run that does not hold the fence, a run mark that lets another write through, a remote caller
 * that mints or removes the token (in process or over the owner socket).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { forwardWholeOperation } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { engineSwapProbeToken } from '../src/core/rust-engine/swap-probe-token-op.ts';
import { withSwapRun } from '../src/core/rust-engine/swap-run.ts';
import { defaultProbeTokenCall, defaultStoreFence, openRustStoreEngine } from '../src/commands/engine-swap.ts';
import { withEnv } from './helpers/with-env.ts';
import { probeTokenName } from '../src/core/engine-swap/probe-token.ts';
import { authenticateToken, OWNER_TOKEN_EXPIRES_CONFIG_KEY, OWNER_TOKEN_IDS_CONFIG_KEY, PROBE_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import type { OperationError } from '../src/core/ops/contract.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const ADDON_ENV = { GBRAIN_RUST_ENGINE_ADDON: BUILT };
const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(() => undefined, (error: OperationError) => error.code ?? (error as Error).message);
const page = (n: string) => ({ type: 'note' as const, title: n, compiled_truth: `Body of ${n}.`, timeline: '' });
const soon = () => Date.now() + 60_000;

let addon: RustAddon;
let root: string;

async function ownerAndClient(name: string): Promise<{ dir: string; owner: RustEngine; client: RustEngine; close(): Promise<void> }> {
  const dir = join(root, name);
  const owner: RustEngine = openRustEngine({ addon, databasePath: dir });
  await owner.connect({ engine: 'pglite', database_path: dir } as never);
  const client: RustEngine = openRustEngine({ addon, databasePath: dir });
  await client.connect({ engine: 'pglite', database_path: dir } as never);
  return { dir, owner, client, close: async () => { await client.disconnect(); await owner.disconnect(); } };
}

const probeRows = async (engine: RustEngine, runId: string) =>
  (await engine.listAccessTokens()).filter(r => r.name === probeTokenName(runId));

(HAVE_ADDON ? describe : describe.skip)('the swap run probe token under its store fence', () => {
  beforeAll(async () => {
    addon = await loadRustAddon({ env: ADDON_ENV });
    root = mkdtempSync(join(tmpdir(), 'gbrain-swaptoken-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a client of the owner mints the token as the run while the store is fenced, and only the run writes', async () => {
    const w = await ownerAndClient('fenced');
    try {
      await defaultStoreFence(w.dir, { env: ADDON_ENV })('install', 'run-a');
      const expiresAt = soon();
      const minted = await defaultProbeTokenCall(w.client, 'mint', 'run-a', expiresAt);
      expect(minted?.token).toMatch(/^gbrain_/);
      const who = await authenticateToken(w.owner, minted!.token);
      expect(who).toMatchObject({ kind: 'probe_token', expiresAt });
      const [row] = await probeRows(w.owner, 'run-a');
      expect(row!.scopes).toEqual(['read']);
      expect(JSON.parse((await w.owner.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY))!)).toEqual({ [row!.id]: expiresAt });
      // It is never an owner token: the owner keys stay empty the whole time.
      expect(await w.owner.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
      expect(await w.owner.getConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY)).toBeNull();
      // The run's mark stayed with its own calls: the owner's other writes, and the client's, are still refused.
      expect(await codeOf(w.owner.putPage('notes/during', page('during')))).toBe('engine_swap_write_fenced');
      expect(await codeOf(w.client.setConfig('k', 'v'))).toBe('engine_swap_write_fenced');
      await defaultProbeTokenCall(w.client, 'remove', 'run-a');
      const rows = await probeRows(w.owner, 'run-a');
      expect(rows.length).toBe(1);
      expect(rows[0]!.revoked_at).not.toBeNull();
      expect(await w.owner.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
      expect(await w.owner.getConfig(OWNER_TOKEN_IDS_CONFIG_KEY)).toBeNull();
      expect(await w.owner.getConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY)).toBeNull();
    } finally {
      await w.close();
    }
  }, 60_000);

  test('a mint with no expiry is refused and makes no token, and a second mint replaces the first', async () => {
    const w = await ownerAndClient('expiry');
    try {
      await defaultStoreFence(w.dir, { env: ADDON_ENV })('install', 'run-e');
      expect(await codeOf(defaultProbeTokenCall(w.client, 'mint', 'run-e'))).toContain('a mint needs its expiry time');
      expect(await probeRows(w.owner, 'run-e')).toEqual([]);
      expect(await w.owner.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY)).toBeNull();
      const first = await defaultProbeTokenCall(w.client, 'mint', 'run-e', soon());
      const second = await defaultProbeTokenCall(w.client, 'mint', 'run-e', soon());
      await expect(authenticateToken(w.owner, first!.token)).rejects.toThrow();
      expect(await authenticateToken(w.owner, second!.token)).toMatchObject({ kind: 'probe_token' });
      const live = (await probeRows(w.owner, 'run-e')).filter(r => r.revoked_at === null);
      expect(live.length).toBe(1);
      expect(Object.keys(JSON.parse((await w.owner.getConfig(PROBE_TOKEN_IDS_CONFIG_KEY))!))).toEqual([live[0]!.id]);
    } finally {
      await w.close();
    }
  }, 60_000);

  test('a run mints on an unfenced store, but another run\'s fence refuses its mint, and its mark passes no write', async () => {
    const w = await ownerAndClient('other-run');
    try {
      // Before any fence the run mints (the run mints before it fences the store), and removes it again.
      const early = await defaultProbeTokenCall(w.client, 'mint', 'run-b', soon());
      expect(await authenticateToken(w.owner, early!.token)).toMatchObject({ kind: 'probe_token' });
      await defaultProbeTokenCall(w.client, 'remove', 'run-b');
      await expect(authenticateToken(w.owner, early!.token)).rejects.toThrow();
      await defaultStoreFence(w.dir, { env: ADDON_ENV })('install', 'run-a');
      expect(await codeOf(defaultProbeTokenCall(w.client, 'mint', 'run-b', soon()))).toContain('fenced for another swap run (run-a)');
      expect(await codeOf(defaultProbeTokenCall(w.owner, 'mint', 'run-b', soon()))).toContain('fenced for another swap run (run-a)');
      // The Rust store checks the run itself: another run's mark is refused like an unmarked write.
      expect(await codeOf(withSwapRun('run-b', () => w.owner.setConfig('k', 'v')))).toBe('engine_swap_write_fenced');
      expect((await probeRows(w.owner, 'run-b')).filter(r => r.revoked_at === null)).toEqual([]);
      // After the run accepts, its own mint is refused: the run is past its probe.
      await defaultStoreFence(w.dir, { env: ADDON_ENV })('accept', 'run-a');
      expect(await codeOf(defaultProbeTokenCall(w.client, 'mint', 'run-a', soon()))).toContain('run-a already accepted its probe');
      // A later run on a store an earlier run accepted mints before its own fence, as the first run did.
      expect(await authenticateToken(w.owner, (await defaultProbeTokenCall(w.client, 'mint', 'run-c', soon()))!.token)).toMatchObject({ kind: 'probe_token' });
    } finally {
      await w.close();
    }
  }, 60_000);

  test('a remote caller is refused in process and over the owner socket, and no token is made', async () => {
    const w = await ownerAndClient('remote');
    try {
      await defaultStoreFence(w.dir, { env: ADDON_ENV })('install', 'run-r');
      expect(await withRemoteCaller(true, () => codeOf(engineSwapProbeToken(w.owner, 'mint', 'run-r', soon())))).toBe('engine_capability_missing');
      expect(await withRemoteCaller(true, () => codeOf(engineSwapProbeToken(w.owner, 'remove', 'run-r')))).toBe('engine_capability_missing');
      const sent = withRemoteCaller(true, () => forwardWholeOperation(w.client, 'engineSwapProbeToken', ['mint', 'run-r', soon()]));
      expect(sent).toBeDefined();
      expect(await codeOf(sent!)).toBe('engine_capability_missing');
      expect(await probeRows(w.owner, 'run-r')).toEqual([]);
    } finally {
      await w.close();
    }
  }, 60_000);

  test('the store the probe token is minted in is this machine\'s, even when the environment names a brain server', async () => {
    const w = await ownerAndClient('local-store');
    try {
      await w.owner.putPage('notes/here', page('here'));
      // An unreachable server: a mint routed to it would fail; the local store answers.
      const opened = await withEnv({ ...ADDON_ENV, GBRAIN_RUST_MULTIUSER: '1', GBRAIN_RUST_SERVER_URL: 'gbrain+tls://127.0.0.1:1' },
        () => openRustStoreEngine(w.dir));
      try {
        expect((await opened.getPage('notes/here'))?.title).toBe('here');
      } finally {
        await opened.disconnect();
      }
    } finally {
      await w.close();
    }
  }, 60_000);
});
