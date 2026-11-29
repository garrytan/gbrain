/**
 * The managed connector kinds a Rust brain does not sync yet (docs/designs/RUST_ENGINE.md row 70a). A managed sync of a
 * served kind runs on a Rust brain: its statements are named (engine-sql/managed-connector-statements.ts) or typed, and
 * the Rust store answers them. The unserved kinds still send raw SQL at sites reached only after they ask their provider
 * for data, so without this stop a managed sync of one of them could fetch from the provider and only then refuse. The
 * stop runs before the sync lock, the provider and any write, so nothing ran and nothing was written. PGLite, Postgres
 * and an unmanaged sync never reach it. A kind's closing commit adds it to the served set; the swap plan's known loss
 * (engine-swap/plan.ts) and the stop pins (test/engine-parity/connector-kind-refusals.test.ts) are built from the
 * unserved kinds.
 */
import type { BrainEngine } from '../engine.ts';
import { CONNECTOR_SOURCE_KINDS, type ConnectorKind } from './connector-kinds.ts';
import { capabilityMissing, type KnownStop } from '../rust-engine/errors.ts';

/** Who lifts the stop and when (row 70a in RUST_ENGINE.md, MANAGED_RUST_LOSSES in engine-swap/plan.ts). */
export const MANAGED_CONNECTOR_KIND_STOP: KnownStop = { owner: 'lane LM (row 70a)', due: '2026-12-18' };

/** The kinds a managed sync serves on a Rust brain. */
export const RUST_MANAGED_CONNECTOR_KINDS: ReadonlySet<ConnectorKind> = new Set<ConnectorKind>(['github', 'meetings', 'slack', 'imessage', 'google']);

/** The kinds a managed sync on a Rust brain refuses, in CONNECTOR_SOURCE_KINDS order. */
export function unservedManagedConnectorKinds(): ConnectorKind[] {
  return CONNECTOR_SOURCE_KINDS.filter(kind => !RUST_MANAGED_CONNECTOR_KINDS.has(kind));
}

/** A kind's name in reader-facing text. */
export function connectorKindLabel(kind: ConnectorKind): string {
  switch (kind) {
    case 'google': return 'Google';
    case 'github': return 'GitHub';
    case 'meetings': return 'meetings';
    case 'slack': return 'Slack';
    case 'imessage': return 'iMessage';
    case 'apple-contacts': return 'Apple Contacts';
    default: { const unhandled: never = kind; throw new Error(`Unhandled connector kind: ${String(unhandled)}`); }
  }
}

/** The member a refusal names for `connector`: the stop pins in test/engine-parity/connector-kind-refusals.test.ts match it. */
export function managedConnectorSyncMember(connector: ConnectorKind): string {
  return `managed ${connector} connector sync`;
}

/** Throw the typed refusal when a managed sync of `connector` runs on a Rust brain that does not serve the kind. */
export function refuseUnservedManagedConnector(engine: BrainEngine, connector: ConnectorKind): void {
  if ((engine as { kind?: unknown }).kind !== 'rust' || RUST_MANAGED_CONNECTOR_KINDS.has(connector)) return;
  throw capabilityMissing('raw_sql', managedConnectorSyncMember(connector), 'none', MANAGED_CONNECTOR_KIND_STOP);
}
