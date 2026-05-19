# Plan: Fly tenant-per-app adapter

**Status:** designing 2026-04-28. Replaces the one-app-many-machines model; the new app-per-tenant setup is documented in [`docs/runbooks/target-setup.md`](../runbooks/target-setup.md). Cross-ref: [architecture.md → Targets](../architecture.md), [docs/openclaw-protocol.md](../openclaw-protocol.md).

## What we're solving

The Fly adapter today is structured around one tenants app holding many tenant machines. Per Fly's [Custom Private Networks docs](https://fly.io/docs/networking/custom-private-networks/), that model **does not isolate tenants from each other** — machines inside one app share the app's 6PN. The documented multi-tenant pattern is **one Fly app per customer**, with each app on its own custom 6PN. eBPF in the host kernel enforces tenant ↔ tenant isolation; we don't have to trust ourselves.

## The shape

One Fly app per brain, named to encode `(target, brain.id)` — globally unique by construction:

```
gbrain-tenant-<target>-<brain.id>
e.g. gbrain-tenant-staging-42, gbrain-tenant-production-7
```

Each tenant app:

- Lives on its own custom 6PN: `--network gbrain-tenant-<target>-<id>`
- Holds **exactly one** machine + one volume.
- Has a private Flycast IPv6 allocated so the mothership (on the default 6PN) can reach it across networks within the same org.
- Has no public IP.

Mothership reaches a tenant via `<app>.flycast` (cross-6PN, same-org — supported per [App Services docs](https://fly.io/docs/networking/app-services/)). Tenant ↔ tenant traffic is blocked at the kernel level: separate 6PNs, no Flycast routes between them.

## What "target" means here

A **target** is which-prod we're running — `staging` or `production`. Both targets build with `MIX_ENV=:prod`; they differ only in which set of credentials they unlock and which Fly resources they touch.

The runtime mothership reads `GBRAIN_TARGET` (and `GBRAIN_TARGET_KEY`) to pick its credentials. The Fly adapter reads the same `GBRAIN_TARGET` value to decide which `gbrain-tenant-<target>-…` apps it owns. **No tenant app for `staging` is reachable from a mothership configured as `production`** — the construction of the app name carries the target as a structural component.

See [`docs/architecture.md` → "Targets"](../architecture.md) for the full data layout under `targets/<name>/`.

## Safety: the adapter cannot touch the control plane or peer targets

A bug in the adapter (or in any code that uses it) must not be able to delete `gbrain-staging`, `gbrain-production`, any other non-tenant app, OR a tenant app belonging to a different target. **Five** independent checks have to fail simultaneously for that to happen:

1. **App name is constructed, not passed.** Adapter callbacks like `ensure_app/1` take an `integer()` harness id; the app name is computed inside `Safety.tenant_app_name!/1` as `"gbrain-tenant-#{current_target!()}-#{brain_id}"`. Per-resource callbacks (volumes, machines, exec) take an `:app_name` opt that the orchestrator (`GBrain.Harnesses`) populates by calling that same function — callers in the web layer never pass a raw app name string.
2. **Allowlist regex on every URL.** Before any HTTP call, the adapter validates the app name against `~r/^gbrain-tenant-(staging|production)-\d+$/`. Anything else raises before the request goes out.
3. **Hardcoded blocklist.** A list of known control-plane app names (`gbrain`, `gbrain-staging`, `gbrain-production`, `gbrain-staging-runtime`, `gbrain-production-runtime`) is rejected even if it somehow passed the allowlist regex.
4. **Cross-target rejection.** Even when a name matches the regex AND clears the blocklist, the *embedded target* must equal the running process's `:gbrain, :target` config. A staging mothership refuses to act on `gbrain-tenant-production-*` and vice versa. Stops a corrupted DB row, a bad `:app_name` opt, or a janitor walking the org's app list from triggering destructive ops in the wrong environment.
5. **Pre-flight verification on destructive ops.** Before `apps destroy`, `machines delete`, or `volumes delete`, the adapter `GET`s the resource and asserts its `app_name` (a) is a binary string (fails closed if missing/nil), (b) clears `assert_safe!` on its own (so all four prior layers re-run on the live response), and (c) matches `tenant_app_name!(brain_id)`. Any drift → abort, raise, log loudly.

Plus two post-create audits on `ensure_app/1` (not strictly part of the destructive-op story, but in the same "fail closed" spirit):

- **Org/network audit.** After `POST /apps`, the adapter `GET`s the new app and verifies `organization.slug == :org_slug` (catches a token scoped to the wrong org) and `network == app_name` (catches Fly silently placing the app on `default`, which would defeat tenant isolation).
- **No-public-IPs audit.** After Flycast allocation, `GET /apps/<name>/ips` is checked: any `type` other than `private_v6`/`private_v4` aborts the provision before a workload boots.

Defense in depth. Any single layer would catch most bugs; all layers together catch the kind of exotic memory-corruption, wire-format weirdness, or cross-environment misconfiguration that bypasses individual checks.

## Lifecycle

### Provision (called from `Workers.ProvisionHarness`)

```
brain → Adapter.provision(brain)
  ├─ create app:    POST /v1/apps {name: "gbrain-tenant-staging-42", network: "..."}
  ├─ allocate flycast IPv6:  POST /v1/apps/<app>/ips
  ├─ create volume: POST /v1/apps/<app>/volumes
  └─ create machine: POST /v1/apps/<app>/machines (mount volume, env vars)
```

Idempotent: if the app already exists, `apps create` is skipped; same for the volume and machine. The provision worker can re-run safely.

### Destroy (called from `Harnesses.destroy_machine/1`)

```
brain → Adapter.destroy(brain)
  ├─ pre-flight: GET /v1/apps/<app>  → verify name pattern + brain_id
  └─ destroy app:    DELETE /v1/apps/<app>?force=true
```

`apps destroy --force` cascades to machines, volumes, and IPs in one call. Cleaner than tearing them down individually.

### Endpoint URL stored on the Machine row

```
wss://gbrain-tenant-staging-42.flycast:8787
```

`OpenclawGateway` already parses URL scheme; switching from `ws://` to `wss://` for cross-network Flycast works without code changes. **Wait — Flycast doesn't do HTTPS** per the docs. So the actual scheme is `ws://` over Flycast, terminated within Fly's private mesh. That's fine — auth is still token + Ed25519 device identity; the network layer is untrusted by the protocol regardless.

```
ws://gbrain-tenant-staging-42.flycast:8787
```

## Idempotency notes

The provision flow is already an Oban job that retries on failure. The adapter's `provision/1` must be idempotent at every step:

- `apps create`: catch 422 "name already taken" — treat as success if owned by us, raise if owned by someone else.
- `volumes create`: same idempotency check by name.
- `machines create`: same.
- `ips allocate`: 409 "already allocated" → success.

This matches the existing `Adapters.Docker` shape — `provision` is pure setup, never destroys before creating.

## Implementation milestones

Each milestone is mergeable on its own with tests passing.

### M1 — Plan + targets doc updates
This file. Plus brief updates to `CLAUDE.md` and `docs/architecture.md` to formalize the Targets concept that was introduced when we landed `targets/<name>/`.

### M2 — Adapter refactor: app lifecycle
Add `create_app/1` + `destroy_app/1` to `Adapters.Fly`. App name construction routes through one `tenant_app_name(brain)` helper that's the single point of truth. Allowlist + blocklist + pre-flight checks live in this helper and one shared verifier function.

### M3 — Refactor volume/machine ops to use the per-tenant app
Drop the `:app_name` config in favor of the construction from `(target, brain)`. Every URL now uses `tenant_app_name(brain)`.

### M4 — Provision flow
Update `provision/1` (or whatever the adapter's top-level entry is — there isn't one today; `Harnesses.provision` orchestrates create_volume + create_machine). Bundle into a single `Adapters.Fly.provision(brain, opts)` so the orchestration is one function inside the adapter, not split across `Harnesses.provision/1`.

Or — leave `Harnesses.provision/1` as the orchestrator and have it call the new `create_app/destroy_app` ahead of the existing volume/machine calls. **Decision: leave the orchestrator in `Harnesses.provision/1`.** Adapters.Fly stays a flat behaviour implementation; the order of operations stays in the context module.

### M5 — Flycast IPv6 allocation
Allocate private Flycast on each new app. Update `endpoint.host` to `<tenant-app>.flycast` instead of `<machine>.vm.<tenants-app>.internal`. Test the Flycast resolve path manually before wiring it into provision.

### M6 — Tests
- Adapter constructs app names correctly given (target, brain).
- Allowlist regex rejects misformatted names.
- Blocklist refuses control-plane app names even when passed via mocked config.
- Pre-flight verification refuses to delete a machine whose `app_name` doesn't match.
- Plus standard happy-path tests for the new lifecycle.

### M7 — Update the runbook
`docs/runbooks/target-setup.md` covers the app-per-tenant setup end to end. The flow is now: pick a target, generate credentials, fill in `secrets.env`, run `mix targets.fly_secrets <target>`, deploy. Tenant app creation happens lazily via `Fly.ensure_app/1`.

## Open questions

1. **Naming the runtime image.** With one app per tenant, where does the image live? Option A: push to a single registry path (`registry.fly.io/gbrain-runtime:<sha>`) and reference it from every tenant's machine config. Option B: push per-tenant. A is right — image is the same per target, no reason to duplicate.

2. **Volume size at create vs upgrade.** Some plans want bigger volumes than others. Currently `:fly` config has a single `:volume_size_gb`. Plans differ in machine size; same problem applies to volume size eventually. Not worth solving in M1; default to 1GB and revisit.

3. **Cleanup of leftover apps.** If a brain is deleted in our DB but the destroy_app call failed (mid-incident), we have an orphaned tenant app. Need a janitor Oban worker that periodically reconciles "Fly apps starting with `gbrain-tenant-<target>-` but no matching harness row." Defer to a follow-up.

4. **Cross-target safety.** A staging mothership theoretically could be misconfigured to look at production's apps. The construction `gbrain-tenant-#{target}-#{id}` carries the target as part of the name, so a staging mothership can never accidentally name a production app. Belt-and-suspenders: log + alert on any adapter call where the target in the constructed name doesn't match `Application.get_env(:gbrain, :target)`.

## Should we do it

The user-visible payoff is small (no functional change to brains; the chat UX is unchanged). The hidden payoff is large: real tenant isolation backed by kernel-level eBPF, plus a structurally bug-resistant mothership-can't-destroy-itself guarantee. The work is sized right — refactors of an existing adapter, not a new system.

The competing path was "one app, many machines" with per-machine network labels. Cheaper to implement; gives weaker isolation guarantees because the safety boundary moves from "another app entirely" to "a label we set when calling the API." App-per-tenant is the documented Fly pattern for a reason.
