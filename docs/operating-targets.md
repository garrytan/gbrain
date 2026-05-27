# Operating remote targets (Fly/Docker)

When an agent (or a human) reaches across the network to a deployed
target — staging, production, future canaries — four rules apply.

## Rule 0a. Production deploys ride CI. Merge to `main` + green CI = automatic deploy.

The `deploy-production` workflow has a `workflow_run` trigger that
fires the moment the CI workflow completes successfully on a
main-branch commit. Hard gates (compile, test, schema-drift,
schema-audit, migrations, secret scan, …) live inside CI; if any
fails, CI's conclusion isn't `success` and the auto-deploy never
starts. A red CI on `main` parks gbrain.io on the previous deploy
until the next green commit lands.

The corollary: "is this safe to ship to gbrain.io?" reduces to "is
this safe to merge to main?" Anything you'd want a human to think
twice about before deploying needs to be caught at the merge gate
(CI checks, schema-drift, review on the PR) — not after.

### The break-glass: `workflow_dispatch`

Same workflow exposes a manual button for cases the auto path
doesn't cover:

- You're on the road and need to ship a fix from your phone.
- A transient Fly API failure killed the auto-deploy; you want to
  re-fire on the same SHA without a new merge.
- You want to ship out-of-band — say, redeploy `main` after rotating
  a secret in Fly without touching the code.

```sh
gh workflow run deploy-production -f reason="<one-line why>"
# or use the "Run workflow" button under the Actions tab
```

Deploy mechanics are identical to the auto path —
`fly deploy --remote-only` against `targets/production/fly.toml`,
release_command runs migrations, health checks gate the rolling
update. The manual path doesn't bypass safety; it just bypasses the
*trigger*.

### What still applies

- **Staging stays push-freely.** `./gb staging fly deploy` whenever
  you want — staging is the iteration target.
- **Deploys go through CI, not your laptop.** The production Fly
  token lives as a GitHub repo secret. The only time you should run
  `./gb production fly deploy` from your laptop is for an active
  incident where waiting for CI would extend the outage.
- **Pushing to `main` is the deploy.** No more "land it and I'll
  deploy later." If you don't want the world to see something yet,
  don't merge it.

## Rule 0a-1. Closed targets need a gate-bypass token for anonymous access.

When a target's manifest has `:closed` in its `gates:` list (currently
staging), the marketing site walls anonymous traffic at `/closed`.
Allow-listed signed-in users pass through. Everyone else — headless
agents, AI-driven browser tests, partners outside the allow-list —
needs a short-lived JWT minted from the target's `gate_secret`:

```
TARGET=staging TTL=15m LABEL=cypress-tests mix gbrain.gate.mint
```

Outputs the token + usage examples. Present it via the `X-Gate-Token`
HTTP header (headless agents) or the POST `/gate/punch` page (human
paste-and-submit, sets a signed cookie). **Never via URL query param**
— URL params leak into browser history, server access logs, and
`Referer:` chains, so the gate deliberately ignores `?gate_token=…`.

**The gate's max-TTL is the policy, not the token's claim.** A token
signed for 6h presented to a 30m gate is rejected — bounds blast
radius when a `gate_secret` leaks. The current cap is 30 min.

Full walkthrough lives in the `staging-access` skill
(`.claude/skills/staging-access/SKILL.md`). Implementation in
`GBrain.Gates.Token` + `GBrainWeb.Gates.Closed`.

## Rule 0b. Per-target credentials live in two places.

- **`.envrc` at the repo root** (gitignored, direnv-format bash)
  holds the per-developer Fly tokens, namespaced as
  `<UPPER_TARGET>_FLY_ACCESS_TOKEN`: `STAGING_FLY_ACCESS_TOKEN`,
  `PRODUCTION_FLY_ACCESS_TOKEN`. Each developer mints their own.
  See `.envrc.example` for the template; copy it to `.envrc` and
  `direnv allow .` (or use `./gb` which loads `.envrc` itself).

- **`targets/<target>/public.env`** (committed) holds **shared,
  non-secret** per-target config — currently just `FLY_ORG`
  (`gbrain` for staging, `gbrain-production` for production). One org
  per env is a **networking** boundary, not a billing one: a Fly org is
  a private network, so staging and production are on disjoint 6PN
  networks and can't reach each other internally. Full rationale in
  [fly.md → Organization & access](fly.md).

The `./gb <target> ...` dispatcher (script at the repo root) loads
both files, exports `FLY_ACCESS_TOKEN` from the namespaced var, and
execs whatever you pass:

```sh
./gb staging                            # subshell with env loaded (yellow prompt)
./gb production fly deploy              # one-shot, --config auto-injected
./gb production mix gbrain.harness.ssh HARNESS=42
./gb setup staging                      # one-time per dev: mints a Fly token,
                                        # writes to .envrc
```

The `--config targets/<target>/fly.toml` injection is automatic for
**app-scoped** flyctl subcommands (`deploy`, `status`, `logs`, `ssh`,
`secrets`, `scale`, `machine`, …). **Org-scoped** subcommands (`apps
create`, `mpg`, `tokens`, `orgs`, `wireguard`, …) reject `--config`
and the dispatcher correctly skips it for them. Add new org-scoped
subcommands to the carve-out in `gb` if flyctl introduces them.

`./gb setup` runs `flyctl tokens create deploy --org <org>` — a
**deploy-scoped** token bound to the target's Fly app. Sufficient for
`fly deploy`, app status, machine ops, secrets management on that
app. **Not** sufficient for org-wide operations like pushing to the
runtime image registry (`registry.fly.io/gbrain-runtime-*`) — those
need an org-level token. Mint one ad-hoc via
`flyctl tokens create org --org <org> --name <name>` and stash as
`<UPPER_TARGET>_FLY_ACCESS_TOKEN` if you need the broader scope, or
push to main and let CI handle the runtime image publish (the org
token lives as a GitHub repo secret on the CI side).

`mix targets.*` and `mix gbrain.*` tasks invoked **directly** (without
`./gb`) also work — `GBrain.Targets.CLI.ensure_fly_token!/0` reads
the namespaced var from `.envrc` based on the target arg the task
already takes. The target-specific token always wins over an
inherited bare `FLY_ACCESS_TOKEN` from the parent shell, so a
`./gb staging` session left open won't cross-contaminate a
subsequent `./gb production` invocation.

With direnv installed (`brew install direnv` + `direnv allow .` once),
the `./` prefix vanishes — `gb staging deploy` works from anywhere in
the repo. Without direnv, `./gb` always works.

## Rule 1. Use `./gb` for fly, mix tasks for Elixir work.

Don't reach for raw `flyctl` from a script or a tool without env
loaded. Two officially-supported paths:

- **`./gb <target> <cmd>`** for anything that's just running flyctl
  (deploys, status, logs, secrets list). `./gb` loads the per-target
  env, auto-injects `--config` for `fly`/`flyctl`, and execs your
  command. Subshell mode (`./gb <target>` with no further args) drops
  you into a colored prompt for repeated invocations.

- **mix tasks** for genuine Elixir work that happens to touch a
  target — `mix gbrain.harness.ssh` (looks up the harness's tenant
  app by id, then SSHes), `mix gbrain.harness.tail` (tails the
  activity bus), `mix gbrain.runtime.publish` (builds + pushes runtime
  images), `mix targets.fly_secrets` (reads the encrypted secrets
  file, then pipes to `fly secrets import`). These wrap flyctl
  through `GBrain.Targets.CLI.flyctl!/2`, which loads the
  per-target token via `ensure_fly_token!/0` and enables the
  WireGuard WS fallback so SSH works on networks that block raw UDP.

Don't wrap flyctl as a mix task just to load env — that's `./gb`'s
job. Reaching for naked `flyctl` from the shell trips on missing
`--config` and on "tunnel unavailable" errors. Either route above
has paid those costs already.

When you add a new target-touching mix task, route through `flyctl!/2`
with `tunnel: true` if it speaks to 6PN.

### Inspecting a running BEAM with observer_cli

When a target's process tree is misbehaving — wedged GenServer, growing mailbox, memory creep — grep + log timestamps aren't enough. Attach `:observer_cli` to the live BEAM instead:

```sh
./gb staging fly ssh console                  # SSH into the mothership container
bin/gbrain remote                             # IEx attached to the live BEAM
iex> :observer_cli.start()                    # terminal-based observer UI
```

`:observer_cli` ships as a runtime dep (not `only: [:dev, :test]`) so it's available in deployed releases. Same recipe works for production — but per Rule 0a, only when explicitly asked. Press `q` to detach without taking the BEAM with you.

For one-off queries that don't justify a full observer session (process count by initial call, memory hogs, binary leaks), use `:recon` from the same IEx session:

```elixir
iex> :recon.proc_count(:memory, 10)           # top 10 by memory
iex> :recon.proc_count(:message_queue_len, 10) # top 10 by mailbox depth
iex> :recon.bin_leak(10)                      # 10 worst refc-binary hoarders
```

## Rule 2. Compute layer ≠ agent-protocol layer. Use the contexts.

A Harness is two orthogonal axes (also enforced by `:boundary`):

- **Compute** — Docker locally, Fly Machine on staging/prod. Hidden
  behind `GBrain.Machines` + `GBrain.Infra.MachineAdapter`.
- **Agent protocol** — OpenClaw today, Hermes tomorrow. Hidden
  behind `GBrain.Harnesses.OpenClaw` / future `GBrain.Harnesses.Hermes`, dispatched
  through `GBrain.AgentControl.client_for/1`.

Tools that touch a Harness go through `Harnesses.*` context functions
(`Harnesses.exec/2`, `Harnesses.list_skills/1`, `Harnesses.chat/2`). Don't
shell out to `docker exec` or `flyctl ssh -C 'openclaw …'` from a
new mix task — the existing `Harnesses` API already routes the call
to the right adapter, threads tenant safety opts, and logs to the
activity bus. If the function you need doesn't exist on `Harnesses`,
add it; don't bypass.

The `:boundary` rule that backs this: `GBrain.Harnesses.OpenClaw.*`
lives inside the `GBrain.Harnesses` boundary, whose `deps:` exclude
`GBrain.Infra`. Any direct call from the protocol layer into a
compute adapter fails `mix compile --warnings-as-errors`. Same rule
will apply to `GBrain.Harnesses.Hermes` when it lands as a sibling.
