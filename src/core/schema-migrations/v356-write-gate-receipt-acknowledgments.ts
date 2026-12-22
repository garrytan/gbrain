import type { Migration } from './types.ts';
import { WRITE_GATE_RECEIPT_ACKS_SQL } from '../write-gate-schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #11935: revision-bound, strictly non-promoting owner acknowledgments on
// write_gate_receipts. Clearing a reviewed trust warning records
// acknowledged_at, acknowledged_by, and acknowledged_revision on the receipt
// without promoting trust_tier or altering trust.agent_activation / eligibility.
export const v356: Migration = {
  version: 356,
  name: 'write_gate_receipt_acknowledgments',
  idempotent: true,
  sql: WRITE_GATE_RECEIPT_ACKS_SQL,
};
