# Topology

**This is a destination, not the current system.** Today we run a single-region Phoenix app and spawn tenants as local Docker containers (dev) or Fly Machines (prod). Everything in this doc is about where we want to end up so we don't accidentally build things now that we'd have to rip out later.

For the current system see [../ARCHITECTURE.md](../ARCHITECTURE.md). For the tenant model see [README.md](README.md).

## The destination

A multi-region control plane serving tenant compute that may live on Fly Machines today and bare-metal clusters later, without either changing how the app is written.

```
               ┌───────────── Global ─────────────┐
               │                                   │
               │  Postgres primary  (truth)        │
               │       │                           │
               │  ┌────┴─────┬─────────┐           │
               │  ▼          ▼         ▼           │
  ┌────────────┴──┐ ┌────────────┐ ┌────────────┐  │
  │  Region: ord  │ │ Region: ams │ │ Region: nrt │  │
  │               │ │             │ │             │  │
  │  Phoenix      │ │  Phoenix    │ │  Phoenix    │  │
  │  cluster      │ │  cluster    │ │  cluster    │  │
  │  (libcluster) │ │             │ │             │  │
  │  + pg read    │ │  + pg read  │ │  + pg read  │  │
  │    replica    │ │    replica  │ │    replica  │  │
  │               │ │             │ │             │  │
  │  Tenant       │ │  Tenant     │ │  Tenant     │  │
  │  machines     │ │  machines   │ │  machines   │  │
  │  (Fly / metal)│ │             │ │             │  │
  └───────────────┘ └─────────────┘ └─────────────┘
```

Three rules the picture encodes:

1. **OTP stops at the region boundary.** Distributed Erlang + `:pg` + Phoenix.PubSub cluster *within* a region only. Nodes across regions do not share a BEAM cluster.
2. **Postgres is the truth; regions read locally.** Writes go to the primary. Reads serve from a regional replica (`fly_postgres` pattern). Cross-region coordination is async — Postgres LISTEN/NOTIFY or a message bus — never synchronous OTP calls.
3. **Tenant compute is owned by a region.** A tenant has a home region; its traffic routes there; its Oban jobs run there; its health checks run there. Moving a tenant between regions is an explicit migration, not an ambient capability.

## Why not one global BEAM cluster

OTP was designed for a single machine, then extended to a rack. It still assumes sub-millisecond RTT for things like `:global` registration, `GenServer` calls, and supervision-tree coordination. Across continents you get:

- **Silent lies under partition.** `:global` locks hang. `Node.list/0` disagrees across nodes. Processes "registered" on one side don't exist on the other.
- **Latency-sensitive primitives fall over.** A `GenServer.call` that crosses a 120ms WAN is a 120ms round-trip every time, not just during warmup.
- **Failure modes compound.** A split that'd be a 200ms blip in one region becomes a minutes-long coordination mess globally.

Fly.io learned this building their own infrastructure. Their answer was [Corrosion](https://fly.io/blog/corrosion/) — a CRDT-backed gossip layer *separate* from the BEAM, specifically so cross-region metadata sync doesn't pretend to be a local call. We adopt the lesson (regional OTP + async federation) without adopting the engineering (we don't have Corrosion-scale problems).

## Source of truth stays in Postgres

Every piece of per-tenant state — which machine, which region, status, `gbrain_ref`, encrypted tokens, channel connections — lives in Postgres today and should stay there. When we go multi-region:

- **One primary, many read replicas.** Use `fly_postgres` or equivalent: reads hit the region-local replica; writes get forwarded to the primary.
- **Eventual consistency is fine for reads.** A tenant's `last_healthy_at` being a second stale in another region does not hurt anyone.
- **No CRDT/gossip layer until we need one.** The moment that changes is when tenant-traffic routing lookups ("which machine serves slug X?") become a hot path that can't tolerate a primary-region round-trip. That's a real problem worth solving with region-local caches fed from Postgres — but it's not a problem we have, and inventing a gossip layer pre-need is how teams end up with two sources of truth that drift.

The ordering: Postgres → (later) regional read replicas → (much later, if warranted) region-local caches for routing-hot paths.

## `MachineAdapter` is the portability boundary

`GStack.Infra.MachineAdapter` already decouples the control plane from *where* tenant compute runs. Today there's a Docker adapter (dev) and a Fly adapter (prod); a `MetalAdapter` for a bare-metal cluster would slot in identically.

For this to stay true we have to keep three assumptions out of the rest of the code:

1. **`machine_id` is not routable.** Always route to a tenant via `slug` + `host:port` pair that the adapter returned at provision time. A machine id is an opaque handle to the scheduler, not an address.
2. **The control plane and the tenant machine do not share a network.** The only way in is `adapter.exec/2` or HTTP over `host:port`. No "just ssh in," no shared filesystem, no assumption of L2 adjacency.
3. **No one scheduler owns all regions.** Each region's adapter is scoped to its region. Cross-region provisioning is a control-plane decision (which region?), not a scheduler decision.

These are already true. The risk is adding a feature that quietly breaks one — a debug helper that `docker exec`s by machine_id, a health check that assumes shared DNS, a "pick any available machine" job that doesn't know about regions. The defense is to keep using `MachineAdapter` and the tenant's `host/port` fields everywhere, and to reject shortcuts that bypass them.

## Per-tenant process: defer

A tempting OTP move is "one `GenServer` per tenant, cluster-wide registry via Horde or `:syn`, caches state, coordinates health checks, holds streaming chat." That's a good design *within one region* for tens of thousands of tenants. Across regions it's worse than a DB lookup: the process lives somewhere, and when the request lands elsewhere you pay the WAN.

When we do want a warm per-tenant process — which is a real v2 problem, not a never — the pattern is:

- Process registered in the owning region's cluster only (`:syn` or Horde scoped to that region).
- Inbound traffic routes to the owning region at the proxy layer (Fly-proxy anycast today; DNS-based / GeoIP later).
- If the tenant needs to move regions, it's an explicit migration: stop the process, update the region column, start it elsewhere. Not a Horde handoff.

Until then, per-request lookup against Postgres is fine. Our traffic pattern (LiveView + occasional exec calls) does not justify a persistent process per tenant yet.

## What this means for where we put things now

Even while we're single-region, a few habits keep the destination reachable:

- **Tenants already carry a `region` column.** Don't remove it "because we're single-region." It's the pivot the whole topology turns on.
- **Oban queues should be able to become region-scoped.** If a job targets a specific tenant, it should pull the tenant's region off the row rather than assuming "wherever this worker happens to run." A comment is fine; special infra isn't needed yet.
- **No cross-tenant global state.** If two tenants need to coordinate, that's a product decision we should push back on — the architecture assumes tenants are independent.
- **No `:global`, no cross-node `GenServer` calls.** If a feature wants cluster-wide coordination, it goes through Phoenix.PubSub (regional) or Postgres (global). Those primitives survive the cut.
- **Keep `MachineAdapter` the only door.** If a feature needs something the adapter can't express, extend the adapter, don't reach around it.

None of these cost anything today. They preserve optionality.

## The one tradeoff

The more OTP primitives we use for cross-region coordination, the more the system lies to us under partition. Keep OTP inside a region, keep the cross-region story boring (Postgres + async), and the speed-of-light problem becomes a cache-freshness problem instead of a correctness problem.

That's the direction worth committing to even while we execute on something much smaller.
