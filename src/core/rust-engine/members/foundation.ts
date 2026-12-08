/** The lifecycle, raw SQL, schema and transaction members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const FOUNDATION_MEMBERS = {
  readCurrentWriteTrust: 'transactions',
  setLocalStatementTimeout: 'transactions',
  beginSnapshotRead: 'transactions',
  declarePersistence: 'transactions',
  requireSynchronousCommit: 'transactions',
  // Retained Part 6 registrations not present in Part 5.
  kind: 'implemented',
  capabilities: 'implemented',
  connect: 'implemented',
  disconnect: 'implemented',
  reconnect: 'implemented',
  registerBeforeDisconnect: 'implemented',
  withReservedConnection: 'raw_sql',
  executeRaw: 'raw_sql',
  executeRawDirect: 'raw_sql',
  keywordBoundedRead: 'raw_sql',
  runMigration: 'raw_sql',
  initSchema: 'schema',
  holdSchemaMigrationLock: 'implemented',
  ownerOnlyMarkTriggers: 'schema',
  readTransactionSettings: 'transactions',
  applyTransactionSettings: 'transactions',
  transaction: 'transactions',
  transactionDirect: 'transactions',
  lockPageKeys: 'transactions',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
