/**
 * The relaxation cases of the owner-only tests: no other caller reads owner-only data while an operator relaxation is
 * set. Each case reads every path for five callers, so two files share them, each with a brain of its own.
 */
import { expect, test } from 'bun:test';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { describeOwnerOnlyBrain, OPEN, OWNER } from './owner-only-brain.ts';

const RELAXATIONS: Record<string, Array<[string, string]>> = {
  none: [],
  'search.remote_private_pages': [['search.remote_private_pages', 'visible']],
  'access.members_read_lineage': [['access.members_read_lineage', '1']],
  'access.owner_reads_restricted': [['access.owner_reads_restricted', '1']],
  'visibility.honor_aliases off': [['visibility.honor_aliases', 'false']],
};
RELAXATIONS.all = Object.values(RELAXATIONS).flat();

/** The cases of `RELAXATIONS` from index `from` up to `to` (default: all that are left). */
export function describeRelaxations(from: number, to?: number): void {
  describeOwnerOnlyBrain(brain => {
    const { call, seenBy } = brain;

    for (const [name, settings] of Object.entries(RELAXATIONS).slice(from, to)) {
      test(`relaxation ${name}: no other caller reads an owner-only page, a page or fact derived from one, or its timeline`, async () => {
        for (const [key, value] of settings) await brain.engine.setConfig(key, value);
        __resetPrivateVisibilityCacheForTests();
        try {
          const callers: Array<[string, string, { header?: string; actor?: string }]> = [
            ['another member', 'bob', {}],
            ['an unbound token', 'unbound', {}],
            ['the owner for a shared room', 'owner', { header: `member:${OWNER},member:bob-example` }],
            ['the owner for a guest', 'owner', { header: 'guest' }],
            ['an attested call linked to the owner', 'attested', { actor: 'U0OWNER' }],
          ];
          for (const [label, who, ch] of callers) expect({ caller: label, seen: await seenBy(who, ch) }).toEqual({ caller: label, seen: {} });
          // The open page stays readable, so the empty result above is the rule and not a dead fixture.
          expect((await call('bob', 'get_page', { slug: OPEN.slug })).text).toContain(OPEN.canary);
        } finally {
          for (const [key] of settings) await brain.engine.unsetConfig(key);
          __resetPrivateVisibilityCacheForTests();
        }
      }, 600_000);
    }
  });
}
