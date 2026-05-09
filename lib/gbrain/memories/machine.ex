defmodule GBrain.Memories.Machine do
  @moduledoc """
  The compute backing a Memory: a Docker container in dev, a Fly
  Machine in staging/prod. 1:1 with a Memory at any given moment.

  Differs from `Harnesses.Machine` in two ways:

    * No agent-presence cache columns. Health for Memories is observed
      by polling the upstream `/healthz` endpoint, not by a Phoenix
      Presence channel.
    * Adds `internal_client_id` / `internal_client_secret_enc` —
      OAuth client_credentials minted on first boot and used for every
      mothership-to-memory call afterward. The bootstrap token gbrain
      prints to stderr is consumed once during pairing and discarded.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @adapters ~w(docker fly)a
  @statuses ~w(pending provisioning running degraded upgrading stopped destroying destroyed)a

  schema "memory_machines" do
    field :adapter, Ecto.Enum, values: @adapters
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :external_id, :string
    field :last_healthy_at, :utc_datetime_usec

    field :internal_client_id, :string
    field :internal_client_secret_enc, GBrain.Encrypted.Binary

    belongs_to :memory, GBrain.Memories.Memory
    has_one :fly_detail, GBrain.Memories.MachineFlyDetail
    has_one :health, GBrain.Memories.Health

    timestamps(type: :utc_datetime_usec)
  end

  def adapters, do: @adapters
  def statuses, do: @statuses

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:memory_id, :adapter, :status, :external_id])
    |> validate_required([:memory_id, :adapter])
    |> validate_inclusion(:adapter, @adapters)
    |> validate_inclusion(:status, @statuses)
    |> unique_constraint(:memory_id)
    |> foreign_key_constraint(:memory_id)
  end

  def external_id_changeset(%__MODULE__{} = machine, external_id) do
    machine
    |> cast(%{external_id: external_id}, [:external_id])
  end

  def internal_client_changeset(%__MODULE__{} = machine, attrs) do
    machine
    |> cast(attrs, [:internal_client_id, :internal_client_secret_enc])
    |> validate_required([:internal_client_id, :internal_client_secret_enc])
  end

  @allowed_transitions %{
    pending: [:provisioning, :destroying, :destroyed],
    provisioning: [:running, :degraded, :destroying, :destroyed],
    running: [:degraded, :upgrading, :stopped, :destroying, :destroyed],
    degraded: [:running, :upgrading, :stopped, :destroying, :destroyed],
    upgrading: [:running, :degraded, :destroying, :destroyed],
    stopped: [:running, :upgrading, :destroying, :destroyed],
    destroying: [:destroyed],
    destroyed: []
  }

  def transition_changeset(%__MODULE__{} = machine, target_status, attrs \\ %{}) do
    machine
    |> cast(attrs, [:last_healthy_at])
    |> put_change(:status, target_status)
    |> validate_transition(machine.status, target_status)
  end

  defp validate_transition(changeset, from, to) do
    cond do
      from == to ->
        changeset

      to in Map.get(@allowed_transitions, from, []) ->
        changeset

      true ->
        add_error(changeset, :status, "cannot transition from #{from} to #{to}")
    end
  end
end
