# Implementation: custom Go agent + multi-cloud VMs

**One of three implementations of [../tenant-runtime.md](../tenant-runtime.md).** See [README.md](README.md) for the side-by-side comparison.

**Status:** designed 2026-04-24.

**Optimizes for:** cost flexibility (multi-provider compute) + provider portability + BYOC capability.
**Costs:** ~1000 lines of new agent code + custom WSS protocol + restic orchestration. Real engineering investment before first paying tenant.

## Goal

Provision a "brain" for a paying team:

1. Provision a Linux VM somewhere (8GB / 1–2 vCPU).
2. Cloud-init installs Docker, restic, our `gbrain-agent`, the per-tenant SSH key, and a systemd unit for the agent.
3. Agent dials home to the control plane via WSS.
4. Mothership orchestrates: pull the runtime image, start the container, wait for healthy.

Target scale: 1k tenants soon, 10k if things go well. Zero per-tenant manual ops.

## Trust model: tenants are NOT trusted

The runtime container runs `openclaw agent`, which executes LLM-directed code. Prompt injection from web crawls or uploaded docs can subvert it. **Every tenant runs on a separate VM with hardware-enforced isolation.** Multi-tenancy on a single host is permanently off the table. Any cloud that gives us isolated VMs (Firecracker microVMs, hypervisor-isolated EC2/GCE/Hetzner) satisfies this.

## The agent (`gbrain-agent`)

A small Go binary on every tenant VM. The only piece of software the mothership ever talks to on a tenant host.

### What it does

- Maintains a phone-home WSS to the control plane (auth: `Phoenix.Token` signed at provision).
- Receives RPCs and runs them locally:
  - `install_docker`, `pull_image`, `run_container`, `start/stop_container`
  - `exec_command` (one-shot, three-pipe stdin/stdout/stderr separated)
  - `snapshot` / `restore` (via restic)
  - `terminal_session` (PTY over a separate WSS)
- Pushes presence + status metadata every 15s. Status payload includes `gbrain_version`, `openclaw_version`, last `gbrain doctor` status + timestamp, container restart count, AND **node-level metrics** (disk %, memory %, 1-min load average, network interface error count) — without these, "tenant slow" reports are undebuggable.
- Manages exactly one app container (one customer per VPS).

### Implementation: small custom Go + battle-tested libraries

~1000 lines of our Go code, gluing together:

| Library | Role |
|---|---|
| `coder/websocket` | WebSocket framing, ping/pong, close handshakes (formerly `nhooyr/websocket`; donated to Coder in 2024) |
| `cenkalti/backoff/v5` | Exponential backoff + jitter for reconnect |
| `creack/pty` | PTY allocation for interactive shell sessions |
| `coreos/go-systemd` | Journal logging + service detection |
| `aws-sdk-go-v2/feature/s3/manager` | S3-compatible client (used for restic env, not direct uploads) |
| `shirou/gopsutil/v3` | Disk / memory / load / network-interface stats for heartbeat metadata |
| `log/slog`, `os/exec`, `os/signal` (stdlib) | Logging, process spawning, signal handling |

Plus a thin (~200 lines) layer that speaks the Phoenix.Channel wire protocol on top of `coder/websocket`. Phoenix's protocol is small enough that owning it is cheaper than depending on a low-activity third-party Go client.

The agent is a focused phone-home daemon. It is NOT an attempt to rebuild kubelet, Salt, or Ansible.

## The connection model: phone-home WSS

The agent always dials out. The control plane never dials in. Same pattern as GitHub Actions runners, AWS SSM agent, Cloudflare Tunnel — well-trodden, NAT-friendly, no inbound port on tenants ever.

```
agent process (Go, on each tenant VM)
│
├── Persistent control+health WSS (always open)
│     wss://<mothership>/socket/tenant
│       Phoenix.Channel topics:
│         tenant:<slug>:health   — every 15s push, status metadata
│         tenant:<slug>:control  — RPC: run command, signal "open PTY",
│                                  install/upgrade Docker, snapshot, etc.
│
└── Per-session PTY WSS (0..N concurrent, opened on demand)
      wss://<mothership>/socket/pty/<session_id>
        single duplex byte stream — merged stdout+stderr down, stdin up
```

**Why one connection for control + health:** identical lifecycle, trivial combined volume (~6 bytes/sec health + occasional sub-KB RPC). Phoenix.Channel topics route to separate per-topic processes — no multiplexing code we write.

**Why a separate WSS per PTY session:** session-scoped lifecycle, can have high burst volume, failure isolation. Operator opens shell → control plane signals → agent dials a fresh WSS to `/socket/pty/<session_id>` → bytes flow until shell exits.

**Three RPC styles, same execution code on the agent:**

| Style | I/O | When |
|---|---|---|
| One-shot RPC | three pipes (stdin/stdout/stderr separated), buffered | every health check, every gbrain command — most traffic |
| Streaming RPC | three pipes, output chunks streamed | long-running commands with progress |
| PTY | TTY pair, merged stdout+stderr, bidirectional | interactive shell, full-TTY tools |

**Why no SSH for routine ops:** SSH solves auth + encryption + NAT — we already have all three via authenticated WSS over TLS. PTY-over-WSS is what's left after stripping those out.

**Why no `DOCKER_HOST` or remote Docker access:** the agent runs locally on the host and talks to its local Docker daemon (Unix socket). Docker daemon never has network exposure.

## Auth: purpose-built `socket_token`

A `Phoenix.Token` signed by the control plane's `secret_key_base`, JTI-revocable via a `tenants.socket_token_jti` column. Distinct from the existing `mcp_token` (which authorizes Google-token-minting HTTP calls). Different scopes, rotated independently. Baked into the agent's config file at provision time.

## Bootstrap minimalism: connect first, configure second

**Cloud-init does only what's needed to get the agent connected.** Most everything else is mothership-driven via RPC after the agent connects.

The exception: stable infra that rarely changes (Docker daemon, restic) is baked into cloud-init for boot-speed reasons. Anything version-specific or operationally driven (image pulls, container runs, config changes) stays as RPC.

### V1 cloud-init

Every external operation (apt, curl) wraps in a retry helper — Debian's mirrors aren't 100% and curl against any URL can fail transiently. Docker version is **explicitly pinned**, not "whatever apt gives us." The agent binary is **served from our Phoenix app's `priv/static/agent/<version>/`**, not GitHub Releases — removes a critical-path external dependency from every provision.

```bash
#!/bin/bash
set -e

# Versions — bumping these is a code change to this template.
DOCKER_VERSION="24.0.7-0ubuntu2~22.04.1"   # pin; distro-specific package format
RESTIC_VERSION="0.18.1"
AGENT_VERSION="v1.0.0"

retry() {
  local n=0 max=5 delay=10
  until "$@"; do
    n=$((n+1))
    [ $n -ge $max ] && { echo "Failed after $max attempts: $*" >&2; exit 1; }
    sleep $((delay * n))
  done
}

# 1. Docker — pinned version
retry apt-get update
retry apt-get install -y docker.io=${DOCKER_VERSION} curl ca-certificates bzip2
systemctl enable --now docker

# 2. restic — direct download to control the version
retry curl -fsSL "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_amd64.bz2" \
     -o /tmp/restic.bz2
bzcat /tmp/restic.bz2 > /usr/local/bin/restic
chmod +x /usr/local/bin/restic

# 3. gbrain-agent (served from our Phoenix app)
retry curl -fsSL "https://gbrain.com/agent/${AGENT_VERSION}/linux-amd64" \
     -o /usr/local/bin/gbrain-agent
chmod +x /usr/local/bin/gbrain-agent

# 4. Per-tenant ops SSH key for mothership-driven debug access
mkdir -p /root/.ssh && chmod 700 /root/.ssh
cat >> /root/.ssh/authorized_keys <<EOF
__OPS_PUBKEY__
EOF
chmod 600 /root/.ssh/authorized_keys

# 5. Agent config — template injects token + URL
mkdir -p /etc/gbrain-agent
cat > /etc/gbrain-agent/config <<EOF
WSS_URL=wss://gbrain.com/socket/tenant
SOCKET_TOKEN=__SOCKET_TOKEN__
RESTIC_REPO=s3:__S3_ENDPOINT__/gbrain-backups/__TENANT_SLUG__
RESTIC_PASSWORD=__RESTIC_PASSWORD__
AWS_ACCESS_KEY_ID=__S3_KEY__
AWS_SECRET_ACCESS_KEY=__S3_SECRET__
EOF
chmod 600 /etc/gbrain-agent/config

# 6. systemd unit
cat > /etc/systemd/system/gbrain-agent.service <<EOF
[Unit]
Description=gbrain-agent
After=network-online.target docker.service
Wants=network-online.target
[Service]
EnvironmentFile=/etc/gbrain-agent/config
ExecStart=/usr/local/bin/gbrain-agent
Restart=always
RestartSec=5s
[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now gbrain-agent
```

### Mothership-driven setup (after agent connects)

```
agent connects → mothership runs setup sequence:
  1. ensure_docker_running             # idempotent; usually a no-op
  2. restic_init_if_needed             # idempotent; first-run only
  3. pull_image gbrain-runtime:<ver>
  4. docker volume create brain-data
  5. docker run -d --name brain --restart=unless-stopped \
       -v brain-data:/data -e SOCKET_TOKEN=... gbrain-runtime:<ver>
  6. wait for `docker exec brain gbrain doctor` to pass
  → tenant transitions :provisioning → :ready_for_onboarding
```

Each step is one RPC, idempotent, observed. Crash mid-sequence = next mothership poll picks up where it left off (state machine on tenant row).

## Lifecycle

| Phase | Who | What |
|---|---|---|
| Boot | MachineAdapter | Provider API: create VM with cloud-init in user-data |
| Register | Agent | Dial control plane WSS; mothership stamps `host`, `port`, `gbrain_ref` on tenant row |
| Health | Agent | Push heartbeat every 15s; mothership flips `:degraded` if missing >30s |
| Routine ops (config, restart, package upgrade) | Agent + RPC | In-place via `exec_command` or PTY; fast, reversible |
| Major upgrade (new image, kernel, agent) | MachineAdapter | Snapshot via restic → provision new VM with new image → restore → swap → destroy old |
| DR (node lost) | MachineAdapter | Same destroy/restore flow; volume comes back from latest snapshot |
| Backup | Agent | Daily restic snapshot to S3-compatible storage; weekly prune |
| Teardown | MachineAdapter | Provider API: destroy VM + volume after grace window |

### Two upgrade modes, used appropriately

In-place is the default for things Linux package managers handle well (config tweaks, restarts, security patches, secret rotation). Destroy-and-recreate is forced for changes that touch /data layout, plugin set, openclaw skills, agent itself, or kernel — anything where snapshot+restore is safer than mutation. **Destroy-and-recreate is also the DR mechanism**, so we have to nail it whether we use it for upgrades or not.

## Backup and DR (V1 critical, not deferred)

The backup pipeline IS the DR mechanism. Without it, "node died" means "tenant data gone forever." Hard gate before first paying tenant.

### Tooling: restic

Per-tenant restic repo on S3-compatible storage:
- Repo path: `s3:<endpoint>/gbrain-backups/<tenant_slug>`
- Per-tenant encryption key (`tenants.restic_password_encrypted`, Cloak-encrypted)
- Storage backend: any S3-compatible (Cloudflare R2 leading because of zero egress; Backblaze B2 / Tigris / AWS S3 also fine)
- Retention: `--keep-daily 7 --keep-weekly 4 --keep-monthly 6`

Restic gives us incrementals (only changed blocks uploaded), cross-snapshot dedup, AES-256 encryption, retention as one command. Mature project (since 2014), used in production at Stripe, GitLab, etc.

### Backup flow

```
Daily, jittered per-tenant:
  1. mothership RPC: "snapshot"
  2. agent: docker exec brain gbrain quiesce
  3. agent: restic backup /var/lib/docker/volumes/brain-data/_data
  4. agent: report success + snapshot_id + size + duration
  5. mothership: stamp last_backup_at, last_backup_size on tenant row
Weekly:
  6. agent: restic forget --keep-* --prune
```

### Restore flow (DR)

```
Detection: agent stops phoning home > N minutes
Status sweeper confirms: provider API says VM doesn't exist
Tenant: :running → :compute_lost

DR job:
  1. Look up latest snapshot for tenant
  2. Pick destination (same region if healthy, else fall over)
  3. adapter.create_machine(slug, restore_from_snapshot: <id>)
     - Cloud-init runs standard install
     - Plus: restic restore <id> --target /var/lib/docker/volumes/brain-data/_data
       (BEFORE the agent starts the container)
  4. Agent dials home from new IP
  5. Update tenant row: new machine_id, host
  6. Setup RPCs proceed normally; tenant comes back online
```

Tenant downtime: 5-30 min for restore. Data loss: at most one snapshot interval (~24h with daily snapshots).

### Tested restore is the gate

**Untested backups are imaginary.** A weekly automated test in staging picks a random tenant, snapshots, restores to a new VM, verifies `gbrain doctor` passes, destroys the temp tenant. **Drill failure pages someone, every time, no exceptions.**

### The Cloak-key-as-backup-decryption-key risk

Per-tenant restic passwords are stored Cloak-encrypted in the DB. Cloak's master key lives in `CREDENTIALS_KEY`. **Loss of the Cloak key = loss of all backup decryption.** Mitigations from V1:

- Cloak master key has its own 1Password recovery vault (`gbrain-secrets-recovery`), distinct from anything else. Two operators have access.
- Recovery vault exercised quarterly — same logic as the restore drill: untested recovery is imaginary recovery.
- Documented in `docs/runbooks/credentials-recovery.md`.

A real defense-in-depth is **encrypting backup passwords with a different key than app data** (separate Fly secret, separate rotation cadence). Worth doing eventually; not blocking V1.

## Observability (V1, not deferred)

Without this we'll be blind at 50 tenants and dead at 500.

| What | How | Cost |
|---|---|---|
| Metrics | `prom_ex` Hex package, scraped by Grafana Cloud Prometheus | $0 → ~$50/mo at scale |
| Logs | Agent reads `docker logs` periodically, ships JSON to Grafana Cloud Loki | $0 → tiered |
| Per-tenant dashboards | Grafana, dashboards-as-code | $0 |
| Alerts | Slack webhook for V1; PagerDuty when paying customers exist | $0 → ~$20/user/mo |

### V1 alerts

- Tenant `:degraded` for > 5 min
- Backup failed twice in a row for any tenant
- Restore drill failed
- Phoenix node 5xx rate > 1% for 5 min
- Provider API error rate > 50% for 1 min

## Phoenix cluster from V1

We already have `DNSCluster` wired in `lib/gbrain/application.ex`. Activate it:

- Run multiple Fly machines for the control plane (`fly scale count 2`).
- Set `DNS_CLUSTER_QUERY` env var to Fly's internal DNS (e.g., `gbrain-staging.internal`).

Phoenix.Channel and Phoenix.PubSub work cluster-wide automatically. WSS connections terminate on a single node; sending a `push` from any other node finds the connection via PubSub fan-out.

## Multi-cloud for tenants is a cost strategy, not a resilience strategy

The architecture deliberately treats compute providers as commodity. Cheap VMs vary across providers and we have YC credits across multiple clouds we'd like to spread across. Multi-cloud lets us shop for cheapest available compute per tenant.

The only provider-specific code is `MachineAdapter.<Provider>` — one bounded module per provider. Everything else is provider-neutral:

| Layer | Provider-specific? |
|---|---|
| `MachineAdapter` behaviour | no |
| `Adapters.<Provider>` | yes — bounded, ~300 LOC each |
| `gbrain-agent` (Go) | no — works on any Linux |
| Control plane WSS + Phoenix.Channels | no |
| Upgrade / DR mechanism | no |
| Operator surface | no |

Don't reach for provider-specific APIs from outside the adapter — it'll close this door. **BYOC** (customer's hardware) falls out at the runtime layer for free; only an onboarding flow needs productization.

**Tenant migration uses the DR pipeline** — snapshot on provider A, provision on provider B, restore, swap, destroy old. Not a separate feature.

### Egress is not material at our scale

At ~1GB/mo per tenant of mothership-side traffic (emails, file proxy, channel pushes, agent binary downloads), at $0.02/GB on Fly:

| Tenants | Mothership egress/mo | Cost |
|---|---|---|
| 100 | 100GB | $2 |
| 1,000 | 1TB | $20 |
| 10,000 | 10TB | $200 |

Tenant-side outbound is also small (cloud bandwidth is direction-asymmetric — most tenant traffic is *inbound*, free). Tenant outbound is dominated by content pushes to mothership (~1-2GB/mo), so per-tenant per-provider egress is $0-0.18/mo.

**Compute cost dominates egress by ~100×.** The multi-provider strategy pays off via VM cost differentials, not bandwidth.

What to monitor anyway: mothership outbound bytes/sec (Phoenix telemetry); per-tenant `bytes_out_24h` from heartbeat to catch pathological tenants.

### Latency: where multi-cloud bumps into UX

For LLM-heavy chat workloads, **tenant placement matters** because Anthropic's API is in AWS us-east-1. Tenant in Virginia (any provider): ~30-50ms to Anthropic. Tenant in Germany: ~110ms. Multiply by N API calls per chat session.

For automated work (cron crawls, async ops), latency is invisible.

**Default V1 placement: US East/Central**, near both mothership (Fly ORD, ~25ms) and Anthropic. **Hetzner Ashburn (Virginia) at ~$25/mo + 1TB bandwidth** is the cost leader for US workloads. Hetzner EU (Falkenstein/Helsinki) has 20TB but adds ~110ms to Anthropic.

### Realistic per-VM costs (8GB / 1-2 vCPU, 2026)

| Provider | Always-on | Bandwidth allowance | Notes |
|---|---|---|---|
| Hetzner CPX31 (US) | ~$25/mo | 1TB | cheapest in US after Apr 2026 |
| Hetzner CPX31 (EU) | ~$18/mo | 20TB | cheapest overall, EU-located |
| Fly performance-2x | $85/mo | none free | $10-25/mo with auto-stop on idle workloads |
| AWS Lightsail 8GB | $40/mo | bundled | mid-cost, US/EU/AP availability |
| GCP e2-standard-2 | $48/mo | bundled | mid-cost, global |

## Mothership SPOF: accepted

Mothership lives on Fly, single-region, single-cloud. **When Fly has a regional outage, the entire customer-facing system is down** — paying customers see "your brain is unreachable" for the duration. Tenant containers keep running and writing to their volumes; the management plane is what's gone.

This is a deliberate cost trade. Multi-region mothership is real engineering and we've decided the V1-through-Year-1 cost outweighs the outage exposure.

### Mitigations within single-mothership

- **Off-Fly Postgres backup** so we can rebuild mothership in a different region/cloud if Fly is unrecoverable.
- **Disaster runbook** at `docs/runbooks/mothership-restore.md` — exact steps to bring mothership up in fresh region/cloud from backups. Targets <60-min recovery.
- **Quarterly disaster drill** in staging. A runbook nobody's exercised is fiction.
- **External status page** (statuspage.io or similar, hosted off Fly) so customer communication isn't dependent on the down system.
- **Async job tolerance**: Oban jobs retry, missed snapshots catch up, missed health checks resume.

## Failure modes

| Failure | Likelihood | Detection | Recovery |
|---|---|---|---|
| Mothership crash/deploy | high | obvious | jittered exponential backoff on agent reconnect (5s base, max 5min, ±jitter); mothership-side accept rate limit |
| Network drop (brief) | high | TCP/heartbeat | reconnect with backoff |
| Network partition | low | per-tenant disconnect | reconnect when healed |
| Agent crash | medium per tenant | missing heartbeat | systemd restart; rebuild VM if loops |
| Container crash | medium per tenant | docker inspect | `--restart=unless-stopped`; rebuild if loops |
| Provider API failure | low | adapter errors | backoff + circuit breaker |
| VM terminated | low | API check | re-provision + restic restore |
| Region outage | low | mass disconnect | manual region failover (when second-region adapter exists) |
| Cascading retry storm | low if mitigated | accept queue overflow | jittered backoff + accept rate limit |
| Token compromise | low | audit log | rotate JTI; agent reconnect fails until re-provisioned |
| Operator error | constant | manual / audit | confirmation prompts, soft-delete with 24h grace |
| Mothership fully down | rare-but-real | no heartbeats anywhere | disaster runbook; off-Fly PG restore |

## Break-glass: routine vs. catastrophic

Two layers of operator access into tenant VMs:

1. **Provider rescue** (primary, used 95%+ of the time). Every cloud has one — `flyctl ssh console`, AWS SSM Session Manager, GCP serial console + IAP, Hetzner rescue mode, DO recovery console. Uses provider auth (independent of mothership).
2. **Per-tenant SSH key in DB** (Cloak-encrypted). Used by mothership for routine ops. Bounded blast radius (one tenant per leak). Requires mothership to be alive.

**Deliberately no fleet-wide break-glass key.** A single private key authorizing root SSH on every VM is a leak we'd never recover from. Provider rescue covers the "mothership gone, fix a VM" case using auth we don't manage.

### Defense against "we shipped a bad agent everywhere"

- Agent versions pinned in cloud-init (never `:latest`). Bumping is a code change, gated by canary rollout (5 tenants → 30 min observation → continue).
- Existing tenants don't auto-upgrade — destroy + recreate is the only path. So a bad new agent affects only newly-provisioned VMs.
- Stop-the-bleeding lever: revert the cloud-init template, halt new provisions.

## Milestones

### Phase 1: first paying tenant

1. **Tenant runtime image** built and pushed to a registry. Document the rebuild flow.
2. **First `MachineAdapter` implementation** — create_volume, create_machine, get_status, destroy_*, start/stop/restart. Idempotent.
3. **Wire config:** `:gbrain, :machine_adapter` per env (Docker dev / Stub test / chosen-provider prod).
4. **`gbrain-agent` Go binary** with V1 capabilities: phone home, RPC, presence, install Docker, pull image, run container, exec, restic snapshot/restore.
5. **Control plane WSS surfaces** — `tenants.socket_token_jti` column, `Tenants.mint_socket_token/1`, `TenantSocket` + `HealthChannel` + `ControlChannel`. Phoenix.Token verification on connect, indexed JTI lookup, **mothership-side connect rate limit** so a reconnect storm doesn't exhaust the DB pool.
6. **Self-host the agent binary** at `/agent/<version>/linux-amd64` from `priv/static/`.
7. **Backup + restore pipeline.** Daily snapshot, weekly prune, weekly automated restore drill in staging. Drill failure pages someone, every time, no exceptions.
8. **Observability baseline** — prom_ex + Loki + Grafana. Per-tenant dashboards including node-level metrics. Minimum alerts above.
9. **Phoenix cluster** — 2 control-plane nodes, libcluster via DNSCluster.
10. **End-to-end smoke test on staging** — tenant provisions, agent connects, presence shows, health passes, backup snapshot succeeds, restore drill succeeds.

### Phase 2: ready for first 100 tenants + cost optimization

11. **Auto-stop tuning** if V1 provider supports it (Fly does; Hetzner doesn't need it).
12. **Recovery loop polish** — degraded → restart with backoff. Crash-loop detection. Failed-after-N → alert.
13. **Adapter retry + circuit breaker** for transient provider API errors.
14. **Second-provider adapter** — pulled forward from Phase 4 because it's a cost-optimization driver. Once V1 provider is working, adding the cheapest alternative lets us start spreading provisions for cost.
15. **Tenant-routing policy** — hardcoded for V1; cost-aware in V2.
16. **Disaster runbook** at `docs/runbooks/mothership-restore.md`. Off-Fly PG backup. Quarterly drill.

### Phase 3: ready for 1k+ tenants

17. **PTY support.** `PtySocket` + binary frames. Admin LiveView terminal (xterm.js).
18. **Reconciliation sweepers** — orphaned-volume, stuck-in-`:provisioning`, version-drift.
19. **Audit log table** for every adapter call + every PTY session.

### Phase 4: as needed

20. **Additional provider adapters** as cost or capacity needs evolve.
21. **BYOC onboarding flow** when there's a customer who needs it.
22. **Multi-region mothership** when uptime SLA becomes a customer requirement.
23. **Documentation** of agent + adapter in `docs/tenants/`.

## Open decisions

- [ ] V1 provider choice (likely Hetzner Ashburn at ~$25/mo for 8GB — cheapest US compute with low mothership + Anthropic latency).
- [ ] S3-compatible backup target (R2 leading because of zero egress; B2 / Tigris / AWS S3 also fine).
- [ ] Default tenant volume size (1GB starting point; carry on `Harness` plan tier).
- [ ] Auto-stop policy: only relevant if V1 provider is Fly. For Hetzner-style hourly-billing, always-on is fine.
- [ ] Tenant-routing policy when multiple adapters exist (Phase 2).
- [ ] When does backup-password encryption split from app-data Cloak key (defense in depth)? Currently shares; flagged as known risk.
- [ ] Cloak master key recovery vault — confirm 1Password vault setup (`gbrain-secrets-recovery`) and quarterly drill cadence.
- [ ] Mothership disaster recovery target time — runbook should aim for <60-min restore in a different region/cloud.

## Out of scope (other plans cover these)

- Multi-region tenant routing → `docs/tenants/topology.md`.
- Tenant quota / abuse prevention → separate plan when we have abuse to prevent.
- Incremental Gmail/Calendar OAuth consent → surfaces at ability setup, not provisioning.
- Image build pipeline (CI on `docker/gbrain-runtime/` changes) → its own small PR. **Must exist before Phase 1.**
- BYOC onboarding flow detail → Phase 4.
