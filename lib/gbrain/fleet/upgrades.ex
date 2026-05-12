defmodule GBrain.Fleet.Upgrades do
  @moduledoc """
  Wave-based rolling reconciliation of drifted machines to their
  plan's pinned image.

  Reads from `Fleet.Drift` to find what's stale; uses each owner's
  existing `recreate_machine` path to do the actual roll. Walks
  waves with growing fractions:

      wave 1 (canary)  → 1 machine
      wave 2           → 5%  of the drifted set (min 2)
      wave 3           → 25% of the drifted set (min 5)
      wave 4           → the rest

  Between waves the orchestrator waits for the just-rolled set to
  show `:healthy` (via `Machines.get_health/1`) before advancing.
  A wave with any `:unreachable` or `:degraded` machine after a
  grace period halts the upgrade — operator inspects and decides
  whether to retry, roll back the plan pin, or kill it.

  Phase 4 of the fleet manager. NOT yet shipping here:
    * Auto-rollback (revert plan to prior sha on regression) — for
      now we halt and surface, operator does the plan-PR revert.
    * Background / cancelable execution. Today the orchestrator is
      synchronous; an operator runs `mix gbrain.fleet.upgrade` and
      watches. Phase 6's admin UI will wrap it.
    * Reconciliation for Memories — still gated on Memories getting
      its own `recreate_machine/1`. Drifted memories will surface
      in the report but skip during execution with a clear reason.
  """

  alias GBrain.{Fleet, Harnesses, Machines}

  @canary_size 1
  @wave_2_min 2
  @wave_3_min 5

  @doc """
  Pick the machines for `wave_index` (1..4) from the drifted set.

  Deterministic ordering — sort by `(kind, owner_id)` — so two
  operators looking at the same drift produce the same canary.
  Returns at most the count for that wave, minus whatever's already
  done. Pure; the orchestrator calls this each step.
  """
  @spec select_wave([map()], 1..4, non_neg_integer(), non_neg_integer()) :: [map()]
  def select_wave(drifted, wave_index, total, already_done)
      when is_list(drifted) and is_integer(wave_index) and wave_index in 1..4 and
             is_integer(total) and is_integer(already_done) do
    cap_so_far = wave_cap(wave_index, total)
    take_count = max(cap_so_far - already_done, 0)

    drifted
    |> Enum.sort_by(&{Atom.to_string(&1.kind), &1.owner_id})
    |> Enum.take(take_count)
  end

  @doc """
  How many machines should have been rolled by the end of `wave_index`
  given `total` drifted machines. Pure; useful for previewing what an
  upgrade will do before kicking it off.
  """
  @spec wave_cap(1..4, non_neg_integer()) :: non_neg_integer()
  def wave_cap(1, _total), do: @canary_size

  def wave_cap(2, total),
    do: max(div(total * 5, 100), @wave_2_min) |> min(total)

  def wave_cap(3, total),
    do: max(div(total * 25, 100), @wave_3_min) |> min(total)

  def wave_cap(4, total), do: total

  @doc """
  The drifted machines that this upgrade *can* actually act on:
  everything in `fleet_drift_status` with `drift: :drifted` AND a
  recreate path available for its kind. Memories are filtered out
  today because `Memories.recreate_machine/1` doesn't exist yet.
  """
  @spec actionable_drift() :: [map()]
  def actionable_drift do
    Fleet.fleet_drift_status()
    |> Enum.filter(fn row ->
      row.drift == :drifted and row.kind == :harness and not is_nil(row.machine_id)
    end)
  end

  @doc """
  Recreate one drifted machine. Reads the owner fresh from the DB
  before recreating — the cached row in the drift report might be
  stale by the time we get here (especially during a long upgrade).
  """
  @spec roll(map()) :: :ok | {:error, term()}
  def roll(%{kind: :harness, owner_id: id}) do
    case Harnesses.get(id) do
      nil ->
        {:error, :owner_missing}

      harness ->
        case Harnesses.recreate_machine(harness) do
          {:ok, _machine} -> :ok
          {:error, reason} -> {:error, reason}
        end
    end
  end

  def roll(%{kind: :memory}), do: {:error, :memories_recreate_not_implemented}

  @doc """
  After a wave, are all the just-rolled machines healthy?

  Reads `machine_health` fresh. Returns `:ok` if every wave member
  is `:healthy`, `{:still_starting, n}` if any are `:starting`
  (caller waits + retries), or `{:regressed, [reasons]}` if any are
  `:unreachable` or `:degraded` (caller halts).
  """
  @spec wave_health([map()]) ::
          :ok | {:still_starting, non_neg_integer()} | {:regressed, [map()]}
  def wave_health(wave_members) when is_list(wave_members) do
    statuses =
      wave_members
      |> Enum.map(fn %{machine_id: id} -> id end)
      |> Enum.reject(&is_nil/1)
      |> Machines.health_map_for()

    classified =
      Enum.map(wave_members, fn member ->
        h = Map.get(statuses, member.machine_id)
        {member, (h && h.status) || :unknown}
      end)

    starting = Enum.count(classified, fn {_, s} -> s == :starting end)

    regressed =
      classified
      |> Enum.filter(fn {_, s} -> s in [:unreachable, :degraded] end)
      |> Enum.map(fn {member, status} ->
        %{
          kind: member.kind,
          owner_id: member.owner_id,
          machine_id: member.machine_id,
          status: status
        }
      end)

    cond do
      regressed != [] -> {:regressed, regressed}
      starting > 0 -> {:still_starting, starting}
      true -> :ok
    end
  end
end
