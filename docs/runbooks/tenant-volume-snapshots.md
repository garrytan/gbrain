# Runbook: tenant volume snapshots

In-platform backup story for tenant volumes. Covers what's
snapshotted, how long we keep it, what gets garbage-collected, and
how to back-fill an existing tenant fleet.

For offsite + portable backups (restic to S3, restore-anywhere
including local Docker), see issue **#266** — different shape,
separate PR. This runbook is Fly-side only.

## What gets snapshotted

Each tenant runs on a single Fly volume per machine, mounted at
`/data`. The volume holds **everything customer-visible plus the
platform-side identity state**:

| path | what lives there | rebuildable? |
|---|---|---|
| `/data/tenant/pg/` | tenant postgres data dir | no |
| `/data/tenant/notes/` | markdown notes + attachments the agent writes | no |
| `/data/tenant/sessions/` | openclaw session jsonl | no |
| `/data/platform/identity/` | per-tenant device identity | no |
| `/data/platform/devices/` | paired device tokens | no |

(The legacy layout before #263 lives under `/data/.gbrain/` and
`/data/.openclaw/agents/main/sessions/` — same volume, same
snapshot coverage.)

A daily Fly snapshot captures the **whole volume in one atomic
read**, both halves. There's no partial-restore — the granularity
is "the entire tenant filesystem as of <date>." Fine-grained
restore (per-table pg_dump, per-notes-tree rsync) is Phase 3 of
issue #252, deferred until a real customer case argues for it.

## Retention defaults

| target | retention | source |
|---|---|---|
| staging | 7 days | `Fly.default_snapshot_retention_days/0` |
| production | 7 days | same |

Fly stores `snapshot_retention` as an integer days field on each
volume. Setting it to `0` disables daily snapshots. The default
lives in `lib/gbrain/infra/adapters/fly.ex` as the constant
`@default_snapshot_retention_days`; the runbook number and the
runtime number are the same number on purpose.

## How it's applied

New volumes get snapshots automatically at create time. The path:

```
Harnesses.provision/1
  → Machines.provision/2
    → adapter.create_volume(name, … snapshot_retention: 7 …)
      → POST /v1/apps/<app>/volumes { snapshot_retention: 7, … }
```

Existing volumes (created before the default landed) get
back-filled by a one-shot operator task:

```
./gb staging mix gbrain.fleet.enable_snapshots
./gb production mix gbrain.fleet.enable_snapshots
```

The task:

1. Walks `Machines.list_with_volumes/0` — every Fly machine in a
   live status (`:running`, `:degraded`, `:upgrading`,
   `:stopped`) with a resolved `fly_detail.volume_id`.
2. For each: GET the current `snapshot_retention`. If it already
   matches the desired value, skip (idempotent). Otherwise PUT
   the new retention.
3. Print a per-row summary classified as `updated` /
   `already_set` / `no_volume` / `error`.

Safe to re-run on every operator cycle. Re-runs against an
already-enabled fleet are N GETs + 0 PUTs.

Implementation: `GBrain.Fleet.Snapshots` +
`Mix.Tasks.Gbrain.Fleet.EnableSnapshots`.

## Garbage collection

Fly handles snapshot GC server-side based on the per-volume
`snapshot_retention`. There's no operator action required to
expire old snapshots — daily-snapshot-N+7 is gone by the time
day N+8 lands. If retention is reduced (7 → 3, say), Fly
prunes the older snapshots within the next maintenance window.

**Destroying a volume destroys its snapshots.** Snapshots are
volume-scoped; once `Machines.destroy/1` runs (or operator
flyctl), the snapshot chain goes with it. If you need to keep a
copy of a tenant's data past machine destruction, the answer is
**restore-from-snapshot to a new volume before destroy**, not
"the snapshot will survive the parent." This is also why the
portable offsite story (#266) exists — restic to S3 outlives any
Fly-side resource.

## Restoring from a snapshot (Phase 2 — not yet implemented)

The companion `mix gbrain.harness.restore HARNESS=N --from=<date>`
task is **Phase 2 of #252**, tracked separately. Until it lands,
restore is a manual flyctl sequence:

```
# List snapshots for a volume.
fly volumes snapshots list <volume_id> --app gbrain-app-<N>

# Create a new volume from a snapshot (Fly creates it in the same app).
fly volumes create <name> --snapshot-id <snap_id> --app gbrain-app-<N>

# Recreate the machine pointed at the new volume.
# (Phase 2 wraps this; today: destroy the machine row, run
# Harnesses.recreate_machine/1 with the restored volume id.)
```

**Do not run this on a tenant without coordinating with them
first.** A restore = "we throw away everything they did since
<date>." It's the right answer for "the agent corrupted the
notes tree two hours ago," but the wrong answer for "we want a
read-only copy for forensics." Forensics flow lives in a future
issue (read-only mount; no plan today).

## Verification

After enabling fleet-wide:

```
# How many volumes does Fly say have snapshots enabled?
./gb staging fly volumes list --json \
  | jq '[.[] | select(.snapshot_retention > 0)] | length'

# Spot-check a single volume.
./gb staging fly volumes show <volume_id>
```

Daily snapshots appear on a Fly-managed schedule (roughly every
24h, no operator control over the exact time). After enabling,
allow up to 24h before the first snapshot actually exists; the
retention field flip is immediate.

## Failure modes

| symptom | likely cause | fix |
|---|---|---|
| `mix gbrain.fleet.enable_snapshots` exits 1 with errors | Fly API returning 5xx for one or more PUTs; transient. | Re-run — the task is idempotent. Volumes already updated are no-ops on the second pass. |
| Task reports `no-volume` for a machine | The machine has a `fly_detail` row but `volume_id` is nil — usually mid-provision. | Wait for provisioning to complete; re-run the task. |
| Snapshot count stays at 0 after 24h despite `snapshot_retention: 7` | Fly's first-snapshot schedule depends on volume age. Volumes <24h old won't have a snapshot yet. | Wait another 24h. If still 0, check `fly logs --app gbrain-app-<N>` for volume-side errors. |
| Volume restore lands but the brain can't read its data | uid mismatch — the restored volume's permissions don't match the live `gbrain` uid (1001). | The entrypoint's `chown -R gbrain:gbrain /data` (invariant 4 in `harness-runtime-invariants.md`) handles this on next boot. If the brain crashloops with EACCES, recreate the machine — entrypoint reruns. |

## Related

- Issue **#252** — backup + restore story for tenant volumes (this runbook closes Phase 1).
- Issue **#266** — portable offsite backups (restic to S3). Separate work; depends on this + #263.
- Issue **#267** — agent-readable foundation for migrating + repairing brain instances. Will pull this runbook into a unified brain-ops surface.
- [`docs/runbooks/harness-runtime-invariants.md`](harness-runtime-invariants.md) — runtime image rules; the volume layout these snapshots cover.
- `lib/gbrain/infra/adapters/fly.ex` — the `create_volume/2` + `update_volume/2` calls that drive Fly's Volumes API.
- `lib/gbrain/fleet/snapshots.ex` — the fleet enumerator + classifier.
- `lib/mix/tasks/gbrain.fleet.enable_snapshots.ex` — operator task.
