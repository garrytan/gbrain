/**
 * A session handle names one session of one addon image's table. Two distinct addon files can be loaded in one process
 * (addon-loader.ts), and each numbers its sessions on its own, so a handle minted by one must never be read as a session
 * of the other: a write transaction on the second engine under the first engine's session must be refused.
 *
 * Needs the addon `bun run rust:build` writes (or GBRAIN_TEST_RUST_ENGINE_ADDON).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { hashToken } from '../src/core/utils.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';

if (!existsSync(rustArmAddonPath()) && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const HAVE_ADDON = existsSync(rustArmAddonPath());

let saved: string | undefined;
let dir: string;
let first: RustEngine;
let second: RustEngine;
const page = { type: 'note', title: 'Two images', compiled_truth: 'written under another engine\'s session', frontmatter: {} } as never;
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

async function open(addonFile: string, name: string, members: string[], owner: string, secrets: Record<string, string>): Promise<RustEngine> {
  const databasePath = join(dir, name);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonFile } });
  const engine = openRustEngine({ addon, databasePath });
  await engine.connect({ engine: 'rust', database_path: databasePath } as never);
  await engine.initSchema();
  for (const id of members) await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
  await engine.setConfig('access.owner_member', owner);
  for (const [member, secret] of Object.entries(secrets)) {
    await (engine as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken({ name: `${member}-key`, token_hash: hashToken(secret), scopes: ['read', 'write'], permissions: {}, member_id: member });
  }
  // The mode is the store's own answer at open: reopen with the switch set.
  await engine.disconnect();
  process.env.GBRAIN_RUST_MULTIUSER = '1';
  await engine.connect({ engine: 'rust', database_path: databasePath } as never);
  return engine;
}

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  saved = process.env.GBRAIN_RUST_MULTIUSER;
  delete process.env.GBRAIN_RUST_MULTIUSER;
  dir = mkdtempSync(join(tmpdir(), 'gbrain-two-images-'));
  const copy = join(dir, 'second-image.node');
  copyFileSync(rustArmAddonPath(), copy);
  first = await open(rustArmAddonPath(), 'first', ['alice-example'], 'alice-example', { 'alice-example': 'secret-alice' });
  second = await open(copy, 'second', ['bob-example'], 'bob-example', { 'bob-example': 'secret-bob' });
});

afterAll(async () => {
  await first?.disconnect();
  await second?.disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
});

describe.skipIf(!HAVE_ADDON)('a session of one addon image', () => {
  test('is not read as a session of another image that numbered its own session the same', async () => {
    const mine = await openPrincipalSession(first.openStore('first'), 'secret-alice');
    const theirs = await openPrincipalSession(second.openStore('second'), 'secret-bob');
    try {
      // Control: the second image's own session writes on the second engine.
      expect(await code(theirs.run('put_page', { readOnly: false }, () => second.transaction(async (tx) => { await tx.putPage('notes/own-image', page); })))).toBe('ok');
      // Each image has minted one session, so both hold the same number.
      const outcome = await code(mine.run('put_page', { readOnly: false }, () => second.transaction(async (tx) => { await tx.putPage('notes/other-image', page); })));
      expect(outcome).toBe('permission_denied');
    } finally { mine.release(); theirs.release(); }
    expect(await second.getPage('notes/other-image')).toBeNull();
  });
});
