defmodule GBrain.Timeline.AgentLifecycle do
  @moduledoc """
  Body for `event_type: :agent_lifecycle` — pure-history pill row
  describing a state transition the brain's runtime went through.
  No interaction; the renderer shows a one-line summary
  ("Brain upgraded to v0.4.2 at 2:42 PM").

  Sourced from existing provisioning + upgrade hooks
  (`GBrain.Harnesses.Lifecycle`, machine-transition pipeline).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @kinds ~w(provisioned upgraded restarted offline online)a

  schema "timeline_agent_lifecycles" do
    field :kind, Ecto.Enum, values: @kinds
    field :from_version, :string
    field :to_version, :string
    field :detail, :string

    timestamps(type: :utc_datetime_usec)
  end

  def kinds, do: @kinds

  def changeset(body \\ %__MODULE__{}, attrs) do
    body
    |> cast(attrs, [:kind, :from_version, :to_version, :detail])
    |> validate_required([:kind])
  end
end
