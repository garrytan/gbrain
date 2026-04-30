# Brain debug toolkit

When something's stuck — chat hangs, sidebar shows wrong status,
agent isn't responding — you need to look at **both sides** of the
brain link without remembering container names or volume layouts.

These three mix tasks are the front door. They work for any brain by
id, regardless of which adapter (Docker in dev, Fly in staging/prod)
backs it. Run them from the repo root with `BRAIN=<id>` in the
environment.

## The three tasks

### `mix gbrain.brain.info`

One-shot snapshot: brain row, machine row, derived status (what the
sidebar **should** show), gateway health, recent tasks, active
sessions. Always start here — it usually tells you which side of the
link is broken in 5 seconds.

```
BRAIN=3 mix gbrain.brain.info
```

### `mix gbrain.brain.ask`

Send one agent turn directly to the gateway, bypassing the LiveView
chat UI. If this returns a reply, the brain is fine and the bug is
in the Host's UI/WS plumbing. If it hangs or errors, the brain or
its model provider is the problem.

```
BRAIN=3 mix gbrain.brain.ask "ping — one short sentence"
BRAIN=3 mix gbrain.brain.ask --thinking off "what's the date?"
BRAIN=3 mix gbrain.brain.ask --session-id brain-3 "long form question…"
```

Defaults to `--session-id brain-<id>` (same session the chat UI
uses) and `--thinking minimal`.

### `mix gbrain.brain.exec`

Run any command inside the brain's container. The escape hatch
when info + ask aren't enough.

```
BRAIN=3 mix gbrain.brain.exec openclaw tasks list
BRAIN=3 mix gbrain.brain.exec openclaw sessions --active 30
BRAIN=3 mix gbrain.brain.exec openclaw logs --since 5m
BRAIN=3 mix gbrain.brain.exec ls /data/.openclaw/agents/main/sessions
BRAIN=3 mix gbrain.brain.exec sh -c "tail -50 /data/.openclaw/agents/main/sessions/*.jsonl"
```

Args after the task name go straight to `MachineAdapter.exec/2`
(in dev: `docker exec gbrain-bN <args>`).

### `mix gbrain.brain.tail`

Stream the brain's live activity bus to stdout — chat sends/replies,
chat errors, lifecycle transitions, pairing attempts. Same data the
`/admin/brains/:id/activity` page shows, terminal face. Useful for
agents and CLI users who want to see what's happening *as* it
happens; pair with `mix gbrain.brain.ask` in another terminal.

```
BRAIN=3 mix gbrain.brain.tail
BRAIN=3 mix gbrain.brain.tail --kinds chat_error,lifecycle
BRAIN=3 mix gbrain.brain.tail --limit 10
```

The bus is in-memory PubSub (`GBrain.Brains.AdminBus`) — there's no
historical buffer. Anything emitted before you start tailing is
gone. That's fine; it's an investigative tool, not an audit log.

## Diagnosis flow

When a chat is "thinking" forever:

1. **`mix gbrain.brain.info`** — does the gateway show `OK`? Is
   `last_agent_at` recent? Are there any `running` tasks matching
   what you just asked?
2. **If gateway is healthy and no matching task**: the UI's request
   never reached the gateway. Look at the LiveView side
   (`brain_chat_live.ex`, the operator-role WS, `brain.endpoint_url`).
3. **If gateway has a `running` task that matches**: the brain is
   thinking for real. `mix gbrain.brain.exec openclaw tasks show
   <task-id>` for detail.
4. **If gateway returns errors**: `mix gbrain.brain.exec openclaw
   logs --since 5m` for the gateway's view.
5. **`mix gbrain.brain.ask`** to confirm the brain itself is
   reachable — proves the bug isn't in the agent or model provider.

## Reaching staging / production from your laptop

The tasks above run against whatever brain id you give them — but
they only help if your shell is on the same network as the brain.
In dev that's always true (Docker on localhost). In staging/prod
the brain is a Fly Machine on a private network, so you need to
get inside Fly first:

```
mix gbrain.target.ssh staging          # shell on the mothership
mix gbrain.target.ssh staging -- bin/gbrain remote
                                       # one-shot IEx remsh on the live BEAM
BRAIN=5 mix gbrain.brain.ssh staging   # shell on the brain container
BRAIN=5 mix gbrain.brain.ssh staging -- runuser -u gbrain -- env HOME=/data openclaw gateway health
```

Both `ssh` tasks accept `--` followed by a command for one-shot
exec. The mothership shell is the most useful primitive — once
you're inside it, every `*.internal` hostname resolves and you can
run all the other `gbrain.brain.*` tasks against any tenant brain
without leaving the network. `FLY_ACCESS_TOKEN` is auto-sourced
from `.env`.

### Staging is the only "do whatever" target

Anything that mutates a target — `targets.deploy`, `targets.fly_secrets`,
`gbrain.target.ssh` (interactive shell), `gbrain.brain.ssh`,
`gbrain.runtime.publish` — runs freely against `staging` and refuses
on every other target unless you explicitly opt in. Two equivalent
overrides:

  * `--allow-write` flag on the command line
  * `GBRAIN_ALLOW_WRITE=1` in the env

Read-only tasks (`gbrain.brain.info`, `.ask`, `.tail`, `.netcheck`,
`targets.list` / `info`) run unconditionally, against any target —
the agent can investigate anywhere, mutate only on staging.

The asymmetry is deliberate: agents (Claude Code, ops bots) can
freely poke at staging — break it, restart it, ssh in, redeploy —
without footgun risk. Any other target needs a human-readable
opt-in every time. New targets land defaulting to read-only, which
is the safe direction; we don't have to remember to add them to a
"protected" list.

```
$ mix targets.deploy production
** (Mix) Refusing to run mix targets.deploy (rolls mothership code) against production. ...

$ mix targets.deploy production --allow-write
Deploying target=production via flyctl…
```

## Why it's wrapped in mix tasks (not just `docker exec`)

Two reasons:

- **Adapter-agnostic.** Same commands work in dev and prod once Fly
  exec lands. No `if-docker-then-X-else-Y` in your head.
- **Boundary-clean.** Tasks call `GBrain.Brains.exec/2` (a context
  function), which calls `MachineAdapter.exec/2`. That keeps the
  rule that web/CLI never reaches into `GBrain.Infra` directly.

## When the gateway won't come up at all

If `info` shows the gateway as missing/crashing on a brain that
should be healthy, the symptom is usually one of a small set of
recurring failure modes. See
[`docs/runbooks/brain-runtime-invariants.md`](runbooks/brain-runtime-invariants.md)
— it carries a symptom→cause table covering: `Permission denied`
on `/data/.openclaw/openclaw.json.tmp`, `Missing config` on the
gateway, supervisord `EACCES making dispatchers`, cross-platform
build failures, and post-recovery `:degraded` rows.

## See also

- `mix gbrain.runtime.upgrade BRAIN=<id>` — recreate the container
  on the current image, preserving the volume.
- `mix gbrain.console` — IEx attached to the running dev BEAM. Use
  this when you need to inspect Host-side state (Repo, Oban,
  AgentPresence, LiveView pids).
- `docs/architecture.md` — system design, adapter pattern, lifecycle
  states.
- `docs/runbooks/brain-runtime-invariants.md` — load-bearing rules
  the runtime container must satisfy.
- `docs/plans/brain-health.md` — how presence + DB cache + staleness
  threshold compose into the sidebar pill.
