/** The SQL helper normalizes a missing prior-tier array before a public caller reads it. */
import { expect, test } from 'bun:test';
import { readLabelGuardTiers, type LabelGuardTiers } from '../src/core/engine-sql/label-door.ts';

test('label guard returns a usable prior-tier array for an absent SQL row', async () => {
  const guard: LabelGuardTiers = await readLabelGuardTiers({ executeRaw: async () => [] } as never, 42);
  const priors: (string | null)[] = guard.priors;
  expect(priors).toEqual([]);
  expect(guard.owner_set).toBeNull();
});
