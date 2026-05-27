# Runbook: harness runtime invariants

Hard-won rules the harness runtime container has to satisfy. Each
one was a multi-hour outage at some point. Skim before changing
anything under `docker/runtimes/<id>/` or the mothership's
container-exec code path.

If you hit a symptom listed under [Common failure shapes](#common-failure-shapes),
jump there first.

## Runtime layout: v1 vs v2

Two substrates coexist (issue #263, cut 2026-05-27):

**v1 (legacy):** Single `gbrain` user (uid 1001). All state under
`/data` (root). Everything runs as gbrain. Existing brains
provisioned before the cut stay on v1 until they're naturally
recreated. Mothership exec wraps in `runuser -u gbrain`.

**v2 (current):** Three users — `root`, `platform` (uid 1001,
mothership identity), `tenant` (uid 1002, customer/agent). State split:

  * `/data` — root:root 0755 (mount root, no writes)
  * `/data/platform/` — platform:platform 0750 (mothership-owned)
  * `/data/tenant/` — tenant:tenant 0700 (customer/agent)

Newly-provisioned brains boot on v2. Sudoers lets `platform` sudo to
root (rare) or tenant (common); `tenant` cannot escalate.

**Detection:** `GBrain.Machines.runtime_layout/1` reads
`machine.image_ref` against the `:runtime_layout_v2_image_refs`
config patterns. Default in `config/config.exs` recognizes the
locally-built `gbrain-runtime-openclaw:dev` tag; per-target config
appends digests published via `mix gbrain.runtime.publish` for new
brains to be detected as v2.

**`exec/3` identity:** Default is `:platform` on v2 brains, `:gbrain`
on v1. Override with `as:` opt:

```elixir
Harnesses.exec(harness, ["cat", "/data/platform/brain-metadata.json"])  # :platform on v2
Harnesses.exec(harness, ["openclaw", "gateway", "health"], as: :tenant) # tenant identity
```

The `:gbrain` user remains in v2 images as an alias for the tenant
uid (1002) so any pre-cut SSH/exec session that hardcoded the name
still lands on real files. Removed in a follow-up PR once the gbrain
code path is dead.

## The invariants

### 1. uid parity between supervised workload and remote-exec

The mothership invokes commands inside the brain container constantly:
readiness probes (`openclaw gateway health`), pairing approvals
(`device.pair.approve`), hosted-mode recipe dispatch, debugging
mix tasks. **Every one of those must run as a uid that won't conflict
with the supervised workload.**

On v1 brains: the supervised workload runs as `gbrain` (uid 1001).
Every remote-exec must also run as `gbrain` (or it leaves root-owned
files the gbrain workload can't touch on next restart).

On v2 brains: the supervised workload runs as `tenant` (uid 1002).
The mothership's *default* identity is `platform` (uid 1001 — distinct
user, distinct ownership boundary). Tenant-state writes from the
mothership go through `Harnesses.exec(h, cmd, as: :tenant)` so the
sudoer's `platform → tenant` rule kicks in and the file lands with
tenant ownership.

If the mothership's `docker exec` / Fly `/exec` runs as the
container's default user (root in our image — entrypoint stays
root for the volume chown + supervisord), it leaves
**root-owned writes on the persistent volume** that the supervised
workload can't touch on the next restart. Concretely on either
substrate: openclaw, on first run, mints its device identity at
`<HOME>/.openclaw/identity/`; if that runs as root, every subsequent
non-root attempt to write `<HOME>/.openclaw/openclaw.json` fails
with EACCES, the gateway crashloops on `Missing config`, and the
brain wedges.

**How we enforce it:**

  * `Adapters.Docker.exec/3` accepts `as: :platform | :tenant | :root | :gbrain`
    and emits `docker exec --user <name> --env HOME=<dir> …`.
  * `Adapters.Fly.exec/3` wraps the argv in
    `runuser -u <name> -- env HOME=<dir> …` (Fly's Machines API has
    no native `user` field).
  * `[program:openclaw-gateway]`, `[program:postgres]`, `[program:autopilot]`
    in `supervisord.conf` set `user=tenant` on v2 (`user=gbrain` on v1).
  * Unit tests pin both adapters' wrapping for every identity.
  * `Machines.exec/3` picks the right default per machine
    (`runtime_layout/1` → `:platform` on v2, `:gbrain` on v1).

If you add another exec entry point (a new mix task, a recipe
helper, a debug tool), thread it through `Harnesses.exec/2` so the
adapter wrapper applies. Don't shell out to `docker exec` from
arbitrary code — that's the kind of one-off that forgets the
flag.

### 2. supervisord runs as **root**; per-program user=tenant (v2) / user=gbrain (v1)

We tried supervisord-as-non-root to align the parent and children.
That wedged on Fly's init: when supervisord-as-tenant tries to
make stdout/stderr dispatchers for `openclaw-gateway` it gets
EACCES, even with `chmod 666 /dev/stdout` in the entrypoint.

The Fly init opens fds 1/2 owned-by-root with mode 0600;
supervisord-as-non-root can `write` to its inherited stdout (an fd
it owns) but can't `open` `/dev/stdout` by path when wrapping a
child program's output dispatcher. Parent-as-root sidesteps the
whole class of "what perm does this fd need" bugs.

**Defense-in-depth still holds at the workload layer.** supervisord
itself doesn't run agent code; it orchestrates. The actual workload
(openclaw, gbrain, hosted-mode recipes) runs as the tenant user via
per-program `user=tenant` on v2 (`user=gbrain` on v1). An LLM
jailbreak or a supply-chain compromise in openclaw / our plugin can
mutate tenant-owned files but not /etc, /usr/lib, /opt, the
entrypoint, supervisord's config, or — on v2 — the platform-owned
`/data/platform/` subdirectory.

### 3. `runuser -u <user>` resets HOME — set it explicitly

`runuser -u <user> -- bash <<HEREDOC` resets HOME to the user's
`/etc/passwd` entry (e.g. `/home/tenant`), not the Dockerfile's
`ENV HOME=…`. On v2 brains `/home/<user>` is a symlink to
`/data/<user>` so the writes still land in the right place — but
the symlink trick is fragile (any tool that resolves the realpath
sees a different value than what `cat /etc/passwd` shows). On v1
brains HOME defaults to `/home/gbrain` (no symlink) so configs
land off-volume; the supervised gateway with `HOME=/data` then
finds no config and crashloops on `Missing config`.

The entrypoint's tenant-phase block must:

```bash
runuser -u tenant -- bash <<'TENANT_PHASE'
set -euo pipefail
export HOME=/data/tenant   # don't trust runuser's HOME default
...
TENANT_PHASE
```

**Same trap on the mothership side.** `Adapters.Fly.wrap_exec/2`
forces HOME for every identity:

```elixir
# v2
["runuser", "-u", "platform", "--", "env", "HOME=/data/platform"] ++ cmd
["runuser", "-u", "tenant",   "--", "env", "HOME=/data/tenant"]   ++ cmd
# v1 (legacy)
["runuser", "-u", "gbrain",   "--", "env", "HOME=/data"]          ++ cmd
```

Symptom of forgetting: every readiness probe / debug exec returns
`unauthorized: gateway token missing (set gateway.remote.token to
match gateway.auth.token)` even when the gateway is healthy. The
mothership reads that as `:gateway_readiness_timeout` and the brain
gets marked degraded for no good reason. **Don't drop `env HOME=…`
from the wrapper. Tests assert on its presence for every identity.**

### 4. The volume gets chowned at every boot

Fly mounts the tenant volume with uid 0; even on subsequent
restarts the mountpoint can drift. The entrypoint's first
non-validation step on v2:

```bash
chown root:root /data && chmod 755 /data
install -d -o platform -g platform -m 750 /data/platform
install -d -o tenant   -g tenant   -m 700 /data/tenant
```

`install -d` is mkdir-or-update — it sets mode+owner without
touching existing contents, so re-runs are safe over tenant data.
Idempotent. Cheap. **Don't skip it on "warm" boots** — sometimes
a Fly volume rehydrates with stale perms and the container
silently can't write its own home.

On v1 this is a single `chown -R gbrain:gbrain /data`.

### 5. Cross-platform builds use buildx with `--load`

The legacy Docker builder fails partway through multi-stage
cross-builds on Apple Silicon:

```
Step 11/22 : COPY ... /opt/...
failed to get destination image "sha256:...": image with reference
sha256:... was found but does not provide the specified platform (linux/amd64)
```

Cause: the legacy builder doesn't tag intermediate images with
platform-aware manifest lists, so the next step's platform-aware
lookup misses.

**`mix gbrain.runtime.publish` switches to `docker buildx build
--load` when a `--platform` flag is set.** `--load` puts the
result in the local docker store so the subsequent `docker push`
finds it. The dev `mix gbrain.runtime.build` (no platform) still
uses plain `docker build` for arm64 native.

Buildx must be installed and registered as a Docker plugin:

```bash
brew install docker-buildx
mkdir -p ~/.docker/cli-plugins
ln -sf /opt/homebrew/opt/docker-buildx/bin/docker-buildx \
       ~/.docker/cli-plugins/docker-buildx
```

CI's runner has buildx out of the box.

### 6. Pre-created Docker volumes don't auto-init from the image

`docker volume create X` followed by `docker run -v X:/data ...`
gives you an **empty, root-owned** /data inside the container.
It does **not** copy the image's `/data` contents (which the
Dockerfile chowned to gbrain). That's a Docker behavior we have
to work around in the entrypoint (invariant 4 — chown on every
boot).

If you find yourself relying on "the volume came pre-populated
with gbrain perms," double-check whether it's a fresh
`docker volume create` (root-owned) or an auto-created volume
(image-init'd, gbrain-owned). The Docker adapter pre-creates;
the entrypoint chowns. Don't change either half without checking
the other.

### 7. Outer container IS the sandbox; openclaw's tool policy is the agent-permission fence (openclaw runtime)

The openclaw runtime has three knobs for "what can the LLM
actually do." We use exactly one of them:

  * **`agents.defaults.sandbox.mode = "off"`** — openclaw's inner
    docker-backed sandbox runs each tool call in a sub-container.
    On Fly that would mean Docker-in-Docker; on our dev Docker
    adapter it would mean the host's socket inside the container.
    Both add gnarly setup + a new attack surface. The **outer Fly
    machine** (or dev Docker container) is already a per-tenant
    isolation boundary; we lean on that.
  * **`tools.profile = "minimal"` +
    `tools.alsoAllow = [group:fs, group:web, group:runtime,
    group:sessions, group:memory]` +
    `tools.deny = []`** — openclaw's tool-policy layer is the
    actual fence on what the LLM can call. Start from `minimal`
    (its tightest built-in profile), then add the groups we need.
    `deny` always wins and is reserved for explicit exclusions as
    they come up.
  * **`tools.elevated.enabled = false`** — exec-from-sandbox
    escape hatch. Meaningless with sandbox off; disabled so an
    LLM can't try to invoke it.

The Elixir source of truth for this shape is
`GBrain.Harnesses.OpenClaw.Policy`. The on-disk write happens in
`docker/runtimes/openclaw/entrypoint.sh`'s jq block. A test
(`test/gbrain/harnesses/open_claw/policy_test.exs`) pins the
two against each other so an entrypoint drift without a Policy
update (or vice versa) fails the build.

**`tools.alsoAllow` is OVERRIDE, not MERGE, across scopes** —
verified against openclaw 2026.5.26 main. From
`src/agents/pi-tools.policy.ts`:

```ts
const explicitProfileAlsoAllow =
  resolveExplicitProfileAlsoAllow(agentTools)
    ?? resolveExplicitProfileAlsoAllow(globalTools);
```

If a tenant sets `agents.list[N].tools.alsoAllow`, the
mothership's global `tools.alsoAllow` is replaced for that
agent's profile-stage filter — the mothership's group adds are
LOST for that agent. `tools.allow` flows through as a separate
pipeline step and does intersect properly, so the practical
workaround is: tenants extend via per-agent `tools.allow`
(intersection), never via per-agent `tools.alsoAllow`
(override). Document a tenant-facing recipe if/when this comes
up; no live tenant uses per-agent alsoAllow today.

### 8. `openclaw security audit --fix --json` runs at boot (openclaw runtime)

`entrypoint.sh` runs the audit after the config write and emits
the JSON wrapped in sentinel lines
(`GBRAIN_SECURITY_AUDIT_JSON BEGIN/END`). Mothership-side code
in `GBrain.Harnesses.OpenClaw.SecurityAudit` lifts the JSON out
of captured boot output; the generic
`GBrain.HarnessControl.SecurityAudit.record_boot_audit/3`
inserts findings into `harness_security_findings`.

`--fix` is **narrow** (verified against openclaw 2026.5.26):

  * tightens perms on credentials / auth-profiles / session
    files (chmod)
  * flips `channels.*.groupPolicy="open"` → `"allowlist"`
  * sets `logging.redactSensitive` from `"off"` to `"tools"`

It does NOT rotate tokens, disable tools, change gateway
bind/auth, remove plugins, or anything else that mutates intent.
Findings the audit can't auto-fix get `outcome: :requires_action`
in the findings table — those are the rows an operator needs to
look at.

The audit MUST NOT wedge the boot. If it crashes (e.g. an
upstream openclaw version emits malformed JSON), the entrypoint
swallows the failure and continues; we'd rather boot without an
audit row than refuse to boot at all. A missing audit row for a
booting brain is itself a signal mothership can use later.

### 9. Plugin allowlist split via sudo wrapper (openclaw runtime)

openclaw's `plugins.allow` is a single global list — no per-scope
split (unlike `tools.alsoAllow`, which has per-agent scopes).
Tenant + mothership entries would collide if both wrote to the
same list directly.

The wrapper script `/usr/local/bin/openclaw-allowlist-add`
(source: `docker/runtimes/openclaw/openclaw-allowlist-add`) gives
tenants a narrow capability:

```bash
sudo -u gbrain openclaw-allowlist-add my-plugin
```

The wrapper:

  * validates the plugin name shape (`^[a-z0-9][a-z0-9._-]*$`)
  * refuses to shadow a mothership-managed name (`acpx`,
    `openclaw-to-gbrain-host` today)
  * confirms the plugin directory physically exists under
    `$HOME/.openclaw/plugins/<name>/`
  * appends the name to `$HOME/.openclaw/tenant-allowlist-additions.txt`
    (idempotent)

The entrypoint reads that file on the next boot, dedupes, and
unions it with the mothership-managed list before writing
`plugins.allow`. The sudoers entry
(`/etc/sudoers.d/openclaw-allowlist-add`) is pinned to the
absolute path of the wrapper so a tenant `PATH` shim can't
redirect it.

**Do not widen the sudoers entry.** Every additional callable
is a tenant escape vector. Keep the wrapper the only program
the tenant can invoke via sudo.
### 10. Kernel posture is per-runtime, defined empirically (#253)

The runtime container drops every Linux capability we don't
actually need, applies the Docker default seccomp profile, and
intent-marks `/opt` as image-baked read-only. Defense-in-depth
under the workload uid + openclaw tool policy + image-baked
`/opt`: if an LLM jailbreak or supply-chain compromise gets
code-execution-as-gbrain, the kernel still says no to syscalls
the workload never had any reason to make.

**Where the policy lives:** `lib/gbrain/infra/kernel_posture.ex`.
One `posture/0` map per runtime id. The Docker adapter applies it
via `--cap-drop` / `--cap-add` flags; the Fly adapter resolves it
into `build_create_machine_body/2` (documented no-op on the wire
today — the Machines API doesn't expose the field; the workload-
uid + image-side guarantees carry the contract until Fly lights up
the knob).

**openclaw's minimum cap set** (empirically discovered 2026-05-27;
`gbrain-runtime-openclaw:dev` under `docker run --cap-drop=ALL`,
adding back what failed next):

  * `CHOWN` — entrypoint's `chown -R gbrain:gbrain /data` on every
    boot (Fly volume rehydrates root-owned; idempotent chown is
    invariant #4).
  * `SETUID` + `SETGID` — entrypoint's `runuser -u gbrain --` for
    the bootstrap phase, plus mothership exec wrapping
    (`Adapters.Fly.wrap_exec_as_gbrain/1`, `Adapters.Docker.exec`'s
    `--user gbrain`).
  * `KILL` — supervisord (root) signaling gbrain-uid child programs
    on restart/HUP. Without this, every supervised restart raises
    `PermissionError: [Errno 1]` and the container wedges.
  * `DAC_READ_SEARCH` — entrypoint's chown of mode-0700 dirs the
    gbrain user already owns (postgres's `$HOME/.gbrain/pg/`).
    Without this, warm-boot chown fails with `cannot read directory
    '/data/.gbrain/pg': Permission denied`.

**Discovery loop** when adding a new daemon to the runtime, or when
"operation not permitted" lands in Sentry after a deploy:

```bash
# 1. Boot with the current allow-list (whatever's in
#    lib/gbrain/infra/kernel_posture.ex right now).
docker run --rm -it \
  --cap-drop=ALL \
  --cap-add=CHOWN --cap-add=SETUID --cap-add=SETGID \
  --cap-add=KILL --cap-add=DAC_READ_SEARCH \
  -e GATEWAY_AUTH_TOKEN=test \
  -e ANTHROPIC_API_KEY=sk-ant-fake \
  -e OPENAI_API_KEY=sk-fake \
  -v $(docker volume create cap-test):/data \
  gbrain-runtime-openclaw:dev

# 2. If the boot fails with "Operation not permitted" or
#    "Permission denied" against an obvious syscall, add the
#    matching cap and re-run. capabilities(7) names them:
#    CHOWN, DAC_OVERRIDE, DAC_READ_SEARCH, FOWNER, FSETID, KILL,
#    SETGID, SETUID, SETPCAP, LINUX_IMMUTABLE, NET_BIND_SERVICE,
#    NET_BROADCAST, NET_ADMIN, NET_RAW, IPC_LOCK, IPC_OWNER,
#    SYS_MODULE, SYS_RAWIO, SYS_CHROOT, SYS_PTRACE, SYS_PACCT,
#    SYS_ADMIN, SYS_BOOT, SYS_NICE, SYS_RESOURCE, SYS_TIME,
#    SYS_TTY_CONFIG, MKNOD, LEASE, AUDIT_WRITE, AUDIT_CONTROL,
#    SETFCAP, MAC_OVERRIDE, MAC_ADMIN, SYSLOG, WAKE_ALARM,
#    BLOCK_SUSPEND, AUDIT_READ, PERFMON, BPF, CHECKPOINT_RESTORE.

# 3. Confirm warm boot too — `docker restart cap-test-container`
#    exercises a different code path (supervisord signaling the
#    in-flight children, which needs KILL).

# 4. Update lib/gbrain/infra/kernel_posture.ex's @openclaw with
#    the new cap + a one-line "what operation needs it" comment.
#    Add a row to the docker_test.exs cap-set assertion.
#    Re-run `mix test test/gbrain/infra/`.
```

**Hermes / future runtimes:** repeat the discovery from a clean
`--cap-drop=ALL` boot. Same module pattern (`@hermes`), per-runtime
clause in `for_runtime!/1`.

## Common failure shapes

| Symptom | Likely cause | Fix |
|---|---|---|
| `bash: line N: /data/.openclaw/openclaw.json.tmp: Permission denied` in entrypoint logs | Some root-uid code created `/data/.openclaw` before the runuser block reached its `mkdir`. Usually the readiness probe via root `docker exec`. | Make sure all exec callers go through `Harnesses.exec/2` (adapter applies the gbrain wrap). Audit any direct `System.cmd("docker", ["exec", ...])`. |
| Gateway crashes on `Missing config. Run openclaw setup or set gateway.mode=local` | Configs landed in `/home/gbrain/.openclaw/` instead of `/data/.openclaw/`. | Confirm `export HOME=/data` is at the top of the runuser heredoc in entrypoint.sh. |
| `spawnerr: unknown error making dispatchers for 'openclaw-gateway': EACCES` from supervisord | supervisord is running as gbrain and can't open log fds. | `supervisord.conf`: remove `user=gbrain` from `[supervisord]`; keep `user=gbrain` on each `[program:*]`. |
| `image with reference sha256:... was found but does not provide the specified platform` mid-build | Legacy Docker builder doing cross-platform multi-stage. | `docker buildx` must be installed; `mix gbrain.runtime.publish` will use `buildx build --load` automatically when `--platform` is set. |
| Brains 1-N stuck in `:degraded` after recovery; chat works | `recover_runtime` → `recreate_machine` → `ensure_paired` retried with a stale `requestId`, marked degraded post-stamp even though the container is actually fine. | **Self-healing within one HealthMonitor tick** — the next successful `/healthz` probe writes `harness_health.status = :healthy` and broadcasts on the per-machine PubSub topic, which `derive_status/2` picks up. If you need it sooner, call `Harnesses.Lifecycle.mark_running/2`. The deeper fix is still "skip ensure_paired on fresh-pair successes" in `do_recreate`. |
| Brain stuck in `:provisioning` after a runtime image bump | The provisioned machine is using an old image digest (Fly resolves `:latest` once at provision time, then pins the digest). | `Brains.recover_runtime/1` — destroys + recreates with the current image. Volume is preserved. |
| `recover_runtime` fails with `does not provide the specified platform` or "Exec format error (os error 8)" mid-boot for an existing brain | The image we pushed was built for the wrong CPU. Most often: a dev `mix gbrain.runtime.build` (native arm64 on Apple Silicon) was tagged and pushed by mistake, OR the publish pipeline forgot the `--platform linux/amd64` flag. | `mix gbrain.runtime.publish` always pins `linux/amd64` internally — re-run it. Then re-recover the brain. **Don't skip a failing brain in a batch** — recover the rest, document the failure in a transition row (`Lifecycle.log_event` with the inspect'd reason), and come back to it. The point is to surface the failure, not paper over it. |
| `openclaw-gateway` in a restart loop; gateway logs show `Config invalid … models.providers.<id>.models.N.name: Invalid input: expected string, received undefined`. Knock-on: port 18790 (notes plugin) never binds because the plugin is hosted in the crashing gateway; `/workspace/harnesses/<id>/notes` returns `{:transport, :closed}`. | `entrypoint.sh` writes `models.providers.anthropic-via-mothership.models` with `{"id": "..."}`. A newer openclaw release tightened the schema to require `name` on each entry. The mothership-controlled config drifts away from the runtime-image's validator without anyone telling the mothership. | Update the entrypoint's `jq` block to emit `{"name": "claude-haiku-4-5-20251001"}` (and the second entry). Rebuild + publish the runtime image. Re-provision affected harnesses (`Harnesses.recreate_machine`). **Sentinel for class:** any mothership-controlled config write (this jq block, `auth-profiles.json`, `openclaw mcp set`) has zero contract checks against the openclaw release we shipped. See [docs/openclaw-protocol.md](../openclaw-protocol.md) for the protocol pin; the config schema needs the same treatment. |
| Chat in a working brain returns `Anthropic Messages transport requires a positive maxTokens value for anthropic-via-mothership/<model>` and no upstream call is recorded in `inference_usage` (the throw happens inside openclaw before the proxy is hit). All brains booted on the affected image are dead the same way. | Same class as the `name` field above. `entrypoint.sh` writes the custom-provider model entries without `maxTokens`. openclaw >= 2026.4.14 (`src/agents/anthropic-transport-stream.ts`, [PR 66664](https://github.com/garrytan/openclaw/pull/66664)) replaced a silent `max_tokens: 0` fallback with a hard throw when `model.maxTokens` is missing or 0. `applyModelDefaults` would have stamped 8192, but the transport reads `model.maxTokens` from a pre-materialization path on this code route, so the default never lands. | In-place: `jq` the file to add `{contextWindow: 200000, maxTokens: <N>}` to each model under `.models.providers."anthropic-via-mothership".models`, then `kill` the openclaw pid so supervisord restarts it. Forward-fix: stamp `contextWindow` + `maxTokens` explicitly in `entrypoint.sh`'s jq block — same fix shape as the `name`-field incident. Reboot or `Harnesses.recreate_machine` to re-run the entrypoint. |
| `mix gbrain.fleet.upgrade` halted at wave N with regressed machines, or a wave's smoke (`mix gbrain.harness.smoke HARNESS=<id>`, #265) failed after the canary or first wave landed. Some tenants are now wedged on the new image. | A bad runtime image — bad entrypoint, missing config, schema regression — shipped to part of the fleet before regression surfaced. Halt-on-regression caught it; the rest of the fleet is untouched, but the rolled-bad subset needs to come back. | Don't re-run `mix gbrain.fleet.upgrade` — the plan pin is still the bad image. Follow [`runtime-upgrade.md`](runtime-upgrade.md): scope the affected set via `machines.image_ref`, then either per-brain rollback (canary / small blast) or `git revert` the plan PR + re-pin affected entitlements + re-roll (multi-wave blast). Volume is preserved across recreates; data recovery is usually a no-op because boot-time failures don't touch `/data`. |
| Smoke (`mix gbrain.harness.smoke HARNESS=N`) exits non-zero on a single brain outside an upgrade context — key rotation, runtime image bump, or routine spot-check. | The stack is broken end-to-end on that brain. The exact failing step is in the smoke output (`health` / `config_parse` / `inference_fire` / `inference_row`). | Diagnose the failing step: `mix gbrain.harness.info`, `mix gbrain.harness.tail`, `mix gbrain.harness.compute`. `health` → container down or gateway crashed; `config_parse` → entrypoint produced broken JSON; `inference_fire` → openclaw CLI crashed or hung; `inference_row` → proxy/Anthropic rejected. |
| Agent-modified gbrain source persists across container restart (e.g. `bun run /opt/gbrain/src/cli.ts` shows behavior that doesn't match the image's git SHA; or a tool_use wrote to `/opt/gbrain/*` and it stuck). | `/opt/gbrain` is chowned to a non-root user in `docker/runtimes/openclaw/Dockerfile`, violating the three-tier contract in the header (System tier must stay root-owned). `bun install` ran as root and produced root-owned files; a later `chown -R gbrain:gbrain /opt/gbrain` made the whole tree user-writable, so any tenant-side write sticks until the image is rebaked. | Drop `/opt/gbrain` from the chown line in the Dockerfile, rebuild + republish the runtime image, recreate affected brains (`Harnesses.recreate_machine` — volume is preserved). Verify post-fix: exec in as gbrain/tenant and `touch /opt/gbrain/test` should fail with EACCES. See #250 for the original fix; the header comment block in the Dockerfile names the contract. |
| `chown: changing ownership of '/data': Operation not permitted` in entrypoint logs, container exits 1 before supervisord starts. OR `runuser: cannot set groups: Operation not permitted` after entrypoint chown succeeds. OR supervisord logs `unknown problem killing openclaw-gateway (NNN): PermissionError: [Errno 1] Operation not permitted` on every warm-boot restart attempt, programs go FATAL. | A capability needed by the entrypoint / supervisord / postgres / openclaw chain isn't in the runtime's allow-list. New daemon added without re-running the discovery loop, or `kernel_posture.ex` lost an entry in a refactor. | Walk the discovery loop in invariant #7. Match the failing syscall to a cap from `capabilities(7)`; common needs: `CHOWN` (chown), `SETUID`+`SETGID` (runuser/setresuid), `KILL` (cross-uid signal), `DAC_READ_SEARCH` (root reading mode-0700 dirs). Add to `@<runtime>` in `lib/gbrain/infra/kernel_posture.ex`, update the `docker_test.exs` cap-set assertion, rebuild + publish the runtime image. |

## Related

- [`docs/architecture/managed-harness.md`](../architecture/managed-harness.md) — definitive structural reference for a brain (user model, /data layout, file inventory, decision matrix)
- [`docs/runbooks/brain-ops.md`](brain-ops.md) — operator's runbook for "brain is broken" — diagnostic tree + recipes that reference the symptom→cause table below
- [`docs/runbooks/runtime-image.md`](runtime-image.md) — build/publish/verify pipeline
- [`docs/harness-debug.md`](../brain-debug.md) — when something's broken on a *specific* brain (info / ask / exec mix tasks)
- [`docs/architecture.md`](../architecture.md) — adapter pattern, lifecycle states
- `lib/gbrain/harnesses/lifecycle.ex` — single-writer for `Machine.status`
- `lib/gbrain/infra/adapters/docker.ex` + `adapters/fly.ex` — both wrap exec as gbrain
- `docker/runtimes/openclaw/entrypoint.sh` — the runuser pattern
- `docker/runtimes/openclaw/supervisord.conf` — parent-as-root, programs-as-gbrain
- `lib/gbrain/infra/kernel_posture.ex` — per-runtime cap allow-list + seccomp + read-only intent
- `test/integration/brain_runtime_contract_test.exs` — what the mothership relies on from a running brain
