defmodule GBrain.Fleet.Stats do
  @moduledoc """
  Aggregated counters for the admin fleet dashboard. One snapshot
  query per call; the dashboard re-fetches on refresh, no streaming.
  """

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Machines.{Health, Machine, RecoveryAttempt}

  @derived_statuses ~w(healthy degraded starting unreachable unknown)a
  @lifecycle_statuses ~w(pending provisioning running degraded upgrading stopped destroying destroyed)a

  @doc """
  Counts of machines by *derived* health status (healthy / degraded /
  unreachable / starting / unknown). Reads from `machine_health`;
  machines without a health row are bucketed under `:unknown`.
  """
  @spec by_derived_status() :: %{atom() => non_neg_integer()}
  def by_derived_status do
    rows =
      from(h in Health, group_by: h.status, select: {h.status, count()})
      |> Repo.all()
      |> Map.new()

    # Count machines that have NO health row (newly-provisioned, or
    # adapter never reachable) and add them to :unknown.
    no_health =
      from(m in Machine,
        left_join: h in Health,
        on: h.machine_id == m.id,
        where: is_nil(h.id) and m.status not in [:destroyed, :destroying],
        select: count()
      )
      |> Repo.one()

    Map.merge(zeros(@derived_statuses), rows)
    |> Map.update(:unknown, no_health, &(&1 + no_health))
  end

  @doc """
  Counts of machines by *lifecycle* status — the intent column on
  the `machines` row. Two distinct dimensions; the dashboard renders
  both so operators can spot e.g. machines stuck in `:provisioning`.
  """
  @spec by_lifecycle_status() :: %{atom() => non_neg_integer()}
  def by_lifecycle_status do
    rows =
      from(m in Machine, group_by: m.status, select: {m.status, count()})
      |> Repo.all()
      |> Map.new()

    Map.merge(zeros(@lifecycle_statuses), rows)
  end

  @doc """
  Recovery attempts currently in flight (started, not yet finished).
  Returns `[%{machine_id, attempt_count, action, started_at}]`.
  """
  @spec in_flight_recoveries() :: [map()]
  def in_flight_recoveries do
    from(a in RecoveryAttempt,
      where: is_nil(a.finished_at),
      order_by: [asc: a.started_at],
      select: %{
        id: a.id,
        machine_id: a.machine_id,
        attempt_count: a.attempt_count,
        action: a.action,
        started_at: a.started_at
      }
    )
    |> Repo.all()
  end

  @doc """
  Recoveries that hit `:escalate` (ran past the ladder) in the last
  `hours`. The page-this-human list — non-empty here means an
  operator should look.
  """
  @spec recent_escalations(pos_integer()) :: [map()]
  def recent_escalations(hours) when is_integer(hours) and hours > 0 do
    cutoff = DateTime.utc_now() |> DateTime.add(-hours * 3600, :second)

    from(a in RecoveryAttempt,
      where: a.action == "escalate" and a.started_at >= ^cutoff,
      order_by: [desc: a.started_at],
      select: %{
        id: a.id,
        machine_id: a.machine_id,
        attempt_count: a.attempt_count,
        started_at: a.started_at,
        result: a.result,
        reason: a.reason
      }
    )
    |> Repo.all()
  end

  defp zeros(keys), do: Map.new(keys, fn k -> {k, 0} end)
end
