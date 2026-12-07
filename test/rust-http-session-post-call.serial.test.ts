/**
 * A call that ran under a principal session on the multi-user HTTP server (served/http-session.ts, principal-session.ts)
 * is gated once when it starts; the credential can change while the call runs (the key revoked or rescoped, its member
 * disabled, the brain's owner moved). The caller then must not be told the call succeeded: a call whose key or owner
 * changed mid-call answers `permission_denied` (reason `grant_moved_during_call`) and says whether it may already have
 * written, because a write that committed before the change was seen cannot be undone here (the store's own transaction
 * check closes the write side). A call whose key and owner held answers as before.
 *
 * Two parts: a real multi-user Rust store (the key's session, opened in the store), and a front with no store of its own
 * (a served client, or the owner's second process), where only the owner's key gets in.
 *
 * 1. Protects: a mid-call revoke, rescope or owner move on the store; a mid-call owner move on both storeless fronts;
 *    the refusal is the tool error envelope (`isError`), not a success; an unchanged call answers untouched.
 * 2. Fails on: a gate that checks only when the call starts.
 * 3. Seam: a real Rust store and addon for the store part; the storeless fronts use an engine that answers
 *    `access.owner_member` and nothing else (the gate reads nothing more of it).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { withHttpPrincipalSession, withHttpResourceSession } from '../src/core/rust-engine/served/http-session.ts';
import { hashToken } from '../src/core/utils.ts';
import { resolveTokenGrant } from '../src/core/grants/legacy-token.ts';
import type { SqlQuery } from '../src/core/sql-query.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const OWNER = 'owner-example';
const OTHER = 'alice-example';
const done = { content: [{ type: 'text', text: 'done' }] };
type Failure = { code?: string; message?: string; detail?: string };
const failure = (p: Promise<unknown>) => p.then(() => null, (e: Failure) => ({ code: e.code, message: e.message, detail: e.detail }));

describeAddon('a call whose key or owner changed while it ran, on a real multi-user store', () => {
  const saved = process.env.GBRAIN_RUST_MULTIUSER;
  let engine: RustEngine;
  let dir = '';
  const ids: Record<string, string> = {};
  const key = async (name: string, secret: string, member: string) => {
    const { id } = await (engine as unknown as { insertAccessToken(r: unknown): Promise<{ id: string }> }).insertAccessToken({ name, token_hash: hashToken(secret), scopes: ['read', 'write'], permissions: {}, member_id: member });
    ids[name] = id;
  };
  const run = (secret: string, member: string, readOnly: boolean, during: () => Promise<unknown>) =>
    withHttpPrincipalSession(engine, secret, async session => { await session!.run('get_page', { readOnly }, async () => { await during(); }); return done; }, { id: member });

  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-http-post-call-'));
    engine = openRustEngine({ addon: await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } }), databasePath: join(dir, 'db') });
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    await engine.initSchema();
    for (const id of [OWNER, OTHER]) await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    await engine.setConfig('access.owner_member', OWNER);
    expect(engine.openStore('post-call').multiuser).toBe(true);
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('a call whose key and owner hold answers as before', async () => {
    await key('steady-key', 'secret-steady', OTHER);
    expect(await run('secret-steady', OTHER, true, async () => {})).toEqual(done);
  });

  test('a key revoked while its call ran: the caller gets a refusal, not the result', async () => {
    await key('revoked-key', 'secret-revoked', OTHER);
    const got = await failure(run('secret-revoked', OTHER, true, () => (engine as unknown as { revokeAccessToken(id: string): Promise<unknown> }).revokeAccessToken(ids['revoked-key']!)));
    expect({ code: got?.code, detail: got?.detail }).toEqual({ code: 'permission_denied', detail: expect.stringContaining('reason=grant_moved_during_call') });
  });

  test('a member disabled while its call ran, and an owner moved while the owner\'s call ran, are refused the same way', async () => {
    await key('disabled-key', 'secret-disabled', OTHER);
    await key('owner-key', 'secret-owner', OWNER);
    const disabled = await failure(run('secret-disabled', OTHER, true, () => engine.setAccessMemberDisabled(OTHER, true)));
    await engine.setAccessMemberDisabled(OTHER, false);
    const moved = await failure(run('secret-owner', OWNER, true, () => engine.setConfig('access.owner_member', OTHER)));
    await engine.setConfig('access.owner_member', OWNER);
    expect({ disabled: disabled?.code, moved: moved?.code }).toEqual({ disabled: 'permission_denied', moved: 'permission_denied' });
  });

  test('a refused call says whether it may already have written: a write may have, a read did not', async () => {
    await key('write-key', 'secret-write', OTHER);
    await key('read-key', 'secret-read', OTHER);
    const revoke = (name: string) => () => (engine as unknown as { revokeAccessToken(id: string): Promise<unknown> }).revokeAccessToken(ids[name]!);
    const write = await failure(run('secret-write', OTHER, false, revoke('write-key')));
    const read = await failure(run('secret-read', OTHER, true, revoke('read-key')));
    expect({ write: write?.detail, read: read?.detail }).toEqual({
      write: expect.stringContaining('written=maybe'), read: expect.stringContaining('written=nothing'),
    });
    expect(write?.message).toContain('cannot undo');
  });

  test('a resource read whose key is revoked while it ran is refused, not answered, and says nothing was written', async () => {
    await key('resource-key', 'secret-resource', OTHER);
    await key('resource-steady', 'secret-resource-steady', OTHER);
    const caps = { contents: [{ uri: 'gbrain://capabilities', text: 'grant' }] };
    const steady = await withHttpResourceSession(engine, 'secret-resource-steady', async () => caps, { id: OTHER });
    const got = await failure(withHttpResourceSession(engine, 'secret-resource', async () => {
      await (engine as unknown as { revokeAccessToken(id: string): Promise<unknown> }).revokeAccessToken(ids['resource-key']!);
      return caps;
    }, { id: OTHER }));
    expect({ steady, code: got?.code, detail: got?.detail }).toEqual({ steady: caps, code: 'permission_denied', detail: 'reason=grant_moved_during_call written=nothing' });
  });
});

describe('a call whose owner changed while it ran, on a front with no store of its own', () => {
  const owner = { value: OWNER as string | null };
  // The owner's own live legacy key, as the gate admits it: the credential the handler saw and the store's row for it.
  const KEY = { kind: 'legacy_token', id: 'key-example' };
  const liveKey = () => ({ id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 3 } as Record<string, unknown> | null);
  const front = (kind: 'served' | 'owner_client') => ({
    kind: 'rust', openStoreIfOpen: () => null, getConfig: async (k: string) => (k === 'access.owner_member' ? owner.value : null),
    readActiveAccessTokenByHash: async () => liveKey(),
    ...(kind === 'served' ? { capabilities: new Set(['served', 'multi_writer']) } : { capabilities: new Set<string>(), ownerRole: 'client', brainMultiuser: true, ownerStoreMultiuser: true }),
  });
  for (const kind of ['served', 'owner_client'] as const) {
    test(`${kind}: the owner moves while the call runs: the tool result is the refusal envelope; an unchanged owner answers as before`, async () => {
      owner.value = OWNER;
      const steady = await withHttpPrincipalSession(front(kind) as never, 'bearer', async () => done, { id: OWNER }, 3, KEY);
      const changed = await withHttpPrincipalSession(front(kind) as never, 'bearer', async () => { owner.value = OTHER; return done; }, { id: OWNER }, 3, KEY) as { isError?: boolean; content: Array<{ text: string }> };
      owner.value = OWNER;
      expect({ steady, isError: changed.isError, text: changed.content[0]!.text }).toEqual({ steady: done, isError: true, text: expect.stringContaining('grant_moved_during_call') });
    });
  }

  test('legacy fallback revision 1 holds raw 0, but a real same-axes 0→1 rescope refuses stale auth on both fronts', async () => {
    const noSql = (() => { throw new Error('typed conversion only'); }) as unknown as SqlQuery;
    for (const kind of ['served', 'owner_client'] as const) {
      owner.value = OWNER;
      const original = { id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 0,
        source_grant: null, scopes: ['read'], permissions: {} };
      let row: Record<string, unknown> = original;
      const grant = await resolveTokenGrant(noSql, original, { convertLegacyAccessTokenGrant: async () => null });
      // The public auth must match a successful conversion, without using its logical revision as the stored fence.
      expect(grant.revision).toBe(1);
      const engine = { ...front(kind), readActiveAccessTokenByHash: async () => row };
      const run = (during: () => void) => withHttpPrincipalSession(engine, 'bearer', async session => {
        if (session) return session.run('get_page', { readOnly: true }, async () => { during(); return done; });
        during(); return done;
      }, { id: OWNER }, grant.revision, grant.principal);
      expect(await run(() => {})).toEqual(done);
      const moved = await run(() => {
        row = { ...original, grant_revision: 1, source_grant: 'default', source_id: 'default',
          federated_read: [], allowed_operations: null, takes_holders: null };
      }) as typeof done & { isError?: boolean };
      expect(moved.isError).toBe(true);
      expect(moved.content[0]!.text).toContain('reason=grant_moved_during_call');
      expect(await failure(run(() => {}))).toMatchObject({ code: 'permission_denied' });
      const fresh = await resolveTokenGrant(noSql, row);
      expect(fresh.revision).toBe(grant.revision); // Numeric equality must NOT make stale authentication live again.
      expect(await withHttpPrincipalSession(engine, 'bearer', async () => done,
        { id: OWNER }, fresh.revision, fresh.principal)).toEqual(done);
    }
  });

  test('the owner\'s key revoked, or rebound to another member, while the call ran: refused on both fronts', async () => {
    const row = { value: { id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 3 } as Record<string, unknown> | null };
    for (const kind of ['served', 'owner_client'] as const) {
      owner.value = OWNER;
      row.value = { id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 3 };
      const engine = { ...front(kind), readActiveAccessTokenByHash: async () => row.value };
      const run = (change: () => void) => withHttpPrincipalSession(engine as never, 'bearer', async () => { change(); return done; }, { id: OWNER }, 3, KEY) as Promise<{ isError?: boolean }>;
      const steady = await run(() => {});
      const revoked = await run(() => { row.value = null; });
      row.value = { id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 3 };
      const rebound = await run(() => { row.value = { id: 'key-example', member_id: OTHER, revoked_at: null, grant_revision: 3 }; });
      row.value = { id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 3 };
      const rescoped = await run(() => { row.value = { id: 'key-example', member_id: OWNER, revoked_at: null, grant_revision: 4 }; });
      expect({ kind, steady: steady.isError, revoked: revoked.isError, rebound: rebound.isError, rescoped: rescoped.isError })
        .toEqual({ kind, steady: undefined, revoked: true, rebound: true, rescoped: true });
    }
  });

  test('a resource read on either front whose owner moved while it ran is refused and says nothing was written', async () => {
    for (const kind of ['served', 'owner_client'] as const) {
      owner.value = OWNER;
      const got = await failure(withHttpResourceSession(front(kind) as never, 'bearer', async () => { owner.value = OTHER; return { contents: [] }; }, { id: OWNER }, 3, KEY));
      owner.value = OWNER;
      expect({ kind, code: got?.code, detail: got?.detail }).toEqual({ kind, code: 'permission_denied', detail: 'reason=grant_moved_during_call written=nothing' });
    }
  });

  test('a resource read whose gate fails (the owner read faults) is a ResourceGateFault, answered with its code only, never its text', async () => {
    const { ResourceGateFault, resourceFault } = await import('../src/core/rust-engine/served/http-session.ts');
    const fault = Object.assign(new Error('owner read failed: detail-example-canary at /srv/brain-example'), { code: 'store_busy' });
    const broken = { ...front('served'), getConfig: async () => { throw fault; } };
    let read = false;
    const got = await withHttpResourceSession(broken as never, 'bearer', async () => { read = true; return { contents: [] }; }, { id: OWNER }, 3, KEY).then(() => null, (e: unknown) => e);
    expect({ read, isFault: got instanceof ResourceGateFault }).toEqual({ read: false, isFault: true });
    const reply = resourceFault(got as InstanceType<typeof ResourceGateFault>);
    expect(reply).toEqual({ code: -32603, message: 'Internal error: the request could not be checked, so no resource result was returned.', data: { code: 'store_busy' } });
    // A code that is not a plain identifier, or one behind a throwing getter, is left out; the reply never throws.
    const odd = [{ code: 'Store IO at /srv/brain-example' }, { get code(): string { throw new Error('getter-example'); } }, undefined];
    expect(odd.map(f => resourceFault(new ResourceGateFault(f)))).toEqual(odd.map(() => ({ code: -32603, message: 'Internal error: the request could not be checked, so no resource result was returned.' })));
    // A gate that rejects with no value is still a gate fault; a read that rejects with no value passes unchanged.
    const silent = { ...front('served'), getConfig: async () => { throw undefined; } };
    expect(await withHttpResourceSession(silent as never, 'bearer', async () => ({ contents: [] }), { id: OWNER }, 3, KEY).then(() => 'answered', (e: unknown) => e instanceof ResourceGateFault)).toBe(true);
    expect(await withHttpResourceSession(front('served') as never, 'bearer', async () => { throw undefined; }, { id: OWNER }, 3, KEY).then(() => 'answered', (e: unknown) => e)).toBeUndefined();
    // The read's own error passes unchanged (an unknown resource is still the resource's answer).
    const own = new Error('unknown resource');
    expect(await withHttpResourceSession(front('served') as never, 'bearer', async () => { throw own; }, { id: OWNER }, 3, KEY).then(() => null, (e: unknown) => e)).toBe(own);
  });

  test('a result that is not a tool result is refused with the typed error instead', async () => {
    owner.value = OWNER;
    const got = await failure(withHttpPrincipalSession(front('owner_client') as never, 'bearer', async () => { owner.value = OTHER; return 'ran'; }, { id: OWNER }, 3, KEY));
    owner.value = OWNER;
    expect({ code: got?.code, detail: got?.detail }).toEqual({ code: 'permission_denied', detail: expect.stringContaining('reason=grant_moved_during_call') });
  });
});
