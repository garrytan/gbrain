/**
 * The managed connector kinds a Rust brain does not sync yet (internal/docs/designs/RUST_ENGINE.md row 74a). A managed GitHub
 * connector sync runs on a Rust brain: its statements are named (engine-sql/managed-connector-statements.ts) and the Rust
 * store answers them. The other kinds (Google, meetings, Slack, iMessage, Apple Contacts) still send raw SQL at sites
 * reached only after they ask their provider for data, so without this stop a managed sync of one of them could fetch
 * from the provider and only then refuse. The stop runs before the sync lock, the provider and any write, so nothing
 * ran and nothing was written. PGLite, Postgres and an unmanaged sync never reach it.
 */
import type { BrainEngine } from '../engine.ts';
import type { ConnectorKind } from './connector-kinds.ts';
import { capabilityMissing, type KnownStop } from '../rust-engine/errors.ts';

/** Who lifts the stop and when (row 74a in RUST_ENGINE.md, MANAGED_RUST_LOSSES in engine-swap/plan.ts). */
export const MANAGED_CONNECTOR_KIND_STOP: KnownStop = { owner: 'lane LM (row 74a)', due: '2026-12-18' };

/** The kinds a managed sync serves on a Rust brain. */
const RUST_MANAGED_CONNECTOR_KINDS: ReadonlySet<ConnectorKind> = new Set<ConnectorKind>(['github']);

/** The member a refusal names for `connector`: the stop pins in test/engine-parity/connector-kind-refusals.test.ts match it. */
export function managedConnectorSyncMember(connector: ConnectorKind): string {
  return `managed ${connector} connector sync`;
}

/** Throw the typed refusal when a managed sync of `connector` runs on a Rust brain that does not serve the kind. */
export function refuseUnservedManagedConnector(engine: BrainEngine, connector: ConnectorKind): void {
  if ((engine as { kind?: unknown }).kind !== 'rust' || RUST_MANAGED_CONNECTOR_KINDS.has(connector)) return;
  throw capabilityMissing('raw_sql', managedConnectorSyncMember(connector), 'none', MANAGED_CONNECTOR_KIND_STOP);
}
