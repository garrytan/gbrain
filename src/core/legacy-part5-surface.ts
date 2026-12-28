/** Named product boundaries deferred to the next store-member cut. SQL engines retain their existing behavior. */
import { lacksRawSql } from './engine-capabilities.ts';
import { capabilityMissing } from './engine-capability-errors.ts';

/** Call before any work so a rejected operation cannot claim or commit a partial result. */
export function requireLegacyPart5Sql(engine: object, member: string): void {
  if (lacksRawSql(engine)) throw capabilityMissing('raw_sql', member);
}
