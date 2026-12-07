/** A managed carry plan that carries every tracked relation with its key: what a build that carries managed mode answers. */
import { MANAGED_CARRY_KEYS, MANAGED_CARRY_RELATIONS } from '../../src/core/engine-sql/managed-carry-tracking.ts';
import type { ManagedCarryPlan } from '../../src/core/engine-swap/managed-carry.ts';

export function carryingPlan(): ManagedCarryPlan {
  return { version: 1, relations: MANAGED_CARRY_RELATIONS.map(relation => ({ relation, key: [...MANAGED_CARRY_KEYS[relation]], columns: [], carry: 'rows' as const })) };
}
