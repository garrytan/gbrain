# Plan: Tenant compute provisioning

**Status:** designed 2026-04-24. Provider: Fly Machines for V1. Architecture: host agent + phone-home WSS.

## Goal

Provision a "brain" for a paying team:

1. Boot an 8GB / 1–2 vCPU VM somewhere.
2. Install our agent on it as the first thing the host runs.
3. Agent dials home to the control plane via WSS.
4. Control plane drives the agent: install Docker (if needed), pull our runtime image, run the container, exec commands, report status.

Target scale: 1k tenants soon, 10k if things go well. Zero manual ops per tenant.

## Trust model: tenants are NOT trusted

The tenant container runs `openclaw agent`, which executes LLM-directed code. Prompt injection from web crawls or uploaded docs can subvert it. Therefore **every tenant runs in a separate VM with hardware-enforced isolation. Not a shared-kernel container on a multi-tenant host.**

Rules in: Fly Machines (Firecracker microVMs), AWS Fargate, raw VMs (one per tenant), bare metal.
Rules out: shared-kernel container hosts, k8s pods on a shared node, GCP Cloud Run (kernel sandbox, not full microVM).

## Provider: Fly Machines

Fly Machines are Firecracker microVMs — satisfy isolation natively. ~$70/mo for 8GB always-on, ~$10–25/mo with auto-stop. We already deploy on Fly; tenant compute leverages every secret/CLI/billing/ops surface we've built.

If Fly hits a wall (price, capacity, regional limits), the `MachineAdapter` abstraction means we add `Adapters.RawVM` (any AWS/GCP/Hetzner; cloud-init installs Docker + runs container) without touching the rest of the system.

## The agent

A small Go binary called `gbrain-agent`. Lives **inside** the gbrain-runtime image, started by supervisord alongside gbrain and openclaw.

**Responsibilities:**

1. Phone home via WSS to the control plane (auth: `Phoenix.Token` signed at provision).
2. Receive RPC commands and run them locally inside the container.
3. Push presence + health metadata every 15s.
4. Spawn PTY sessions on demand for interactive shell access.

**Why Go:** static binary, ~10MB, runs in any Linux container without dependencies. Standard for this pattern (Tailscale, Cloudflared, Datadog agent, Nomad client are all Go for the same reasons).

**The agent does NOT manage Docker.** Getting the container running is the host's job (Fly's API, or cloud-init on raw VMs). The agent just lives inside whatever container the host produces and runs the local execution side of the WSS protocol.

This matters because of Fly: Fly Machines are themselves Firecracker microVMs running our image directly. There's no "host with Docker" for the agent to manage — the Fly Machine IS the container. Putting Docker management in the agent would mean Docker-in-Docker on Fly (privileged, unsupported, cursed). The cleaner split is "host gets the container running; agent runs inside the container."

**Won't do:** multiple containers per host (one customer per VPS), bin-packing, scheduling.

## Bootstrap minimalism: connect first, configure second

**Cloud-init does only what's needed to make the agent reachable.** Everything else — Docker install, image pull, container run, health checks — is mothership-driven via RPC after the agent connects.

Why this is the invariant:

- **Debuggability.** Each setup step is an RPC with an ack. We see in real-time which one failed and what the error was. Cloud-init failures require SSH-via-provider-console.
- **Idempotency.** RPCs are designed safe-to-rerun; cloud-init may or may not re-run depending on the provider, and making complex shell scripts idempotent is its own engineering problem.
- **Versioning.** Bumping Docker version is an RPC change, not a cloud-init template change rolled across providers.
- **Cross-provider portability.** Smaller cloud-init = fewer cloud-init dialect quirks across AWS / GCP / Hetzner / etc.
- **Operator visibility.** The control plane sees and reports each step's progress; UI can show "installing docker... pulling image... starting container..." instead of a black-box wait.

### V1 cloud-init (~25 lines)

```bash
#!/bin/bash
set -e

# 1. Install agent binary
curl -fsSL https://gbrain.com/agent/v1.0.0/linux-amd64 \
     -o /usr/local/bin/gbrain-agent
chmod +x /usr/local/bin/gbrain-agent

# 2. Write config (template injects the token + URL)
mkdir -p /etc/gbrain-agent
cat > /etc/gbrain-agent/config <<EOF
WSS_URL=wss://gbrain.com/socket/tenant
SOCKET_TOKEN=__TOKEN__
EOF
chmod 600 /etc/gbrain-agent/config

# 3. systemd unit (always-restart on crash)
cat > /etc/systemd/system/gbrain-agent.service <<EOF
[Unit]
Description=gbrain-agent
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/gbrain-agent/config
ExecStart=/usr/local/bin/gbrain-agent
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
EOF

# 4. Start
systemctl daemon-reload
systemctl enable --now gbrain-agent
```

That's the entire bootstrap. Three things: download a binary, write a config + systemd unit, start it.

### Mothership-driven setup (after connection)

```
agent connects → mothership runs setup sequence:
  1. apt update
  2. apt install -y docker-ce
  3. systemctl enable --now docker
  4. docker pull gbrain-runtime:<version>
  5. docker volume create brain-data
  6. docker run -d --name brain --restart=unless-stopped \
       -v brain-data:/data -e SOCKET_TOKEN=... gbrain-runtime:<version>
  7. wait for `docker exec brain gbrain doctor` to pass
  → tenant transitions :provisioning → :ready_for_onboarding
```

Each step is one RPC, idempotent, observed. Crash mid-sequence = next mothership poll picks up where it left off (tenant state machine remembers).

### The "move into cloud-init" optimization path

The principle leaves room for perf optimization later without compromising correctness:

| Stage | What's in cloud-init | When to move here |
|---|---|---|
| V1 (now) | Just the agent | Always start here |
| V2 | Agent + Docker pre-installed | When apt-install-Docker measurably hurts boot-to-ready time |
| V3 | Agent + Docker + base image pre-pulled | When image-pull time is the bottleneck |
| V4 | Custom AMI / VM image with everything baked in | When V3 isn't enough and we provision hundreds per day |

Each stage is pure perf optimization. If V4 breaks, roll back to V3 or V2 — system still works, just slower per provision. The mothership's RPC sequence picks up whatever cloud-init didn't.

**Cloud-init runs once per VM, never re-runs.** Anything that needs to be re-runnable for ongoing ops (restarts, recovery, upgrades) belongs in the mothership-RPC path, never in cloud-init.

## How the container actually gets up

Different per provider; the agent doesn't care which.

| Provider | Who creates the container | Docker on the host? |
|---|---|---|
| **Fly** | Fly Machines API. Fly runs our image as a microVM directly. | None. The Microvm IS the container. |
| **Raw VM** (future: AWS/GCP/Hetzner) | cloud-init script in user-data: `apt install docker.io && docker run gbrain-runtime`. One-time at first boot. | Yes, runs exactly one container forever. systemd keeps Docker up; `--restart=unless-stopped` keeps the container up. |
| **BYOC** (future) | Customer runs `curl https://gbrain.com/install \| bash` which does the same docker pull + run. | Yes, on customer's hardware. Same one-container-forever model. |

In every case, once the container is up, the agent inside it dials home — and from the control plane's perspective, every tenant looks the same regardless of how it got there.

## The connection model: phone-home WSS

The agent always dials out. The control plane never dials in. Same pattern as GitHub Actions runners, AWS SSM agent, Cloudflare Tunnel. NAT-friendly, no inbound port on tenants, works regardless of provider.

```
agent process (Go, on each tenant VM)
│
├── Persistent control+health WSS (always open)
│     wss://gbrain-staging.fly.dev/socket/tenant
│       topics:
│         tenant:<slug>:health   — every 15s push, status metadata
│         tenant:<slug>:control  — RPC: run command, signal "open PTY",
│                                  upgrade self, install Docker, etc.
│
└── Per-session PTY WSS (0..N concurrent, opened on demand)
      wss://gbrain-staging.fly.dev/socket/pty/<session_id>
        single duplex byte stream — merged stdout+stderr down, stdin up
```

**Auth:** purpose-built `socket_token` (Phoenix.Token, signed by control plane's `secret_key_base`, JTI-revocable via `tenants.socket_token_jti` column). Distinct from the existing `mcp_token` (which authorizes Google-token-minting HTTP calls). Different scopes, rotated independently. Baked into agent env at provision time.

**Why one connection for control+health:** identical lifecycle (both open at boot, both die when tenant destroyed), trivial combined volume (~6 bytes/sec health + occasional sub-KB RPC). Phoenix.Channel topics route them to separate per-topic processes — no multiplexing code we write.

**Why a separate WSS per PTY session:** session-scoped lifecycle, can have high burst volume, failure isolation. Operator opens shell → control plane signals on control channel → agent dials a fresh WSS to `/socket/pty/<session_id>` → bytes flow until shell exits or socket drops. Multiple concurrent shells = multiple independent WSS connections, each its own goroutine on the agent.

**Three RPC styles, same execution code on the agent:**

| Style | I/O | When |
|---|---|---|
| One-shot RPC | three pipes (stdin/stdout/stderr separated), buffered, single response | every health check, every gbrain command — most traffic |
| Streaming RPC | three pipes, output chunks streamed | long-running commands with progress |
| PTY | TTY pair, merged stdout+stderr (TTY semantics), bidirectional bytes | interactive shell, full-TTY tools |

**Why no SSH:** SSH solves auth + encryption + NAT — we already have all three via authenticated WSS over TLS. What's left of SSH after stripping that out is just "PTY over an authenticated stream," which is exactly what the PTY WSS does.

**Why no DOCKER_HOST or remote Docker access:** the agent runs locally on the host and talks to its local Docker daemon (Unix socket). The control plane never reaches a Docker daemon over the network. There's no daemon to expose, no TLS-on-2376 attack surface, no firewall holes.

## Lifecycle

| Phase | Who | What |
|---|---|---|
| Boot | MachineAdapter | Provider API: create VM. Cloud-init / image baked-in agent runs at first boot. |
| Register | Agent | Dial control plane WSS. Control plane stamps `host`, `port`, `gbrain_ref` on tenant row. |
| Health | Agent | Push heartbeat every 15s with status metadata. Control plane flips `:degraded` if missing >30s. |
| Exec | Agent | Receive RPC over control channel; run locally; push result back. |
| Upgrade | MachineAdapter | Snapshot volume → provision new VM with new image/agent/Docker → restore volume → swap traffic → destroy old. (See "Immutable infrastructure" below.) |
| Teardown | MachineAdapter | Provider API: destroy VM (and volume, after grace window). |

## Immutable infrastructure: destroy-and-recreate is the upgrade mechanism

We don't do in-place upgrades of anything substantive. Need a new agent version? New Docker version? New base OS / kernel? New runtime image? **Same procedure: snapshot the volume, provision a fresh VM with the new everything, restore the volume, swap, destroy old.**

This is the immutable-infrastructure pattern (Heroku, Netflix, every modern PaaS). Hosts are cattle; the volume is what's pet.

**What this lets us avoid building:**

- Agent self-upgrade protocol (atomic binary swap, signal-based restart, version coordination — none of it).
- In-place Docker daemon upgrades.
- In-place OS patching / kernel updates.
- Coordinated rolling-restart logic for in-host processes.
- A generic "do arbitrary management ops" channel architecture.

**What this requires us to be really good at:**

**Volume backup + restore.** It's the only state that crosses upgrade boundaries. If snapshot/restore is reliable, every upgrade is "destroy and recreate, restore data" — which we have to nail anyway for disaster recovery, so we get upgrades for free.

This bumps backup from "Phase 4 nice-to-have" to **load-bearing for V1's upgrade story.** Reflected in the milestones below.

## Scale: 10k tenants is comfortable for Phoenix

Phoenix routinely handles 100k+ WebSockets per node; we're nowhere near limits. Real constraints at 10k:

- **Provider API rate limits.** Adapter calls throttled and queued via Oban with bounded concurrency.
- **Provider regional capacity.** Escape valve = `Adapters.RawVM` for a second region or provider.

Architecture rules (already in CLAUDE.md):

- Every adapter call idempotent.
- Reconciliation sweepers catch drift presence can't see (orphaned volumes, stuck-in-`:provisioning`, version-drift).
- Adapter retries transient HTTP errors with backoff; circuit breaker on sustained failures.
- Per-tenant work isolated — one bad tenant's job can't block sweeps for the rest.

## Milestones

### Phase 1: first paying tenant (~6 PRs)

1. **Build + push tenant runtime image** to `registry.fly.io/<tenants-app>:<version>`. One-time bootstrap.
2. **`Adapters.Fly`** — create_volume, create_machine, get_status, destroy_*, start/stop/restart. `Req`-based, dependency-injected for tests, idempotent.
3. **Wire config:** `:gstack, :machine_adapter` per env (Docker dev / Stub test / Fly prod).
4. **`gbrain-agent` Go binary, V1 capabilities:** phone home, one-shot RPC, health push, install Docker (no-op on Fly), pull image, run container.
5. **Control plane WSS surfaces:** `tenants.socket_token_jti` column, `Tenants.mint_socket_token/1`, `TenantSocket` + `HealthChannel` + `ControlChannel`.
6. **End-to-end smoke test on staging:** tenant provisions, agent connects, presence shows online, health checks pass.

### Phase 2: first 100 tenants (~3 PRs)

7. **Auto-stop tuning.** Measure cold-start latency for openclaw calls, decide `min_machines_running`.
8. **Recovery loop:** degraded → restart with backoff. Failed-after-N retries → alert.
9. **Adapter retry + circuit breaker** for transient Fly API errors. Stub failures in tests.

### Phase 3: first 1k+ tenants (~3 PRs)

10. **PTY support.** `PtySocket` + `PtyChannel` (binary frames). Agent allocates PTY pair, spawns shell, pipes bytes both ways. Admin LiveView terminal (xterm.js).
11. **Reconciliation sweepers:** orphaned-volume, stuck-in-`:provisioning`, version-drift. Each its own Oban worker, bounded concurrency.
12. **Audit log:** every adapter call + every PTY session lands in a queryable table.

### Phase 4: as needed

13. **Volume snapshot + restore.** This is the upgrade mechanism (see "Immutable infrastructure"), so it lands as soon as we need to ship an agent or runtime version bump — not when someone asks for backups. Snapshot to S3-compatible storage; restore on new VM.
14. **Destroy-and-recreate upgrade flow.** Worker that orchestrates: snapshot → provision new VM with new image/agent → restore → swap traffic → destroy old. Used for every kind of upgrade.
15. **Second-provider adapter.** Only when Fly's capacity, price, or reliability is a real problem.
16. **Documentation** for the agent + adapter in `docs/tenants/`.

## The design is provider-agnostic by construction

A consequence of the choices above (host agent owns Docker, phone-home WSS, destroy-and-recreate upgrades, agent-side volume snapshot): **the only Fly-specific code is `Adapters.Fly`** — one bounded module that knows the Fly Machines API for VM provisioning. Everything above the provisioning layer is provider-neutral.

| Layer | Fly-specific? |
|---|---|
| `MachineAdapter` behaviour | no — generic contract |
| `Adapters.Fly` (HTTP client for Fly Machines API) | yes — bounded, ~300 LOC |
| `gbrain-agent` (Go binary, runs on host) | no — works on any Linux |
| Control plane WSS + Phoenix.Channels | no — talks to agents, not Fly |
| Upgrade mechanism (destroy + recreate + restore) | no — same on any provider with snapshot-able volumes |
| Operator surface (LiveView, terminal sessions, presence) | no — sees agents, never Fly |

This is intentional, not accidental. We deliberately route work through the agent rather than Fly's APIs (e.g., agent-side `exec` over WSS instead of Fly's `/exec`; agent-side volume snapshots to S3 instead of Fly's snapshot API) so the architecture stays portable. **Future readers: don't shortcut by reaching for Fly's APIs from outside `Adapters.Fly` — it'll lock us in.**

What this unlocks now or later, with no architectural rework:

- **Per-tenant provider choice** (compliance, cost, region, capacity).
- **Multi-region** by adding regional adapter calls, not re-architecting.
- **Provider escape valve** — adding `Adapters.Hetzner` or `Adapters.AWS` is bounded work, not a rewrite.
- **"Bring your own compute" (BYOC)** — a customer runs the agent on their own hardware (`curl https://gbrain.com/install | sudo bash -s -- --token=…`), it dials home, becomes a managed tenant. Same runtime path; only the onboarding flow differs (we mint a `socket_token` *before* a VM exists, customer's install script claims the slot). Real product position for buyers with data-residency requirements (healthcare, finance, gov, big-data-center customers). Not on the roadmap, but the architecture deliberately preserves it — every Fly-specific shortcut taken outside `Adapters.Fly` would close this door.

## Break-glass: losing the fleet

The catastrophic case: every tenant agent stops phoning home (broken mothership URL, expired cert, bad agent binary, network misconfiguration we caused). Mothership has no way to reach the running VMs through normal channels. The runbook needs to exist BEFORE we need it.

Three things must be in place at all times:

1. **The list of every tenant VM is recoverable without the mothership.** Two redundant sources, either sufficient:
   - Our `tenants` table (via Postgres backup if mothership is gone).
   - The provider API directly (`flyctl machines list`, `hcloud server list`, `aws ec2 describe-instances`, etc. — every VM we own is queryable from the provider, no mothership involved).
2. **Break-glass access into each VM exists from day one.** Two layers; we deliberately do NOT mint a fleet-wide break-glass key.

   - **Primary: provider rescue mechanisms.** Every cloud provider gives a recovery path into VMs you own that doesn't depend on us pre-baking anything. Fly: `flyctl ssh console`. AWS: SSM Session Manager (IAM-authed, no SSH keys needed). GCP: SSH-via-IAP, serial console. Hetzner: rescue mode + web console. DigitalOcean: recovery console. Linode: Lish. All use **provider auth** (same auth as the provider CLI) and work regardless of whether the VM's network is healthy or our agent is running. **This is the recovery path we'll actually use 95%+ of the time.**
   - **Per-tenant SSH keypair in the DB.** Mothership generates an ed25519 keypair at provision time. Public key goes into the tenant's cloud-init `authorized_keys`. Private key stored Cloak-encrypted in `tenants.ops_privkey_encrypted` (same pattern as `mcp_token_encrypted`). Used by the mothership for routine ops (LiveView terminal, scripted maintenance, audit-logged) when the mothership is healthy. **Blast radius if leaked: one tenant.** Requires mothership to be alive to decrypt.

   Cloud-init must bake the per-tenant pubkey — this is non-negotiable for routine ops. The provider rescue path needs no pre-baking.

   **Why no fleet break-glass key:** a single private key authorizing root SSH on every tenant VM is a leak we'd never recover from. Provider rescue mechanisms make it unnecessary — they cover the "mothership is gone, I need to fix a VM" case using auth the mothership doesn't manage. Removing the fleet key removes a meaningful risk surface in exchange for slightly slower per-VM recovery via the provider's tools, which is fine because "mothership down" is already an all-hands incident where minutes-per-VM is acceptable.

   **The one caveat:** BYOC tenants (future capability) don't have either layer cleanly — the customer is the operator on their own hardware. We give them runbook instructions; they SSH in. Appropriate for BYOC; their hardware, their access.
3. **A written runbook** at `docs/runbooks/break-glass-lost-fleet.md` (path that doesn't depend on the mothership being up). Captures the standard recovery actions:
   - WSS URL changed → SSH in, edit `/etc/gbrain-agent/config`, restart agent.
   - Agent binary broken → SSH in, redownload from a known-good URL, restart.
   - mTLS cert expired → renew, push to mothership, agents reconnect on next backoff cycle.
   - Provider auth tokens (separate from mothership-managed secrets) stored in 1Password vault entry "gbrain-ops".

### Defending against "we shipped a bad agent everywhere"

The fleet-fix-via-SSH path doesn't scale to thousands of agents. So we also defend at the provisioning side:

- **Agent versions are pinned** in the cloud-init template; never `:latest`. Bumping is a code change, gated by canary rollout (provision 5 new tenants on new version, watch for 30 min, only then proceed).
- **Existing tenants don't auto-upgrade their agent** — per immutable-infra, destroy + recreate is the only upgrade path. So a bad new agent affects only NEW provisions, not the running fleet.
- **Stop-the-bleeding lever:** revert the cloud-init template change, halt new provisions, only the small set of newly-provisioned-on-bad-version tenants need manual fix.

The combined effect: even a "we broke the agent" incident hits at most a small number of tenants (those provisioned in the window before detection), not the whole fleet.

## Open decisions

- [ ] Confirm GCP YC credit amount ($200 vs $200K). If $200K, may shift provider math.
- [ ] Tenant Fly app naming: `gbrain-tenants-staging`, `gbrain-tenants-production`?
- [ ] Default tenant volume size: 1GB, or per-tier in `priv/brains/<id>/brain.md`?
- [ ] Auto-stop policy: `min_machines_running = 0` (cheapest) or one warm (predictable cold-start)?
- [ ] How does `gbrain-agent` reach a fresh VM? Bake into the runtime image, or have cloud-init download from a Fly-hosted URL?

## Out of scope (other plans cover these)

- Multi-region tenant routing — see `docs/tenants/topology.md`.
- Tenant quota / abuse prevention — separate plan when we have abuse.
- Incremental Gmail/Calendar OAuth consent — surfaces at ability setup, not provisioning.
- Volume backup mechanics — flagged above; own plan when needed.
- Image build pipeline (CI on `docker/gbrain-runtime/` changes) — own small PR.
