/**
 * The multi-user Rust HTTP gate (src/core/rust-engine/served/http-session.ts) decides who gets in from what this
 * process holds. The owner-only gate on a front with no store of its own (ownerOnlyGate) reads the brain's owner the
 * way every other owner check does (src/core/access/owner.ts, ownerMemberId): the stored `access.owner_member` is
 * trimmed, and an ill-formed value names no owner. A process taking the brain over is the owner before its store is
 * open; a call in that window waits for the store and is gated as the store decides.
 *
 * Protects: the owner's key gets in on a served client and on an owner's client when the stored owner id carries
 * stray whitespace, as it does on the store-owning process; an empty or ill-formed owner still admits nobody, and
 * another member's key is still refused. A call during a takeover of a multi-user brain gets the store's gate; one on a
 * single-user brain runs as before; a store that fails to open refuses with its own error.
 * An owner's client follows the owner's store alone: the client's own environment switch on a single-user brain does
 * not turn the gate on. A fault reading the owner id reaches the caller as that fault, never as `permission_denied`.
 * Fails on: the gate comparing the raw config string, which refused the owner's own key on these fronts only; a call
 * during a takeover running with no gate because neither a store nor a storeless front was there to decide; an owner's
 * client counting its own environment switch and refusing every key of a single-user brain; the owner-id read
 * swallowing a fault so a retryable error read as a refusal.
 */
import { describe, expect, test } from 'bun:test';
import { withHttpPrincipalSession } from '../src/core/rust-engine/served/http-session.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { hashToken } from '../src/core/utils.ts';
import { withEnv } from './helpers/with-env.ts';
import { RustEngine } from '../src/core/rust-engine.ts';
import { ownerEngineCapabilities } from '../src/core/rust-engine/owner-ipc/remote-check.ts';

type Front = 'served' | 'owner_client';

const OWNER_KEY = 'secret-owner-example';
type TokenRow = { id: string; member_id: string | null; grant_revision: number; revoked_at: Date | null; token_hash: string };
/** The owner's live legacy key as the store holds it: bound to the owner member, grant at revision 3. */
const liveRow = (over: Partial<TokenRow> = {}): TokenRow => ({ id: 'tok-owner', member_id: 'owner-example', grant_revision: 3, revoked_at: null, token_hash: hashToken(OWNER_KEY), ...over });
/** The credential the handler's own bearer check saw for that key (AuthInfo.principal). */
const LEGACY = { kind: 'legacy_token', id: 'tok-owner' };

/** The store's bearer read through the owner: the live row with this hash, or null (a revoked key is not returned). */
function tokenReader(row: () => TokenRow | null, reads?: { count: number }) {
  return async (hash: string, caller: string) => {
    if (reads) reads.count += 1;
    const current = row();
    return current && caller === 'transport' && current.token_hash === hash && current.revoked_at === null ? current : null;
  };
}

function fakeEngine(front: Front, ownerValue: string | null, row: () => TokenRow | null = () => liveRow(), reads?: { count: number }) {
  const base = { kind: 'rust', openStoreIfOpen: () => null, getConfig: async (key: string) => (key === 'access.owner_member' ? ownerValue : null),
    readActiveAccessTokenByHash: tokenReader(row, reads) };
  return front === 'served'
    ? { ...base, capabilities: new Set(['served', 'multi_writer']) }
    : { ...base, capabilities: new Set<string>(), ownerRole: 'client', brainMultiuser: true, ownerStoreMultiuser: true };
}

/** 'admitted' when the gate lets the call run, else the refusal's code. */
async function gate(front: Front, ownerValue: string | null, memberId: string | undefined): Promise<string> {
  return run(fakeEngine(front, ownerValue), memberId);
}

async function run(engine: object, memberId: string | undefined, credential: { kind: string; id: string } | null = LEGACY, grantRevision: number | undefined = 3): Promise<string> {
  return withHttpPrincipalSession(engine, OWNER_KEY, async session => {
    if (session === undefined) return 'admitted';
    try {
      return await session.run('get_page', { readOnly: true, privateReadableSources: [], privateFactSources: [] }, async () => 'admitted');
    } catch (error) {
      return String((error as { code?: unknown }).code ?? error);
    }
  }, memberId === undefined ? null : { id: memberId }, grantRevision, credential);
}

describe('owner-only HTTP gate reads the owner id normalized', () => {
  for (const front of ['served', 'owner_client'] as const) {
    test(`${front}: the owner's key gets in when the stored owner id has stray whitespace`, async () => {
      expect(await gate(front, 'owner-example', 'owner-example')).toBe('admitted');
      expect(await gate(front, '  owner-example \n', 'owner-example')).toBe('admitted');
    });

    test(`${front}: another member, no member, and an empty or ill-formed owner are refused`, async () => {
      expect(await gate(front, ' owner-example ', 'bob-example')).toBe('permission_denied');
      expect(await gate(front, ' owner-example ', undefined)).toBe('permission_denied');
      expect(await gate(front, '   ', '')).toBe('permission_denied');
      expect(await gate(front, null, 'owner-example')).toBe('permission_denied');
      expect(await gate(front, 'not a member id!', 'not a member id!')).toBe('permission_denied');
    });
  }
});

/** A process mid-takeover: already the owner, no store open until `storeFor` settles with `opened` (or rejects). */
function takingOver(opened: object | Error) {
  let store: object | null = null;
  return {
    kind: 'rust', ownerRole: 'owner', capabilities: new Set(['access_control']), addon: {},
    openStoreIfOpen: () => store,
    storeFor: async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      if (opened instanceof Error) throw opened;
      store = opened;
      return opened;
    },
    getConfig: async () => 'owner-example',
  };
}

describe('a call during a takeover waits for the store', () => {
  test('a multi-user brain: the call opens a principal session on the store, not a free pass', async () => {
    // The store's scope mint answers with a marker code, so reaching it proves the call took the store's gate.
    const store = { multiuser: true, brain: { mintScope() { throw Object.assign(new Error('scope refused'), { code: 'store_gate_reached' }); } } };
    expect(await run(takingOver(store), 'bob-example')).toBe('store_gate_reached');
  });

  test('a single-user brain: the call runs as before', async () => {
    expect(await run(takingOver({ multiuser: false }), 'bob-example')).toBe('admitted');
  });

  test('a store that fails to open refuses with its own error', async () => {
    expect(await run(takingOver(Object.assign(new Error('store failed'), { code: 'store_open_failed' })), 'owner-example')).toBe('store_open_failed');
  });
});

describe('an owner\'s client follows the owner\'s store', () => {
  test('a single-user owner: the client\'s own environment switch does not turn the gate on', async () => {
    // brainMultiuser is true here only through the client's environment; the owner's hello says its store is single-user.
    const engine = { kind: 'rust', openStoreIfOpen: () => null, getConfig: async () => 'owner-example', capabilities: new Set<string>(),
      ownerRole: 'client', brainMultiuser: true, ownerStoreMultiuser: false };
    expect(await run(engine, 'bob-example')).toBe('admitted');
    expect(await run(engine, undefined)).toBe('admitted');
  });
});

/** A real RustEngine that is a client of its owner, whose hello listed `capabilities`; no addon or store is loaded. */
function ownerClientOf(capabilities: string[]): RustEngine {
  const engine: object = Object.create(RustEngine.prototype);
  // As the owner-ipc client does: the engine reports the owner's capabilities less the hello-only remote check.
  return Object.assign(engine, { kind: 'rust', capabilities: new Set(ownerEngineCapabilities(capabilities)), _store: null, _claiming: false,
    _owner: { role: 'client', connection: { hello: { capabilities } } },
    getConfig: async (key: string) => (key === 'access.owner_member' ? 'owner-example' : null), readActiveAccessTokenByHash: tokenReader(() => liveRow()) }) as unknown as RustEngine;
}

describe('an owner\'s client reads the owner\'s mode from its hello (the real RustEngine getter)', () => {
  for (const [label, capabilities, gated] of [
    ['a multi-user owner (remote_check)', ['remote_check', 'multi_writer'], true],
    ['an older multi-user owner (multi_writer only)', ['multi_writer'], true],
    ['a single-user owner', ['served'], false],
  ] as const) {
    test(`${label}: ${gated ? 'another member is refused' : 'the client\'s own environment switch does not gate it'}`, async () => {
      await withEnv({ GBRAIN_RUST_MULTIUSER: '1' }, async () => {
        const engine = ownerClientOf([...capabilities]);
        expect(engine.brainMultiuser).toBe(true);
        expect(await run(engine, 'bob-example')).toBe(gated ? 'permission_denied' : 'admitted');
        expect(await run(engine, 'owner-example')).toBe('admitted');
      });
    });
  }
});

describe('a fault reading the owner id', () => {
  for (const front of ['served', 'owner_client'] as const) {
    test(`${front}: reaches the caller as that fault, not as permission_denied`, async () => {
      const fault = Object.assign(new Error('owner socket closed'), { code: 'owner_unavailable' });
      const engine = { ...fakeEngine(front, null), getConfig: async () => { throw fault; } };
      expect(await run(engine, 'owner-example')).toBe('owner_unavailable');
      expect(await run(engine, 'bob-example')).toBe('owner_unavailable');
    });
  }
});

/**
 * The storeless fronts admit only the owner's own live legacy key, re-read from the owner's store at admission as the
 * store's own scope does (Scope::revalidate): not revoked, still bound to the owner member, still at the grant
 * revision the handler's bearer check saw, and a legacy token (an OAuth client credential never gets in here).
 */
describe('the owner-only front re-reads the owner\'s key at admission', () => {
  for (const front of ['served', 'owner_client'] as const) {
    test(`${front}: the owner's live legacy key is admitted (control), on every call`, async () => {
      const reads = { count: 0 };
      const engine = fakeEngine(front, 'owner-example', () => liveRow(), reads);
      expect(await run(engine, 'owner-example')).toBe('admitted');
      expect(await run(engine, 'owner-example')).toBe('admitted');
      expect(reads.count).toBe(4); // each call reads the row at admission and again when it ends (post-call-recheck.ts); nothing is cached across calls
    });

    test(`${front}: a revoked owner key is refused, even after it was admitted before`, async () => {
      let row: TokenRow | null = liveRow();
      const engine = fakeEngine(front, 'owner-example', () => row);
      expect(await run(engine, 'owner-example')).toBe('admitted');
      row = liveRow({ revoked_at: new Date() }); // the store no longer returns a revoked key
      expect(await run(engine, 'owner-example')).toBe('permission_denied');
      row = null; // the row is gone
      expect(await run(engine, 'owner-example')).toBe('permission_denied');
    });

    test(`${front}: a key rebound to another member after the handler's check is refused`, async () => {
      const engine = fakeEngine(front, 'owner-example', () => liveRow({ member_id: 'bob-example' }));
      expect(await run(engine, 'owner-example')).toBe('permission_denied');
      expect(await run(fakeEngine(front, 'owner-example', () => liveRow({ member_id: null })), 'owner-example')).toBe('permission_denied');
    });

    test(`${front}: a key rescoped after the handler's check (another grant revision) is refused`, async () => {
      const engine = fakeEngine(front, 'owner-example', () => liveRow({ grant_revision: 4 }));
      expect(await run(engine, 'owner-example', LEGACY, 3)).toBe('permission_denied');
      expect(await run(engine, 'owner-example', LEGACY, 4)).toBe('admitted');
    });

    test(`${front}: an OAuth bearer bound to the owner member is refused, and so is a credential naming no kind or id`, async () => {
      const engine = fakeEngine(front, 'owner-example');
      expect(await run(engine, 'owner-example', { kind: 'oauth_client', id: 'client-example' }, undefined)).toBe('permission_denied');
      expect(await run(engine, 'owner-example', { kind: 'oauth_client', id: 'tok-owner' }, 3)).toBe('permission_denied');
      expect(await run(engine, 'owner-example', null)).toBe('permission_denied');
      expect(await run(engine, 'owner-example', { kind: 'legacy_token' } as never)).toBe('permission_denied');
    });

    test(`${front}: an OAuth bearer's refusal names its kind, and never says it belongs to another member`, async () => {
      const detail = async (memberId: string | undefined) => withHttpPrincipalSession(fakeEngine(front, 'owner-example'), OWNER_KEY, async session => {
        try { await session!.run('get_page', { readOnly: true, privateReadableSources: [], privateFactSources: [] }, async () => 'admitted'); return 'admitted'; }
        catch (error) { return String((error as { detail?: unknown }).detail ?? (error as { data?: { detail?: unknown } }).data?.detail ?? ''); }
      }, memberId === undefined ? null : { id: memberId }, undefined, { kind: 'oauth_client', id: 'client-example' });
      for (const memberId of ['owner-example', 'bob-example', undefined]) {
        const text = await detail(memberId);
        expect(text).toBe(`front=${front} owner_member=set credential_kind=oauth_client`);
        expect(text).not.toContain('credential_member=');
      }
    });

    test(`${front}: a legacy key whose id is not the row the bearer names is refused`, async () => {
      expect(await run(fakeEngine(front, 'owner-example'), 'owner-example', { kind: 'legacy_token', id: 'tok-other' })).toBe('permission_denied');
    });

    test(`${front}: a fault reading the key's row reaches the caller as that fault`, async () => {
      const fault = Object.assign(new Error('owner socket closed'), { code: 'owner_unavailable' });
      const engine = { ...fakeEngine(front, 'owner-example'), readActiveAccessTokenByHash: async () => { throw fault; } };
      expect(await run(engine, 'owner-example')).toBe('owner_unavailable');
    });
  }
});

// The store drops a session only when its check refuses (permission_denied). A store fault (store_io) leaves the session in
// the store's capped table, so release() must still free it; otherwise each transient fault leaks one slot.
describe('a store fault in a session check leaves the session for release() to free', () => {
  function faultyStore(code: string, failOnCheck: number) {
    const released: string[] = [];
    let checks = 0;
    const brain = {
      mintScope: async () => ({ handle: '7' }),
      scopeGrant: async () => ({ id: 'tok-1', member_id: 'alice-example', grant_revision: 1, scopes: ['read'] }),
      checkScope: async () => { if (++checks === failOnCheck) throw Object.assign(new Error('check failed'), { code }); },
      scopeCallerRecord: async () => ({}),
      releaseScope: (handle: string) => { released.push(handle); },
    };
    return { store: { multiuser: true, brain }, released };
  }

  test('a fault before the call or after it: the call fails with that fault and release() frees the handle once; a refusal: the store already dropped it', async () => {
    const out: Record<string, unknown> = {};
    for (const [code, failOnCheck] of [['store_io', 1], ['store_io', 2], ['permission_denied', 1], ['permission_denied', 2]] as const) {
      const { store, released } = faultyStore(code, failOnCheck);
      const session = await openPrincipalSession(store as never, 'bearer-example');
      const error = await session.run('whoami', { readOnly: true }, async () => 'read').then(() => null, (e: { code?: unknown }) => e);
      session.release();
      session.release();
      out[`${code}@${failOnCheck}`] = { code: error?.code, released };
    }
    expect(out).toEqual({
      'store_io@1': { code: 'store_io', released: ['7'] }, 'store_io@2': { code: 'store_io', released: ['7'] },
      'permission_denied@1': { code: 'permission_denied', released: [] }, 'permission_denied@2': { code: 'permission_denied', released: [] },
    });
  });
});
