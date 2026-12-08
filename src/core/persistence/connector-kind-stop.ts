/**
 * The managed connector kinds a Rust brain syncs (internal/docs/designs/RUST_ENGINE.md row 74a). The six established
 * kinds run on a Rust brain because their statements are named (engine-sql/managed-connector-statements.ts) or typed,
 * and the Rust store answers them. Published works is deliberately outside that set: its sync still reaches raw-SQL
 * receipt, item and cursor work that the Rust engine does not serve.
 *
 * The stop runs before the sync lock, provider and any write, so a published-works managed sync refuses before it fetches
 * anything. PGLite, Postgres and an unmanaged sync never reach it. A kind joins the served set only with its Rust
 * statements and end-to-end pin; the swap plan names every currently unserved kind as a managed known loss.
 */
import type { BrainEngine } from '../engine.ts';
import { CONNECTOR_SOURCE_KINDS, type ConnectorKind } from './connector-kinds.ts';
import { capabilityMissing, type KnownStop } from '../rust-engine/errors.ts';

/** Who lifts the stop and when (row 74a in RUST_ENGINE.md, MANAGED_RUST_LOSSES in engine-swap/plan.ts). */
export const MANAGED_CONNECTOR_KIND_STOP: KnownStop = { owner: 'lane LM (row 74a)', due: '2026-12-18' };

/** The kinds a managed sync serves on a Rust brain. */
export const RUST_MANAGED_CONNECTOR_KINDS: ReadonlySet<ConnectorKind> = new Set<ConnectorKind>(['github', 'meetings', 'slack', 'imessage', 'google', 'apple-contacts']);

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
    case 'published-works': return 'published works';
    default: { const unhandled: never = kind; throw new Error(`Unhandled connector kind: ${String(unhandled)}`); }
  }
}

/** The member a refusal names for `connector` (pinned in test/connector-kind-stop.test.ts). */
export function managedConnectorSyncMember(connector: ConnectorKind): string {
  return `managed ${connector} connector sync`;
}

/** Throw the typed refusal when a managed sync of `connector` runs on a Rust brain that does not serve the kind. */
export function refuseUnservedManagedConnector(engine: BrainEngine, connector: ConnectorKind): void {
  if ((engine as { kind?: unknown }).kind !== 'rust' || RUST_MANAGED_CONNECTOR_KINDS.has(connector)) return;
  throw capabilityMissing('raw_sql', managedConnectorSyncMember(connector), 'none', MANAGED_CONNECTOR_KIND_STOP);
}
