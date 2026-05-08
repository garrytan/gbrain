# Plan: Brain control channel — mothership ↔ openclaw gateway WS

**Status:** designing 2026-04-27. Replaces the Phase 1 `docker exec` control plane documented in [docs/architecture.md → Harness runtime: tenant isolation invariant](../architecture.md). Cross-ref: [tenant-runtime.md](tenant-runtime.md) (tenant isolation), [security-egress.md](security-egress.md) (outbound traffic from brains), [security-secrets.md](security-secrets.md) (where the per-harness auth tokens live).

## What we're solving

The mothership needs a real channel to each harness runtime — not just to send chat messages, but to read its skills/cron/agent/config state, mutate it, and surface its events in the UI in real time. Today the only path is `MachineAdapter.exec/2` shelling `openclaw agent ...` inside the container. That works for chat (one round-trip per turn) but doesn't scale to the surface the UI needs (cron list, skills inventory, config edits, presence, event stream). It also couples our UI tightly to openclaw's CLI surface, which is unversioned.

Openclaw already exposes a versioned WebSocket protocol (v3, type-checked, with method discovery via `hello-ok.features.methods`) that *is* the documented integration point — see `docs/gateway/protocol.md` in the openclaw repo. Mothership's job is to be a well-behaved **operator-role** WS client.

## Two axes: adapter vs agent

Every harness at any moment is one `(adapter, agent)` combo. These two axes are **orthogonal** and must stay decoupled in code, schema, and naming. Conflating them — putting an openclaw-shaped column on `machines`, or a Fly-shaped column on `harnesses` — is the bug we're avoiding.

| Axis | What it is | Today's values | Determines |
|---|---|---|---|
| **Adapter** | Compute substrate — where the workload runs | `:docker` (dev), `:fly` (prod) | How the mothership *addresses* the runtime (loopback port-map URL vs Fly 6PN URL). Lifecycle primitives: `create_machine`, `destroy_machine`, `exec`. |
| **Agent** | Software running inside that runtime | `:openclaw` (today; future: `:hermes`, etc.) | What protocol the mothership *speaks* once connected (WS v3 vs hermes-RPC vs whatever). What auth shape the agent expects. What state lives in the harness's volume. What agent-specific tables exist mothership-side. |

Connecting = use the adapter to get a URL. Operating = use the agent's protocol over that URL. **The mothership combines both at the call site, not at the schema layer.**

### Schema separation

Following the existing `per-agent tables, not generic agent tables` rule (CLAUDE.md):

```
brains
  id, org_id, name,
  agent           enum :openclaw      ← which agent runtime this harness runs.
                                        Lives on the brain (not the machine)
                                        because the agent is persistent across
                                        machine recreates — same volume + new
                                        container = same agent.

machines
  id, brain_id [unique],
  adapter         enum :docker | :fly
  external_id     string                ← container name / fly machine id
  endpoint_url    string                ← NEW. e.g. "ws://127.0.0.1:18234"
                                          (dev) or
                                          "ws://abc.vm.app.internal:18789" (fly).
                                          Adapter-output, agent-agnostic format.
  status, last_healthy_at, ...

machine_fly_details                     ← already exists. per-adapter compute extras.
  machine_id, fly_machine_id, app_name, volume_id, fly_region, private_host

openclaw_credentials                    ← NEW. per-agent auth state.
  brain_id [unique],
  auth_token      binary                ← Cloak-encrypted gateway.auth.token
                                        ← when hermes lands: hermes_credentials,
                                          separate table, separate columns.
                                          NEVER a polymorphic credentials
                                          table with a :type column.

openclaw_messages                       ← already exists. per-agent state.
```

Why `endpoint_url` lives on `machines` (adapter axis) but `auth_token` lives on `openclaw_credentials` (agent axis): the URL is a string the protocol client consumes regardless of which agent — its format depends only on adapter. Auth shape is agent-specific; openclaw uses a shared-secret token at WS connect, hermes might use mTLS or something else, and those don't share columns.

### Dispatch shape

```elixir
# Adapter says "where"
url = brain.machine.endpoint_url

# Agent says "how to talk" + auth
client_module = AgentControl.client_for(brain.agent)   # :openclaw → OpenClaw.WSClient
creds         = AgentCredentials.fetch(brain)          # reads openclaw_credentials

# Combined
client_module.connect(url, creds)
```

`AgentControl.client_for/1` is a one-clause function today (`:openclaw → OpenClaw.WSClient`). When hermes lands, add a clause; nothing else in the mothership changes. The Brains-context API (`Harnesses.list_skills/1`, `Brains.list_crons/1`, etc.) goes through the dispatch and stays agent-neutral at the call site — even if the underlying protocols are entirely different.

### What this gives up

A bit of indirection. `Harnesses.list_skills/1` can't directly call `OpenClaw.WSClient.call/3` — it has to go through `AgentControl`. The cost is one extra function hop; the buyback is that the second agent we add is purely additive (new modules, new tables, new clause) instead of a refactor.

## Constraints

These are hard. Anything that violates them is a non-starter, not a tradeoff.

### 1. No public-network exposure of the gateway

A brain's WS gateway must be reachable only from the mothership. It must never be exposed on the public internet. There is no "public ingress with auth" mode — auth alone is not enough; the listener itself must not exist on a public interface.

### 2. Brain-to-brain unreachability (already settled, must not regress)

This is bedrock — see [tenant-runtime.md](tenant-runtime.md): "Every tenant runs on a separate VM with hardware-enforced isolation. Multi-tenancy on a single host is permanently off the table." Hardware isolation (Firecracker on Fly, hypervisor on equivalents) handles compute/memory. **Network-level brain-to-brain unreachability has to be preserved by this plan, not introduced by it.**

What that translates to here: a brain must only be able to reach (a) the mothership and (b) the public internet (direct — not proxied through the mothership). It must **not** be able to reach another brain over Docker bridge networks in dev, or over Fly 6PN in prod. Phase 2 changes the gateway bind from `loopback` to `lan`, which opens the brain to the network *for the mothership's benefit* — and that's the moment cross-brain reachability would silently appear if we don't take it back at another layer.

### 3. Same wire format for Docker (dev) and Fly (prod)

The mothership's WS client code must not branch on adapter. Same protocol, same auth shape, same reconnect/backoff. Only the URL string differs. If we have to fork the client per-adapter, the abstraction is wrong.

### 4. Tenant isolation invariant moves, doesn't disappear

Today's invariant ("loopback bind, no EXPOSE, supervisord on unix socket, mDNS off") and its static checks in `test/runtime_image_security_test.exs` were correct for Phase 1. Phase 2 changes them by design — the gateway *must* bind beyond loopback now. The replacement invariant needs equivalent enforcement: a static check fails CI loudly if any of the new rules regress.

## What's settled at this level

- **Mothership = operator-role WS client.** Connects with `role: "operator"`, scopes drawn from `operator.read`, `operator.write`, `operator.admin`, `operator.pairing`. Uses the reference client (`src/gateway/client.ts`) constants for reconnect/backoff/tick.
- **Auth = shared-secret token per brain.** Minted at provision time, encrypted at rest in mothership Postgres (Cloak — already wired), stamped into the harness's `gateway.auth.token`. Token rotation is a separate ticket.
- **Transport = plain `ws://` over a private network.** Wireguard (Fly 6PN) or host loopback (Docker port-map) is the encryption layer. Mothership sets `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1` to opt into plaintext on private addresses. We do not run Tailscale Serve. We do not terminate TLS in the gateway. (Both are valid alternatives; both add infra. Revisit if the trust-the-private-network assumption breaks.)
- **No state caching mothership-side.** The brain owns truth on its volume (skills, crons, plugins, agent config, sessions). Mothership reads on render; subscribes for events; never persists shadow rows.
- **`MachineAdapter.exec/2` stays.** It's still the right hammer for "shell into the container for ops" (logs, debug, runtime upgrade triggers). It's not the control plane.

## What's NOT settled

- **Are events fanned out to LiveViews via Phoenix PubSub, or does the LiveView subscribe to `sessions.messages.subscribe` directly through the per-harness WS client process?** First is simpler; second avoids one hop. Pick when we have the events flowing.
- **Connection pool shape on mothership.** One WS per brain held by a per-harness GenServer (Registry-keyed, supervised under a DynamicSupervisor like the existing `LogStreamerSupervisor`)? Or a connection-on-demand pool? Long-held is the obvious answer for events; on-demand is simpler for read-heavy paths. Probably long-held — events alone justify it.
- **Token rotation cadence.** Is it tied to provision-time only, or do we add a periodic rotation? Defer until the rest works.
- **What happens to the existing Phase 1 `docker exec` chat path during the cutover.** Probably keep both running until the WS path is solid for chat too, then delete `OpenClaw.chat/3` last.

## Transport per adapter

Same wire format both places. Mothership pulls a URL and a token off the `machines` row and connects.

| | Brain bind | Mothership URL | Wire encryption | Brain↔brain block |
|---|---|---|---|---|
| Docker (dev) | `gateway.bind: "lan"` (`0.0.0.0:18789` inside container). Container started with `-p 127.0.0.1:<host_port>:18789`, so only the host's loopback can reach it. | `ws://127.0.0.1:<host_port>` | None needed — host loopback is local-only by definition | Each brain on its own user-defined Docker network (`gbrain-b<id>`); they cannot route to each other |
| Fly (prod) | `gateway.bind: "lan"` listens on all interfaces inside the machine. fly.toml declares **no** `[[services]]` for port 18789, so there is no public listener. | `ws://<machine_id>.vm.<app>.internal:18789` (Fly 6PN private IPv6) | Wireguard (6PN's transport-layer encryption) | Egress allowlist inside each harness container (iptables): drop traffic to the `fdaa:0:` Fly 6PN /48 prefix except to mothership's machine address. Internet egress unaffected. |

### Why `lan` and not `loopback` even in Docker

The openclaw config reference is explicit: with Docker bridge networking and a `-p ...:18789` port-map, traffic arrives on `eth0` (the bridge interface), not `lo`. A `loopback` bind would refuse it. `lan` (`0.0.0.0:18789`) is the right setting; the host-side `-p 127.0.0.1:<host_port>:18789` flag is what gates external reachability.

### Why no TLS

Two reasons:
1. **Fly 6PN traffic is wireguard-encrypted between machines.** Adding TLS encrypts already-encrypted bytes for no practical gain.
2. **TLS in dev requires either a self-signed cert (and the mothership pinning it via `gateway.remote.tlsFingerprint`, per-harness) or a real cert (which loopback can't have).** The complexity buys nothing because in dev the wire is host loopback — never on a network at all.

If the assumption breaks (we move off Fly, or we deploy somewhere whose private network isn't encrypted), the cost of bolting on TLS later is small: same bind change, set up `gateway.tls.*`, mothership uses `wss://`, drop the `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS` env var.

## Auth

This is **agent-axis state** — auth shape is determined by what's running inside the brain, not by where it runs. So it lives in `openclaw_credentials` (per the schema separation above), not on `machines`.

### Token mint at provision

`Harnesses.provision/1` generates a 32-byte random token, encrypts it with Cloak, inserts an `openclaw_credentials` row keyed by `harness_id`. The plaintext is passed to the adapter via env var `GATEWAY_AUTH_TOKEN`; the runtime entrypoint writes it into `openclaw.json` at `gateway.auth.token` before starting supervisord.

### Mothership-side resolution

The per-harness WS client GenServer reads `openclaw_credentials.auth_token`, decrypts via Cloak, sends as `connect.params.auth.token`. Token never leaves mothership in plaintext beyond that single connect frame.

### Rotation

Out of scope for V1. `device.token.rotate` exists in the openclaw protocol; we'd add `OpenClaw.Credentials.rotate/1` later. For V1, tokens are minted once at provision and live until the Harness is destroyed (not until the machine — token survives `recreate_machine`, since it's keyed to the brain and the volume preserves the openclaw config that already has the token written into it).

## Preserving brain-to-brain unreachability

Hardware isolation is provided by the platform (Firecracker on Fly, separate Docker containers in dev). This plan's job is to make sure the *network-level* unreachability between brains stays intact when we open the gateway port to non-loopback. Two layers; both required because both fail open in different ways.

### Layer 1: Network topology

- **Docker (dev)**: `Harnesses.provision/1` creates a per-harness network (`docker network create gbrain-b<id>`) and runs the container with `--network gbrain-b<id>`. Each brain is alone on its own bridge — they have no L3 path to each other. Internet egress works via the bridge's NAT (direct to the public internet, not through the mothership). Mothership runs on the host and reaches each harness via the host port-map (`127.0.0.1:<host_port>`).
- **Fly (prod)**: 6PN is shared org-wide — topology alone doesn't isolate. Layer 2 is what enforces it here.

### Layer 2: Egress filter for the 6PN range only

iptables rules installed by `entrypoint.sh` before openclaw starts. The intent is narrow: drop traffic to other brains' private addresses, leave everything else alone.

```
# Loopback always allowed
ip6tables -I OUTPUT 1 -o lo -j ACCEPT

# Allow outbound to mothership's 6PN address (env-injected at provision time)
ip6tables -I OUTPUT 1 -d $MOTHERSHIP_6PN -j ACCEPT

# Drop traffic to the rest of Fly's private 6PN range — this is what
# blocks brain → other-brain. Public IPv4 and public IPv6 traffic are
# untouched, so crawls/API calls/etc. egress directly to the internet.
ip6tables -A OUTPUT -d fdaa::/16 -j DROP
```

`MOTHERSHIP_6PN` is set per-environment. In dev it's a sentinel like `::0` since Docker doesn't have 6PN; the rules are effectively no-ops there (Layer 1 carries dev). In Fly they're load-bearing.

The entrypoint runs as root briefly to install the rules, then drops to the unprivileged `gbrain` user. This is the only place we use root caps inside the runtime container.

### What egress looks like

| Destination | Allowed | Routed via |
|---|---|---|
| Public internet (e.g. `https://sf.gov`) | yes | Direct, through the platform's normal NAT/egress. **Not** proxied through the mothership. |
| Mothership (control plane) | yes | Fly 6PN in prod, Docker bridge in dev |
| Sibling brain | **no** | iptables drop on `fdaa::/16` (Fly), separate networks (Docker) |
| Loopback | yes | Always |

## Replacing `runtime_image_security_test.exs`

Today's tests assert "loopback only, no EXPOSE, supervisord on unix socket, mDNS off." Phase 2 changes the first; the others stay. Replacement invariants — each gets its own test:

| Invariant | Static check |
|---|---|
| Gateway binds `lan` (not `loopback`) — required for non-host network reachability | `supervisord.conf` contains `--bind lan` |
| Gateway auth is **not** `none` | `entrypoint.sh` writes `gateway.auth.token` from `GATEWAY_AUTH_TOKEN` env (or fails if unset) |
| Dockerfile still has no `EXPOSE` directives | already covered |
| iptables egress allowlist installed before openclaw starts | `entrypoint.sh` contains the `ip6tables` rules; runs before `exec supervisord` |
| `MOTHERSHIP_6PN` env required at boot | `entrypoint.sh` exits non-zero if the var is unset (with a message that tells operators to wire it up in fly.toml or docker run) |
| Supervisord still on unix socket | already covered |
| mDNS still off | already covered |

CI keeps the static-check pattern. The first time someone removes `--bind lan` or forgets the iptables block, the build fails with a message that points back at this plan.

## Migration story

Order matters because the chat path already works and we don't want to break it.

1. **Read-only methods first.** Land `OpenClaw.WSClient` (per-harness GenServer) + `Harnesses.list_skills/1`, `Brains.list_crons/1`, `Brains.list_plugins/1`. These are new surface — nothing breaks if they have bugs. Chat keeps using `MachineAdapter.exec`.
2. **Write methods next.** `Brains.add_cron/2`, `Brains.update_cron/2`, etc. Still doesn't touch chat.
3. **Subscribe to events.** Wire `sessions.messages.subscribe` through to the existing brain PubSub topic so LiveViews see real-time updates without polling.
4. **Replace chat last.** `OpenClaw.chat/3`'s body becomes a `chat.send` over the WS client. Once the existing test suite for chat still passes, delete the `MachineAdapter.exec` path for chat.
5. **Delete `OpenClaw.chat_argv/3`** and the docker-exec chat plumbing. Mothership no longer shells into the container for any control-plane operation. (`MachineAdapter.exec/2` stays for the `LogStreamer`'s `docker logs -f` and for `mix gbrain.runtime.upgrade`.)

## Milestones

### 1. Probe — validate the round-trip exists

Build the smallest thing that proves the wire works: an Elixir WS client that connects to a brain's loopback gateway in dev, completes the v3 handshake as `role: "operator"`, calls `health`, and prints the response.

- Dev path: container started with `-p 127.0.0.1:<host_port>:18789`, gateway `bind: "lan"`, `gateway.auth.mode: "none"` (yes, none — this milestone is about the wire, not auth).
- Mix task: `mix gbrain.openclaw.probe HARNESS=<id>`.

**Tests:** Unit test that exercises connect → `hello-ok` → `req:health` → `res` with a faked WS server (gun's mock is enough). Pin protocol v3, fail loud on mismatch.

**Acceptance:** Probe task runs against brain 3, prints health JSON, exits 0. We've validated the protocol and the dev transport in one shot.

### 2. Schema — adapter/agent decoupling + token at provision

This milestone is the data-model split, plus the auth machinery layered on top. Doing them together keeps the migration story coherent.

- New column: `harnesses.agent` (enum, default `:openclaw`). Backfill all existing rows to `:openclaw`. Set `null: false`.
- New column: `machines.endpoint_url` (string, nullable). Adapter-agnostic format. Populated by `Harnesses.provision/1` from the adapter's `create_machine/2` return value.
- New table: `openclaw_credentials(brain_id [unique fk], auth_token bytea)`. Cloak-encrypted at the column level via `Cloak.Ecto.Binary`.
- New module: `GBrain.AgentControl` with `client_for/1` returning the agent's protocol client module. One clause today (`:openclaw → GBrain.OpenClaw.WSClient`).
- `Harnesses.provision/1` generates a 32-byte token → encrypts → inserts `openclaw_credentials` row → passes plaintext to adapter as `GATEWAY_AUTH_TOKEN` env var.
- Runtime `entrypoint.sh` reads env var, writes `gateway.auth.token` into `openclaw.json`, fails fast if unset.
- Probe task uses `AgentControl.client_for(brain.agent)` to dispatch + reads token from the agent's credentials table.
- `Brains.recreate_machine/1` (the upgrade path we just shipped) re-uses the existing token from `openclaw_credentials`; doesn't mint a new one. The volume already has the token in `openclaw.json` from the original provision.

**Tests:**
- Migration applies cleanly forward and backward.
- Provision a stub brain, assert `openclaw_credentials.auth_token` is non-null and ciphertext (not plaintext).
- `AgentControl.client_for(:openclaw) == GBrain.OpenClaw.WSClient`.
- Connect via probe with valid token = success; with wrong token = `AUTH_TOKEN_MISMATCH`.

**Acceptance:** Probe works against a real brain that requires auth. No env-var leakage in `docker inspect` (use `--env-file`, not `-e`). Adding a `:hermes` clause to `AgentControl.client_for/1` later requires zero changes elsewhere — that's the test of whether the decoupling actually held.

### 3. Per-harness WS client GenServer

- `OpenClaw.WSClient` — GenServer per brain, supervised under `OpenClaw.WSClientSupervisor` with Registry keyed by `harness_id`.
- Holds the gun process, manages reconnect/backoff with the openclaw-documented constants (1s→30s exponential, 30s tick).
- Surfaces a `call(brain_id, method, params)` API that does request-response with idempotency keys.
- Test the supervision: kill the gun process, GenServer detects, reconnects.

**Tests:** Faked WS server, GenServer connects, calls `cron.list`, gets response. Drop the connection, assert reconnect happens within backoff window. Restart the GenServer, no leaked gun process.

**Acceptance:** `OpenClaw.WSClient.call(brain, "cron.list", %{})` works against a real brain.

### 4. Read-surface integration into Brains context

- `Harnesses.list_skills/1`, `Brains.list_crons/1`, `Brains.list_plugins/1`, `Brains.list_agents/1`, `Brains.get_config/1` — each one a thin call to the WS client, decode response, return data.
- LiveView at `/workspace/harnesses/:id/skills` (and crons, agents) renders these. Read-only at first.

**Tests:** Each Brains function with a faked WS responder. Render test for the skills LiveView.

**Acceptance:** UI shows real skill/cron/plugin lists for brain 3.

### 5. Event subscription

- WS client subscribes to `sessions.changed`, `cron`, `health` events on connect.
- Inbound events get re-broadcast on the harness's existing PubSub topic (`brain:<id>`) so LiveViews can opt in without knowing about the WS layer.
- Unsubscribe on GenServer terminate.

**Tests:** Faked WS pushes a `cron` event; assert it lands on the PubSub topic with the right payload shape.

**Acceptance:** Cron LiveView updates in real time when a cron fires (no polling).

### 6. Preserve brain-to-brain unreachability under the new bind

This milestone exists because Phase 2 changes the bind from `loopback` to `lan`, which is the moment cross-brain reachability would silently appear. The preserve work:

- Per-harness Docker network in `Harnesses.provision/1` (dev).
- iptables egress rules in `entrypoint.sh` (Fly). Require `MOTHERSHIP_6PN` env at boot — fail fast if unset. (Dev sets a sentinel like `::0`; rules are no-ops, Layer 1 carries dev.)
- Replace `runtime_image_security_test.exs` per the invariants table above.
- Staging integration test annotated `@tag :fly_only`: from a deployed brain, attempt to reach a sibling brain's 6PN address — assert the connection fails (`EHOSTUNREACH` / timeout). And: brain CAN reach the public internet, brain CAN reach the mothership.

**Tests:** Static checks on Dockerfile/supervisord.conf/entrypoint.sh. Integration test deferred to staging.

**Acceptance:** A new brain in staging cannot reach a sibling brain. Mothership can. Brain can crawl a public URL. Whatever isolation we had in Phase 1 is at least as tight in Phase 2.

### 7. Cut chat over to WS

- `OpenClaw.chat/3` body switches to `chat.send` over `OpenClaw.WSClient`.
- Run the existing chat test suite. Pass = ship.
- Delete the `chat_argv/3` shell-out path.

**Tests:** Existing `OpenClaw` and `BrainChatLive` test suites. No new tests; if they pass, the contract is preserved.

**Acceptance:** Chat works end-to-end in dev and staging; `MachineAdapter.exec` is no longer called from any chat-related code path.

## Open questions

- **What's the right Docker network mode for dev?** `--network gbrain-b<id>` per brain is clean for brain-to-brain isolation, but means each harness needs its own port-map and the mothership has to address each by host port. Alternative: keep brains on the default bridge, drop INPUT rules between them. Need to test which is less surprising.
- **What's `MachineAdapter.exec`'s long-term role?** After this lands it's only used for `docker logs -f` (LogStreamer) and `mix gbrain.runtime.upgrade`. Worth keeping as a "shell into a brain" affordance for ops, or worth removing once those two callers are migrated?
- **How do we test the Fly path without provisioning a real Fly machine?** A Fly-shaped Docker test (run two containers, one as "mothership," one as "brain," confirm WS works) catches the common failure modes but doesn't validate 6PN-specific behavior. Maybe a `:fly_only` tag for staging-run integration tests.
- **Reconnect storms.** Mothership crash → all N brain WS clients reconnect at once. The 1s→30s exponential backoff is per-client; with random jitter it shouldn't thunder. Validate with a load test before we have 100+ brains.
- **Per-harness Phoenix Channel vs per-harness Gun socket.** Same shape ultimately, but Phoenix Channels would let us use Phoenix's existing presence/heartbeat machinery. Worth scoping; not a blocker.
