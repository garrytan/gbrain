# Implementation: sprites.dev with mothership as event router

**One of three implementations of [../tenant-runtime.md](../tenant-runtime.md).** See [README.md](README.md) for the side-by-side comparison.

**Status:** designed 2026-04-25.

**Optimizes for:** lowest steady-state cost on genuinely-idle workloads. Tenant compute pays nothing while sleeping; only awake when actually doing work.
**Costs:** locked to sprites.dev (a young vendor). Mothership has to be the scheduler — every wake-up is a mothership-initiated HTTP request. Cold-start latency on infrequently-used tenants.

## What sprites.dev gives us

From [sprites.dev](https://sprites.dev) and [docs.sprites.dev](https://docs.sprites.dev):

- **Hardware-isolated execution environments via Firecracker microVMs.** Up to 8 vCPUs and 16GB RAM per sprite.
- **Persistent ext4 filesystem** (starts at 100GB, auto-scales). State survives sleep cycles.
- **Per-sprite HTTP URL** (`https://<name>.sprites.app`) that auto-routes to port 8080 inside the sprite. **Hitting this URL wakes the sprite.**
- **Wake-up time:** 100-500ms warm, 1-2 seconds cold-start.
- **Sleep is automatic** when sprite is idle — no compute charges while asleep.
- **Pricing:** $0.07/CPU-hour, $0.04375/GB-RAM-hour, ~$0.00027/GB-storage-hour. **Granular per-second billing.**
- **APIs:** REST, JS, Go clients. Operations: create, exec, checkpoint, restore, configure network policies.
- **No built-in scheduler.** Sprites only wake on activity (HTTP request, active commands, open TCP connections).

The wake-on-HTTP-request model is what makes this implementation interesting. **Idle tenants cost essentially nothing** ($0.16/mo for 8GB of stored state, ignoring CPU/RAM that aren't running). Active tenants cost only for the time they're actually running.

## Summary

Each tenant is a sprite. The sprite's URL is the wake-up surface. **Mothership becomes the event router** — every external trigger (cron, email, voice, chat, web request, operator action) enters Phoenix, which then makes an HTTP request to the appropriate sprite's URL with an event payload.

The sprite handles the event, does its work (might take 30 seconds or 30 minutes), and goes back to sleep when finished.

## Architecture

```
                  ┌────────────────────────────────────────────┐
                  │   Phoenix mothership (Fly)                 │
                  │                                            │
                  │   External event sources                   │
                  │     ↓                                      │
                  │   Event router                             │
                  │     ├── Oban cron triggers                 │
                  │     ├── SendGrid/Postmark email webhooks   │
                  │     ├── Twilio voice/SMS webhooks          │
                  │     ├── Customer chat (Phoenix Channels)   │
                  │     ├── Operator UI actions                │
                  │     └── Public-URL request proxy           │
                  │                                            │
                  │   GBrain.Sprites client (HTTP over Req)    │
                  │     ↓ POST https://<sprite>.sprites.app/event
                  └──────────────┬─────────────────────────────┘
                                 │
            ┌────────────────────┼────────────────────┐
            ▼                    ▼                    ▼
   ┌────────────────┐   ┌────────────────┐   ┌────────────────┐
   │ Sprite A       │   │ Sprite B       │...│ Sprite N       │
   │ (tenant alpha) │   │ (tenant beta)  │   │ (tenant N)     │
   │                │   │                │   │                │
   │ persistent FS  │   │ persistent FS  │   │ persistent FS  │
   │ HTTP :8080     │   │ HTTP :8080     │   │ HTTP :8080     │
   │ → gbrain       │   │ → gbrain       │   │ → gbrain       │
   │                │   │                │   │                │
   │ ASLEEP unless  │   │ ASLEEP unless  │   │ ASLEEP unless  │
   │ recently       │   │ recently       │   │ recently       │
   │ poked          │   │ poked          │   │ poked          │
   └────────────────┘   └────────────────┘   └────────────────┘
```

Mothership is permanently awake. Sprites wake on demand and sleep when done.

## What's in the sprite

Each sprite has:

1. The `gbrain-runtime` image installed (gbrain + openclaw + their deps).
2. A small HTTP server on port 8080 that receives event payloads from mothership and dispatches them to gbrain. We could:
   - Run `gbrain serve --http 0.0.0.0:8080` if gbrain has an HTTP entry point, OR
   - Run a tiny shim (~50 lines of Python or Go) that accepts JSON event payloads and shells out to gbrain commands appropriately.
3. The persistent filesystem at `/data` holding tenant-specific state.

**There's no phone-home agent.** Sprite is purely reactive — it does work when poked. Otherwise it sleeps.

## What we build on the mothership side

Smaller than custom-agent, slightly bigger than fly-native (because the event router has to be smarter):

1. **`GBrain.Sprites`** — thin Elixir client around `Req` for sprites.dev's REST API (~300 LOC + tests). Operations: create_sprite, delete_sprite, exec, checkpoint, restore.
2. **`GBrain.Sprites.Wake`** — `wake_sprite(tenant, event_payload)` posts to `https://<sprite>.sprites.app/event` with the payload. Returns the sprite's response or `:timeout` on cold-start failure.
3. **Event router** — central place where external event sources dispatch to wake-and-deliver. Each event source (Oban cron, email webhook, Twilio webhook, chat) has a small handler that:
   - Identifies the tenant from the event
   - Constructs the event payload
   - Calls `Sprites.Wake.wake_sprite(tenant, payload)`
   - Records dispatch in audit log
4. **Backup orchestration via sprite checkpoints.** Daily Oban job per tenant calls `Sprites.checkpoint(sprite_id)`.
5. **Tenants context updates** — `Tenants.provision/1` calls `Sprites.create/2`; everything else dispatches through the event router.

**Net engineering vs. custom-agent: ~80% less.** Net vs. fly-native: comparable, slightly more (because of the event router).

## External events that wake a sprite

This is the core surface area. Mothership has to know how to handle each of these:

### 1. Scheduled cron (mothership Oban)

Every tenant has scheduled work — daily crawls, weekly summaries, etc. Mothership Oban runs the schedule:

```elixir
# Oban worker fires at 9am daily for tenant T
def perform(%{args: %{"tenant_id" => id, "task" => "daily_crawl"}}) do
  tenant = Tenants.get!(id)
  Sprites.Wake.wake_sprite(tenant, %{type: "cron", task: "daily_crawl"})
end
```

The sprite wakes (~100-500ms warm, 1-2s cold), runs the crawl (~5-15 min), saves results to `/data`, returns 200 OK to mothership, goes back to sleep.

### 2. Inbound email (SendGrid / Postmark webhook → mothership)

Email-driven abilities (e.g., "summarize this email," "extract the meeting from this thread") need the sprite to wake on inbound mail.

```
Email service → POST /webhooks/inbound-email → Phoenix
  → identify tenant from To: address (e.g., tenant-alpha@gbrain.app)
  → Sprites.Wake.wake_sprite(tenant, %{type: "email", from: ..., subject: ..., body: ...})
  → sprite processes, replies via mothership-mediated outbound email
```

The sprite handles the email; if a reply is needed, it asks mothership to send (mothership has the SMTP/SendGrid credentials, not the sprite).

### 3. Voice / SMS request (Twilio webhook → mothership)

For voice-driven abilities — "tell me what's on the SF Rules Committee agenda this Monday."

```
Twilio call → POST /webhooks/twilio-voice → Phoenix
  → identify tenant from inbound number
  → Sprites.Wake.wake_sprite(tenant, %{type: "voice", transcript: ..., from_number: ...})
  → sprite processes, returns response text
  → mothership sends via Twilio TTS
```

Latency-sensitive: humans on a phone call won't wait 2+ seconds. Cold-start sprites here are a UX problem. Mitigation: keep voice-served tenants warm by making periodic mothership pings during business hours.

### 4. Customer chat (UI → Phoenix Channel → sprite)

```
Customer types in UI → Phoenix LiveView → Sprites.Wake.wake_sprite(tenant, %{type: "chat", message: ...})
  → sprite handles, returns response
  → mothership streams response back to UI
```

Same latency consideration as voice. For an active chat session, the sprite stays warm because successive pings are within the warm-window.

### 5. Public web request (proxy through mothership)

If a tenant serves a public URL (a status page for their team's research output):

```
Customer browser → mothership URL like https://gbrain.com/team/<slug>/page/<id>
  → Phoenix proxies to https://<sprite>.sprites.app/page/<id>
  → sprite responds with the rendered page
  → mothership returns to browser
```

The sprite wakes for the request; subsequent pageloads in the same window stay warm.

### 6. Operator actions (admin UI)

Admin clicks "Run gbrain doctor on this tenant" → Phoenix → Sprites.exec → output rendered in admin UI.

### 7. Stripe webhook events

Mostly don't wake sprite. Subscription cancellation triggers tenant teardown via mothership (delete sprite via API). Subscription update might trigger a config push to the sprite, requiring a wake.

### 8. Manual replay (operator triggers a missed cron)

Same as #1, but the trigger is an admin button instead of Oban schedule.

### 9. Inbound API webhooks (third-party integrations)

E.g., a customer's calendar service notifies us of a new meeting. Phoenix receives the webhook, dispatches to the appropriate sprite.

### What does NOT wake a sprite

- Idle time passing (sprites stay asleep until poked)
- Other sprites being active
- A scheduled time arriving with no Oban trigger (sprites have no internal scheduler)

## Sleep behavior (when does a sprite go back to sleep?)

Sprites.dev determines this automatically based on activity. Per their docs, a sprite stays awake while:
- An active command is running
- A TCP connection is open
- A session (e.g., `sprite console`) is attached
- A "Service" (their term for long-running daemon) is running

When all these are quiet, the sprite goes idle. There's a transition `warm → cold` over time that affects subsequent wake latency but not data persistence.

**Practical implication:** the sprite's HTTP handler should return as soon as the event is processed. Don't keep TCP connections open longer than needed. Don't run background daemons inside the sprite that prevent it from sleeping.

### What about long-running work?

If a cron job triggers a 30-minute crawl, the sprite stays awake the whole 30 minutes (active command). Fine. The HTTP handler can either:

- **Block-and-respond:** mothership's HTTP request to the sprite waits the full 30 min. Works, but ties up a Phoenix process and risks timeouts.
- **Acknowledge-and-detach:** sprite responds 202 immediately, runs the work in the background. Sprite stays awake until the background process finishes. Sprite reports completion by POSTing back to mothership when done.

We'll use **acknowledge-and-detach** for any work expected to take more than ~10 seconds. The mothership-side wait timeout is 10 seconds; if the sprite hasn't responded, mothership records "in progress" and the sprite reports completion later.

### What about scheduled "self-wake"?

A sprite cannot wake itself in the future. If a sprite needs work to continue tomorrow at 9am, it asks mothership to schedule it via an HTTP call back:

```
sprite, before sleeping: POST https://gbrain.com/api/tenants/<slug>/schedule
  body: { task: "continue_crawl_part_2", at: "2026-04-26T09:00:00Z" }
mothership: enqueue Oban job
mothership at 9am: wake the sprite with the task payload
```

Mothership is the source of truth for scheduling.

## Trust model

Sprites are Firecracker microVMs. VM-isolation requirement satisfied natively. Same security posture as Fly Machines or any other Firecracker-backed offering.

## Auth

- **Mothership → sprites.dev API:** API token (sprites.dev secret).
- **Mothership → individual sprite URL:** the sprite's URL is unique per tenant. Public by default, can be made private with sprites.dev network policies. Recommend **private + bearer token**: configure the sprite to require an `Authorization` header on every request, mothership signs every wake-up call with a per-sprite token.
- **Sprite → mothership (callbacks):** sprite uses `mcp_token` (existing) for HTTP API calls back to mothership for scheduling, sending email, fetching tenant config, etc.

## Health checks

Different from custom-agent / fly-native because there's no agent to push heartbeat:

- **Liveness check:** mothership periodically does a tiny `GET https://<sprite>.sprites.app/healthz`. If sprite responds (100-2000ms), it's healthy. If it errors, it's degraded.
- **gbrain doctor exec:** via sprites.dev's `sprite exec` API. Same as fly-native.
- **Implicit health:** if a wake-up succeeded recently, we know it's healthy. We mostly run health checks on tenants that haven't been poked recently.

Real-time presence is replaced by **last-poked-at**. We always know when each tenant was last active (because we initiated the wake-up). Operator dashboards show "asleep, last awake 2h ago" — a different mental model than push-presence but works.

## Backup and DR

**sprites.dev provides built-in checkpoints.** From their docs: "Checkpoints preserve your entire filesystem state... all files, installed packages, databases, file permissions. Creation takes 10-30 seconds."

```elixir
# Daily snapshot per tenant
{:ok, checkpoint_id} = Sprites.checkpoint(sprite_id)

# DR: restore replaces filesystem
:ok = Sprites.restore(sprite_id, checkpoint_id)
# OR provision a new sprite from the checkpoint
{:ok, new_sprite} = Sprites.create_from_checkpoint(checkpoint_id)
```

**No restic, no per-tenant encryption keys, no Cloak required for backup.** We do still want to **export checkpoints to off-platform storage** periodically (e.g., monthly to R2 or B2) so we're not locked to sprites.dev for DR. They support exporting checkpoints; we run a monthly Oban job that archives the latest checkpoint per tenant to our own S3-compatible storage.

### Tested restore is still V1

Same gate as the other implementations: weekly automated test in staging picks a random tenant, checkpoints, creates a new sprite from the checkpoint, verifies `gbrain doctor` passes, destroys the temp sprite. Drill failure pages someone.

## Observability

- **Sprite logs:** sprites.dev provides log access via their CLI/API. Integrate with our Loki for centralized search.
- **Per-event audit log on mothership side.** Every wake-up call is logged: tenant, event type, response code, latency. This is more granular than custom-agent's connection-oriented presence — we know exactly when each tenant was active and why.
- **prom_ex + Grafana** same as the other implementations.

### V1 alerts

- Wake-up failure rate > 1% over 5 min
- Cold-start latency p95 > 5 seconds (suggests sprites going too cold)
- Backup checkpoint failed twice in a row
- Restore drill failed
- Phoenix node 5xx rate > 1% for 5 min

## Operator access / break-glass

Two layers of operator access into a sprite, parallel to the other implementations:

1. **Provider console / exec (primary).** sprites.dev offers `sprite console` (interactive shell) and `sprite exec` (one-shot) authed by their API token. Independent of mothership — usable when mothership is down, as long as sprites.dev is up.
2. **Mothership-driven exec (routine ops).** Phoenix calls `Sprites.exec(sprite_id, ...)` for operator actions in the admin UI. Audit-logged. The sprite wakes for the call and goes back to sleep when done.

**No fleet-wide SSH key.** Sprite access goes through sprites.dev's API auth; no per-sprite private keys distributed.

Important caveat: if sprites.dev's API is down, both routes are down — same single-provider concentration risk as fly-native. The off-platform checkpoint export (monthly to S3) is the deeper-layer break-glass: even with sprites.dev fully unreachable, we can stand up replacement compute from the exported checkpoints.

## Mothership SPOF

Same as the other implementations: mothership lives on Fly, single-region, accepted trade. Differs only in that this implementation makes mothership MORE central — every event flows through Phoenix. If mothership is down, sprites can't be woken. Tenants are essentially mute during the outage.

## Failure modes

| Failure | What happens |
|---|---|
| sprites.dev outage | All tenants unreachable. Mothership wake-ups fail. Customer impact total. |
| sprites.dev raises prices | Migration to fly-native or custom-agent — sprite checkpoints export to S3 already, so we restore those into a new platform |
| Mothership down | No events delivered to sprites. Tenants asleep but data preserved. Catch-up when mothership returns. |
| Sprite cold-start times out | Mothership retries with backoff; if persistent, tenant flagged degraded |
| Long-running work, sprite goes cold mid-task | Shouldn't happen (sprites stay awake during active commands), but if it does — task interrupted, mothership records failure, retries on next schedule |
| sprites.dev API rate-limit | Bound mothership concurrency in Oban; backoff + retry |
| Sprite filesystem corrupted | Restore from checkpoint via API |
| Wake-up auth token compromised | Rotate per-sprite tokens; mothership pushes new tokens through sprites.dev API |

## Cost: where this implementation shines

For mostly-idle workloads, sprites.dev is dramatically cheaper than always-on alternatives.

### Per-tenant cost at different active durations

Assuming 1 vCPU + 4GB RAM during active periods, plus 8GB of stored state always:

| Active hours/day | Sprites cost/month | Hetzner always-on | Fly auto-stop equivalent |
|---|---|---|---|
| 0.5 hr/day (genuinely idle) | ~$3-4 | $25 | $5-10 |
| 2 hr/day (light use) | ~$10-12 | $25 | $15-25 |
| 8 hr/day (active) | ~$40-50 | $25 | $35-50 |
| 24 hr/day (always-on) | ~$130 | $25 | $85 |

**Sprites wins decisively below ~3 hours/day of active time, becomes worse at higher activity.**

For our workload profile (cron + intermittent chat + occasional email handling), most tenants will land in the 0.5-3 hr/day bucket. **Sprites cost is plausibly $5-15/mo per tenant at our profile.** That's competitive with Fly auto-stop and dramatically cheaper than always-on alternatives at 1k+ tenants.

At 1k tenants × $10/mo = $10K/mo. At 10k × $10/mo = $100K/mo.

### What raises the cost

- **Voice/chat workloads** that need warm sprites for sub-second response → effectively keeping sprites warm during business hours → 8-12 hr/day active
- **Heavy crawl workloads** that take hours per tenant per day
- **Polling-style integrations** that wake the sprite every 5 minutes for a check

These move tenants into the higher-cost bracket where Hetzner ($25 always-on) starts winning.

## Vendor risk

sprites.dev is a small/young company. Risk factors:

- **Could go out of business.** Mitigation: monthly export of checkpoints to our own S3-compatible storage. If sprites.dev shuts down, we have data to migrate to fly-native or custom-agent.
- **Could change pricing.** Mitigation: same architecture migration path.
- **API surface might change incompatibly.** Mitigation: thin client + version pinning.
- **Reliability is unproven at our scale.** Mitigation: monitor for outages; have the migration plan ready.

This is the implementation's biggest weakness compared to fly-native (Fly is established) or custom-agent (depends only on commodity providers).

## Migration path off sprites.dev (when needed)

If sprites.dev fails us:

1. Stop wake-ups for new events (degrade gracefully).
2. For each tenant, fetch latest checkpoint, export to our S3.
3. Provision target on chosen alternative (Fly Machines, Hetzner via custom-agent, etc.).
4. Restore checkpoint contents onto the new VM.
5. Update tenant routing to point at new platform.

Same general migration logic as moving between any tenant-runtime implementations. Bounded work because the Tenants context already abstracts "provision/wake/exec/snapshot/destroy."

## Milestones

### Phase 1: first paying tenant (~3-4 PRs, 3-4 weeks)

1. **Tenant runtime image** — same as the other implementations; just a Docker container we install on each sprite.
2. **`GBrain.Sprites`** Elixir client around sprites.dev's REST API. ~300 LOC + tests.
3. **`GBrain.Sprites.Wake`** — central wake-up function with timeouts + retries + audit logging.
4. **In-sprite HTTP shim** — small server (~50 lines Go or Python) on port 8080 that dispatches event payloads to gbrain.
5. **Event router** — Phoenix code that dispatches each external event source (cron, email, voice, chat, web, operator) into `Sprites.Wake`. Each source is its own small handler.
6. **Backup orchestration** via sprite checkpoints. Daily Oban job; weekly automated restore drill. Monthly off-platform export to R2.
7. **Observability.** prom_ex + Loki + Grafana. Per-tenant dashboards including last-active-at, wake-up latency p95.
8. **Phoenix cluster.** 2 control-plane nodes.
9. **End-to-end smoke test on staging.** Provision a sprite via UI; verify wake-up works for cron, chat, email-webhook simulated events; checkpoint succeeds; restore drill succeeds.

### Phase 2: scaling polish

10. **Cold-start mitigation** for latency-sensitive workloads. Periodic "warm-up" pings during business hours for tenants with voice/chat usage.
11. **Wake-up failure handling.** Retry policies, escalation to operator if tenant repeatedly fails to wake.
12. **Off-platform checkpoint storage** at production cadence (daily? hourly for paid tiers?).

### Phase 3+: as needed

13. **Multiple regions** if sprites.dev offers them and customer geography requires.
14. **Migration tooling** to other implementations (preserves the "we're not locked in" property).
15. **Sprite-side observability hooks.** Have the sprite emit traces to mothership-routed Tempo/Jaeger.

## Open decisions

- [ ] In-sprite HTTP shim language: Go (consistent with the agent we'd write in custom-agent if we ever did) or Python (matches gbrain itself).
- [ ] Off-platform checkpoint export cadence: monthly default; paid customers get daily?
- [ ] How to handle "warm-up" — periodic pings for latency-sensitive tenants. Manual config per tenant or auto-detect from usage pattern?
- [ ] Acknowledge-and-detach response convention. Sprite returns 202 with a job ID; reports completion via mothership callback. Standardize the JSON shape.
- [ ] Event-router fan-out: do we batch (e.g., one cron firing wakes 1000 sprites simultaneously) or stagger? sprites.dev API rate limits will tell us; default to bounded concurrency.
- [ ] When does the migration off sprites.dev become necessary? Probably (a) sprites.dev raises prices, (b) sprites.dev reliability degrades, (c) customer requires non-sprites.dev compute. Watch and decide.
