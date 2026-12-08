/**
 * The managed connector-kind gate on a Rust brain (src/core/persistence/connector-kind-stop.ts, RUST_ENGINE.md row 74a).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every connector kind is served on a Rust brain, so the gate refuses no kind there, and the engine swap
 *    plan names no managed known loss. A kind that is not in the served set (a kind added later, before its statements
 *    are named) refuses on a Rust engine with `engine_capability_missing` (raw_sql, member `managed <kind> connector
 *    sync`, the stop's owner and due date) and passes on every other engine.
 *  - Regression: before row 74a closed, a managed sync of an unnamed kind on a Rust brain asked its provider for data
 *    and only then refused at a raw-SQL site; the gate refuses first. Retiring the last refusal pin
 *    (the per-kind parity cases) would leave the gate untested.
 *  - Why existing coverage misses it: the end-to-end pins only run served kinds, which the gate lets through.
 *  - Seam: engine stand-ins that carry only `kind`, because the gate reads nothing else; the kind outside the union is a
 *    cast, because every real kind is served.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { CONNECTOR_SOURCE_KINDS, type ConnectorKind } from '../src/core/persistence/connector-kinds.ts';
import {
  MANAGED_CONNECTOR_KIND_STOP, RUST_MANAGED_CONNECTOR_KINDS, managedConnectorSyncMember, refuseUnservedManagedConnector,
  unservedManagedConnectorKinds,
} from '../src/core/persistence/connector-kind-stop.ts';
import { MANAGED_RUST_LOSSES } from '../src/core/engine-swap/plan.ts';

const engineOf = (kind: string) => ({ kind }) as unknown as BrainEngine;

describe('the managed connector-kind gate', () => {
  test('published works refuses on Rust while the six established connector kinds stay served', () => {
    const served = CONNECTOR_SOURCE_KINDS.filter(kind => kind !== 'published-works');
    expect(unservedManagedConnectorKinds()).toEqual(['published-works']);
    expect([...RUST_MANAGED_CONNECTOR_KINDS].sort()).toEqual([...served].sort());
    for (const kind of served) expect(() => refuseUnservedManagedConnector(engineOf('rust'), kind)).not.toThrow();
    let refusal: { code?: string; detail?: string } | undefined;
    try { refuseUnservedManagedConnector(engineOf('rust'), 'published-works'); } catch (error) { refusal = error as typeof refusal; }
    expect({ code: refusal?.code, detail: refusal?.detail }).toEqual({
      code: 'engine_capability_missing',
      detail: 'member=' + managedConnectorSyncMember('published-works') + ' capability=raw_sql outcome=none written=nothing owner="' + MANAGED_CONNECTOR_KIND_STOP.owner + '" due="' + MANAGED_CONNECTOR_KIND_STOP.due + '"',
    });
    expect(MANAGED_RUST_LOSSES).toHaveLength(1);
    expect(MANAGED_RUST_LOSSES[0]).toContain('published works');
  });

  test('a kind outside the served set refuses on Rust before anything runs, and passes on PGLite and Postgres', () => {
    const future = 'future-kind' as ConnectorKind;
    let refusal: { code?: string; detail?: string } | undefined;
    try { refuseUnservedManagedConnector(engineOf('rust'), future); } catch (error) { refusal = error as typeof refusal; }
    expect({ code: refusal?.code, detail: refusal?.detail }).toEqual({
      code: 'engine_capability_missing',
      detail: 'member=' + managedConnectorSyncMember(future) + ' capability=raw_sql outcome=none written=nothing owner="' + MANAGED_CONNECTOR_KIND_STOP.owner + '" due="' + MANAGED_CONNECTOR_KIND_STOP.due + '"',
    });
    for (const kind of ['pglite', 'postgres']) expect(() => refuseUnservedManagedConnector(engineOf(kind), future)).not.toThrow();
  });
});
