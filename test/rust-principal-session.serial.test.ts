/**
 * Multi-user lane L4 (principal-session.ts, rust/crates/gbrain-store/src/scope.rs, napi families/access_scope.rs): a
 * session for one authenticated connection on a real Rust store. Fail closed: only a live key bound to an enabled member
 * opens one (the owner's or another member's; ruling A1 taken 2026-11-28); a read-only key cannot run a write member; a change committed after the session opened refuses its next call; with
 * multi-user mode off no session opens at all. The mode is the store's own answer, fixed when the store opens
 * (I-0.v2, store.ts `openRustStore`): the cases open the brain with GBRAIN_RUST_MULTIUSER=1 set, and a store opened
 * without it refuses sessions even when the switch is set afterwards.
 *
 * Needs the addon `bun run rust:build` writes (or GBRAIN_TEST_RUST_ENGINE_ADDON).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { hashToken } from '../src/core/utils.ts';
import { withCallerAccess, withoutCallerAccess } from '../src/core/search/private-visibility.ts';
import { selfChecked } from '../src/core/rust-engine/access-self-check.ts';
import { engineScopeStore } from '../src/core/engine-scope-store.ts';
import { noteSchemaVersion, schemaVersionSeen } from '../src/core/migrate-pending.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);

const SWITCHES = ['GBRAIN_RUST_MULTIUSER'] as const;
const saved: Record<string, string | undefined> = {};
let engine: RustEngine;
let addon: Awaited<ReturnType<typeof loadRustAddon>>;
let dir: string;
const ids: Record<string, string> = {};

async function token(name: string, secret: string, member: string | null, scopes: string[]): Promise<string> {
  const row = { name, token_hash: hashToken(secret), scopes, permissions: {}, member_id: member };
  const { id } = await (engine as unknown as { insertAccessToken(r: unknown): Promise<{ id: string }> }).insertAccessToken(row);
  return id;
}

const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const message = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as Error).message; } };

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  for (const k of SWITCHES) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), 'gbrain-principal-session-'));
  addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } });
  engine = openRustEngine({ addon, databasePath: join(dir, 'db') });
  // Single-user first: the brain is created and seeded with the switch off.
  await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
  await engine.initSchema();
  for (const id of ['owner-example', 'alice-example']) {
    await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
  }
  await engine.setConfig('access.owner_member', 'owner-example');
  ids.owner = await token('owner-key', 'secret-owner', 'owner-example', ['read', 'write']);
  ids.ownerRead = await token('owner-read-key', 'secret-owner-read', 'owner-example', ['read']);
  ids.alice = await token('alice-key', 'secret-alice', 'alice-example', ['read', 'write']);
  ids.unbound = await token('unbound-key', 'secret-unbound', null, ['read', 'write']);
});

/** Reopens the brain with the multi-user switch set, so the store resolves multi-user mode at open. */
async function reopenMultiuser(): Promise<void> {
  await engine.disconnect();
  process.env.GBRAIN_RUST_MULTIUSER = '1';
  await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
  expect(store().multiuser).toBe(true);
}

afterAll(async () => {
  if (!HAVE_ADDON) return;
  await engine?.disconnect();
  rmSync(dir, { recursive: true, force: true });
  for (const k of SWITCHES) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const store = () => engine.openStore('principal-session-test');

describe.skipIf(!HAVE_ADDON)('a multi-user session on a Rust store', () => {
  test('with multi-user mode off no session opens, even for the owner', async () => {
    expect(store().multiuser).toBe(false);
    expect(await code(openPrincipalSession(store(), 'secret-owner'))).toBe('permission_denied');
  });

  test('a store opened single-user stays single-user when the switch is set afterwards', async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    try {
      expect(store().multiuser).toBe(false);
      expect(await code(openPrincipalSession(store(), 'secret-owner'))).toBe('permission_denied');
    } finally { delete process.env.GBRAIN_RUST_MULTIUSER; }
  });

  // Every case below runs on the brain reopened with the switch set (the store resolved multi-user mode at open).
  test('the brain reopens in multi-user mode', async () => {
    await reopenMultiuser();
  });

  test('the owner key opens a session that admits reads and writes', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    expect(session.grant.scopes).toContain('write');
    expect(await code(session.admit('getConfig'))).toBe('ok');
    expect(await code(session.admit('setConfig'))).toBe('ok');
    // Tools by their own scope: the read-write key runs read and write tools; a sources-admin tool needs that scope.
    for (const [tool, got] of [['get_page', 'ok'], ['put_page', 'ok'], ['sources_add', 'permission_denied']] as const) expect({ tool, got: await code(session.admit(tool)) }).toEqual({ tool, got });
    session.release();
    expect(await code(session.admit('getConfig'))).toBe('permission_denied');
  });

  test('another enabled member\'s key opens a session as that member', async () => {
    const session = await openPrincipalSession(store(), 'secret-alice');
    expect(session.grant.scopes).toContain('write');
    // The store builds the caller record for the token's own member: alice's identity, not the owner's.
    const record = await store().brain.scopeCallerRecord(session.handle, { readOnly: true, privateReadableSources: [], privateFactSources: [] }) as { identity?: string[]; owner?: boolean };
    expect({ alice: record.identity?.includes('member:alice-example'), owner: record.owner }).toEqual({ alice: true, owner: false });
    expect(await code(session.admit('getConfig'))).toBe('ok');
    expect(await code(session.admit('get_page'))).toBe('ok');
    session.release();
  });

  test('every other credential is refused with one message that names no case', async () => {
    await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    await token('bob-key', 'secret-bob', 'bob-example', ['read', 'write']);
    await engine.setAccessMemberDisabled('bob-example', true);
    const msgs = await Promise.all(['secret-bob', 'secret-unbound', 'no-such-key', ''].map(k => message(openPrincipalSession(store(), k))));
    expect(new Set(msgs).size).toBe(1);
    expect(msgs[0]).toContain('cannot open a multi-user session on this brain');
    expect(msgs[0]).not.toContain('owner');
  });

  test('disabling a member refuses the next call of its open session', async () => {
    const session = await openPrincipalSession(store(), 'secret-alice');
    expect(await code(session.admit('getConfig'))).toBe('ok');
    await engine.setAccessMemberDisabled('alice-example', true);
    try {
      expect(await code(session.admit('getConfig'))).toBe('permission_denied');
      expect(await code(openPrincipalSession(store(), 'secret-alice'))).toBe('permission_denied');
    } finally { await engine.setAccessMemberDisabled('alice-example', false); }
  });

  test('an owner key without the write scope runs reads only; an unknown member counts as a write', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner-read');
    expect(await code(session.admit('getConfig'))).toBe('ok');
    expect(await code(session.admit('setConfig'))).toBe('permission_denied');
    expect(await code(session.admit('noSuchMember'))).toBe('permission_denied');
    // A tool call (serve --http passes the operation name) is classified by the operation's own scope: a read tool runs,
    // a write, sources-admin or unknown tool refuses.
    for (const tool of ['get_page', 'list_pages', 'search', 'get_tags', 'get_backlinks', 'find_pages']) expect({ tool, got: await code(session.admit(tool)) }).toEqual({ tool, got: 'ok' });
    for (const tool of ['put_page', 'add_tag', 'sources_add', 'no_such_tool']) expect({ tool, got: await code(session.admit(tool)) }).toEqual({ tool, got: 'permission_denied' });
    session.release();
  });

  test('a revoke committed after the session opened refuses its next call', async () => {
    const extra = await token('owner-key-2', 'secret-owner-2', 'owner-example', ['read', 'write']);
    const session = await openPrincipalSession(store(), 'secret-owner-2');
    expect(await code(session.admit('getConfig'))).toBe('ok');
    await (engine as unknown as { revokeAccessToken(id: string): Promise<unknown> }).revokeAccessToken(extra);
    expect(await code(session.admit('getConfig'))).toBe('permission_denied');
    expect(await code(openPrincipalSession(store(), 'secret-owner-2'))).toBe('permission_denied');
  });

  test('moving the owner to another member refuses the old owner session', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    await engine.setConfig('access.owner_member', 'alice-example');
    expect(await code(session.admit('getConfig'))).toBe('permission_denied');
    await engine.setConfig('access.owner_member', 'owner-example');
    expect(await code(session.admit('getConfig'))).toBe('permission_denied');
  });

  test('a session call reads under the record the store builds, not one the client set', async () => {
    await engine.putPage('notes/private-example', { type: 'note', title: 'P', compiled_truth: 'x', frontmatter: { visibility: 'private' } } as never);
    const read = () => engine.readPageHiddenFromCaller('default', 'notes/private-example', { policy: 'read' });
    // A remote client's own record (a stranger who may not read private pages) hides the page.
    expect(await withCallerAccess({ identity: ['member:mallory-example'], hidePrivate: true }, read)).toBe(true);
    let derived = 0;
    const addon = { deriveAccessPolicy: (ctx: unknown) => { derived++; return (engine.addon as unknown as { deriveAccessPolicy(c: unknown): unknown }).deriveAccessPolicy(ctx); } };
    const session = await openPrincipalSession(store(), 'secret-owner', addon);
    // The owner's session reads it, even inside the stranger's record, and every policy came from the store.
    for (const readOnly of [false, true]) {
      // A read-only call carries the owner's member lineage, served as the owner read rule.
      const seen = await withCallerAccess({ identity: ['member:mallory-example'], hidePrivate: true },
        () => session.run('readPageHiddenFromCaller', { readOnly }, read));
      expect({ readOnly, seen }).toEqual({ readOnly, seen: false });
    }
    expect(derived).toBeGreaterThan(1);
    session.release();
  });

  test('in a session the store refusal stands: no TypeScript policy is used instead', async () => {
    const refusing = { deriveAccessPolicy: () => ({ $refuse: true, why: 'test refusal' }) };
    const session = await openPrincipalSession(store(), 'secret-owner', refusing);
    const err = await session.run('readPageHiddenFromCaller', { readOnly: true },
      () => engine.readPageHiddenFromCaller('default', 'notes/private-example', { policy: 'read' })).catch(e => e);
    expect((err as { code?: string }).code).toBe('engine_capability_missing');
    expect(String((err as Error).message)).toContain('test refusal');
    session.release();
  });

  test('the routed policy builders use the store derivation in a session call', async () => {
    let derived = 0;
    const addon = { deriveAccessPolicy: (ctx: unknown) => { derived++; return (engine.addon as unknown as { deriveAccessPolicy(c: unknown): unknown }).deriveAccessPolicy(ctx); } };
    const session = await openPrincipalSession(store(), 'secret-owner', addon);
    const local = await engine.listOriginClaimants('default', [1]);
    const before = derived;
    const remote = await session.run('listOriginClaimants', { readOnly: false }, () => engine.listOriginClaimants('default', [1]));
    expect(remote).toEqual(local);
    expect(derived).toBeGreaterThan(before);
    // A store that refuses the no-caller flags refuses the call: no TypeScript flags are used instead.
    const refusing = await openPrincipalSession(store(), 'secret-owner', { deriveAccessPolicy: () => ({ $refuse: true, why: 'test refusal' }) });
    const err = await refusing.run('listOriginClaimants', { readOnly: false }, () => engine.listOriginClaimants('default', [1])).catch(e => e);
    expect((err as { code?: string }).code).toBe('engine_capability_missing');
    session.release();
    refusing.release();
  });

  test('in a session the owner-only form follows the store\'s own schema version, not the one TypeScript recorded (A12)', async () => {
    // The owner-only test's form (closed before v320, the lineage function since) is decided by the schema version. A
    // policy with no caller record (row_owner_only here) reads the version from the derivation settings; in a session
    // that is the store's own, whatever version the TypeScript engine scope recorded.
    const seen: unknown[] = [];
    const pure = (engine.addon as unknown as { deriveAccessPolicy(c: unknown): unknown }).deriveAccessPolicy;
    const spy = { deriveAccessPolicy: (ctx: unknown) => { seen.push(ctx); return pure(ctx); } };
    const truth = await engine.getConfig('version');
    const recorded = schemaVersionSeen(engine);
    const form = async (storeVersion: string, tsVersion: number) => {
      await engine.setConfig('version', storeVersion);
      const session = await openPrincipalSession(store(), 'secret-owner', spy);
      noteSchemaVersion(engine, tsVersion);
      try {
        return await session.run('readPageHiddenFromCaller', { readOnly: true }, async () => withoutCallerAccess(() =>
          engineScopeStore.run(engine, () => selfChecked('readPageHiddenFromCaller', { mode: 'row_owner_only' }, () => 'typescript'))));
      } finally { session.release(); }
    };
    try {
      expect(await form('300', 341)).toBe('closed');
      expect((seen.at(-1) as { settings: { scopeSchemaVersion?: number } }).settings.scopeSchemaVersion).toBe(300);
      expect(await form('341', 300)).toBe('fn');
      expect((seen.at(-1) as { settings: { scopeSchemaVersion?: number } }).settings.scopeSchemaVersion).toBe(341);
    } finally {
      await engine.setConfig('version', truth!);
      if (recorded !== undefined) noteSchemaVersion(engine, recorded);
    }
  });

  test('a session call on a read-only key cannot write, and a revoked session runs nothing', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner-read');
    expect(await code(session.run('setConfig', { readOnly: false }, () => engine.setConfig('x', 'y')))).toBe('permission_denied');
    session.release();
    expect(await code(session.run('getConfig', { readOnly: true }, () => engine.getConfig('x')))).toBe('permission_denied');
  });

  test('a handle does not outlive the store that minted it', async () => {
    const session = await openPrincipalSession(store(), 'secret-owner');
    await engine.disconnect();
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    const brain = store().brain;
    expect(await code(brain.checkScope(session.handle))).toBe('permission_denied');
    expect(await code(brain.scopeGrant(session.handle))).toBe('permission_denied');
  });
});
