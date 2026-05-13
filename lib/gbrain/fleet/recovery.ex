defmodule GBrain.Fleet.Recovery do
  @moduledoc """
  Automatic recovery loop for unreachable machines.

  Ticks every `@tick_interval`. Each tick:

    1. Asks `Machines.list_recovery_candidates/1` for machines whose
       health probes have failed past `@failure_threshold` and which
       are not already mid-recovery.
    2. For each candidate, looks up its latest `RecoveryAttempt`.
       Computes the next attempt number and the action for that
       number (per `@ladder`).
    3. Gates on cooldown — `now - last.finished_at >= cooldown_for(n)`.
       Skip otherwise.
    4. If the next attempt is past the end of the ladder, emits an
       `:escalated` event and persists an `action: "escalate"` row
       so the admin dashboard can surface "human needed."
    5. Otherwise: insert an in-flight `RecoveryAttempt` row, execute
       the action via the adapter / context, finalize the row with
       `:ok` or `{:error, reason}`.

  Lives in supervision alongside HealthMonitor — same conditional
  start guard (Phoenix server running). Crashes are absorbed by the
  same supervisor budget.

  The recovery ladder lives in this module so the policy is one
  table to read:

      attempt  action            cooldown (since last finished_at)
      1        restart           0s    (first try is immediate)
      2        recreate_machine  60s
      3        recreate_machine  300s  (5m)
      4        escalate          forever (page a human)

  Per-org rate limits + concurrency caps come in Phase 6.
  """

  use GenServer
  require Logger

  alias GBrain.{Harnesses, Machines}
  alias GBrain.Fleet.BlastRadius
  alias GBrain.Machines.Machine
  alias GBrain.Infra.MachineAdapter
  alias GBrain.Harnesses.Harness
  alias GBrain.Memories.Memory

  @tick_interval :timer.seconds(10)

  # Consecutive failed probes before recovery kicks in. At the 5s
  # adaptive cadence that's ~15s of degraded — enough to skip
  # transient blips, short enough to not waste customer time.
  @failure_threshold 3

  @ladder %{
    1 => {:restart, 0},
    2 => {:recreate_machine, 60},
    3 => {:recreate_machine, 300},
    4 => {:escalate, :infinity}
  }
  @max_attempts 4

  # ── Public API ────────────────────────────────────────────────────

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, :ok, name: __MODULE__)
  end

  @doc """
  The ladder for a given attempt number. Pure; useful in tests and
  for the admin UI to render "what would happen next."
  """
  @spec ladder(pos_integer()) :: {atom(), non_neg_integer() | :infinity} | nil
  def ladder(n) when is_integer(n) and n >= 1, do: Map.get(@ladder, n)

  @spec max_attempts() :: pos_integer()
  def max_attempts, do: @max_attempts

  @doc """
  Is the cooldown window for the next attempt elapsed?

  `last_finished_at == nil` (no prior attempt) → always yes.
  Cooldown `:infinity` (escalation) → never yes.
  Otherwise compare wall-clock seconds.

  Pure; public for unit tests.
  """
  @spec cooldown_elapsed?(DateTime.t() | nil, non_neg_integer() | :infinity, DateTime.t()) ::
          boolean()
  def cooldown_elapsed?(nil, _cooldown, _now), do: true
  def cooldown_elapsed?(_at, :infinity, _now), do: false

  def cooldown_elapsed?(%DateTime{} = at, cooldown, %DateTime{} = now)
      when is_integer(cooldown) do
    DateTime.diff(now, at, :second) >= cooldown
  end

  # ── GenServer ─────────────────────────────────────────────────────

  @impl true
  def init(:ok) do
    send(self(), :tick)
    {:ok, %{}}
  end

  @impl true
  def handle_info(:tick, state) do
    Process.send_after(self(), :tick, @tick_interval)

    try do
      do_tick()
    rescue
      err ->
        Logger.warning(
          "[fleet/recovery] tick body raised: " <>
            Exception.format(:error, err, __STACKTRACE__)
        )
    catch
      :exit, reason ->
        Logger.warning("[fleet/recovery] tick body exited: " <> inspect(reason))
    end

    {:noreply, state}
  end

  # ── Tick body ─────────────────────────────────────────────────────

  defp do_tick do
    now = DateTime.utc_now()

    Machines.list_recovery_candidates(@failure_threshold)
    |> Enum.each(fn {machine, _health} ->
      safe_consider(machine, now)
    end)
  end

  defp safe_consider(machine, now) do
    try do
      consider(machine, now)
    rescue
      err ->
        Logger.error(
          "[fleet/recovery] consider/2 crashed for machine ##{machine.id}: " <>
            Exception.format(:error, err, __STACKTRACE__)
        )

        :ok
    catch
      :exit, reason ->
        Logger.error(
          "[fleet/recovery] consider/2 exited for machine ##{machine.id}: " <>
            inspect(reason)
        )

        :ok
    end
  end

  defp consider(%Machine{} = machine, now) do
    last = Machines.latest_recovery_attempt(machine)
    next_count = (last && last.attempt_count + 1) || 1

    cond do
      next_count > @max_attempts ->
        # Already escalated. Don't spam — the escalate row exists; UI
        # picks it up. A human's intervention (delete + reprovision
        # the machine, or destroy a no-longer-needed tenant) resets
        # the state.
        :ok

      not cooldown_elapsed?(last && last.finished_at, cooldown_for(next_count), now) ->
        :ok

      not BlastRadius.can_recover_machine?(machine) ->
        Logger.info(
          "[fleet/recovery] machine ##{machine.id} hit per-machine recovery cap; deferring"
        )

        :ok

      not org_budget_available?(machine) ->
        Logger.info(
          "[fleet/recovery] org for machine ##{machine.id} hit org recovery cap; deferring"
        )

        :ok

      true ->
        attempt(machine, next_count)
    end
  end

  # Resolve the org_id for the machine via whichever owner claims it.
  # If neither does (orphan machine — shouldn't happen but be defensive),
  # treat as "always under budget" — there's no org to rate-limit.
  defp org_budget_available?(%Machine{} = machine) do
    case owner_for(machine) do
      {:harness, %Harness{org_id: org_id}} -> BlastRadius.can_recover_org?(org_id)
      {:memory, %Memory{org_id: org_id}} -> BlastRadius.can_recover_org?(org_id)
      :no_owner -> true
    end
  end

  defp attempt(%Machine{} = machine, count) do
    {action, _cooldown} = Map.fetch!(@ladder, count)
    action_str = Atom.to_string(action)

    with {:ok, row} <- Machines.start_recovery_attempt(machine, count, action_str) do
      broadcast(machine, {:recovery_started, %{attempt: count, action: action}})

      result = execute_action(action, machine)

      case Machines.finish_recovery_attempt(row, result) do
        {:ok, _} ->
          broadcast(
            machine,
            {:recovery_finished, %{attempt: count, action: action, result: result}}
          )

          if action == :escalate do
            Logger.error(
              "[fleet/recovery] ESCALATE — machine ##{machine.id} exhausted recovery ladder"
            )

            :telemetry.execute(
              [:gbrain, :fleet, :recovery, :escalated],
              %{count: 1},
              %{machine_id: machine.id}
            )
          end

          :ok

        {:error, changeset} ->
          Logger.error(
            "[fleet/recovery] failed to finalize attempt row for machine ##{machine.id}: " <>
              inspect(changeset.errors)
          )

          :ok
      end
    end
  end

  defp cooldown_for(n), do: @ladder |> Map.get(n, {:escalate, :infinity}) |> elem(1)

  # ── Actions ───────────────────────────────────────────────────────

  defp execute_action(:restart, %Machine{external_id: nil}), do: {:error, :no_external_id}

  defp execute_action(:restart, %Machine{external_id: external_id}) do
    adapter = MachineAdapter.adapter()
    opts = adapter.per_call_opts()

    case adapter.restart_machine(external_id, opts) do
      :ok -> :ok
      {:error, reason} -> {:error, reason}
    end
  end

  defp execute_action(:recreate_machine, machine) do
    case owner_for(machine) do
      {:harness, %Harness{} = harness} ->
        case Harnesses.recreate_machine(harness) do
          {:ok, _} -> :ok
          {:error, reason} -> {:error, reason}
        end

      {:memory, %Memory{}} ->
        # `Memories.recreate_machine/1` doesn't exist yet (Memory's
        # provision path is one-shot today; recreating would need its
        # own implementation that re-uses the existing volume).
        # Recovery for a Memory currently bottoms out at :restart;
        # this attempt records the gap and the ladder moves to the
        # next step (which will record the same thing again — fine,
        # we want it visible in the audit trail). When Memories gets
        # a recreate path, swap this clause for the same shape as
        # the Harness branch.
        {:error, :memories_recreate_not_implemented}

      :no_owner ->
        {:error, :no_owner}
    end
  end

  # Escalate is recorded, not executed. The row + telemetry event are
  # the action. Operator sees it on the dashboard, intervenes manually.
  defp execute_action(:escalate, _machine), do: :ok

  # `Machine` doesn't carry a back-pointer to its owner; we resolve by
  # asking each kind whether it claims this machine. Cheap — both
  # queries are indexed.
  defp owner_for(%Machine{id: machine_id}) do
    cond do
      h = harness_for_machine_id(machine_id) -> {:harness, h}
      m = memory_for_machine_id(machine_id) -> {:memory, m}
      true -> :no_owner
    end
  end

  defp harness_for_machine_id(machine_id) do
    GBrain.Repo.get_by(Harness, machine_id: machine_id)
  end

  defp memory_for_machine_id(machine_id) do
    GBrain.Repo.get_by(Memory, machine_id: machine_id)
  end

  defp broadcast(%Machine{id: id}, payload) do
    Phoenix.PubSub.broadcast(GBrain.PubSub, Machines.recovery_topic(id), payload)
  end
end
