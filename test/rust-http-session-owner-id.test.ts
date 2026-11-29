/**
 * The owner-only HTTP gate on a front with no store of its own (src/core/rust-engine/served/http-session.ts,
 * ownerOnlyGate) reads the brain's owner the way every other owner check does (src/core/access/owner.ts,
 * ownerMemberId): the stored `access.owner_member` is trimmed, and an ill-formed value names no owner.
 *
 * Protects: the owner's key gets in on a served client and on an owner's client when the stored owner id carries
 * stray whitespace, as it does on the store-owning process; an empty or ill-formed owner still admits nobody, and
 * another member's key is still refused.
 * Fails on: the gate comparing the raw config string, which refused the owner's own key on these fronts only.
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
  return withHttpPrincipalSession(fakeEngine(front, ownerValue), 'bearer', async session => {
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
