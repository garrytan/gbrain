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
 * Fails on: the gate comparing the raw config string, which refused the owner's own key on these fronts only; a call
 * during a takeover running with no gate because neither a store nor a storeless front was there to decide.
 */
import { describe, expect, test } from 'bun:test';
import { withHttpPrincipalSession } from '../src/core/rust-engine/served/http-session.ts';

type Front = 'served' | 'owner_client';

function fakeEngine(front: Front, ownerValue: string | null) {
  const base = { kind: 'rust', openStoreIfOpen: () => null, getConfig: async (key: string) => (key === 'access.owner_member' ? ownerValue : null) };
  return front === 'served'
    ? { ...base, capabilities: new Set(['served', 'multi_writer']) }
    : { ...base, capabilities: new Set<string>(), ownerRole: 'client', brainMultiuser: true };
}

/** 'admitted' when the gate lets the call run, else the refusal's code. */
async function gate(front: Front, ownerValue: string | null, memberId: string | undefined): Promise<string> {
  return run(fakeEngine(front, ownerValue), memberId);
}

async function run(engine: object, memberId: string | undefined): Promise<string> {
  return withHttpPrincipalSession(engine, 'bearer', async session => {
    if (session === undefined) return 'admitted';
    try {
      return await session.run('get_page', { readOnly: true, privateReadableSources: [], privateFactSources: [] }, async () => 'admitted');
    } catch (error) {
      return String((error as { code?: unknown }).code ?? error);
    }
  }, memberId === undefined ? null : { id: memberId });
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
