/**
 * The spend reservations and the lease-pressure log (engine-sql/jobs-spend.ts), served by the store
 * (rust/docs/store/jobs-spend.md). A reservation's expiry crosses the binding as ISO text, and a bounce's time comes
 * back as a `Date`, as PGLite returns it.
 */
import type { LeasePressureFilter } from '../../engine-sql/jobs-spend.ts';
import { storeCall, type StoreMember } from './common.ts';

export const markSpendUsageUnknown: StoreMember<[reservationId: string, reason: string], boolean> = (brain, reservationId, reason) =>
  storeCall({ member: 'markSpendUsageUnknown' }, () => brain.markSpendUsageUnknown(reservationId, reason));

export const countLeasePressure: StoreMember<[filter?: LeasePressureFilter], number> = (brain, filter) =>
  storeCall({ member: 'countLeasePressure' }, () => brain.countLeasePressure(filter ?? {}));
