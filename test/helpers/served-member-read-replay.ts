/**
 * A member read retry is a new authorization decision, not a replay-cache lookup. The server must never return the
 * body it cached before the page became private or the credential was revoked. Both ways the Rust store enables
 * multi-user mode (environment and persisted config) use the same real listener, member key and raw v3 frames.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { listenServed, type ServedListener } from '../../src/core/rust-engine/served/listener.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../../src/core/rust-engine/served/framing.ts';
import { decodeError, decodeValue, encodeValue, type Wire } from '../../src/core/rust-engine/owner-ipc/codec.ts';
import { loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from '../engine-parity/rust-arm.ts';

export const HAVE_MEMBER_REPLAY_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_MEMBER_REPLAY_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_MEMBER_REPLAY_ADDON ? describe : describe.skip;
const savedMultiuser = process.env.GBRAIN_RUST_MULTIUSER;
const NOTE = (body: string, frontmatter: Record<string, unknown>) => ({ type: 'note', title: 'Replay', compiled_truth: body, timeline: '', frontmatter }) as never;

type Peer = {
  send(frame: object): void;
  next(): Promise<Record<string, unknown>>;
  close(): void;
};

async function openPeer(listener: ServedListener, token: string): Promise<Peer> {
  const socket = await new Promise<net.Socket>(resolve => {
    const opened = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => resolve(opened));
    opened.on('error', () => {});
  });
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(frame: Record<string, unknown>) => void> = [];
  readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: frame => {
    const waiter = waiters.shift();
    if (waiter) waiter(frame); else queue.push(frame);
  }, onBad: () => {} });
  const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<Record<string, unknown>>(resolve => waiters.push(resolve));
  const send = (frame: object) => socket.write(encodeLengthFrame(frame)!);
  send({ t: 'hello', v: 3, version: 3, caps: ['request_ids'], auth: { scheme: 'bearer', token } });
  expect((await next()).t).toBe('hello');
  return { send, next, close: () => socket.destroy() };
}

export function registerServedMemberReadReplay(routes: ReadonlyArray<'env' | 'config'> = ['env', 'config']): void {
for (const route of routes) describeAddon(`member replay authorization (${route} route)`, () => {
  let dir = '';
  let owner: RustEngine;
  let listener: ServedListener;
  let privateToken = '';
  let revokedToken = '';
  let revokedTokenId = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-member-replay-${route}-`));
    if (route === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
    else {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
      await seed.connect({ engine: 'rust', database_path: dir } as never);
      await seed.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
      await seed.disconnect();
    }
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => true } } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const engine = owner as unknown as BrainEngine;
    await addMember(engine, 'alice-example');
    await setOwner(engine, 'alice-example');
    await addMember(engine, 'bob-example');
    const mint = async (name: string) => {
      const key = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: key.id }, { member: 'bob-example' });
      return key;
    };
    privateToken = (await mint('member-replay-private')).token;
    const revocable = await mint('member-replay-revoked');
    revokedToken = revocable.token;
    revokedTokenId = revocable.id;
    await owner.putPage('notes/replay-private', NOTE('before-private', { readable_by: ['bob-example'] }));
    await owner.putPage('notes/replay-revoked', NOTE('before-revoke', { readable_by: ['bob-example'] }));
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    if (savedMultiuser === undefined) delete process.env.GBRAIN_RUST_MULTIUSER;
    else process.env.GBRAIN_RUST_MULTIUSER = savedMultiuser;
  });

  async function read(peer: Peer, id: number, req: string, slug: string, retry = false): Promise<Record<string, unknown>> {
    peer.send({ t: 'call', id, member: 'getPage', args: encodeValue([slug, {}]), remote: true, req, ...(retry ? { retry: true } : {}) });
    return await peer.next();
  }

  test('a page made private between identical frames returns no cached body', async () => {
    const peer = await openPeer(listener, privateToken);
    try {
      const req = randomUUID();
      const first = await read(peer, 1, req, 'notes/replay-private');
      expect((decodeValue(first.value as Wire) as { compiled_truth?: unknown }).compiled_truth).toBe('before-private');
      await owner.putPage('notes/replay-private', NOTE('after-private', { visibility: 'private' }));
      const second = await read(peer, 2, req, 'notes/replay-private', true);
      expect({ ok: second.ok, value: second.ok === true ? decodeValue(second.value as Wire) : null }).toEqual({ ok: true, value: null });
    } finally { peer.close(); }
  });

  test('a revoked member credential rejects an identical resend instead of returning the cached body', async () => {
    const peer = await openPeer(listener, revokedToken);
    try {
      const req = randomUUID();
      const first = await read(peer, 1, req, 'notes/replay-revoked');
      expect((decodeValue(first.value as Wire) as { compiled_truth?: unknown }).compiled_truth).toBe('before-revoke');
      await owner.revokeAccessToken(revokedTokenId);
      const second = await read(peer, 2, req, 'notes/replay-revoked', true);
      expect(second.ok).toBe(false);
      expect(decodeError(second.error as Wire)).toMatchObject({ code: 'permission_denied', reason: 'grant_moved' });
      expect(JSON.stringify(second)).not.toContain('before-revoke');
    } finally { peer.close(); }
  });
});
}
