defmodule GBrain.Harnesses.Harness do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  # Which agent runtime this Harness wraps. Lives on the Harness (not
  # the machine) because the runtime persists across machine recreates:
  # same volume + new container = same agent. See docs/architecture.md
  # → "Two axes" for the full split between adapter (compute) and
  # agent (software). Read in plain English as "this harness's agent."
  @agents ~w(openclaw)a

  schema "harnesses" do
    field :name, :string
    field :agent, Ecto.Enum, values: @agents, default: :openclaw

    field :proxy_token_hash, :binary
    field :proxy_token_enc, GBrain.Encrypted.Binary
    field :previous_proxy_token_hash, :binary
    field :previous_proxy_token_expires_at, :utc_datetime_usec

    # Stamped the first time `mix gbrain.timeline.backfill` (or the
    # LV's last-resort lazy backfill) finishes for this brain. Once
    # set, no further backfill ever runs for this brain. See
    # docs/decisions/0001-brain-timeline-model.md.
    field :timeline_backfilled_at, :utc_datetime_usec

    belongs_to :org, GBrain.Orgs.Org
    has_one :entitlement, GBrain.Harnesses.Entitlement
    has_many :chats, GBrain.Harnesses.Chat
    belongs_to :machine, GBrain.Machines.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def agents, do: @agents

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :name, :agent])
    |> validate_required([:org_id, :name])
    |> validate_inclusion(:agent, @agents)
    |> foreign_key_constraint(:org_id)
  end

  def update_changeset(%__MODULE__{} = harness, attrs) do
    harness
    |> cast(attrs, [:name])
    |> validate_required([:name])
  end

  @doc """
  Stamp the harness's `machine_id` after a `machines` row is created
  for it. Idempotent.
  """
  def attach_machine_changeset(%__MODULE__{} = harness, machine_id) when is_integer(machine_id) do
    harness
    |> cast(%{machine_id: machine_id}, [:machine_id])
    |> foreign_key_constraint(:machine_id)
  end
end
