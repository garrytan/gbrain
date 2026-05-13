defmodule GBrain.Fleet.BlastRadius do
  @moduledoc """
  Caps on how many simultaneous operations the fleet manager allows
  itself to run. Phase 6 — the rest of fleet management was watching
  the fleet *react* to signals; this module keeps a single bad signal
  from cascading into an outage.

  Config (defaults in `config/config.exs`; override per-target):

      config :gbrain, GBrain.Fleet,
        max_concurrent_provisioning: 20,
        max_concurrent_upgrading: 10,
        max_recovery_attempts_per_machine_per_hour: 6,
        max_recovery_attempts_per_org_per_hour: 30

  How callers use it:

      if BlastRadius.can_recover_machine?(machine) and
         BlastRadius.can_recover_org?(machine_org) do
        attempt(machine)
      else
        # defer — try again next tick.
        :ok
      end

  All predicates are pure DB queries (no GenServer behind them) so a
  caller can ask cheaply, and a misconfigured cap can't deadlock.
  """

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Machines.{Machine, RecoveryAttempt}
  alias GBrain.Harnesses.Harness
  alias GBrain.Memories.Memory

  # ── Config readers ────────────────────────────────────────────────

  @doc "Cap on simultaneous machines in `:provisioning` lifecycle state."
  @spec max_concurrent_provisioning() :: pos_integer()
  def max_concurrent_provisioning, do: config(:max_concurrent_provisioning, 20)

  @doc "Cap on simultaneous machines in `:upgrading` lifecycle state."
  @spec max_concurrent_upgrading() :: pos_integer()
  def max_concurrent_upgrading, do: config(:max_concurrent_upgrading, 10)

  @doc "Cap on recovery attempts per machine per rolling hour."
  @spec max_recovery_attempts_per_machine_per_hour() :: pos_integer()
  def max_recovery_attempts_per_machine_per_hour,
    do: config(:max_recovery_attempts_per_machine_per_hour, 6)

  @doc "Cap on recovery attempts per org per rolling hour."
  @spec max_recovery_attempts_per_org_per_hour() :: pos_integer()
  def max_recovery_attempts_per_org_per_hour,
    do: config(:max_recovery_attempts_per_org_per_hour, 30)

  defp config(key, default) do
    Application.get_env(:gbrain, GBrain.Fleet, [])
    |> Keyword.get(key, default)
  end

  # ── Predicates ────────────────────────────────────────────────────

  @doc """
  Is there room for another machine to enter `:provisioning`?
  """
  @spec can_provision?() :: boolean()
  def can_provision? do
    count_machines_in_status(:provisioning) < max_concurrent_provisioning()
  end

  @doc """
  Is there room for another machine to enter `:upgrading`?
  """
  @spec can_upgrade?() :: boolean()
  def can_upgrade? do
    count_machines_in_status(:upgrading) < max_concurrent_upgrading()
  end

  @doc """
  Has this specific machine accumulated fewer than the per-hour cap
  of recovery attempts in the last 60 minutes?
  """
  @spec can_recover_machine?(Machine.t() | integer()) :: boolean()
  def can_recover_machine?(%Machine{id: id}), do: can_recover_machine?(id)

  def can_recover_machine?(machine_id) when is_integer(machine_id) do
    one_hour_ago = DateTime.utc_now() |> DateTime.add(-3600, :second)

    count =
      from(a in RecoveryAttempt,
        where: a.machine_id == ^machine_id and a.started_at >= ^one_hour_ago,
        select: count()
      )
      |> Repo.one()

    count < max_recovery_attempts_per_machine_per_hour()
  end

  @doc """
  Is the org under its rolling-hour recovery-attempt budget? Counts
  across both Harness and Memory machines owned by that org.
  """
  @spec can_recover_org?(integer()) :: boolean()
  def can_recover_org?(org_id) when is_integer(org_id) do
    one_hour_ago = DateTime.utc_now() |> DateTime.add(-3600, :second)
    machine_ids = org_machine_ids(org_id)

    count =
      from(a in RecoveryAttempt,
        where: a.machine_id in ^machine_ids and a.started_at >= ^one_hour_ago,
        select: count()
      )
      |> Repo.one()

    count < max_recovery_attempts_per_org_per_hour()
  end

  defp count_machines_in_status(status) do
    from(m in Machine, where: m.status == ^status, select: count())
    |> Repo.one()
  end

  defp org_machine_ids(org_id) do
    harness_ids =
      from(h in Harness,
        where: h.org_id == ^org_id and not is_nil(h.machine_id),
        select: h.machine_id
      )
      |> Repo.all()

    memory_ids =
      from(m in Memory,
        where: m.org_id == ^org_id and not is_nil(m.machine_id),
        select: m.machine_id
      )
      |> Repo.all()

    harness_ids ++ memory_ids
  end
end
