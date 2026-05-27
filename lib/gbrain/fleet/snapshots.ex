defmodule GBrain.Fleet.Snapshots do
  @moduledoc """
  Fleet-wide enabler for in-platform tenant-volume snapshots.

  The runtime image stores everything customer-visible — postgres
  data dir, notes, attachments, session jsonl, AGENTS.md, plus
  platform-side identity / device pairing state — under `/data`
  on a single Fly volume per tenant. Fly takes a daily snapshot
  of that volume and keeps `snapshot_retention` days of history.
  That's our in-platform recovery floor: "we lost the last 24h,
  not everything."

  This module is the back-fill path. New volumes get snapshots
  automatically via the compute adapter (default retention reads
  from `Machines.default_snapshot_retention_days/0`); existing
  volumes were created before the default landed and need an
  operator-driven pass to set their retention via the adapter's
  `update_volume/2` callback.

  Idempotent: a re-run is a per-volume GET to compare current vs.
  desired retention; a PUT only fires when they differ. Safe to
  re-run on every operator cycle, post-deploy script, or as part of
  a routine. See `docs/runbooks/tenant-volume-snapshots.md`.

  Out of scope (separate work):

    * The portable offsite backup story (#266) — restic to S3,
      restore-anywhere. This module covers in-Fly recovery only.
    * The restore-from-snapshot mix task (Phase 2 of #252) — operator
      tool that creates a new volume from a snapshot and recreates
      the machine against it. Snapshots are useless without it; the
      pair will land in a follow-up.
  """

  require Logger

  alias GBrain.Machines
  alias GBrain.Machines.Machine

  @typedoc """
  Per-volume outcome from `enable/1`. One row per machine the
  enabler considered, classified by what happened:

    * `:updated` — retention was changed from `previous` to `desired`.
    * `:already_set` — retention was already at the desired value.
    * `:no_volume` — machine has no resolvable volume id (e.g. mid-
      provision, fly_detail row missing). Surface, don't crash.
    * `:error` — the adapter returned an error. `reason` carries it.
  """
  @type result :: %{
          machine_id: integer(),
          volume_id: String.t() | nil,
          status: :updated | :already_set | :no_volume | :error,
          retention_days: non_neg_integer() | nil,
          reason: term() | nil
        }

  @doc """
  Apply `snapshot_retention` to every live tenant volume in the
  fleet. Default retention reads from
  `Machines.default_snapshot_retention_days/0` (7 days on Fly as
  of this writing; `nil` on Docker dev — see `enable/1` for the
  no-op path). Override per-run with `opts[:retention_days]`.

  Walks `Machines.list_with_volumes/0` — every Fly machine in a
  live status with a resolved `fly_detail.volume_id`. For each,
  calls `Machines.update_volume/2` which delegates to the adapter
  and returns the post-update state.

  Returns a list of per-row outcomes. The CLI task summarizes
  them; tests assert on the shape directly.
  """
  @spec enable(keyword()) :: [result()]
  def enable(opts \\ []) when is_list(opts) do
    retention =
      Keyword.get(opts, :retention_days, Machines.default_snapshot_retention_days())

    case retention do
      nil ->
        # Active adapter doesn't support snapshots (Docker dev). The
        # task is a no-op — return an empty result list rather than
        # walking machines we can't act on.
        []

      retention when is_integer(retention) ->
        Machines.list_with_volumes()
        |> Enum.map(fn machine -> apply_one(machine, retention) end)
    end
  end

  defp apply_one(%Machine{id: id, fly_detail: fd} = machine, retention) do
    volume_id = fd && fd.volume_id

    case Machines.update_volume(machine, snapshot_retention: retention) do
      {:ok, %{retention_days: ^retention} = state} ->
        # The Fly adapter's update_volume/2 reads the current state
        # before the PUT. Either branch lands here with the desired
        # retention; we can't tell from the return alone whether a
        # PUT fired. The adapter logs each PUT separately — for the
        # task summary we collapse to "the volume is at the desired
        # retention now," which is the customer-visible truth.
        %{
          machine_id: id,
          volume_id: state.id,
          status: :already_set,
          retention_days: retention,
          reason: nil
        }

      {:ok, %{retention_days: actual} = state} ->
        # Adapter accepted a different value than we asked for (Fly
        # echoed back a clamped retention, etc.). Treat as updated
        # but report the actual landed value so the runbook math
        # stays honest.
        %{
          machine_id: id,
          volume_id: state.id,
          status: :updated,
          retention_days: actual,
          reason: nil
        }

      {:error, :no_volume_id} ->
        Logger.warning(
          "[fleet/snapshots] machine ##{id} has fly_detail but no volume_id; skipping"
        )

        %{
          machine_id: id,
          volume_id: nil,
          status: :no_volume,
          retention_days: nil,
          reason: :no_volume_id
        }

      {:error, :no_fly_detail} ->
        Logger.warning("[fleet/snapshots] machine ##{id} has no fly_detail row; skipping")

        %{
          machine_id: id,
          volume_id: nil,
          status: :no_volume,
          retention_days: nil,
          reason: :no_fly_detail
        }

      {:error, reason} ->
        Logger.error(
          "[fleet/snapshots] machine ##{id} volume #{inspect(volume_id)} update failed: " <>
            inspect(reason)
        )

        %{
          machine_id: id,
          volume_id: volume_id,
          status: :error,
          retention_days: nil,
          reason: reason
        }
    end
  end

  @doc """
  Bucket a result list by status. Useful for CLI summaries and
  tests that want to assert on counts without scanning.
  """
  @spec by_status([result()]) :: %{
          updated: [result()],
          already_set: [result()],
          no_volume: [result()],
          error: [result()]
        }
  def by_status(results) when is_list(results) do
    Enum.reduce(
      results,
      %{updated: [], already_set: [], no_volume: [], error: []},
      fn r, acc -> Map.update!(acc, r.status, &[r | &1]) end
    )
    |> Enum.into(%{}, fn {k, v} -> {k, Enum.reverse(v)} end)
  end
end
