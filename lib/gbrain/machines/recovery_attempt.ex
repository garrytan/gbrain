defmodule GBrain.Machines.RecoveryAttempt do
  @moduledoc """
  Audit row for a fleet-recovery attempt against a machine.

  Written by `GBrain.Fleet.Recovery` as it walks the action ladder
  (restart → recreate → recreate → escalate) for machines whose
  health probes have failed past the threshold. Read by the admin
  fleet dashboard to surface "what's the mothership trying to do
  about this one?" and the page-this-human escalation list.

  Lifecycle of a row:

    1. Insert at the start of an attempt with `finished_at: nil`,
       `result: nil`. While in this shape it's "in flight" — the
       partial index `machine_recovery_attempts_in_flight_idx`
       catches it.
    2. Update on completion with `finished_at` set and `result:
       "ok" | "error"` plus `reason` for the error case.

  Cooldown gating uses `finished_at` so a long-running recreate
  doesn't get interrupted by the next tick firing another attempt.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @actions ~w(restart recreate_machine escalate)

  schema "machine_recovery_attempts" do
    field :attempt_count, :integer
    field :action, :string
    field :started_at, :utc_datetime_usec
    field :finished_at, :utc_datetime_usec
    field :result, :string
    field :reason, :string

    belongs_to :machine, GBrain.Machines.Machine

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  def start_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:machine_id, :attempt_count, :action, :started_at])
    |> validate_required([:machine_id, :attempt_count, :action, :started_at])
    |> validate_inclusion(:action, @actions)
    |> validate_number(:attempt_count, greater_than_or_equal_to: 1)
    |> foreign_key_constraint(:machine_id)
  end

  def finish_changeset(%__MODULE__{} = attempt, attrs) do
    attempt
    |> cast(attrs, [:finished_at, :result, :reason])
    |> validate_required([:finished_at, :result])
    |> validate_inclusion(:result, ~w(ok error))
  end
end
