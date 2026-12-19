import { expect, test } from 'bun:test';
import { verifyThinClientPersonalAccess } from '../src/commands/skill-follow-state.ts';
import type { SkillBrainClient } from '../src/commands/skill-brain-bridge.ts';

function fake(pages: Record<string, { skills: unknown[]; next_cursor?: string }>, calls: unknown[]): SkillBrainClient {
  const source = 'garden';
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      if (name === 'whoami') return { shared: false, read_sources: [source], access: { member: 'keeper', applied: { relaxation: 'owner' } } };
      calls.push(args.cursor);
      const page = pages[String(args.cursor ?? 'first')];
      return {
        source_status: { source_id: source, source_incarnation: 'spring', owner_only: true, policy_enabled: true, allow_follow: true },
        ...page,
      };
    },
  } as unknown as SkillBrainClient;
}

test('personal source count spans every catalog page', async () => {
  const calls: unknown[] = [];
  const client = fake({
    first: { skills: [{ name: 'a' }, { name: 'b' }], next_cursor: 'second' },
    second: { skills: [{ name: 'c' }] },
  }, calls);
  const result = await verifyThinClientPersonalAccess(client, 'garden');
  expect(result).toMatchObject({ ok: true, skillsCount: 3, sourceIncarnation: 'spring' });
  expect(calls).toEqual([undefined, 'second']);
});

test('a single-page catalog needs one list call', async () => {
  const calls: unknown[] = [];
  const client = fake({ first: { skills: [{ name: 'a' }] } }, calls);
  const result = await verifyThinClientPersonalAccess(client, 'garden');
  expect(result).toMatchObject({ ok: true, skillsCount: 1 });
  expect(calls).toEqual([undefined]);
});
