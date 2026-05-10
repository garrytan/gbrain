defmodule GBrain.Harnesses.Lifecycle do
  @moduledoc """
  Centralized writer for every Machine.status transition. One module,
  one named function per logical transition, one history row per call.
  Outside callers (LV, channels, workers, reapers) go through here
  rather than touching `Machine.transition_changeset/3` directly so
  the timeline is complete and the broadcast/log surface is uniform.

  Three responsibilities per call:

    1. Update the `machines` row via the existing transition
       changeset (with its built-in transition guards).
    2. Insert a `machine_transitions` row carrying the transition's
       *source* and *reason* — answer "who fired this and why?"
       weeks later from the timeline alone.
    3. Broadcast the new status on the brain's pubsub topic so
       LiveViews update without polling.

  The Machine.transition_changeset is the single source of truth for
  *which* transitions are legal — Lifecycle doesn't re-encode the
  graph. If a caller asks for an illegal transition, the changeset
  returns `{:error, _}` and we don't write the history row either:
  no transition log entry without a real state change.

  ## Why a single owner

  Before this module, status writes lived inline in `Harnesses.provision`,
  `Harnesses.recreate_machine`, the agent presence channel, and (planned)
  reapers. Each one re-derived the broadcast call, the log message,
  and the changeset. The transition history was nowhere — the only
  way to reconstruct a brain's path was to read scattered Logger.info
  output. Centralizing the writes here gives operators (and LLMs
  looking at a brain) a single, structured timeline they can read.

  ## Adding a new transition

  Add a new public function here, e.g. `mark_unhealthy/2`. Call
  `transition/4` with the target status, source name, and reason.
  Validate the source name is one we expect (don't accept arbitrary
  strings — this is the column we'll filter on in the timeline).
  """

  import Ecto.Query, only: [from: 2]

  alias GBrain.Harnesses.{Events, Harness}
  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Machines.Transition, as: MachineTransition
  alias GBrain.Repo

  @typedoc "Identifies the writer module so we can filter the timeline by source."
  @type source ::
          :provision_worker
          | :operator
          | :recovery_worker
          | :repair_worker
          | :agent_channel

  @typedoc "Optional context payload — Lifecycle stores it on the transition row only."
  @type meta :: %{optional(atom() | String.t()) => any()}

  @doc """
  Mark the brain's machine as `:provisioning`. Called by
  `Harnesses.provision/1` after the machine row is created and before
  the adapter starts spinning up volumes/machines. Idempotent against
  retries — `:provisioning → :provisioning` is a no-op.
  """
  @spec mark_provisioning(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_provisioning(%Harness{} = harness, opts \\ []) do
    transition(harness, :provisioning, source(opts, :provision_worker), opts)
  end

  @doc """
  Mark `:running`. Called after the adapter returns a started machine
  *and* the agent has paired. Sets `last_healthy_at: now()`.
  """
  @spec mark_running(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_running(%Harness{} = harness, opts \\ []) do
    attrs = Keyword.get(opts, :attrs, %{})
    attrs = Map.put_new(attrs, :last_healthy_at, now())
    opts = Keyword.put(opts, :attrs, attrs)

    transition(harness, :running, source(opts, :provision_worker), opts)
  end

  @doc """
  Mark `:degraded`. Called by the agent presence channel when the
  brain reports `gateway_ok: false` despite the channel being up.
  Reason should name what we observed, e.g. `"gateway_ok=false"`.
  """
  @spec mark_degraded(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_degraded(%Harness{} = harness, opts \\ []) do
    transition(harness, :degraded, source(opts, :agent_channel), opts)
  end

  @doc """
  Mark `:upgrading` — used during recreate_machine when we're
  swapping the runtime image without destroying the volume.
  """
  @spec mark_upgrading(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_upgrading(%Harness{} = harness, opts \\ []) do
    transition(harness, :upgrading, source(opts, :brains), opts)
  end

  @doc """
  Mark `:stopped`. Called when an operator or the platform stops
  the machine without destroying it (Fly auto-stop, manual halt).
  """
  @spec mark_stopped(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_stopped(%Harness{} = harness, opts \\ []) do
    transition(harness, :stopped, source(opts, :operator), opts)
  end

  @doc """
  Mark `:destroying`. Set when the user has confirmed destroy and the
  worker has been enqueued — flips the UI off "Running" before the
  Stripe + adapter calls finish. Terminal-adjacent: only `:destroyed`
  is reachable from here.
  """
  @spec mark_destroying(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_destroying(%Harness{} = harness, opts \\ []) do
    transition(harness, :destroying, source(opts, :brains), opts)
  end

  @doc """
  Mark `:destroyed`. Terminal — no transitions out. Called after
  the adapter has destroyed the machine + volume + (Fly) app.
  """
  @spec mark_destroyed(Harness.t(), keyword()) :: {:ok, Machine.t()} | {:error, term()}
  def mark_destroyed(%Harness{} = harness, opts \\ []) do
    transition(harness, :destroyed, source(opts, :brains), opts)
  end

  @doc """
  Log a non-status-change event onto the machine's timeline. Used
  for things that *happened to* the machine but didn't change its
  lifecycle status — endpoint URL repair, runtime image upgrade
  in-place, manual operator inspection. The row's from_status and
  to_status are both the current status; readers filter by
  source/reason to surface them.

  Distinct from `mark_*` because we don't run the transition
  changeset (no validation needed — status isn't changing) and we
  don't broadcast (subscribers care about status flips, not events).
  """
  @spec log_event(Harness.t(), source(), keyword()) ::
          {:ok, MachineTransition.t()} | {:error, term()}
  def log_event(%Harness{} = harness, source, opts \\ []) do
    case Machines.current_machine_for(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{status: current, id: machine_id} ->
        result =
          log_transition_row(
            machine_id,
            current,
            current,
            source,
            Keyword.get(opts, :reason),
            Keyword.get(opts, :metadata)
          )

        GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
          kind: :lifecycle,
          source: source,
          summary: Keyword.get(opts, :reason) || "event from #{source}",
          detail: %{at_status: current, metadata: Keyword.get(opts, :metadata)}
        })

        result
    end
  end

  # ── Reads ───────────────────────────────────────────────────────

  @doc """
  Recent transitions for a brain, newest first. Used by
  `mix gbrain.harness.info` and the brain detail page. Default limit
  is 50 — bumping it returns the full history but the typical
  reader cares about the most recent few.
  """
  @spec timeline(Harness.t(), keyword()) :: [MachineTransition.t()]
  def timeline(harness, opts \\ [])

  def timeline(%Harness{machine_id: nil, id: id} = harness, opts) do
    case Repo.get(Harness, id) do
      %Harness{machine_id: m_id} when is_integer(m_id) ->
        timeline(%{harness | machine_id: m_id}, opts)

      _ ->
        []
    end
  end

  def timeline(%Harness{machine_id: machine_id}, opts) when is_integer(machine_id) do
    limit = Keyword.get(opts, :limit, 50)

    from(t in MachineTransition,
      where: t.machine_id == ^machine_id,
      order_by: [desc: t.occurred_at, desc: t.id],
      limit: ^limit
    )
    |> Repo.all()
  end

  # ── Internals ───────────────────────────────────────────────────

  # The single transition impl: load machine, run the changeset
  # (validates the transition graph), insert the history row, and
  # broadcast. Returns `{:error, :no_machine}` rather than raising
  # so callers stay simple — every public fn here surfaces the same
  # tagged tuple.
  defp transition(%Harness{} = harness, target_status, source, opts)
       when is_atom(target_status) do
    case Machines.current_machine_for(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{status: current} = machine ->
        attrs = Keyword.get(opts, :attrs, %{})
        reason = Keyword.get(opts, :reason)
        metadata = Keyword.get(opts, :metadata)

        with {:ok, updated} <-
               machine
               |> Machine.transition_changeset(target_status, attrs)
               |> Repo.update(),
             {:ok, _row} <-
               log_transition_row(updated.id, current, target_status, source, reason, metadata) do
          Events.broadcast_status(harness, target_status)

          GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
            kind: :lifecycle,
            source: source,
            summary:
              "#{current || "(none)"} → #{target_status}#{if(reason, do: " — " <> reason, else: "")}",
            detail: %{from: current, to: target_status, metadata: metadata}
          })

          {:ok, updated}
        end
    end
  end

  defp log_transition_row(machine_id, from, to, source, reason, metadata) do
    %{
      machine_id: machine_id,
      from_status: maybe_to_string(from),
      to_status: Atom.to_string(to),
      source: Atom.to_string(source),
      reason: reason,
      metadata: metadata,
      occurred_at: now()
    }
    |> MachineTransition.changeset()
    |> Repo.insert()
  end

  defp maybe_to_string(nil), do: nil
  defp maybe_to_string(atom) when is_atom(atom), do: Atom.to_string(atom)

  defp source(opts, default) do
    case Keyword.get(opts, :source, default) do
      atom when is_atom(atom) -> atom
      _ -> default
    end
  end

  defp now, do: DateTime.utc_now() |> DateTime.truncate(:microsecond)
end
