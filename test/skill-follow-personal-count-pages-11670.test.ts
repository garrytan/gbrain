/**
 * #11670: verifyThinClientPersonalAccess must use listAllSkillsForSource() so multi-page
 * skill catalogs are counted completely while single-page catalogs make only one list_skills call.
 */
import { expect, test } from 'bun:test';
import { verifyThinClientPersonalAccess } from '../src/commands/skill-follow-state.ts';
import type { SkillBrainClient } from '../src/commands/skill-brain-bridge.ts';

function mockClient(
  pages: Record<string, { skills: unknown[]; next_cursor?: string }>,
  cursors: unknown[],
): SkillBrainClient {
  const source = 'garden';
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      if (name === 'whoami') {
        return { shared: false, read_sources: [source], access: { member: 'keeper', applied: { relaxation: 'owner' } } };
      }
      cursors.push(args.cursor);
      const page = pages[String(args.cursor ?? 'first')];
      return {
        source_status: {
          source_id: source,
          source_incarnation: 'spring',
          owner_only: true,
          policy_enabled: true,
          allow_follow: true,
        },
        ...page,
      };
    },
  } as unknown as SkillBrainClient;
}

test('multi-page personal skill catalog counts skills across all pages', async () => {
  const cursors: unknown[] = [];
  const client = mockClient({
    first: { skills: [{ name: 'a' }, { name: 'b' }], next_cursor: 'page-2' },
    'page-2': { skills: [{ name: 'c' }, { name: 'd' }] },
  }, cursors);
  const res = await verifyThinClientPersonalAccess(client, 'garden');
  expect(res).toMatchObject({ ok: true, skillsCount: 4, sourceIncarnation: 'spring' });
  expect(cursors).toEqual([undefined, 'page-2']);
});

test('single-page personal skill catalog makes only one list_skills call', async () => {
  const cursors: unknown[] = [];
  const client = mockClient({ first: { skills: [{ name: 'only-one' }] } }, cursors);
  const res = await verifyThinClientPersonalAccess(client, 'garden');
  expect(res).toMatchObject({ ok: true, skillsCount: 1 });
  expect(cursors).toEqual([undefined]);
});
