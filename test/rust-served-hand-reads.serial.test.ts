/**
 * Served hand reads with hostile scope arguments (multi-user lane L3, slice h0; coordinator ruling EMBER-L3-a1-hand,
 * 2026-11-28). A remote caller may send the members of OWNER_IPC_REMOTE_HAND_READS (owner-ipc/routes.ts) with arguments
 * it chose. A hostile client that leaves out `excludePrivate`, or sends it false, must not read a private page or a page
 * whose readers leave the caller out; and a member that reads the whole brain with no scope is refused.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - getPage of a private page and of a page readable only by another member, with the flag missing and false, answers
 *      null for the caller; a page whose readers name the caller, and an open page, still answer their text;
 *    - getAllConfig (the whole config table, across every caller) is refused for a remote caller.
 * 2. Fails on: a server that runs getPage with the privacy flag the client sent, or that serves getAllConfig to a remote
 *    caller.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, a real served client, raw frames through the client.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'hand-reads-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** A remote caller whose identity is alice-example. */
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['alice-example'], audience: null, audienceIdentities: [] } as never, fn));

/** The member sent as alice-example on an ordinary frame and inside a transaction she holds. */
async function sendMember(member: string, args: unknown[]): Promise<{ plain: Outcome; held: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const plain = await asAlice(() => settle(conn.request('call', member, args)));
  const ref = await asAlice(() => conn.txn('begin', {})) as string;
  try {
    return { plain, held: await asAlice(() => settle(conn.request('call', member, args, { txn: ref }))) };
  } finally { await asAlice(() => conn.txn('rollback', { txn: ref })).catch(() => undefined); }
}

describeAddon('served hand reads with hostile scope arguments', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-hand-reads-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    await owner.putPage('notes/open', NOTE('Open', 'Open text.'));
    await owner.putPage('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }));
    await owner.putPage('notes/bob', NOTE('Bob', 'Bob text.', { readable_by: ['bob-example'] }));
    await owner.putPage('notes/alice', NOTE('Alice', 'Alice text.', { readable_by: ['alice-example'] }));
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('getPage with the privacy flag missing or false answers null for a private page and for a page the caller may not read', async () => {
    const got: Record<string, string> = {};
    for (const slug of ['notes/secret', 'notes/bob', 'notes/alice', 'notes/open']) {
      for (const [flag, opts] of [['missing', {}], ['false', { excludePrivate: false }]] as const) {
        const { plain, held } = await sendMember('getPage', [slug, opts]);
        for (const [route, out] of [['frame', plain], ['txn', held]] as const) {
          got[`${slug} ${flag} ${route}`] = out.code !== 'ok' ? out.code : out.value === null ? 'null' : String((out.value as { compiled_truth?: unknown }).compiled_truth);
        }
      }
    }
    const want: Record<string, string> = {};
    for (const [slug, text] of [['notes/secret', 'null'], ['notes/bob', 'null'], ['notes/alice', 'Alice text.'], ['notes/open', 'Open text.']] as const) {
      for (const flag of ['missing', 'false']) for (const route of ['frame', 'txn']) want[`${slug} ${flag} ${route}`] = text;
    }
    expect(got).toEqual(want);
  });

  test('getAllConfig is refused for a remote caller on both routes', async () => {
    const { plain, held } = await sendMember('getAllConfig', []);
    expect([plain.code, held.code]).toEqual(['engine_capability_missing', 'engine_capability_missing']);
  });
});
