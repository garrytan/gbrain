# Plan: Tenant compute provisioning

**Status:** designed 2026-04-24. Architecture settled. Ready for V1 implementation against any cloud that gives us a Linux VM.

## Goal

Provision a "brain" for a paying team:

1. Provision a Linux VM somewhere (8GB / 1–2 vCPU).
2. Cloud-init installs Docker, restic, and our `gbrain-agent` binary; starts the agent as a systemd service.
3. Agent dials home to the control plane via WSS.
4. Mothership orchestrates: pull the runtime image, start the container, wait for healthy, mark ready.

Target scale: 1k tenants soon, 10k if things go well. Zero per-tenant manual ops.

## Trust model: tenants are NOT trusted

The runtime container runs `openclaw agent`, which executes LLM-directed code. Prompt injection from web crawls or uploaded docs can subvert it. **Every tenant runs on a separate VM with hardware-enforced isolation.** Multi-tenancy on a single host is permanently off the table.

Any cloud that gives us isolated VMs satisfies this — Firecracker microVMs, hypervisor-isolated EC2/GCE/Hetzner, etc. We trust the provider's tenant isolation; we don't add another layer beyond that.

## The agent (`gbrain-agent`)

A small Go binary that lives on every tenant VM. It's the only piece of software the mothership ever talks to on a tenant host.

### What it does

- Maintains a phone-home WSS connection to the control plane (auth: `Phoenix.Token` signed at provision).
- Receives RPCs and runs them locally:
  - `install_docker`, `pull_image`, `run_container`, `start/stop_container`
  - `exec_command` (one-shot, three-pipe stdin/stdout/stderr separated)
  - `snapshot` / `restore` (via restic)
  - `terminal_session` (PTY over a separate WSS, see [Connection model](#the-connection-model))
- Pushes presence + status metadata every 15s. Status payload includes:
  - **Application:** `gbrain_version`, `openclaw_version`, last `gbrain doctor` status + timestamp, container restart count.
  - **Node-level:** disk used %, memory used %, 1-min load average, network interface error count. ~20 lines of Go via `gopsutil`. Without these, "tenant is slow" reports are undebuggable until we SSH in.
- Manages exactly one app container (one customer per VPS, no bin-packing, no scheduling).

### Implementation: small custom Go + battle-tested libraries

~1000 lines of our Go code, gluing together:

| Library | Role |
|---|---|
| `nhooyr.io/websocket` | WebSocket framing, ping/pong, close handshakes |
| `cenkalti/backoff/v5` | Exponential backoff + jitter for reconnect |
| `creack/pty` | PTY allocation for interactive shell sessions |
| `coreos/go-systemd` | Journal logging + service detection |
| `aws-sdk-go-v2/feature/s3/manager` | S3-compatible client (used for restic env, not direct uploads) |
| `shirou/gopsutil/v3` | Disk / memory / load / network-interface stats for heartbeat metadata |
| `log/slog`, `os/exec`, `os/signal` (stdlib) | Boring, well-tested fundamentals |

Plus a thin (~200 lines) layer that speaks the Phoenix.Channel wire protocol on top of the WebSocket library. Phoenix's protocol is small enough that owning it is cheaper than depending on a low-activity third-party Go client.

The agent is a focused phone-home daemon. It is NOT an attempt to rebuild kubelet, Salt, or Ansible.

## The connection model: phone-home WSS

The agent always dials out. The control plane never dials in. Same pattern as GitHub Actions runners, AWS SSM agent, Cloudflare Tunnel — well-trodden, NAT-friendly, no inbound port on tenants ever, works on any provider including future BYOC tenants on customer hardware.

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

**Why one connection for control + health:** identical lifecycle (both open at boot, both die when tenant destroyed), trivial combined volume (~6 bytes/sec health + occasional sub-KB RPC). Phoenix.Channel topics route to separate per-topic processes — no multiplexing code we write.

**Why a separate WSS per PTY session:** session-scoped lifecycle, can have high burst volume, failure isolation. Operator opens shell → control plane signals on control channel → agent dials a fresh WSS to `/socket/pty/<session_id>` → bytes flow until the shell exits.

**Three RPC styles, same execution code on the agent:**

| Style | I/O | When |
|---|---|---|
| One-shot RPC | three pipes (stdin/stdout/stderr separated), buffered | every health check, every gbrain command — most traffic |
| Streaming RPC | three pipes, output chunks streamed | long-running commands with progress |
| PTY | TTY pair, merged stdout+stderr, bidirectional | interactive shell, full-TTY tools |

**Why no SSH for routine ops:** SSH solves auth + encryption + NAT — we already have all three via authenticated WSS over TLS. PTY-over-WSS is what's left when you strip those out.

**Why no `DOCKER_HOST` or remote Docker access:** the agent runs locally on the host and talks to its local Docker daemon (Unix socket). Docker daemon never has network exposure.

## Auth: purpose-built `socket_token`

A `Phoenix.Token` signed by the control plane's `secret_key_base`, JTI-revocable via a `tenants.socket_token_jti` column. Distinct from the existing `mcp_token` (which authorizes Google-token-minting HTTP calls). Different scopes, rotated independently. Baked into the agent's config file at provision time.

## Bootstrap minimalism: connect first, configure second

**Cloud-init does only what's needed to get the agent connected.** Most everything else is mothership-driven via RPC after the agent connects.

The exception: things that are stable infra and rarely change (Docker daemon install, restic install) are baked into cloud-init for boot-speed reasons. Anything version-specific or operationally driven (image pulls, container runs, config changes) stays as RPC.

### V1 cloud-init

Every external operation (apt, curl) wraps in a retry helper — Debian's mirrors aren't 100% and curl against any URL can fail transiently. A 503 during cloud-init shouldn't kill a provision attempt; it should retry and probably succeed.

Docker version is **explicitly pinned**, not "whatever apt gives us." Bumping is a code change to this template, not a passive drift. Same goes for restic and the agent binary URL — every version on the host is intentional.

The agent binary is **served from our Phoenix app's `priv/static/agent/<version>/`**, not GitHub Releases. Removes a critical-path external dependency from every provision. CDN it later when traffic justifies; for V1 the Phoenix app's static-asset serving is fine.

```bash
#!/bin/bash
set -e

# Versions — bumping these is a code change to this template.
DOCKER_VERSION="24.0.7-0ubuntu2~22.04.1"   # pin; Debian/Ubuntu package format
RESTIC_VERSION="0.18.0"                     # download directly to skip distro lag
AGENT_VERSION="v1.0.0"

retry() {
  local n=0 max=5 delay=10
  until "$@"; do
    n=$((n+1))
    [ $n -ge $max ] && { echo "Failed after $max attempts: $*" >&2; exit 1; }
    sleep $((delay * n))   # 10s, 20s, 30s, 40s — linear backoff is plenty
  done
}

# 1. Install Docker — pinned version
retry apt-get update
retry apt-get install -y \
  docker.io=${DOCKER_VERSION} \
  curl ca-certificates bzip2
systemctl enable --now docker

# 2. Install restic — direct download to control the version
retry curl -fsSL "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_amd64.bz2" \
     -o /tmp/restic.bz2
bzcat /tmp/restic.bz2 > /usr/local/bin/restic
chmod +x /usr/local/bin/restic

# 3. Install gbrain-agent (served from our Phoenix app's priv/static/)
retry curl -fsSL "https://gbrain.com/agent/${AGENT_VERSION}/linux-amd64" \
     -o /usr/local/bin/gbrain-agent
chmod +x /usr/local/bin/gbrain-agent

# 4. Per-tenant ops SSH key for routine debug access via mothership
mkdir -p /root/.ssh && chmod 700 /root/.ssh
cat >> /root/.ssh/authorized_keys <<EOF
__OPS_PUBKEY__
EOF
chmod 600 /root/.ssh/authorized_keys

# 5. Agent config (template injects the token + URL)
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

# 7. Start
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
| Health | Agent | Push heartbeat every 15s with status metadata; mothership flips `:degraded` if missing >30s |
| Routine ops (config, restart, package upgrade) | Agent + RPC | In-place via `exec_command` or PTY; fast, reversible |
| Major upgrade (new image, kernel, agent) | MachineAdapter | Snapshot via restic → provision new VM with new image → restore → swap → destroy old |
| DR (node lost) | MachineAdapter | Same destroy/restore flow; volume comes back from latest snapshot |
| Backup | Agent | Daily restic snapshot to S3-compatible storage; weekly prune for retention |
| Teardown | MachineAdapter | Provider API: destroy VM + volume after grace window; final snapshot retained |

### Two upgrade modes, used appropriately

| Change | Mechanism | Why |
|---|---|---|
| Config tweak (env var, agent setting) | RPC | Cheap, instant, reversible |
| Restart a process | RPC | Same |
| Security patch (`apt upgrade -y`) | RPC | Linux package manager handles it well |
| Rotate a secret | RPC pushes new value, agent restarts itself | Keep tenant up |
| Swap runtime image to new version | **Destroy + recreate** | Image swap touches /data layout, plugin set, openclaw skills — too many moving parts to do safely in-place |
| Upgrade the agent itself | **Destroy + recreate** | Don't trust an agent to atomically upgrade itself |
| Major OS / kernel upgrade | **Destroy + recreate** | Same |
| Disaster recovery (node died) | **Destroy + recreate** | Forced; this IS the DR mechanism |

Destroy-and-recreate isn't religion — it's the only recovery path when a node is gone. We have to nail it for DR regardless of whether we use it for upgrades.

## Backup and DR (V1 critical, not deferred)

The backup pipeline IS the DR mechanism. Without it, "node died" means "tenant data gone forever." Hard gate before first paying tenant.

### Tooling: restic

Per-tenant restic repo on S3-compatible storage:
- Repo path: `s3:<endpoint>/gbrain-backups/<tenant_slug>`
- Per-tenant encryption key (`tenants.restic_password_encrypted`, Cloak-encrypted)
- Storage backend: any S3-compatible (Cloudflare R2, Backblaze B2, Tigris, AWS S3) — chosen for cheapest egress since DR requires downloading a lot of data fast
- Retention: `--keep-daily 7 --keep-weekly 4 --keep-monthly 6`

What restic gives us for free:
- True incrementals (only changed blocks uploaded after first backup)
- Cross-snapshot dedup (rewriting a file stores only the diff)
- AES-256 encryption per repo
- Retention policy as one command

### Backup flow

```
On schedule (daily, jittered per-tenant):
  1. mothership RPC: "snapshot"
  2. agent: docker exec brain gbrain quiesce
  3. agent: restic backup /var/lib/docker/volumes/brain-data/_data
  4. agent: report success + snapshot_id + size + duration
  5. mothership: stamp last_backup_at, last_backup_size on tenant row
On schedule (weekly):
  6. agent: restic forget --keep-* --prune
```

### Restore flow (DR)

```
Detection: agent stops phoning home > N minutes
Status sweeper confirms: provider API says VM doesn't exist
Tenant transitions :running → :compute_lost

DR job:
  1. Look up latest snapshot for tenant (restic snapshots query)
  2. Pick destination (same region if healthy, else fall over)
  3. adapter.create_machine(slug, restore_from_snapshot: <snapshot_id>)
     - Cloud-init runs the standard install
     - Plus: restic restore <snapshot_id> --target /var/lib/docker/volumes/brain-data/_data
       (BEFORE the agent starts the container)
  4. Agent dials home from new IP
  5. Update tenant row: new machine_id, new volume_id, new host
  6. Setup RPCs proceed as normal; tenant comes back online
```

Tenant downtime: 5-30 min for the restore window. Data loss: at most one snapshot interval (~24h with daily snapshots).

### Tested restore is the gate

**Untested backups are imaginary backups.** A weekly automated test in staging:
1. Pick a random staging tenant
2. Snapshot it
3. Provision a new VM with `restore_from_snapshot`
4. Verify `gbrain doctor` passes on the restored tenant
5. Destroy the temporary tenant

If that test ever fails twice in a row, page someone. If it stops running, alert.

### The Cloak-key-as-backup-decryption-key failure mode

Per-tenant restic passwords are stored Cloak-encrypted in the DB. Cloak's master key lives in the `CREDENTIALS_KEY` Fly secret. **If we lose the Cloak key (or it gets compromised), every tenant's backup is undecryptable (or decryptable by an attacker).** The mothership and the backup store share a single point of failure.

Mitigations to put in place from V1:

- **The Cloak master key has its own backup**, stored in 1Password under a separate vault (`gbrain-secrets-recovery`), distinct from anything else. Two operators have access. Restoration procedure is documented.
- **The recovery vault is exercised quarterly** — pick a random staging environment, simulate "we lost the Cloak key," recover it from 1Password, verify backups still decrypt. Same logic as the restore drill: untested recovery is imaginary recovery.
- **Document the failure mode prominently** — in `docs/runbooks/credentials-recovery.md` — so the recovery procedure exists when it's needed.

A real defense-in-depth would be **encrypting backup passwords with a different key than app data** (separate Fly secret, separate rotation cadence), so a leak of one doesn't compromise the other. Worth doing eventually; not blocking V1.

## Observability (V1, not deferred)

Without this you'll be blind at 50 tenants and dead at 500.

| What | How | Cost |
|---|---|---|
| Metrics | `prom_ex` Hex package, scraped by Grafana Cloud Prometheus (free tier covers V1) | $0 → ~$50/mo at scale |
| Logs | Agent reads `docker logs` periodically, ships JSON to Grafana Cloud Loki (free tier) | $0 → tiered |
| Per-tenant dashboards | Grafana, dashboards-as-code | $0 |
| Alerts | Slack webhook for V1; PagerDuty when paying customers exist | $0 → ~$20/user/mo |

### V1 alerts (minimum)

- Tenant `:degraded` for > 5 min
- Backup failed twice in a row for any tenant
- Restore drill failed
- Phoenix node 5xx rate > 1% for 5 min
- Provider API error rate > 50% for 1 min (circuit-breaker tripped)

## Phoenix cluster from V1

We already have `DNSCluster` wired in `lib/gstack/application.ex`. Activate it:

- Run multiple Fly machines for the control plane (`fly scale count 2`).
- Set `DNS_CLUSTER_QUERY` env var to Fly's internal DNS (e.g., `gbrain-staging.internal`).
- Verify nodes discover each other (`Node.list/0` from any node shows the other).

Phoenix.Channel and Phoenix.PubSub work cluster-wide automatically. WSS connections terminate on a single node; sending a `push` from any other node finds the connection via PubSub fan-out. For 10k tenants with low message rate this is fine; if PTY streams generate millions of messages, revisit with connection affinity.

## Break-glass: losing the fleet

Three layers of recovery, used in order:

1. **Provider rescue mechanisms** (primary, used 95%+ of the time). Every cloud has one — `flyctl ssh console`, AWS SSM Session Manager, GCP serial console + IAP, Hetzner rescue mode, DO recovery console, Linode Lish. All use provider auth (independent of mothership), no pre-baked credential needed.
2. **Per-tenant SSH key in DB** (Cloak-encrypted, mothership-decrypted). Used by mothership for routine ops. Bounded blast radius (one tenant per leak). Requires mothership to be alive.
3. **Runbook** at `docs/runbooks/break-glass.md`, versioned in this repo so it's findable when mothership is dead.

**Deliberately no fleet-wide break-glass key.** A single private key authorizing root SSH on every VM is a leak we'd never recover from. Provider rescue covers the "mothership gone, fix a VM" case using auth we don't manage.

### Defense against "we shipped a bad agent everywhere"

- **Agent versions are pinned** in cloud-init (never `:latest`). Bumping the version is a code change, gated by canary rollout (5 tenants → 30 min observation → continue).
- **Existing tenants don't auto-upgrade their agent** — destroy + recreate is the only upgrade path. So a bad new agent affects only newly-provisioned VMs, not the running fleet.
- **Stop-the-bleeding lever:** revert the cloud-init template change, halt new provisions. Manually fix the small number of newly-provisioned-on-bad-version tenants.

## Failure modes and how we handle them

| Failure | Likelihood | Detection | Recovery |
|---|---|---|---|
| Mothership crash/deploy | high | obvious | jittered exponential backoff on agent reconnect (5s base, max 5min, ±jitter) |
| Network drop (brief) | high | TCP/heartbeat | reconnect with backoff |
| Network partition | low | per-tenant disconnect | reconnect when healed |
| Agent crash | medium per tenant | missing heartbeat | systemd restart; rebuild VM if loops |
| Container crash | medium per tenant | docker inspect | `--restart=unless-stopped`; rebuild if loops |
| Provider API failure | low | adapter errors | backoff + circuit breaker |
| VM terminated | low | API check | re-provision + restic restore from latest snapshot |
| Region outage | low | mass disconnect | manual region failover (when second-region adapter exists) |
| Cascading retry storm | low if mitigated | accept queue overflow | jittered backoff + mothership-side connect rate limit |
| Token compromise | low | audit log | rotate JTI on tenants row; agent reconnect fails until re-provisioned |
| Operator error | constant | manual / audit | confirmation prompts, soft-delete with 24h grace |

## Multi-cloud for tenants is a cost strategy, not a resilience strategy

The architecture deliberately treats compute providers as commodity. The reason is **cost**: cheap VMs vary widely across providers (Hetzner $11/mo for 8GB, AWS Lightsail $40/mo, Fly $73/mo always-on), and we have YC credits across multiple clouds we'd like to spread provisioning across. Multi-cloud lets us shop for cheapest available compute per tenant and migrate as cost dynamics change.

**Mothership stays single-region on Fly.** Multi-region mothership is a Year-2 project, not V1. Single-mothership-on-Fly is an explicit, documented trade-off (see [Mothership SPOF](#mothership-spof-accepted) below).

The only provider-specific code is `MachineAdapter.<Provider>` — one bounded module per provider that knows its "create VM" API. Everything else is provider-neutral:

| Layer | Provider-specific? |
|---|---|
| `MachineAdapter` behaviour | no — generic contract |
| `Adapters.<Provider>` (HTTP client for "create VM" API) | yes — bounded, ~300 LOC each |
| `gbrain-agent` (Go binary, runs on the host) | no — works on any Linux |
| Control plane WSS + Phoenix.Channels | no — talks to agents, not provider APIs |
| Upgrade / DR mechanism (destroy + recreate + restic restore) | no — same on any provider |
| Operator surface (LiveView, terminal sessions, presence) | no — sees agents |

This is intentional. Don't reach for provider-specific APIs from outside the adapter — it'll close this door. **"Bring your own compute" (BYOC)** falls out of this for free at the runtime layer; only an onboarding flow needs to be added to productize it.

### Tenant migration uses the DR pipeline

A side benefit: because we have to nail destroy-and-recreate-with-restored-volume for DR, we can use the same flow to **migrate tenants between providers** (snapshot on provider A, provision on provider B, restore, swap, destroy old). Tenant migration isn't a separate feature; it's "DR done on purpose."

### Egress is not material at our scale

Bandwidth costs were a worry on first analysis. At ~1GB/mo per tenant of mothership-side traffic (emails, file proxy, channel pushes), the math comes out trivial:

| Tenants | Mothership egress | Cost (Fly, $0.02/GB after 100GB free) |
|---|---|---|
| 100 | 100GB | $0 |
| 1,000 | 1TB | $18/mo |
| 10,000 | 10TB | $198/mo |

Tenant-side egress (web crawls, Anthropic API requests) is ALSO small at this profile because cloud bandwidth is direction-asymmetric — most tenant traffic is *inbound* (download responses), which is free. Tenant outbound is dominated by content pushes to mothership (~1-2GB/mo), so per-provider egress is ~$0-0.18/mo per tenant on AWS, $0 on Hetzner.

**Compute cost dominates egress cost by ~100×.** The multi-provider strategy pays off via VM cost differentials, not bandwidth.

What to monitor anyway:
- Mothership outbound bytes/sec (Phoenix telemetry already exposes this); alert if approaching free tier.
- Per-tenant `bytes_in_24h` / `bytes_out_24h` in heartbeat metadata — catches the pathological-tenant case (runaway crawl, malicious egress loop) before the bill arrives.

### Latency: the one thing multi-cloud bumps into

For LLM-heavy chat workloads, **tenant placement matters** because Anthropic's API is in AWS us-east-1. Tenant in Virginia (any provider): ~30-50ms to Anthropic. Tenant in Germany: ~110ms. Multiply by N API calls per chat session.

For automated work (cron crawls, async ops), latency is invisible — 100ms doesn't matter when you're running a 30-second `apt install`.

**Default V1 placement: US East/Central**, near both mothership (Fly ORD) and Anthropic (AWS us-east-1). For US-based use cases, **Hetzner Virginia at $11/mo is the cost leader** (cheap compute, ~25ms to mothership, ~30-40ms to Anthropic).

## Mothership SPOF: accepted

The mothership lives on Fly, single-region, single-cloud. **When Fly has a regional outage, the entire customer-facing system is down** — paying customers see "your brain is unreachable" for the duration. Tenant containers keep running and writing to their volumes; the management plane is what's gone.

This is a deliberate cost trade. Multi-region mothership is real engineering (multi-region BEAM clustering, PG read replicas with promotion logic, DNS failover) and we've decided the V1-through-Year-1 cost outweighs the outage exposure.

### What we mitigate within single-mothership

- **Off-Fly Postgres backup** (separate from Fly Managed PG snapshots) so we can rebuild mothership in a different region/cloud if Fly is unrecoverable.
- **Disaster runbook** at `docs/runbooks/mothership-restore.md`: exact steps to bring mothership up in a fresh Fly region (or fresh cloud) from backups. Targets <60-min recovery.
- **Quarterly disaster drill**: a real exercise of the runbook in staging. Same logic as the restore drill — a runbook nobody's exercised is fiction.
- **External status page** (statuspage.io or similar, hosted off Fly) so customer communication isn't dependent on the down mothership.
- **Async job tolerance**: Oban jobs retry, missed snapshots catch up, missed health checks resume. The system tolerates outages without permanent damage as long as we recover.

## Milestones

### Phase 1: first paying tenant (the gating set)

1. **Build + push tenant runtime image** to a registry. One-time bootstrap; document the rebuild flow.
2. **First `MachineAdapter` implementation** for the chosen V1 provider — create_volume, create_machine, get_status, destroy_*, start/stop/restart. `Req`-based, dependency-injected for tests, idempotent.
3. **`gbrain-agent` Go binary** with V1 capabilities: phone home, RPC routing, presence, install Docker (idempotent), pull image, run container, exec via local pipes, restic snapshot/restore.
4. **Control plane WSS surfaces:** `tenants.socket_token_jti` column, `Tenants.mint_socket_token/1`, `TenantSocket` + `HealthChannel` + `ControlChannel`. Phoenix.Token verification on connect, with the JTI-lookup query indexed on `socket_token_jti`. **Mothership-side connect rate limit** (e.g., 100 connects/sec accepted, rest queued) so a reconnect storm after restart doesn't exhaust the DB connection pool.
5. **Self-host the agent binary** at `/agent/<version>/linux-amd64` from `priv/static/`. Phoenix's static-asset serving handles it; no external dependency on GitHub Releases at provision time.
6. **Backup + restore pipeline**, both ends. Daily snapshot via Oban, weekly prune, weekly automated restore drill in staging that actually rebuilds a tenant from snapshot. Drill failure pages someone, every time, no exceptions — untested backups are imaginary backups.
7. **Observability baseline**: prom_ex + Loki + Grafana Cloud free tier. Per-tenant dashboards including node-level metrics from heartbeat (disk %, memory %, load, network errors). The minimum alerts listed above.
8. **Phoenix cluster.** 2 control-plane nodes, libcluster discovery via DNSCluster.
9. **End-to-end smoke test on staging**: tenant provisions, agent connects, control plane sees presence, health passes, backup snapshot succeeds, restore drill succeeds.

After Phase 1: paying customers can sign up and get a working brain that won't lose their data.

### Phase 2: ready for first 100 tenants + cost optimization

9. **Auto-stop tuning**: measure cold-start latency, decide policy.
10. **Recovery loop polish**: degraded → restart with backoff. Crash-loop detection. Failed-after-N → alert.
11. **Adapter retry + circuit breaker** for transient provider API errors.
12. **Second-provider adapter** — pulled forward from Phase 4 because it's a cost-optimization driver, not a failure-mode driver. Once we have the V1 provider working, adding the cheapest alternative (likely Hetzner) lets us start spreading provisions for cost.
13. **Tenant-routing policy** — when a new tenant comes in, the control plane picks a provider. V1: hardcoded. V2: simple cost-aware (cheapest provider with capacity). Future: factor in tenant region, expected egress, etc.
14. **Disaster runbook** at `docs/runbooks/mothership-restore.md`. Off-Fly Postgres backup. Quarterly drill.

### Phase 3: ready for 1k+ tenants

15. **PTY support.** `PtySocket` + binary frames. Agent allocates PTY pair, spawns shell, pipes bytes. Admin LiveView terminal (xterm.js).
16. **Reconciliation sweepers**: orphaned-volume sweep, stuck-in-`:provisioning` sweep, version-drift sweep.
17. **Audit log table** for every adapter call + every PTY session.

### Phase 4: as needed

18. **Additional provider adapters** as cost or capacity needs evolve.
19. **BYOC onboarding flow** when there's a customer who needs it.
20. **Multi-region mothership** when uptime SLA becomes a customer requirement.
21. **Cross-region tenant failover orchestration**.
22. **Documentation** of agent + adapter in `docs/tenants/`.

## Open decisions

- [ ] V1 provider choice (likely Hetzner Virginia at $11/mo for 8GB — cheapest US compute with low mothership + Anthropic latency).
- [ ] S3-compatible backup target (R2 leading because of zero egress; Backblaze B2 and Tigris are also reasonable).
- [ ] Default tenant volume size (1GB starting point; carry it on the `Brain` plan tier).
- [ ] Auto-stop policy: only relevant if V1 provider is Fly. For Hetzner-style hourly-billing providers, always-on is fine.
- [ ] Tenant-routing policy when multiple adapters exist (Phase 2): cheapest first? round-robin within budget? Hardcoded for V1.
- [ ] When does backup-password encryption split from app-data Cloak key (defense in depth)? Currently shares; flagged as known risk.
- [ ] Cloak master key recovery vault — confirm 1Password vault setup (`gbrain-secrets-recovery`) and quarterly drill cadence.
- [ ] Mothership disaster recovery target time — runbook should aim for <60-min restore in a different region/cloud. Confirmed in quarterly drill.

## Out of scope (other plans cover these)

- Multi-region tenant routing → `docs/tenants/topology.md`.
- Tenant quota / abuse prevention → separate plan when we have abuse to prevent.
- Incremental Gmail/Calendar OAuth consent → surfaces at ability setup, not provisioning.
- Image build pipeline (CI on `docker/gbrain-runtime/` changes) → its own small PR.
- BYOC onboarding flow detail → Phase 4; capability is preserved by current architecture but the productized flow is its own work.
