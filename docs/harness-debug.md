# Harness debug toolkit

When something's stuck — chat hangs, sidebar shows wrong status,
agent isn't responding — you need to look at **both sides** of the
Harness link without remembering container names or volume layouts.

These three mix tasks are the front door. They work for any Harness by
id, regardless of which adapter (Docker in dev, Fly in staging/prod)
backs it. Run them from the repo root with `HARNESS=<id>` in the
environment.

## The three tasks

### `mix gbrain.harness.info`

One-shot snapshot: harness row, machine row, derived status (what the
sidebar **should** show), gateway health, recent tasks, active
sessions. Always start here — it usually tells you which side of the
link is broken in 5 seconds.

```
HARNESS=3 mix gbrain.harness.info
```

### `mix gbrain.harness.ask`

Send one agent turn directly to the gateway, bypassing the LiveView
chat UI. If this returns a reply, the Harness is fine and the bug is
in the Host's UI/WS plumbing. If it hangs or errors, the Harness or
its model provider is the problem.

```
HARNESS=3 mix gbrain.harness.ask "ping — one short sentence"
HARNESS=3 mix gbrain.harness.ask --thinking off "what's the date?"
HARNESS=3 mix gbrain.harness.ask --session-id harness-3 "long form question…"
```

Defaults to `--session-id harness-<id>` (same session the chat UI
uses) and `--thinking minimal`.

### `mix gbrain.harness.exec`

Run any command inside the harness's container. The escape hatch
when info + ask aren't enough.

```
HARNESS=3 mix gbrain.harness.exec openclaw tasks list
HARNESS=3 mix gbrain.harness.exec openclaw sessions --active 30
HARNESS=3 mix gbrain.harness.exec openclaw logs --since 5m
HARNESS=3 mix gbrain.harness.exec ls /data/.openclaw/agents/main/sessions
HARNESS=3 mix gbrain.harness.exec sh -c "tail -50 /data/.openclaw/agents/main/sessions/*.jsonl"
```

Args after the task name go straight to `MachineAdapter.exec/2`
(in dev: `docker exec gbrain-bN <args>`).

### `mix gbrain.harness.tail`

Stream the harness's live activity bus to stdout — chat sends/replies,
chat errors, lifecycle transitions, pairing attempts. Same data the
`/ministry/harnesses/:id/activity` page shows, terminal face. Useful for
agents and CLI users who want to see what's happening *as* it
happens; pair with `mix gbrain.harness.ask` in another terminal.

```
HARNESS=3 mix gbrain.harness.tail
HARNESS=3 mix gbrain.harness.tail --kinds chat_error,lifecycle
HARNESS=3 mix gbrain.harness.tail --limit 10
```

The bus is in-memory PubSub (`GBrain.Harnesses.AdminBus`) — there's no
historical buffer. Anything emitted before you start tailing is
gone. That's fine; it's an investigative tool, not an audit log.

## Diagnosis flow

When a chat is "thinking" forever:

1. **`mix gbrain.harness.info`** — does the gateway show `OK`? Is
   the `harness_health` row's `last_probed_at` recent and `status:
   :healthy`? Are there any `running` tasks matching what you just
   asked?
2. **If gateway is healthy and no matching task**: the UI's request
   never reached the gateway. Look at the LiveView side
   (`harness_chat_live.ex`, the operator-role WS, `harness.machine.endpoint_url`).
3. **If gateway has a `running` task that matches**: the Harness is
   thinking for real. `mix gbrain.harness.exec openclaw tasks show
   <task-id>` for detail.
4. **If gateway returns errors**: `mix gbrain.harness.exec openclaw
   logs --since 5m` for the gateway's view.
5. **`mix gbrain.harness.ask`** to confirm the brain itself is
   reachable — proves the bug isn't in the agent or model provider.

## Reaching staging / production from your laptop

The tasks above run against whatever Harness id you give them — but
they only help if your shell is on the same network as the Harness.
In dev that's always true (Docker on localhost). In staging/prod
the Harness is a Fly Machine on a private network, so you need to
get inside Fly first:

```
mix gbrain.target.ssh staging          # shell on the mothership
mix gbrain.target.ssh staging -- bin/gbrain remote
                                       # one-shot IEx remsh on the live BEAM
HARNESS=5 mix gbrain.harness.ssh staging   # shell on the brain container
HARNESS=5 mix gbrain.harness.ssh staging -- runuser -u gbrain -- env HOME=/data openclaw gateway health
```

Both `ssh` tasks accept `--` followed by a command for one-shot
exec. The mothership shell is the most useful primitive — once
you're inside it, every `*.internal` hostname resolves and you can
run all the other `gbrain.harness.*` tasks against any tenant harness
without leaving the network. `FLY_ACCESS_TOKEN` is auto-sourced
from `.envrc`.

## Why it's wrapped in mix tasks (not just `docker exec`)

Two reasons:

- **Adapter-agnostic.** Same commands work in dev and prod once Fly
  exec lands. No `if-docker-then-X-else-Y` in your head.
- **Boundary-clean.** Tasks call `GBrain.Harnesses.exec/2` (a context
  function), which calls `MachineAdapter.exec/2`. That keeps the
  rule that web/CLI never reaches into `GBrain.Infra` directly.

## When the gateway won't come up at all

If `info` shows the gateway as missing/crashing on a brain that
should be healthy, the symptom is usually one of a small set of
recurring failure modes. See
[`docs/runbooks/harness-runtime-invariants.md`](runbooks/harness-runtime-invariants.md)
— it carries a symptom→cause table covering: `Permission denied`
on `/data/.openclaw/openclaw.json.tmp`, `Missing config` on the
gateway, supervisord `EACCES making dispatchers`, cross-platform
build failures, and post-recovery `:degraded` rows.

## See also

- `mix gbrain.runtime.upgrade HARNESS=<id>` — recreate the container
  on the current image, preserving the volume.
- `mix gbrain.console` — IEx attached to the running dev BEAM. Use
  this when you need to inspect Host-side state (Repo, Oban,
  HealthMonitor, LiveView pids).
- `docs/architecture.md` — system design, adapter pattern, lifecycle
  states.
- `docs/runbooks/harness-runtime-invariants.md` — load-bearing rules
  the runtime container must satisfy.
- `docs/healthcheck.md` — how the L1 + L2 probes derive the sidebar
  status pill, and the four distinct status fields they touch.
