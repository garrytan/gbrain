# Runbook: rolling back a runtime upgrade

The runtime image roll went sideways. Tenants are wedged. This is
the playbook for getting out of it without improvising at 3am.

It's the companion to [`runtime-image.md`](runtime-image.md), which
covers the *forward* path (build, publish, roll forward in waves).
Read that first if you haven't.

**Mental model.** A runtime upgrade is a fleet-wide migration —
re-read the fleet-operations callout near
[`CLAUDE.md` → Operating remote targets](../../CLAUDE.md#operating-remote-targets)
before doing this on production. Destroy-and-recreate is fine *as
a mechanism* (`Harnesses.recreate_machine/1` preserves the Fly
volume), but the policy is canary → wave → rest, halt-on-regression,
and the rollback procedure below is part of that design — not an
afterthought.

**Halt condition (the primitive used throughout).** Every wave
boundary checks `mix gbrain.harness.smoke HARNESS=<id>` — a
read-only end-to-end probe that confirms the brain's openclaw stack
can reach Anthropic via the mothership proxy. If smoke fails on a
canary or wave member, halt and run this runbook. The smoke task
is tracked under #265; until it lands, the interim halt condition
is `mix gbrain.harness.info HARNESS=<id>` returning a `:healthy`
gateway *and* a manual chat round-trip on one canary tenant.

## 0. The six-section shape

| # | Section | Question it answers |
|---|---|---|
| 1 | [Detect](#1-detect-the-regression) | "Is the new image bad, or is this a transient blip?" |
| 2 | [Pause](#2-pause-the-rollout) | "How do I stop `mix gbrain.fleet.upgrade` mid-wave?" |
| 3 | [Scope](#3-decide-the-rollback-scope) | "Whose containers are on the bad image?" |
| 4 | [Reverse-roll](#4-reverse-roll) | "How do I get them back to the prior good image?" |
| 5 | [Data recovery](#5-data-recovery) | "Did the bad image mutate the volume? Now what?" |
| 6 | [Post-mortem](#6-post-mortem) | "What gets written down so this doesn't recur silently?" |

## 1. Detect the regression

A bad image can surface as any of:

- **Sentry exception cluster** keyed to a single mothership commit
  (the one that bumped the plan). Look for spikes in
  `ProvisionWorker` / `Harnesses.recreate_machine` failure events,
  `:pairing_timeout`, `:gateway_readiness_timeout`, or any
  `[harness]` log line with `[upgrade] failed:`.
- **Health probes failing** for newly-rolled machines. The fleet
  upgrade task halts on regression — its output is the canonical
  signal. Re-run `mix gbrain.fleet.upgrade --plan` to see who's
  marked `:drifted` vs `:aligned`.
- **Smoke test failure** on a canary (`mix gbrain.harness.smoke
  HARNESS=<canary-id>` non-zero exit; see #265).
- **Customer report** — "chat hangs," "I'm getting a 502 on the
  brain page," "my brain shows offline." Always cross-check with
  `mix gbrain.harness.info HARNESS=<id>` before deciding it's a
  fleet issue vs a one-off.

**Diagnose** before deciding it's a rollback. Three things to
disambiguate "bad image" from "Fly is having a bad day" or "this
one tenant's volume is corrupt":

1. Pull the affected machine's events:
   ```bash
   ./gb <target> flyctl machine status -a gbrain-app-<machine-id> <external-id>
   ```
   Repeated `exit_code != 0` immediately after `start` means the
   container is dying on boot. The `Image` line tells you which
   tag/digest it pulled.
2. Cross-check across tenants: are *all* recently-rolled brains
   degraded, or just one? If one, it's a tenant-specific issue —
   use [harness-debug.md](../harness-debug.md), not this runbook.
   If many: image regression.
3. Check the registry: did the right image even land?
   ```bash
   ./gb <target> flyctl image show -a gbrain-app-<machine-id> <external-id>
   ```
   The reported `Digest` should match `:latest` (or the SHA the
   plan was bumped to). If it doesn't, the publish workflow
   raced the bump — fix the publish first, retry.

## 2. Pause the rollout

`mix gbrain.fleet.upgrade` is synchronous and chatty — it runs in
an operator terminal, halts on the first wave that regresses, and
prints a HALT line. You don't have to "send it a signal" — Ctrl-C
the task, or let it halt itself when the next wave's health check
trips.

If you control-C mid-wave (between recreates), the fleet state is:

- Brains *already* recreated in this wave: on the new (bad) image.
- Brains queued for this wave but not yet touched: still on their
  prior image.
- Brains in later waves: still on their prior image (untouched).

The `machines.image_ref` column is the cheap source of truth —
which tenants are on the bad image right now is one SQL pull away
(see scope below). **Don't** re-run `mix gbrain.fleet.upgrade` to
"undo" — it rolls forward to the plan pin, which is *still the bad
image* until you do step 4.

## 3. Decide the rollback scope

Three shapes the rollback can take. Pick the smallest one that
covers the affected set.

### 3a. Identify who's on the bad image

```bash
./gb <target> rpc '
  bad = "registry.fly.io/gbrain-runtime-<id>:<bad-tag-or-sha>"
  import Ecto.Query
  GBrain.Repo.all(from m in GBrain.Machines.Machine, where: m.image_ref == ^bad, select: %{id: m.id, ext: m.external_id, status: m.status})
  |> IO.inspect(label: "on bad image")
'
```

`machines.image_ref` is stamped at every recreate (see
`Machines.recreate/2` → `image_ref_changeset/2`). If the bad image
was pulled as `:latest`, every recently-rolled machine carries
that literal string — but Fly resolved a *digest* under the hood,
so two machines that both say `:latest` may actually be on
different digests. When the bad image was rolled forward via plan
PR bumped to a SHA, the comparison is exact. Cross-check against
`fly image show` if the column-level scan looks wrong.

### 3b. Which scope to roll back

| Affected | Scope | Procedure |
|---|---|---|
| Canary brain only (you halted fast) | One brain | Reset its `entitlement.docker_image` + recreate. Don't touch the plan. |
| The first wave (1–2 brains) | Per-brain | Same as canary, repeated. Cheaper than reverting the plan PR if the bad image is only mildly broken (e.g., entrypoint regression that affects boot but no data damage). |
| Multiple waves, or unknown blast radius | Full plan revert | `git revert` the plan PR that bumped `docker.image:`, deploy mothership, re-run `mix gbrain.fleet.upgrade` against the prior pin. |
| `mix gbrain.fleet.upgrade` itself is wedged (e.g., bad image broke `recreate_machine` mid-fleet) | Out-of-band per-brain | Skip the fleet task. Hand-roll each affected brain via the per-brain recipe in [section 4](#4a-per-brain-rollback). |

**Use the plan-revert path by default** — it's the most durable
record. Per-brain hotfixes drift the entitlement away from the
plan, which `mix gbrain.fleet.drift` will flag as `:drifted`
forever until reconciled.

## 4. Reverse-roll

### 4a. Per-brain rollback

Use when the blast radius is one brain (canary), or as the
emergency path when the fleet task itself is broken.

```bash
./gb <target> rpc '
  prior = "registry.fly.io/gbrain-runtime-<id>:<good-sha-or-latest>"
  e = GBrain.Repo.get_by(GBrain.Harnesses.Entitlement, harness_id: <BRAIN_ID>)
  {:ok, _} = GBrain.Harnesses.Entitlement.update_changeset(e, %{docker_image: prior}) |> GBrain.Repo.update()
  b = GBrain.Repo.get(GBrain.Harnesses.Harness, <BRAIN_ID>)
  GBrain.Harnesses.recreate_machine(b) |> IO.inspect(label: "recreate")
'
```

The `entitlement.docker_image` field overrides the plan's
`docker.image:` for that one brain (see
`Harnesses.build_spec/5` — `ent_or_plan(entitlement,
:docker_image, …)`). `recreate_machine` reads the entitlement,
calls `Machines.recreate/2` which destroys the container and
recreates against the now-good image. **The volume is preserved**
— `Machines.recreate/2` reuses `machine.volume_id`.

Verify:

```bash
./gb <target> mix gbrain.harness.info HARNESS=<BRAIN_ID>
./gb <target> mix gbrain.harness.smoke HARNESS=<BRAIN_ID>   # once #265 lands
```

Expect: derived status `:running`, gateway `healthy`, machine
`image_ref` matches the prior tag.

### 4b. Fleet-wide rollback (preferred for multi-wave blast)

The mechanism is the same one used to roll forward — there's no
separate "rollback task." You change the source-of-truth (the
plan's `docker.image:`), push, and re-run the fleet upgrade. Fleet
upgrade sees the entitlement on each rolled-bad brain still
matches the new (bad) plan pin, so it treats them as "aligned" —
which is wrong. To force a roll back, the plan revert + a stamp
on the affected entitlements is needed:

```bash
# 1. Revert the plan PR
git revert <bad-plan-pr-sha>
git push origin main
# (CI auto-deploys to production on green; on staging, ./gb staging fly deploy)

# 2. Stamp each affected entitlement back to the prior image so
#    drift detection treats them as :drifted, then re-run fleet
#    upgrade.
./gb <target> rpc '
  bad = "registry.fly.io/gbrain-runtime-<id>:<bad-tag-or-sha>"
  prior = "registry.fly.io/gbrain-runtime-<id>:<good-sha>"
  import Ecto.Query
  hits =
    GBrain.Repo.all(
      from e in GBrain.Harnesses.Entitlement,
        join: h in GBrain.Harnesses.Harness, on: h.id == e.harness_id,
        join: m in GBrain.Machines.Machine, on: m.id == h.machine_id,
        where: m.image_ref == ^bad,
        select: e
    )
  Enum.each(hits, fn e ->
    GBrain.Harnesses.Entitlement.update_changeset(e, %{docker_image: prior})
    |> GBrain.Repo.update!()
  end)
  IO.inspect(length(hits), label: "entitlements re-pinned")
'

# 3. Re-run fleet upgrade against the prior image, in waves.
./gb <target> mix gbrain.fleet.upgrade --plan   # preview the rollback set
./gb <target> mix gbrain.fleet.upgrade          # do it
```

The fleet upgrade walks canary (1) → 5% → 25% → rest just like
the forward roll. Same halt-on-regression behaviour. If
*rollback* halts, you have a deeper problem — the prior image
isn't actually safe to recreate either, or the bad image left the
volume in a state the prior image can't read.

### 4c. State machine: what if a brain is *wedged* on the bad image?

A wedged brain — `machine.status == :degraded`, container in
restart loop, `image_ref` stuck on the bad tag — recreates fine
from `recreate_machine`'s perspective. The guard in
`Harnesses.recreate_machine/1` permits
`:running | :degraded | :stopped`. The destroy-then-create call
will work; the container that comes up on the good image will
pair successfully.

Edge cases that need hand-holding:

- **`machine.status == :provisioning`.** Recreate is blocked by
  the guard. This means a forward roll is *currently in flight*.
  Wait for it to finish (success → recreate again with good
  image; failure → it'll fall to `:degraded`, recreate then).
- **`machine.status == :upgrading`.** A concurrent `recreate_machine`
  is mid-call. Same as above — wait it out, then recreate. Don't
  force a parallel recreate; the CAS on
  `Harnesses.claim_upgrade/2` will return `{:error, :concurrent_upgrade}`.
- **`Harnesses.recreate_machine/1` returns `{:error,
  :pairing_timeout}`** when the good image *also* can't pair —
  that's not a bad-image issue, it's a mothership-side or
  network issue. Drop to [harness-debug.md](../harness-debug.md).

## 5. Data recovery

Most runtime regressions are boot-time failures — the bad image
exited before writing anything to the volume, so reverting the
image leaves the volume exactly as it was. **Don't reach for
volume snapshots reflexively.** Verify first:

1. Did the bad container actually run? Check
   `flyctl machine status` for the failed external_id —
   `Event Logs` with `started`/`exit` pairs that lived for >5s
   probably touched the volume; pairs that died in <1s probably
   didn't.
2. Did it write to `/data`? `mix gbrain.harness.exec
   HARNESS=<id> -- ls -la /data` (post-rollback) — compare against
   what you remember of the brain's state. Customer-visible state
   lives under `/data/.openclaw/` (chat sessions, agent memory,
   tasks, cron jobs).

If the bad image *did* mutate state, options in order of
preference:

- **Application-level revert.** If only one file is corrupt
  (e.g., `openclaw.json` was rewritten by the bad image's
  entrypoint with a wrong schema), `mix gbrain.harness.exec` to
  patch it in place. Cheap; volume stays.
- **Restore from Fly volume snapshot.** Fly takes daily snapshots
  by default; see #252 for the daily-snapshot work and Fly's
  `flyctl volumes snapshots list` for what's available. Restore
  is destroy-the-machine, fork-volume-from-snapshot, recreate.
  Loses anything written since the snapshot.
- **Accept the loss + tell the customer.** When the mutation is
  small (e.g., one chat session's last few messages), often the
  honest answer beats hours of restore work. The customer-facing
  note goes through the timeline-event surface in their workspace
  so it's part of the brain's record.

## 6. Post-mortem

Every rollback gets two artifacts:

1. **A row in [`harness-runtime-invariants.md` → Common failure
   shapes](harness-runtime-invariants.md#common-failure-shapes).**
   Symptom, likely cause, fix. Future operators (and agents)
   should hit the table first when they see the same symptom.
2. **An entry in [`harness-failure-modes.md`](../harness-failure-modes.md).**
   The full timeline — what was rolled, what regressed, what we
   tried, what worked. This is the rich post-mortem; the table
   row is the index into it.

Template for the post-mortem entry:

```markdown
### <YYYY-MM-DD> — <short title, e.g. "anthropic-via-mothership models missing maxTokens">

**What rolled.** Plan(s) bumped: `<plan-id>` from
`<old-sha>` → `<new-sha>` (PR #NNN). Affected: `<N>` brains across
`<targets>`.

**How it surfaced.** First signal at <time> via <sentry / smoke /
customer report>. Halt fired at wave <N> (`<N>` brains rolled).

**Root cause.** <One paragraph: what about the new image was
wrong. Cite the upstream commit / config / Dockerfile line that
changed.>

**Rollback.** <Per-brain or fleet-wide. Commands run, in order.
Wall-clock duration.>

**Data impact.** <None / patched in place / snapshot restored.
Per-brain list if non-empty.>

**Prevention.** <The PR that adds the test / contract check /
runtime invariant that would have caught this pre-merge. Link the
PR.>
```

The "Prevention" line is the load-bearing one. A post-mortem that
doesn't end in code — a contract test, a CI check, a runbook row,
a documented invariant — is just storytelling.

## Appendix: dress rehearsal proof

This runbook was validated end-to-end on staging on 2026-05-27
against brain 61 (`E2E test brain`, org 39). The walk:

1. Built a deliberately broken image:
   ```
   FROM alpine:3.19
   ENTRYPOINT ["/bin/sh", "-c", "echo broken; exit 1"]
   ```
   Pushed to `registry.fly.io/gbrain-runtime-openclaw:broken-260-rehearsal`
   (digest `sha256:be1a86ed4068ae44038b858fa8627235ddc0a6e46c310977bce0f9af07768e56`).
2. Pinned brain 61's entitlement to that tag.
3. Called `Harnesses.recreate_machine/1` → returned `{:error,
   :pairing_timeout}`. Machine wedged: `status: :degraded`,
   `image_ref:
   "registry.fly.io/gbrain-runtime-openclaw:broken-260-rehearsal"`,
   container in `exit_code=1` restart loop. Volume
   `vol_vgnnen3l56k23zj4` intact (same id as pre-rehearsal).
4. Ran the section-4a recovery: re-pinned `entitlement.docker_image`
   to `:latest`, called `recreate_machine/1` → `{:ok, machine}`.
5. Verified: `derive_status: :running`, `machine.image_ref:
   ":latest"`, `machine.status: :running`. Same volume preserved
   across both recreates.

The `:broken-260-rehearsal` tag is intentionally left in the
staging registry so this rehearsal is repeatable. Cleanup
(removing the tag) is not load-bearing — the protection is at the
plan / entitlement level, not registry hygiene.

## Related

- [`runtime-image.md`](runtime-image.md) — build/publish/verify
  pipeline + the rolling-forward half of the upgrade story
- [`harness-runtime-invariants.md`](harness-runtime-invariants.md)
  — load-bearing rules and a table of common failure shapes
- [`harness-debug.md`](../harness-debug.md) — per-brain debugging
  (`mix gbrain.harness.info` / `.exec` / `.ask` / `.tail`)
- [`harness-failure-modes.md`](../harness-failure-modes.md) —
  living catalog where post-mortem entries land
- `lib/gbrain/fleet/upgrades.ex` — wave plan + halt logic
- `lib/gbrain/fleet/drift.ex` — entitlement-vs-machine drift
  detector that fleet upgrade reads from
- `lib/gbrain/harnesses.ex` — `recreate_machine/1`,
  `build_spec/5`, `claim_upgrade/2`
- `lib/mix/tasks/gbrain.runtime.upgrade.ex` — single-brain
  upgrade task used as the smoke step before a fleet roll
