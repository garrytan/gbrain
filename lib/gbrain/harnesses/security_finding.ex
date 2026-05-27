defmodule GBrain.Harnesses.SecurityFinding do
  @moduledoc """
  One row per finding emitted by a brain's runtime security audit.

  Runtime-generic schema — the `runtime` column distinguishes openclaw
  audit rows from a future hermes equivalent. Per-runtime parsers
  (`GBrain.Harnesses.OpenClaw.SecurityAudit`) translate the runtime's
  native audit JSON into rows of this shape.

  See `GBrain.HarnessControl.SecurityAudit` for the capability that
  inserts these rows; see migration
  `priv/repo/migrations/*_create_harness_security_findings.exs` for the
  column rationale.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  # `:auto_fixed` — openclaw's `--fix` resolved this on the current
  #                 boot; nothing for an operator to do.
  # `:requires_action` — the finding still stands; an operator (or the
  #                      mothership) has to do something.
  @outcomes ~w(auto_fixed requires_action)a

  # openclaw severities mapped 1:1. Add hermes' if/when they differ.
  @severities ~w(info warning critical)a

  # The runtimes that ever write to this table. Add hermes when it
  # lands its equivalent audit.
  @runtimes ~w(openclaw)a

  schema "harness_security_findings" do
    field :runtime, Ecto.Enum, values: @runtimes, default: :openclaw
    field :check_id, :string
    field :severity, Ecto.Enum, values: @severities
    field :summary, :string
    field :outcome, Ecto.Enum, values: @outcomes
    field :raw, :map, default: %{}

    belongs_to :harness, GBrain.Harnesses.Harness

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @required ~w(harness_id runtime check_id severity summary outcome)a
  @optional ~w(raw)a

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, @required ++ @optional)
    |> validate_required(@required)
    # Defensive truncation — openclaw can emit very long detail
    # strings; we keep the unbounded version in `:raw` and a sane
    # operator-visible summary in `:summary`.
    |> update_change(:summary, &truncate(&1, 1024))
    |> foreign_key_constraint(:harness_id)
  end

  defp truncate(nil, _max), do: nil

  defp truncate(text, max) when is_binary(text) and byte_size(text) > max do
    String.slice(text, 0, max - 1) <> "…"
  end

  defp truncate(text, _max), do: text
end
