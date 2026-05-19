defmodule GBrain.Fleet.Inventory do
  @moduledoc """
  Read-only fleet inventory: every brain with its entitled runtime
  spec (from the entitlement) and its currently-deployed runtime
  spec (from the machine row + fly_detail). Companion to
  `GBrain.Fleet.Drift` — drift is "where do entitled and running
  disagree"; inventory is "what's actually running, full stop."

  Why this exists: per
  docs/plans/decouple-brain-config-from-plans.md, brain runtime
  config is intentionally pinned at provision time. Plan files
  don't silently retarget existing brains. The operator needs to
  see at a glance which images, sizes, and memory budgets are
  live across the fleet so they can plan deliberate migrations.

  All pure SQL — no Fly/Docker API calls. The machine row is the
  cache; we read it.
  """

  import Ecto.Query

  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Machines.Machine

  @doc """
  Per-brain inventory snapshot. One row per harness, including those
  without a machine yet (e.g. brand-new provisions still pending).

  Output shape per row:

      %{
        harness: %{id: 47, name: "Brad's agent", status: ...},
        org: %{id: 1, name: "Overton"},
        entitled: %{
          plan_id: "explorer",
          docker_image: "registry.fly.io/...:abc123",
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        },
        running: %{
          status: :running,
          image_ref: "registry.fly.io/...:abc123",
          fly_size: "shared-cpu-2x",
          memory_mb: 4096,
          volume_gb: 10
        }
      }

  Both `entitled` and `running` carry `nil` for fields not yet
  snapshotted (legacy entitlements before backfill, or machines
  provisioned before the `resource_spec` cache landed). The
  consumer (LiveView / CLI) decides how to render the gaps.
  """
  @spec snapshot() :: [map()]
  def snapshot do
    Harness
    |> join(:left, [h], e in Entitlement, on: e.harness_id == h.id)
    |> join(:left, [h, _e], m in Machine, on: m.id == h.machine_id)
    |> join(:left, [h, _e, _m], o in assoc(h, :org))
    |> order_by([h], asc: h.org_id, asc: h.id)
    |> select([h, e, m, o], %{harness: h, entitlement: e, machine: m, org: o})
    |> GBrain.Repo.all()
    |> Enum.map(&shape_row/1)
  end

  defp shape_row(%{harness: h, entitlement: e, machine: m, org: o}) do
    %{
      harness: %{id: h.id, name: h.name},
      org: o && %{id: o.id, name: o.name},
      entitled: %{
        plan_id: e && e.plan_id,
        docker_image: e && e.docker_image,
        fly_size: e && e.fly_size,
        memory_mb: e && e.memory_mb,
        volume_gb: e && e.volume_gb,
        allowance_cents: e && e.allowance_cents
      },
      running: %{
        status: m && m.status,
        image_ref: m && m.image_ref,
        fly_size: m && m.fly_size,
        memory_mb: m && m.memory_mb,
        volume_gb: m && m.volume_gb,
        adapter: m && m.adapter
      }
    }
  end

  @doc """
  Frequency table for a given field path. Pass `[:running, :image_ref]`
  to get `%{"registry.fly.io/...:abc" => 12, "registry.fly.io/...:def" => 3, nil => 1}`.

  Useful for the dashboard's distribution panels — quick read of
  which images / sizes / plans are live across the fleet.
  """
  @spec distribution([map()], [atom()]) :: %{any() => non_neg_integer()}
  def distribution(snapshot, path) when is_list(snapshot) and is_list(path) do
    Enum.frequencies_by(snapshot, &get_in(&1, path))
  end

  @doc """
  Convenience: `distribution/2` already sorted by descending count
  with a stable secondary sort on the key (so nil sorts to a known
  position). Returns a list of `{key, count}` tuples.
  """
  @spec distribution_sorted([map()], [atom()]) :: [{any(), non_neg_integer()}]
  def distribution_sorted(snapshot, path) do
    snapshot
    |> distribution(path)
    |> Enum.sort_by(fn {key, count} -> {-count, inspect(key)} end)
  end
end
