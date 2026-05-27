# Runbook: brain ops

The "tenant says my brain is broken — walk me through it" master
runbook. Written for an operator (human or agent) reaching for a
specific brain.

If you've never opened this doc before:

- For the **structural mental model** (what a brain is, what files
  live where, who owns them), read
  [`docs/architecture/managed-harness.md`][arch] first. This runbook
  assumes you have that picture.
- For the **diagnostic tools** (which mix tasks reach what), read
  [`docs/harness-debug.md`][debug] before diving into recipes.
- For the **runtime invariants** the container has to satisfy (and
  the symptom→cause table for low-level boot failures), read
  [`docs/runbooks/harness-runtime-invariants.md`][invariants].

[arch]: ../architecture/managed-harness.md
[debug]: ../harness-debug.md
[invariants]: harness-runtime-invariants.md

## Reading order

1. [Triage: which side is broken?](#triage-which-side-is-broken) — start here, always
2. [Diagnostic tree](#diagnostic-tree) — symptom → likely cause → next probe
3. [Recipes](#recipes) — full walkthrough for the common shapes
4. [Pre-flight checklists for operator actions](#pre-flight-checklists-for-operator-actions) — before destroy/recreate/restore
5. [Escape hatches](#escape-hatches) — when nothing else works

## Triage: which side is broken?

Before doing anything else, locate the failure on this picture:

```
customer browser ─► mothership LV ─► mothership Postgres
                         │
                         ├─► HTTP exec ─► harness container ─► /data/tenant/
                         │
                         ├─► HTTP /healthz ─► openclaw gateway :18789
                         │
                         ├─► WS subscribe  ─► openclaw gateway :18789
                         │
                         └─► HTTP /gbrain/* ─► openclaw plugin :18790
                                                       │
                                                       ├─► postgres :5432 (loopback)
                                                       │
                                                       └─► inference proxy ─► Anthropic
                                                           (mothership-hosted)
```

Five lanes can fail independently. Symptoms usually point at one:

| Customer says... | Likely lane |
|---|---|
| Chat is "thinking" forever; never replies | openclaw daemon, OR Anthropic, OR proxy |
| Sidebar shows "degraded"; nothing else works | gateway /healthz, OR mothership health monitor |
| Notes page is empty / stale | openclaw plugin :18790, OR gbrain MCP, OR postgres |
| Login worked, dashboard empty | mothership Postgres (orgs/harnesses/memberships) |
| Refresh shows different sidebar status | mothership LV vs HealthMonitor race |
| "Your harness is provisioning" stuck for hours | machine_health → see [`runtime-image.md`][runtime-image] |
| Chat error: "maxTokens missing" / config error | runtime image drift — entrypoint config + openclaw version mismatch |
| Chat error: "inference shutoff" / "quota exceeded" | billing / inference-usage shutoff; not a brain problem |

[runtime-image]: runtime-image.md

**First command, always:**

```
HARNESS=<id> mix gbrain.harness.info
```

That tells you:

- The `harnesses` row + `machines` row + derived status
- Gateway health (last probe, status, recent failures)
- Active openclaw sessions
- Recent tasks (running / failed / completed)
- Resolved digest of the image the brain is on (post-[#258][258])

[#258]: https://github.com/overtonxyz/gbrain/issues/258

In 5 seconds it usually tells you which side of the link is broken.

## Diagnostic tree

A symptom-first decision tree. Walk top to bottom; the leaf names
the recipe to run.

```
START: brain is "broken" — what's the user-visible symptom?

├─ Chat hangs forever (no reply, no error)
│   ├─ mix gbrain.harness.info → gateway healthy?
│   │   ├─ YES + a `running` task matching the prompt → wait, or chase via openclaw logs
│   │   │   → Recipe: [chat-thinking-forever](#recipe-chat-is-thinking-forever)
│   │   └─ NO or no matching task → mothership ↔ gateway link is broken
│   │       → Recipe: [gateway-unreachable](#recipe-gateway-unreachable-but-machine-shows-running)
│   └─ Was the brain JUST upgraded? Is sidebar :degraded?
│       → Likely runtime-image regression. Recipe: [recent-bump-broke-things](#recipe-recent-image-bump-broke-things)
│
├─ Chat returns an error
│   ├─ "Anthropic Messages transport requires a positive maxTokens" / config validation
│   │   → entrypoint config drift vs openclaw release. See invariants doc, "Common failure shapes" row
│   │   → Recipe: [config-drift-after-image-bump](#recipe-config-drift-after-an-image-bump)
│   ├─ Anthropic 401 / 403 / 429 / 5xx → inference-side
│   │   → Recipe: [inference-stack-error](#recipe-inference-returning-errors)
│   ├─ "inference shutoff" / "quota exceeded" → mothership-side billing decision
│   │   → mix gbrain.harness.inference.usage (then unshut via mix gbrain.harness.inference.clear_shutoff if appropriate)
│   └─ Other → look at the gateway log + agent log
│       → mix gbrain.harness.exec openclaw logs --since 5m
│
├─ Notes / cron pages show stale data or errors
│   ├─ mix gbrain.harness.info → openclaw plugin :18790 healthy?
│   │   ├─ YES → bug in mothership-side notes reader, not the brain
│   │   └─ NO → the plugin crashed. Recipe: [plugin-port-18790](#recipe-plugin-port-18790-not-binding)
│
├─ Sidebar shows :degraded but the brain seems to work
│   → likely a stale `harness_health` row. The next successful probe self-heals.
│   → If urgent: GBrain.Harnesses.Lifecycle.mark_running/2 from console
│   → See [invariants doc row "Brains stuck in :degraded after recovery"][invariants-degraded]
│
├─ Brain stuck in :provisioning for > 10 min
│   → image-pull or boot failure
│   → Recipe: [stuck-in-provisioning](#recipe-brain-stuck-in-provisioning)
│
├─ Customer deleted / corrupted their state (notes, postgres, sessions)
│   → Recipe: [restore-from-snapshot](#recipe-restore-tenant-state-from-volume-snapshot)
│
└─ "Half-migrated" — partway through a fleet rollout, this brain is in a weird mix
    → Recipe: [half-migrated-brain](#recipe-brain-is-half-migrated-mid-fleet-rollout)
```

[invariants-degraded]: harness-runtime-invariants.md#common-failure-shapes

## Recipes

The "I am here, walk me through it" recipes for the common failure
shapes. Each one has:

- **When you'd use it** — the symptom that brought you here
- **Walkthrough** — step-by-step, copy-pasteable
- **Verify** — how you know it worked
- **Escalate** — what to do if it didn't

### Recipe: chat is "thinking forever"

**When you'd use it.** Customer or operator reports a chat is
spinning. No error in the UI. The send went through; the reply
never arrived.

**Walkthrough.**

```bash
# 1. Locate which side of the link is broken.
HARNESS=<id> mix gbrain.harness.info

# Look at the output for:
#   - Gateway: status should be :ok with a recent last_probed_at
#   - Active sessions: should show the customer's session id
#     (e.g. harness-<id> for the main chat)
#   - Recent tasks: should show a :running task matching the timestamp
#     of the message that's spinning

# 2. If the gateway is healthy AND there's a `running` task matching,
#    the brain is genuinely working on it. Two possibilities:
#    (a) it's a long-running tool_use chain (web fetch, file scan) —
#        wait; look at task progress with:
HARNESS=<id> mix gbrain.harness.exec openclaw tasks show <task-id>
#    (b) it's wedged on a tool_use waiting for approval — check:
HARNESS=<id> mix gbrain.harness.exec openclaw approvals list

# 3. If the gateway is healthy and there's NO matching task, the UI's
#    request never reached the gateway. The bug is mothership-side
#    (LiveView, the operator-role WS, harness_chat_live.ex). Check
#    the activity bus:
HARNESS=<id> mix gbrain.harness.tail
# ...then send a fresh message and see if `chat_send` lands in the bus.

# 4. Bypass the UI entirely, confirm the brain itself is alive:
HARNESS=<id> mix gbrain.harness.ask "ping — one short sentence"
# If this returns a reply, the brain is healthy → the bug is in
# mothership UI/WS plumbing.
# If this hangs or errors, the brain is the problem → go to recipe
# "inference-returning-errors" or "gateway-unreachable".
```

**Verify.** Send a fresh message in the customer's chat. It either
replies, or you've narrowed it to a specific layer to chase
further.

**Escalate.** If you've isolated the failure to inference (the
brain reaches Anthropic but gets a non-2xx), see [Recipe: inference
returning errors](#recipe-inference-returning-errors). If the
gateway itself doesn't answer, see [Recipe: gateway unreachable](#recipe-gateway-unreachable-but-machine-shows-running).

### Recipe: gateway unreachable (but machine shows :running)

**When you'd use it.** `mix gbrain.harness.info` shows the machine
status is `:running` but the gateway probe fails or times out.

**Walkthrough.**

```bash
# 1. Look at the entrypoint + supervisord state inside the container.
HARNESS=<id> mix gbrain.harness.exec supervisorctl status
# Each program should be RUNNING. If openclaw-gateway is in BACKOFF
# or FATAL, look at the gateway's log:

HARNESS=<id> mix gbrain.harness.exec sh -c "tail -100 /data/.openclaw/logs/openclaw-gateway.log"
# (post-#263 path: /data/tenant/.openclaw/logs/openclaw-gateway.log)

# 2. Check for the well-known boot failures from the invariants doc:
#    a) "Missing config. Run openclaw setup or set gateway.mode=local"
#       → HOME wasn't /data during runuser. See invariant 3.
#       Confirm in entrypoint.sh that `export HOME=/data` is in the
#       runuser heredoc. Restart:
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway

#    b) "Permission denied" writing /data/.openclaw/openclaw.json.tmp
#       → root-uid code wrote /data/.openclaw before the runuser block.
#       Confirm via `ls -la /data/.openclaw` that owner is gbrain
#       (legacy) or tenant (post-#263). If root, fix with:
HARNESS=<id> mix gbrain.harness.exec chown -R gbrain:gbrain /data
# (post-#263: chown -R tenant:tenant /data/tenant && chown -R platform:platform /data/platform)

#    c) "Anthropic Messages transport requires a positive maxTokens"
#       → see Recipe: config-drift-after-image-bump

# 3. If you can't tell from logs, force a clean restart:
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway
# Wait 10s; re-run info.

# 4. If supervisord itself is broken (rare), recreate the container:
mix gbrain.runtime.upgrade HARNESS=<id>
# This destroys + recreates the container but keeps the volume. Safe.
```

**Verify.** `mix gbrain.harness.info` shows gateway `:ok` again.
Send a fresh chat and confirm a reply.

**Escalate.** If `supervisorctl restart` doesn't help and recreate
doesn't help, the runtime image itself is broken — see [Recipe:
recent image bump broke things](#recipe-recent-image-bump-broke-things)
and consider a rollback per the [runtime-upgrade runbook][upgrade]
(when [#260][260] lands).

[upgrade]: runtime-upgrade.md
[#260]: https://github.com/overtonxyz/gbrain/issues/260

### Recipe: brain is wedged after a config change — what state is openclaw in, how do I reset?

**When you'd use it.** A change you made (operator-side or via the
mothership entrypoint stomp) put openclaw in a bad state. Maybe a
new `tools.deny` entry is too aggressive; maybe a model id is
typo'd; maybe a custom MCP server's URL is unreachable and
openclaw won't start.

**Walkthrough.**

```bash
# 1. What state is openclaw in?
HARNESS=<id> mix gbrain.harness.exec supervisorctl status openclaw-gateway
HARNESS=<id> mix gbrain.harness.exec sh -c "tail -50 /data/.openclaw/logs/openclaw-gateway.log"
# (post-#263 path is /data/tenant/.openclaw/...)

# 2. Look at the current config:
HARNESS=<id> mix gbrain.harness.exec sh -c "cat /data/.openclaw/openclaw.json | jq ."
# Identify the problematic key.

# 3. If the bad key is MOTHERSHIP-OWNED, the next entrypoint reboot
#    will stomp it back — restart will re-stamp from mothership code:
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway
# If the mothership-side source-of-truth itself is wrong (e.g. a
# bad value in `GBrain.Harnesses.OpenClaw.Config.MothershipFields`
# post-#251), fix the mothership code + deploy first, THEN restart
# the brain.

# 4. If the bad key is TENANT-OWNED (channels, custom MCP, etc.),
#    an entrypoint restart will NOT fix it (mothership doesn't stomp
#    tenant keys). Patch in-place via jq:
HARNESS=<id> mix gbrain.harness.exec sh -c '
  jq "del(.channels.bad_channel)" /data/.openclaw/openclaw.json > /tmp/cfg.json \
  && mv /tmp/cfg.json /data/.openclaw/openclaw.json
'
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway

# 5. If openclaw won't even boot (config validator fails before listening):
#    a) save the current config so you don't lose the customer's work
HARNESS=<id> mix gbrain.harness.exec sh -c "cp /data/.openclaw/openclaw.json /data/.openclaw/openclaw.json.broken.$(date +%s)"
#    b) reset to a clean mothership-only config by deleting it; the
#       entrypoint at the next boot will re-stamp the mothership keys
#       from scratch
HARNESS=<id> mix gbrain.harness.exec rm /data/.openclaw/openclaw.json
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway
#    c) re-add the customer's tenant-owned bits by hand from the
#       saved .broken file, one at a time, restarting between each so
#       you isolate which one was the problem
```

**Verify.** `mix gbrain.harness.smoke HARNESS=<id>` (post-[#265][265])
passes. Or fall back to:

```bash
HARNESS=<id> mix gbrain.harness.ask "ping"
```

**Escalate.** If even the mothership-stomped config keys leave the
brain broken, the runtime image itself is likely incompatible with
the keys mothership is writing — see [Recipe: config drift after
an image bump](#recipe-config-drift-after-an-image-bump).

[#265]: https://github.com/overtonxyz/gbrain/issues/265

### Recipe: config drift after an image bump

**When you'd use it.** Chat returns `"Anthropic Messages transport
requires a positive maxTokens value"` or `"Config invalid …
expected string, received undefined"` or similar config-validation
errors. All brains booted on the new image fail the same way.

**Why this happens.** The mothership-controlled config write (the
jq block in `entrypoint.sh`) drifted away from the openclaw
release's schema. This is the **2026-05-24 maxTokens incident
shape**. New openclaw versions add or tighten required fields;
the entrypoint emits a JSON that's missing them; openclaw rejects
the config on boot. Captured in
[`harness-runtime-invariants.md`][invariants] Common-failure-shapes
table.

**Walkthrough.**

```bash
# 1. Confirm the failure shape: a config validation message,
#    repeated across multiple brains booted on the same image.
HARNESS=<id> mix gbrain.harness.exec sh -c "tail -100 /data/.openclaw/logs/openclaw-gateway.log" | grep -i "invalid\|missing\|undefined"

# 2. In-place: patch the bad config to satisfy the new schema, then
#    restart openclaw so supervisord picks it up. Example for the
#    maxTokens incident — add contextWindow + maxTokens to each model
#    under .models.providers."anthropic-via-mothership".models:
HARNESS=<id> mix gbrain.harness.exec sh -c '
  jq ".models.providers.\"anthropic-via-mothership\".models |= map(. + {contextWindow: 200000, maxTokens: 16000})" \
     /data/.openclaw/openclaw.json > /tmp/cfg.json \
  && mv /tmp/cfg.json /data/.openclaw/openclaw.json
'
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway

# 3. Forward-fix: edit entrypoint.sh to stamp the missing fields,
#    rebuild + republish the runtime image, bump the plan PR to the
#    new digest. Repeated in-place patches across the fleet do not
#    fix this — only an image rebuild does.
#    See docs/runbooks/runtime-image.md for build + publish.

# 4. If many brains are wedged the same way and you can't patch them
#    one-by-one fast enough:
mix gbrain.fleet.upgrade --to <known-good-digest> --rollback
# (when #258 is shipped + plans pin digests; until then it's
#  `mix gbrain.runtime.upgrade HARNESS=<id>` per brain
#  with the prior plan revision merged.)
```

**Verify.** Brain boots; `/healthz` returns 200; smoke passes.

**Escalate.** If the in-place patch unblocks the brain but the
underlying entrypoint isn't fixed, **file a "Common failure
shapes" row in [`harness-runtime-invariants.md`][invariants]
before closing the work** — every incident encodes its root cause
as a test, a timeline entry, or a runbook step before the work
closes. The maxTokens incident row is the template.

### Recipe: brain stuck in :provisioning

**When you'd use it.** `mix gbrain.harness.info` shows status
`:provisioning` for > 10 minutes. The mothership LV says "Your
harness is provisioning."

**Walkthrough.**

```bash
# 1. Was the image bumped recently? Fly resolves :latest once at
#    machine-create time, so if the registry was empty or the digest
#    is unpullable, the machine is permanently stuck.
mix gbrain.harness.info HARNESS=<id>
# Look at machine.image_ref (post-#258: a resolved digest)

# 2. Inspect the Fly machine itself:
./gb <target> fly machine status <machine-id> -a <app-name>
# (or in dev: docker inspect gbrain-b<id>)

# 3. If the machine never came up (image-pull failure, boot crash
#    before /healthz binds), look at Fly's boot log:
./gb <target> fly logs -a <app-name>
# (or in dev: docker logs gbrain-b<id>)

# 4. Common cause: image was published to staging registry only but
#    the brain is in prod (or vice-versa). Solution per #259: CI
#    pushes to both registries in one workflow run. Until then,
#    manually skopeo-promote the image, then:
mix gbrain.runtime.upgrade HARNESS=<id>
```

**Verify.** `mix gbrain.harness.info` shows `:running` and gateway
`:ok`. Smoke passes.

**Escalate.** Pattern + the full publish/verify pipeline is in
[`runtime-image.md`][runtime-image].

### Recipe: tenant accidentally deleted /data/tenant/notes/

**When you'd use it.** Customer reports their notes are gone, or
the agent overwrote a file the customer cared about. The data is
under `/data/tenant/notes/` (post-#263) or `/data/.gbrain/`
(legacy).

**Walkthrough.**

> **Status:** depends on [#252][252] (Fly daily volume snapshots) and
> [#266][266] (restic offsite) for restore tooling. Without those, the
> recipe degrades to "open a Fly ticket" or "tell the customer."

[#252]: https://github.com/overtonxyz/gbrain/issues/252
[#266]: https://github.com/overtonxyz/gbrain/issues/266

```bash
# 1. Identify the brain's volume:
mix gbrain.harness.info HARNESS=<id>
# Look at machine.volume_id (Fly volume) or volume name (Docker)

# 2. List available snapshots (post-#252):
./gb <target> fly volumes snapshots list <volume-id>

# 3. Restore to a new volume from a chosen snapshot, then swap the
#    machine onto it (post-#252 mix task, Phase 2):
mix gbrain.harness.restore HARNESS=<id> --from <snapshot-id>
# This creates a new volume from the snapshot, recreates the machine
# against the new volume, keeps the old volume for N days then GCs.

# 4. If only PART of the data is gone (e.g. just the notes/, not the
#    sessions or pg), restore to a side volume and rsync just the
#    needed subtree:
#    (manual; the surgical-restore mix task is Phase 3 of #252)
./gb <target> fly volumes create gbrain-restore-<id> --snapshot-id <snapshot-id> -a <app>
# attach manually + rsync /data/tenant/notes/ across, then detach
```

**Verify.** Customer sees their notes again. Run `mix
gbrain.harness.smoke HARNESS=<id>` to confirm no regression from
the swap.

**Escalate.** If snapshots are older than the customer needs (Fly
retention default is 5 days; we want 7+ per [#252][252]), the data is
lost. Note it in `docs/harness-failure-modes.md` and tell the
customer.

### Recipe: mothership says brain is :degraded — what does that mean, how do I confirm + fix?

**When you'd use it.** Sidebar / `harness.info` shows `:degraded`.
Chat may or may not work — `:degraded` is the mothership's view,
not always the brain's.

**Background.** Status derivation lives in `GBrain.HealthDerivation`
and combines `harness_health.status` (the L1 mothership-side probe)
with adapter health (`Adapters.*.machine_health/2`). See
[`docs/healthcheck.md`][healthcheck].

[healthcheck]: ../healthcheck.md

**Walkthrough.**

```bash
# 1. Confirm the brain's view of itself:
HARNESS=<id> mix gbrain.harness.exec curl -sf http://localhost:18789/healthz
# Should return 200 with a JSON body. If yes, the brain is fine and
# the mothership's view is stale.

# 2. Look at when the mothership last probed:
HARNESS=<id> mix gbrain.harness.info | grep -i "last_probed_at\|harness_health"
# If it's > 60s ago, the HealthMonitor isn't ticking on this brain
# for some reason — investigate the mothership-side GenServer.

# 3. Common cause: a transient probe failure during a recent
#    recreate_machine or recover_runtime cycle stamped :degraded
#    once, and the next probe didn't broadcast on the PubSub topic.
#    Self-heals at the next successful probe (within ~30s).

# 4. Force a re-derive from the console if you don't want to wait:
mix gbrain.console
# > GBrain.Harnesses.Lifecycle.mark_running(harness_id, %{reason: "manual_re_derive"})

# 5. If the brain genuinely IS degraded (gateway is failing /healthz
#    AND the mothership is right), see Recipe: gateway-unreachable.
```

**Verify.** Sidebar status pill updates. Customer chat works.

**Escalate.** If the brain is permanently flapping :running ↔
:degraded, the underlying `/healthz` probe is intermittent — file
in `harness-failure-modes.md` with the symptom + a row in the
invariants doc.

### Recipe: inference returning errors

**When you'd use it.** Chat returns errors like "Anthropic 401",
"Anthropic 429 rate limit", "Anthropic 5xx", or just "no response".
The gateway is healthy; the brain is reaching out for inference and
getting back an error.

**Three places the error can come from:**

1. The brain (openclaw misconfiguration, bad provider URL)
2. The mothership inference proxy (token rejection, proxy down)
3. Anthropic itself (API down, key revoked, quota exceeded)

**Walkthrough.**

```bash
# 1. Look at recent inference_usage rows for this brain:
HARNESS=<id> mix gbrain.harness.inference.usage
# Each row carries: status, upstream_status (Anthropic's response
# code), upstream_id, error_class, model, in/out tokens.

# 2. If status=ok but the response was empty: model returned an
#    empty completion. Likely a tool_use chain that the agent gave
#    up on. Inspect the session:
HARNESS=<id> mix gbrain.harness.exec sh -c "tail -200 /data/.openclaw/agents/main/sessions/harness-<id>.jsonl"

# 3. If upstream_status=401: proxy didn't accept our token, OR
#    Anthropic didn't accept the proxy's key. Check:
#    a) The brain's openclaw.json `models.providers.anthropic-via-mothership.apiKey`
#       is a minted `gbi_*` token (NOT a real sk-ant-... — that would be
#       a CODE RED event per docs/secrets.md)
HARNESS=<id> mix gbrain.harness.exec sh -c "jq -r .models.providers.\\\"anthropic-via-mothership\\\".apiKey /data/.openclaw/openclaw.json | cut -c1-10"
#    b) The proxy is reaching Anthropic — look at proxy-side logs
#       on the mothership.

# 4. If upstream_status=429 or 5xx: it's Anthropic. Wait, or check
#    https://status.anthropic.com. The retry / backoff happens
#    inside openclaw; nothing for us to do other than report.

# 5. If "inference shutoff" / "quota exceeded": mothership has frozen
#    inference for this brain (probably billing or per-brain budget
#    enforcement). Unfreeze if appropriate:
HARNESS=<id> mix gbrain.harness.inference.clear_shutoff
```

**Verify.** Send a fresh chat. inference_usage row appears with
status=ok.

**Escalate.** If Anthropic is down, there's nothing for the brain
to do. If our proxy is down, see the mothership's `gbi_*` proxy
endpoint code + logs.

### Recipe: plugin port 18790 not binding

**When you'd use it.** Notes page is empty; cron page returns
`{:transport, :closed}`; the workspace UI can't reach
`/gbrain/notes` or `/gbrain/cron`.

**Background.** The `openclaw-to-gbrain-host` plugin runs inside
the openclaw daemon process on port 18790. If openclaw is alive but
the plugin failed to load, only the agent-protocol port (18789) is
listening; the HTTP plugin port isn't. **Today there's no separate
healthcheck on 18790** — see [#195][195].

[#195]: https://github.com/overtonxyz/gbrain/issues/195

**Walkthrough.**

```bash
# 1. Confirm 18789 alive but 18790 dead:
HARNESS=<id> mix gbrain.harness.exec curl -sf http://localhost:18789/healthz   # 200
HARNESS=<id> mix gbrain.harness.exec curl -sfm 2 http://localhost:18790/health # connection refused

# 2. Look at the openclaw log for plugin-load errors:
HARNESS=<id> mix gbrain.harness.exec sh -c "tail -200 /data/.openclaw/logs/openclaw-gateway.log" | grep -iE "plugin|openclaw-to-gbrain-host|18790"

# 3. Typical causes:
#    - Plugin path mismatch in openclaw.json (plugins.load.paths)
#    - Plugin's index.js isn't compiled / present in /opt
#    - openclaw rejected a plugin entry pointing at .ts source
#      (resolved in image build by `bun run build`)

# 4. Restart openclaw — plugin is loaded once at gateway start:
HARNESS=<id> mix gbrain.harness.exec supervisorctl restart openclaw-gateway

# 5. If that doesn't help, the runtime image is broken on this front.
#    Rebuild + republish + recreate per docs/runbooks/runtime-image.md.
```

**Verify.** `curl http://localhost:18790/health` returns 200. Notes
page renders.

**Escalate.** File in `harness-failure-modes.md`. Until [#195][195]
lands, this failure is silent (no L1 healthcheck on 18790).

### Recipe: recent image bump broke things

**When you'd use it.** A runtime image was just bumped; multiple
brains are now broken in the same way.

**Walkthrough.**

```bash
# 1. Confirm the regression spans multiple brains:
mix gbrain.fleet.inventory
# Or query inference_usage for status != ok in the last hour across
# multiple harness_ids.

# 2. Halt any in-flight cohort rollout:
#    (post-#256/#260 fleet primitives — until those land, just
#    DON'T re-trigger fleet.upgrade)

# 3. Identify the broken digest vs the prior known-good:
mix gbrain.fleet.drift
# (or look at machine.image_ref vs entitlement.docker_image; post-#258
#  these are content-addressed)

# 4. Roll back per docs/runbooks/runtime-upgrade.md (when #260 lands):
#    a) git revert the plan PR that bumped the digest
#    b) merge — runtime-image-gate CI verifies the prior digest
#       still resolves
#    c) re-run fleet.upgrade against the affected brains
mix gbrain.fleet.upgrade --to <prior-digest>

# 5. For any brain that's WEDGED on the bad image (won't even boot
#    cleanly), recover_runtime against the prior image:
mix gbrain.runtime.upgrade HARNESS=<id>
```

**Verify.** Smoke passes on the rolled-back brains. inference_usage
errors stop.

**Escalate.** File a `harness-failure-modes.md` entry capturing the
timeline. Add a row to `harness-runtime-invariants.md` Common
failure shapes if the regression is a new shape.

### Recipe: restore tenant state from volume snapshot

See [Recipe: tenant accidentally deleted /data/tenant/notes/](#recipe-tenant-accidentally-deleted-datatenantnotes).
Same procedure for any tenant-state corruption: postgres
data dir, session jsonls, attachments, AGENTS.md.

### Recipe: brain is half-migrated mid-fleet rollout

**When you'd use it.** A fleet-wide change (image bump, layout
migration, config schema change) is rolling cohort-by-cohort. This
brain is in a confusing in-between state — looks new on one axis,
old on another.

**Walkthrough.**

```bash
# 1. What's the brain's actual state?
mix gbrain.harness.info HARNESS=<id>
# Look at:
#   - machine.image_ref (the digest the machine is currently on)
#   - brain-metadata.json (post-#263): runtime, layout_version
#   - which entrypoint user wrote /data/.openclaw/openclaw.json
#     (legacy gbrain vs post-#263 tenant)

# 2. Identify which "side" of the migration is canonical right now:
#    The mothership-side adapter has back-compat for both layouts.
#    If you can answer the question "what is the post-state supposed
#    to look like for this brain", you know whether to roll forward
#    or back.

# 3. If the brain is on the new image but the old data layout (i.e.
#    the migration script didn't run, or only partially ran), three
#    options:
#    a) Roll back to the prior image (preferred — the prior image
#       speaks the old layout natively):
mix gbrain.runtime.upgrade HARNESS=<id>
# (post-#258: --to-digest <prior-good> selects a non-current image;
#  until then, ensure the plan's `docker.image:` points at the
#  desired digest BEFORE you run upgrade — recreate uses the
#  current plan pin.)
#    b) Re-run the layout migration script if one exists (post-#263
#       deliberately ships WITHOUT a migration; existing brains stay
#       on legacy indefinitely, so this option doesn't apply for #263.
#       For some future migration that DOES ship a script: re-run it
#       idempotently.)
#    c) Treat as one of the cohort failures — pin to known-good and
#       file an issue documenting which brain + which layout-step
#       broke.

# 4. If half the FLEET is migrated and the other half isn't, that's
#    expected during a cohort rollout. Per the runtime-upgrade
#    runbook (when #260 lands), keep advancing waves only if smoke
#    passes after each.
```

**Verify.** The brain operates normally; smoke passes; the
brain-metadata.json reflects which layout the brain is actually on.

**Escalate.** When the rollout itself is what's broken: halt, follow
[`runtime-upgrade.md`][upgrade] (post-[#260][260]), file a row in
`harness-failure-modes.md`.

## Pre-flight checklists for operator actions

Before doing anything destructive or fleet-wide, run the checklist.

### Before recreating a brain (`mix gbrain.runtime.upgrade HARNESS=<id>`)

The task recreates the container against the **current plan-pinned
image**, preserving the volume. Chat history, agent memory, postgres,
notes — all on the volume — survive.

- [ ] Confirm the volume IS preserved by the recreate path (Docker
      adapter: yes; Fly adapter: yes — both swap container, keep
      volume). If you're using a path that destroys the volume, see
      next checklist.
- [ ] Run `mix gbrain.harness.info HARNESS=<id>` first so you know
      what the brain looked like before. Save the output to a scratch
      file; you'll want it for comparison after.
- [ ] If the brain is in active use (recent chat in the last 15
      min), warn the customer or wait. Recreate boots a cold gateway
      — first chat after will take longer.
- [ ] Note the prior `machine.image_ref` digest. If the recreate is
      to "pick up a new image," you've implicitly rolled forward; if
      not, you should be on the same digest after.
- [ ] Run `mix gbrain.harness.smoke HARNESS=<id>` (post-[#265][265])
      AFTER the recreate to confirm.

### Before destroying a brain (`mix gbrain.harness.delete HARNESS=<id>`)

- [ ] **Confirm with the customer.** This destroys their data.
      `/data/tenant/` is gone.
- [ ] Snapshot the volume manually before the destroy if there's any
      chance the customer changes their mind:
      `./gb <target> fly volumes snapshots create <volume-id>`
- [ ] After destroy, the snapshot is the only path back; document
      where it is in the harness's failure-modes entry.

### Before restoring from snapshot

- [ ] Confirm the snapshot ID is what you think — Fly snapshots are
      timestamped, not labeled. Match against the customer's
      "around when did this happen."
- [ ] Restore creates a NEW volume; the old one is still attached
      and will be detached by the recreate. **Don't manually delete
      the old volume** — leave it for N days as the rollback path
      if the restored state turns out to be wrong (Fly volumes
      have their own retention; configure via #252).
- [ ] Plan to run smoke twice: once on the restored brain (confirms
      it boots + reaches inference), once after the customer
      confirms their state is what they wanted (confirms no
      missing-data regret).

### Before rolling a runtime image to the fleet (per cohort wave)

- [ ] Smoke the canary brain BEFORE the wave (post-#265).
- [ ] Identify the cohort (per `docs/runbooks/runtime-upgrade.md`
      when [#260][260] lands; for now, follow the wave plan in
      `lib/gbrain/fleet/upgrades.ex`).
- [ ] Confirm the new image digest exists in BOTH registries
      (staging + prod-org) before any prod cohort wave — post-[#259][259]
      this is automatic; until then it's a manual skopeo step.
- [ ] Stage a smoke for every brain in the wave AFTER the recreate
      lands. Halt the next wave if any smoke fails.
- [ ] Have the rollback recipe in another tab. See [Recipe: recent
      image bump broke things](#recipe-recent-image-bump-broke-things).

[#259]: https://github.com/overtonxyz/gbrain/issues/259

## Escape hatches

When the normal paths don't get you out, here's what's left.

### "I need to look at the volume from outside the container"

The volume is on the host (Docker dev) or in Fly storage (staging /
prod). Both adapters support copying files out:

```bash
# Docker dev:
docker cp gbrain-b<id>:/data/.openclaw/openclaw.json /tmp/inspect.json

# Fly:
./gb <target> fly ssh sftp shell -a <app-name>
# > get /data/.openclaw/openclaw.json /tmp/inspect.json
```

### "I need to swap a brain's volume entirely"

Per [#252][252]: create a new volume from a snapshot, recreate the
machine against the new volume, garbage-collect the old after a
retention window.

```bash
./gb <target> fly volumes create <new-name> --snapshot-id <id> -a <app>
mix gbrain.runtime.upgrade HARNESS=<id>
# (post-#252 the restore mix task takes a --volume opt to swap onto a
#  specific volume id; until then this is manual: detach the old
#  volume + attach the new one via flyctl, then recreate.)
```

### "I need to run something as root inside the container"

Don't, unless you're absolutely sure:

```bash
HARNESS=<id> mix gbrain.harness.exec sh -c "<thing>" --as root
# (post-#263; today the legacy gbrain user is the default and there's
#  no :as opt — execs run as gbrain which doesn't have root via sudo)
```

If you need real root in dev: `docker exec -u 0 gbrain-b<id> ...`.
In Fly: `fly ssh console -a <app-name>` lands you as root.

**Do NOT** use root to write inside `/data` directly — that recreates
the original `/data/.openclaw` root-owned mess that wedged brains
historically (see [invariant 1][invariant-1]). Always run user-state
writes via `runuser -u gbrain` (legacy) or `sudo -u tenant` (post-#263).

[invariant-1]: harness-runtime-invariants.md#1-uid-parity-between-supervised-workload-and-remote-exec

### "Nothing works — I need to start over with this brain"

The nuclear option. Destroys customer data. Use as a last resort.

```bash
# 1. Snapshot the volume so you can dig artifacts out post-mortem:
./gb <target> fly volumes snapshots create <volume-id>

# 2. Destroy the brain entirely (cancels Stripe sub, destroys machine
#    + volume, deletes the row):
HARNESS=<id> mix gbrain.harness.delete

# 3. Spin up a fresh comp brain for the customer (skips Stripe; pick
#    the same plan they were on):
EMAIL=<customer-email> NAME="<customer-brain-name>" PLAN=<plan-id> mix gbrain.harness.provision

# 4. Tell the customer their data is gone and where the snapshot is
#    in case they want to extract anything.
```

**The data-loss cost.** Everything under `/data/tenant/` is gone —
notes, postgres, sessions, AGENTS.md, the agent's memory of the
customer. Tenant-side OAuth tokens (Telegram bot, etc.) are gone.
The customer rebuilds from scratch.

Don't run this unless you've genuinely exhausted snapshot-restore
+ recreate-with-prior-image and you've talked to the customer.

## Post-action: codify what you found

Every incident encodes its root cause as a test, a timeline entry,
or a runbook step **before the work closes**. The point is
**next-incident recovery time**, not closing the ticket.

| You found | Where it goes |
|---|---|
| A new failure shape (symptom → cause → fix) | New row in [`harness-runtime-invariants.md`][invariants] Common failure shapes table |
| A new tenant-symptom recipe | New recipe in this doc (under [Recipes](#recipes)) |
| A new mothership-side failure mode | New entry in `docs/harness-failure-modes.md` |
| A timeline that should be replayable for postmortem | Append to a section under `docs/harness-failure-modes.md` |
| A new pre-flight check the operator should have done | New entry in [Pre-flight checklists](#pre-flight-checklists-for-operator-actions) |
| A new mix task you wished existed | File a [#256][#256-fleet]-tagged issue — when the second `/tmp/probe-*.exs` script lands in a session, lift it into a `mix gbrain.harness.*` task. Discoverable via `mix help gbrain.*`. |

[#256-fleet]: https://github.com/overtonxyz/gbrain/issues/256

## Related

- [`docs/architecture/managed-harness.md`][arch] — what a brain IS,
  structurally. Read first if you don't have the mental model.
- [`docs/runbooks/harness-runtime-invariants.md`][invariants] —
  low-level boot invariants + symptom→cause table.
- [`docs/runbooks/runtime-image.md`][runtime-image] — build,
  publish, verify the per-runtime Docker image.
- [`docs/runbooks/runtime-upgrade.md`][upgrade] (post-[#260][260])
  — the rollback playbook for fleet-wide upgrades.
- [`docs/harness-debug.md`][debug] — the three diagnostic mix tasks.
- [`docs/harness-failure-modes.md`](../harness-failure-modes.md) —
  catalog of failure shapes across mothership ↔ machine ↔ claw ↔
  image. Living document; add an entry after every incident.
- [`docs/healthcheck.md`][healthcheck] — how status is derived from
  L1 + L2 probes.
- [`docs/secrets.md`](../secrets.md) — five-layer defense for keys.
  Read before triaging `CODE RED:` events.
- Issue [#249][#249] — managed-harness lockdown epic
- Issue [#256][#256-fleet] — fleet-mode operating model epic

[#249]: https://github.com/overtonxyz/gbrain/issues/249
